import { constants } from "node:buffer";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { linkDirectory, readFrames } from "./browser-wire.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { toolByName } from "./tools.mjs";

/** @typedef {Record<string, unknown>} Fields */
const action = toolByName.get("macuse_act")?.inputSchema.properties.action;
const branches = isObject(action) && isUnknownArray(action.oneOf) ? action.oneOf : [];
const names = new Set(branches.map((branch) => (isObject(branch) ? branch.title : undefined)));
let sequence = 0;

/** @param {unknown} value */
const known = (value) => typeof value === "string" && names.has(value);
/** @param {unknown} values */
const validBatch = (values) => isUnknownArray(values) && values.length > 0 && values.every(known);
/** @param {unknown} value */
const flag = (value) => (typeof value === "boolean" ? value : null);
/** @param {unknown} value @returns {value is number} */
const numeric = (value) => typeof value === "number" && Number.isSafeInteger(value);

/** @param {Fields} fields */
function evidence(fields) {
  return {
    dispatched: fields.outcome === "not_dispatched" ? false : flag(fields.dispatched),
    userFocusChanged: flag(fields.userFocusChanged),
  };
}

async function listeners() {
  const directory = await linkDirectory(false);
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isSocket() && /^focus-[a-f0-9]{10}\.sock$/u.test(entry.name))
    .map((entry) => join(directory, entry.name));
}

/** @param {Promise<string[]>} paths @param {Fields} row */
async function send(paths, row) {
  for (const path of await paths) {
    const body = Buffer.from(JSON.stringify(row));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    const socket = new Socket();
    socket.on("error", () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    socket.connect(path).end(Buffer.concat([header, body]));
    socket.destroySoon();
  }
}

/** Only validated batches, inside the queue. Never wait on diagnostics.
 * @param {Fields} params */
export function startFocusAction({ actions, allowFocus, windowId }) {
  const at = Date.now();
  const paths = listeners().catch(() => []);
  const batch = {
    clientPid: process.pid,
    batchId: ++sequence,
    actions: isUnknownArray(actions)
      ? actions.map((step) => (isObject(step) ? step.type : undefined)).filter(known)
      : [],
    allowFocus: allowFocus === true,
    ...(numeric(windowId) ? { windowId } : {}),
  };
  void send(paths, { ...batch, at, id: "start" }).catch(() => undefined);
  /** @param {unknown} result */
  return (result) => {
    const outcome = evidence(isObject(result) ? result : {});
    void send(paths, { ...batch, at: Date.now(), id: "end", ...outcome }).catch(() => undefined);
  };
}

/** @param {(row: Fields) => void} emit @param {AbortSignal} signal */
export async function listenFocusActions(emit, signal) {
  const directory = await linkDirectory(true);
  signal.throwIfAborted();
  /** @type {Set<Socket>} */
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    // Focus frames contain only ASCII metadata and action names, one JSON string per batch.
    readFrames(socket, constants.MAX_STRING_LENGTH, (event, fields) => {
      if (socket.destroyed) {
        return;
      }
      socket.destroy();
      const { at, clientPid, batchId, actions, allowFocus, windowId } = fields;
      const timestamp = numeric(at) ? new Date(at).toJSON() : null;
      if (
        ["start", "end"].includes(event) &&
        timestamp !== null &&
        [clientPid, batchId].every(numeric) &&
        validBatch(actions) &&
        typeof allowFocus === "boolean"
      ) {
        emit({
          at: timestamp,
          source: "macuse",
          event,
          clientPid,
          batchId,
          actions,
          allowFocus,
          ...(numeric(windowId) ? { windowId } : {}),
          ...(event === "end" ? evidence(fields) : {}),
        });
      }
    });
  });
  server.listen(join(directory, `focus-${randomBytes(5).toString("hex")}.sock`));
  await once(server, "listening");
  const closed = once(server, "close");
  const stop = () => {
    signal.removeEventListener("abort", stop);
    if (server.listening) {
      server.close();
      for (const socket of sockets) {
        socket.destroy();
      }
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) {
    stop();
  }
  return async () => {
    stop();
    await closed;
  };
}
