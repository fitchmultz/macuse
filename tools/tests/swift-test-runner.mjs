import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { swiftTestArgs } from "../../lib/helper-build.mjs";

const MAX_STDOUT_CHARS = 262_144;
const MAX_STDERR_CHARS = 65_536;
const DEFAULT_COMPILE_TIMEOUT_MS = 180_000;
const DEFAULT_RUN_TIMEOUT_MS = 30_000;
const SUITE_OVERHEAD_MS = 30_000;

/**
 * @typedef {{
 *   name: string,
 *   options: { optimize?: boolean, sanitize?: "address" | "thread" | null },
 *   env: NodeJS.ProcessEnv,
 * }} SwiftTestMode
 */

/**
 * @typedef {{
 *   timeoutMs: number,
 *   env?: NodeJS.ProcessEnv | undefined,
 *   signal?: AbortSignal | undefined,
 * }} RunSwiftCommandOptions
 */

/**
 * @typedef {{
 *   prefix: string,
 *   binaryName: string,
 *   compileArgs: readonly string[],
 *   compileTimeoutMs?: number | undefined,
 *   runTimeoutMs?: number | undefined,
 *   isolateTmpdir?: boolean | undefined,
 *   binaryArgs?: ((dir: string) => string[]) | undefined,
 *   checkOutput: (stdout: string) => void,
 * }} SwiftTestSuiteConfig
 */

/** @type {readonly SwiftTestMode[]} */
export const MODES = Object.freeze([
  { name: "release (-O)", options: { optimize: true }, env: {} },
  {
    name: "ASan",
    options: { sanitize: "address" },
    env: { ASAN_OPTIONS: "halt_on_error=1:abort_on_error=1:detect_leaks=0" },
  },
  {
    name: "TSan",
    options: { sanitize: "thread" },
    env: { TSAN_OPTIONS: "halt_on_error=1" },
  },
]);

class InterruptedCommandError extends Error {
  /**
   * @param {string} message
   * @param {NodeJS.Signals} signal
   */
  constructor(message, signal) {
    super(message);
    this.name = "InterruptedCommandError";
    this.signal = signal;
  }
}

/**
 * @param {string} relative
 * @returns {string}
 */
export function repoTestPath(relative) {
  return fileURLToPath(new URL(relative, import.meta.url));
}

/**
 * @param {number} [compileTimeoutMs]
 * @param {number} [runTimeoutMs]
 * @returns {number}
 */
export function swiftSuiteTimeoutMs(
  compileTimeoutMs = DEFAULT_COMPILE_TIMEOUT_MS,
  runTimeoutMs = DEFAULT_RUN_TIMEOUT_MS,
) {
  return MODES.length * (compileTimeoutMs + runTimeoutMs) + SUITE_OVERHEAD_MS;
}

/**
 * @param {string} current
 * @param {string} chunk
 * @param {number} maxChars
 * @returns {string}
 */
function appendTail(current, chunk, maxChars) {
  const next = current + chunk;
  return next.length > maxChars ? next.slice(-maxChars) : next;
}

/**
 * @param {string} message
 * @param {string} stderr
 * @returns {string}
 */
