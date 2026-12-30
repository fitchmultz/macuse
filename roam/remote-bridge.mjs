// Sent to the target's Node process by Roam. Only the installed Macuse session and Node builtins run there.
import { constants } from "node:buffer";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

/** @import { SessionCallOptions, SessionOptions } from "../lib/macuse-session.mjs" */
/** @import { MacuseSessionLike } from "../lib/durable/types.d.mts" */

const MAX_QUEUED_OUTPUT_BYTES = 64 * 1024 * 1024;
const SHUTDOWN_SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);

/** @typedef {(typeof SHUTDOWN_SIGNALS)[number]} ShutdownSignal */

/** @param {ShutdownSignal} signal */
function shutdownExitCode(signal) {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    case "SIGHUP":
      return 129;
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function installedSession() {
  const configured = process.env["PI_CODING_AGENT_DIR"];
  const agentDir =
    configured === undefined || configured === "" ? join(homedir(), ".pi", "agent") : configured;
  const piInstall = join(
    agentDir,
    "git",
    "github.com",
    "fitchmultz",
    "macuse",
    "lib",
    "macuse-session.mjs",
  );
  if (existsSync(piInstall)) {
    return piInstall;
  }
  for (const directory of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) {
      continue;
    }
    try {
      // npm installs the macuse entrypoint as a symlink to tools/macuse.mjs.
      const cli = realpathSync(join(directory, "macuse"));
      const candidate = join(dirname(cli), "..", "lib", "macuse-session.mjs");
      if (basename(cli) === "macuse.mjs" && existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // This PATH entry does not have an installed Macuse CLI.
    }
  }
  throw new Error("Install Macuse on this Mac with pi install git:github.com/fitchmultz/macuse.");
}

/** @typedef {(frame: Record<string, unknown>) => void} Send */

/**
 * @typedef {{
 *   readonly controller: AbortController;
 *   code?: PromiseWithResolvers<string | undefined> | undefined;
 * }} Call
 */

/** @param {Call} call */
function cancel(call) {
  call.controller.abort();
  call.code?.resolve(undefined);
}

/** @param {Send} send @param {number} id @param {Call} call @param {string} host @param {AbortSignal} signal */
async function requestCode(send, id, call, host, signal) {
  if (signal.aborted || call.controller.signal.aborted) {
    return;
  }
  if (call.code !== undefined) {
    throw Object.assign(new Error("Private code entry is already in progress."), {
      code: "code_entry_unavailable",
    });
  }
  /** @type {PromiseWithResolvers<string | undefined>} */
  const code = Promise.withResolvers();
  call.code = code;
  const abort = () => code.resolve(undefined);
  signal.addEventListener("abort", abort, { once: true });
  try {
    send({ method: "code/request", params: { id, host } });
    return await code.promise;
  } finally {
    signal.removeEventListener("abort", abort);
    call.code = undefined;
  }
}

/** @param {Call} call @param {Record<string, unknown>} params */
function answerCode(call, { error, value }) {
  if (object(error) && typeof error["code"] === "string" && typeof error["message"] === "string") {
    call.code?.reject(Object.assign(new Error(error["message"]), { code: error["code"] }));
  } else {
    call.code?.resolve(typeof value === "string" ? value : undefined);
  }
}

/**
 * @param {MacuseSessionLike} session
 * @param {number} id
 * @param {Call} call
 * @param {string} tool
 * @param {Record<string, unknown>} params
 * @param {Send} send
 */
async function dispatch(session, id, call, tool, params, send) {
  /** @type {SessionCallOptions} */
  const options = {
    signal: call.controller.signal,
    cwd: typeof params["cwd"] === "string" ? params["cwd"] : undefined,
    timeoutMs: typeof params["timeoutMs"] === "number" ? params["timeoutMs"] : undefined,
  };
  if (params["privateCode"] === true) {
    options.requestCode = (host, signal) => requestCode(send, id, call, host, signal);
  }
  const result = await session.callTool(tool, params["input"], options);
  if (!call.controller.signal.aborted) {
    send({ id, result });
  }
}

// Match the worker's PipeTransport cap and check it before retaining an incomplete frame.
async function* inputLines() {
  const limit = constants.MAX_STRING_LENGTH;
  const empty = Buffer.alloc(0);
  let pending = empty;
  let bytes = 0;
  for await (const data of process.stdin) {
    const chunk = /** @type {unknown} */ (data);
    if (!Buffer.isBuffer(chunk)) {
      continue;
    }
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      const length = bytes + end - start;
      if (length > limit) {
        throw new Error("Macuse bridge input frame exceeds the byte limit.");
      }
      if (bytes === 0 && newline !== -1) {
        yield chunk.toString("utf8", start, end);
      } else {
        // A partial frame owns its bytes, not the backing buffers of every stdin chunk.
        if (length > pending.length) {
          const grown = Buffer.alloc(Math.min(limit, Math.max(4096, pending.length * 2, length)));
          pending.copy(grown, 0, 0, bytes);
          pending = grown;
        }
        chunk.copy(pending, bytes, start, end);
        bytes = length;
        if (newline === -1) {
          break;
        }
        const line = pending.toString("utf8", 0, bytes);
        pending = empty;
        bytes = 0;
        yield line;
      }
      start = newline + 1;
    }
  }
  if (bytes !== 0) {
    yield pending.toString("utf8", 0, bytes);
  }
}

