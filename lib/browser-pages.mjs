import { constants } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { basename, extname } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { compileFunction } from "node:vm";
import { runPage } from "../browser/page.js";
import {
  isTransportDeadlineError,
  oversizedRequest,
  preflightBrowser,
  sendBrowserStep,
} from "./browser-link.mjs";
import { presentationBounds } from "./browser-placement.mjs";
import { fromBrowser } from "./browser-wire.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { MAX_RPC_FRAME_BYTES, NativeRpcError } from "./native-client.mjs";
import { requestBudget } from "./request-budget.mjs";
import { isReadAction } from "./request-queue.mjs";

/** @typedef {import("./macuse-session.mjs").SessionNativeClient} SessionNativeClient */
/** @typedef {Record<string, unknown>} Fields */
/** @typedef {Fields & {dispatched: boolean, href?: string, error?: {code: string, message: string}}} Reply */
/** @typedef {ReturnType<typeof requestBudget>} Budget */

const uploadTypes = new Map([
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain"],
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".html", "text/html"],
  [".xml", "application/xml"],
  [".zip", "application/zip"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
]);

/**
 * @param {Fields} step
 * @param {AbortSignal} signal
 * @param {(wire: Fields, encoded: number) => void} checkSize
 */
async function uploadStep({ path, paths, ...step }, signal, checkSize) {
  let encoded = 0;
  /** @type {{name: string, mimeType: string, base64: string}[]} */
  const files = [];
  /** @type {{name: string, mimeType: string, base64: string}[]} */
  const placeholders = [];
  for (const file of isUnknownArray(paths) ? paths : [path]) {
    if (typeof file !== "string") {
      throw new Error("Expected a local file path.");
    }
    signal.throwIfAborted();
    await using handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`${file} is not a regular file.`);
    }
    const fileEncoded = 4 * Math.ceil(info.size / 3);
    if (!Number.isSafeInteger(info.size) || info.size < 0 || !Number.isSafeInteger(fileEncoded)) {
      throw new Error(`${file} is too large to encode for upload.`);
    }
    if (!Number.isSafeInteger(encoded + fileEncoded)) {
      throw new Error("Encoded upload size exceeds safe integer bounds.");
    }
    encoded += fileEncoded;
    const name = basename(file);
    const mimeType = uploadTypes.get(extname(file).toLowerCase()) ?? "application/octet-stream";
    placeholders.push({ name, mimeType, base64: "" });
    // Base64 needs no JSON escaping. Size against empty placeholders before reading contents.
    checkSize({ ...step, files: placeholders }, encoded);
    // end is inclusive: detect growth without reading an unbounded replacement file.
    const stream = handle.createReadStream({
      encoding: "base64",
      start: 0,
      end: info.size,
      signal,
      autoClose: false,
    });
    const base64 = await text(stream);
    if (stream.bytesRead !== info.size) {
      throw new Error(`${file} changed size while preparing the upload.`);
    }
    files.push({ name, mimeType, base64 });
  }
  return { ...step, files };
}

/** @param {unknown} previous @param {unknown} current */
function changed(previous, current) {
  if (previous === true || current === true) {
    return true;
  }
  return previous === false && current === false ? false : null;
}

// Keep a positive observation even if a later sample is unavailable. Browser focus
// alone says nothing about the user's keyboard recipient in another application.
/** @param {Fields | undefined} previous @param {Fields} current */
function focus(previous, current) {
  /** @param {string} key */
  const sample = (key) => changed(previous === undefined ? false : previous[key], current[key]);
  return {
    browserTabChanged: sample("browserTabChanged"),
    browserFocusChanged: sample("browserFocusChanged"),
    focusChanged: sample("focusChanged"),
    userFocusChanged: sample("userFocusChanged"),
  };
}

/** @param {string} code @param {string} message @param {boolean} dispatched */
function failure(code, message, dispatched) {
  return { error: { code, message }, dispatched };
}

