import { isObject, isUnknownArray } from "./guards.mjs";
import { saveImage } from "./image-save.mjs";
import { RequestQueue } from "./request-queue.mjs";
import { validatedInput } from "./session-validation.mjs";

/** @typedef {import("./macuse-session.mjs").Content} Content */
/** @typedef {import("./macuse-session.mjs").MacuseResult} MacuseResult */
/** @typedef {import("./macuse-session.mjs").MacuseStructuredContent} MacuseStructuredContent */
/** @typedef {import("@earendil-works/pi-ai").JsonObject} JsonObject */
/** @typedef {import("@earendil-works/pi-ai").JsonValue} JsonValue */
/** @typedef {Omit<MacuseResult, "structuredContent"> & { details: { macuse: JsonObject } }} NativeResult */
/** @typedef {import("./macuse-session.mjs").SessionOptions} SessionOptions */
/** @typedef {import("./macuse-session.mjs").SessionCallOptions} SessionCallOptions */
/** @typedef {import("./macuse-session.mjs").SessionNativeClient} SessionNativeClient */
/** @typedef {import("./image-save.mjs").ScreenshotImage} ScreenshotImage */

const failedStatuses = new Set(["failed", "refused", "unknown"]);
const summaries = new Map([
  ["macuse_list", "Listed native macOS targets."],
  ["macuse_observe", "Observed the native macOS target."],
  ["macuse_act", "Native action results:"],
  ["macuse_wait", "Native wait result:"],
  ["macuse_reset", "Cleared held snapshots. Application state is unchanged."],
]);

/** @param {unknown} error */
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/** @param {unknown} value @returns {value is JsonObject} */
const isJsonObject = (value) => isObject(value) && Object.values(value).every(isJsonValue);

/** @param {unknown} value @returns {value is JsonValue} */
function isJsonValue(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  return isUnknownArray(value) ? value.every(isJsonValue) : isJsonObject(value);
}

/**
 * @param {string} tool
 * @param {string} message
 * @param {NonNullable<MacuseStructuredContent["outcome"]>} outcome
 * @param {number | null} [actionCount]
 * @returns {MacuseResult}
 */
export function failureResult(tool, message, outcome, actionCount = null) {
  const evidence = {
    tool,
    isError: true,
    outcome,
    ...(outcome === "not_dispatched" ? { dispatched: false } : {}),
  };
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    details: { macuse: evidence },
    structuredContent: structuredResult({ ...evidence, error: { message } }, actionCount),
  };
}

/** @param {Record<string, unknown>} result */
function resultFailed(result) {
  return result.isError === true || (isUnknownArray(result.steps) && result.steps.some(stepFailed));
}

/** @param {unknown} step */
function stepFailed(step) {
  return (
    isObject(step) &&
    (step.isError === true ||
      (typeof step.status === "string" && failedStatuses.has(step.status)) ||
      (typeof step.outcome === "string" && failedStatuses.has(step.outcome)))
  );
}

/**
 * @param {unknown} screenshot
 * @returns {ScreenshotImage | undefined}
 */
function screenshotImage(screenshot) {
  if (!isObject(screenshot)) {
    return;
  }
  const { base64, mimeType, width, height } = screenshot;
  if (
    typeof base64 !== "string" ||
    base64 === "" ||
    (mimeType !== "image/png" && mimeType !== "image/jpeg")
  ) {
    return;
  }
  return {
    data: base64,
    mimeType,
    ...(typeof width === "number" ? { width } : {}),
    ...(typeof height === "number" ? { height } : {}),
  };
}

/** @param {unknown} value */
function ocrText(value) {
  if (!isUnknownArray(value)) {
    return "";
  }
  return value
    .flatMap((line) => {
      if (typeof line === "string") {
        return [line];
      }
      return isObject(line) && typeof line.text === "string" ? [line.text] : [];
    })
    .join("\n");
}

/** @param {JsonValue | undefined} value @returns {value is JsonObject} */
const isResultObject = (value) => isObject(value);

/** @param {JsonValue} value */
function screenshotMetadata(value) {
  if (isResultObject(value)) {
    const { base64: _base64, ...metadata } = value;
    return metadata;
  }
  return value;
}

