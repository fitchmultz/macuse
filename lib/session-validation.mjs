import { homedir } from "node:os";
import { resolve } from "node:path";
import { compile } from "@earendil-works/pi-schema";
import { isPageAction, pageTarget, validatePageBatch } from "./browser-actions.mjs";
import { isObject, isPlainObject, isUnknownArray } from "./guards.mjs";
import {
  isGlobalAction,
  observeOptionProperties,
  pointerActions,
  textMatchModes,
  toolByName,
} from "./tools.mjs";

/** @typedef {import("@earendil-works/pi-schema").Validator} Validator */
/** @typedef {import("@earendil-works/pi-ai").JsonObject} JsonObject */
/** @typedef {import("@earendil-works/pi-ai").JsonValue} JsonValue */

/** @param {unknown} value @returns {value is JsonValue} */
export function isJsonValue(value) {
  /** @type {{ value: unknown, done?: true }[]} */
  const pending = [{ value }];
  /** @type {WeakMap<object, "visiting" | "valid">} */
  const seen = new WeakMap();
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const current = entry.value;
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      continue;
    }
    if (typeof current === "number" && Number.isFinite(current)) {
      continue;
    }
    if (typeof current !== "object") {
      return false;
    }
    if (entry.done === true) {
      seen.set(current, "valid");
      continue;
    }
    const state = seen.get(current);
    if (state === "visiting") {
      return false;
    }
    if (state === "valid") {
      continue;
    }
    const array = isUnknownArray(current);
    if (!array && !isPlainObject(current)) {
      return false;
    }
    seen.set(current, "visiting");
    pending.push({ value: current, done: true });
    for (const child of array ? current : Object.values(current)) {
      pending.push({ value: child });
    }
  }
  return true;
}

/** @param {unknown} value @returns {value is JsonObject} */
export const isJsonObject = (value) => isObject(value) && isJsonValue(value);

export class ValidatorRegistry {
  /** @readonly @type {Map<string, Validator>} */
  #validators = new Map();

  get compiledCount() {
    return this.#validators.size;
  }

  /** @param {string} tool @returns {Validator | undefined} */
  get(tool) {
    const cached = this.#validators.get(tool);
    if (cached !== undefined) {
      return cached;
    }
    const spec = toolByName.get(tool);
    if (spec === undefined) {
      return;
    }
    const compiled = compile(spec.inputSchema, { draft: "7" });
    this.#validators.set(tool, compiled);
    return compiled;
  }
}

/** @param {import("@earendil-works/pi-schema").ValidationError[]} errors */
function inputError(errors) {
  // Keep a missing field and its misspelling together without dumping a whole batch.
  const details = errors.slice(0, 2).map(({ path, keyword, message }) => {
    const reason =
      keyword === "oneOf" && path.endsWith("/type")
        ? "expected an action type from the macuse_act schema"
        : message;
    return `${path}: ${reason}`;
  });
  if (errors.length > details.length) {
    details.push(`${errors.length - details.length} more`);
  }
  return details.join("; ");
}

const surfaceScopes = new Set(["extras", "dock", "notifications", "menus"]);
const singletonSurfaceScopes = new Set(["dock", "notifications"]);
const elementWaitKinds = new Set([
  "element_present",
  "element_absent",
  "element_value",
  "element_enabled",
]);
const ocrWaitKinds = new Set(["ocr_present", "ocr_absent"]);
const windowTextWaitKinds = new Set(["window_title", "window_url", ...ocrWaitKinds]);
const legacyTextWaitKinds = new Set(["title_contains", "document_contains"]);
const ocrWaitFields = ["sameRowAs", "sameColumnAs"];
const nonOcrWaitFields = ["within", "role", "title", "value", "ref", "snapshotId"];
const anyOfDisallowedLeafFields = ["text", "matchMode", ...ocrWaitFields, ...nonOcrWaitFields];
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
const clipboardWaitKeys = new Set(["condition", "scope", "timeoutMs", "intervalMs"]);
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
const uriSchemePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

/** @param {unknown} scope @returns {scope is string} */
const isSurfaceScope = (scope) => typeof scope === "string" && surfaceScopes.has(scope);