/** @param {boolean} mutating */
function invalidReply(mutating) {
  return mutating
    ? failure(
        "unknown_outcome",
        "Missing or invalid page reply after dispatch. Inspect the tab before acting again.",
        true,
      )
    : failure("action_failed", "Missing or invalid page reply.", false);
}

/** @param {AbortSignal} signal */
function isTimeoutSignal(signal) {
  return (
    signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
  );
}

/** @param {unknown} value */
const isNonNegativeSafeInt = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
/** @param {unknown} value */
const isString = (value) => typeof value === "string";
/** @param {unknown} value */
const isBoolean = (value) => typeof value === "boolean";
/** @param {unknown} value */
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

/** @param {unknown} value */
function isJsonPrimitive(value) {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** @param {object} value */
function jsonChildren(value) {
  if (Array.isArray(value)) {
    return /** @type {unknown[]} */ (value);
  }
  const proto = /** @type {unknown} */ (Object.getPrototypeOf(value));
  return proto === Object.prototype || proto === null ? Object.values(value) : undefined;
}

/** @param {unknown} root @returns {boolean} */
function isJsonValue(root) {
  /** @type {Set<object>} */
  const active = new Set();
  /** @type {({value: unknown, exit: false} | {value: object, exit: true})[]} */
  const stack = [{ value: root, exit: false }];
  let frame;
  while ((frame = stack.pop()) !== undefined) {
    if (frame.exit) {
      active.delete(frame.value);
      continue;
    }
    const { value } = frame;
    if (isJsonPrimitive(value)) {
      continue;
    }
    if (typeof value !== "object" || value === null || active.has(value)) {
      return false;
    }
    const children = jsonChildren(value);
    if (children === undefined) {
      return false;
    }
    active.add(value);
    stack.push({ value, exit: true });
    for (const child of children) {
      stack.push({ value: child, exit: false });
    }
  }
  return true;
}

/** @type {Map<string, (value: unknown) => boolean>} */
const replyFieldValidators = new Map([
  ["items", (value) => isUnknownArray(value) && value.every(isObject)],
  ["text", isString],
  ["total", isNonNegativeSafeInt],
  ["hasMore", isBoolean],
  ["visibilityState", (value) => value === "hidden" || value === "visible"],
  ["documentHasFocus", isBoolean],
  ["matched", isBoolean],
  ["verified", isBoolean],
  ["checked", isBoolean],
  ["value", isString],
  ["values", (value) => isUnknownArray(value) && value.every(isString)],
  ["selector", isString],
  ["id", isString],
  ["unmounted", isBoolean],
  ["key", isString],
  ["scrollX", isFiniteNumber],
  ["scrollY", isFiniteNumber],
  ["count", isNonNegativeSafeInt],
  ["names", (value) => isUnknownArray(value) && value.every(isString)],
  ["result", isJsonValue],
]);

/** @param {unknown} type @param {Fields} body */
function validSuccess(type, body) {
  switch (type) {
    case "page_read":
      return isUnknownArray(body["items"]) || typeof body["text"] === "string";
    case "page_wait":
      return typeof body["matched"] === "boolean";
    case "page_eval":
      return Object.hasOwn(body, "result");
    case "page_open":
    case "page_navigate":
    case "page_close":
      return body["dispatched"] === true;
    default:
      return typeof body["dispatched"] === "boolean" && typeof body["verified"] === "boolean";
  }
}

/** @param {unknown} type @param {Fields} body */
function validReplyFields(type, body) {
  if (Object.hasOwn(body, "result") && type !== "page_eval") {
    return false;
  }
  for (const [key, validate] of replyFieldValidators) {
    if (Object.hasOwn(body, key) && !validate(body[key])) {
      return false;
    }
  }
  return true;
}

/** @type {WeakSet<Reply>} */
const transportDeadlineErrors = new WeakSet();

/** @param {Reply} reply */
function markDeadlineError(reply) {
  transportDeadlineErrors.add(reply);
  return reply;
}

/** @param {unknown} error @returns {error is {code: string, message: string}} */
function validErrorObject(error) {
  return (
    isObject(error) &&
    typeof error["code"] === "string" &&
    error["code"].length > 0 &&
    typeof error["message"] === "string" &&
    error["message"].length > 0
  );
}

/** @param {unknown} error @param {unknown} dispatched @param {boolean} mutating */
function pageError(error, dispatched, mutating) {
  if (!validErrorObject(error) || typeof dispatched !== "boolean") {
    return invalidReply(mutating);
  }
  const unknown = error.code === "unknown_outcome";
  const sent = mutating && (dispatched || unknown);
  return failure(unknown && !mutating ? "action_failed" : error.code, error.message, sent);
}

/** @param {URL} url */
function trustedCodeOrigin({ protocol, hostname }) {
  const host = hostname.replace(/\.$/u, "");
  return (
    protocol === "https:" ||
    (protocol === "http:" &&
      (host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "[::1]" ||
        (isIPv4(host) && host.startsWith("127."))))
  );
}

/**
 * @param {Fields} params
 * @param {Fields} step
 * @param {AbortSignal} signal
 * @param {number | undefined} explicitTimeoutMs
 */
export async function preflightCodeEntry(
  { browserId, tabId, timeoutMs },
  step,
  signal,
  explicitTimeoutMs,
) {
  if (typeof browserId !== "string" || typeof tabId !== "string") {
    return "Private code entry requires a linked browserId and tabId.";
  }
  const timeout = explicitTimeoutMs ?? (typeof timeoutMs === "number" ? timeoutMs : 10_000);
  using budget = requestBudget(signal, timeout);
  const profile = await preflightBrowser(browserId, [step], budget.signal, tabId);
  if (profile.error !== undefined) {
    return profile.error.message;
  }
  if (profile.url === undefined) {
    return "Check the linked tab and its supportedActions with macuse_list({includeBrowserTabs:true}).";
  }
  const url = URL.parse(profile.url);
  if (url === null || !trustedCodeOrigin(url)) {
    return "Private code entry requires an HTTPS or loopback page.";
  }
  return { host: url.host, origin: url.origin };
}

const entryErrors = new Set([
  "action_failed",
  "invalid_argument",
  "permission_denied",
  "stale_snapshot",
  "target_changed",
  "target_not_found",
  "timeout",
  "unknown_outcome",
  "unsupported_action",
  "verification_failed",
]);

// Neither a page-controlled field nor an exception string may echo private input.
/** @param {Fields} raw @returns {Reply} */
function codeReply(raw) {
  if (raw["error"] !== undefined) {
    const { error, dispatched } = pageError(raw["error"], raw["dispatched"], true);
    if (!entryErrors.has(error.code)) {
      return invalidReply(dispatched);
    }
    return {
      ...failure(
        error.code,
        "Private code entry failed. Inspect the page before continuing.",
        dispatched,
      ),
      verified: false,
    };
  }
  const { verified, dispatched, unmounted } = raw;
  if (typeof verified !== "boolean" || typeof dispatched !== "boolean") {
    return invalidReply(true);
  }
  return { verified, dispatched, ...(unmounted === true ? { unmounted } : {}) };
}

/** @param {Fields} reply */
function pageLocation(reply) {
  const { url, title } = isObject(reply["tab"]) ? reply["tab"] : reply;
  return {
    ...(typeof url === "string" ? { url } : {}),
    ...(typeof title === "string" ? { title } : {}),
  };
}

// Before 1.4, a missing frame stopped a wait before its predicate could run.
/** @param {Fields} step @param {Fields} raw */
function legacyFramePending(step, raw) {
  return (
    step["type"] === "page_wait" &&
    step["state"] !== "absent" &&
    Array.isArray(step["frame"]) &&
    step["frame"].length > 0 &&
    raw["dispatched"] === false &&
    isObject(raw["error"]) &&
    raw["error"]["code"] === "target_not_found" &&
    raw["error"]["message"] === "No matching frame."
  );
}

/** @param {Fields} step @param {Fields} raw */
function linkedLocation(step, raw) {
  // Only navigation replies are built directly from a Chrome tab. Injected
  // scripts return flattened page fields, separate from the worker's tab record.
  return isObject(raw["tab"]) || step["type"] === "page_open" || step["type"] === "page_navigate"
    ? pageLocation(raw)
    : {};
}

/** @param {Fields} step @param {Fields} body @param {boolean} mutating */
function failedStep(step, body, mutating) {
  const { error, dispatched } = body;
  const reply = pageError(error, dispatched, mutating);
  if (step["type"] === "page_fill" && reply.error.code === "verification_failed") {
    return {
      ...reply,
      verified: false,
      ...(typeof body["value"] === "string" ? { value: body["value"] } : {}),
    };
  }
  if (
    step["type"] === "page_click" &&
    dispatched === false &&
    reply.error.code === "focus_required" &&
    typeof body["href"] === "string"
  ) {
    return { ...reply, href: body["href"] };
  }
  return reply;
}

/** @param {Fields} body @returns {Reply} */
function windowReply({ browserWindowId, dispatched, verified }) {
  return Number.isSafeInteger(browserWindowId) &&
    typeof dispatched === "boolean" &&
    typeof verified === "boolean"
    ? { browserWindowId, dispatched, verified }
    : invalidReply(true);
}

/** @param {Fields} step @param {unknown} body @returns {Reply} */
function pageReply(step, body) {
  const mutating = !isReadAction(step);
  if (!isObject(body)) {
    return invalidReply(mutating);
  }
  if (body["error"] !== undefined) {
    return failedStep(step, body, mutating);
  }
  if (!validReplyFields(step["type"], body)) {
    return invalidReply(mutating);
  }
  if (step["type"] === "page_show" || step["type"] === "page_return") {
    return windowReply(body);
  }
  if (!validSuccess(step["type"], body)) {
    return invalidReply(mutating);
  }
  // Only the transport can supply routing, focus and outcome metadata. The page
  // controls its own JS environment, including JSON.stringify on Apple Events.
  const data = Object.fromEntries(
    [...replyFieldValidators.keys()]
      .filter((key) => Object.hasOwn(body, key))
      .map((key) => [key, body[key]]),
  );
  return {
    ...data,
    dispatched: mutating && (step["type"] === "page_eval" || body["dispatched"] !== false),
  };
}

// This function runs inside the page. Keep it self-contained, and evaluate the
// supplied expression in its own scope so locals here can't shadow page globals.
/** @param {() => unknown} evaluate */
function evaluatePage(evaluate) {
  try {
    const result = evaluate();
    if (
      typeof result === "object" &&
      result !== null &&
      "then" in result &&
      typeof result.then === "function"
    ) {
      if (result instanceof Promise) {
        void result.catch(() => undefined);
      }
      throw new TypeError(
        "page_eval is synchronous over Apple Events; return a JSON value, not a Promise.",
      );
    }
    const serialized = JSON.stringify(result ?? null);
    if (Object.is(serialized, undefined)) {
      throw new TypeError("page_eval result must be JSON-serializable.");
    }
    /** @type {unknown} */
    const normalized = JSON.parse(serialized);
    return JSON.stringify({
      result: normalized,
      dispatched: true,
      timeOrigin: typeof performance === "undefined" ? undefined : performance.timeOrigin,
    });
  } catch (error) {
    return JSON.stringify({
      error: {
        code: "action_failed",
        message: error instanceof Error ? error.message : String(error),
      },
      dispatched: true,
    });
  }
}

// Safari has no stable tab ID. Recheck the last observed document in the same
// execution as the mutation; a read or wait can observe a new document after navigation.
/** @param {Fields} step @param {number | undefined} timeOrigin */
function appleScript(step, timeOrigin) {
  const expression =
    step["type"] === "page_eval"
      ? `(${evaluatePage.toString()})(() => (\n${String(step["expression"])}\n))`
      : `JSON.stringify({...(${runPage.toString()})(${JSON.stringify(step)}),timeOrigin:globalThis.performance?.timeOrigin})`;
  const check =
    timeOrigin === undefined || isReadAction(step)
      ? ""
      : `
    if (globalThis.performance?.timeOrigin !== ${JSON.stringify(timeOrigin)}) return JSON.stringify({error:{code:"target_changed",message:"The tab's document changed. Read the tab again."},dispatched:false});`;
  const script = `(() => {${check}
    return ${expression};
  })()`;
  if (step["type"] === "page_eval") {
    // Parse only, never execute locally. Syntax errors prevent the page's try
    // block from running; evaluating strings in the page would require unsafe-eval.
    compileFunction(script);
  }
  return script;
}

/** @param {Fields} step @param {number} remaining */
function linkedStep(step, remaining) {
  // Grow the reply allowance gradually so a longer budget never shortens the worker's turn.
  const reserve = Math.min(1_200, Math.max(150, Math.floor(remaining / 10)));
  const timeoutMs = Math.max(Math.min(100, remaining), remaining - reserve);
  return { ...step, timeoutMs };
}

/** @param {unknown} reply @returns {unknown} */
function parseReply(reply) {
  if (typeof reply === "string") {
    try {
      return JSON.parse(reply);
    } catch {
      return;
    }
  }
  return;
}

/** @param {AbortSignal} signal @param {Fields} raw */
function isLinkedDeadlineError(signal, raw) {
  return signal.aborted && isTransportDeadlineError(raw["error"]);
}

const offScreenChromium = "Chromium scripting requires an on-screen standard window.";

class PageTarget {
  /** @readonly */
  #client;
  /** @readonly */
  #callerSignal;
  #browserId;
  #supportsChunks = false;
  #tabId;
  #tabIndex;
  /** @readonly */
  windowId;
  /** @type {number | undefined} */
  #timeOrigin;

  /** @param {Fields} params @param {SessionNativeClient} client @param {AbortSignal} [callerSignal] */
  constructor({ windowId, tabId, browserId, tabIndex }, client, callerSignal) {
    this.#client = client;
    this.#callerSignal = callerSignal;
    this.windowId = typeof windowId === "number" ? windowId : undefined;
    this.#tabId = typeof tabId === "string" ? tabId : undefined;
    this.#browserId = typeof browserId === "string" ? browserId : undefined;
    this.#tabIndex = typeof tabIndex === "number" ? tabIndex : undefined;
  }

  get identity() {
    return {
      ...(this.windowId === undefined ? {} : { windowId: this.windowId }),
      ...(this.#browserId === undefined ? {} : { browserId: this.#browserId }),
      ...(this.#tabId === undefined ? {} : { tabId: this.#tabId }),
      ...(this.#tabIndex === undefined ? {} : { tabIndex: this.#tabIndex }),
    };
  }

  /** @param {Fields[]} actions @param {AbortSignal} signal */
  async preflight(actions, signal) {
    const profile = await preflightBrowser(this.#browserId, actions, signal);
    this.#browserId ??= profile.browserId;
    this.#supportsChunks = profile.supportsChunks === true;
    // Unlike preflightCodeEntry, this probe runs after private input was collected.
    if (profile.error !== undefined && actions[0]?.["type"] === "page_enter_code") {
      return codeReply({ error: profile.error, dispatched: false }).error;
    }
    return profile.error;
  }

  /** @param {Fields} step @param {AbortSignal} signal @param {number} timeoutMs @returns {Promise<Reply>} */
  async #linked(step, signal, timeoutMs) {
    const wire = linkedStep(step, timeoutMs);
    const raw = await sendBrowserStep(
      { ...this.identity, supportsChunks: this.#supportsChunks },
      wire,
      signal,
      { refresh: step["type"] !== "page_wait" }, // The batch probe already refreshed the host.
    );
    if (step["type"] === "page_enter_code") {
      return { ...codeReply(raw), ...focus(undefined, raw) };
    }
    const reply = legacyFramePending(step, raw)
      ? { matched: false, dispatched: false }
      : pageReply(step, raw);
    if (typeof raw["tabId"] === "string" && raw["tabId"].length > 0) {
      this.#tabId ??= raw["tabId"];
    }
    // The link checks the returned tab ID. Pin a newly opened tab immediately.
    if (reply.error === undefined && (this.#browserId === undefined || this.#tabId === undefined)) {
      return invalidReply(!isReadAction(step));
    }
    const result = { ...reply, ...linkedLocation(step, raw), ...focus(undefined, raw) };
    return isLinkedDeadlineError(signal, raw) ? markDeadlineError(result) : result;
  }

  /** @param {Fields} raw */
  #pinTab({ tabId, tabIndex }) {
    if (
      tabId !== undefined &&
      (typeof tabId !== "string" ||
        tabId.length === 0 ||
        (this.#tabId !== undefined && tabId !== this.#tabId))
    ) {
      return false;
    }
    const id = tabId ?? this.#tabId;
    if (
      tabIndex !== undefined &&
      (typeof tabIndex !== "number" ||
        !Number.isSafeInteger(tabIndex) ||
        tabIndex < 1 ||
        (id === undefined && this.#tabIndex !== tabIndex))
    ) {
      return false;
    }
    this.#tabId = id;
    this.#tabIndex = tabIndex ?? this.#tabIndex;
    return tabId !== undefined || tabIndex !== undefined;
  }

  /** @param {Fields} step @param {number} timeoutMs */
  #nativeParams(step, timeoutMs) {
    return {
      windowId: this.windowId,
      ...(this.#tabId === undefined ? { tabIndex: this.#tabIndex } : { tabId: this.#tabId }),
      script: appleScript(step, this.#timeOrigin),
      mutating: !isReadAction(step),
      ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    };
  }

  /** @param {Fields} step @param {number} encoded */
  #checkUploadSize(step, encoded) {
    const id = randomUUID();
    if (this.windowId === undefined) {
      const envelope = JSON.stringify({
        id,
        tabId: this.#tabId,
        step: linkedStep(step, Number.MAX_SAFE_INTEGER),
      });
      if (encoded + Buffer.byteLength(envelope) > fromBrowser) {
        throw new Error(oversizedRequest);
      }
      return;
    }
    // Apple Events bypasses native messaging. Node must serialize the script in one RPC line.
    // Reserve the longest optional fields NativeClient.call adds: integer timeoutMs and promptOnFirstUse: false.
    const params = {
      ...this.#nativeParams(step, Number.MAX_SAFE_INTEGER),
      promptOnFirstUse: false,
    };
    const line = JSON.stringify({ id, method: "browser_page", params });
    if (encoded + line.length + 1 > constants.MAX_STRING_LENGTH) {
      throw new Error("Encoded upload exceeds Node's native request string limit.");
    }
    if (encoded + Buffer.byteLength(line) > MAX_RPC_FRAME_BYTES) {
      throw new Error("Encoded upload exceeds the native helper's 512 MiB RPC frame limit.");
    }
  }

  /** @param {Fields} step @param {AbortSignal} signal @param {number} timeoutMs @returns {Promise<Reply>} */
  async #native(step, signal, timeoutMs) {
    let params;
    try {
      params = this.#nativeParams(step, timeoutMs);
    } catch (error) {
      return failure(
        "action_failed",
        error instanceof Error ? error.message : String(error),
        false,
      );
    }
    const raw = await this.#client.call("browser_page", params, { signal });
    if (!isObject(raw) || !this.#pinTab(raw)) {
      return invalidReply(params.mutating);
    }
    const body = parseReply(raw["reply"]);
    if (this.#tabId === undefined && isObject(body) && typeof body["timeOrigin"] === "number") {
      this.#timeOrigin = body["timeOrigin"];
    }
    return { ...pageReply(step, body), ...pageLocation(raw), ...focus(undefined, raw) };
  }

  /** @param {unknown} error @param {boolean} mutating @returns {Reply} */
  #transportFailure(error, mutating) {
    if (!(error instanceof NativeRpcError)) {
      return invalidReply(mutating);
    }
    const details = isObject(error.details) ? error.details : {};
    this.#pinTab(details);
    const unknown = error.code === "unknown_outcome";
    const sent = mutating && (unknown || details["dispatched"] === true);
    const message =
      error.code === "target_changed" && error.message === offScreenChromium
        ? `${error.message} Background: macuse_list({includeBrowserTabs:true,includeWindows:false}) → browsers[] (browserId + tabId). If missing, ask for /macuse-setup or macuse browser install. Never activate or unminimize. No AppleScript or navigate_url.`
        : error.message;
    return {
      ...failure(unknown && !mutating ? "action_failed" : error.code, message, sent),
      ...pageLocation(details),
      ...focus(undefined, details),
    };
  }

  /** @param {Fields} step @param {AbortSignal} signal */
  async #prepareStep(step, signal) {
    if (step["type"] === "page_show") {
      return { type: step["type"], bounds: await presentationBounds(this.#client, signal) };
    }
    if (step["type"] === "page_upload") {
      return uploadStep(step, signal, (request, size) => this.#checkUploadSize(request, size));
    }
    return step;
  }

  /** @param {AbortSignal} signal @param {number} remaining */
  #preDispatchFailure(signal, remaining) {
    const timedOut = isTimeoutSignal(signal) || remaining <= 0;
    return markDeadlineError(
      failure(
        timedOut ? "timeout" : "action_failed",
        timedOut
          ? "Page request timed out before dispatch."
          : "Page request cancelled before dispatch.",
        false,
      ),
    );
  }

  /** @param {Fields} step @param {unknown} error @param {AbortSignal} signal */
  #handleSendError(step, error, signal) {
    const reply =
      step["type"] === "page_enter_code"
        ? invalidReply(true)
        : this.#transportFailure(error, !isReadAction(step));
    if (!signal.aborted) {
      return reply;
    }
    return (step["type"] === "page_wait" && this.#callerSignal?.aborted === false) ||
      !(error instanceof NativeRpcError) ||
      error.code === "timeout"
      ? markDeadlineError(reply)
      : reply;
  }

  /** @param {Fields} step @param {Budget} budget @returns {Promise<Reply>} */
  async send(step, { signal, remainingMs }) {
    let wire;
    try {
      wire = await this.#prepareStep(step, signal);
    } catch (error) {
      const code = isTimeoutSignal(signal) ? "timeout" : "action_failed";
      const reply = failure(
        code,
        `${String(step["type"])}: ${error instanceof Error ? error.message : String(error)}`,
        false,
      );
      return signal.aborted ? markDeadlineError(reply) : reply;
    }
    const remaining = remainingMs();
    if (signal.aborted || remaining <= 0) {
      return this.#preDispatchFailure(signal, remaining);
    }
    try {
      return this.windowId === undefined
        ? await this.#linked(wire, signal, remaining)
        : await this.#native(wire, signal, remaining);
    } catch (error) {
      return this.#handleSendError(step, error, signal);
    }
  }
}

/** @param {Budget} budget */
const expired = ({ signal, remainingMs }) => signal.aborted || remainingMs() <= 0;

/** @param {{code: string, message: string}} error */
function transitioning({ code, message }) {
  return (
    (code === "target_changed" &&
      !message.startsWith(offScreenChromium) &&
      !message.startsWith("This tab is discarded or frozen")) ||
    (code === "action_failed" &&
      /navigat(?:ing|ion)|frame .*detached|detached frame|no page result|did not return a page result/iu.test(
        message,
      ))
  );
}

/** @param {AbortSignal} signal @param {Fields} lastPage */
function waitFailure(signal, lastPage) {
  if (signal.aborted && !isTimeoutSignal(signal)) {
    return { ...failure("action_failed", "Page wait cancelled.", false), timedOut: false };
  }
  const location =
    Object.keys(lastPage).length === 0 ? "" : ` Last page: ${JSON.stringify(lastPage)}.`;
  return {
    ...failure("verification_failed", `Page wait condition not met.${location}`, false),
    timedOut: true,
  };
}

/** @param {PageTarget} target @param {Fields} step @param {Budget} budget @returns {Promise<Reply>} */
async function waitForPage(target, step, budget) {
  const start = performance.now();
  const elapsedMs = () => Math.round(performance.now() - start);
  let samples;
  let lastPage = {};
  while (!expired(budget)) {
    const reply = await target.send(step, budget);
    samples = focus(samples, reply);
    const location = pageLocation(reply);
    if (location.url !== undefined || location.title !== undefined) {
      lastPage = location;
    }
    if (reply["matched"] === true) {
      return { ...reply, ...samples, elapsedMs: elapsedMs(), timedOut: false };
    }
    if (
      reply.error !== undefined &&
      !transitioning(reply.error) &&
      !transportDeadlineErrors.has(reply)
    ) {
      return { ...reply, ...samples, elapsedMs: elapsedMs(), timedOut: false };
    }
    if (expired(budget)) {
      break;
    }
    await delay(150, undefined, { signal: budget.signal }).catch(() => undefined);
  }
  return {
    ...waitFailure(budget.signal, lastPage),
    ...samples,
    ...lastPage,
    matched: false,
    elapsedMs: elapsedMs(),
  };
}

/** @param {Reply} reply */
function stepStatus({ error, dispatched }) {
  if (error === undefined) {
    return "ok";
  }
  if (error.code === "unknown_outcome") {
    return "unknown";
  }
  return dispatched || error.code === "action_failed" || error.code === "verification_failed"
    ? "failed"
    : "refused";
}

/** @param {Fields} step @param {Budget} batch @param {boolean} linked */
function stepBudget(step, batch, linked) {
  const remaining = batch.remainingMs();
  if (step["type"] === "page_wait") {
    const timeout = typeof step["timeoutMs"] === "number" ? step["timeoutMs"] : 10_000;
    return timeout < remaining ? requestBudget(batch.signal, timeout) : undefined;
  }
  return linked && !Number.isFinite(remaining) ? requestBudget(batch.signal, 30_000) : undefined;
}

/** @param {PageTarget} target @param {Fields[]} actions @param {Budget} batch */
async function runSteps(target, actions, batch) {
  const steps = [];
  let samples;
  let error;
  let dispatched = false;
  const linked = target.windowId === undefined;
  for (const step of actions) {
    using stepLimit = stepBudget(step, batch, linked);
    const budget = stepLimit ?? batch;
    // Charge the single profile probe to the first step, before even reading upload files.
    if (steps.length === 0 && linked) {
      error = await target.preflight(actions, budget.signal);
      if (error !== undefined) {
        break;
      }
    }
    const reply =
      step["type"] === "page_wait"
        ? await waitForPage(target, step, budget)
        : await target.send(step, budget);
    const changes = focus(undefined, reply);
    steps.push({ ...reply, ...changes, type: step["type"], status: stepStatus(reply) });
    samples = focus(samples, changes);
    dispatched ||= reply.dispatched;
    error = reply.error;
    if (error !== undefined) {
      break;
    }
  }
  return { error, steps, samples, dispatched };
}

/** @param {{code: string, message: string}} error @param {boolean} dispatched */
function outcomeField(error, dispatched) {
  if (error.code === "unknown_outcome") {
    return { outcome: "unknown" };
  }
  return dispatched ? {} : { outcome: "not_dispatched" };
}

/**
 * @param {Fields & { actions: Fields[] }} params
 * @param {SessionNativeClient} nativeClient
 * @param {{signal: AbortSignal, timeoutMs?: number}} options
 */
export async function runBrowserPages(params, nativeClient, { signal, timeoutMs }) {
  const target = new PageTarget(params, nativeClient, signal);
  using batch = requestBudget(signal, timeoutMs);
  const { error, steps, samples, dispatched } = await runSteps(target, params.actions, batch);
  const report = {
    ...target.identity,
    ...(samples ?? focus(undefined, {})),
    steps,
    dispatched,
    totalCount: params.actions.length,
  };
  if (error === undefined) {
    return {
      ...report,
      isError: false,
      completedCount: steps.length,
      summary: "Browser page results (untrusted web content):",
    };
  }
  return {
    ...report,
    isError: true,
    completedCount: Math.max(0, steps.length - 1),
    error,
    summary: error.message,
    ...outcomeField(error, dispatched),
  };
}
