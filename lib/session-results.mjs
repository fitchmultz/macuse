import { isPageAction } from "./browser-actions.mjs";
import { isObject, isPlainObject, isUnknownArray } from "./guards.mjs";
import { saveImage } from "./image-save.mjs";
import { isJsonObject, isJsonValue } from "./session-validation.mjs";

/** @typedef {import("./image-save.mjs").ScreenshotImage} ScreenshotImage */
/** @typedef {import("./json-types.d.mts").JsonObject} JsonObject */
/** @typedef {import("./json-types.d.mts").JsonValue} JsonValue */
/** @typedef {import("./macuse-session.mjs").Content} Content */
/** @typedef {import("./macuse-session.mjs").MacuseResult} MacuseResult */
/** @typedef {import("./macuse-session.mjs").MacuseStructuredContent} MacuseStructuredContent */
/** @typedef {Omit<MacuseResult, "structuredContent"> & { details: { macuse: JsonObject } }} NativeResult */

const failedStatuses = new Set(["failed", "refused", "unknown"]);
const summaries = new Map([
  ["macuse_list", "Listed native macOS targets."],
  ["macuse_observe", "Observed the native macOS target."],
  ["macuse_act", "Native action results:"],
  ["macuse_wait", "Native wait result:"],
  ["macuse_reset", "Cleared held snapshots. Application state is unchanged."],
]);

/** @param {unknown} error @returns {string} */
export const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/** @param {unknown} error @returns {string | undefined} */
const errorName = (error) =>
  isObject(error) && typeof error["name"] === "string" ? error["name"] : undefined;

/** @param {AbortSignal} signal @returns {boolean} */
export const isTimeoutSignal = (signal) =>
  signal.aborted && errorName(signal.reason) === "TimeoutError";

/** @param {unknown} error */
const hasDispatchEvidence = (error) => {
  if (!isObject(error)) {
    return false;
  }
  if (error["code"] === "unknown_outcome") {
    return true;
  }
  const details = error["details"];
  return isObject(details) && (details["dispatched"] === true || details["outcome"] === "unknown");
};

/** @param {unknown} details */
function rpcEvidence(details) {
  if (isPlainObject(details)) {
    return Object.fromEntries(Object.entries(details).filter(([, value]) => isJsonValue(value)));
  }
  return isJsonValue(details) ? { errorDetails: details } : {};
}

/** @param {unknown} error @returns {Record<string, unknown>} */
export function rpcFailure(error) {
  const rawCode = isObject(error) ? error["code"] : undefined;
  const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : undefined;
  const base =
    isObject(error) &&
    error["name"] === "NativeRpcError" &&
    code !== undefined &&
    !hasDispatchEvidence(error)
      ? { outcome: "not_dispatched", dispatched: false }
      : { outcome: "unknown" };
  const details = isObject(error) ? error["details"] : undefined;
  const evidence = rpcEvidence(details);
  const message = errorMessage(error);
  return {
    ...evidence,
    ...base,
    error: { message, ...(code === undefined ? {} : { code }) },
    summary: message,
    isError: true,
  };
}

/**
 * @param {unknown} error
 * @param {AbortSignal} signal
 * @returns {Record<string, unknown> | undefined}
 */
export function listAbortResult(error, signal) {
  if (hasDispatchEvidence(error)) {
    return rpcFailure(error);
  }
  const timedOut = errorName(error) === "TimeoutError" || isTimeoutSignal(signal);
  if (!signal.aborted && errorName(error) !== "AbortError" && !timedOut) {
    return;
  }
  const message = timedOut ? "Browser list request timed out." : "Browser list request cancelled.";
  return {
    isError: true,
    summary: message,
    error: timedOut ? { code: "timeout", message } : { message },
  };
}

/** @param {unknown} step */
function stepFailed(step) {
  if (!isObject(step)) {
    return false;
  }
  const status = step["status"];
  const outcome = step["outcome"];
  return (
    step["isError"] === true ||
    (typeof status === "string" && failedStatuses.has(status)) ||
    (typeof outcome === "string" && failedStatuses.has(outcome))
  );
}

