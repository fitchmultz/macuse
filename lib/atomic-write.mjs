import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fdatasyncSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isObject } from "./guards.mjs";

/**
 * @typedef {{
 *   mode?: number | undefined;
 *   dirMode?: number | undefined;
 * }} AtomicWriteOptions
 */

/**
 * @param {string} path
 * @returns {string}
 */
function siblingTempPath(path) {
  const dir = dirname(path);
  return join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
}

/**
 * @param {string} path
 * @param {string | Buffer} contents
 * @param {number} mode
 * @returns {Promise<void>}
 */
async function publishAtomicFile(path, contents, mode) {
  const temporary = siblingTempPath(path);
  const file = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    mode,
  );
  let published = false;
  try {
    try {
      await file.writeFile(contents);
      await file.chmod(mode);
      await file.datasync();
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
    await file.close();
    // POSIX rename replaces a symlink itself without following it.
    await rename(temporary, path);
    published = true;
  } finally {
    if (!published) {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

const ignorableDirectoryOpenErrors = new Set(["EACCES", "EPERM", "EISDIR"]);

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isIgnorableDirectoryOpenError(error) {
  return (
    isObject(error) &&
    typeof error["code"] === "string" &&
    ignorableDirectoryOpenErrors.has(error["code"])
  );
}

/**
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function syncDirectory(dir) {
  let directory;
  try {
    directory = await open(dir, constants.O_RDONLY);
  } catch (error) {
    if (isIgnorableDirectoryOpenError(error)) {
      return;
    }
    throw error;
  }
  let synced = false;
  try {
    await directory.sync();
    synced = true;
  } finally {
    if (synced) {
      await directory.close();
    } else {
      await directory.close().catch(() => undefined);
    }
  }
}

/**
 * Write a file via sibling temp file, file datasync, atomic rename, and parent directory sync.
 * @param {string} path
 * @param {string | Buffer} contents
 * @param {AtomicWriteOptions} [options]
 * @returns {Promise<void>}
 */
export async function writeAtomicFile(path, contents, options) {
  const mode = options?.mode ?? 0o600;
  const dirMode = options?.dirMode ?? 0o700;
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: dirMode });
  await publishAtomicFile(path, contents, mode);
  await syncDirectory(dir);
}

/**
 * @param {string} path
 * @returns {void}
 */
function tryUnlinkSync(path) {
  try {
    unlinkSync(path);
  } catch {
    // Cleanup must not mask the primary outcome or error.
  }
}

/**
 * @param {number} fd
 * @returns {void}
 */
function tryCloseSync(fd) {
  try {
    closeSync(fd);
  } catch {
    // Preserve the primary error.
  }
}

/**
 * @param {string} dir
 * @returns {void}
 */
function syncDirectorySync(dir) {
  let dirFd;
  try {
    dirFd = openSync(dir, constants.O_RDONLY);
  } catch (error) {
    if (isIgnorableDirectoryOpenError(error)) {
      return;
    }
    throw error;
  }
  let synced = false;
  try {
    fsyncSync(dirFd);
    synced = true;
  } finally {
    if (synced) {
      closeSync(dirFd);
    } else {
      tryCloseSync(dirFd);
    }
  }
}

/**
 * Exclusively publish a complete file via synced temp file, hard link, and parent directory sync.
 * Returns true if this caller created the destination, or false if the destination already existed.
 * @param {string} path
 * @param {string | Buffer} contents
 * @param {AtomicWriteOptions} [options]
 * @returns {boolean}
 */
export function writeExclusiveFileSync(path, contents, options) {
  const mode = options?.mode ?? 0o600;
  const dirMode = options?.dirMode ?? 0o700;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: dirMode });
  const temporary = siblingTempPath(path);
  let created = false;
  try {
    const fd = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      mode,
    );
    created = true;
    try {
      writeFileSync(fd, contents);
      fchmodSync(fd, mode);
      fdatasyncSync(fd);
    } catch (error) {
      tryCloseSync(fd);
      throw error;
    }
    closeSync(fd);
    linkSync(temporary, path);
  } catch (error) {
    if (created && isObject(error) && error["code"] === "EEXIST") {
      return false;
    }
    throw error;
  } finally {
    if (created) {
      tryUnlinkSync(temporary);
    }
  }
  syncDirectorySync(dir);
  return true;
}