/** @param {unknown} kind @returns {kind is string} */
const isElementWaitKind = (kind) => typeof kind === "string" && elementWaitKinds.has(kind);

/** @param {unknown} kind */
const isOcrWaitKind = (kind) => typeof kind === "string" && ocrWaitKinds.has(kind);

/** @param {unknown} kind @returns {kind is string} */
const supportsWaitMatchMode = (kind) =>
  isElementWaitKind(kind) || (typeof kind === "string" && windowTextWaitKinds.has(kind));

/** @param {unknown} value */
const requestsOcr = (value) => value === true || value === "text";

/** @param {Record<string, unknown>} params */
const hasCaptureRequest = ({ screenshot, ocr, saveImagePath }) =>
  screenshot === true || requestsOcr(ocr) || saveImagePath !== undefined;

/** @param {unknown} value @returns {value is string} */
const isNonEmptyString = (value) => typeof value === "string" && value !== "";

/** @param {unknown} value @returns {value is number} */
const isNonNegativeInteger = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** @param {Record<string, unknown>} options */
const hasAxObserveOptions = (options) =>
  axObserveOptionKeys.some((key) => options[key] !== undefined) || options.annotate === true;

/** @param {Record<string, unknown>} options @param {unknown} ocrAfter */
const impliesScreenshot = ({ cropRef, cropRect, annotate }, ocrAfter) =>
  annotate === true || (ocrAfter !== "text" && (cropRef !== undefined || cropRect !== undefined));

/** @param {unknown} options */
const hasBrowserObserveOption = (options) =>
  isObject(options) && options.includeBrowserMetadata === true;

/** @param {Record<string, unknown>} params */
const needsPostActionTarget = (params) =>
  params.observeAfter === true ||
  params.screenshotAfter === true ||
  requestsOcr(params.ocrAfter) ||
  hasBrowserObserveOption(params.observeOptions) ||
  (typeof params.settleMs === "number" && params.settleMs > 0);

/** @param {Record<string, unknown>} params @param {boolean} [afterWait] */
const hasWindowTarget = ({ windowId, pid, app, snapshotId }, afterWait = false) =>
  afterWait ||
  windowId !== undefined ||
  pid !== undefined ||
  isNonEmptyString(app) ||
  isNonEmptyString(snapshotId);

/** @param {string} cwd @param {string} value */
const resolveLocalPath = (cwd, value) => resolve(cwd, value.replace(/^~(?=\/|$)/u, homedir()));

/** @param {string} cwd @param {string} value */
const resolveFileReference = (cwd, value) =>
  uriSchemePattern.test(value) ? value : resolveLocalPath(cwd, value);

/** @param {string} cwd @param {Record<string, unknown>} obj @param {string[]} keys */
function withResolvedKeys(cwd, obj, keys) {
  /** @type {Record<string, unknown>} */
  const updates = {};
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") {
      updates[key] = resolveLocalPath(cwd, value);
    }
  }
  return { ...obj, ...updates };
}

/** @param {Record<string, unknown>} item @param {string} cwd */
function resolveClipboardItemPaths(item, cwd) {
  const resolved = withResolvedKeys(cwd, item, ["rtfPath", "pngPath"]);
  return typeof item.fileURL === "string"
    ? { ...resolved, fileURL: resolveFileReference(cwd, item.fileURL) }
    : resolved;
}

/** @param {string} cwd @param {unknown[]} paths */
function resolveLocalPaths(cwd, paths) {
  return paths.map((path) => (typeof path === "string" ? resolveLocalPath(cwd, path) : path));
}

/** @param {Record<string, unknown>} step @param {string} cwd */
function resolveShortcutPaths(step, cwd) {
  const resolved = withResolvedKeys(cwd, step, ["outputPath"]);
  return isUnknownArray(step.inputPaths)
    ? { ...resolved, inputPaths: resolveLocalPaths(cwd, step.inputPaths) }
    : resolved;
}

/** @param {Record<string, unknown>} step @param {string} cwd */
function resolveWorkspacePaths(step, cwd) {
  const resolved = withResolvedKeys(cwd, step, ["path"]);
  const key = step.type === "launch_app" ? "app" : "application";
  const application = step[key];
  return typeof application === "string" && application.includes("/")
    ? { ...resolved, [key]: resolveLocalPath(cwd, application) }
    : resolved;
}

