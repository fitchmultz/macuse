import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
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
import { dirname, resolve } from "node:path";

export { monitorChild, runCommand, withCleanup, withSignals } from "../lib/process-signals.mjs";
export { firstText, markdownTable } from "../lib/text-format.mjs";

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

/**
 * Sync the parent directory after an atomic rename so the new directory entry is crash-durable.
 * Unlistable directories (e.g. mode 0o300) cannot be opened with O_RDONLY and are skipped.
 * @param {string} dir
 * @returns {void}
 */
function syncParentDirSync(dir) {
  /** @type {number} */
  let dirFd;
  try {
    dirFd = openSync(dir, fsConstants.O_RDONLY);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM" || error.code === "EISDIR")
    ) {
      return;
    }
    throw error;
  }
  using _dir = { [Symbol.dispose]: () => closeSync(dirFd) };
  fsyncSync(dirFd);
}

/** @param {string} path @param {string} content @param {number} [mode] */
export function writeAtomic(path, content, mode = 0o666) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const target = entry === undefined ? path : realpathSync.native(path);
  const previous = entry?.isSymbolicLink() === true ? statSync(target) : entry;
  const parent = dirname(target);
  const staged = resolve(parent, `.macuse-${randomUUID()}`);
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
  syncParentDirSync(parent);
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
