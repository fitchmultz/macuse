import { randomBytes } from "node:crypto";
import { chmodSync, unlinkSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import {
  chunkMaxTotal,
  extensionIdsByInstallation,
  fromBrowser,
  linkDirectory,
  readFrames,
  toBrowser,
} from "../lib/browser-wire.mjs";
import { isObject } from "../lib/guards.mjs";

const chunkSliceChars = 600_000;
const drainGraceMs = 2_000;
const maxClients = 64;

/** @param {Buffer} body @param {import("node:stream").Writable} [output] */
function writeFrame(body, output = process.stdout) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  output.write(header);
  output.write(body);
}

/** @param {string} text @param {string} chunkId */
function slicePayload(text, chunkId) {
  /** @type {string[]} */
  const slices = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + chunkSliceChars, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
    }
    let slice = text.slice(offset, end);
    // Guard against JSON escaping or multi-byte UTF-8 inflating a slice past 1 MiB.
    while (
      slice.length > 1 &&
      Buffer.byteLength(JSON.stringify({ __macuseChunk: chunkId, index: 999, total: 999, slice })) >
        toBrowser
    ) {
      const nextLength = Math.max(1, Math.floor(slice.length / 2));
      end = offset + nextLength;
      const last = text.charCodeAt(end - 1);
      if (nextLength > 1 && last >= 0xd800 && last <= 0xdbff) {
        end -= 1;
      }
      slice = text.slice(offset, end);
    }
    slices.push(slice);
    offset = end;
  }
  return slices;
}

/** @param {string} id @param {import("node:net").Socket} socket @param {string} code @param {string} message */
function sendError(id, socket, code, message) {
  writeFrame(
    Buffer.from(JSON.stringify({ id, dispatched: false, error: { code, message } })),
    socket,
  );
  socket.end();
}

/** @param {Buffer} body @param {string} id @param {import("node:net").Socket} socket */
function writePayload(body, id, socket) {
  // Older workers accept full native frames but ignore chunk envelopes.
  if (body.length <= toBrowser) {
    writeFrame(body);
    return true;
  }
  const chunkId = randomBytes(8).toString("hex");
  const slices = slicePayload(body.toString("utf8"), chunkId);
  const total = slices.length;
  if (total > chunkMaxTotal) {
    sendError(
      id,
      socket,
      "invalid_argument",
      "Encoded browser request exceeds maximum chunk count.",
    );
    return false;
  }
  for (const [index, slice] of slices.entries()) {
    writeFrame(Buffer.from(JSON.stringify({ __macuseChunk: chunkId, index, total, slice })));
  }
  return true;
}

// One native messaging port per connected profile. Never reuse a previous port's address.
const directory = await linkDirectory(true);
const browserId = randomBytes(8).toString("hex");
const socketPath = join(directory, `${browserId}.sock`);
// Chrome supplies the caller origin as the first argument, even for older workers.
// https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
const installation = Object.entries(extensionIdsByInstallation).find(
  ([, id]) => process.argv[2] === `chrome-extension://${id}/`,
)?.[0];
/** @type {Set<import('node:net').Socket>} */
const clients = new Set();
/** @type {Map<string, {socket: import('node:net').Socket, inventory:boolean}>} */
const pending = new Map();
let ownsSocket = false;
let draining = false;
let stopping = false;
/** @type {NodeJS.Timeout | undefined} */
let drainTimer;

function removeSocket() {
  if (!ownsSocket) {
    return;
  }
  ownsSocket = false;
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if (!isObject(error) || error["code"] !== "ENOENT") {
      throw error;
    }
  }
}

/** @param {number} [exitCode] */
function stop(exitCode) {
  if (exitCode !== undefined && process.exitCode === undefined) {
    process.exitCode = exitCode;
  }
  if (stopping) {
    return;
  }
  stopping = true;
  if (drainTimer !== undefined) {
    clearTimeout(drainTimer);
    drainTimer = undefined;
  }
  if (!draining) {
    server.close();
  }
  pending.clear();
  for (const socket of clients) {
    socket.destroy();
  }
  clients.clear();
  process.stdin.destroy();
  process.stdout.destroy();
  // Node keeps stdio PipeWrap/SimpleWriteWrap ref'd when a paused reader blocks draining.
  // process.exit runs the synchronous "exit" listener (removeSocket) before terminating.
  process.exit(process.exitCode ?? 0);
}

