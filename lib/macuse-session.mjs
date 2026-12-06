import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { isObject, isUnknownArray } from "./guards.mjs";
import { saveImage } from "./image-save.mjs";
import { isGlobalAction, observeOptionProperties, tools } from "./tools.mjs";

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

const validator = new AjvJsonSchemaValidator();
const validators = new Map(
  tools.map(({ name, inputSchema }) => [name, validator.getValidator(inputSchema)]),
);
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

/** @param {Record<string, unknown>} params */
function validateRecordingStart({ allowRecording, safetyNote }) {
  if (allowRecording !== true || typeof safetyNote !== "string" || safetyNote.trim() === "") {
    throw new Error("macuse_record_start requires allowRecording:true and a non-empty safetyNote.");
  }
}

/**
 * @param {string} tool
 * @param {unknown} input
 * @returns {Record<string, unknown>}
 */
function validatedInput(tool, input) {
  const validate = validators.get(tool);
  if (validate === undefined) {
    throw new Error(`Unknown macuse tool: ${tool}`);
  }
  if (!isObject(input)) {
    throw new Error(`${tool} arguments must be an object.`);
  }
  const params = structuredClone(input);
  if (tool === "macuse_record_start") {
    validateRecordingStart(params);
  }
  const check = validate(params);
  if (!check.valid) {
    throw new Error(`${tool}: ${check.errorMessage}`);
  }
  if (tool === "macuse_observe") {
    validateObservation(params);
    return params.saveImagePath === undefined ? params : { ...params, screenshot: true };
  }
  if (tool === "macuse_wait") {
    validateWait(params);
    return params.saveImagePath === undefined ? params : { ...params, screenshot: true };
  }
  return tool === "macuse_act" ? normalizedActions(params) : params;
}

/** @param {Record<string, unknown>} params */
function validateObservation(params) {
  if (params.scope === "clipboard") {
    validateClipboardObservation(params);
    return;
  }
  if (params.clipboard !== undefined) {
    throw new Error('clipboard options require scope: "clipboard".');
  }
  validateObserveFilter(params);
  validateObservationDiff(params);
  validateObservationTarget(params);
  validateObservationTextRange(params);
  validateObservationGeometryTarget(params);
  validateObservationGeometry(params);
}

/** @param {Record<string, unknown>} params */
function validateClipboardObservation(params) {
  if (typeof params.safetyNote !== "string" || params.safetyNote.trim() === "") {
    throw new Error("Clipboard reads require a non-empty safetyNote.");
  }
  if (
    Object.keys(params).some(
      (key) => !["scope", "clipboard", "safetyNote", "timeoutMs"].includes(key),
    )
  ) {
    throw new Error("Clipboard scope cannot be combined with window or image parameters.");
  }
  const { clipboard } = params;
  if (!isObject(clipboard)) {
    throw new Error("Provide the requested clipboard format.");
  }
  const binary = clipboard.format === "rtf" || clipboard.format === "png";
  if (binary !== (clipboard.outputPath !== undefined)) {
    throw new Error("Only PNG and RTF require clipboard.outputPath.");
  }
}

const surfaceScopes = new Set(["extras", "dock", "notifications", "menus"]);
const singletonSurfaceScopes = new Set(["dock", "notifications"]);
const elementWaitKinds = new Set([
  "element_present",
  "element_absent",
  "element_value",
  "element_enabled",
]);
const windowTextWaitKinds = new Set(["window_title", "window_url"]);
const legacyTextWaitKinds = new Set(["title_contains", "document_contains"]);
const anyOfDisallowedLeafFields = [
  "text",
  "matchMode",
  "role",
  "title",
  "value",
  "ref",
  "snapshotId",
];

/** @param {unknown} scope @returns {scope is string} */
const isSurfaceScope = (scope) => typeof scope === "string" && surfaceScopes.has(scope);

/** @param {unknown} kind @returns {kind is string} */
const isElementWaitKind = (kind) => typeof kind === "string" && elementWaitKinds.has(kind);

/** @param {unknown} kind @returns {kind is string} */
const supportsWaitMatchMode = (kind) =>
  isElementWaitKind(kind) || (typeof kind === "string" && windowTextWaitKinds.has(kind));

