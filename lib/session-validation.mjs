import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { isObject, isUnknownArray } from "./guards.mjs";
import { isGlobalAction, observeOptionProperties, tools } from "./tools.mjs";

const validator = new AjvJsonSchemaValidator();
/** @type {ReadonlyMap<string, ReturnType<AjvJsonSchemaValidator["getValidator"]>>} */
const validators = new Map(
  tools.map(({ name, inputSchema }) => [name, validator.getValidator(inputSchema)]),
);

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
const textMatchModes = new Set(["contains", "exact", "prefix"]);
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
const isSurfaceScope = (scope) => typeof scope === "string" && surfaceScopes.has(scope);

/** @param {unknown} kind @returns {kind is string} */
const isElementWaitKind = (kind) => typeof kind === "string" && elementWaitKinds.has(kind);

/** @param {unknown} kind @returns {kind is string} */
const supportsWaitMatchMode = (kind) =>
  isElementWaitKind(kind) || (typeof kind === "string" && windowTextWaitKinds.has(kind));

/** @param {Record<string, unknown>} params */
const hasCaptureRequest = ({ screenshot, ocr, saveImagePath }) =>
  screenshot === true || ocr === true || saveImagePath !== undefined;

/** @param {unknown} value @returns {value is string} */
const isNonEmptyString = (value) => typeof value === "string" && value !== "";

/** @param {unknown} value @returns {value is number} */
const isNonNegativeInteger = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** @param {Record<string, unknown>} options */
const hasAxObserveOptions = (options) =>
  axObserveOptionKeys.some((key) => options[key] !== undefined) || options.annotate === true;

/** @param {Record<string, unknown>} options */
const hasImageObserveOptions = (options) =>
  options.cropRef !== undefined || options.cropRect !== undefined || options.annotate === true;

/** @param {unknown} options */
const hasBrowserObserveOption = (options) =>
  isObject(options) && options.includeBrowserMetadata === true;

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
export function validatedInput(tool, input) {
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

/** @param {Record<string, unknown>} params @param {unknown} safetyNote @param {unknown[]} batch */
function validateActGates(params, safetyNote, batch) {
  if (params.allowMutating !== true || typeof safetyNote !== "string" || safetyNote.trim() === "") {
    throw new Error("macuse_act requires allowMutating:true and a non-empty safetyNote.");
  }
  if (
    params.allowFocus !== true &&
    batch.some((step) => isObject(step) && step.type === "window_focus")
  ) {
    throw new Error("window_focus requires allowFocus:true.");
  }
}

/** @param {Record<string, unknown>} params */
function normalizedActions({ action, actions, safetyNote, ...params }) {
  if ((action === undefined) === (actions === undefined)) {
    throw new Error("macuse_act requires exactly one of action or actions.");
  }
  const batch = isUnknownArray(actions) ? actions : [action];
  validateActGates(params, safetyNote, batch);
  const withObserve = isObject(params.observeOptions)
    ? applyObserveOptions(params, params.observeOptions)
    : params;
  const request =
    withObserve.saveImagePath === undefined
      ? withObserve
      : { ...withObserve, screenshotAfter: true };
  validateOpenUrlActions(request.windowId, batch);
  validatePostActionTarget(request, batch);
  return { ...request, actions: batch, safetyNote: String(safetyNote).trim() };
}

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