/** @param {Record<string, unknown>} result */
function resultFailed(result) {
  const steps = result["steps"];
  return result["isError"] === true || (isUnknownArray(steps) && steps.some(stepFailed));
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

/** @param {unknown} line @returns {string | undefined} */
function ocrLineText(line) {
  if (typeof line === "string") {
    return line;
  }
  if (!isObject(line)) {
    return;
  }
  const text = line["text"];
  if (typeof text !== "string") {
    return;
  }
  const { center } = line;
  if (isObject(center) && typeof center["x"] === "number" && typeof center["y"] === "number") {
    return `${text} @ (${Math.round(center["x"])}, ${Math.round(center["y"])})`;
  }
  return text;
}

/** @param {unknown} value */
function ocrText(value) {
  if (!isUnknownArray(value)) {
    return "";
  }
  return value
    .flatMap((line) => {
      const formatted = ocrLineText(line);
      return formatted === undefined ? [] : [formatted];
    })
    .join("\n");
}

/** @param {JsonValue | undefined} value @returns {value is JsonObject} */
const isResultObject = (value) => isObject(value);

/** @param {JsonValue} value */
function screenshotMetadata(value) {
  if (isResultObject(value)) {
    const { base64: _base64, ocr: _ocr, ...metadata } = value;
    return metadata;
  }
  return value;
}

/** @param {JsonValue | undefined} container @returns {JsonValue | undefined} */
function ocrFromContainer(container) {
  if (!isResultObject(container)) {
    return;
  }
  if (container["ocr"] !== undefined) {
    return container["ocr"];
  }
  const screenshot = container["screenshot"];
  return isResultObject(screenshot) ? screenshot["ocr"] : undefined;
}

/** @param {JsonObject} native @returns {JsonValue | undefined} */
function canonicalOcr(native) {
  return (
    ocrFromContainer(native) ??
    ocrFromContainer(native["observationAfter"]) ??
    ocrFromContainer(native["observation"])
  );
}

/**
 * @param {JsonValue} obs
 * @param {{ hasAxText: boolean, hasElements: boolean, hasOcr: boolean }} topLevel
 * @returns {JsonValue}
 */
function dedupeObservation(obs, topLevel) {
  if (!isResultObject(obs)) {
    return obs;
  }
  const { axText, elements, ocr, screenshot, ...rest } = obs;
  return {
    ...rest,
    ...(axText === undefined || topLevel.hasAxText ? {} : { axText }),
    ...(elements === undefined || topLevel.hasElements ? {} : { elements }),
    ...(ocr === undefined || topLevel.hasOcr ? {} : { ocr }),
    ...(screenshot === undefined ? {} : { screenshot: screenshotMetadata(screenshot) }),
  };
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
 * @param {JsonValue | undefined} ocr
 * @returns {Content[]}
 */
function nativeText(tool, result, ocr) {
  const { summary, axText, restarted } = result;
  const fallback =
    tool === "macuse_reset" && restarted === true
      ? "Restarted MacuseHelper.app and cleared held snapshots. Application state is unchanged."
      : summaries.get(tool);
  const recognized = ocrText(ocr);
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
 * @param {JsonObject} evidence
 * @param {JsonValue | undefined} screenshot
 * @param {JsonValue | undefined} ocr
 * @param {boolean} hasAxText
 * @returns {JsonObject}
 */
function canonicalEvidence(evidence, screenshot, ocr, hasAxText) {
  const { observationAfter, observation, ocr: _rawOcr, ...rest } = evidence;
  const topLevel = {
    hasAxText,
    hasElements: rest["elements"] !== undefined,
    hasOcr: ocr !== undefined,
  };
  return {
    ...rest,
    ...(ocr === undefined ? {} : { ocr }),
    ...(screenshot === undefined ? {} : { screenshot: screenshotMetadata(screenshot) }),
    ...(observationAfter === undefined
      ? {}
      : { observationAfter: dedupeObservation(observationAfter, topLevel) }),
    ...(observation === undefined ? {} : { observation: dedupeObservation(observation, topLevel) }),
  };
}

/**
 * @param {string} tool
 * @param {JsonObject} native
 * @returns {{ result: NativeResult, imageError: string | undefined }}
 */
function nativeResult(tool, native) {
  const { summary: _summary, axText, clipboardData, screenshot, ...evidence } = native;
  const ocr = canonicalOcr(native);
  const image = screenshotImage(screenshot);
  const imageError =
    screenshot !== undefined && screenshot !== null && image === undefined
      ? "Macuse Helper returned an invalid screenshot."
      : undefined;
  const isError = resultFailed(native) || imageError !== undefined;
  const content = nativeText(tool, native, ocr);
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
          ...canonicalEvidence(evidence, screenshot, ocr, typeof axText === "string"),
          tool,
          isError,
        },
      },
    },
  };
}

