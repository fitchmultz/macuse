import { compile } from "@earendil-works/pi-schema";
import { isPageAction, pageTarget, validatePageBatch } from "./browser-actions.mjs";
import { isObject, isPlainObject, isUnknownArray } from "./guards.mjs";
import {
  applyObserveOptions,
  hasCaptureRequest,
  hasWindowTarget,
  isNonEmptyString,
  isNonNegativeInteger,
  isSurfaceScope,
  needsPostActionTarget,
  validateClipboardOptions,
  validateListSearch,
  validateLiveSelector,
  validateObservation,
  validateSurfaceObservation,
  validateWindowTitle,
} from "./session-validation-observe.mjs";
import { resolveActionPaths, resolveObservePaths } from "./session-validation-paths.mjs";
import { isGlobalAction, pointerActions, toolByName } from "./tools.mjs";

/** @typedef {import("@earendil-works/pi-schema").Validator} Validator */
/** @typedef {import("./json-types.d.mts").JsonObject} JsonObject */
/** @typedef {import("./json-types.d.mts").JsonValue} JsonValue */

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
const clipboardWaitKeys = new Set(["condition", "scope", "timeoutMs", "intervalMs"]);

/** @param {unknown} kind @returns {kind is string} */
const isElementWaitKind = (kind) => typeof kind === "string" && elementWaitKinds.has(kind);

/** @param {unknown} kind */
const isOcrWaitKind = (kind) => typeof kind === "string" && ocrWaitKinds.has(kind);