/** @param {unknown} step @param {string} cwd @returns {unknown} */
function resolveActionPaths(step, cwd) {
  if (!isObject(step)) {
    return step;
  }
  if (
    typeof step.type === "string" &&
    ["launch_app", "open_file", "open_url"].includes(step.type)
  ) {
    return resolveWorkspacePaths(step, cwd);
  }
  if (step.type === "page_upload") {
    if (typeof step.path === "string") {
      return withResolvedKeys(cwd, step, ["path"]);
    }
    if (isUnknownArray(step.paths)) {
      return { ...step, paths: resolveLocalPaths(cwd, step.paths) };
    }
  }
  if (step.type === "clipboard_write" && isUnknownArray(step.items)) {
    return {
      ...step,
      items: step.items.map((item) =>
        isObject(item) ? resolveClipboardItemPaths(item, cwd) : item,
      ),
    };
  }
  return step.type === "run_shortcut" ? resolveShortcutPaths(step, cwd) : step;
}

/** @param {Record<string, unknown>} params @param {string | undefined} cwd */
function resolveObservePaths(params, cwd) {
  return cwd !== undefined && isObject(params.clipboard)
    ? { ...params, clipboard: withResolvedKeys(cwd, params.clipboard, ["outputPath"]) }
    : params;
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} params
 * @param {string | undefined} cwd
 */
function finalizeToolInput(tool, params, cwd) {
  validateListSearch(tool, params);
  validateWindowTitle(params);
  if (tool === "macuse_observe") {
    validateObservation(params);
    const resolved = resolveObservePaths(params, cwd);
    if (resolved.scope === "clipboard") {
      if (resolved.includeAx !== true) {
        return resolved;
      }
      const { includeAx: _includeAx, ...withoutIncludeAx } = resolved;
      return withoutIncludeAx;
    }
    return resolved.saveImagePath === undefined ? resolved : { ...resolved, screenshot: true };
  }
  if (tool === "macuse_wait") {
    validateStandaloneWait(params);
    return params.saveImagePath === undefined ? params : { ...params, screenshot: true };
  }
  return tool === "macuse_act" ? normalizedActions(params, cwd) : params;
}

/**
 * @param {string} tool
 * @param {unknown} input
 * @param {string} [cwd]
 * @param {ValidatorRegistry} [registry]
 * @returns {Record<string, unknown>}
 */
export function validatedInput(tool, input, cwd, registry = new ValidatorRegistry()) {
  const validator = registry.get(tool);
  if (validator === undefined) {
    throw new Error(`Unknown macuse tool: ${tool}`);
  }
  if (!isPlainObject(input)) {
    throw new Error(`${tool} arguments must be an object.`);
  }
  let params;
  try {
    params = structuredClone(input);
  } catch (error) {
    throw new Error(
      `${tool}: invalid input (${error instanceof Error ? error.message : String(error)}).`,
      {
        cause: error,
      },
    );
  }
  if (!validator.check(params)) {
    throw new Error(`${tool}: ${inputError(validator.errors(params))}`);
  }
  return finalizeToolInput(tool, params, cwd);
}