/** @param {string} tool @param {Record<string, unknown>} result */
function recordingSummary(tool, { active, sessionId, maxDurationSec, stepCount, redactedCount }) {
  if (!tool.startsWith("macuse_record_") || typeof active !== "boolean") {
    return;
  }
  if (active && tool === "macuse_record_start" && typeof maxDurationSec === "number") {
    return `Workflow recording started (up to ${maxDurationSec} seconds).`;
  }
  if (typeof sessionId !== "string") {
    return "No workflow recording in this helper session.";
  }
  const state = active ? "active" : "stopped";
  if (typeof stepCount !== "number" || typeof redactedCount !== "number") {
    return `Workflow recording ${state}.`;
  }
  return `Workflow recording ${state}: steps ${stepCount}, redacted inputs ${redactedCount}.`;
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} result
 * @returns {Content[]}
 */
function nativeText(tool, result) {
  const { summary, axText, screenshot, ocr, restarted } = result;
  const fallback =
    tool === "macuse_reset" && restarted === true
      ? "Restarted MacuseHelper.app and cleared held snapshots. Application state is unchanged."
      : summaries.get(tool);
  const recognized = ocrText(ocr ?? (isObject(screenshot) ? screenshot.ocr : undefined));
  const lines = [
    typeof summary === "string" ? summary : (fallback ?? recordingSummary(tool, result)),
    axText,
    recognized === "" ? undefined : `OCR:\n${recognized}`,
  ];
  return lines.flatMap((text) =>
    typeof text === "string" && text !== "" ? [{ type: "text", text }] : [],
  );
}

/**
 * @param {string} tool
 * @param {JsonObject} native
 * @returns {{ result: NativeResult, imageError: string | undefined }}
 */