function withStderrTail(message, stderr) {
  const tail = stderr.trim();
  return tail === "" ? message : `${message}\n--- stderr ---\n${tail}`;
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
function killChildGroup(child, signal) {
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<[number | null, NodeJS.Signals | null]>}
 */
function waitForChildClose(child) {
  return new Promise((resolve, reject) => {
    /** @param {Error} error */
    const onError = (error) => {
      child.off("close", onClose);
      reject(error);
    };
    /** @param {number | null} code @param {NodeJS.Signals | null} signal */
    const onClose = (code, signal) => {
      child.off("error", onError);
      resolve([code, signal]);
    };
    child.once("error", onError);
    child.once("close", onClose);
  });
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {RunSwiftCommandOptions} options
 * @returns {Promise<string>}
 */
export async function runSwiftCommand(command, args, options) {
  const { timeoutMs, env = process.env, signal: abortSignal } = options;
  abortSignal?.throwIfAborted();
  // Isolate compiler workers and test subprocesses in their own group for reaping.
  const child = spawn(command, args, {
    detached: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stdout = appendTail(stdout, chunk, MAX_STDOUT_CHARS);
  });
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stderr = appendTail(stderr, chunk, MAX_STDERR_CHARS);
  });
  /** @type {{ timedOut: boolean, aborted: boolean, signal: NodeJS.Signals | undefined }} */
  const state = { timedOut: false, aborted: false, signal: undefined };
  const timeout = setTimeout(() => {
    state.timedOut = true;
    killChildGroup(child, "SIGKILL");
  }, timeoutMs);
  const onAbort = () => {
    state.aborted = true;
    clearTimeout(timeout);
    killChildGroup(child, "SIGKILL");
  };
  abortSignal?.addEventListener("abort", onAbort, { once: true });
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM"]);
  /** @param {NodeJS.Signals} signal */
  function onSignal(signal) {
    detach();
    state.signal = signal;
    process.exitCode = 128 + constants.signals[signal];
    clearTimeout(timeout);
    killChildGroup(child, "SIGKILL");
  }
  const detach = () => {
    abortSignal?.removeEventListener("abort", onAbort);
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
  };
  for (const signal of signals) {
    process.on(signal, onSignal);
  }
  const isSwiftCompile =
    (command === "xcrun" || command === "/usr/bin/xcrun") && args[0] === "swiftc";
  try {
    const result = await waitForChildClose(child);
    if (state.signal !== undefined) {
      throw new InterruptedCommandError(
        withStderrTail(`${command} interrupted by ${state.signal}`, stderr),
        state.signal,
      );
    }
    if (state.aborted) {
      throw new Error(withStderrTail(`${command} aborted`, stderr), { cause: abortSignal?.reason });
    }
    assert.ok(!state.timedOut, withStderrTail(`${command} timed out after ${timeoutMs}ms`, stderr));
    assert.deepEqual(
      result,
      [0, null],
      withStderrTail(`${command} failed (${String(result[0])}/${String(result[1])})`, stderr),
    );
    if (isSwiftCompile) {
      assert.doesNotMatch(
        `${stdout}\n${stderr}`,
        /ActorIsolatedCall/u,
        withStderrTail(
          `${command} emitted Swift ActorIsolatedCall diagnostic (not promoted by -warnings-as-errors)`,
          `${stdout}\n${stderr}`,
        ),
      );
    }
    return stdout;
  } finally {
    clearTimeout(timeout);
    detach();
  }
}

/**
 * @param {import("node:test").TestContext} t
 * @param {SwiftTestSuiteConfig} config
 * @returns {Promise<void>}
 */
export async function runSwiftTestModes(t, config) {
  const compileTimeoutMs = config.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
  const runTimeoutMs = config.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const isolateTmpdir = config.isolateTmpdir ?? true;
  /** @type {NodeJS.Signals | undefined} */
  let interruptedSignal;

  for (const mode of MODES) {
    if (interruptedSignal !== undefined) {
      break;
    }
    await t.test(mode.name, async (subtest) => {
      const dir = await mkdtemp(join(tmpdir(), config.prefix));
      subtest.after(() => rm(dir, { recursive: true, force: true }));
      const binary = join(dir, config.binaryName);
      try {
        await runSwiftCommand(
          "xcrun",
          [...swiftTestArgs(mode.options), ...config.compileArgs, "-o", binary],
          { timeoutMs: compileTimeoutMs, signal: subtest.signal },
        );
        const env = {
          ...process.env,
          ...(isolateTmpdir ? { TMPDIR: dir } : {}),
          ...mode.env,
        };
        const args = config.binaryArgs === undefined ? [] : config.binaryArgs(dir);
        const stdout = await runSwiftCommand(binary, args, {
          timeoutMs: runTimeoutMs,
          env,
          signal: subtest.signal,
        });
        config.checkOutput(stdout);
      } catch (error) {
        if (error instanceof InterruptedCommandError) {
          interruptedSignal = error.signal;
        }
        throw error;
      }
    });
  }
}
