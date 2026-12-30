import { isObject as isRecord, isUnknownArray } from "./guards.mjs";

/**
 * Structural view of the Pi content parts this hook reads. Pi owns the full
 * message shapes; only the fields used here are declared.
 * @typedef {{ type: string, text?: string, data?: string, mimeType?: string }} ContentPart
 */

/**
 * @typedef {{ kind: "text", text: string } | { kind: "image", mimeType: string, data: string }} WireEntry
 */

/** @param {unknown} value @returns {value is ContentPart} */
export function isContentPart(value) {
  if (!isRecord(value)) {
    return false;
  }
  if (value["type"] === "text") {
    return typeof value["text"] === "string";
  }
  return (
    value["type"] === "image" &&
    typeof value["data"] === "string" &&
    typeof value["mimeType"] === "string"
  );
}

/** @template T @param {unknown} value @param {(part: unknown) => part is T} guard @returns {value is T[]} */
function denseArray(value, guard) {
  if (!isUnknownArray(value)) {
    return false;
  }
  for (const part of value) {
    if (!guard(part)) {
      return false;
    }
  }
  return true;
}

/** @param {unknown} value @returns {value is ContentPart[]} */
export const isContentPartArray = (value) => denseArray(value, isContentPart);

/** @param {unknown} value @returns {value is Array<Record<string, unknown>>} */
export const isRecordArray = (value) => denseArray(value, isRecord);

/**
 * @param {ContentPart[]} content
 * @returns {ContentPart[]}
 */
export const images = (content) => content.filter((part) => part.type === "image");

/**
 * @param {ContentPart[]} content
 * @returns {string}
 */
const joinedText = (content) =>
  content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");

// Pi's Responses serializers drop unpaired surrogates. In Unicode mode a
// valid pair is one code point and does not match the surrogate range.
/** @param {string} value */
const sanitizeSurrogates = (value) => value.replace(/[\uD800-\uDFFF]/gu, "");

/** @param {ContentPart[]} content @returns {string} */
export const text = (content) => sanitizeSurrogates(joinedText(content));

/**
 * Build zero-concat wire descriptors matching `wireContent()` without allocating
 * combined `data:...;base64,...` strings.
 * @param {ContentPart[]} content
 * @param {"ordered" | "grouped"} [layout]
 * @returns {WireEntry[]}
 */
const wireEntries = (content, layout = "ordered") => {
  const parts =
    layout === "grouped"
      ? [...content.filter((part) => part.type === "text"), ...images(content)]
      : content;
  /** @type {WireEntry[]} */
  const output = [];
  /** @type {ContentPart[]} */
  const captions = [];
  const flush = () => {
    const caption = joinedText(captions);
    if (caption.trim() !== "") {
      output.push({ kind: "text", text: sanitizeSurrogates(caption) });
    }
    captions.length = 0;
  };
  for (const part of parts) {
    if (part.type === "text") {
      captions.push(part);
    } else if (part.type === "image") {
      flush();
      output.push({
        kind: "image",
        mimeType: part.mimeType ?? "",
        data: part.data ?? "",
      });
    }
  }
  flush();
  return output;
};

/**
 * Responses joins adjacent captions. Official Pi and previously signed prefixes
 * can instead group all text before the images, even in the same request.
 * @param {ContentPart[]} content
 * @param {"ordered" | "grouped"} [layout]
 * @returns {Array<{ type: "input_text", text: string } | { type: "input_image", detail: "auto", image_url: string }>}
 */
export const wireContent = (content, layout = "ordered") =>
  wireEntries(content, layout).map((entry) =>
    entry.kind === "text"
      ? { type: "input_text", text: entry.text }
      : {
          type: "input_image",
          detail: "auto",
          image_url: `data:${entry.mimeType};base64,${entry.data}`,
        },
  );

/**
 * @param {ContentPart | undefined} a
 * @param {ContentPart | undefined} b
 * @returns {boolean}
 */
export const sameImage = (a, b) =>
  a?.type === b?.type && a?.mimeType === b?.mimeType && a?.data === b?.data;

/**
 * Compare one Responses `input_image` wire part against an expected image descriptor
 * without allocating a combined `data:...;base64,...` string.
 * @param {Record<string, unknown>} part
 * @param {number} keyCount
 * @param {{ kind: "image", mimeType: string, data: string }} expected
 * @returns {boolean}
 */
function matchesWireImage(part, keyCount, expected) {
  const imageUrl = part["image_url"];
  if (
    keyCount !== 3 ||
    part["type"] !== "input_image" ||
    part["detail"] !== "auto" ||
    typeof imageUrl !== "string"
  ) {
    return false;
  }
  const prefix = `data:${expected.mimeType};base64,`;
  return (
    imageUrl.length === prefix.length + expected.data.length &&
    imageUrl.startsWith(prefix) &&
    imageUrl.endsWith(expected.data)
  );
}

/**
 * Compare one Responses wire part against a zero-concat wire descriptor.
 * @param {unknown} part
 * @param {WireEntry} expected
 * @returns {boolean}
 */
function matchesWireEntry(part, expected) {
  if (!isRecord(part)) {
    return false;
  }
  const keyCount = Object.keys(part).length;
  if (expected.kind === "text") {
    return keyCount === 2 && part["type"] === "input_text" && part["text"] === expected.text;
  }
  return matchesWireImage(part, keyCount, expected);
}

/**
 * Compare a Responses wire output array against `ContentPart[]` without allocating combined base64 URLs.
 * @param {unknown} actual
 * @param {ContentPart[]} content
 * @param {"ordered" | "grouped"} [layout]
 * @returns {boolean}
 */
export const matchesWireContent = (actual, content, layout = "ordered") => {
  if (!Array.isArray(actual)) {
    return false;
  }
  const expected = wireEntries(content, layout);
  return (
    actual.length === expected.length &&
    expected.every((entry, i) => matchesWireEntry(actual[i], entry))
  );
};

/**
 * Compare two `ContentPart[]` arrays in their canonical wire representation without base64 concatenation.
 * @param {ContentPart[]} a
 * @param {ContentPart[]} b
 * @returns {boolean}
 */
export const sameWireEntries = (a, b) => {
  const left = wireEntries(a);
  const right = wireEntries(b);
  return (
    left.length === right.length &&
    left.every((entry, i) => {
      const other = right[i];
      if (other === undefined || entry.kind !== other.kind) {
        return false;
      }
      return entry.kind === "text" && other.kind === "text"
        ? entry.text === other.text
        : entry.kind === "image" &&
            other.kind === "image" &&
            entry.mimeType === other.mimeType &&
            entry.data === other.data;
    })
  );
};

/**
 * @param {unknown} actual
 * @param {unknown} expected
 * @returns {boolean}
 */
export const sameWire = (actual, expected) =>
  isRecordArray(actual) &&
  isRecordArray(expected) &&
  actual.length === expected.length &&
  actual.every((part, i) => {
    const wanted = expected[i];
    if (wanted === undefined) {
      return false;
    }
    return (
      Object.keys(part).length === Object.keys(wanted).length &&
      Object.keys(wanted).every((key) => Object.hasOwn(part, key) && part[key] === wanted[key])
    );
  });
