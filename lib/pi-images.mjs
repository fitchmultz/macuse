import { availableParallelism } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { convertToPng, formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";

import { isObject as isRecord, isUnknownArray } from "./guards.mjs";
import { checkImageDimensions, decodeImageData } from "./image-save.mjs";

const imageTools = new Set(["macuse_observe", "macuse_act", "macuse_wait"]);
export const MACUSE_IMAGE_TOOLS = Object.freeze({
  has: (/** @type {string} */ name) => imageTools.has(name),
});

const RESPONSES_APIS = new Set([
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
]);

/** Structural model view: a full Pi model with the fields this hook reads. */
/** @typedef {{ id: string, api: string, input?: readonly string[] }} ModelLike */
/** @typedef {Parameters<typeof resizeImage>[2]} ImageResizeOptions */
/** @typedef {import("@earendil-works/pi-coding-agent").SessionManager} SessionManager */

// ponytail: Pi's resizeImage decodes each image in its own worker; four at once bound
// the decode memory of a cold reseed. Raise only with measured memory headroom.
let resizeSlots = Math.max(1, Math.min(4, availableParallelism() - 1));
/** @type {Array<() => void>} */
const resizeQueue = [];

/**
 * @param {PendingImage} image
 * @param {ImageResizeOptions | undefined} profile
 * @returns {Promise<boolean>}
 */
async function verifyResize(image, profile) {
  if (resizeSlots > 0) {
    resizeSlots--;
  } else {
    /** @type {Promise<void>} */
    const slot = new Promise((resolve) => {
      resizeQueue.push(() => resolve());
    });
    await slot;
  }
  try {
    const bytes = decodeImageData(image.data);
    if (!checkImageDimensions(bytes, image.mimeType)) {
      return false;
    }
    const resized = await resizeImage(bytes, image.mimeType, profile);
    return (
      resized !== null &&
      dimensionNoteMatches(image.note, resized) &&
      (await resizedMatches(resized, image.part))
    );
  } catch {
    return false;
  } finally {
    const next = resizeQueue.shift();
    if (next) {
      next();
    } else {
      resizeSlots++;
    }
  }
}

/**
 * Settle every task, then report the first failure in input order, as a
 * sequential loop would, without leaving work running after the caller returns.
 * @template T
 * @param {Promise<T>[]} tasks
 * @returns {Promise<T[]>}
 */
async function settleAll(tasks) {
  await Promise.allSettled(tasks);
  return Promise.all(tasks);
}

/**
 * Structural view of the Pi content parts this hook reads. Pi owns the full
 * message shapes; only the fields used here are declared.
 * @typedef {{ type: string, text?: string, data?: string, mimeType?: string }} ContentPart
 */

/**
 * The macuse retained-originals protocol stored on toolResult details.
 * Written and read only by this module.
 * @typedef {{ originalContent?: unknown, originalImages?: unknown, originalText?: string | undefined, originalResizeOptions?: ImageResizeOptions | undefined }} MacuseRetained
 */

/**
 * Structural view of the Pi messages and provider wire items this hook sees.
 * Pi's AgentMessage is an open union (custom message types), so only the
 * fields this hook reads are declared; role checks guard the toolResult reads.
 * @typedef {import("./pi-images.mjs").HookMessage} HookMessage
 * @typedef {{index: number, source: ContentPart, data: string, mimeType: string, part: ContentPart, note: ContentPart | undefined}} PendingImage
 */

/** @param {unknown} value @returns {value is ContentPart} */
function isContentPart(value) {
  if (!isRecord(value)) {
    return false;
  }
  if (value.type === "text") {
    return typeof value.text === "string";
  }
  return (
    value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string"
  );
}

/** @template T @param {unknown} value @param {(part:unknown)=>part is T} guard @returns {value is T[]} */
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
const isContentPartArray = (value) => denseArray(value, isContentPart);

/** @param {unknown} value @returns {value is Array<Record<string,unknown>>} */
const isRecordArray = (value) => denseArray(value, isRecord);

/**
 * A retained resize-options field is absent or a number.
 * @param {unknown} value
 * @returns {boolean}
 */
const optionalNumber = (value) =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
const isRetainedResizeOptions = (value) =>
  isRecord(value) &&
  optionalNumber(value.maxWidth) &&
  optionalNumber(value.maxHeight) &&
  optionalNumber(value.maxBytes) &&
  optionalNumber(value.jpegQuality);

/**
 * @param {unknown} value
 * @returns {value is MacuseRetained}
 */
const isMacuseRetained = (value) =>
  isRecord(value) &&
  (value.originalResizeOptions === undefined ||
    isRetainedResizeOptions(value.originalResizeOptions));

/**
 * @param {HookMessage | null | undefined} message
 * @returns {message is HookMessage & { role: "toolResult", toolName: string }}
 */
const macuseToolResult = (message) =>
  message !== null &&
  message !== undefined &&
  message.role === "toolResult" &&
  message.toolName !== undefined &&
  MACUSE_IMAGE_TOOLS.has(message.toolName);

/** @param {HookMessage} message */
const containsMacuseImage = (message) =>
  macuseToolResult(message) &&
  Array.isArray(message.content) &&
  message.content.some((part) => isRecord(part) && part.type === "image");

/**
 * @param {ModelLike | null | undefined} model
 * @returns {boolean}
 */
export const canRestoreMacuseImages = (model) =>
  model !== null &&
  model !== undefined &&
  RESPONSES_APIS.has(model.api) &&
  Array.isArray(model.input) &&
  model.input.includes("image");

/**
 * @param {ContentPart[]} content
 * @returns {ContentPart[]}
 */
const images = (content) => content.filter((part) => part.type === "image");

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

/** @param {ContentPart[]} content */
const text = (content) => sanitizeSurrogates(joinedText(content));

/**
 * Build zero-concat wire descriptors matching `wireContent()` without allocating
 * combined `data:...;base64,...` strings.
 * @param {ContentPart[]} content
 * @param {"ordered" | "grouped"} [layout]
 * @returns {Array<{ kind: "text", text: string } | { kind: "image", mimeType: string, data: string }>}
 */
const wireEntries = (content, layout = "ordered") => {
  const parts =
    layout === "grouped"
      ? [...content.filter((part) => part.type === "text"), ...images(content)]
      : content;
  /** @type {Array<{ kind: "text", text: string } | { kind: "image", mimeType: string, data: string }>} */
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
 */
const wireContent = (content, layout = "ordered") =>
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
const sameImage = (a, b) =>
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
  if (
    keyCount !== 3 ||
    part.type !== "input_image" ||
    part.detail !== "auto" ||
    typeof part.image_url !== "string"
  ) {
    return false;
  }
  const prefix = `data:${expected.mimeType};base64,`;
  return (
    part.image_url.length === prefix.length + expected.data.length &&
    part.image_url.startsWith(prefix) &&
    part.image_url.endsWith(expected.data)
  );
}

/**
 * Compare one Responses wire part against a zero-concat wire descriptor.
 * @param {unknown} part
 * @param {{ kind: "text", text: string } | { kind: "image", mimeType: string, data: string }} expected
 * @returns {boolean}
 */
function matchesWireEntry(part, expected) {
  if (!isRecord(part)) {
    return false;
  }
  const keyCount = Object.keys(part).length;
  if (expected.kind === "text") {
    return keyCount === 2 && part.type === "input_text" && part.text === expected.text;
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
const matchesWireContent = (actual, content, layout = "ordered") => {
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
const sameWireEntries = (a, b) => {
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
const sameWire = (actual, expected) =>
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

/**
 * The macuse retained-originals record on a saved message, if present.
 * @param {HookMessage} saved
 * @returns {unknown}
 */
const retainedDetails = (saved) => {
  const savedDetails = saved.details;
  return isRecord(savedDetails) && "macuse" in savedDetails ? savedDetails.macuse : undefined;
};

/** @param {HookMessage | null | undefined} message */
function hasOriginal(message) {
  if (!message) {
    return false;
  }
  const details = retainedDetails(message);
  return (
    isRecord(details) &&
    ((Array.isArray(details.originalImages) && details.originalImages.length > 0) ||
      Array.isArray(details.originalContent))
  );
}

/**
 * @param {ContentPart[]} content
 * @param {MacuseRetained} details
 * @returns {ContentPart[] | undefined}
 */
const originalContent = (content, details) => {
  if (isContentPartArray(details.originalContent)) {
    return details.originalContent;
  }
  if (!isRecordArray(details.originalImages) || typeof details.originalText !== "string") {
    return;
  }
  const restored = images(content).slice();
  /** @type {Set<number>} */
  const indices = new Set();
  for (const { index, ...part } of details.originalImages) {
    if (
      typeof index !== "number" ||
      !isContentPart(part) ||
      !restorableImageEntry(index, part, restored.length, indices)
    ) {
      return;
    }
    indices.add(index);
    restored[index] = part;
  }
  return [{ type: "text", text: details.originalText }, ...restored];
};

/**
 * A retained image entry targets one untouched image slot.
 * @param {number} index
 * @param {ContentPart} part
 * @param {number} count
 * @param {Set<number>} indices
 * @returns {boolean}
 */
const restorableImageEntry = (index, part, count, indices) =>
  Number.isInteger(index) &&
  index >= 0 &&
  index < count &&
  !indices.has(index) &&
  part.type === "image" &&
  typeof part.data === "string" &&
  typeof part.mimeType === "string";

/**
 * Native screenshot bytes eligible for re-deriving Pi's resize.
 * @param {ContentPart | undefined} source
 * @returns {{ data: string, mimeType: string } | undefined}
 */
const retainableSource = (source) => {
  if (source === undefined || source.data === undefined || source.mimeType === undefined) {
    return;
  }
  return ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(source.mimeType)
    ? { data: source.data, mimeType: source.mimeType }
    : undefined;
};

/**
 * A re-derived resize reproduces Pi's stored image part exactly.
 * @param {import("@earendil-works/pi-coding-agent").ResizedImage} resized
 * @param {ContentPart} part
 * @returns {Promise<boolean>}
 */
const resizedMatches = async (resized, part) => {
  if (!resized.wasResized) {
    return false;
  }
  if (resized.data === part.data && resized.mimeType === part.mimeType) {
    return true;
  }
  if (
    resized.mimeType !== "image/png" ||
    part.mimeType !== "image/webp" ||
    typeof part.data !== "string"
  ) {
    return false;
  }
  // Fitch Pi losslessly WebP-compresses resized PNGs after resizeImage(); round-tripping
  // back through Pi's public PNG transcoder verifies byte-for-byte attribution.
  if (!checkImageDimensions(decodeImageData(part.data), part.mimeType)) {
    return false;
  }
  const png = await convertToPng(part.data, part.mimeType);
  return png !== null && png.mimeType === "image/png" && png.data === resized.data;
};

/**
 * The note following a resized image matches Pi's dimension note.
 * @param {ContentPart | undefined} note
 * @param {import("@earendil-works/pi-coding-agent").ResizedImage} resized
 * @returns {boolean}
 */
const dimensionNoteMatches = (note, resized) =>
  note !== undefined && note.type === "text" && note.text === formatDimensionNote(resized);

/**
 * Replace images by index and consume only the note immediately after each resize.
 * Keep captions and footers in place, including on resume from compact image records.
 * @param {ContentPart[]} content
 * @param {ContentPart[]} before
 * @returns {{ pending: PendingImage[], restored: ContentPart[] } | undefined}
 */
const retainedImageChanges = (content, before) => {
  /** @type {PendingImage[]} */
  const pending = [];
  /** @type {ContentPart[]} */
  const restored = [];
  let index = 0;
  for (let position = 0; position < content.length; position++) {
    const part = content[position];
    if (part === undefined) {
      continue;
    }
    if (part.type !== "image") {
      restored.push(part);
      continue;
    }
    const source = before[index];
    if (sameImage(source, part)) {
      restored.push(part);
      index++;
      continue;
    }
    const sourceBytes = retainableSource(source);
    if (sourceBytes === undefined || source === undefined) {
      // Native screenshots are PNG. Unsupported conversion provenance fails
      // closed rather than reproducing Pi's private image-processing pipeline.
      return;
    }
    pending.push({ index, source, ...sourceBytes, part, note: content[++position] });
    restored.push(source);
    index++;
  }
  return { pending, restored };
};

/**
 * Reproduce every resize before accepting retained original images.
 * @param {PendingImage[]} pending
 * @param {ImageResizeOptions | undefined} profile
 * @returns {Promise<Array<{index: number} & ContentPart> | undefined>}
 */
const verifiedImageChanges = async (pending, profile) => {
  const changed = pending.map((image) => ({ ...image.source, index: image.index }));
  const checks = await settleAll(pending.map((image) => verifyResize(image, profile)));
  return checks.every(Boolean) ? changed : undefined;
};

/**
 * Require a one-to-one image match and every original caption in order.
 * @param {ContentPart[]} content
 * @param {MacuseRetained} details
 * @returns {ReturnType<typeof retainedImageChanges>}
 */
const retainedPair = (content, details) => {
  const original = originalContent(content, details);
  if (original === undefined) {
    return;
  }
  const before = images(original);
  if (before.length !== images(content).length) {
    return;
  }
  const changes = retainedImageChanges(content, before);
  if (changes === undefined || changes.pending.length === 0) {
    return;
  }
  // Before compacting, check positions too: a caption can equal the resize note.
  const intact =
    details.originalContent === undefined
      ? text(changes.restored) === text(original)
      : sameWire(changes.restored, original);
  if (!intact) {
    return;
  }
  return changes;
};

/** @typedef {HookMessage & MacuseRetained} Verification */
/** @type {WeakMap<HookMessage, Verification>} */
const verified = new WeakMap();

/** @param {HookMessage} message @param {HookMessage} saved */
const sameResultIdentity = (message, saved) =>
  message.role === saved.role &&
  message.toolName === saved.toolName &&
  message.toolCallId === saved.toolCallId &&
  message.timestamp === saved.timestamp;

/** @param {ContentPart} part */
const copyPart = (part) => ({ ...part });

// Snapshot the mutable fields using this message's own strings. A hydrated
// copy must not keep another copy of the live event's image data alive.
/** @param {HookMessage} message @param {MacuseRetained} details */
function recordVerification(message, details) {
  if (!isContentPartArray(message.content) || !isRecordArray(details.originalImages)) {
    return;
  }
  verified.set(message, {
    role: message.role,
    toolName: message.toolName,
    toolCallId: message.toolCallId,
    timestamp: message.timestamp,
    content: message.content.map(copyPart),
    originalImages: details.originalImages.map((part) => ({ ...part })),
    originalText: details.originalText,
    originalResizeOptions: { ...details.originalResizeOptions },
  });
}

/** @param {HookMessage} message @param {MacuseRetained} details @param {Verification} [saved] */
function stillVerified(message, details, saved = verified.get(message)) {
  return (
    saved !== undefined &&
    sameResultIdentity(message, saved) &&
    details.originalContent === undefined &&
    details.originalText === saved.originalText &&
    isDeepStrictEqual(details.originalResizeOptions, saved.originalResizeOptions) &&
    sameWire(details.originalImages, saved.originalImages) &&
    sameWire(message.content, saved.content)
  );
}

// Public native resize bytes and notes, not arbitrary output differences, prove
// attribution. A later tool_result hook may redact either images or text.
/**
 * @param {HookMessage | null | undefined} message
 * @param {ImageResizeOptions | undefined} resizeOptions
 * @returns {void | Promise<void>}
 */
export function retainMacuseOriginals(message, resizeOptions) {
  return retainCurrent(message, resizeOptions, () => true);
}

/** @param {HookMessage | null | undefined} message @param {ImageResizeOptions | undefined} resizeOptions @param {()=>boolean} current */
function retainCurrent(message, resizeOptions, current) {
  if (!macuseToolResult(message)) {
    return;
  }
  const macuseRecord = retainedDetails(message);
  if (!isMacuseRetained(macuseRecord) || stillVerified(message, macuseRecord)) {
    return;
  }
  const content = message.content;
  if (!isContentPartArray(content)) {
    return;
  }
  const retained = macuseRecord;
  verified.delete(message);
  const normalized = content.map(copyPart);
  const pair = retainedPair(normalized, retained);
  const options = retained.originalResizeOptions ?? resizeOptions;
  delete retained.originalContent;
  delete retained.originalImages;
  delete retained.originalText;
  delete retained.originalResizeOptions;
  if (pair === undefined || (options !== undefined && !isRetainedResizeOptions(options))) {
    return;
  }
  const profile = { ...options };
  const originalText = text(pair.restored);
  return (async () => {
    const changed = await verifiedImageChanges(pair.pending, profile);
    if (current() && changed !== undefined && sameWire(normalized, message.content)) {
      Object.assign(retained, {
        originalImages: changed,
        originalText,
        originalResizeOptions: profile,
      });
      recordVerification(message, retained);
    }
  })();
}

/**
 * A wire output item this hook may need to restore.
 * @param {Record<string,unknown>} item
 * @returns {boolean}
 */
const restorableWireItem = (item) =>
  (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
  Array.isArray(item.output) &&
  item.output.some((part) => isRecord(part) && part.type === "input_image");

/**
 * A saved message with intact retained-originals evidence.
 * @param {HookMessage | null | undefined} saved
 * @returns {{ details: MacuseRetained, content: ContentPart[] } | undefined}
 */
const savedSnapshot = (saved) => {
  if (saved === null || saved === undefined) {
    return;
  }
  const details = retainedDetails(saved);
  if (
    !containsMacuseImage(saved) ||
    !isMacuseRetained(details) ||
    !isContentPartArray(saved.content) ||
    (verified.has(saved) && !stillVerified(saved, details))
  ) {
    return;
  }
  return { details, content: saved.content };
};

// Restore only raw, intact retained outputs selected through this request's
// actual messages. A redaction/context edit must never become the baseline.
/**
 * @param {unknown} payload
 * @param {ReadonlyMap<string, HookMessage | null>} retained
 * @param {ModelLike | null | undefined} model
 * @returns {{ input: unknown[] } | undefined}
 */
export function restoreMacuseImages(payload, retained, model) {
  if (
    !canRestoreMacuseImages(model) ||
    ![...retained.values()].some(hasOriginal) ||
    !isRecord(payload) ||
    !isUnknownArray(payload.input)
  ) {
    return;
  }
  const state = { changed: false };
  const input = payload.input.map((item) => {
    if (!isRecord(item) || typeof item.call_id !== "string") {
      return item;
    }
    const saved = retained.get(item.call_id);
    if (!hasOriginal(saved) || !restorableWireItem(item)) {
      return item;
    }
    const snapshot = savedSnapshot(saved);
    if (snapshot === undefined) {
      return item;
    }
    const layout = matchesWireContent(item.output, snapshot.content, "ordered")
      ? "ordered"
      : "grouped";
    if (layout === "grouped" && !matchesWireContent(item.output, snapshot.content, "grouped")) {
      return item;
    }
    const pair = retainedPair(snapshot.content, snapshot.details);
    if (pair === undefined) {
      return item;
    }
    state.changed = true;
    return { ...item, output: wireContent(pair.restored, layout) };
  });
  if (state.changed) {
    return { ...payload, input };
  }
  return;
}

/**
 * Whether a request message is the same retained snapshot as its saved copy.
 * @param {HookMessage} message
 * @param {HookMessage | null | undefined} saved
 * @returns {saved is HookMessage}
 */
const sameMessageSnapshot = (message, saved) =>
  saved !== null &&
  saved !== undefined &&
  message.toolCallId !== undefined &&
  sameResultIdentity(message, saved) &&
  isContentPartArray(message.content) &&
  isContentPartArray(saved.content) &&
  (message.content === saved.content ||
    (hasOriginal(saved) && sameWireEntries(message.content, saved.content)));

// Before message_end compacts a result, a journal entry may still carry raw originals.
// Remember their verified projection without writing into Pi's shared journal.
/** @type {WeakMap<HookMessage, { original: ContentPart[], profile: ImageResizeOptions | undefined, copy: HookMessage }>} */
const projections = new WeakMap();

/** @param {HookMessage} message @param {MacuseRetained} details */
function projectedOriginal(message, details) {
  const prior = projections.get(message);
  if (
    prior &&
    sameResultIdentity(message, prior.copy) &&
    sameWire(message.content, prior.copy.content) &&
    sameWire(details.originalContent, prior.original) &&
    isDeepStrictEqual(details.originalResizeOptions, prior.profile) &&
    savedSnapshot(prior.copy) !== undefined
  ) {
    return prior.copy;
  }
  return;
}

/**
 * @param {HookMessage} message
 * @param {ImageResizeOptions | undefined} resizeOptions
 * @param {()=>boolean} current
 * @returns {HookMessage | Promise<HookMessage>}
 */
function contextSnapshot(message, resizeOptions, current) {
  const details = retainedDetails(message);
  if (!hasOriginal(message) || !isMacuseRetained(details) || stillVerified(message, details)) {
    return message;
  }
  const prior = projectedOriginal(message, details);
  if (prior) {
    return prior;
  }
  // Only message_end owns its result. Re-verification may delete or replace fields
  // on details.macuse, so give it a private record, sharing the image strings.
  const profile =
    details.originalResizeOptions === undefined ? undefined : { ...details.originalResizeOptions };
  const macuse = { ...details };
  const copy = {
    ...message,
    details: { ...(isRecord(message.details) ? message.details : {}), macuse },
  };
  const pending = retainCurrent(copy, resizeOptions, current);
  if (pending === undefined) {
    return copy;
  }
  return pending.then(() => {
    if (!current()) {
      return copy;
    }
    const proof = verified.get(copy);
    if (proof && stillVerified(message, details, proof)) {
      verified.set(message, proof);
      return message;
    }
    if (proof && isContentPartArray(details.originalContent)) {
      projections.set(message, {
        original: details.originalContent.map(copyPart),
        profile,
        copy,
      });
    }
    return copy;
  });
}

/**
 * Retained snapshots for the request's own macuse tool results.
 * @param {readonly HookMessage[]} messages
 * @param {Map<string, HookMessage | null>} retained
 * @param {ImageResizeOptions | undefined} resizeOptions
 * @param {()=>boolean} current
 * @returns {Map<string, HookMessage> | Promise<Map<string, HookMessage>>}
 */
const selectedMessages = (messages, retained, resizeOptions, current) => {
  /** @type {Map<string, HookMessage>} */
  const selected = new Map();
  /** @type {Promise<void>[]} */
  const checks = [];
  for (const message of messages) {
    if (!containsMacuseImage(message) || typeof message.toolCallId !== "string") {
      continue;
    }
    const key = message.toolCallId.split("|")[0] ?? "";
    const saved = retained.get(key);
    if (!sameMessageSnapshot(message, saved)) {
      continue;
    }
    const snapshot = contextSnapshot(saved, resizeOptions, current);
    if (snapshot instanceof Promise) {
      checks.push(
        snapshot.then((copy) => {
          selected.set(key, copy);
          return;
        }),
      );
    } else {
      selected.set(key, snapshot);
    }
  }
  return checks.length === 0
    ? selected
    : settleAll(checks).then(() => (current() ? selected : new Map()));
};

/**
 * Walk the appended suffix from a leaf toward a known entry.
 * @param {SessionManager} sm
 * @param {string | null} from
 * @param {string | null | undefined} stopAt
 * @returns {{ suffix: Array<NonNullable<ReturnType<SessionManager["getEntry"]>>>, stoppedAt: string | null }}
 */
const walkSuffix = (sm, from, stopAt) => {
  const suffix = [];
  const seen = new Set();
  let id = from;
  while (id !== null && id !== "" && id !== stopAt) {
    const entry = sm.getEntry(id);
    if (!entry || seen.has(id)) {
      break;
    }
    seen.add(id);
    suffix.push(entry);
    id = entry.parentId;
  }
  return { suffix, stoppedAt: id };
};

// One retained-window index, not another journal. Reconcile only the appended
// suffix; drafts commit after turn_end, so the next request reads the new leaf.
export function macuseImageIndex() {
  let generation = 0;
  /** @type {string | null | undefined} */
  let leaf;
  /** @type {SessionManager | undefined} */
  let manager;
  /** @type {Map<string, HookMessage | null>} */
  const retained = new Map();
  // File-backed Pi can materialize a fresh object after message_end. Hand
  // verification to its append once, without retaining another image history.
  /** @type {Map<string, WeakRef<Verification>>} */
  const awaitingAppend = new Map();
  /**
   * @param {HookMessage | null | undefined} message
   */
  const add = (message) => {
    if (!macuseToolResult(message) || typeof message.toolCallId !== "string") {
      return;
    }
    const key = message.toolCallId.split("|")[0] ?? "";
    // Only journal entries count. Even identical entries with a reused wire
    // ID cannot establish which original belongs in the provider request.
    if (retained.has(key)) {
      retained.set(key, null);
      return;
    }
    retained.set(key, message);
    const proof = awaitingAppend.get(message.toolCallId)?.deref();
    const details = retainedDetails(message);
    if (proof && isMacuseRetained(details) && stillVerified(message, details, proof)) {
      recordVerification(message, details);
    }
  };
  /**
   * Re-index this manager's current context into the retained window.
   * @param {SessionManager} sm
   */
  const reconcile = (sm) => {
    const current = sm.getLeafId();
    const walk =
      manager === sm ? walkSuffix(sm, current, leaf) : { suffix: [], stoppedAt: current };
    const reseed =
      manager !== sm ||
      walk.stoppedAt !== leaf ||
      walk.suffix.some((entry) => entry.type === "compaction");
    if (reseed) {
      retained.clear();
    }
    for (const entry of reseed ? sm.buildContextEntries() : walk.suffix) {
      if (entry.type === "message") {
        add(entry.message);
      }
    }
    awaitingAppend.clear();
    manager = sm;
    leaf = current;
  };
  return {
    reset() {
      generation++;
      manager = undefined;
      leaf = undefined;
      retained.clear();
      awaitingAppend.clear();
    },
    /**
     * @param {HookMessage | null | undefined} message
     * @param {ImageResizeOptions | undefined} resizeOptions
     * @returns {void | Promise<void>}
     */
    messageEnd(message, resizeOptions) {
      const started = generation;
      const pending = retainCurrent(message, resizeOptions, () => started === generation);
      if (pending !== undefined && typeof message?.toolCallId === "string") {
        const id = message.toolCallId;
        return pending.then(() => {
          const proof = verified.get(message);
          if (proof && started === generation) {
            awaitingAppend.set(id, new WeakRef(proof));
          }
          return;
        });
      }
      return pending;
    },
    /**
     * @param {SessionManager} sm
     * @param {readonly HookMessage[]} messages
     * @param {ImageResizeOptions | undefined} resizeOptions
     * @returns {Map<string, HookMessage> | Promise<Map<string, HookMessage>>}
     */
    select(sm, messages, resizeOptions) {
      if (!messages.some(containsMacuseImage)) {
        return new Map();
      }
      reconcile(sm);
      const started = generation;
      return selectedMessages(messages, retained, resizeOptions, () => started === generation);
    },
  };
}
