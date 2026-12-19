import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { fromBrowser, linkDirectory, readFrames, toBrowser } from "../lib/browser-wire.mjs";
import { isObject } from "../lib/guards.mjs";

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
  readFrames(socket, toBrowser, (id, { step, tabId }, header, body) => {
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
    process.stdout.write(header);
    process.stdout.write(body);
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
  const ready = Buffer.from('{"id":""}');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(ready.length);
  process.stdout.write(header);
  process.stdout.write(ready);
});
