import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isObject } from "./guards.mjs";

// https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
// Chrome's 32-bit length is in native byte order (little-endian on Apple Silicon).
export const toBrowser = 1024 * 1024;
export const fromBrowser = 64 * toBrowser;

/** @param {boolean} create */
export async function linkDirectory(create) {
  const path = join(homedir(), "Library", "Application Support", "macuse", "links");
  if (create) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
    throw new Error("Macuse browser links require a private directory owned by this user.");
  }
  return path;
}

/**
 * Use the same frames on the local socket and stdio. Node buffers partial reads;
 * keep the original bytes for forwarding without re-encoding large replies.
 * @param {import('node:stream').Readable} input
 * @param {number} limit
 * @param {(id: string, message: Record<string, unknown>, header: Buffer, body: Buffer) => void} receive
 */
export function readFrames(input, limit, receive) {
  /** @type {Buffer | undefined} */
  let header;
  const read = () => {
    if (header === undefined) {
      const bytes = /** @type {unknown} */ (input.read(4));
      if (!Buffer.isBuffer(bytes)) {
        return false;
      }
      header = bytes;
    }
    const size = header.readUInt32LE();
    if (size === 0 || size > limit) {
      throw new Error("Invalid browser message length.");
    }
    const body = /** @type {unknown} */ (input.read(size));
    if (!Buffer.isBuffer(body)) {
      return false;
    }
    const message = /** @type {unknown} */ (JSON.parse(body.toString("utf8")));
    if (body.length !== size || !isObject(message) || typeof message.id !== "string") {
      throw new Error("Invalid browser message.");
    }
    receive(message.id, message, header, body);
    header = undefined;
    return true;
  };
  input.on("readable", () => {
    try {
      while (read()) {
        // A single pipe read can contain several complete messages.
      }
    } catch {
      input.destroy(new Error("Invalid browser message."));
    }
  });
}
