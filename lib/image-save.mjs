import { hash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

/** @typedef {import("./image-save.mjs").ScreenshotImage} ScreenshotImage */
/** @typedef {import("./image-save.mjs").SavedImage} SavedImage */

/**
 * Save a PNG or JPEG screenshot to a new private file and verify its bytes.
 * @param {string} cwd
 * @param {string} saveImagePath
 * @param {ScreenshotImage} image
 * @returns {Promise<SavedImage>}
 */
export async function saveImage(cwd, saveImagePath, image) {
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.toString("base64") !== image.data) {
    throw new Error("Screenshot data is not valid base64.");
  }
  const metadata = verifiedMetadata(image, bytes);
  const path = resolve(cwd, saveImagePath.replace(/^~(?=\/|$)/, homedir()));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  const written = await readFile(path);
  if (!written.equals(bytes)) {
    throw new Error(`Saved screenshot bytes differ from the returned screenshot: ${path}`);
  }
  return { path, bytes: written.length, sha256: hash("sha256", written, "hex"), ...metadata };
}

/**
 * @param {ScreenshotImage} image
 * @param {Buffer} bytes
 * @returns {Pick<SavedImage, "mimeType" | "width" | "height">}
 */
function verifiedMetadata(image, bytes) {
  const png = pngSize(bytes);
  const mimeType = png === undefined ? "image/jpeg" : "image/png";
  const size = png ?? jpegSize(bytes);
  if (mimeType !== image.mimeType || size === undefined || Math.min(size.width, size.height) < 1) {
    throw new Error(`Screenshot data has no valid ${image.mimeType} header and dimensions.`);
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
