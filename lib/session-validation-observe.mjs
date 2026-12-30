import { isObject } from "./guards.mjs";
import { observeOptionProperties, textMatchModes } from "./tools.mjs";

const surfaceScopes = new Set(["extras", "dock", "notifications", "menus"]);
const singletonSurfaceScopes = new Set(["dock", "notifications"]);
const clipboardAllowedKeys = new Set([
  "scope",
  "clipboard",
  "safetyNote",
  "timeoutMs",
  "saveImagePath",
  "overwrite",
  "includeAx",
]);
const clipboardBenignFalseKeys = new Set(["includeAx", "screenshot", "ocr"]);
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

/** @param {unknown} scope @returns {scope is string} */
export const isSurfaceScope = (scope) => typeof scope === "string" && surfaceScopes.has(scope);

/** @param {unknown} value @returns {boolean} */
const requestsOcr = (value) => value === true || value === "text";

/** @param {Record<string, unknown>} params @returns {boolean} */
export const hasCaptureRequest = ({ screenshot, ocr, saveImagePath }) =>
  screenshot === true || requestsOcr(ocr) || saveImagePath !== undefined;

/** @param {unknown} value @returns {value is string} */
export const isNonEmptyString = (value) => typeof value === "string" && value !== "";

/** @param {unknown} value @returns {value is number} */
export const isNonNegativeInteger = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** @param {Record<string, unknown>} options */
const hasAxObserveOptions = (options) =>
  axObserveOptionKeys.some((key) => options[key] !== undefined) || options["annotate"] === true;

/** @param {Record<string, unknown>} options @param {unknown} ocrAfter */
const impliesScreenshot = ({ cropRef, cropRect, annotate }, ocrAfter) =>
  annotate === true || (ocrAfter !== "text" && (cropRef !== undefined || cropRect !== undefined));

/** @param {unknown} options */
const hasBrowserObserveOption = (options) =>
  isObject(options) && options["includeBrowserMetadata"] === true;

/** @param {Record<string, unknown>} params @returns {boolean} */
export const needsPostActionTarget = (params) => {
  const settleMs = params["settleMs"];
  return (
    params["observeAfter"] === true ||
    params["screenshotAfter"] === true ||
    requestsOcr(params["ocrAfter"]) ||
    hasBrowserObserveOption(params["observeOptions"]) ||
    (typeof settleMs === "number" && settleMs > 0)
  );
};

/** @param {Record<string, unknown>} params @param {boolean} [afterWait] @returns {boolean} */
export const hasWindowTarget = ({ windowId, pid, app, snapshotId }, afterWait = false) =>
  afterWait ||
  windowId !== undefined ||
  pid !== undefined ||
  isNonEmptyString(app) ||
  isNonEmptyString(snapshotId);

/** @param {Record<string, unknown>} params @returns {void} */
export function validateWindowTitle(params) {
  if (params["windowTitle"] === undefined) {
    if (params["windowTitleMatchMode"] !== undefined) {
      throw new Error("windowTitleMatchMode requires windowTitle.");
    }
    return;
  }
  const { scope = "window", displayId, app, pid, windowId, snapshotId } = params;
  if (scope !== "window" || displayId !== undefined) {
    throw new Error("windowTitle requires window scope without displayId.");
  }
  if (windowId !== undefined || snapshotId !== undefined) {
    throw new Error("Use windowTitle instead of windowId or snapshotId.");
  }
  if (!isNonEmptyString(app) && pid === undefined) {
    throw new Error("windowTitle requires app or pid.");
  }
}

/** @param {string} tool @param {Record<string, unknown>} params @returns {void} */
export function validateListSearch(tool, params) {
  if (
    tool === "macuse_list" &&
    params["matchMode"] !== undefined &&
    params["query"] === undefined
  ) {
    throw new Error("macuse_list: matchMode requires query.");
  }
}

