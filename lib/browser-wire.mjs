import { hash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isObject } from "./guards.mjs";

// https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
// Chrome's 32-bit length is in native byte order (little-endian on Apple Silicon).
export const toBrowser = 1024 * 1024;
export const fromBrowser = 64 * toBrowser;
export const chunkMaxTotal = 256;

// https://developer.chrome.com/docs/extensions/reference/manifest/version
/** @param {unknown} value */
export function manifestVersion(value) {
  if (typeof value !== "string") {
    return null;
  }
  const parts = value.split(".");
  return parts.length <= 4 &&
    parts.every((part) => /^(?:0|[1-9]\d{0,4})$/u.test(part) && Number(part) <= 65535) &&
    parts.some((part) => part !== "0")
    ? value
    : null;
}

// Shared by the native host registration and the installed host's launch-origin lookup.
export const extensionIdsByInstallation = {
  unpacked: "hgifihkifpfjeiikcjdopoohnckhfmma", // browser/manifest.json public key.
  store: "nbjndgjgnjgibbdkofmeppjoakpfdjhl", // Chrome Web Store: unlisted listing.
};

/** @param {boolean} create */
export async function linkDirectory(create) {
  const home = homedir();
  const uid = process.getuid?.();
  let path = join(home, "Library", "Application Support", "macuse", "links");
  // macOS sys/un.h: sockaddr_un.sun_path[104]. Node checks the entire UTF-8 path.
  // https://nodejs.org/api/net.html#identifying-paths-for-ipc-connections
  if (Buffer.byteLength(join(path, "0000000000000000.sock")) > 104) {
    // The browser and its clients need the same location even with different TMPDIRs.
    path = join("/tmp", `macuse-${String(uid)}-${hash("sha256", home, "base64url")}`);
  }
  if (create) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) {
    throw new Error("Macuse browser links require a private directory owned by this user.");
  }
  return path;
}

/** @param {import('node:stream').Readable} input @param {number} limit */
function readHeader(input, limit) {
  const bytes = /** @type {unknown} */ (input.read(4));
  if (!Buffer.isBuffer(bytes)) {
    return;
  }
  if (bytes.length !== 4) {
    throw new Error("Invalid browser message length.");
  }
  const size = bytes.readUInt32LE();
  if (size === 0 || size > limit) {
    throw new Error("Invalid browser message length.");
  }
  return { bytes, size };
}

/**
 * Use the same frames on the local socket and stdio. Node buffers partial reads;
 * keep the original bytes for forwarding without re-encoding large replies.
 * @param {import('node:stream').Readable} input
 * @param {number} limit
 * @param {(id: string, message: Record<string, unknown>, header: Buffer, body: Buffer) => void} receive
 * @param {() => void} [onEnd]
 */
export function readFrames(input, limit, receive, onEnd) {
  /** @type {{bytes: Buffer, size: number} | undefined} */
  let header;
  const read = () => {
    let body;
    let message;
    let bytes;
    try {
      header ??= readHeader(input, limit);
      if (header === undefined) {
        return false;
      }
      body = /** @type {unknown} */ (input.read(header.size));
      if (!Buffer.isBuffer(body)) {
        return false;
      }
      if (body.length !== header.size) {
        throw new Error("Invalid browser message.");
      }
      message = /** @type {unknown} */ (JSON.parse(body.toString("utf8")));
      if (!isObject(message) || typeof message["id"] !== "string" || message["id"] === "") {
        throw new Error("Invalid browser message.");
      }
      bytes = header.bytes;
      header = undefined;
    } catch (cause) {
      input.destroy(new Error("Invalid browser message.", { cause }));
      return false;
    }
    receive(message["id"], message, bytes, body);
    return !input.destroyed;
  };
  input.on("readable", () => {
    while (!input.destroyed && read()) {
      // A single pipe read can contain several complete messages.
    }
  });
  input.once("end", () => {
    // Node returns short reads for buffered bytes at EOF. A header with no body
    // bytes remains pending because read() returns null instead.
    if (header !== undefined) {
      input.destroy(new Error("Truncated browser message."));
      return;
    }
    onEnd?.();
  });
}
