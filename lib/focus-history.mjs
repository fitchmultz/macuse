import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { createInterface } from "node:readline";
import { isObject } from "./guards.mjs";

const predicate = `process == "WindowServer" AND (
  (subsystem == "com.apple.SkyLight.processes" AND category == "Focus" AND composedMessage CONTAINS "Updating policy") OR
  (subsystem == "com.apple.SkyLight" AND category == "packages" AND composedMessage CONTAINS "order window:")
)`;

const events = new Set([
  "outside of RPC",
  "SetFrontProcessWithInfo",
  "StealKeyFocusReturningID",
  "ReleaseKeyFocusWithID",
  "UpdatePermittedFrontPSNList",
  "BringNextToFront",
  "SetFrontProcess",
  "DoDeferredOrdering",
  "PostFilteredEventTapData",
]);

/** @param {string} line */
function parseLine(line) {
  try {
    const record = /** @type {unknown} */ (JSON.parse(line));
    if (isObject(record)) {
      return entry(record);
    }
  } catch {
    // Never forward a malformed log line or a parser error containing its contents.
  }
  return;
}

/** @param {Record<string, unknown>} record */
function entry(record) {
  const { timestamp, eventMessage, threadID, category, subsystem } = record;
  const policy = category === "Focus" && subsystem === "com.apple.SkyLight.processes";
  const order = category === "packages" && subsystem === "com.apple.SkyLight";
  if (!policy && !order) {
    return;
  }
  if (typeof timestamp !== "string" || typeof eventMessage !== "string") {
    return;
  }
  const time = Date.parse(timestamp.replace(" ", "T"));
  if (!Number.isFinite(time)) {
    return;
  }
  return { at: new Date(time).toISOString(), threadID, order, ...operation(eventMessage) };
}

/** @param {string} message */
function operation(message) {
  const header = /^(?:([\da-fA-F]*)\[([^\]]+)\]|(outside of RPC)): /u.exec(message);
  const reason = header?.[2] ?? header?.[3] ?? "";
  return {
    event: events.has(reason) ? reason : "unclassified",
    connection: header?.[1]?.toLowerCase(),
    message: message.slice(header?.[0].length),
  };
}

/** @param {string} field */
function processInfo(field) {
  const match = /^(0x[\da-fA-F]+-0x[\da-fA-F]+) \(([^<>/\\:;\p{C}\p{Zl}\p{Zp}]+)\)$/u.exec(field);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    return { serial: match[1], app: match[2] };
  }
  return;
}

/** @typedef {{connection: string, app: string}} Grab */

/** @param {string} message */
function parsePolicy(message) {
  const match =
    /^\[DeferringManager\] Updating policy \{\s+advicePolicy: \.(frontmost|keyThief);\s+frontmostProcess: (.+) mainConnectionID: [\da-fA-F]+;\s+(?:keyThiefConnectionID: ([\da-fA-F]+);\s+)?\} for reason: (.+)$/u.exec(
      message,
    );
  if (!match) {
    return;
  }
  const frontmost = processInfo(match[2] ?? "");
  return (
    frontmost && {
      frontmost,
      advice: match[1],
      connection: match[1] === "keyThief" ? match[3]?.toLowerCase() : undefined,
      reason: match[4] ?? "",
    }
  );
}

/** @typedef {NonNullable<ReturnType<typeof parsePolicy>>} Policy */

/** @param {Policy} policy @param {Grab | undefined} held */
function policyUpdate(policy, held) {
  const { frontmost, advice, connection, reason } = policy;
  if (reason === "updated frontmost process") {
    const grab = held?.connection === connection ? held : undefined;
    return { frontmost, grab, handoff: false };
  }
  if (advice === "frontmost" && reason === "key thief updated 0") {
    return { frontmost, grab: undefined, handoff: true };
  }
  if (connection === undefined) {
    return;
  }
  const grab = temporaryRecipient(reason, connection);
  return grab && { frontmost, grab, handoff: true };
}

/** @param {string} reason @param {string} connection */
function temporaryRecipient(reason, connection) {
  const handoff = /^key thief updated ([\da-fA-F]+) (.+)$/u.exec(reason);
  if (handoff?.[1]?.toLowerCase() !== connection) {
    return;
  }
  const recipient = processInfo(handoff[2] ?? "");
  return recipient && { connection, app: recipient.app };
}