/** @param {Record<string, unknown>} params */
const hasCaptureRequest = ({ screenshot, ocr, saveImagePath }) =>
  screenshot === true || ocr === true || saveImagePath !== undefined;

/** @param {Record<string, unknown>} condition @param {string} label */
function validateWaitMatchMode(condition, label) {
  if (condition.matchMode === undefined) {
    return;
  }
  if (!supportsWaitMatchMode(condition.kind)) {
    throw new Error(
      `${label}.matchMode is only supported for element_*, window_title, and window_url wait conditions.`,
    );
  }
  if (condition.text === undefined) {
    throw new Error(`${label}.matchMode requires ${label}.text.`);
  }
}

/** @param {Record<string, unknown>} condition @param {string} label */
function validateLeafWaitCondition(condition, label) {
  const { kind, text, value, conditions } = condition;
  if (typeof kind !== "string" || kind === "anyOf") {
    throw new Error(
      `${label}.kind must be a valid leaf wait condition (nested anyOf is not allowed).`,
    );
  }
  if (conditions !== undefined) {
    throw new Error(`${label}.conditions is only supported when kind is "anyOf".`);
  }
  if (windowTextWaitKinds.has(kind) && !isNonEmptyString(text)) {
    throw new Error(`${label}.kind: "${kind}" requires a non-empty text string.`);
  }
  if (legacyTextWaitKinds.has(kind) && typeof text !== "string") {
    throw new Error(`${label}.kind: "${kind}" requires text.`);
  }
  if (kind === "element_value" && value === undefined) {
    throw new Error(`${label}.kind: "element_value" requires value.`);
  }
  validateWaitMatchMode(condition, label);
}

/** @param {Record<string, unknown>} condition @returns {Record<string, unknown>[]} */
function extractWaitLeaves(condition) {
  if (condition.kind !== "anyOf") {
    validateLeafWaitCondition(condition, "condition");
    return [condition];
  }
  if (anyOfDisallowedLeafFields.some((field) => condition[field] !== undefined)) {
    throw new Error(
      'condition.kind: "anyOf" only accepts conditions (move leaf fields into condition.conditions).',
    );
  }
  const { conditions } = condition;
  if (!isUnknownArray(conditions) || conditions.length < 2 || conditions.length > 10) {
    throw new Error('condition.kind: "anyOf" requires 2 to 10 leaf conditions.');
  }
  /** @type {Record<string, unknown>[]} */
  const leaves = [];
  for (const [index, entry] of conditions.entries()) {
    if (!isObject(entry)) {
      throw new Error(`condition.conditions[${index}] must be an object.`);
    }
    validateLeafWaitCondition(entry, `condition.conditions[${index}]`);
    leaves.push(entry);
  }
  return leaves;
}

/** @param {Record<string, unknown>} params */
function validateWait(params) {
  const condition = isObject(params.condition) ? params.condition : undefined;
  if (condition === undefined) {
    throw new Error("Expected condition object.");
  }
  const leaves = extractWaitLeaves(condition);
  const hasWindowAbsent = leaves.some((leaf) => leaf.kind === "window_absent");
  if (hasWindowAbsent && hasCaptureRequest(params)) {
    const subject =
      condition.kind === "anyOf"
        ? 'condition.kind: "anyOf" containing "window_absent"'
        : 'condition.kind: "window_absent"';
    throw new Error(`${subject} does not support screenshot, ocr, or saveImagePath.`);
  }
  const { scope } = params;
  if (isSurfaceScope(scope)) {
    validateSurfaceObservation(scope, params);
    if (leaves.some((leaf) => !isElementWaitKind(leaf.kind))) {
      throw new Error(`scope: "${scope}" requires element_* wait conditions.`);
    }
  }
}

/** @param {unknown} value @returns {value is string} */
const isNonEmptyString = (value) => typeof value === "string" && value !== "";

/** @param {unknown} value @returns {value is number} */
const isNonNegativeInteger = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const textMatchModes = new Set(["contains", "exact", "prefix"]);