/**
 * @param {NativeResult} result
 * @param {{ cwd: string, path: string, overwrite: boolean }} target
 * @param {unknown} screenshot
 * @returns {Promise<string | undefined>}
 */
async function attachSavedImage(result, { cwd, path, overwrite }, screenshot) {
  try {
    const image = screenshotImage(screenshot);
    if (image === undefined) {
      throw new Error("No PNG or JPEG screenshot was returned.");
    }
    const savedImage = await saveImage(cwd, path, image, overwrite);
    result.details.macuse["savedImage"] = savedImage;
  } catch (error) {
    const message = `Screenshot export failed: ${errorMessage(error)}`;
    result.isError = true;
    result.details.macuse["isError"] = true;
    result.content.push({ type: "text", text: message });
    return message;
  }
  return;
}

/** @param {JsonValue | undefined} value @returns {(JsonObject & { message: string }) | undefined} */
export function resultError(value) {
  if (isResultObject(value)) {
    const message = value["message"];
    if (typeof message === "string" && message !== "") {
      return { ...value, message };
    }
  }
  return;
}

/** @param {JsonValue | undefined} value */
const count = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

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
    steps.some((step) => step["status"] === "unknown" || step["outcome"] === "unknown");
  const sent =
    typeof dispatched === "boolean"
      ? dispatched
      : steps.some((step) => step["dispatched"] === true) || null;
  return { dispatched: sent, outcome: unknown ? "unknown" : null };
}

/** @param {JsonObject} fields @param {JsonObject[]} steps @param {string} [message] */
function structuredError(fields, steps, message) {
  if (fields["isError"] !== true) {
    return null;
  }
  return (
    resultError(fields["error"]) ??
    resultError(steps.find(stepFailed)?.["error"]) ?? {
      message:
        message === undefined || message === "" ? "Macuse Helper reported a failure." : message,
    }
  );
}

/**
 * @param {JsonObject & { tool: string, isError: boolean }} evidence
 * @param {number | null} actionCount
 * @param {string} [message]
 * @returns {MacuseStructuredContent}
 */
