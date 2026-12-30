import { resolve } from "node:path";
import { isPageAction } from "./browser-actions.mjs";
import { startFocusAction } from "./focus-actions.mjs";
import { isObject, isPlainObject, isUnknownArray } from "./guards.mjs";
import { saveImage } from "./image-save.mjs";
import { requestBudget } from "./request-budget.mjs";
import { RequestQueue, sessionRequestAccess } from "./request-queue.mjs";
import {
  isJsonObject,
  isJsonValue,
  validatedInput,
  ValidatorRegistry,
} from "./session-validation.mjs";

/** @typedef {import("./macuse-session.mjs").Content} Content */
/** @typedef {import("./macuse-session.mjs").MacuseResult} MacuseResult */
/** @typedef {import("./macuse-session.mjs").MacuseStructuredContent} MacuseStructuredContent */
/** @typedef {import("@earendil-works/pi-ai").JsonObject} JsonObject */
/** @typedef {import("@earendil-works/pi-ai").JsonValue} JsonValue */
/** @typedef {Omit<MacuseResult, "structuredContent"> & { details: { macuse: JsonObject } }} NativeResult */
/** @typedef {import("./macuse-session.mjs").SessionOptions} SessionOptions */
/** @typedef {import("./macuse-session.mjs").SessionCallOptions} SessionCallOptions */
/** @typedef {import("./macuse-session.mjs").SessionNativeClient} SessionNativeClient */
/** @typedef {{ signal: AbortSignal, timeoutMs?: number }} RequestOptions */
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

/** @param {unknown} error @returns {string | undefined} */
const errorName = (error) =>
  isObject(error) && typeof error.name === "string" ? error.name : undefined;

/** @param {AbortSignal} signal */
const isTimeoutSignal = (signal) => signal.aborted && errorName(signal.reason) === "TimeoutError";

/**
 * @param {unknown} error
 * @param {AbortSignal} signal
 * @returns {Record<string, unknown> | undefined}
 */
