import type { CardCall, ItemCall, ToolCall } from "@earendil-works/pi-roam/v1/web/transcript";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { sanitizeInlineText } from "../lib/inline-text.mjs";

type Fields = Record<string, unknown>;
type Call = ItemCall & { readonly diagnostics?: ToolCall["diagnostics"]; readonly parked?: true };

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

const surfaces = new Map([
  ["menubar", "Menu bar"],
  ["extras", "Menu bar items"],
  ["menus", "Menus"],
  ["dock", "Dock"],
  ["notifications", "Notifications"],
  ["clipboard", "Clipboard"],
]);

function targetOf(args: Fields, result: Fields): string {
  const surface = surfaces.get(sanitizeInline(args.scope));
  if (surface !== undefined) {
    return surface;
  }
  if (typeof args.displayId === "number") {
    return `Display ${args.displayId}`;
  }
  if (args.scope === "display") {
    return "Display";
  }
  const window = record(
    result.window ?? record(result.observation).window ?? record(result.observationAfter).window,
  );
  const app = first(window.appName, args.app);
  const title = first(window.title, args.windowTitle);
  const context = [...new Set([app, title])].filter(Boolean).join(" · ");
  if (context !== "") {
    return context;
  }
  const tab = record(rows(result.steps)[0]?.tab);
  if (sanitizeInline(tab.title) !== "") {
    return sanitizeInline(tab.title);
  }
  if (args.tabId !== undefined || args.tabIndex !== undefined) {
    return "Browser tab";
  }
  if (typeof args.windowId === "number") {
    return `Window ${args.windowId}`;
  }
  if (typeof args.pid === "number") {
    return `PID ${args.pid}`;
  }
  return "";
}

const conditions = new Map([
  ["window_present", "a window to appear"],
  ["window_absent", "a window to close"],
  ["window_title", "the window title"],
  ["title_contains", "the window title"],
  ["document_contains", "the document"],
  ["window_url", "the page address"],
  ["element_present", "a control to appear"],
  ["element_absent", "a control to disappear"],
  ["element_value", "a control’s value"],
  ["element_enabled", "a control to become available"],
  ["ocr_present", "text to appear"],
  ["ocr_absent", "text to disappear"],
  ["clipboard_changed", "the clipboard to change"],
  ["ui_changed", "the screen to change"],
  ["anyOf", "a matching condition"],
]);

function conditionOf(value: unknown): string {
  const condition = record(value);
  const text = sanitizeInline(condition.text);
  if (text !== "" && (condition.kind === "element_present" || condition.kind === "ocr_present")) {
    return `“${text}” to appear`;
  }
  if (text !== "" && (condition.kind === "element_absent" || condition.kind === "ocr_absent")) {
    return `“${text}” to disappear`;
  }
  return conditions.get(sanitizeInline(condition.kind)) ?? "a change";
}