export function structuredResult(evidence, actionCount, message) {
  const { screenshot, ...fields } = evidence;
  const rawSteps = fields["steps"];
  const steps = Array.isArray(rawSteps) ? rawSteps.filter(isResultObject) : [];
  const dispatch = dispatchEvidence(fields, steps);
  const refusedBatch = fields.tool === "macuse_act" && dispatch.outcome === "not_dispatched";
  const savedImage = fields["savedImage"];
  return {
    ...fields,
    ...dispatch,
    error: structuredError(fields, steps, message),
    steps,
    completedCount: count(fields["completedCount"]) ?? (refusedBatch ? 0 : null),
    totalCount: count(fields["totalCount"]) ?? actionCount,
    savedImage: isResultObject(savedImage) ? savedImage : null,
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
  if (!isObject(value)) {
    return value;
  }
  const elements = isUnknownArray(value["elements"]) ? value["elements"] : undefined;
  const ocr = isUnknownArray(value["ocr"]) ? value["ocr"] : undefined;
  if (elements === undefined && ocr === undefined) {
    return value;
  }
  const { elements: _elements, ocr: _ocr, ...metadata } = value;
  return {
    ...metadata,
    ...(elements === undefined ? {} : { elementCount: elements.length }),
    ...(ocr === undefined ? {} : { ocrCount: ocr.length }),
  };
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} native
 * @param {boolean} isError
 */
function shouldExportScreenshot(tool, native, isError) {
  const matchedCondition = native["matchedCondition"];
  if (
    tool === "macuse_wait" &&
    isObject(matchedCondition) &&
    matchedCondition["kind"] === "window_absent"
  ) {
    return false;
  }
  return (
    native["screenshot"] !== undefined ||
    (!isError &&
      !(tool === "macuse_wait" && native["matched"] === false) &&
      !(tool === "macuse_act" && native["observationSkipped"] === "window_closed"))
  );
}

/**
 * @param {NativeResult} result
 * @param {JsonValue | undefined} axText
 */
function appendResultFooter(result, axText) {
  let footer = result.details.macuse;
  // The helper appends the requested slice to the AX text, even for a slice-only read.
  const textSlice = footer["textSlice"];
  if (typeof axText === "string" && isResultObject(textSlice)) {
    const { text: _text, ...metadata } = textSlice;
    footer = { ...footer, textSlice: metadata };
  }
  // A page expression can return arbitrary JSON, including keys used for native AX/OCR data.
  const steps = footer["steps"];
  const page = isUnknownArray(steps) && isPageAction(steps[0]);
  result.content.push({
    type: "text",
    text: JSON.stringify(footer, page ? undefined : footerValue),
  });
}

/**
 * @param {string} tool
 * @param {JsonObject} native
 * @param {{ cwd: string, saveImagePath: unknown, overwrite: boolean, actionCount: number | null }} options
 * @returns {Promise<MacuseResult>}
 */
export async function finishNativeResult(
  tool,
  native,
  { cwd, saveImagePath, overwrite, actionCount },
) {
  const { result, imageError } = nativeResult(tool, native);
  let exportError;
  if (
    imageError === undefined &&
    typeof saveImagePath === "string" &&
    shouldExportScreenshot(tool, native, result.isError)
  ) {
    exportError = await attachSavedImage(
      result,
      { cwd, path: saveImagePath, overwrite },
      native["screenshot"],
    );
  }
  const { axText, clipboardData, summary } = native;
  appendResultFooter(result, axText);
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
    exportError ??
      imageError ??
      (typeof summary === "string" && summary !== "" ? summary : undefined),
  );
  return { ...result, structuredContent };
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} input
 * @param {string} cwd
 * @returns {Record<string, unknown>}
 */
export function nativeRequestParams(tool, input, cwd) {
  const { saveImagePath, overwrite, ...withoutExport } = input;
  if (tool === "macuse_observe" && input["scope"] === "clipboard") {
    return { ...withoutExport, cwd, ...(overwrite === undefined ? {} : { overwrite }) };
  }
  if (tool === "macuse_act") {
    const { displayId, windowId, pid, app, snapshotId } = input;
    const targetsDisplay =
      displayId !== undefined &&
      windowId === undefined &&
      pid === undefined &&
      app === undefined &&
      snapshotId === undefined;
    return {
      ...withoutExport,
      ...(targetsDisplay ? { scope: "display" } : {}),
      cwd,
    };
  }
  // Wait can still inspect saveImagePath natively; only this session writes the file.
  return tool === "macuse_wait" && saveImagePath !== undefined
    ? { ...withoutExport, saveImagePath }
    : withoutExport;
}

/** @param {unknown} raw @returns {JsonObject} */
export function normalizedNativePayload(raw) {
  return isJsonObject(raw)
    ? raw
    : { summary: "Macuse Helper returned an invalid result.", outcome: "unknown", isError: true };
}

/** @param {string} tool @param {Record<string, unknown>} params @returns {number | null} */
export function batchActionCount(tool, params) {
  const actions = params["actions"];
  return tool === "macuse_act" && isUnknownArray(actions) ? actions.length : null;
}

/** @param {Record<string, unknown>} params @returns {Record<string, unknown> | undefined} */
export function codeAction({ actions }) {
  const step = isUnknownArray(actions) ? actions[0] : undefined;
  return isPageAction(step) && step.type === "page_enter_code" ? step : undefined;
}
