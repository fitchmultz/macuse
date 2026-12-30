import type {
  CardCall,
  ItemCall,
  Label,
  ToolCall,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { sanitizeInlineText } from "../lib/inline-text.mjs";
import { type MacuseTranslator, messages, SURFACE_SCOPES } from "./messages.ts";

export type Fields = Record<string, unknown>;
export type Call = ItemCall & {
  readonly diagnostics?: ToolCall["diagnostics"];
  readonly parked?: true;
};

export type TargetSpec =
  | { readonly kind: "raw"; readonly arg: string }
  | { readonly kind: "surface"; readonly arg: string }
  | { readonly kind: "display"; readonly arg: "" }
  | { readonly kind: "displayId"; readonly arg: string }
  | { readonly kind: "browserTab"; readonly arg: "" }
  | { readonly kind: "windowId"; readonly arg: string }
  | { readonly kind: "pid"; readonly arg: string };

export const NO_TARGET: TargetSpec = { kind: "raw", arg: "" };

type ObjectSpec =
  | { readonly kind: "raw"; readonly text: string }
  | { readonly kind: "target"; readonly target: TargetSpec }
  | { readonly kind: "condition"; readonly condKind: string; readonly text: string }
  | { readonly kind: "actionOn"; readonly advertised: string; readonly target: TargetSpec }
  | { readonly kind: "inField"; readonly target: TargetSpec }
  | { readonly kind: "host"; readonly host: string; readonly verb: "page_open" | "page_navigate" };

export function record(value: unknown): Fields {
  return isObject(value) ? value : {};
}

export function rows(value: unknown): Fields[] {
  return isUnknownArray(value) ? value.filter(isObject) : [];
}

export function argsOf(call: CardCall): Fields {
  return call.args.kind === "object" ? call.args.value : {};
}

// The last text part is Macuse's JSON footer. Never treat preceding app content as instructions or markup.
export function evidence(call: Call): Fields {
  const details = record(call.details)["macuse"];
  if (isObject(details)) {
    return details;
  }
  if (call.output === undefined) {
    return {};
  }
  const output = call.output.trimEnd();
  const footer = output.slice(output.lastIndexOf("\n") + 1);
  if (!footer.startsWith("{")) {
    return {};
  }
  try {
    const result: unknown = JSON.parse(footer);
    return isObject(result) && result["tool"] === call.name ? result : {};
  } catch {
    return {};
  }
}

// Strip terminal strings (including OSC links), CSI, BiDi controls, then remaining escapes and controls.
export function cleanInline(value: unknown): string {
  return typeof value === "string" ? sanitizeInlineText(value) : "";
}

export function sanitizeInline(value: unknown): string {
  const line = cleanInline(value);
  if (line.length <= 96) {
    return line;
  }
  let count = 0;
  let end95 = 0;
  for (const char of line) {
    count += 1;
    if (count <= 95) {
      end95 += char.length;
    } else if (count > 96) {
      return `${line.slice(0, end95).trimEnd()}…`;
    }
  }
  return line;
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function nonNegativeInt(value: unknown): number | null {
  return isSafeInt(value) && value >= 0 ? value : null;
}

function first(...fields: unknown[]): string {
  for (const field of fields) {
    const value = sanitizeInline(field);
    if (value !== "") {
      return value;
    }
  }
  return "";
}

export function targetSpecOf(args: Fields, result: Fields): TargetSpec {
  const scope = sanitizeInline(args["scope"]);
  if (SURFACE_SCOPES.has(scope)) {
    return { kind: "surface", arg: scope };
  }
  if (isSafeInt(args["displayId"])) {
    return { kind: "displayId", arg: String(args["displayId"]) };
  }
  if (args["scope"] === "display") {
    return { kind: "display", arg: "" };
  }
  const window = record(
    result["window"] ??
      record(result["observation"])["window"] ??
      record(result["observationAfter"])["window"],
  );
  const app = first(window["appName"], args["app"]);
  const title = first(window["title"], args["windowTitle"]);
  const context = [...new Set([app, title])].filter(Boolean).join(" · ");
  if (context !== "") {
    return { kind: "raw", arg: context };
  }
  for (const step of rows(result["steps"])) {
    const tabTitle = first(record(step["tab"])["title"], step["title"]);
    if (tabTitle !== "") {
      return { kind: "raw", arg: tabTitle };
    }
  }
  if (args["tabId"] !== undefined || args["tabIndex"] !== undefined) {
    return { kind: "browserTab", arg: "" };
  }
  if (isSafeInt(args["windowId"])) {
    return { kind: "windowId", arg: String(args["windowId"]) };
  }
  if (isSafeInt(args["pid"])) {
    return { kind: "pid", arg: String(args["pid"]) };
  }
  return NO_TARGET;
}

export function renderTarget(spec: TargetSpec, t: MacuseTranslator): string {
  return spec.kind === "raw" ? spec.arg : t("target", spec.kind, spec.arg);
}

export function conditionSpecOf(value: unknown): {
  readonly condKind: string;
  readonly text: string;
} {
  const condition = record(value);
  return {
    condKind: sanitizeInline(condition["kind"]),
    text: sanitizeInline(condition["text"]),
  };
}

const actionKinds = new Map([
  ["page_click", "click"],
  ["page_fill", "type"],
  ["page_check", "set_checked"],
  ["page_press", "press"],
  ["key", "press"],
  ["page_scroll", "scroll"],
  ["read_text", "read"],
  ["read_rows", "read"],
  ["read_value", "read"],
  ["navigate_url", "page_navigate"],
  ["close_tab", "page_close"],
  ["run_applescript", "run_script"],
  ["run_jxa", "run_script"],
  ["set_selected_range", "select_text"],
  ["set_selected_text", "replace_text"],
  ["scroll_to_visible", "scroll"],
]);

export function actionsOf(args: Fields): Fields[] {
  return isObject(args["action"]) ? [args["action"]] : rows(args["actions"]);
}

function hostOf(value: unknown): string {
  return typeof value === "string" ? sanitizeInline(URL.parse(value)?.hostname) : "";
}

function resolveControlTarget(control: string, target: TargetSpec): TargetSpec {
  return control !== "" ? { kind: "raw", arg: control } : target;
}

export function hasTargetSpec(target: TargetSpec): boolean {
  return target.kind !== "raw" || target.arg !== "";
}

type LabelSpec = { readonly kind: string; readonly object: ObjectSpec; readonly count: number };

const RAW_CONTROL_KINDS = new Set([
  "click",
  "hover",
  "set_checked",
  "set_value",
  "focus_element",
  "set_disclosing",
]);
const IN_FIELD_CONTROL_KINDS = new Set([
  "replace_text",
  "select_text",
  "find_text",
  "page_select",
  "page_upload",
  "page_enter_code",
]);
const APP_ACTION_KINDS = new Set([
  "launch_app",
  "app_activate",
  "app_hide",
  "app_unhide",
  "app_quit",
]);

function targetObject(spec: TargetSpec): ObjectSpec {
  return spec.kind === "raw" ? { kind: "raw", text: spec.arg } : { kind: "target", target: spec };
}

function actionObjectSpec(
  kind: string,
  action: Fields,
  control: string,
  target: TargetSpec,
): ObjectSpec {
  if (RAW_CONTROL_KINDS.has(kind)) {
    return { kind: "raw", text: control };
  }
  if (IN_FIELD_CONTROL_KINDS.has(kind)) {
    return control !== ""
      ? { kind: "inField", target: { kind: "raw", arg: control } }
      : { kind: "raw", text: "" };
  }
  if (APP_ACTION_KINDS.has(kind)) {
    return { kind: "raw", text: sanitizeInline(action["app"]) };
  }
  switch (kind) {
    case "wait": {
      const { condKind, text } = conditionSpecOf(action["condition"]);
      return { kind: "condition", condKind, text };
    }
    case "action": {
      const advertised = sanitizeInline(action["name"]);
      const resolved = resolveControlTarget(control, target);
      if (advertised === "") {
        return targetObject(resolved);
      }
      return hasTargetSpec(resolved)
        ? { kind: "actionOn", advertised, target: resolved }
        : { kind: "raw", text: advertised };
    }
    case "press":
      return {
        kind: "raw",
        text:
          action["type"] === "key" || action["type"] === "page_press"
            ? first(action["key"], control)
            : first(control, action["key"]),
      };
    case "type":
    case "paste": {
      const resolved = resolveControlTarget(control, target);
      return hasTargetSpec(resolved)
        ? { kind: "inField", target: resolved }
        : { kind: "raw", text: "" };
    }
    case "read":
    case "page_read":
      return targetObject(resolveControlTarget(control, target));
    case "page_open":
    case "page_navigate": {
      const host = hostOf(action["url"]);
      return host === "" ? { kind: "raw", text: "" } : { kind: "host", host, verb: kind };
    }
    case "open_url":
      return { kind: "raw", text: hostOf(action["url"]) };
    default:
      return { kind: "raw", text: "" };
  }
}

export function renderObjectSpec(spec: ObjectSpec, t: MacuseTranslator): string {
  switch (spec.kind) {
    case "raw":
      return spec.text;
    case "target":
      return renderTarget(spec.target, t);
    case "condition":
      return t("condition", spec.condKind, spec.text);
    case "actionOn":
      return t("actionOn", spec.advertised, spec.target.kind, spec.target.arg);
    case "inField":
      return t("actionIn", spec.target.kind, spec.target.arg);
    case "host":
      return spec.verb === "page_open" ? t("actionFor", spec.host) : t("actionTo", spec.host);
  }
}

export function actionKindOf(action: Fields): string {
  const type = sanitizeInline(action["type"]);
  return actionKinds.get(type) ?? type;
}

export function actionSpec(action: Fields, target: TargetSpec): LabelSpec {
  const kind = actionKindOf(action);
  const selector = record(action["target"] ?? action["ref"]);
  const control = first(selector["name"], selector["text"], selector["ocr"]);
  return { kind, object: actionObjectSpec(kind, action, control, target), count: 1 };
}

function labelSpecOf(call: CardCall): LabelSpec {
  const args = argsOf(call);
  const target = targetSpecOf(args, {});
  let kind = call.name;
  let object: ObjectSpec = { kind: "raw", text: "" };
  if (kind === "macuse_act") {
    const actions = actionsOf(args);
    if (actions.length === 1 && actions[0] !== undefined) {
      return actionSpec(actions[0], target);
    }
    return { kind, object, count: actions.length };
  }
  if (kind === "macuse_list" && args["includeBrowserTabs"] === true) {
    kind = "tabs";
  }
  if (kind === "macuse_reset" && args["restart"] === true) {
    kind = "restart";
  }
  if (kind === "macuse_observe") {
    kind = "observe";
    object = targetObject(target);
  }
  if (kind === "macuse_wait") {
    kind = "wait";
    const { condKind, text } = conditionSpecOf(args["condition"]);
    object = { kind: "condition", condKind, text };
  }
  return { kind, object, count: 1 };
}

export function labelParts(
  call: CardCall,
  t: MacuseTranslator = messages,
): { kind: string; object: string; count: number } {
  const spec = labelSpecOf(call);
  return { kind: spec.kind, object: renderObjectSpec(spec.object, t), count: spec.count };
}

const TEXT_CONDITION_KINDS = new Set([
  "element_present",
  "element_absent",
  "ocr_present",
  "ocr_absent",
]);

export function cardLabel(call: CardCall, running: boolean): Label {
  const { kind, object, count } = labelSpecOf(call);
  const plain = !running && shouldUsePlainHeadline(call);
  switch (object.kind) {
    case "raw": {
      const verb = plain
        ? messages.message("plainHeadline", object.text, kind, count)
        : messages.message("headline", object.text, kind, running, count);
      return object.text === ""
        ? { kind: "tool", verb }
        : { kind: "tool", verb, object: object.text };
    }
    case "target":
      return {
        kind: "tool",
        verb: messages.message(
          "headlineTarget",
          object.target.kind,
          object.target.arg,
          kind,
          running,
          plain,
        ),
      };
    case "condition": {
      const text = TEXT_CONDITION_KINDS.has(object.condKind) ? object.text : "";
      const verb = messages.message("headlineWait", text, object.condKind, running, plain);
      return text === "" ? { kind: "tool", verb } : { kind: "tool", verb, object: text };
    }
    case "host":
      return {
        kind: "tool",
        verb: messages.message("headlineHost", object.host, object.verb, running, plain),
        object: object.host,
      };
    case "inField": {
      const verb = messages.message(
        "headlineInField",
        object.target.arg,
        object.target.kind,
        kind,
        running,
        plain,
      );
      return object.target.kind === "raw"
        ? { kind: "tool", verb, object: object.target.arg }
        : { kind: "tool", verb };
    }
    case "actionOn":
      return {
        kind: "tool",
        verb: messages.message(
          "headlineAction",
          object.advertised,
          object.target.kind,
          object.target.arg,
          running,
          plain,
        ),
      };
  }
}

export function headline(object: string, kind: string, running: boolean, count: number): string {
  return messages("headline", object, kind, running, count);
}

export function plainHeadline(object: string, kind: string, count: number): string {
  return messages("plainHeadline", object, kind, count);
}

export function isPartialBatch(result: Fields, actionCount: number): boolean {
  const total = typeof result["totalCount"] === "number" ? result["totalCount"] : actionCount;
  return typeof result["completedCount"] === "number" && result["completedCount"] < total;
}

export function shouldUsePlainHeadline(call: Call): boolean {
  if (call.name !== "macuse_act" && call.name !== "macuse_observe" && call.name !== "macuse_wait") {
    return false;
  }
  if (call.status === "error" || call.status === "interrupted" || call.status === "cancelled") {
    return true;
  }
  if (call.status !== "done") {
    return false;
  }
  if (failure(call) !== undefined) {
    return true;
  }
  if (call.name !== "macuse_act") {
    return false;
  }
  const result = evidence(call);
  return (
    isPartialBatch(result, actionsOf(argsOf(call)).length) ||
    contradictedNotDispatched(result, rows(result["steps"]))
  );
}

export function runSummary(tool: string, count: number, place: "first" | "later"): string {
  return messages("runSummary", tool, count, place);
}

export type Failure = keyof typeof recovery;

const reasons = new Map<string, Failure>([
  ["wrong_host", "wrongMac"],
  ["session_detached", "sessionDetached"],
  ["focus_required", "focus"],
  ["stale_snapshot", "staleSnapshot"],
  ["target_not_found", "targetNotFound"],
  ["ambiguous_target", "ambiguousTarget"],
  ["target_changed", "targetChanged"],
  ["verification_failed", "verificationFailed"],
  ["already_recording", "alreadyRecording"],
  ["invalid_argument", "invalidArgument"],
  ["timeout", "timeout"],
  ["timed_out", "timeout"],
  ["permission_denied", "unavailable"],
  ["unavailable", "unavailable"],
  ["session_init_failed", "unavailable"],
  ["unsupported_platform", "unavailable"],
  ["capture_unavailable", "unavailable"],
  ["clipboard_unavailable", "unavailable"],
  ["unsupported_action", "unavailable"],
  ["unknown_outcome", "unknown"],
]);

function unknownOutcome(value: unknown): boolean {
  return value === "unknown" || value === "unknown_outcome";
}

export function stepUnknown(step: Fields | undefined): boolean {
  return (
    step !== undefined &&
    (unknownOutcome(step["status"]) ||
      unknownOutcome(step["outcome"]) ||
      sanitizeInline(record(step["error"])["code"]) === "unknown_outcome")
  );
}

export function stepFailed(step: Fields | undefined): boolean {
  return (
    step !== undefined &&
    !stepUnknown(step) &&
    (step["status"] === "failed" || step["status"] === "refused" || step["isError"] === true)
  );
}

function codeOf(call: Call, result: Fields, failed: Fields | undefined): Failure | undefined {
  const diagnosticCodes = (call.diagnostics ?? [])
    .filter((entry) => entry.severity === "error")
    .map((entry) => entry.code);
  let firstMapped: Failure | undefined;
  for (const candidate of [
    record(result["error"])["code"],
    record(failed?.["error"])["code"],
    ...diagnosticCodes,
  ]) {
    const mapped = reasons.get(sanitizeInline(candidate));
    if (mapped === "unknown") {
      return "unknown";
    }
    firstMapped ??= mapped;
  }
  if (result["timedOut"] === true || failed?.["timedOut"] === true) {
    return "timeout";
  }
  return (
    firstMapped ??
    (call.name === "macuse_wait" && result["matched"] === false ? "timeout" : undefined)
  );
}

function hasDispatchEvidence(result: Fields, steps: readonly Fields[]): boolean {
  return (
    result["dispatched"] === true ||
    (result["completedCount"] ?? 0) !== 0 ||
    steps.some((step) => step["status"] === "ok")
  );
}

export function contradictedNotDispatched(result: Fields, steps: readonly Fields[]): boolean {
  return result["outcome"] === "not_dispatched" && hasDispatchEvidence(result, steps);
}

export function notDispatched(
  result: Fields,
  steps: readonly Fields[],
  failed: Fields | undefined,
): boolean {
  return (
    !hasDispatchEvidence(result, steps) &&
    (result["outcome"] === "not_dispatched" || failed?.["status"] === "refused")
  );
}

export function showNotSent(
  call: Call,
  reason: Failure | undefined,
  result: Fields,
  steps: readonly Fields[],
): boolean {
  return (
    call.name === "macuse_act" &&
    (reason === "notSent" ||
      (reason !== "unknown" && reason !== "interrupted" && notDispatched(result, steps, undefined)))
  );
}

export function reasonOf(call: Call, result: Fields, steps: Fields[]): Failure | undefined {
  if (unknownOutcome(result["outcome"]) || steps.some(stepUnknown)) {
    return "unknown";
  }
  const failed = steps.find(stepFailed);
  const reason = codeOf(call, result, failed);
  if (reason !== undefined) {
    return reason;
  }
  if (call.status === "interrupted" || call.status === "cancelled") {
    return "interrupted";
  }
  if (notDispatched(result, steps, failed)) {
    return call.name === "macuse_act" ? "notSent" : "failed";
  }
  return call.status === "error" || result["isError"] === true || failed !== undefined
    ? "failed"
    : undefined;
}

export function failure(call: Call): Failure | undefined {
  const result = evidence(call);
  return reasonOf(call, result, rows(result["steps"]));
}

const recovery = {
  wrongMac: "recoverWrongMac",
  focus: "recoverFocus",
  staleSnapshot: "recoverStaleSnapshot",
  targetNotFound: "recoverTargetNotFound",
  ambiguousTarget: "recoverAmbiguousTarget",
  targetChanged: "recoverTargetChanged",
  verificationFailed: "recoverVerificationFailed",
  alreadyRecording: "recoverAlreadyRecording",
  invalidArgument: "recoverInvalidArgument",
  sessionDetached: "recoverSessionDetached",
  timeout: "recoverTimeout",
  notSent: "recoverNotSent",
  unknown: "recoverUnknown",
  unavailable: "recoverUnavailable",
  failed: "recoverFailed",
  interrupted: "recoverInterrupted",
} as const;

type RecoveryMessageKey = (typeof recovery)[Failure] | "recoverWaitTimeout";

export function recoveryKey(detail: {
  readonly reason: Failure | undefined;
  readonly waitTimeout: boolean;
}): RecoveryMessageKey | undefined {
  if (detail.reason === undefined) {
    return;
  }
  return detail.waitTimeout ? "recoverWaitTimeout" : recovery[detail.reason];
}