/** @param {unknown} kind @returns {kind is string} */
const supportsWaitMatchMode = (kind) =>
  isElementWaitKind(kind) || (typeof kind === "string" && windowTextWaitKinds.has(kind));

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
    if (resolved["scope"] === "clipboard") {
      if (resolved["includeAx"] !== true) {
        return resolved;
      }
      const { includeAx: _includeAx, ...withoutIncludeAx } = resolved;
      return withoutIncludeAx;
    }
    return resolved["saveImagePath"] === undefined ? resolved : { ...resolved, screenshot: true };
  }
  if (tool === "macuse_wait") {
    validateStandaloneWait(params);
    return params["saveImagePath"] === undefined ? params : { ...params, screenshot: true };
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

/** @param {Record<string, unknown>} condition @param {string} label */
function validateWaitFilters(condition, label) {
  const kind = condition["kind"];
  const unsupported = isOcrWaitKind(kind) ? nonOcrWaitFields : ocrWaitFields;
  const invalid = unsupported.find((key) => condition[key] !== undefined);
  if (invalid !== undefined) {
    throw new Error(`${label}.${invalid} is not supported for ${String(kind)} waits.`);
  }
  if (condition["within"] !== undefined && !isElementWaitKind(kind)) {
    throw new Error(`${label}.within is only supported for element_* wait conditions.`);
  }
  if (kind === "ui_changed") {
    const field = ["text", "title", "value"].find((key) => condition[key] !== undefined);
    if (field !== undefined) {
      throw new Error(`${label}.kind: "ui_changed" does not support ${label}.${field}.`);
    }
  }
  if (condition["matchMode"] === undefined) {
    return;
  }
  if (!supportsWaitMatchMode(kind)) {
    throw new Error(
      `${label}.matchMode is only supported for element_*, ocr_*, window_title and window_url wait conditions.`,
    );
  }
  if (condition["text"] === undefined) {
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
  if (condition["changeCount"] !== undefined) {
    throw new Error("changeCount requires a clipboard_changed wait.");
  }
  if (condition["kind"] !== "anyOf") {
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
  const rawCondition = params["condition"];
  const condition = isObject(rawCondition) ? rawCondition : undefined;
  if (condition === undefined) {
    throw new Error("Expected condition object.");
  }
  const leaves = extractWaitLeaves(condition);
  if (
    params["windowTitle"] !== undefined &&
    leaves.some((leaf) => leaf["snapshotId"] !== undefined)
  ) {
    throw new Error("windowTitle cannot be combined with condition.snapshotId.");
  }
  if (hasCaptureRequest(params) && leaves.every((leaf) => leaf["kind"] === "window_absent")) {
    throw new Error("Capture requires at least one condition other than window_absent.");
  }
  const { scope } = params;
  if (isSurfaceScope(scope)) {
    validateSurfaceObservation(scope, params);
    if (leaves.some((leaf) => !isElementWaitKind(leaf["kind"]))) {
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
    const leafSnapshotId = leaf["snapshotId"];
    const leafRef = leaf["ref"];
    if (leafSnapshotId === "" || leafRef === "") {
      throw new Error(`${label}: condition.snapshotId and ref must be non-empty when provided.`);
    }
    if (leafRef !== undefined && !isNonEmptyString(leafSnapshotId ?? topSnapshotId)) {
      throw new Error(`${label}: a wait ref requires condition.snapshotId or a ${snapshotLabel}.`);
    }
  }
}

/** @param {Record<string, unknown>} params */
function validateStandaloneWait(params) {
  validateWaitSnapshotRefs([], params["snapshotId"], "macuse_wait", "top-level snapshotId");
  const condition = params["condition"];
  if (isObject(condition) && condition["kind"] === "clipboard_changed") {
    validateClipboardWait(params);
    return;
  }
  if (params["scope"] === "clipboard") {
    throw new Error('scope: "clipboard" requires a clipboard_changed wait.');
  }
  const leaves = validateWait(params);
  validateWaitSnapshotRefs(leaves, params["snapshotId"], "macuse_wait", "top-level snapshotId");
  if (leaves.some((leaf) => isOcrWaitKind(leaf["kind"]))) {
    validateWaitWindow(leaves, hasWindowTarget(params), "An OCR wait");
  }
}

/** @param {Record<string, unknown>} target @param {unknown} condition @param {string} label @param {boolean} hasTarget */
function validateActionWait(target, condition, label, hasTarget) {
  const leaves = validateWait({ condition, windowTitle: target["windowTitle"] });
  validateWaitSnapshotRefs(leaves, target["snapshotId"], label, "batch snapshotId");
  validateWaitWindow(leaves, hasTarget, label);
}

/** @param {Record<string, unknown>[]} leaves @param {boolean} hasTarget @param {string} label */
function validateWaitWindow(leaves, hasTarget, label) {
  if (!hasTarget && !leaves.some((leaf) => isNonEmptyString(leaf["snapshotId"]))) {
    throw new Error(`${label} requires windowId, pid, app or a snapshotId.`);
  }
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
  const type = step["type"];
  if (type === "drag") {
    validateDragRefs(step, snapshotId, label, hasTarget);
    return;
  }
  const implicitTable = ref === undefined && (type === "read_rows" || type === "select_rows");
  if (!hasTarget && (implicitTable || isObject(ref))) {
    throw new Error(`${label}.ref requires windowId, pid, app or a window snapshotId.`);
  }
  if (isObject(ref)) {
    validateLiveSelector(ref, `${label}.ref`);
  } else {
    validateSnapshotRef(ref, snapshotId, `${label}.ref`);
  }
  const rowRefs = step["rowRefs"];
  if (isUnknownArray(rowRefs)) {
    for (const [index, row] of rowRefs.entries()) {
      validateSnapshotRef(row, snapshotId, `${label}.rowRefs[${index}]`);
    }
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
  const fromRef = step["fromRef"];
  const toRef = step["toRef"];
  const toSnapshotId = step["toSnapshotId"];
  if (!hasTarget && (isObject(fromRef) || isObject(toRef))) {
    throw new Error(`${label}: live drag refs require windowId, pid, app or a window snapshotId.`);
  }
  validateSnapshotRef(fromRef, snapshotId, `${label}.fromRef`);
  // Both endpoints can share a window or surface snapshot. A coordinate
  // source can also drag to a ref using just the destination snapshot.
  if (typeof toRef === "string" && !isNonEmptyString(toSnapshotId ?? snapshotId)) {
    throw new Error(`${label}.toRef requires a top-level snapshotId or ${label}.toSnapshotId.`);
  }
  if (snapshotId === "" || toSnapshotId === "") {
    throw new Error(`${label}: snapshotId and toSnapshotId must be non-empty when provided.`);
  }
}

/** @param {Record<string, unknown>} step */
function validateKeyAction(step) {
  const hasKey = isNonEmptyString(step["key"]);
  const hasKeyCode = isNonNegativeInteger(step["keyCode"]);
  const modifiers = step["modifiers"];
  const hasModifiers = isUnknownArray(modifiers) && modifiers.length > 0;
  if (!hasKey && !hasKeyCode && !hasModifiers) {
    throw new Error("key action requires key, keyCode, or non-empty modifiers.");
  }
}

/** @param {Record<string, unknown>} step @param {string} label */
function validatePointerAction(step, label) {
  if (step["ref"] !== undefined) {
    if (step["x"] !== undefined || step["y"] !== undefined) {
      throw new Error(`${label}: pass either ref or x and y, not both.`);
    }
    return;
  }
  if (!Number.isFinite(step["x"]) || !Number.isFinite(step["y"])) {
    throw new Error(`${label}: provide ref or both finite x and y.`);
  }
}

/** @param {Record<string, unknown>} step @param {string} label */
function validateActionPayload(step, label) {
  const type = step["type"];
  if (typeof type === "string" && pointerActions.has(type)) {
    validatePointerAction(step, label);
  }
  if (type === "read_text" && step["selectionOnly"] === true && step["range"] !== undefined) {
    throw new Error(`${label}: pass only one of selectionOnly or range.`);
  }
  if (type === "key") {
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
    const type = step["type"];
    if (type === "open_url") {
      target["windowId"] = windowAfterOpenUrl(target, step);
      continue;
    }
    const hasTarget = hasWindowTarget(target, afterWait);
    if (type === "wait") {
      if (isGlobalAction(step)) {
        validateClipboardWait({ condition: step["condition"] });
        continue;
      }
      validateActionWait(target, step["condition"], label, hasTarget);
      // Native resolves the snapshot's window. Its element refs remain local to the wait.
      afterWait = true;
      continue;
    }
    if (type === "window_tile") {
      validateTileTarget(hasTarget, label);
    }
    validateStepRefs(step, label, target["snapshotId"], hasTarget);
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
  const observeOptions = params["observeOptions"];
  const withObserve = isObject(observeOptions)
    ? applyObserveOptions(params, observeOptions, targetsWindow)
    : params;
  const request =
    withObserve["saveImagePath"] === undefined
      ? withObserve
      : { ...withObserve, screenshotAfter: true };
  validatePostActionTarget(request, batch);
  const note = typeof safetyNote === "string" ? safetyNote.trim() : "";
  return {
    ...request,
    allowFocus: request["allowFocus"] ?? false,
    actions: batch,
    ...(note === "" ? {} : { safetyNote: note }),
  };
}

/** @param {Record<string, unknown>} target @param {Record<string, unknown>} step */
function windowAfterOpenUrl({ windowId, windowTitle }, step) {
  const stepWindowId = step["windowId"];
  if (stepWindowId === undefined) {
    if (step["newTab"] !== undefined) {
      throw new Error("open_url.newTab requires an action-level windowId.");
    }
    return windowId;
  }
  if (windowTitle !== undefined) {
    throw new Error("windowTitle cannot be combined with open_url.windowId.");
  }
  if (step["application"] !== undefined) {
    throw new Error("Pinned browser navigation does not accept application.");
  }
  if (windowId !== undefined && stepWindowId !== windowId) {
    throw new Error("open_url.windowId must match the action batch's windowId.");
  }
  return stepWindowId;
}

/** @param {Record<string, unknown>} params @param {unknown[]} batch */
function validatePostActionTarget(params, batch) {
  if (
    !needsPostActionTarget(params) ||
    params["displayId"] !== undefined ||
    hasWindowTarget(params)
  ) {
    return;
  }
  if (
    batch.every((step) => isObject(step) && isGlobalAction(step)) &&
    !batch.some((step) => isObject(step) && step["type"] === "launch_app")
  ) {
    const settleMs = params["settleMs"];
    if (typeof settleMs === "number" && settleMs > 0) {
      throw new Error(
        "settleMs requires a target app/window; use an action:{type:'sleep', ms} step after global actions instead.",
      );
    }
    throw new Error(
      "Targetless global actions have no post-action window to observe. Pass windowId, pid, app, displayId, or snapshotId.",
    );
  }
}