/** @param {Record<string, unknown>} params @param {Set<string>} allowed @returns {void} */
export function validateClipboardOptions(params, allowed) {
  for (const [key, value] of Object.entries(params)) {
    if (!allowed.has(key) && !(clipboardBenignFalseKeys.has(key) && value === false)) {
      throw new Error("Clipboard scope cannot be combined with window or image parameters.");
    }
  }
}

/** @param {Record<string, unknown>} clipboard @param {unknown} saveImagePath */
function validateClipboardOutput(clipboard, saveImagePath) {
  if (
    clipboard["outputPath"] !== undefined &&
    clipboard["uti"] === undefined &&
    clipboard["format"] !== "png" &&
    clipboard["format"] !== "rtf"
  ) {
    throw new Error("Only PNG, RTF, and custom UTIs support clipboard.outputPath.");
  }
  if (
    saveImagePath !== undefined &&
    (clipboard["format"] !== "png" || clipboard["outputPath"] !== undefined)
  ) {
    throw new Error(
      'saveImagePath with scope: "clipboard" requires clipboard.format: "png" without clipboard.outputPath.',
    );
  }
}

/** @param {Record<string, unknown>} params */
function validateClipboardObservation(params) {
  validateClipboardOptions(params, clipboardAllowedKeys);
  const { clipboard, saveImagePath } = params;
  if (
    !isObject(clipboard) ||
    (clipboard["format"] === undefined && clipboard["uti"] === undefined)
  ) {
    throw new Error("Provide clipboard.format or clipboard.uti.");
  }
  validateClipboardOutput(clipboard, saveImagePath);
}

/** @param {Record<string, unknown>} ref @param {string} label @returns {void} */
export function validateLiveSelector(ref, label) {
  if (ref["ocr"] !== undefined) {
    return;
  }
  if (ref["role"] === undefined && ref["text"] === undefined) {
    throw new Error(`${label}: provide role, text, or both.`);
  }
  if (ref["matchMode"] !== undefined && ref["text"] === undefined) {
    throw new Error(`${label}.matchMode requires ${label}.text.`);
  }
}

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
}

/** @param {Record<string, unknown>} params @param {string} [label] */
function validateObservationRootRef({ rootRef, snapshotId }, label = "rootRef") {
  if (rootRef !== undefined && (!isNonEmptyString(rootRef) || !isNonEmptyString(snapshotId))) {
    throw new Error(`${label} requires non-empty rootRef and snapshotId.`);
  }
}

