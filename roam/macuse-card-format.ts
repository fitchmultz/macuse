import type { MessageData } from "@earendil-works/pi-roam/v1";
import type {
  CardCall,
  ItemCall,
  Label,
  ToolCall,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { sanitizeInlineText } from "../lib/inline-text.mjs";
import { type MacuseTranslator, messages, SURFACE_SCOPES } from "./messages.ts";

type Fields = Record<string, unknown>;
type Call = ItemCall & { readonly diagnostics?: ToolCall["diagnostics"]; readonly parked?: true };

type TargetSpec =
  | { readonly kind: "raw"; readonly arg: string }
  | { readonly kind: "surface"; readonly arg: string }
  | { readonly kind: "display"; readonly arg: "" }
  | { readonly kind: "displayId"; readonly arg: string }
  | { readonly kind: "browserTab"; readonly arg: "" }
  | { readonly kind: "windowId"; readonly arg: string }
  | { readonly kind: "pid"; readonly arg: string };

type ObjectSpec =
  | { readonly kind: "raw"; readonly text: string }
  | { readonly kind: "target"; readonly target: TargetSpec }
  | { readonly kind: "condition"; readonly condKind: string; readonly text: string }
  | { readonly kind: "actionOn"; readonly advertised: string; readonly target: TargetSpec }
  | { readonly kind: "inField"; readonly target: TargetSpec }
  | { readonly kind: "host"; readonly host: string; readonly verb: "page_open" | "page_navigate" };

function record(value: unknown): Fields {
  return isObject(value) ? value : {};
}

function rows(value: unknown): Fields[] {
  return isUnknownArray(value) ? value.filter(isObject) : [];
}

function argsOf(call: CardCall): Fields {
  return call.args.kind === "object" ? call.args.value : {};
}

// The last text part is Macuse's JSON footer. Never treat preceding app content as instructions or markup.
function evidence(call: Call): Fields {
  const details = record(call.details).macuse;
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
    return isObject(result) && result.tool === call.name ? result : {};
  } catch {
    return {};
  }
}

// Strip terminal strings (including OSC links), CSI, BiDi controls, then remaining escapes and controls.
function cleanInline(value: unknown): string {
  return typeof value === "string" ? sanitizeInlineText(value) : "";
}