/** @typedef {NonNullable<ReturnType<typeof entry>>} Entry */

// These records have no shared transaction ID. Report only the adjacent order
// observed in this millisecond, never a claim about which window became key.
/** @param {Entry | undefined} order @param {Entry} policy */
function ordering(order, policy) {
  if (
    order?.at !== policy.at ||
    typeof order.threadID !== "number" ||
    order.threadID !== policy.threadID ||
    order.connection === undefined ||
    order.connection === "" ||
    order.connection !== policy.connection ||
    order.event !== policy.event ||
    order.event === "unclassified"
  ) {
    return {};
  }
  return orderedWindow(order.message);
}

/** @param {string} message */
function orderedWindow(message) {
  const id = /^order window: ([\da-fA-F]{1,8}) op: 1 relative: 0$/u.exec(message)?.[1];
  const orderedWindowId = Number.parseInt(id ?? "", 16);
  return orderedWindowId > 0 ? { orderedWindowId } : {};
}

/** @param {Entry} current @param {Entry | undefined} order @param {NonNullable<ReturnType<typeof policyUpdate>>} update */
function historyRow(current, order, update) {
  const { frontmost, grab, handoff } = update;
  const recipient = grab?.app ?? (handoff ? frontmost.app : undefined);
  return {
    at: current.at,
    source: "history",
    event: current.event,
    frontmost: { app: frontmost.app },
    ...(recipient === undefined ? {} : { keyboardRecipient: { app: recipient } }),
    ...(handoff ? {} : ordering(order, current)),
  };
}

/** @param {AsyncIterable<string> | Iterable<string>} lines */
export async function* historyRows(lines) {
  let previous;
  let order;
  /** @type {Grab | undefined} */
  let held;
  for await (const line of lines) {
    const current = parseLine(line);
    const preceding = order;
    order = undefined;
    if (current?.order === true) {
      order = current;
      continue;
    }
    const policy = current && parsePolicy(current.message);
    if (policy?.reason === "deferringPolicyEvaluationSuppression") {
      continue;
    }
    const update = policy && policyUpdate(policy, held);
    if (!current || !update) {
      previous = undefined;
      held = undefined;
      continue;
    }
    const { frontmost, grab, handoff } = update;
    held = grab;
    if (previous === frontmost.serial && !handoff) {
      continue;
    }
    previous = frontmost.serial;
    yield historyRow(current, preceding, update);
  }
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {Promise<unknown>} closed
 */
async function reapChild(child, closed) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    await closed;
    return;
  }
  child.kill();
  /** @type {NodeJS.Timeout | undefined} */
  let killTimer;
  try {
    await Promise.race([
      closed,
      new Promise((resolve) => {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
          resolve(undefined);
        }, 2_000);
      }),
    ]);
  } finally {
    clearTimeout(killTimer);
  }
  await closed;
}

/** @param {string} last @param {AbortSignal} signal */
export async function* focusHistory(last, signal) {
  signal.throwIfAborted();
  const child = spawn(
    "/usr/bin/log",
    ["show", "--last", last, "--style", "ndjson", "--info", "--predicate", predicate],
    { signal, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  /** @type {string | undefined} */
  let childError;
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4_000);
  });
  child.on("error", (error) => {
    childError ??= error.message;
  });
  /** @type {PromiseWithResolvers<{exitCode: number | null, signalCode: NodeJS.Signals | null}>} */
  const closed = Promise.withResolvers();
  child.once("close", (exitCode, signalCode) => closed.resolve({ exitCode, signalCode }));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, signal });
  try {
    yield* historyRows(lines);
    signal.throwIfAborted();
    /** @type {PromiseWithResolvers<never>} */
    const cancelled = Promise.withResolvers();
    using _listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    const { exitCode, signalCode } = await Promise.race([closed.promise, cancelled.promise]);
    signal.throwIfAborted();
    if (exitCode !== 0) {
      const status =
        signalCode !== null
          ? `terminated by ${signalCode}`
          : `exit status ${String(exitCode ?? "unknown")}`;
      let detail = stderr.trim();
      if (detail === "") {
        detail = childError === undefined ? status : `${childError} (${status})`;
      }
      throw new Error(`Unable to read WindowServer focus history: ${detail}`);
    }
  } finally {
    lines.close();
    child.stdout.destroy();
    await reapChild(child, closed.promise);
  }
}