/** @param {Record<string, unknown>} params */
function validateWindowTitle(params) {
  if (params.windowTitle === undefined) {
    if (params.windowTitleMatchMode !== undefined) {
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

/** @param {string} tool @param {Record<string, unknown>} params */
function validateListSearch(tool, params) {
  if (tool === "macuse_list" && params.matchMode !== undefined && params.query === undefined) {
    throw new Error("macuse_list: matchMode requires query.");
  }
}

/** @param {Record<string, unknown>} params */
function validateObservation(params) {
  if (params.snapshotId === "") {
    throw new Error("snapshotId must be a non-empty string.");
  }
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
  validateObservationRootRef(params);
  validateObservationGeometryTarget(params);
  validateObservationGeometry(params);
}

/** @param {Record<string, unknown>} params @param {Set<string>} allowed */
function validateClipboardOptions(params, allowed) {
  for (const [key, value] of Object.entries(params)) {
    if (!allowed.has(key) && !(clipboardBenignFalseKeys.has(key) && value === false)) {
      throw new Error("Clipboard scope cannot be combined with window or image parameters.");
    }
  }
}

/** @param {Record<string, unknown>} clipboard @param {unknown} saveImagePath */
function validateClipboardOutput(clipboard, saveImagePath) {
  if (
    clipboard.outputPath !== undefined &&
    clipboard.uti === undefined &&
    clipboard.format !== "png" &&
    clipboard.format !== "rtf"
  ) {
    throw new Error("Only PNG, RTF, and custom UTIs support clipboard.outputPath.");
  }
  if (
    saveImagePath !== undefined &&
    (clipboard.format !== "png" || clipboard.outputPath !== undefined)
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
  if (!isObject(clipboard) || (clipboard.format === undefined && clipboard.uti === undefined)) {
    throw new Error("Provide clipboard.format or clipboard.uti.");
  }
  validateClipboardOutput(clipboard, saveImagePath);
}

/** @param {Record<string, unknown>} condition @param {string} label */
function validateWaitFilters(condition, label) {
  const unsupported = isOcrWaitKind(condition.kind) ? nonOcrWaitFields : ocrWaitFields;
  const invalid = unsupported.find((key) => condition[key] !== undefined);
  if (invalid !== undefined) {
    throw new Error(`${label}.${invalid} is not supported for ${String(condition.kind)} waits.`);
  }
  if (condition.within !== undefined && !isElementWaitKind(condition.kind)) {
    throw new Error(`${label}.within is only supported for element_* wait conditions.`);
  }
  if (condition.kind === "ui_changed") {
    const field = ["text", "title", "value"].find((key) => condition[key] !== undefined);
    if (field !== undefined) {
      throw new Error(`${label}.kind: "ui_changed" does not support ${label}.${field}.`);
    }
  }
  if (condition.matchMode === undefined) {
    return;
  }
  if (!supportsWaitMatchMode(condition.kind)) {
    throw new Error(
      `${label}.matchMode is only supported for element_*, ocr_*, window_title and window_url wait conditions.`,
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
  if (kind === "element_value" && !isJsonValue(value)) {
    throw new Error(`${label}.kind: "element_value" requires a JSON value.`);
  }
  validateWaitFilters(condition, label);
}

/** @param {Record<string, unknown>} condition @returns {Record<string, unknown>[]} */
function extractWaitLeaves(condition) {
  if (condition.changeCount !== undefined) {
    throw new Error("changeCount requires a clipboard_changed wait.");
  }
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
  if (!isUnknownArray(conditions) || conditions.length < 2) {
    throw new Error('condition.kind: "anyOf" requires at least two leaf conditions.');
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
  if (params.windowTitle !== undefined && leaves.some((leaf) => leaf.snapshotId !== undefined)) {
    throw new Error("windowTitle cannot be combined with condition.snapshotId.");
  }
  if (hasCaptureRequest(params) && leaves.every((leaf) => leaf.kind === "window_absent")) {
    throw new Error("Capture requires at least one condition other than window_absent.");
  }
  const { scope } = params;
  if (isSurfaceScope(scope)) {
    validateSurfaceObservation(scope, params);
    if (leaves.some((leaf) => !isElementWaitKind(leaf.kind))) {
      throw new Error(`scope: "${scope}" requires element_* wait conditions.`);
    }
  }
  return leaves;
}

/** @param {Record<string, unknown>} params */
function validateClipboardWait(params) {
  const { condition, scope } = params;
  if (
    !isObject(condition) ||
    Object.keys(condition).some((key) => key !== "kind" && key !== "changeCount")
  ) {
    throw new Error("clipboard_changed accepts only an optional changeCount.");
  }
  if (scope !== undefined && scope !== "clipboard") {
    throw new Error('clipboard_changed requires scope: "clipboard" or no scope.');
  }
  validateClipboardOptions(params, clipboardWaitKeys);
}

/**
 * @param {Record<string, unknown>[]} leaves
 * @param {unknown} topSnapshotId
 * @param {string} label
 * @param {string} snapshotLabel
 */
function validateWaitSnapshotRefs(leaves, topSnapshotId, label, snapshotLabel) {
  if (topSnapshotId === "") {
    throw new Error(`${label}: ${snapshotLabel} must be non-empty.`);
  }
  for (const leaf of leaves) {
    if (leaf.snapshotId === "" || leaf.ref === "") {
      throw new Error(`${label}: condition.snapshotId and ref must be non-empty when provided.`);
    }
    if (leaf.ref !== undefined && !isNonEmptyString(leaf.snapshotId ?? topSnapshotId)) {
      throw new Error(`${label}: a wait ref requires condition.snapshotId or a ${snapshotLabel}.`);
    }
  }
}

/** @param {Record<string, unknown>} params */
function validateStandaloneWait(params) {
  validateWaitSnapshotRefs([], params.snapshotId, "macuse_wait", "top-level snapshotId");
  if (isObject(params.condition) && params.condition.kind === "clipboard_changed") {
    validateClipboardWait(params);
    return;
  }
  if (params.scope === "clipboard") {
    throw new Error('scope: "clipboard" requires a clipboard_changed wait.');
  }
  const leaves = validateWait(params);
  validateWaitSnapshotRefs(leaves, params.snapshotId, "macuse_wait", "top-level snapshotId");
  if (leaves.some((leaf) => isOcrWaitKind(leaf.kind))) {
    validateWaitWindow(leaves, hasWindowTarget(params), "An OCR wait");
  }
}

/** @param {Record<string, unknown>} target @param {unknown} condition @param {string} label @param {boolean} hasTarget */
function validateActionWait(target, condition, label, hasTarget) {
  const leaves = validateWait({ condition, windowTitle: target.windowTitle });
  validateWaitSnapshotRefs(leaves, target.snapshotId, label, "batch snapshotId");
  validateWaitWindow(leaves, hasTarget, label);
}

/** @param {Record<string, unknown>[]} leaves @param {boolean} hasTarget @param {string} label */
function validateWaitWindow(leaves, hasTarget, label) {
  if (!hasTarget && !leaves.some((leaf) => isNonEmptyString(leaf.snapshotId))) {
    throw new Error(`${label} requires windowId, pid, app or a snapshotId.`);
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
  if (options.snapshotId === "") {
    throw new Error("observeOptions.snapshotId must be a non-empty string.");
  }
  if (displayId !== undefined && options.includeBrowserMetadata === true) {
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
function applyObserveOptions(params, options, targetsWindow) {
  const hasAx = hasAxObserveOptions(options);
  if (hasAx && params.observeAfter === false) {
    throw new Error("observeOptions AX options cannot be combined with observeAfter: false.");
  }
  const observeAfter = params.observeAfter ?? (hasAx ? true : undefined);
  const screenshotAfter = impliesScreenshot(options, params.ocrAfter)
    ? true
    : params.screenshotAfter;
  const effectiveSnapshotId = options.snapshotId ?? params.snapshotId;
  const displayId = targetsWindow || params.snapshotId !== undefined ? undefined : params.displayId;
  validateActObserveOptions(options, effectiveSnapshotId, observeAfter === true, displayId);
  return {
    ...params,
    ...(observeAfter === undefined ? {} : { observeAfter }),
    ...(screenshotAfter === undefined ? {} : { screenshotAfter }),
  };
}

/** @param {unknown} ref @param {unknown} snapshotId @param {string} label */
function validateSnapshotRef(ref, snapshotId, label) {
  if (typeof ref === "string" && !isNonEmptyString(snapshotId)) {
    throw new Error(
      `${label}: pass the matching snapshotId at the top level of macuse_act for a string ref.`,
    );
  }
}

/** @param {Record<string, unknown>} step @param {string} label @param {unknown} snapshotId @param {boolean} hasTarget */
function validateStepRefs(step, label, snapshotId, hasTarget) {
  const { ref } = step;
  if (step.type === "drag") {
    validateDragRefs(step, snapshotId, label, hasTarget);
    return;
  }
  const implicitTable =
    ref === undefined && (step.type === "read_rows" || step.type === "select_rows");
  if (!hasTarget && (implicitTable || isObject(ref))) {
    throw new Error(`${label}.ref requires windowId, pid, app or a window snapshotId.`);
  }
  if (isObject(ref)) {
    validateLiveSelector(ref, `${label}.ref`);
  } else {
    validateSnapshotRef(ref, snapshotId, `${label}.ref`);
  }
  if (isUnknownArray(step.rowRefs)) {
    for (const [index, row] of step.rowRefs.entries()) {
      validateSnapshotRef(row, snapshotId, `${label}.rowRefs[${index}]`);
    }
  }
}

/** @param {Record<string, unknown>} ref @param {string} label */
function validateLiveSelector(ref, label) {
  if (ref.ocr !== undefined) {
    return;
  }
  if (ref.role === undefined && ref.text === undefined) {
    throw new Error(`${label}: provide role, text, or both.`);
  }
  if (ref.matchMode !== undefined && ref.text === undefined) {
    throw new Error(`${label}.matchMode requires ${label}.text.`);
  }
}

/** @param {Record<string, unknown>} step @param {string} prefix @param {string} label */
function validateDragEndpoint(step, prefix, label) {
  const field = `${label}.${prefix}Ref`;
  const ref = step[`${prefix}Ref`];
  const x = step[`${prefix}X`];
  const y = step[`${prefix}Y`];
  if (ref === undefined && (x === undefined || y === undefined)) {
    throw new Error(`Provide ${field} or both ${prefix}X and ${prefix}Y.`);
  }
  if (ref === "") {
    throw new Error(`${field} must be non-empty.`);
  }
  if (isObject(ref)) {
    if (x !== undefined || y !== undefined) {
      throw new Error(`${field} cannot be combined with ${prefix}X or ${prefix}Y.`);
    }
    validateLiveSelector(ref, field);
  }
}

/** @param {Record<string, unknown>} step @param {unknown} snapshotId @param {string} label @param {boolean} hasTarget */
function validateDragRefs(step, snapshotId, label, hasTarget) {
  validateDragEndpoint(step, "from", label);
  validateDragEndpoint(step, "to", label);
  if (!hasTarget && (isObject(step.fromRef) || isObject(step.toRef))) {
    throw new Error(`${label}: live drag refs require windowId, pid, app or a window snapshotId.`);
  }
  validateSnapshotRef(step.fromRef, snapshotId, `${label}.fromRef`);
  // Both endpoints can share a window or surface snapshot. A coordinate
  // source can also drag to a ref using just the destination snapshot.
  if (typeof step.toRef === "string" && !isNonEmptyString(step.toSnapshotId ?? snapshotId)) {
    throw new Error(`${label}.toRef requires a top-level snapshotId or ${label}.toSnapshotId.`);
  }
  if (snapshotId === "" || step.toSnapshotId === "") {
    throw new Error(`${label}: snapshotId and toSnapshotId must be non-empty when provided.`);
  }
}

/** @param {Record<string, unknown>} step */
function validateKeyAction(step) {
  const hasKey = isNonEmptyString(step.key);
  const hasKeyCode = isNonNegativeInteger(step.keyCode);
  const hasModifiers = isUnknownArray(step.modifiers) && step.modifiers.length > 0;
  if (!hasKey && !hasKeyCode && !hasModifiers) {
    throw new Error("key action requires key, keyCode, or non-empty modifiers.");
  }
}

/** @param {Record<string, unknown>} step @param {string} label */
function validatePointerAction(step, label) {
  if (step.ref !== undefined) {
    if (step.x !== undefined || step.y !== undefined) {
      throw new Error(`${label}: pass either ref or x and y, not both.`);
    }
    return;
  }
  if (!Number.isFinite(step.x) || !Number.isFinite(step.y)) {
    throw new Error(`${label}: provide ref or both finite x and y.`);
  }
}

/** @param {Record<string, unknown>} step @param {string} label */
function validateActionPayload(step, label) {
  if (typeof step.type === "string" && pointerActions.has(step.type)) {
    validatePointerAction(step, label);
  }
  if (step.type === "read_text" && step.selectionOnly === true && step.range !== undefined) {
    throw new Error(`${label}: pass only one of selectionOnly or range.`);
  }
  if (step.type === "key") {
    validateKeyAction(step);
  }
}

/** @param {unknown[]} batch @param {Record<string, unknown>} params @param {boolean} single */
function validateActionFields(batch, params, single) {
  if (batch.some(isPageAction)) {
    validatePageBatch(batch, params);
    return false;
  }
  if (Object.keys(pageTarget).some((field) => params[field] !== undefined)) {
    throw new Error("Top-level browserId, tabId and tabIndex require page_* actions.");
  }
  const target = { ...params };
  let afterWait = false;
  for (const [index, step] of batch.entries()) {
    if (!isObject(step)) {
      continue;
    }
    const label = single ? "action" : `actions[${index}]`;
    if (step.type === "open_url") {
      target.windowId = windowAfterOpenUrl(target, step);
      continue;
    }
    const hasTarget = hasWindowTarget(target, afterWait);
    if (step.type === "wait") {
      if (isGlobalAction(step)) {
        validateClipboardWait({ condition: step.condition });
        continue;
      }
      validateActionWait(target, step.condition, label, hasTarget);
      // Native resolves the snapshot's window. Its element refs remain local to the wait.
      afterWait = true;
      continue;
    }
    if (step.type === "window_tile") {
      validateTileTarget(hasTarget, label);
    }
    validateStepRefs(step, label, target.snapshotId, hasTarget);
    validateActionPayload(step, label);
  }
  return hasWindowTarget(target, afterWait);
}

/** @param {boolean} hasTarget @param {string} label */
function validateTileTarget(hasTarget, label) {
  if (!hasTarget) {
    throw new Error(`${label}: window_tile requires windowId, pid, app or a window snapshotId.`);
  }
}

/** @param {Record<string, unknown>} params @param {string | undefined} cwd */
function normalizedActions({ action, actions, safetyNote, ...params }, cwd) {
  if ((action === undefined) === (actions === undefined)) {
    throw new Error("macuse_act requires exactly one of action or actions.");
  }
  const rawBatch = isUnknownArray(actions) ? actions : [action];
  const batch =
    cwd === undefined ? rawBatch : rawBatch.map((step) => resolveActionPaths(step, cwd));
  const targetsWindow = validateActionFields(batch, params, action !== undefined);
  const withObserve = isObject(params.observeOptions)
    ? applyObserveOptions(params, params.observeOptions, targetsWindow)
    : params;
  const request =
    withObserve.saveImagePath === undefined
      ? withObserve
      : { ...withObserve, screenshotAfter: true };
  validatePostActionTarget(request, batch);
  const note = typeof safetyNote === "string" ? safetyNote.trim() : "";
  return {
    ...request,
    allowFocus: request.allowFocus ?? false,
    actions: batch,
    ...(note === "" ? {} : { safetyNote: note }),
  };
}

/** @param {Record<string, unknown>} target @param {Record<string, unknown>} step */
function windowAfterOpenUrl({ windowId, windowTitle }, step) {
  if (step.windowId === undefined) {
    if (step.newTab !== undefined) {
      throw new Error("open_url.newTab requires an action-level windowId.");
    }
    return windowId;
  }
  if (windowTitle !== undefined) {
    throw new Error("windowTitle cannot be combined with open_url.windowId.");
  }
  if (step.application !== undefined) {
    throw new Error("Pinned browser navigation does not accept application.");
  }
  if (windowId !== undefined && step.windowId !== windowId) {
    throw new Error("open_url.windowId must match the action batch's windowId.");
  }
  return step.windowId;
}

/** @param {Record<string, unknown>} params @param {unknown[]} batch */
function validatePostActionTarget(params, batch) {
  if (!needsPostActionTarget(params) || params.displayId !== undefined || hasWindowTarget(params)) {
    return;
  }
  if (
    batch.every((step) => isObject(step) && isGlobalAction(step)) &&
    !batch.some((step) => isObject(step) && step.type === "launch_app")
  ) {
    if (typeof params.settleMs === "number" && params.settleMs > 0) {
      throw new Error(
        "settleMs requires a target app/window; use an action:{type:'sleep', ms} step after global actions instead.",
      );
    }
    throw new Error(
      "Targetless global actions have no post-action window to observe. Pass windowId, pid, app, displayId, or snapshotId.",
    );
  }
}
