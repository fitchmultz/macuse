import { spawnSync } from "node:child_process";
import { addAbortListener } from "node:events";
import { constants } from "node:os";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");

/**
 * @typedef {{
 *   cwd?: string | undefined;
 *   env?: Record<string, string> | undefined;
 *   input?: string | undefined;
 *   timeoutMs?: number | undefined;
 *   maxBuffer?: number | undefined;
 * }} RunCommandOptions
 */

/**
 * @typedef {{
 *   name: string;
 *   command: string;
 *   args: string[];
 *   cwd: string;
 *   durationMs: number;
 *   status: number | null;
 *   signal: NodeJS.Signals | null;
 *   error: string | null;
 *   stdout: string;
 *   stderr: string;
 *   ok: boolean;
 * }} RunCommandResult
 */

/**
 * Normalize spawn output. Node types declare stdout/stderr as strings, but a
 * failed spawn returns undefined at runtime.
 * @param {string | undefined} value
 * @returns {string}
 */
const spawnText = (value) => value ?? "";

/**
 * @param {string} name
 * @param {string} command
 * @param {string[]} [args]
 * @param {RunCommandOptions} [opts]
 * @returns {RunCommandResult}
 */
export function runCommand(name, command, args = [], opts = {}) {
  const started = Date.now();
  const cwd = opts.cwd ?? REPO_ROOT;
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    input: opts.input,
    killSignal: "SIGKILL",
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: opts.maxBuffer ?? 20 * 1024 * 1024,
  });
  return {
    name,
    command,
    args,
    cwd,
    durationMs: Date.now() - started,
    status: result.status,
    signal: result.signal,
    error: result.error ? result.error.message : null,
    stdout: spawnText(result.stdout),
    stderr: spawnText(result.stderr),
    ok: !result.error && result.status === 0,
  };
}

/** @template T @param {(controller: AbortController) => Promise<T>} run */
export async function withSignals(run) {
  const controller = new AbortController();
  const state = { signalled: false };
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  const detach = () => {
    for (const signal of signals) {
      process.off(signal, cancel);
    }
  };
  /** @param {NodeJS.Signals} signal */
  const cancel = (signal) => {
    detach();
    state.signalled = true;
    process.exitCode = 128 + constants.signals[signal];
    controller.abort();
  };
  for (const signal of signals) {
    process.on(signal, cancel);
  }
  try {
    const result = await run(controller);
    return state.signalled ? undefined : result;
  } catch (error) {
    if (!state.signalled) {
      throw error;
    }
    if (!(error instanceof Error && error.name === "AbortError")) {
      console.error(error);
    }
    return;
  } finally {
    detach();
  }
}

/** @template T @param {() => Promise<T>} run @param {() => void | Promise<void>} cleanup */
export async function withCleanup(run, cleanup) {
  let result;
  try {
    result = await run();
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      process.stderr.write(`macuse cleanup failed: ${String(cleanupError)}\n`);
    }
    throw error;
  }
  await cleanup();
  return result;
}

/** @param {import("node:child_process").ChildProcess} child @param {AbortSignal} [abort] */
export function monitorChild(child, abort) {
  const exited = child.exitCode !== null || child.signalCode !== null;
  /** @type {Error | undefined} */
  let error;
  /** @type {NodeJS.Timeout | undefined} */
  let escalation;
  /** @type {Promise<{code: number | null, signal: NodeJS.Signals | null, error: Error | undefined}>} */
  const closed = exited
    ? Promise.resolve({ code: child.exitCode, signal: child.signalCode, error: undefined })
    : new Promise((resolveClose) => {
        child.once("error", (cause) => {
          error = cause;
        });
        child.once("close", (code, signal) => {
          listener?.[Symbol.dispose]();
          clearTimeout(escalation);
          resolveClose({ code, signal, error });
        });
      });
  const terminate = () => {
    if (child.exitCode === null && child.signalCode === null && escalation === undefined) {
      child.kill("SIGTERM");
      escalation = setTimeout(() => child.kill("SIGKILL"), 1000);
    }
  };
  const listener = exited || abort === undefined ? undefined : addAbortListener(abort, terminate);
  const stop = async () => {
    terminate();
    const result = await closed;
    if (result.error !== undefined) {
      throw result.error;
    }
  };
  return { closed, terminate, stop };
}
