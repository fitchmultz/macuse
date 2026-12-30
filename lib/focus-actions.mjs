import { randomBytes, randomInt } from "node:crypto";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { linkDirectory, readFrames } from "./browser-wire.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { toolByName } from "./tools.mjs";

/** @typedef {Record<string, unknown>} Fields */
const MAX_FOCUS_FRAME_BYTES = 1024 * 1024;
const action = toolByName.get("macuse_act")?.inputSchema.properties["action"];
const branches = isObject(action) && isUnknownArray(action.oneOf) ? action.oneOf : [];

/** @param {unknown} branch */
function actionConstName(branch) {
  if (!isObject(branch) || !isObject(branch["properties"])) {
    return;
  }
  const { type } = branch["properties"];
  return isObject(type) && typeof type["const"] === "string" ? type["const"] : undefined;
}

const names = new Set(
  branches.flatMap((branch) => {
    const name = actionConstName(branch);
    return name === undefined ? [] : [name];
  }),
);

/** @param {unknown} value */
const known = (value) => typeof value === "string" && names.has(value);
/** @param {unknown} values */
const validBatch = (values) => isUnknownArray(values) && values.length > 0 && values.every(known);
/** @param {unknown} value */
const flag = (value) => (typeof value === "boolean" ? value : null);
/** @param {unknown} value @returns {value is number} */
const numeric = (value) => typeof value === "number" && Number.isSafeInteger(value);
/** @param {unknown} value */
const timestamp = (value) => (numeric(value) && value >= 0 ? new Date(value).toJSON() : null);

/** @param {Fields} fields */
function evidence(fields) {
  return {
    dispatched: fields["outcome"] === "not_dispatched" ? false : flag(fields["dispatched"]),
    userFocusChanged: flag(fields["userFocusChanged"]),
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
    socket
      .connect(path)
      .unref()
      .end(Buffer.concat([header, body]));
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
    batchId: randomInt(1, 2 ** 48),
    actions: isUnknownArray(actions)
      ? actions.map((step) => (isObject(step) ? step["type"] : undefined)).filter(known)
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
  signal.throwIfAborted();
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
    readFrames(socket, MAX_FOCUS_FRAME_BYTES, (event, fields) => {
      if (socket.destroyed) {
        return;
      }
      socket.destroy();
      const { at, clientPid, batchId, actions, allowFocus, windowId } = fields;
      const time = timestamp(at);
      if (
        ["start", "end"].includes(event) &&
        time !== null &&
        numeric(clientPid) &&
        clientPid > 0 &&
        numeric(batchId) &&
        batchId >= 1 &&
        validBatch(actions) &&
        typeof allowFocus === "boolean" &&
        (windowId === undefined || numeric(windowId))
      ) {
        emit({
          at: time,
          source: "macuse",
          event,
          clientPid,
          batchId,
          actions,
          allowFocus,
          ...(windowId === undefined ? {} : { windowId }),
          ...(event === "end" ? evidence(fields) : {}),
        });
      }
    });
  });
  // The bind waiter reports startup errors. Keep an error listener for the
  // lifetime of this diagnostic server, including teardown.
  server.on("error", () => undefined);
  try {
    server.listen(join(directory, `focus-${randomBytes(5).toString("hex")}.sock`));
    // Closing during bind can suppress the listening event.
    // Let bind settle before handling an abort and wait for the socket cleanup.
    await once(server, "listening");
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
  /** @type {Promise<void> | undefined} */
  let closePromise;
  const onAbort = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    closePromise ??= new Promise((resolve) => {
      server.close(() => resolve());
    });
  };
  const stop = async () => {
    signal.removeEventListener("abort", onAbort);
    onAbort();
    await closePromise;
  };
  if (signal.aborted) {
    await stop();
    signal.throwIfAborted();
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return stop;
}