/** @param {string} line */
function parseFrame(line) {
  if (line.trim() === "") {
    return null;
  }
  try {
    const frame = /** @type {unknown} */ (JSON.parse(line));
    if (object(frame) && frame["jsonrpc"] === "2.0" && object(frame["params"])) {
      return { id: frame["id"], method: frame["method"], params: frame["params"] };
    }
  } catch {
    // A malformed line does not interrupt other calls on the same pipe.
  }
  return null;
}

/** @param {string} message */
function writeDiagnostic(message) {
  if (!process.stderr.writableNeedDrain) {
    process.stderr.write(`${message}\n`);
  }
}

/** @param {() => void} stopInput */
function bridgeOutput(stopInput) {
  let failed = false;
  let overflowed = false;
  const stop = () => {
    failed = true;
    stopInput();
  };
  process.stdout.on("error", stop);
  /** @type {Send} */
  const send = (frame) => {
    if (failed) {
      return;
    }
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`;
    // Keep the only queue in the Writable, including the write currently blocked on the pipe.
    const queuedBytes = process.stdout.writableLength;
    if (queuedBytes + Buffer.byteLength(line) > MAX_QUEUED_OUTPUT_BYTES) {
      overflowed = true;
      writeDiagnostic("Macuse bridge output queue exceeds the byte limit.");
      stop();
      return;
    }
    process.stdout.write(Buffer.from(line));
  };
  return {
    send,
    exitIfOverflowed() {
      if (overflowed) {
        // Node leaves stdio descriptors open on destroy; a stalled reader can otherwise keep us alive.
        process.exit(1);
      }
    },
  };
}

/** @param {{ exitIfOverflowed: () => void }} output @param {ShutdownSignal | undefined} signal */
function exitAfterShutdown(output, signal) {
  output.exitIfOverflowed();
  if (signal !== undefined) {
    // Node leaves stdio descriptors open on destroy; exit after cleanup even if stdout is blocked.
    process.exit(shutdownExitCode(signal));
  }
}

/** @param {MacuseSessionLike} session */
async function serve(session) {
  /** @type {Map<number, Call>} */
  const calls = new Map();
  let inputFailed = false;
  /** @type {ShutdownSignal | undefined} */
  let shutdownSignal;
  const isInputFailed = () => inputFailed;
  const stopInput = () => {
    inputFailed = true;
    process.stdin.destroy();
  };
  /** @param {ShutdownSignal} signal */
  const onShutdownSignal = (signal) => {
    shutdownSignal ??= signal;
    stopInput();
  };
  process.stdin.on("error", stopInput);
  const output = bridgeOutput(stopInput);
  const { send } = output;
  /** @param {number} id @param {number} code @param {string} message */
  const fail = (id, code, message) => send({ id, error: { code, message } });
  SHUTDOWN_SIGNALS.forEach((signal) => {
    process.on(signal, onShutdownSignal);
  });
  try {
    send({ method: "ready" });
    for await (const line of inputLines()) {
      if (isInputFailed()) {
        break;
      }
      const frame = parseFrame(line);
      if (frame === null) {
        continue;
      }
      const { params } = frame;
      if (
        frame.method === "call" &&
        typeof frame.id === "number" &&
        typeof params["tool"] === "string"
      ) {
        const { id } = frame;
        if (calls.has(id)) {
          // The response ID belongs to the original call.
          writeDiagnostic(`Ignoring duplicate active Macuse call ID ${id}.`);
          continue;
        }
        const call = { controller: new AbortController() };
        calls.set(id, call);
        // Keep reading so cancellation and code answers are handled while a tool is in flight.
        void dispatch(session, id, call, params["tool"], params, send)
          .catch(() => {
            if (!call.controller.signal.aborted) {
              fail(id, -32603, "Macuse on the target Mac failed during the call.");
            }
          })
          .finally(() => {
            if (calls.get(id) === call) {
              calls.delete(id);
            }
          });
      } else if (typeof params["id"] === "number") {
        const call = calls.get(params["id"]);
        if (call === undefined) {
          continue;
        }
        if (frame.method === "cancel") {
          calls.delete(params["id"]);
          cancel(call);
        } else if (frame.method === "code/answer") {
          answerCode(call, params);
        }
      }
    }
  } catch (error) {
    if (!isInputFailed()) {
      throw error;
    }
  } finally {
    for (const call of calls.values()) {
      cancel(call);
    }
    calls.clear();
    try {
      await session.stop();
    } finally {
      process.stdin.off("error", stopInput);
      SHUTDOWN_SIGNALS.forEach((signal) => {
        process.off(signal, onShutdownSignal);
      });
      exitAfterShutdown(output, shutdownSignal);
    }
  }
}

/** @param {unknown} value @returns {value is MacuseSessionLike} */
function isSession(value) {
  return (
    object(value) && typeof value["callTool"] === "function" && typeof value["stop"] === "function"
  );
}

/** @param {unknown} value @returns {value is new (options: SessionOptions) => unknown} */
function isSessionConstructor(value) {
  if (typeof value !== "function") {
    return false;
  }
  const prototype = /** @type {unknown} */ (value.prototype);
  return (
    object(prototype) &&
    typeof prototype["callTool"] === "function" &&
    typeof prototype["stop"] === "function"
  );
}

async function main() {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Macuse needs arm64 Node.js on the target Mac.");
  }
  const path = installedSession();
  /** @type {unknown} */
  const loaded = await import(pathToFileURL(path).href);
  const Session = object(loaded) ? loaded["MacuseSession"] : undefined;
  if (!isSessionConstructor(Session)) {
    throw new Error(
      "The Macuse installation on this Mac does not provide a session. Update Macuse.",
    );
  }
  const settings = /** @type {unknown} */ (JSON.parse(process.argv[1] ?? "{}"));
  const idle = object(settings) ? settings["idleTimeoutMs"] : undefined;
  const prompts = object(settings) ? settings["promptOnFirstUse"] : undefined;
  const session = new Session({
    idleTimeoutMs: typeof idle === "number" ? idle : undefined,
    promptOnFirstUse: typeof prompts === "boolean" ? prompts : undefined,
  });
  if (!isSession(session)) {
    throw new Error(
      "The Macuse installation on this Mac does not provide a session. Update Macuse.",
    );
  }
  await serve(session);
}

main().catch((/** @type {unknown} */ error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