function drainAndStop() {
  if (stopping || draining) {
    return;
  }
  draining = true;
  server.close();
  pending.clear();
  /** @type {Set<import("node:net").Socket>} */
  const drainingSockets = new Set();
  /** @param {import("node:net").Socket} socket */
  const settle = (socket) => {
    if (drainingSockets.delete(socket) && drainingSockets.size === 0) {
      stop();
    }
  };
  for (const socket of clients) {
    if (!socket.writableEnded) {
      socket.end();
    }
    if (socket.destroyed || socket.writableFinished) {
      continue;
    }
    drainingSockets.add(socket);
    socket.once("finish", () => settle(socket));
    socket.once("close", () => settle(socket));
  }
  if (drainingSockets.size === 0) {
    stop();
    return;
  }
  drainTimer = setTimeout(() => stop(), drainGraceMs).unref();
}

const server = createServer((socket) => {
  if (stopping || draining || clients.size >= maxClients) {
    socket.destroy();
    return;
  }
  clients.add(socket);
  /** @type {string | undefined} */
  let requestId;
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    clients.delete(socket);
    if (requestId !== undefined && pending.get(requestId)?.socket === socket) {
      pending.delete(requestId);
    }
  });
  // Accept large local requests (e.g. multi-MB page_upload) and chunk them for Chrome stdout.
  readFrames(socket, fromBrowser, (id, { step, tabId }, _header, body) => {
    if (
      requestId !== undefined ||
      pending.has(id) ||
      !isObject(step) ||
      typeof step["type"] !== "string" ||
      (tabId !== undefined && typeof tabId !== "string")
    ) {
      socket.destroy();
      return;
    }
    if (stopping || draining) {
      return;
    }
    requestId = id;
    if (writePayload(body, id, socket)) {
      pending.set(id, { socket, inventory: step["type"] === "page_tabs" });
    }
  });
});

process.once("exit", removeSocket);
process.once("SIGINT", () => stop(128 + osConstants.signals.SIGINT));
process.once("SIGTERM", () => stop(128 + osConstants.signals.SIGTERM));
process.once("SIGHUP", () => stop(128 + osConstants.signals.SIGHUP));
process.stdin.on("error", (error) => {
  try {
    writeSync(process.stderr.fd, `Macuse browser host stdin: ${error.message}\n`);
  } finally {
    stop(1);
  }
});
process.stdout.on("error", () => stop());
server.on("error", () => stop(1));
readFrames(
  process.stdin,
  fromBrowser,
  (id, message, header, body) => {
    const request = pending.get(id);
    if (request !== undefined) {
      pending.delete(id);
      const { socket, inventory } = request;
      if (
        inventory &&
        installation !== undefined &&
        installation !== message["installation"] &&
        Array.isArray(message["tabs"])
      ) {
        const rewritten = Buffer.from(JSON.stringify({ ...message, installation }));
        if (rewritten.length > fromBrowser) {
          sendError(id, socket, "action_failed", "Browser tab inventory exceeds maximum length.");
          return;
        }
        writeFrame(rewritten, socket);
        socket.end();
        return;
      }
      socket.write(header);
      socket.end(body);
    }
  },
  drainAndStop,
);
server.listen(socketPath, () => {
  try {
    chmodSync(socketPath, 0o600);
  } catch {
    stop(1);
    return;
  }
  if (!stopping) {
    // An empty request ID announces readiness without soliciting a reply from older workers.
    writeFrame(Buffer.from('{"id":""}'));
  }
});
// Node binds a Unix socket synchronously, but emits "listening" on the next tick.
// A refused bind leaves listening false, so we never unlink an EADDRINUSE socket.
ownsSocket = server.listening;
