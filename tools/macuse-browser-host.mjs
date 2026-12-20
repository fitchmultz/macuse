import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { fromBrowser, linkDirectory, readFrames } from "../lib/browser-wire.mjs";
import { isObject } from "../lib/guards.mjs";

// Chrome caps native-messaging frames from host -> extension at 1 MiB.
const chunkThresholdBytes = 700_000;
const chunkSliceChars = 600_000;
const maxChromeFrameBytes = 950_000;

/** @param {Buffer} body */
function writeFrame(body) {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(header);
  process.stdout.write(body);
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
      Buffer.byteLength(JSON.stringify({ __macuseChunk: chunkId, index: 0, total: 999, slice })) >
        maxChromeFrameBytes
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

/** @param {Buffer} body */
function writePayload(body) {
  if (body.length <= chunkThresholdBytes) {
    writeFrame(body);
    return;
  }
  const chunkId = randomBytes(8).toString("hex");
  const slices = slicePayload(body.toString("utf8"), chunkId);
  const total = slices.length;
  for (const [index, slice] of slices.entries()) {
    writeFrame(Buffer.from(JSON.stringify({ __macuseChunk: chunkId, index, total, slice })));
  }
}

// One native messaging port per connected profile. Never reuse a previous port's address.
process.umask(0o077);
const directory = await linkDirectory(true);
const browserId = randomBytes(8).toString("hex");
/** @type {Set<import('node:net').Socket>} */
const clients = new Set();
/** @type {Map<string, import('node:net').Socket>} */
const pending = new Map();

const server = createServer((socket) => {
  clients.add(socket);
  /** @type {string | undefined} */
  let requestId;
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    clients.delete(socket);
    if (requestId !== undefined && pending.get(requestId) === socket) {
      pending.delete(requestId);
    }
  });
  // Accept large local requests (e.g. multi-MB page_upload) and chunk them for Chrome stdout.
  readFrames(socket, fromBrowser, (id, { step, tabId }, _header, body) => {
    if (
      requestId !== undefined ||
      pending.has(id) ||
      !isObject(step) ||
      typeof step.type !== "string" ||
      (tabId !== undefined && typeof tabId !== "string")
    ) {
      socket.destroy();
      return;
    }
    requestId = id;
    pending.set(id, socket);
    writePayload(body);
  });
});

function stop() {
  server.close();
  for (const socket of clients) {
    if (!socket.writableEnded) {
      socket.destroy();
    }
  }
  process.stdin.destroy();
}

process.once("SIGTERM", stop);
process.stdin.on("error", stop);
process.stdin.once("end", stop);
process.stdout.on("error", stop);
readFrames(process.stdin, fromBrowser, (id, _message, header, body) => {
  const socket = pending.get(id);
  if (socket !== undefined) {
    pending.delete(id);
    socket.write(header);
    socket.end(body);
  }
});
server.listen(join(directory, `${browserId}.sock`), () => {
  // An empty request ID announces readiness without soliciting a reply from older workers.
  writeFrame(Buffer.from('{"id":""}'));
});