// Each verb has [running, past, fallbackSubject, plain] for complete wording including cut script arguments.
const verbs = new Map<string, readonly [string, string, string, string]>([
  ["observe", ["Observing", "Observed", "the Mac screen", "Observe"]],
  ["wait", ["Waiting for", "Waited for", "a change", "Wait for"]],
  ["click", ["Clicking", "Clicked", "a control", "Click"]],
  ["press", ["Pressing", "Pressed", "a control", "Press"]],
  ["action", ["Performing", "Performed", "an action", "Perform"]],
  ["type", ["Typing", "Typed", "text", "Type"]],
  ["paste", ["Pasting", "Pasted", "text", "Paste"]],
  ["read", ["Reading", "Read", "a control", "Read"]],
  ["page_read", ["Reading", "Read", "a browser tab", "Read"]],
  ["page_open", ["Opening tab", "Opened tab", "", "Open tab"]],
  ["page_navigate", ["Navigating", "Navigated", "a browser tab", "Navigate"]],
  ["page_close", ["Closing tab", "Closed tab", "", "Close tab"]],
  ["page_wait", ["Waiting for", "Waited for", "a page change", "Wait for"]],
  ["page_show", ["Showing", "Showed", "a browser tab", "Show"]],
  ["page_return", ["Returning", "Returned", "a browser tab", "Return"]],
  ["page_select", ["Selecting", "Selected", "an option", "Select"]],
  ["page_upload", ["Uploading", "Uploaded", "a file", "Upload"]],
  ["page_eval", ["Running", "Ran", "a page script", "Run"]],
  ["page_enter_code", ["Entering", "Entered", "a private code", "Enter"]],
  ["set_checked", ["Updating", "Updated", "a checkbox", "Update"]],
  ["scroll", ["Scrolling", "Scrolled", "", "Scroll"]],
  ["hover", ["Hovering over", "Hovered over", "a control", "Hover over"]],
  ["drag", ["Dragging", "Dragged", "an item", "Drag"]],
  ["select_menu", ["Choosing", "Chose", "a menu item", "Choose"]],
  ["launch_app", ["Launching", "Launched", "an app", "Launch"]],
  ["open_file", ["Opening", "Opened", "a file", "Open"]],
  ["window_close", ["Closing", "Closed", "a window", "Close"]],
  ["window_move", ["Moving", "Moved", "a window", "Move"]],
  ["window_resize", ["Resizing", "Resized", "a window", "Resize"]],
  ["window_focus", ["Focusing", "Focused", "a window", "Focus"]],
  ["run_shortcut", ["Running", "Ran", "a shortcut", "Run"]],
  ["clipboard_write", ["Updating", "Updated", "the clipboard", "Update"]],
  ["sleep", ["Pausing", "Paused", "", "Pause"]],
  ["app_activate", ["Activating", "Activated", "an app", "Activate"]],
  ["app_hide", ["Hiding", "Hid", "an app", "Hide"]],
  ["app_unhide", ["Showing", "Showed", "an app", "Show"]],
  ["app_quit", ["Quitting", "Quit", "an app", "Quit"]],
  ["run_script", ["Running", "Ran", "a script", "Run"]],
  ["open_url", ["Opening", "Opened", "a link", "Open"]],
  ["switch_tab", ["Switching", "Switched", "tabs", "Switch"]],
  ["reload_tab", ["Reloading", "Reloaded", "a tab", "Reload"]],
  ["find_text", ["Looking for", "Looked for", "text", "Look for"]],
  ["select_text", ["Selecting", "Selected", "text", "Select"]],
  ["select_rows", ["Selecting", "Selected", "rows", "Select"]],
  ["replace_text", ["Replacing", "Replaced", "text", "Replace"]],
  ["set_value", ["Updating", "Updated", "a field", "Update"]],
  ["focus_element", ["Focusing", "Focused", "a control", "Focus"]],
  ["set_disclosing", ["Toggling", "Toggled", "a section", "Toggle"]],
  ["window_tile", ["Positioning", "Positioned", "a window", "Position"]],
  ["window_minimize", ["Changing", "Changed", "window visibility", "Change"]],
  ["window_fullscreen", ["Changing", "Changed", "full screen mode", "Change"]],
  ["window_zoom", ["Changing", "Changed", "window zoom", "Change"]],
  ["mouse_down", ["Holding", "Held", "the mouse button", "Hold"]],
  ["mouse_up", ["Releasing", "Released", "the mouse button", "Release"]],
]);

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

function actionParts(action: Fields, target: string) {
  const type = sanitizeInline(action.type);
  const kind = actionKinds.get(type) ?? type;
  const selector = record(action.target ?? action.ref);
  const control = first(selector.name, selector.text, selector.ocr);
  const object = actionObject(kind, action, control, target);
  return { kind, object, count: 1 };
}

function actionObject(kind: string, action: Fields, control: string, target: string): string {
  switch (kind) {
    case "wait":
      return conditionOf(action.condition);
    case "action": {
      const advertised = sanitizeInline(action.name);
      const targetControl = first(control, target);
      if (advertised === "") {
        return targetControl;
      }
      return targetControl === "" ? advertised : `${advertised} on ${targetControl}`;
    }
    case "click":
    case "hover":
    case "set_checked":
      return control;
    case "press":
      return first(control, action.key);
    case "type":
    case "paste": {
      const field = first(control, target);
      return field === "" ? "" : `in ${field}`;
    }
    case "read":
    case "page_read":
      return first(control, target);
    case "page_open":
    case "page_navigate":
      return destination(action.url, kind);
    default:
      return kind.startsWith("app_") || kind === "launch_app" ? sanitizeInline(action.app) : "";
  }
}