/** @param {Record<string, unknown>} params */
function validateObserveFilter({ role, matchMode }) {
  if (role !== undefined && !isNonEmptyString(role)) {
    throw new Error("role must be a non-empty string.");
  }
  if (
    matchMode !== undefined &&
    (typeof matchMode !== "string" || !textMatchModes.has(matchMode))
  ) {
    throw new Error('matchMode must be "contains", "exact", or "prefix".');
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationTextRange({
  textRange,
  scope = "window",
  displayId,
  rootRef,
  snapshotId,
}) {
  if (textRange === undefined) {
    return;
  }
  if (scope !== "window" || displayId !== undefined) {
    throw new Error("textRange requires window scope without displayId.");
  }
  if (!isNonEmptyString(rootRef) || !isNonEmptyString(snapshotId)) {
    throw new Error("textRange requires non-empty rootRef and snapshotId.");
  }
  if (
    !isObject(textRange) ||
    !isNonNegativeInteger(textRange.location) ||
    !isNonNegativeInteger(textRange.length)
  ) {
    throw new Error("textRange location and length must be non-negative integers.");
  }
}
/** @param {string} name @param {Record<string, unknown>} params */
function validateSurfaceObservation(name, params) {
  const { windowId, displayId, pid, app } = params;
  const singleton = singletonSurfaceScopes.has(name);
  if (windowId !== undefined || displayId !== undefined) {
    const hint = singleton ? "" : " Use pid or app to filter by owner.";
    throw new Error(`scope: "${name}" does not take windowId or displayId.${hint}`);
  }
  if (singleton && (pid !== undefined || app !== undefined)) {
    throw new Error(`scope: "${name}" does not take pid or app.`);
  }
  if (hasCaptureRequest(params)) {
    throw new Error(`scope: "${name}" does not support screenshot, ocr, or saveImagePath.`);
  }
}

/** @param {Record<string, unknown>} params */
function validateBrowserObservation({ scope = "window", displayId }) {
  if (scope !== "window" || displayId !== undefined) {
    throw new Error(
      "macuse_observe includeBrowserMetadata requires window scope without displayId.",
    );
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationDiff({ scope, displayId, includeAx, diffFromSnapshotId }) {
  if (
    diffFromSnapshotId !== undefined &&
    (isSurfaceScope(scope) || scope === "display" || displayId !== undefined || includeAx === false)
  ) {
    throw new Error("diffFromSnapshotId requires a window or menu bar AX observation.");
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationTarget(params) {
  const { scope, windowId, pid, app, displayId, includeBrowserMetadata } = params;
  if (includeBrowserMetadata === true) {
    validateBrowserObservation(params);
  }
  if (isSurfaceScope(scope)) {
    validateSurfaceObservation(scope, params);
  } else if (
    scope !== "display" &&
    windowId === undefined &&
    pid === undefined &&
    app === undefined &&
    displayId === undefined
  ) {
    throw new Error(
      'macuse_observe requires windowId, pid, app, displayId, or scope: "display", "extras", "dock", "notifications", or "menus".',
    );
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationGeometryTarget({ scope, displayId, cropRef, cropRect, annotate }) {
  const hasRefOrMarks = cropRef !== undefined || annotate === true;
  const hasGeometry = hasRefOrMarks || cropRect !== undefined;
  if (
    hasGeometry &&
    typeof scope === "string" &&
    (scope === "menubar" || surfaceScopes.has(scope))
  ) {
    throw new Error(`scope: "${scope}" does not support cropRef, cropRect, or annotate: true.`);
  }
  if (hasRefOrMarks && (scope === "display" || displayId !== undefined)) {
    throw new Error("cropRef and annotate: true require a window target.");
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationGeometry({ cropRef, cropRect, annotate, snapshotId, includeAx }) {
  if (cropRef !== undefined) {
    if (cropRect !== undefined) {
      throw new Error("Pass only one of cropRef or cropRect.");
    }
    if (typeof snapshotId !== "string" || snapshotId === "") {
      throw new Error("cropRef requires a previous window snapshotId.");
    }
  }
  if (isObject(cropRect) && !Object.values(cropRect).every(Number.isFinite)) {
    throw new Error("cropRect coordinates and dimensions must be finite.");
  }
  if (annotate === true && includeAx === false) {
    throw new Error("annotate: true requires includeAx: true.");
  }
}

const nonAxObserveOptionKeys = new Set([
  "includeBrowserMetadata",
  "cropRef",
  "cropRect",
  "annotate",
  "snapshotId",
]);

const axObserveOptionKeys = Object.keys(observeOptionProperties).filter(
  (key) => !nonAxObserveOptionKeys.has(key),
);

/** @param {Record<string, unknown>} options */
const hasAxObserveOptions = (options) =>
  axObserveOptionKeys.some((key) => options[key] !== undefined) || options.annotate === true;

/** @param {Record<string, unknown>} options */
const hasImageObserveOptions = (options) =>
  options.cropRef !== undefined || options.cropRect !== undefined || options.annotate === true;

/** @param {unknown} options */
const hasBrowserObserveOption = (options) =>
  isObject(options) && options.includeBrowserMetadata === true;

/**
 * @param {Record<string, unknown>} options
 * @param {unknown} snapshotId
 * @param {boolean} includeAx
 */
function validateActObserveOptions(options, snapshotId, includeAx) {
  const effective = { ...options, scope: "window", includeAx, snapshotId };
  if (options.diffFromSnapshotId !== undefined && !isNonEmptyString(options.diffFromSnapshotId)) {
    throw new Error("observeOptions.diffFromSnapshotId must be a non-empty string.");
  }
  if (
    options.rootRef !== undefined &&
    (!isNonEmptyString(options.rootRef) || !isNonEmptyString(snapshotId))
  ) {
    throw new Error("observeOptions.rootRef requires non-empty rootRef and snapshotId.");
  }
  validateObserveFilter(effective);
  validateObservationDiff(effective);
  validateObservationTextRange(effective);
  validateObservationGeometry(effective);
}

/**
 * @param {Record<string, unknown>} params
 * @param {Record<string, unknown>} options
 * @returns {Record<string, unknown>}
 */
function applyObserveOptions(params, options) {
  const hasAx = hasAxObserveOptions(options);
  if (hasAx && params.observeAfter === false) {
    throw new Error("observeOptions AX options cannot be combined with observeAfter: false.");
  }
  const observeAfter = params.observeAfter ?? (hasAx ? true : undefined);
  const screenshotAfter = hasImageObserveOptions(options) ? true : params.screenshotAfter;
  const effectiveSnapshotId = options.snapshotId ?? params.snapshotId;
  validateActObserveOptions(options, effectiveSnapshotId, observeAfter === true);
  return {
    ...params,
    ...(observeAfter === undefined ? {} : { observeAfter }),
    ...(screenshotAfter === undefined ? {} : { screenshotAfter }),
  };
}

/** @param {Record<string, unknown>} params */
function normalizedActions({ action, actions, safetyNote, ...params }) {
  if ((action === undefined) === (actions === undefined)) {
    throw new Error("macuse_act requires exactly one of action or actions.");
  }
  if (params.allowMutating !== true || typeof safetyNote !== "string" || safetyNote.trim() === "") {
    throw new Error("macuse_act requires allowMutating:true and a non-empty safetyNote.");
  }
  const batch = isUnknownArray(actions) ? actions : [action];
  if (
    params.allowFocus !== true &&
    batch.some((step) => isObject(step) && step.type === "window_focus")
  ) {
    throw new Error("window_focus requires allowFocus:true.");
  }
  const withObserve = isObject(params.observeOptions)
    ? applyObserveOptions(params, params.observeOptions)
    : params;
  const request =
    withObserve.saveImagePath === undefined
      ? withObserve
      : { ...withObserve, screenshotAfter: true };
  validateOpenUrlActions(request.windowId, batch);
  validatePostActionTarget(request, batch);
  return { ...request, actions: batch, safetyNote: safetyNote.trim() };
}

/** @param {Record<string, unknown>} params */
const needsPostActionTarget = (params) =>
  [params.observeAfter, params.screenshotAfter, params.ocrAfter].includes(true) ||
  hasBrowserObserveOption(params.observeOptions) ||
  (typeof params.settleMs === "number" && params.settleMs > 0);

/** @param {Record<string, unknown>} params */
const hasActionTarget = ({ windowId, pid, app, displayId, snapshotId }) =>
  windowId !== undefined ||
  pid !== undefined ||
  app !== undefined ||
  displayId !== undefined ||
  snapshotId !== undefined;

/** @param {unknown} windowId @param {unknown[]} batch */
function validateOpenUrlActions(windowId, batch) {
  let pinned = windowId;
  for (const step of batch) {
    if (!isObject(step) || step.type !== "open_url") {
      continue;
    }
    if (step.windowId === undefined) {
      if (step.newTab !== undefined) {
        throw new Error("open_url.newTab requires an action-level windowId.");
      }
      continue;
    }
    if (step.application !== undefined) {
      throw new Error("Pinned browser navigation does not accept application.");
    }
    if (pinned !== undefined && step.windowId !== pinned) {
      throw new Error("open_url.windowId must match the action batch's windowId.");
    }
    pinned = step.windowId;
  }
}

/** @param {Record<string, unknown>} params @param {unknown[]} batch */
function validatePostActionTarget(params, batch) {
  if (!needsPostActionTarget(params) || hasActionTarget(params)) {
    return;
  }
  if (
    batch.every((step) => isObject(step) && isGlobalAction(step)) &&
    !batch.some((step) => isObject(step) && step.type === "launch_app")
  ) {
    throw new Error(
      "Targetless global actions have no post-action window to observe or settle. Pass windowId, pid, app, or snapshotId.",
    );
  }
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

export class MacuseSession {
  /** @type {SessionNativeClient | undefined} */
  #nativeClient;
  /** @type {Promise<unknown>} */
  #queue = Promise.resolve();
  /** @type {AbortController | undefined} */
  #active;
  #generation = 0;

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
    const generation = this.#generation;
    return this.#enqueue(async () => {
      if (generation !== this.#generation || options.signal?.aborted === true) {
        return failureResult(tool, "Cancelled before dispatch.", "not_dispatched");
      }
      const controller = new AbortController();
      this.#active = controller;
      const signal =
        options.signal === undefined
          ? controller.signal
          : AbortSignal.any([options.signal, controller.signal]);
      try {
        // Wait has a separate native condition deadline; allow it to return the final observation.
        const timeoutMs =
          options.timeoutMs ??
          (tool !== "macuse_wait" && typeof params.timeoutMs === "number"
            ? params.timeoutMs
            : undefined);
        return await this.#callNative(tool, params, {
          cwd: options.cwd ?? this.cwd,
          signal,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
      } finally {
        this.#active = undefined;
      }
    });
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} input
   * @param {{ cwd: string, signal: AbortSignal, timeoutMs?: number }} options
   * @returns {Promise<MacuseResult>}
   */
  async #callNative(tool, input, { cwd, ...options }) {
    const { saveImagePath, ...withoutExportPath } = input;
    // A wait can infer a surface from an opaque snapshot. The helper must see the
    // export request to reject it for that scope; only this session writes the file.
    const params = tool === "macuse_wait" ? input : withoutExportPath;
    const actionCount =
      tool === "macuse_act" && isUnknownArray(input.actions) ? input.actions.length : null;
    /** @type {unknown} */
    let raw;
    try {
      this.#nativeClient ??= new (await import("./native-client.mjs")).NativeClient();
      if (options.signal.aborted) {
        return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
      }
      raw =
        tool === "macuse_reset"
          ? await this.#nativeClient.reset({ restart: params.restart === true })
          : await this.#nativeClient.call(tool.slice("macuse_".length), params, options);
    } catch (error) {
      raw = rpcFailure(error);
    }
    const native = isJsonObject(raw)
      ? raw
      : { summary: "Macuse Helper returned an invalid result.", outcome: "unknown", isError: true };
    return finishNativeResult(tool, native, { cwd, saveImagePath, actionCount });
  }

  /**
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  #enqueue(task) {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => null);
    return result;
  }

  #cancelPending() {
    this.#generation++;
    this.#active?.abort();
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
    await this.#enqueue(async () => {
      await this.#nativeClient?.stop();
    });
  }
}
