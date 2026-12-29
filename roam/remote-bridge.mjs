// Sent to the target's Node process by Roam. Only the installed Macuse session and Node builtins run there.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/** @import { SessionCallOptions } from "../lib/macuse-session.mjs" */
/** @import { MacuseSessionLike } from "../lib/durable/types.d.mts" */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function installedSession() {
  const configured = process.env.PI_CODING_AGENT_DIR;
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
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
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

/** @param {Record<string, unknown>} frame */
function send(frame) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
}

/** @param {number} id @param {string} message */
function fail(id, message) {
  send({ id, error: { code: -32603, message } });
}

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

/** @param {number} id @param {Call} call @param {string} host @param {AbortSignal} signal */
async function requestCode(id, call, host, signal) {
  if (signal.aborted) {
    return;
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
  if (object(error) && typeof error.code === "string" && typeof error.message === "string") {
    call.code?.reject(Object.assign(new Error(error.message), { code: error.code }));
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
 */
async function dispatch(session, id, call, tool, params) {
  /** @type {SessionCallOptions} */
  const options = {
    signal: call.controller.signal,
    cwd: typeof params.cwd === "string" ? params.cwd : undefined,
    timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
  };
  if (params.privateCode === true) {
    options.requestCode = (host, signal) => requestCode(id, call, host, signal);
  }
  const result = await session.callTool(tool, params.input, options);
  if (!call.controller.signal.aborted) {
    send({ id, result });
  }
}

/** @param {MacuseSessionLike} session */
async function serve(session) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  /** @type {Map<number, Call>} */
  const calls = new Map();
  try {
    send({ method: "ready" });
    for await (const line of lines) {
      const frame = /** @type {unknown} */ (JSON.parse(line));
      if (!object(frame) || frame.jsonrpc !== "2.0" || !object(frame.params)) {
        continue;
      }
      const { params } = frame;
      if (
        frame.method === "call" &&
        typeof frame.id === "number" &&
        typeof params.tool === "string"
      ) {
        const { id } = frame;
        const call = { controller: new AbortController() };
        calls.set(id, call);
        // Keep reading so cancellation and code answers are handled while a tool is in flight.
        void dispatch(session, id, call, params.tool, params)
          .catch(() => {
            if (!call.controller.signal.aborted) {
              fail(id, "Macuse on the target Mac failed during the call.");
            }
          })
          .finally(() => calls.delete(id));
      } else if (typeof params.id === "number") {
        const call = calls.get(params.id);
        if (call === undefined) {
          continue;
        }
        if (frame.method === "cancel") {
          cancel(call);
        } else if (frame.method === "code/answer") {
          answerCode(call, params);
        }
      }
    }
  } finally {
    lines.close();
    for (const call of calls.values()) {
      cancel(call);
    }
    await session.stop();
  }
}

/** @param {unknown} value @returns {value is MacuseSessionLike} */
function isSession(value) {
  return object(value) && typeof value.callTool === "function" && typeof value.stop === "function";
}

async function main() {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("Macuse needs arm64 Node.js on the target Mac.");
  }
  const path = installedSession();
  /** @type {unknown} */
  const loaded = await import(pathToFileURL(path).href);
  if (!object(loaded) || typeof loaded.MacuseSession !== "function") {
    throw new Error(
      "The Macuse installation on this Mac does not provide a session. Update Macuse.",
    );
  }
  const settings = /** @type {unknown} */ (JSON.parse(process.argv[1] ?? "{}"));
  const idle = object(settings) ? settings.idleTimeoutMs : undefined;
  const prompts = object(settings) ? settings.promptOnFirstUse : undefined;
  /** @type {unknown} */
  const session = Reflect.construct(loaded.MacuseSession, [
    {
      idleTimeoutMs: typeof idle === "number" ? idle : undefined,
      promptOnFirstUse: typeof prompts === "boolean" ? prompts : undefined,
    },
  ]);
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