function destination(value: unknown, kind: string): string {
  if (typeof value !== "string") {
    return "";
  }
  const host = sanitizeInline(URL.parse(value)?.hostname);
  if (host === "") {
    return "";
  }
  return `${kind === "page_open" ? "for" : "to"} ${host}`;
}

export function labelParts(call: CardCall): { kind: string; object: string; count: number } {
  const args = argsOf(call);
  const target = targetOf(args, {});
  let kind = call.name;
  let object = "";
  if (kind === "macuse_act") {
    const actions = actionsOf(args);
    if (actions.length === 1 && actions[0] !== undefined) {
      return actionParts(actions[0], target);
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
    object = target;
  }
  if (kind === "macuse_wait") {
    kind = "wait";
    object = conditionOf(args.condition);
  }
  return { kind, object, count: 1 };
}

function macActionNoun(count: number): string {
  if (count === 1) {
    return "a Mac action";
  }
  if (count > 1) {
    return `${count} Mac actions`;
  }
  return "Mac actions";
}

export function headline(object: string, kind: string, running: boolean, count: number): string {
  switch (kind) {
    case "macuse_list":
      return running ? "Listing Mac targets" : "Listed Mac targets";
    case "tabs":
      return running ? "Listing browser tabs" : "Listed browser tabs";
    case "macuse_reset":
      return running ? "Resetting Macuse" : "Reset Macuse";
    case "restart":
      return running ? "Restarting Macuse helper" : "Restarted Macuse helper";
    case "macuse_record_start":
      return running ? "Starting workflow recording" : "Started workflow recording";
    case "macuse_record_status":
      return running ? "Checking workflow recording" : "Checked workflow recording";
    case "macuse_record_stop":
      return running ? "Stopping workflow recording" : "Stopped workflow recording";
    default: {
      const pair = verbs.get(kind);
      if (pair !== undefined) {
        return `${running ? pair[0] : pair[1]} ${object === "" ? pair[2] : object}`.trimEnd();
      }
      const what = macActionNoun(count);
      return `${running ? "Running" : "Ran"} ${what}`;
    }
  }
}

export function plainHeadline(object: string, kind: string, count: number): string {
  const pair = verbs.get(kind);
  if (pair !== undefined) {
    return `${pair[3]} ${object === "" ? pair[2] : object}`.trimEnd();
  }
  const what = macActionNoun(count);
  return `Run ${what}`;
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

// Roam counts calls, not the steps in a batch or the things observed.
const summaries = new Map([
  ["macuse_list", "Checked Mac targets"],
  ["macuse_observe", "Observed Mac"],
  ["macuse_act", "Used Mac"],
  ["macuse_wait", "Waited for a change"],
]);

export function runSummary(tool: string, count: number, place: "first" | "later"): string {
  const action = summaries.get(tool) ?? headline("", tool, false, 1);
  const line = count > 1 ? `${action} ${count} times` : action;
  return place === "first" ? line : line.charAt(0).toLowerCase() + line.slice(1);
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

function counts(result: Fields): string {
  const windows = rows(result.windows);
  const browsers = [...rows(result.browsers), ...windows.map((window) => record(window.browser))];
  const tabs = browsers.reduce((n, browser) => n + rows(browser.tabs).length, 0);
  const parts: string[] = [];
  function add(count: number, noun: string) {
    parts.push(`${count} ${noun}${count === 1 ? "" : "s"}`);
  }
  if (isUnknownArray(result.apps)) {
    add(result.apps.length, "app");
  }
  if (isUnknownArray(result.windows)) {
    add(windows.length, "window");
  }
  if (isUnknownArray(result.browsers) || tabs > 0) {
    add(tabs, "tab");
  }
  if (isUnknownArray(result.displays)) {
    add(result.displays.length, "display");
  }
  if (isUnknownArray(result.elements)) {
    add(result.elements.length, "element");
  }
  if (typeof result.stepCount === "number") {
    add(result.stepCount, "step");
  }
  return parts.join(" · ");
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

function factsOf(call: Call, result: Fields): string {
  const facts = counts(result);
  if (call.name.startsWith("macuse_record_") && typeof result.active === "boolean") {
    return [result.active ? "Recording" : "Not recording", facts].filter(Boolean).join(" · ");
  }
  if (result.matched === true) {
    return record(result.matchedCondition).kind === "window_absent"
      ? "Window closed"
      : "Condition met";
  }
  if (call.name === "macuse_reset" && call.status === "done") {
    return "Cleared saved snapshots";
  }
  const closed = result.observationSkipped === "window_closed" ? "Window closed" : "";
  if (typeof result.completedCount === "number" && typeof result.totalCount === "number") {
    return [`${result.completedCount} of ${result.totalCount} completed`, closed]
      .filter(Boolean)
      .join(" · ");
  }
  return [facts, closed].filter(Boolean).join(" · ");
}

function listScope(args: Fields): string {
  const scopes = [
    args.includeApps !== false && "apps",
    args.includeWindows !== false && "windows",
    args.includeDisplays === true && "displays",
    args.includeBrowserTabs === true && "browser tabs",
  ]
    .filter(Boolean)
    .join(", ");
  const scope = scopes === "" ? "Permissions" : scopes.charAt(0).toUpperCase() + scopes.slice(1);
  const query = sanitizeInline(args.query);
  return query === "" ? scope : `${scope} · “${query}”`;
}

function requestOf(call: Call, args: Fields, target: string): string {
  switch (call.name) {
    case "macuse_list":
      return call.args.kind === "cut" ? "Mac targets" : listScope(args);
    case "macuse_reset":
      if (call.args.kind === "cut") {
        return "Macuse session";
      }
      return args.restart === true ? "Restart helper" : "Reset session";
    case "macuse_wait":
      return headline(conditionOf(args.condition), "wait", call.status !== "done", 1);
    case "macuse_observe":
      return target === "" ? "Mac screen" : "";
    case "macuse_act":
      if (call.args.kind === "cut") {
        return "Action details truncated";
      }
      return target === "" ? "Mac actions" : "";
    default:
      return headline("", call.name, call.status !== "done", 1);
  }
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

function isWaitTimeout(call: Call, reason: Failure | undefined, items: Detail["items"]): boolean {
  if (reason !== "timeout") {
    return false;
  }
  if (call.name === "macuse_wait") {
    return true;
  }
  const failedItem = items.find((item) => item.failed);
  if (failedItem !== undefined) {
    return isWaitKind(failedItem.kind);
  }
  return items.length > 0 && items.every((item) => isWaitKind(item.kind));
}

export function detailOf(call: Call): Detail {
  const args = argsOf(call);
  const result = evidence(call);
  const target = targetOf(args, result);
  const steps = rows(result.steps);
  const actions = actionsOf(args);
  const reason = reasonOf(call, result, steps);
  const focus = focusOf(result);
  const disconnected = result.stopReason === "disconnect";
  const summary = disconnected ? cleanInline(result.summary) : "";
  const truncatedActions = call.name === "macuse_act" && call.args.kind === "cut";
  const image = savedImage(result, call.subject);
  const completed = typeof result.completedCount === "number" ? result.completedCount : 0;
  const running = call.status === "running" && call.parked !== true;
  // Contact can be lost after any prefix. Missing results do not prove a step never ran.
  const missingOutcomes =
    call.status === "interrupted" ||
    reason === "interrupted" ||
    reason === "unknown" ||
    (steps.length === 0 && reason !== undefined && result.outcome !== "not_dispatched");
  const succeeded = call.status === "done" && reason === undefined;
  const items = Array.from({ length: Math.max(actions.length, steps.length) }, (_, index) => {
    const step = steps[index];
    const action = actions[index] ?? step ?? {};
    const { kind, object } = actionParts(action, "");
    const done = step?.status === "ok" || index < completed || (step === undefined && succeeded);
    const unconfirmed =
      !done && ((step === undefined && missingOutcomes) || unknownOutcome(step?.status));
    const failed = !done && !unconfirmed && step !== undefined;
    return {
      index,
      kind,
      object,
      done,
      failed,
      unconfirmed,
      pending: running && index === steps.length,
    };
  });
  const baseFacts = factsOf(call, result);
  let facts: string;
  if (baseFacts !== "") {
    facts = truncatedActions ? `${baseFacts} · Action details truncated` : baseFacts;
  } else if (items.length === 0) {
    facts = requestOf(call, args, target);
  } else {
    facts = truncatedActions ? "Action details truncated" : "";
  }
  return {
    target,
    items,
    facts,
    image,
    focus,
    reason,
    waitTimeout: isWaitTimeout(call, reason, items),
    disconnected,
    notSent: showNotSent(call, reason, result),
    summary,
    truncatedActions,
  };
}
