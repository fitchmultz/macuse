import { hash } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import writeFileAtomic from "write-file-atomic";

/** @typedef {import("./image-save.mjs").ScreenshotImage} ScreenshotImage */
/** @typedef {import("./image-save.mjs").SavedImage} SavedImage */
/** @typedef {import("./image-save.mjs").ImageSaveOptions} ImageSaveOptions */

// Keep raw bytes out of the JSON reply while preserving the inline image contract.
/** @type {WeakMap<object, Buffer>} */
const transferredBytes = new WeakMap();

/** @param {Record<string, unknown>} screenshot @param {Buffer} bytes */
export function attachTransferredImageBytes(screenshot, bytes) {
  if (screenshot.bytes !== undefined && screenshot.bytes !== bytes.length) {
    throw new Error("Screenshot transfer size does not match the returned metadata.");
  }
  verifiedMetadata(bytes, screenshot.mimeType, screenshot);
  Reflect.deleteProperty(screenshot, "imageTransferFile");
  Object.assign(screenshot, { base64: bytes.toString("base64") });
  transferredBytes.set(screenshot, bytes);
}

/** @param {unknown} screenshot */
export function takeTransferredImageBytes(screenshot) {
  if (typeof screenshot !== "object" || screenshot === null) {
    return;
  }
  const bytes = transferredBytes.get(screenshot);
  transferredBytes.delete(screenshot);
  return bytes;
}

/**
 * Save a verified PNG or JPEG screenshot as a private file.
 * @param {string} cwd
 * @param {string} saveImagePath
 * @param {ScreenshotImage} image
 * @param {boolean} [overwrite]
 * @returns {Promise<SavedImage>}
 */
export async function saveImage(cwd, saveImagePath, image, overwrite = true) {
  const { data, mimeType, ...size } = image;
  return saveImageBase64(data, mimeType, saveImagePath, { ...size, cwd, overwrite });
}

/**
 * @param {string} data
 * @param {ScreenshotImage["mimeType"]} mimeType
 * @param {string} savePath
 * @param {ImageSaveOptions} [options]
 */
export async function saveImageBase64(data, mimeType, savePath, options) {
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) {
    throw new Error("Screenshot data is not valid base64.");
  }
  return saveImageBytes(bytes, mimeType, savePath, options);
}

/**
 * @param {Buffer} bytes
 * @param {ScreenshotImage["mimeType"]} mimeType
 * @param {string} savePath
 * @param {ImageSaveOptions} [options]
 * @returns {Promise<SavedImage>}
 */
export async function saveImageBytes(bytes, mimeType, savePath, options = {}) {
  const metadata = verifiedMetadata(bytes, mimeType, options);
  const { cwd = process.cwd(), overwrite = true } = options;
  const path = resolve(cwd, savePath.replace(/^~(?=\/|$)/, homedir()));
  await mkdir(dirname(path), { recursive: true });
  if (overwrite) {
    await writeFileAtomic(path, bytes, { mode: 0o600 });
  } else {
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(bytes);
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    } finally {
      await file.close();
    }
  }
  return { path, bytes: bytes.length, sha256: hash("sha256", bytes, "hex"), ...metadata };
}

/**
 * @param {Buffer} bytes
 * @param {unknown} expectedType
 * @param {{width?: unknown, height?: unknown}} image
 * @returns {Pick<SavedImage, "mimeType" | "width" | "height">}
 */
function verifiedMetadata(bytes, expectedType, image) {
  const png = pngSize(bytes);
  const mimeType = png === undefined ? "image/jpeg" : "image/png";
  const size = png ?? jpegSize(bytes);
  if (mimeType !== expectedType || size === undefined || Math.min(size.width, size.height) < 1) {
    throw new Error(`Screenshot data has no valid ${String(expectedType)} header and dimensions.`);
  }
  const { width, height } = size;
  if ((image.width ?? width) !== width || (image.height ?? height) !== height) {
    throw new Error("Screenshot dimensions do not match the returned metadata.");
  }
  return { mimeType, width, height };
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** @param {Buffer} bytes */
function pngSize(bytes) {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(pngSignature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return;
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const jpegFrameMarkers = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const jpegEndMarkers = new Set([0xd9, 0xda]); // End of image and start of compressed scan data.

/** @param {Buffer} bytes */
function jpegSize(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return;
  }
  let index = 2;
  while (bytes[index++] === 0xff) {
    while (bytes[index] === 0xff) {
      index++;
    }
    const marker = bytes[index++];
    if (marker === undefined || jpegEndMarkers.has(marker)) {
      break;
    }
    const length = jpegSegmentLength(bytes, index);
    if (length === undefined) {
      break;
    }
    if (length >= 8 && jpegFrameMarkers.has(marker)) {
      return { width: bytes.readUInt16BE(index + 5), height: bytes.readUInt16BE(index + 3) };
    }
    index += length;
  }
  return;
}

/** @param {Buffer} bytes @param {number} index */
function jpegSegmentLength(bytes, index) {
  if (index + 2 > bytes.length) {
    return;
  }
  const length = bytes.readUInt16BE(index);
  return length >= 2 && index + length <= bytes.length ? length : undefined;
}