function nativeResult(tool, native) {
  const { summary: _summary, axText: _axText, clipboardData, screenshot, ...evidence } = native;
  const image = screenshotImage(screenshot);
  const imageError =
    screenshot !== undefined && screenshot !== null && image === undefined
      ? "Macuse Helper returned an invalid screenshot."
      : undefined;
  const isError = resultFailed(native) || imageError !== undefined;
  const content = nativeText(tool, native);
  if (clipboardData !== undefined) {
    content.push({ type: "text", text: JSON.stringify({ clipboardData }) });
  }
  if (imageError !== undefined) {
    content.push({ type: "text", text: imageError });
  }
  if (image !== undefined) {
    content.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return {
    imageError,
    result: {
      content,
      isError,
      details: {
        macuse: {
          ...evidence,
          ...(screenshot === undefined ? {} : { screenshot: screenshotMetadata(screenshot) }),
          tool,
          isError,
        },
      },
    },
  };
}

/** @param {unknown} error @param {string | undefined} code */
function isPreDispatchRpcError(error, code) {
  return (
    isObject(error) &&
    error.name === "NativeRpcError" &&
    code !== undefined &&
    code !== "unknown_outcome"
  );
}

/** @param {unknown} error */
function rpcFailure(error) {
  const code = isObject(error) && typeof error.code === "string" ? error.code : undefined;
  const base = isPreDispatchRpcError(error, code)
    ? { outcome: "not_dispatched", dispatched: false }
    : { outcome: "unknown" };
  const details = isObject(error) ? error.details : undefined;
  return {
    ...base,
    ...(isObject(details) ? details : {}),
    error: { message: errorMessage(error), ...(code === undefined ? {} : { code }) },
    ...(details !== undefined && !isObject(details) ? { errorDetails: details } : {}),
    summary: errorMessage(error),
    isError: true,
  };
}

/**
 * @param {NativeResult} result
 * @param {string} cwd
 * @param {string} path
 * @param {unknown} screenshot
 * @returns {Promise<string | undefined>}
 */
async function attachSavedImage(result, cwd, path, screenshot) {
  try {
    const image = screenshotImage(screenshot);
    if (image === undefined) {
      throw new Error("No PNG or JPEG screenshot was returned.");
    }
    Object.assign(result.details.macuse, { savedImage: await saveImage(cwd, path, image) });
  } catch (error) {
    const message = `Screenshot export failed: ${errorMessage(error)}`;
    Object.assign(result, { isError: true });
    Object.assign(result.details.macuse, { isError: true });
    result.content.push({ type: "text", text: message });
    return message;
  }
  return;
}

/** @param {JsonValue | undefined} value */
function resultError(value) {
  if (isResultObject(value) && typeof value.message === "string") {
    return { ...value, message: value.message };
  }
  return;
}

/** @param {JsonValue | undefined} value */
const count = (value) => (typeof value === "number" ? value : null);

/**
 * @param {JsonObject} evidence
 * @param {JsonObject[]} steps
 * @returns {Pick<MacuseStructuredContent, "dispatched" | "outcome">}
 */
function dispatchEvidence({ dispatched, outcome }, steps) {
  if (outcome === "not_dispatched") {
    return { dispatched: false, outcome };
  }
  const unknown =
    outcome === "unknown" ||
    steps.some((step) => step.status === "unknown" || step.outcome === "unknown");
  const sent =
    typeof dispatched === "boolean"
      ? dispatched
      : steps.some((step) => step.dispatched === true) || null;
  return { dispatched: sent, outcome: unknown ? "unknown" : null };
}

/** @param {JsonObject} fields @param {JsonObject[]} steps @param {string} [message] */
function structuredError(fields, steps, message) {
  if (fields.isError !== true) {
    return null;
  }
  return (
    resultError(fields.error) ??
    resultError(steps.find(stepFailed)?.error) ?? {
      message: message ?? "Macuse Helper reported a failure.",
    }
  );
}

/**
 * @param {JsonObject & { tool: string, isError: boolean }} evidence
 * @param {number | null} actionCount
 * @param {string} [message]
 * @returns {MacuseStructuredContent}
 */
function structuredResult(evidence, actionCount, message) {
  const { screenshot, ...fields } = evidence;
  const steps = isUnknownArray(fields.steps) ? fields.steps.filter(isJsonObject) : [];
  const dispatch = dispatchEvidence(fields, steps);
  const refusedBatch = fields.tool === "macuse_act" && dispatch.outcome === "not_dispatched";
  return {
    ...fields,
    ...dispatch,
    error: structuredError(fields, steps, message),
    steps,
    completedCount: count(fields.completedCount) ?? (refusedBatch ? 0 : null),
    totalCount: count(fields.totalCount) ?? actionCount,
    savedImage: isResultObject(fields.savedImage) ? fields.savedImage : null,
    ...(screenshot === undefined
      ? {}
      : { screenshot: isResultObject(screenshot) ? screenshot : null }),
  };
}

/**
 * @param {string} key
 * @param {unknown} value
 * @returns {unknown}
 */
function footerValue(key, value) {
  if (key === "axText") {
    return;
  }
  if (!isObject(value) || !isUnknownArray(value.elements)) {
    return value;
  }
  const { elements, ...metadata } = value;
  return { ...metadata, elementCount: elements.length };
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} native
 * @param {boolean} isError
 */
const shouldExportScreenshot = (tool, native, isError) =>
  native.screenshot !== undefined ||
  (!isError &&
    !(tool === "macuse_wait" && native.matched === false) &&
    !(tool === "macuse_act" && native.observationSkipped === "window_closed"));

/** @param {NativeResult} result */
function appendResultFooter(result) {
  const metadata = result.details.macuse;
  result.content.push({ type: "text", text: JSON.stringify(metadata, footerValue) });
  if (
    result.isError &&
    metadata.tool === "macuse_act" &&
    (metadata.dispatched !== false || metadata.outcome === "unknown")
  ) {
    result.content.push({
      type: "text",
      text: "Inspect fresh state before continuing. Never automatically replay a dispatched or unknown-outcome action.",
    });
  }
}

/**
 * @param {string} tool
 * @param {JsonObject} native
 * @param {{ cwd: string, saveImagePath: unknown, actionCount: number | null }} options
 * @returns {Promise<MacuseResult>}
 */
async function finishNativeResult(tool, native, { cwd, saveImagePath, actionCount }) {
  const { result, imageError } = nativeResult(tool, native);
  let exportError;
  if (typeof saveImagePath === "string" && shouldExportScreenshot(tool, native, result.isError)) {
    exportError = await attachSavedImage(result, cwd, saveImagePath, native.screenshot);
  }
  appendResultFooter(result);
  const { axText, clipboardData, summary } = native;
  const structuredContent = structuredResult(
    {
      ...result.details.macuse,
      tool,
      isError: result.isError,
      ...(axText === undefined ? {} : { axText }),
      ...(clipboardData === undefined ? {} : { clipboardData }),
      ...(summary === undefined ? {} : { summary }),
    },
    actionCount,
    exportError ?? imageError ?? (typeof summary === "string" ? summary : undefined),
  );
  return { ...result, structuredContent };
}

// Pi, CLI and stdio MCP all use the Mac's GUI session, not necessarily a TTY.
function promptOnFirstUse() {
  return (
    (process.env.CI ?? "") === "" &&
    (process.env.NODE_TEST_CONTEXT ?? "") === "" &&
    process.env.MACUSE_NO_PERMISSION_PROMPT !== "1"
  );
}

export class MacuseSession {
  /** @type {SessionNativeClient | undefined} */
  #nativeClient;
  /** @readonly */
  #queue = new RequestQueue();
  #generation = new AbortController();

  /** @param {SessionOptions} [options] */
  constructor({ cwd = process.cwd(), nativeClient } = {}) {
    this.cwd = cwd;
    this.#nativeClient = nativeClient;
  }

  /**
   * @param {string} tool
   * @param {unknown} [input]
   * @param {SessionCallOptions} [options]
   * @returns {Promise<MacuseResult>}
   */
  async callTool(tool, input = {}, options = {}) {
    let params;
    try {
      params = validatedInput(tool, input);
    } catch (error) {
      return failureResult(tool, errorMessage(error), "not_dispatched");
    }
    if (options.signal?.aborted === true) {
      return failureResult(tool, "Cancelled before dispatch.", "not_dispatched");
    }
    if (tool === "macuse_reset") {
      this.#cancelPending();
    }
    const signal =
      options.signal === undefined
        ? this.#generation.signal
        : AbortSignal.any([options.signal, this.#generation.signal]);
    return this.#queue.enqueue(tool.slice("macuse_".length), async (dispatched) => {
      if (signal.aborted) {
        return failureResult(tool, "Cancelled before dispatch.", "not_dispatched");
      }
      // Wait has a separate native condition deadline; allow it to return the final observation.
      const timeoutMs =
        options.timeoutMs ??
        (tool !== "macuse_wait" && typeof params.timeoutMs === "number"
          ? params.timeoutMs
          : undefined);
      return this.#callNative(
        tool,
        params,
        {
          cwd: options.cwd ?? this.cwd,
          signal,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
        dispatched,
      );
    });
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} input
   * @param {{ cwd: string, signal: AbortSignal, timeoutMs?: number }} options
   * @param {() => void} dispatched
   * @returns {Promise<MacuseResult>}
   */
  async #callNative(tool, input, { cwd, ...options }, dispatched) {
    const { saveImagePath, ...withoutExportPath } = input;
    // A wait can infer a surface from an opaque snapshot. The helper must see the
    // export request to reject it for that scope; only this session writes the file.
    const params = tool === "macuse_wait" ? input : withoutExportPath;
    const actionCount =
      tool === "macuse_act" && isUnknownArray(input.actions) ? input.actions.length : null;
    /** @type {unknown} */
    let raw;
    try {
      this.#nativeClient ??= new (await import("./native-client.mjs")).NativeClient({
        promptOnFirstUse: promptOnFirstUse(),
      });
      if (options.signal.aborted) {
        return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
      }
      const reply =
        tool === "macuse_reset"
          ? this.#nativeClient.reset({ restart: params.restart === true })
          : this.#nativeClient.call(tool.slice("macuse_".length), params, options);
      dispatched();
      raw = await reply;
    } catch (error) {
      raw = rpcFailure(error);
    }
    const native = isJsonObject(raw)
      ? raw
      : { summary: "Macuse Helper returned an invalid result.", outcome: "unknown", isError: true };
    return finishNativeResult(tool, native, { cwd, saveImagePath, actionCount });
  }

  #cancelPending() {
    this.#generation.abort();
    this.#generation = new AbortController();
  }

  /**
   * @param {{ restart?: boolean | undefined }} [input]
   * @returns {Promise<MacuseResult>}
   */
  reset(input = {}) {
    return this.callTool("macuse_reset", input);
  }

  /** @returns {{ native: ReturnType<SessionNativeClient["status"]> }} */
  status() {
    return {
      native: this.#nativeClient?.status() ?? { running: false, activeRequests: 0 },
    };
  }

  /** @returns {Promise<void>} */
  async stop() {
    this.#cancelPending();
    await this.#queue.enqueue("stop", async () => {
      await this.#nativeClient?.stop();
    });
  }
}
