import { hash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isObject } from "./guards.mjs";

/** @typedef {import("./image-save.mjs").ScreenshotImage} ScreenshotImage */
/** @typedef {import("./image-save.mjs").SavedImage} SavedImage */

// Four concurrent Pi resize workers share a 512 MiB input and RGBA raster budget
// each. 128 MiB per raster includes an 8K UHD capture at four bytes per pixel.
const MAX_IMAGE_BYTES = 128 * 1024 * 1024;

/** @param {string} data */
function canonicalPadding(data) {
  const first = data.indexOf("=");
  if (first === -1) {
    return true;
  }
  // RFC 4648 §3.5: unused low bits of the last sextet must be zero.
  if (first === data.length - 1) {
    return "AEIMQUYcgkosw048".includes(data.charAt(first - 1));
  }
  return (
    first === data.length - 2 && data.endsWith("==") && "AQgw".includes(data.charAt(first - 1))
  );
}

/** @param {string} data @returns {Buffer} */
export function decodeImageData(data) {
  if (
    typeof data !== "string" ||
    data.length === 0 ||
    data.length > MAX_IMAGE_BYTES ||
    data.length % 4 !== 0 ||
    /[^a-zA-Z0-9+/=]/u.test(data) ||
    !canonicalPadding(data)
  ) {
    throw new Error("Screenshot data is not valid base64 or exceeds the image size limit.");
  }
  return Buffer.from(data, "base64");
}

/** @param {string} path */
async function checkDestination(path) {
  try {
    if (!(await lstat(path)).isFile()) {
      throw new Error("Screenshot destination must be a regular file.");
    }
  } catch (error) {
    if (!isObject(error) || error.code !== "ENOENT") {
      throw error;
    }
  }
}

/** @param {string} path @param {Buffer} bytes @param {boolean} overwrite */
async function writePrivate(path, bytes, overwrite) {
  if (overwrite) {
    await checkDestination(path);
  }
  const temporary = overwrite ? join(dirname(path), `.macuse-${randomUUID()}`) : path;
  const file = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  let published = false;
  try {
    try {
      await file.writeFile(bytes);
      await file.datasync();
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
    await file.close();
    if (overwrite) {
      await rename(temporary, path);
    }
    published = true;
  } finally {
    if (!published) {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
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
  const bytes = decodeImageData(image.data);
  const metadata = verifiedMetadata(image, bytes);
  const path = resolve(cwd, saveImagePath.replace(/^~(?=\/|$)/, homedir()));
  await mkdir(dirname(path), { recursive: true });
  await writePrivate(path, bytes, overwrite);
  return { path, bytes: bytes.length, sha256: hash("sha256", bytes, "hex"), ...metadata };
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

/** @param {Buffer} bytes @param {string} mimeType */
export function checkImageDimensions(bytes, mimeType) {
  const size = imageSize(bytes, mimeType);
  return (
    size !== undefined &&
    size.width > 0 &&
    size.height > 0 &&
    size.width * size.height <= MAX_IMAGE_BYTES / 4
  );
}

/** @param {Buffer} bytes @param {string} mimeType */
function imageSize(bytes, mimeType) {
  switch (mimeType) {
    case "image/png":
      return pngSize(bytes);
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/gif":
      if (bytes.length >= 10 && /^GIF8[79]a/u.test(bytes.toString("latin1", 0, 6))) {
        return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
      }
      return;
    case "image/webp":
      return webpSize(bytes);
    default:
      return;
  }
}

/** @param {Buffer} bytes */
function webpSize(bytes) {
  if (
    bytes.length < 30 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  ) {
    return;
  }
  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8X":
      return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    case "VP8L":
      return {
        width: (bytes.readUInt16LE(21) & 0x3fff) + 1,
        height: ((bytes.readUInt16LE(22) >> 6) | ((bytes.readUInt8(24) & 15) << 10)) + 1,
      };
    case "VP8 ":
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    default:
      return;
  }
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