function listAbortResult(error, signal) {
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

/**
 * @param {string} tool
 * @param {string} message
 * @param {NonNullable<MacuseStructuredContent["outcome"]>} outcome
 * @param {number | null} [actionCount]
 * @param {string} [code]
 * @returns {MacuseResult}
 */
export function failureResult(tool, message, outcome, actionCount = null, code) {
  const error = typeof code === "string" && code.length > 0 ? { message, code } : { message };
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
    structuredContent: structuredResult({ ...evidence, error }, actionCount),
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

/** @param {unknown} line @returns {string | undefined} */
function ocrLineText(line) {
  if (typeof line === "string") {
    return line;
  }
  if (!isObject(line) || typeof line.text !== "string") {
    return;
  }
  const { center } = line;
  if (isObject(center) && typeof center.x === "number" && typeof center.y === "number") {
    return `${line.text} @ (${Math.round(center.x)}, ${Math.round(center.y)})`;
  }
  return line.text;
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
  if (container.ocr !== undefined) {
    return container.ocr;
  }
  return isResultObject(container.screenshot) ? container.screenshot.ocr : undefined;
}

/** @param {JsonObject} native @returns {JsonValue | undefined} */
function canonicalOcr(native) {
  return (
    ocrFromContainer(native) ??
    ocrFromContainer(native.observationAfter) ??
    ocrFromContainer(native.observation)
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
    hasElements: rest.elements !== undefined,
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

/** @param {unknown} error */
const hasDispatchEvidence = (error) =>
  isObject(error) &&
  (error.code === "unknown_outcome" ||
    (isObject(error.details) &&
      (error.details.dispatched === true || error.details.outcome === "unknown")));

/** @param {unknown} error */
function rpcFailure(error) {
  const code =
    isObject(error) && typeof error.code === "string" && error.code.length > 0
      ? error.code
      : undefined;
  const base =
    isObject(error) &&
    error.name === "NativeRpcError" &&
    code !== undefined &&
    !hasDispatchEvidence(error)
      ? { outcome: "not_dispatched", dispatched: false }
      : { outcome: "unknown" };
  const details = isObject(error) ? error.details : undefined;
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

/** @param {unknown} details */
function rpcEvidence(details) {
  if (isPlainObject(details)) {
    return Object.fromEntries(Object.entries(details).filter(([, value]) => isJsonValue(value)));
  }
  return isJsonValue(details) ? { errorDetails: details } : {};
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
    result.details.macuse.savedImage = savedImage;
  } catch (error) {
    const message = `Screenshot export failed: ${errorMessage(error)}`;
    result.isError = true;
    result.details.macuse.isError = true;
    result.content.push({ type: "text", text: message });
    return message;
  }
  return;
}

/** @param {JsonValue | undefined} value */
function resultError(value) {
  if (isResultObject(value) && typeof value.message === "string" && value.message !== "") {
    return { ...value, message: value.message };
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
function structuredResult(evidence, actionCount, message) {
  const { screenshot, ...fields } = evidence;
  const steps = Array.isArray(fields.steps) ? fields.steps.filter(isResultObject) : [];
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
  if (!isObject(value)) {
    return value;
  }
  const elements = isUnknownArray(value.elements) ? value.elements : undefined;
  const ocr = isUnknownArray(value.ocr) ? value.ocr : undefined;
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
  if (
    tool === "macuse_wait" &&
    isObject(native.matchedCondition) &&
    native.matchedCondition.kind === "window_absent"
  ) {
    return false;
  }
  return (
    native.screenshot !== undefined ||
    (!isError &&
      !(tool === "macuse_wait" && native.matched === false) &&
      !(tool === "macuse_act" && native.observationSkipped === "window_closed"))
  );
}

/**
 * @param {NativeResult} result
 * @param {JsonValue | undefined} axText
 */
function appendResultFooter(result, axText) {
  let footer = result.details.macuse;
  // The helper appends the requested slice to the AX text, even for a slice-only read.
  if (typeof axText === "string" && isResultObject(footer.textSlice)) {
    const { text: _text, ...metadata } = footer.textSlice;
    footer = { ...footer, textSlice: metadata };
  }
  // A page expression can return arbitrary JSON, including keys used for native AX/OCR data.
  const page = isUnknownArray(footer.steps) && isPageAction(footer.steps[0]);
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
async function finishNativeResult(tool, native, { cwd, saveImagePath, overwrite, actionCount }) {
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
      native.screenshot,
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
function nativeRequestParams(tool, input, cwd) {
  const { saveImagePath, overwrite, ...withoutExport } = input;
  if (tool === "macuse_observe" && input.scope === "clipboard") {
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
function normalizedNativePayload(raw) {
  return isJsonObject(raw)
    ? raw
    : { summary: "Macuse Helper returned an invalid result.", outcome: "unknown", isError: true };
}

/** @param {string} tool @param {Record<string, unknown>} params */
function batchActionCount(tool, params) {
  return tool === "macuse_act" && isUnknownArray(params.actions) ? params.actions.length : null;
}

/** @param {Record<string, unknown>} params */
function codeAction({ actions }) {
  const step = isUnknownArray(actions) ? actions[0] : undefined;
  return isPageAction(step) && step.type === "page_enter_code" ? step : undefined;
}

// Native messaging identifies a browser family, not a process. Like the helper,
// match app identities exactly (case-insensitive); matchMode applies only to query.
const linkedApps = [
  { browser: "Brave", name: "Brave Browser", bundleId: "com.brave.Browser" },
  { browser: "Chrome", name: "Google Chrome", bundleId: "com.google.Chrome" },
];

/** @param {Record<string, unknown>} params */
function browserSelector(params) {
  const app = typeof params.app === "string" ? params.app.toLowerCase() : undefined;
  const family = linkedApps.find(({ browser, name, bundleId }) =>
    [browser, name, bundleId].some((identity) => identity.toLowerCase() === app),
  );
  // resolveApp accepts the full name or bundle ID, not the short family name.
  const nativeParams =
    family !== undefined && family.browser.toLowerCase() === app
      ? { ...params, app: family.name }
      : params;
  return { nativeParams, browser: family?.browser };
}

/** @param {unknown} records */
function hasLinkableApp(records) {
  return (
    isUnknownArray(records) &&
    records.some(
      (record) =>
        isObject(record) &&
        linkedApps.some(
          ({ name, bundleId }) =>
            record.bundleId === bundleId || record.name === name || record.appName === name,
        ),
    )
  );
}

const browserSetupHint =
  "No linked Chrome/Brave extension profile connected. Run /macuse-setup or 'node tools/macuse.mjs browser install' and load/enable the Macuse browser extension for background tab control without Apple Events.";

/** @param {Record<string, unknown>} params */
function linksOnly(params) {
  return (
    params.includeWindows === false &&
    params.includeApps === false &&
    params.includeDisplays !== true &&
    params.promptAccessibility !== true &&
    params.promptScreenCapture !== true &&
    params.promptAutomation !== true
  );
}

/** @param {Record<string, unknown>} params @param {string | undefined} browser @param {AbortSignal} signal */
async function linkedProfiles(params, browser, signal) {
  if (params.app !== undefined && browser === undefined) {
    return { browsers: [], unavailable: [], connected: new Set() };
  }
  const { listBrowsers } = await import("./browser-link.mjs");
  signal.throwIfAborted();
  return listBrowsers(browser === undefined ? params : { ...params, browser }, signal);
}

/** @param {unknown} value */
const unavailableEntries = (value) => (isUnknownArray(value) ? value : []);

/** @param {Record<string, unknown>} listed @param {Awaited<ReturnType<typeof linkedProfiles>>} profiles */
function mergeInventories(listed, { browsers, unavailable: links, connected }) {
  const { unavailable: native, ...targets } = listed;
  const unavailable = [...unavailableEntries(native), ...links];
  const needsSetup =
    connected.size === 0 && (hasLinkableApp(targets.apps) || hasLinkableApp(targets.windows));
  return {
    ...targets,
    browsers,
    ...(needsSetup ? { browserSetupHint } : {}),
    ...(unavailable.length === 0 ? {} : { unavailable }),
  };
}

/** @param {Record<string, unknown>} listed */
function unavailableNativeInventory(listed) {
  const {
    summary,
    error,
    isError: _isError,
    unavailable,
    ...context
  } = normalizedNativePayload(listed);
  const failure = resultError(error) ?? {
    message:
      typeof summary === "string" && summary !== "" ? summary : "Macuse Helper reported a failure.",
  };
  return {
    summary: `Listed linked browser profiles. Native inventory unavailable: ${failure.message}`,
    unavailable: [
      { ...context, source: "native", error: { code: "action_failed", ...failure } },
      ...unavailableEntries(unavailable),
    ],
  };
}

/**
 * @param {unknown} listed
 * @param {PromiseSettledResult<Awaited<ReturnType<typeof linkedProfiles>>>} probe
 * @param {AbortSignal} signal
 */
function mergeNativeList(listed, probe, signal) {
  const dispatched = isObject(listed) && listed.dispatched === true;
  if (probe.status === "rejected" || signal.aborted) {
    if (dispatched && listed.isError === true) {
      return listed;
    }
    /** @type {unknown} */
    const error = probe.status === "rejected" ? probe.reason : signal.reason;
    let failure = listAbortResult(error, signal);
    if (failure === undefined) {
      const message = errorMessage(error);
      failure = { isError: true, summary: message, error: { code: "action_failed", message } };
    }
    return dispatched ? { ...failure, dispatched } : failure;
  }
  if (!isObject(listed)) {
    return listed;
  }
  const linked = probe.value;
  if (listed.isError === true) {
    // A matching link can satisfy part of the request, but cannot hide a dispatched failure.
    if (dispatched || linked.browsers.length === 0) {
      return linked.unavailable.length === 0
        ? listed
        : {
            ...listed,
            unavailable: [...unavailableEntries(listed.unavailable), ...linked.unavailable],
          };
    }
    return mergeInventories(unavailableNativeInventory(listed), linked);
  }
  return mergeInventories(listed, linked);
}

/**
 * @param {SessionNativeClient | undefined} client
 * @param {Record<string, unknown>} params
 * @param {RequestOptions} options
 */
async function listWithBrowsers(client, params, options) {
  const { signal, timeoutMs } = options;
  const inventoryParams =
    timeoutMs !== undefined && timeoutMs >= 1 ? { ...params, timeoutMs } : params;
  if (params.pid !== undefined) {
    return client === undefined
      ? { apps: [], windows: [], browsers: [] }
      : client.call("list", inventoryParams, options);
  }
  using budget = requestBudget(signal, timeoutMs);
  budget.signal.throwIfAborted();
  const { nativeParams, browser } = browserSelector(inventoryParams);
  // Reserve time to combine healthy profiles before a stalled socket exhausts the list deadline.
  const profileTimeout =
    timeoutMs === undefined
      ? 5_000
      : Math.max(1, timeoutMs - Math.min(500, Math.ceil(timeoutMs / 2)));
  const profiles = linkedProfiles({ ...params, timeoutMs: profileTimeout }, browser, budget.signal);
  if (client === undefined) {
    const linked = await profiles;
    budget.signal.throwIfAborted();
    return mergeInventories({ apps: [], windows: [] }, linked);
  }
  // A cancelled probe may settle before the native client reports whether it dispatched.
  const [probe, native] = await Promise.allSettled([
    profiles,
    client.call("list", nativeParams, { signal: budget.signal }),
  ]);
  if (native.status === "rejected") {
    const failure = listAbortResult(native.reason, budget.signal);
    if (failure !== undefined) {
      return failure;
    }
  }
  const listed = native.status === "fulfilled" ? native.value : rpcFailure(native.reason);
  return mergeNativeList(listed, probe, budget.signal);
}

// Pi, CLI and stdio MCP all use the Mac's GUI session, not necessarily a TTY.
function defaultPromptOnFirstUse() {
  return (
    (process.env.CI ?? "") === "" &&
    (process.env.NODE_TEST_CONTEXT ?? "") === "" &&
    process.env.MACUSE_NO_PERMISSION_PROMPT !== "1"
  );
}

export class MacuseSession {
  /** @type {SessionNativeClient | undefined} */
  #nativeClient;
  /** @readonly @type {number | undefined} */
  #idleTimeoutMs;
  /** @readonly @type {boolean | undefined} */
  #promptOnFirstUse;
  /** @readonly */
  #queue = new RequestQueue();
  /** @readonly */
  #validators = new ValidatorRegistry();
  #generation = new AbortController();
  #codeEntryActive = false;
  #stopped = false;
  /** @type {Promise<void> | undefined} */
  #stopPromise;

  /** @param {SessionOptions} [options] */
  constructor({ cwd = process.cwd(), nativeClient, idleTimeoutMs, promptOnFirstUse } = {}) {
    this.cwd = cwd;
    this.#nativeClient = nativeClient;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#promptOnFirstUse = promptOnFirstUse;
  }

  /** @param {string} tool @param {AbortSignal | undefined} callerSignal */
  #callSignal(tool, callerSignal) {
    if (tool === "macuse_reset") {
      this.#cancelPending();
      if (this.#stopped) {
        return;
      }
    }
    return callerSignal === undefined
      ? this.#generation.signal
      : AbortSignal.any([callerSignal, this.#generation.signal]);
  }

  /**
   * @param {string} tool
   * @param {unknown} [input]
   * @param {SessionCallOptions} [options]
   * @returns {Promise<MacuseResult>}
   */
  async callTool(tool, input = {}, options = {}) {
    if (this.#stopped) {
      return failureResult(tool, "Macuse session is stopped.", "not_dispatched");
    }
    const cwd = resolve(options.cwd ?? this.cwd);
    let params;
    try {
      params = validatedInput(tool, input, cwd, this.#validators);
    } catch (error) {
      return failureResult(tool, errorMessage(error), "not_dispatched");
    }
    const actionCount = batchActionCount(tool, params);
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
      return failureResult(
        tool,
        "timeoutMs must be a nonnegative safe integer.",
        "not_dispatched",
        actionCount,
        "invalid_argument",
      );
    }
    if (options.signal?.aborted === true) {
      return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
    }
    const signal = this.#callSignal(tool, options.signal);
    if (signal === undefined) {
      return failureResult(tool, "Macuse session is stopped.", "not_dispatched", actionCount);
    }
    return this.#dispatchCall(tool, params, { cwd, actionCount, options, signal });
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} params
   * @param {{ cwd: string, actionCount: number | null, options: SessionCallOptions, signal: AbortSignal }} context
   */
  async #dispatchCall(tool, params, { cwd, actionCount, options, signal }) {
    let resolved = params;
    const step = codeAction(resolved);
    if (step !== undefined) {
      const entry = await this.#requestCode(resolved, step, options, signal);
      if (typeof entry === "string") {
        return failureResult(tool, entry, "not_dispatched", actionCount);
      }
      if (signal.aborted) {
        return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
      }
      resolved = { ...resolved, actions: [{ ...step, ...entry }] };
    }
    const queued = await this.#runQueued(
      tool,
      nativeRequestParams(tool, resolved, cwd),
      options.timeoutMs,
      signal,
    );
    if (queued.cancelled) {
      return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
    }
    // Queue slot is released before screenshot export and result formatting.
    return finishNativeResult(tool, normalizedNativePayload(queued.raw), {
      cwd,
      saveImagePath: resolved.saveImagePath,
      overwrite: resolved.overwrite !== false,
      actionCount,
    });
  }

  /**
   * @param {Record<string, unknown>} params
   * @param {Record<string, unknown>} step
   * @param {SessionCallOptions} options
   * @param {AbortSignal} signal
   */
  async #requestCode(params, step, options, signal) {
    if (this.#codeEntryActive) {
      return "Private code entry is already in progress.";
    }
    if (options.requestCode === undefined) {
      return "Private code entry requires interactive Pi or Roam with private prompts. Have the user enter the code directly on the verified site, never in chat.";
    }
    this.#codeEntryActive = true;
    try {
      return await this.#performCodeEntry(
        params,
        step,
        { requestCode: options.requestCode, timeoutMs: options.timeoutMs },
        signal,
      );
    } finally {
      this.#codeEntryActive = false;
    }
  }

  /**
   * @param {Record<string, unknown>} params
   * @param {Record<string, unknown>} step
   * @param {{ requestCode: NonNullable<SessionCallOptions["requestCode"]>, timeoutMs: number | undefined }} entryOptions
   * @param {AbortSignal} signal
   */
  async #performCodeEntry(params, step, entryOptions, signal) {
    const cancelled = "Private code entry cancelled before dispatch.";
    try {
      // Load the dispatch chunk before prompting: an update can replace it during entry.
      const { preflightCodeEntry } = await import("./browser-pages.mjs");
      const page = await this.#queue.enqueue(
        "shared",
        () => preflightCodeEntry(params, step, signal, entryOptions.timeoutMs),
        signal,
      );
      if (typeof page === "string" && isTimeoutSignal(signal)) {
        return page;
      }
      signal.throwIfAborted();
      if (typeof page === "string") {
        return page;
      }
      // Keep the reset signal alive, but never hold a queue slot while waiting for a person.
      const value = await entryOptions.requestCode(page.host, signal);
      if (signal.aborted || value === undefined) {
        return cancelled;
      }
      if (typeof value !== "string" || !/^[0-9]+$/u.test(value)) {
        return "Private entry accepts only a numeric verification code.";
      }
      return { origin: page.origin, value };
    } catch (error) {
      if (
        !signal.aborted &&
        error instanceof Error &&
        "code" in error &&
        error.code === "code_entry_unavailable" &&
        error.message.trim() !== ""
      ) {
        return error.message;
      }
      return signal.aborted ? cancelled : "Private code entry unavailable. Nothing was filled.";
    }
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} params
   * @param {number | undefined} explicitTimeoutMs
   * @param {AbortSignal} signal
   * @returns {Promise<{ cancelled: true } | { cancelled: false, raw: unknown }>}
   */
  async #runQueued(tool, params, explicitTimeoutMs, signal) {
    const state = { entered: false };
    /** @type {ReturnType<typeof startFocusAction> | undefined} */
    let finishFocus;
    try {
      return await this.#queue.enqueue(
        sessionRequestAccess(tool.slice("macuse_".length), params),
        async () => {
          state.entered = true;
          if (signal.aborted) {
            return { cancelled: true };
          }
          // Wait has a separate native condition deadline; allow it to return the final observation.
          const timeoutMs =
            explicitTimeoutMs ??
            (tool !== "macuse_wait" && typeof params.timeoutMs === "number"
              ? params.timeoutMs
              : undefined);
          if (tool === "macuse_act") {
            finishFocus = startFocusAction(params);
          }
          const reply = await this.#callNative(tool, params, {
            signal,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          });
          finishFocus?.(reply.cancelled ? { dispatched: false } : reply.raw);
          return reply;
        },
        signal,
      );
    } catch (error) {
      if (!state.entered && signal.aborted) {
        return { cancelled: true };
      }
      if (codeAction(params) !== undefined) {
        // Never copy a transport exception or its details into a tool result.
        finishFocus?.(undefined);
        return {
          cancelled: false,
          raw: {
            isError: true,
            outcome: "unknown",
            summary: "Unknown code entry outcome. Inspect the tab before acting again.",
          },
        };
      }
      const raw =
        (tool === "macuse_list" && params.includeBrowserTabs === true
          ? listAbortResult(error, signal)
          : undefined) ?? rpcFailure(error);
      finishFocus?.(raw);
      return { cancelled: false, raw };
    }
  }

  #nativeClientOptions() {
    return {
      promptOnFirstUse: this.#promptOnFirstUse ?? defaultPromptOnFirstUse(),
      ...(this.#idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.#idleTimeoutMs }),
    };
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} params
   * @param {RequestOptions} options
   * @returns {Promise<{ cancelled: true } | { cancelled: false, raw: unknown }>}
   */
  async #callNative(tool, params, options) {
    const browserList = tool === "macuse_list" && params.includeBrowserTabs === true;
    if (browserList && linksOnly(params)) {
      return { cancelled: false, raw: await listWithBrowsers(undefined, params, options) };
    }
    if (this.#nativeClient === undefined) {
      const { NativeClient } = await import("./native-client.mjs");
      if (options.signal.aborted) {
        return { cancelled: true };
      }
      this.#nativeClient ??= new NativeClient(this.#nativeClientOptions());
    }
    const { actions } = params;
    if (tool === "macuse_act" && isUnknownArray(actions) && actions.every(isPageAction)) {
      const { runBrowserPages } = await import("./browser-pages.mjs");
      if (options.signal.aborted) {
        return { cancelled: true };
      }
      const raw = await runBrowserPages({ ...params, actions }, this.#nativeClient, options);
      return { cancelled: false, raw };
    }
    if (options.signal.aborted) {
      return { cancelled: true };
    }
    if (browserList) {
      return { cancelled: false, raw: await listWithBrowsers(this.#nativeClient, params, options) };
    }
    const reply =
      tool === "macuse_reset"
        ? this.#nativeClient.reset({ restart: params.restart === true })
        : this.#nativeClient.call(tool.slice("macuse_".length), params, options);
    return { cancelled: false, raw: await reply };
  }

  #cancelPending() {
    this.#generation.abort();
    if (!this.#stopped) {
      this.#generation = new AbortController();
    }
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
  stop() {
    if (this.#stopPromise !== undefined) {
      return this.#stopPromise;
    }
    this.#stopped = true;
    /** @type {PromiseWithResolvers<void>} */
    const teardown = Promise.withResolvers();
    this.#stopPromise = teardown.promise;
    this.#generation.abort();
    // Do not await an external requestCode callback; it or its abort handler may await stop().
    void this.#queue
      .enqueue("exclusive", async () => {
        await this.#nativeClient?.stop();
      })
      .then(teardown.resolve, teardown.reject);
    return this.#stopPromise;
  }

  /** @returns {Promise<void>} */
  async [Symbol.asyncDispose]() {
    await this.stop();
  }
}