export function sanitizeInline(value: unknown): string {
  const line = cleanInline(value);
  const chars = Array.from(line);
  return chars.length > 96 ? `${chars.slice(0, 95).join("").trimEnd()}…` : line;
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

function targetSpecOf(args: Fields, result: Fields): TargetSpec {
  const scope = sanitizeInline(args.scope);
  if (SURFACE_SCOPES.has(scope)) {
    return { kind: "surface", arg: scope };
  }
  if (typeof args.displayId === "number") {
    return { kind: "displayId", arg: String(args.displayId) };
  }
  if (args.scope === "display") {
    return { kind: "display", arg: "" };
  }
  const window = record(
    result.window ?? record(result.observation).window ?? record(result.observationAfter).window,
  );
  const app = first(window.appName, args.app);
  const title = first(window.title, args.windowTitle);
  const context = [...new Set([app, title])].filter(Boolean).join(" · ");
  if (context !== "") {
    return { kind: "raw", arg: context };
  }
  const tab = record(rows(result.steps)[0]?.tab);
  const tabTitle = sanitizeInline(tab.title);
  if (tabTitle !== "") {
    return { kind: "raw", arg: tabTitle };
  }
  if (args.tabId !== undefined || args.tabIndex !== undefined) {
    return { kind: "browserTab", arg: "" };
  }
  if (typeof args.windowId === "number") {
    return { kind: "windowId", arg: String(args.windowId) };
  }
  if (typeof args.pid === "number") {
    return { kind: "pid", arg: String(args.pid) };
  }
  return { kind: "raw", arg: "" };
}

function renderTarget(spec: TargetSpec, t: MacuseTranslator): string {
  return spec.kind === "raw" ? spec.arg : t("target", spec.kind, spec.arg);
}

function conditionSpecOf(value: unknown): { readonly condKind: string; readonly text: string } {
  const condition = record(value);
  return {
    condKind: sanitizeInline(condition.kind),
    text: sanitizeInline(condition.text),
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

function actionsOf(args: Fields): Fields[] {
  return isObject(args.action) ? [args.action] : rows(args.actions);
}

function hostOf(value: unknown): string {
  return typeof value === "string" ? sanitizeInline(URL.parse(value)?.hostname) : "";
}

function resolveControlTarget(control: string, target: TargetSpec): TargetSpec {
  return control !== "" ? { kind: "raw", arg: control } : target;
}

function hasTargetSpec(target: TargetSpec): boolean {
  return target.kind !== "raw" || target.arg !== "";
}

function actionObjectSpec(
  kind: string,
  action: Fields,
  control: string,
  target: TargetSpec,
): ObjectSpec {
  switch (kind) {
    case "wait": {
      const { condKind, text } = conditionSpecOf(action.condition);
      return { kind: "condition", condKind, text };
    }
    case "action": {
      const advertised = sanitizeInline(action.name);
      const resolved = resolveControlTarget(control, target);
      if (advertised === "") {
        return resolved.kind === "raw"
          ? { kind: "raw", text: resolved.arg }
          : { kind: "target", target: resolved };
      }
      return hasTargetSpec(resolved)
        ? { kind: "actionOn", advertised, target: resolved }
        : { kind: "raw", text: advertised };
    }
    case "click":
    case "hover":
    case "set_checked":
      return { kind: "raw", text: control };
    case "press":
      return { kind: "raw", text: first(control, action.key) };
    case "type":
    case "paste": {
      const resolved = resolveControlTarget(control, target);
      return hasTargetSpec(resolved)
        ? { kind: "inField", target: resolved }
        : { kind: "raw", text: "" };
    }
    case "read":
    case "page_read": {
      const resolved = resolveControlTarget(control, target);
      return resolved.kind === "raw"
        ? { kind: "raw", text: resolved.arg }
        : { kind: "target", target: resolved };
    }
    case "page_open":
    case "page_navigate": {
      const host = hostOf(action.url);
      return host === "" ? { kind: "raw", text: "" } : { kind: "host", host, verb: kind };
    }
    default:
      return {
        kind: "raw",
        text: kind.startsWith("app_") || kind === "launch_app" ? sanitizeInline(action.app) : "",
      };
  }
}

function renderObjectSpec(spec: ObjectSpec, t: MacuseTranslator): string {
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

function actionKindOf(action: Fields): string {
  const type = sanitizeInline(action.type);
  return actionKinds.get(type) ?? type;
}

function actionSpec(
  action: Fields,
  target: TargetSpec,
): {
  readonly kind: string;
  readonly object: ObjectSpec;
  readonly count: number;
} {
  const kind = actionKindOf(action);
  const selector = record(action.target ?? action.ref);
  const control = first(selector.name, selector.text, selector.ocr);
  return { kind, object: actionObjectSpec(kind, action, control, target), count: 1 };
}

function labelSpecOf(call: CardCall): {
  readonly kind: string;
  readonly object: ObjectSpec;
  readonly count: number;
} {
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
  if (kind === "macuse_list" && args.includeBrowserTabs === true) {
    kind = "tabs";
  }
  if (kind === "macuse_reset" && args.restart === true) {
    kind = "restart";
  }
  if (kind === "macuse_observe") {
    kind = "observe";
    object = target.kind === "raw" ? { kind: "raw", text: target.arg } : { kind: "target", target };
  }
  if (kind === "macuse_wait") {
    kind = "wait";
    const { condKind, text } = conditionSpecOf(args.condition);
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

export function cardLabel(call: CardCall, running: boolean): Label {
  const { kind, object, count } = labelSpecOf(call);
  const plain = !running && usePlainHeadline(call);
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
      const verb = messages.message("headlineWait", object.text, object.condKind, running, plain);
      return object.text === ""
        ? { kind: "tool", verb }
        : { kind: "tool", verb, object: object.text };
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

export function usePlainHeadline(call: Call): boolean {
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
    typeof result.completedCount === "number" &&
    typeof result.totalCount === "number" &&
    result.completedCount < result.totalCount
  );
}

export function runSummary(tool: string, count: number, place: "first" | "later"): string {
  return messages("runSummary", tool, count, place);
}

type Failure =
  | "wrongMac"
  | "focus"
  | "staleSnapshot"
  | "targetNotFound"
  | "ambiguousTarget"
  | "targetChanged"
  | "verificationFailed"
  | "alreadyRecording"
  | "invalidArgument"
  | "sessionDetached"
  | "timeout"
  | "unavailable"
  | "notSent"
  | "unknown"
  | "interrupted"
  | "failed";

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

function codeOf(call: Call, result: Fields, failed: Fields | undefined) {
  const diagnostic = call.diagnostics?.find((entry) => entry.severity === "error");
  const code = record(result.error).code ?? record(failed?.error).code ?? diagnostic?.code;
  if (result.timedOut === true || failed?.timedOut === true) {
    return "timeout";
  }
  const mapped = reasons.get(sanitizeInline(code));
  if (mapped !== undefined) {
    return mapped;
  }
  if (call.name === "macuse_wait" && result.matched === false) {
    return "timeout";
  }
  return;
}

function notDispatched(result: Fields, failed: Fields | undefined): boolean {
  return (
    result.dispatched !== true &&
    (result.outcome === "not_dispatched" ||
      (failed?.status === "refused" && (result.completedCount ?? 0) === 0))
  );
}

function showNotSent(call: Call, reason: Failure | undefined, result: Fields): boolean {
  return (
    call.name === "macuse_act" &&
    (reason === "notSent" ||
      (reason !== "unknown" && reason !== "interrupted" && notDispatched(result, undefined)))
  );
}

function reasonOf(call: Call, result: Fields, steps: Fields[]) {
  if (unknownOutcome(result.outcome) || steps.some((step) => unknownOutcome(step.status))) {
    return "unknown";
  }
  const failed = steps.find((step) => step.status === "failed" || step.status === "refused");
  const reason = codeOf(call, result, failed);
  if (reason !== undefined) {
    return reason;
  }
  if (call.status === "interrupted" || call.status === "cancelled") {
    return "interrupted";
  }
  if (notDispatched(result, failed)) {
    return call.name === "macuse_act" ? "notSent" : "failed";
  }
  return call.status === "error" || result.isError === true || failed !== undefined
    ? "failed"
    : undefined;
}

export function failure(call: Call): Failure | undefined {
  const result = evidence(call);
  return reasonOf(call, result, rows(result.steps));
}

function validPath(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" && !value.includes("\0") ? value : undefined;
}

function savedImage(result: Fields, subject: unknown) {
  const { path, width, height, mimeType } = record(result.savedImage);
  const direct = validPath(path);
  if (direct !== undefined) {
    const size =
      typeof width === "number" && typeof height === "number" ? `${width} × ${height}` : "";
    const format =
      typeof mimeType === "string" && /^image\/(?:png|webp|jpeg|gif)$/u.test(mimeType)
        ? mimeType.slice(6).toUpperCase()
        : "";
    return { path: direct, metadata: [size, format].filter(Boolean).join(" · ") };
  }
  const settled = record(subject);
  const fallback =
    validPath(settled.savedImagePath) ??
    validPath(settled.path) ??
    validPath(record(settled.savedImage).path);
  return fallback === undefined ? undefined : { path: fallback, metadata: "" };
}

export function file(call: Call): string | undefined {
  return savedImage(evidence(call), call.subject)?.path;
}

type CountTuple = readonly [
  apps: number,
  windows: number,
  tabs: number,
  displays: number,
  elements: number,
  steps: number,
];

function countTuple(result: Fields): CountTuple {
  const windows = rows(result.windows);
  const browsers = [...rows(result.browsers), ...windows.map((window) => record(window.browser))];
  const tabs = browsers.reduce((n, browser) => n + rows(browser.tabs).length, 0);
  return [
    isUnknownArray(result.apps) ? result.apps.length : -1,
    isUnknownArray(result.windows) ? windows.length : -1,
    isUnknownArray(result.browsers) || tabs > 0 ? tabs : -1,
    isUnknownArray(result.displays) ? result.displays.length : -1,
    isUnknownArray(result.elements) ? result.elements.length : -1,
    typeof result.stepCount === "number" ? result.stepCount : -1,
  ];
}

function focusOf(result: Fields) {
  if (result.userFocusChanged === true) {
    return "focusMoved";
  }
  if (result.browserTabChanged === true) {
    return "tabChanged";
  }
  if (result.browserFocusChanged === true) {
    return "browserFocus";
  }
  if (result.focusChanged === true) {
    return "windowFocus";
  }
  return;
}

type StaticFactKey =
  | "factWindowClosed"
  | "factConditionMet"
  | "factClearedSnapshots"
  | "factActionDetailsTruncated"
  | "requestMacTargets"
  | "requestMacuseSession"
  | "requestRestartHelper"
  | "requestResetSession"
  | "requestMacScreen"
  | "requestMacActions";

type FactSpec =
  | { readonly kind: "none" }
  | { readonly kind: "recording"; readonly active: boolean; readonly counts: CountTuple }
  | { readonly kind: "static"; readonly key: StaticFactKey }
  | {
      readonly kind: "completed";
      readonly completed: number;
      readonly total: number;
      readonly closed: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "counts";
      readonly counts: CountTuple;
      readonly closed: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "listScope";
      readonly apps: boolean;
      readonly windows: boolean;
      readonly displays: boolean;
      readonly tabs: boolean;
      readonly query: string;
    }
  | {
      readonly kind: "wait";
      readonly condKind: string;
      readonly text: string;
      readonly running: boolean;
    }
  | { readonly kind: "headline"; readonly tool: string; readonly running: boolean };

function selectRequestFactSpec(call: Call, args: Fields, hasTarget: boolean): FactSpec {
  switch (call.name) {
    case "macuse_list":
      return call.args.kind === "cut"
        ? { kind: "static", key: "requestMacTargets" }
        : {
            kind: "listScope",
            apps: args.includeApps !== false,
            windows: args.includeWindows !== false,
            displays: args.includeDisplays === true,
            tabs: args.includeBrowserTabs === true,
            query: sanitizeInline(args.query),
          };
    case "macuse_reset":
      if (call.args.kind === "cut") {
        return { kind: "static", key: "requestMacuseSession" };
      }
      return {
        kind: "static",
        key: args.restart === true ? "requestRestartHelper" : "requestResetSession",
      };
    case "macuse_wait": {
      const { condKind, text } = conditionSpecOf(args.condition);
      return { kind: "wait", condKind, text, running: call.status !== "done" };
    }
    case "macuse_observe":
      return hasTarget ? { kind: "none" } : { kind: "static", key: "requestMacScreen" };
    case "macuse_act":
      if (call.args.kind === "cut") {
        return { kind: "static", key: "factActionDetailsTruncated" };
      }
      return hasTarget ? { kind: "none" } : { kind: "static", key: "requestMacActions" };
    default:
      return { kind: "headline", tool: call.name, running: call.status !== "done" };
  }
}

function selectFactSpec(
  call: Call,
  args: Fields,
  result: Fields,
  hasTarget: boolean,
  itemCount: number,
  truncated: boolean,
): FactSpec {
  const counts = countTuple(result);
  const closed = result.observationSkipped === "window_closed";
  if (call.name.startsWith("macuse_record_") && typeof result.active === "boolean") {
    return { kind: "recording", active: result.active, counts };
  }
  if (result.matched === true) {
    return {
      kind: "static",
      key:
        record(result.matchedCondition).kind === "window_absent"
          ? "factWindowClosed"
          : "factConditionMet",
    };
  }
  if (call.name === "macuse_reset" && call.status === "done") {
    return { kind: "static", key: "factClearedSnapshots" };
  }
  if (typeof result.completedCount === "number" && typeof result.totalCount === "number") {
    return {
      kind: "completed",
      completed: result.completedCount,
      total: result.totalCount,
      closed,
      truncated,
    };
  }
  if (counts.some((count) => count >= 0) || closed) {
    return { kind: "counts", counts, closed, truncated };
  }
  if (itemCount === 0) {
    return selectRequestFactSpec(call, args, hasTarget);
  }
  return truncated ? { kind: "static", key: "factActionDetailsTruncated" } : { kind: "none" };
}

function renderFactSpec(spec: FactSpec, t: MacuseTranslator): string {
  switch (spec.kind) {
    case "none":
      return "";
    case "recording":
      return [spec.active ? t("factRecording") : t("factNotRecording"), t("counts", ...spec.counts)]
        .filter(Boolean)
        .join(" · ");
    case "static":
      return t(spec.key);
    case "completed":
      return [
        t("factCompletedOf", spec.completed, spec.total),
        spec.closed ? t("factWindowClosed") : "",
        spec.truncated ? t("factActionDetailsTruncated") : "",
      ]
        .filter(Boolean)
        .join(" · ");
    case "counts":
      return [
        t("counts", ...spec.counts),
        spec.closed ? t("factWindowClosed") : "",
        spec.truncated ? t("factActionDetailsTruncated") : "",
      ]
        .filter(Boolean)
        .join(" · ");
    case "listScope":
      return t("listScope", spec.apps, spec.windows, spec.displays, spec.tabs, spec.query);
    case "wait":
      return t("headlineWait", spec.text, spec.condKind, spec.running, false);
    case "headline":
      return t("headline", "", spec.tool, spec.running, 1);
  }
}

function factSpecMessage(
  spec: FactSpec,
  targetSpec: TargetSpec,
  metadata: string,
): MessageData | string | undefined {
  switch (spec.kind) {
    case "none": {
      if (targetSpec.kind !== "raw") {
        return messages.message("contextFact", targetSpec.kind, targetSpec.arg, "", metadata);
      }
      const line = [targetSpec.arg, metadata].filter(Boolean).join(" · ");
      return line === "" ? undefined : line;
    }
    case "recording":
      return messages.message(
        "contextRecording",
        targetSpec.kind,
        targetSpec.arg,
        spec.active,
        spec.counts.join(","),
        metadata,
      );
    case "static":
      return messages.message("contextFact", targetSpec.kind, targetSpec.arg, spec.key, metadata);
    case "completed":
      return messages.message(
        "contextCompleted",
        targetSpec.kind,
        targetSpec.arg,
        spec.completed,
        spec.total,
        spec.closed,
        spec.truncated,
        metadata,
      );
    case "counts":
      return messages.message(
        "contextCounts",
        targetSpec.kind,
        targetSpec.arg,
        spec.counts.join(","),
        spec.closed,
        spec.truncated,
        metadata,
      );
    case "listScope":
      return messages.message(
        "contextListScope",
        targetSpec.arg,
        spec.apps,
        spec.windows,
        spec.displays,
        spec.tabs,
        spec.query,
      );
    case "wait":
      return messages.message(
        "contextWait",
        targetSpec.kind,
        targetSpec.arg,
        spec.condKind,
        spec.text,
        spec.running,
        metadata,
      );
    case "headline":
      return messages.message(
        "contextHeadline",
        targetSpec.kind,
        targetSpec.arg,
        spec.tool,
        spec.running,
        metadata,
      );
  }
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

export type RecoveryMessageKey = (typeof recovery)[Failure] | "recoverWaitTimeout";

export function recoveryKey(detail: {
  readonly reason: Failure | undefined;
  readonly waitTimeout: boolean;
}): RecoveryMessageKey | undefined {
  if (detail.reason === undefined) {
    return;
  }
  return detail.waitTimeout ? "recoverWaitTimeout" : recovery[detail.reason];
}

interface CallContext {
  readonly result: Fields;
  readonly actions: readonly Fields[];
  readonly steps: readonly Fields[];
  readonly targetSpec: TargetSpec;
  readonly factSpec: FactSpec;
  readonly image: ReturnType<typeof savedImage>;
  readonly focus: ReturnType<typeof focusOf>;
  readonly reason: Failure | undefined;
  readonly waitTimeout: boolean;
  readonly disconnected: boolean;
  readonly notSent: boolean;
  readonly summary: string;
  readonly truncatedActions: boolean;
  readonly completed: number;
}

export interface Detail {
  target: string;
  facts: string;
  image: ReturnType<typeof savedImage>;
  focus: ReturnType<typeof focusOf>;
  reason: Failure | undefined;
  waitTimeout: boolean;
  disconnected: boolean;
  notSent: boolean;
  summary: string;
  truncatedActions: boolean;
  items: {
    index: number;
    kind: string;
    object: string;
    done: boolean;
    failed: boolean;
    unconfirmed: boolean;
    pending: boolean;
  }[];
}

function isWaitKind(kind: string): boolean {
  return kind === "wait" || kind === "page_wait";
}

function isWaitTimeout(
  call: Call,
  reason: Failure | undefined,
  actions: readonly Fields[],
  steps: readonly Fields[],
  completed: number,
): boolean {
  if (reason !== "timeout") {
    return false;
  }
  if (call.name === "macuse_wait") {
    return true;
  }
  const count = Math.max(actions.length, steps.length);
  for (let index = 0; index < count; index += 1) {
    const step = steps[index];
    if (
      step !== undefined &&
      step.status !== "ok" &&
      index >= completed &&
      !unknownOutcome(step.status)
    ) {
      return isWaitKind(actionKindOf(actions[index] ?? step));
    }
  }
  if (count === 0) {
    return false;
  }
  for (let index = 0; index < count; index += 1) {
    if (!isWaitKind(actionKindOf(actions[index] ?? steps[index] ?? {}))) {
      return false;
    }
  }
  return true;
}

function contextOf(call: Call): CallContext {
  const args = argsOf(call);
  const result = evidence(call);
  const targetSpec = targetSpecOf(args, result);
  const steps = rows(result.steps);
  const actions = actionsOf(args);
  const reason = reasonOf(call, result, steps);
  const focus = focusOf(result);
  const disconnected = result.stopReason === "disconnect";
  const summary = disconnected ? cleanInline(result.summary) : "";
  const truncatedActions = call.name === "macuse_act" && call.args.kind === "cut";
  const image = savedImage(result, call.subject);
  const completed = typeof result.completedCount === "number" ? result.completedCount : 0;
  const itemCount = Math.max(actions.length, steps.length);
  const factSpec = selectFactSpec(
    call,
    args,
    result,
    hasTargetSpec(targetSpec),
    itemCount,
    truncatedActions,
  );
  return {
    result,
    actions,
    steps,
    targetSpec,
    factSpec,
    image,
    focus,
    reason,
    waitTimeout: isWaitTimeout(call, reason, actions, steps, completed),
    disconnected,
    notSent: showNotSent(call, reason, result),
    summary,
    truncatedActions,
    completed,
  };
}

export function cardFallbackDescription(call: Call): MessageData | string | undefined {
  const ctx = contextOf(call);
  return factSpecMessage(ctx.factSpec, ctx.targetSpec, ctx.image?.metadata ?? "");
}

export function cardDescription(call: Call): MessageData | string | undefined {
  const ctx = contextOf(call);
  const recover = recoveryKey(ctx);
  if (recover !== undefined) {
    return messages.message(recover);
  }
  if (ctx.disconnected) {
    return ctx.summary === "" ? messages.message("disconnected") : ctx.summary;
  }
  if (ctx.focus !== undefined) {
    return messages.message(ctx.focus);
  }
  return factSpecMessage(ctx.factSpec, ctx.targetSpec, ctx.image?.metadata ?? "");
}

export function detailOf(call: Call, t: MacuseTranslator = messages): Detail {
  const ctx = contextOf(call);
  const target = renderTarget(ctx.targetSpec, t);
  const running = call.status === "running" && call.parked !== true;
  // Contact can be lost after any prefix. Missing results do not prove a step never ran.
  const missingOutcomes =
    call.status === "interrupted" ||
    ctx.reason === "interrupted" ||
    ctx.reason === "unknown" ||
    (ctx.steps.length === 0 && ctx.reason !== undefined && ctx.result.outcome !== "not_dispatched");
  const succeeded = call.status === "done" && ctx.reason === undefined;
  const emptyTarget: TargetSpec = { kind: "raw", arg: "" };
  const items = Array.from(
    { length: Math.max(ctx.actions.length, ctx.steps.length) },
    (_, index) => {
      const step = ctx.steps[index];
      const action = ctx.actions[index] ?? step ?? {};
      const spec = actionSpec(action, emptyTarget);
      const done =
        step?.status === "ok" || index < ctx.completed || (step === undefined && succeeded);
      const unconfirmed =
        !done && ((step === undefined && missingOutcomes) || unknownOutcome(step?.status));
      const failed = !done && !unconfirmed && step !== undefined;
      return {
        index,
        kind: spec.kind,
        object: renderObjectSpec(spec.object, t),
        done,
        failed,
        unconfirmed,
        pending: running && index === ctx.steps.length,
      };
    },
  );
  return {
    target,
    items,
    facts: renderFactSpec(ctx.factSpec, t),
    image: ctx.image,
    focus: ctx.focus,
    reason: ctx.reason,
    waitTimeout: ctx.waitTimeout,
    disconnected: ctx.disconnected,
    notSent: ctx.notSent,
    summary: ctx.summary,
    truncatedActions: ctx.truncatedActions,
  };
}