/** @param {string} name @param {Record<string, unknown>} params @returns {void} */
export function validateSurfaceObservation(name, params) {
  const { windowId, displayId, pid, app } = params;
  const singleton = singletonSurfaceScopes.has(name);
  if (windowId !== undefined || displayId !== undefined) {
    const hint = singleton ? "" : " Use pid or app to filter by owner.";
    throw new Error(`scope: "${name}" does not take windowId or displayId.${hint}`);
  }
  if (singleton && (pid !== undefined || app !== undefined)) {
    throw new Error(`scope: "${name}" does not take pid or app.`);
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

/** @param {Record<string, unknown>} params @param {string} [label] */
function validateObservationDiff(
  { scope, displayId, includeAx, diffFromSnapshotId },
  label = "diffFromSnapshotId",
) {
  if (diffFromSnapshotId === "") {
    throw new Error(`${label} must be a non-empty string.`);
  }
  if (
    diffFromSnapshotId !== undefined &&
    (isSurfaceScope(scope) || scope === "display" || displayId !== undefined || includeAx === false)
  ) {
    throw new Error("diffFromSnapshotId requires a window or menu bar AX observation.");
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationScopeTarget({ scope, windowId, pid, app, displayId }) {
  if (app === "") {
    throw new Error("app must be a non-empty string.");
  }
  const targetsWindow = windowId !== undefined || pid !== undefined || isNonEmptyString(app);
  if (displayId !== undefined) {
    if (scope === "menubar") {
      throw new Error('scope: "menubar" cannot be combined with displayId.');
    }
    if (targetsWindow) {
      throw new Error("displayId cannot be combined with windowId, pid or app.");
    }
  }
  if (scope === "display" && targetsWindow) {
    throw new Error('scope: "display" cannot be combined with windowId, pid or app.');
  }
  if (scope === "menubar" && !targetsWindow) {
    throw new Error('scope: "menubar" requires windowId, pid, or app.');
  }
}

/** @param {Record<string, unknown>} params */
function validateObservationTarget(params) {
  const { scope, windowId, pid, app, displayId, includeBrowserMetadata } = params;
  if (includeBrowserMetadata === true) {
    validateBrowserObservation(params);
  }
  validateObservationScopeTarget(params);
  if (isSurfaceScope(scope)) {
    validateSurfaceObservation(scope, params);
  } else if (
    scope !== "display" &&
    windowId === undefined &&
    pid === undefined &&
    !isNonEmptyString(app) &&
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
    if (isObject(cropRef)) {
      validateLiveSelector(cropRef, "cropRef");
    } else if (!isNonEmptyString(snapshotId)) {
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

/** @param {Record<string, unknown>} params @returns {void} */
export function validateObservation(params) {
  if (params["snapshotId"] === "") {
    throw new Error("snapshotId must be a non-empty string.");
  }
  if (params["scope"] === "clipboard") {
    validateClipboardObservation(params);
    return;
  }
  if (params["clipboard"] !== undefined) {
    throw new Error('clipboard options require scope: "clipboard".');
  }
  validateObserveFilter(params);
  validateObservationDiff(params);
  validateObservationTarget(params);
  validateObservationTextRange(params);
  validateObservationRootRef(params);
  validateObservationGeometryTarget(params);
  validateObservationGeometry(params);
}

/**
 * @param {Record<string, unknown>} options
 * @param {unknown} snapshotId
 * @param {boolean} includeAx
 * @param {unknown} displayId
 */
function validateActObserveOptions(options, snapshotId, includeAx, displayId) {
  const effective = {
    ...options,
    scope: "window",
    includeAx,
    snapshotId,
    ...(displayId === undefined ? {} : { displayId }),
  };
  if (options["snapshotId"] === "") {
    throw new Error("observeOptions.snapshotId must be a non-empty string.");
  }
  if (displayId !== undefined && options["includeBrowserMetadata"] === true) {
    throw new Error("observeOptions.includeBrowserMetadata requires a window target.");
  }
  validateObserveFilter(effective);
  validateObservationDiff(effective, "observeOptions.diffFromSnapshotId");
  validateObservationTextRange(effective);
  validateObservationRootRef(effective, "observeOptions.rootRef");
  validateObservationGeometryTarget(effective);
  validateObservationGeometry(effective);
}

/**
 * @param {Record<string, unknown>} params
 * @param {Record<string, unknown>} options
 * @param {boolean} targetsWindow
 * @returns {Record<string, unknown>}
 */
export function applyObserveOptions(params, options, targetsWindow) {
  const hasAx = hasAxObserveOptions(options);
  if (hasAx && params["observeAfter"] === false) {
    throw new Error("observeOptions AX options cannot be combined with observeAfter: false.");
  }
  const observeAfter = params["observeAfter"] ?? (hasAx ? true : undefined);
  const screenshotAfter = impliesScreenshot(options, params["ocrAfter"])
    ? true
    : params["screenshotAfter"];
  const effectiveSnapshotId = options["snapshotId"] ?? params["snapshotId"];
  const displayId =
    targetsWindow || params["snapshotId"] !== undefined ? undefined : params["displayId"];
  validateActObserveOptions(options, effectiveSnapshotId, observeAfter === true, displayId);
  return {
    ...params,
    ...(observeAfter === undefined ? {} : { observeAfter }),
    ...(screenshotAfter === undefined ? {} : { screenshotAfter }),
  };
}
