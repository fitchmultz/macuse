import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { addAbortListener } from "node:events";
import { constants } from "node:os";
import { dirname, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "..");

/** Canonical package version. Single source of truth; read from package.json once. */
export const VERSION = (() => {
  try {
    const pkg = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"))
    );
    if (typeof pkg === "object" && pkg !== null && "version" in pkg) {
      const version = pkg.version;
      if (typeof version === "string") {
        return version;
      }
    }
  } catch (cause) {
    throw new Error(`macuse: could not read version from ${resolve(REPO_ROOT, "package.json")}`, {
      cause,
    });
  }
  throw new Error(`macuse: could not read version from ${resolve(REPO_ROOT, "package.json")}`);
})();

/**
 * @param {string} path
 * @returns {void}
 */
export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

/** @param {string} path @param {string} content @param {number} [mode] */
export function writeAtomic(path, content, mode = 0o666) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const target = entry === undefined ? path : realpathSync.native(path);
  const previous = entry?.isSymbolicLink() === true ? statSync(target) : entry;
  const staged = resolve(dirname(target), `.macuse-${randomUUID()}`);
  const fd = openSync(staged, "wx", previous === undefined ? mode : 0o600);
  using _staged = { [Symbol.dispose]: () => rmSync(staged, { force: true }) };
  {
    using _file = { [Symbol.dispose]: () => closeSync(fd) };
    const bytes = Buffer.byteLength(content);
    if (writeSync(fd, content) !== bytes || fstatSync(fd).size !== bytes) {
      throw new Error(`Short write while saving ${path}.`);
    }
    if (previous !== undefined) {
      fchmodSync(fd, previous.mode & 0o777);
    }
    fsyncSync(fd);
  }
  renameSync(staged, target);
}

/**
 * @param {string} path
 * @param {unknown} value
 * @throws {TypeError} If the value cannot be serialized as JSON.
 */
export function writeJsonFile(path, value) {
  const json = /** @type {string | undefined} */ (JSON.stringify(value, null, 2));
  if (json === undefined) {
    throw new TypeError("Expected a JSON-serializable value.");
  }
  ensureDir(dirname(path));
  writeAtomic(path, `${json}\n`);
}

/**
 * First nonempty text value, or null. Preserves the explicit `||` fallback order
 * for null and empty-string values.
 * @param {(string | null | undefined)[]} values
 * @returns {string | null}
 */
export const firstText = (values) =>
  values.find((value) => typeof value === "string" && value.length > 0) ?? null;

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
 * @param {import("./macuse-utils.mjs").RunCommandOptions} [opts]
 * @returns {import("./macuse-utils.mjs").RunCommandResult}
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

/** @param {import("../lib/macuse-session.mjs").MacuseSession} session @param {AbortSignal} signal */
export function validationSession(session, signal) {
  return {
    signal,
    /** @param {string} tool @param {unknown} input */
    callTool(tool, input) {
      signal.throwIfAborted();
      return session.callTool(tool, input, { signal });
    },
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

/**
 * Render any report cell value as text. Primitives keep their String()
 * representation; composite values render as JSON instead of `[object Object]`.
 * @param {unknown} value
 * @returns {string}
 */
function cellText(value) {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    const json = /** @type {unknown} */ (JSON.stringify(value));
    return typeof json === "string" ? json : "[object]";
  } catch {
    return "[object]";
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function markdownEscape(value) {
  return cellText(value)
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replace(/\r\n|\r|\n/gu, "<br>");
}

/**
 * @param {unknown[]} headers
 * @param {unknown[][]} rows
 * @returns {string}
 */
export function markdownTable(headers, rows) {
  const header = `| ${headers.map(markdownEscape).join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map(markdownEscape).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}
