import { formatNumber } from "@earendil-works/pi-roam/v1";
import {
  capitalizeFirst,
  formatCounts,
  formatTarget,
  type LocaleTargetWords,
} from "./messages-format.ts";
import type { CountTuple } from "./messages.ts";

type EnVerb = readonly [
  running: string,
  past: string,
  fallback: string,
  plain: string,
  inFallback?: true,
];

const EN_SPECIAL_HEADLINES = new Map<string, readonly [running: string, past: string]>([
  ["macuse_list", ["Listing Mac targets", "Listed Mac targets"]],
  ["tabs", ["Listing browser tabs", "Listed browser tabs"]],
  ["macuse_reset", ["Resetting Macuse", "Reset Macuse"]],
  ["restart", ["Restarting Macuse helper", "Restarted Macuse helper"]],
  ["macuse_record_start", ["Starting workflow recording", "Started workflow recording"]],
  ["macuse_record_status", ["Checking workflow recording", "Checked workflow recording"]],
  ["macuse_record_stop", ["Stopping workflow recording", "Stopped workflow recording"]],
]);

const EN_VERBS = new Map<string, EnVerb>([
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
  ["page_select", ["Selecting", "Selected", "an option", "Select", true]],
  ["page_upload", ["Uploading", "Uploaded", "a file", "Upload", true]],
  ["page_eval", ["Running", "Ran", "a page script", "Run"]],
  ["page_enter_code", ["Entering", "Entered", "a private code", "Enter", true]],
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
  ["find_text", ["Looking for", "Looked for", "text", "Look for", true]],
  ["select_text", ["Selecting", "Selected", "text", "Select", true]],
  ["select_rows", ["Selecting", "Selected", "rows", "Select"]],
  ["replace_text", ["Replacing", "Replaced", "text", "Replace", true]],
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

const EN_SURFACES = new Map<string, string>([
  ["menubar", "Menu bar"],
  ["extras", "Menu bar items"],
  ["menus", "Menus"],
  ["dock", "Dock"],
  ["notifications", "Notifications"],
  ["clipboard", "Clipboard"],
]);

const EN_CONDITIONS = new Map<string, string>([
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

const EN_SUMMARIES = new Map<string, string>([
  ["macuse_list", "Checked Mac targets"],
  ["macuse_observe", "Observed Mac"],
  ["macuse_act", "Used Mac"],
  ["macuse_wait", "Waited for a change"],
]);

function enMacActionNoun(count: number): string {
  if (count === 1) {
    return "a Mac action";
  }
  if (count > 1) {
    return `${formatNumber(count)} Mac actions`;
  }
  return "Mac actions";
}

function enObjectPhrase(pair: EnVerb, object: string): string {
  if (object === "") {
    return pair[2];
  }
  return pair[4] === true ? `${pair[2]} ${object}` : object;
}

function enHeadline(object: string, kind: string, running: boolean, count: number): string {
  const special = EN_SPECIAL_HEADLINES.get(kind);
  if (special !== undefined) {
    return running ? special[0] : special[1];
  }
  const pair = EN_VERBS.get(kind);
  if (pair !== undefined) {
    return `${running ? pair[0] : pair[1]} ${enObjectPhrase(pair, object)}`.trimEnd();
  }
  const what = enMacActionNoun(count);
  return `${running ? "Running" : "Ran"} ${what}`;
}

function enPlainHeadline(object: string, kind: string, count: number): string {
  const pair = EN_VERBS.get(kind);
  if (pair !== undefined) {
    return `${pair[3]} ${enObjectPhrase(pair, object)}`.trimEnd();
  }
  const what = enMacActionNoun(count);
  return `Run ${what}`;
}

function enCondition(kind: string, text: string): string {
  if (text !== "" && (kind === "element_present" || kind === "ocr_present")) {
    return `“${text}” to appear`;
  }
  if (text !== "" && (kind === "element_absent" || kind === "ocr_absent")) {
    return `“${text}” to disappear`;
  }
  return EN_CONDITIONS.get(kind) ?? "a change";
}

const EN_TARGET_WORDS: LocaleTargetWords = {
  surfaces: EN_SURFACES,
  display: "Display",
  browserTab: "Browser tab",
  window: "Window",
};

const enTarget = (kind: string, arg: string): string => formatTarget(EN_TARGET_WORDS, kind, arg);

function enInTarget(kind: string, arg: string): string {
  return `in ${enTarget(kind, arg)}`;
}

function enOnTarget(kind: string, arg: string): string {
  return `on ${enTarget(kind, arg)}`;
}

function enCounts(...[apps, windows, tabs, displays, elements, steps]: CountTuple): string {
  return formatCounts([
    [apps, "app", "apps"],
    [windows, "window", "windows"],
    [tabs, "tab", "tabs"],
    [displays, "display", "displays"],
    [elements, "element", "elements"],
    [steps, "step", "steps"],
  ]);
}

function enListScope(
  apps: boolean,
  windows: boolean,
  displays: boolean,
  tabs: boolean,
  query: string,
): string {
  const scopes = [
    apps && "apps",
    windows && "windows",
    displays && "displays",
    tabs && "browser tabs",
  ]
    .filter(Boolean)
    .join(", ");
  const scope = scopes === "" ? "Permissions" : capitalizeFirst(scopes);
  return query === "" ? scope : `${scope} · “${query}”`;
}

const EN_STATIC_FACTS = {
  factRecording: "Recording",
  factNotRecording: "Not recording",
  factWindowClosed: "Window closed",
  factConditionMet: "Condition met",
  factClearedSnapshots: "Cleared saved references",
  factActionDetailsTruncated: "Action details truncated",
  requestMacTargets: "Mac targets",
  requestMacuseSession: "Macuse session",
  requestRestartHelper: "Restart helper",
  requestResetSession: "Reset session",
  requestMacScreen: "Mac screen",
  requestMacActions: "Mac actions",
} as const;

function enRunSummary(tool: string, count: number, place: "first" | "later"): string {
  const action = EN_SUMMARIES.get(tool) ?? enHeadline("", tool, false, 1);
  const line = count > 1 ? `${action} ${formatNumber(count)} times` : action;
  return place === "first" ? line : line.charAt(0).toLowerCase() + line.slice(1);
}

export const enCardPack = {
  headline: enHeadline,
  plainHeadline: enPlainHeadline,
  runSummary: enRunSummary,
  target: enTarget,
  inTarget: enInTarget,
  onTarget: enOnTarget,
  condition: enCondition,
  counts: enCounts,
  listScope: enListScope,
  facts: EN_STATIC_FACTS,
  forPrep: "for",
  toPrep: "to",
  completedOf: (completed: number, total: number): string =>
    `${formatNumber(completed)} of ${formatNumber(total)} completed`,
};

export const enMessages = {
  screenshot: "Saved screenshot",
  noScreenshot: "No screenshot saved",
  disconnected: "Recording ended.",
  disconnectedFromHost:
    "Previous workflow recording ended when the host process restarted or disconnected.",
  disconnectedAcrossHosts: (previousHost: string, currentHost: string): string =>
    `Previous workflow recording on macOS host ${previousHost} does not carry across to host ${currentHost}.`,
  focusMoved: "Focus moved on the Mac.",
  windowFocus: "Window focus changed.",
  browserFocus: "Browser focus changed.",
  tabChanged: "The selected tab changed.",
  wrongMac: "Wrong Mac",
  focus: "Focus needed",
  staleSnapshot: "Screen view outdated",
  targetNotFound: "Target not found",
  ambiguousTarget: "Multiple targets matched",
  targetChanged: "Target changed",
  verificationFailed: "Verification failed",
  alreadyRecording: "Already recording",
  invalidArgument: "Invalid request",
  sessionDetached: "Session disconnected",
  timeout: "Timed out",
  notSent: "Not sent",
  unknown: "Outcome unknown",
  unavailable: "Unavailable",
  failed: "Action failed",
  interrupted: "Interrupted",
  recoverWrongMac: "Switch to the Mac where you started, or find the target again on this Mac.",
  recoverFocus: "This action needs the app in the foreground.",
  recoverStaleSnapshot: "Read the target again to refresh its references.",
  recoverTargetNotFound: "Find the target again before continuing.",
  recoverAmbiguousTarget: "Use a more specific control name, text, or reference.",
  recoverTargetChanged: "The target changed. Check it again before retrying.",
  recoverVerificationFailed: "Check the current state before continuing.",
  recoverAlreadyRecording: "Stop the current workflow recording before starting another.",
  recoverInvalidArgument: "Adjust the request details and try again.",
  recoverSessionDetached: "Check the Mac again before acting.",
  recoverWaitTimeout: "The wait ended before the condition was met.",
  recoverTimeout: "The request timed out before finishing. Check the target before trying again.",
  recoverNotSent: "Macuse didn’t send the action.",
  recoverUnknown: "The action may have run. Check the target before trying again.",
  recoverUnavailable: "Macuse couldn’t reach the app or use the requested feature.",
  recoverFailed: "Macuse couldn’t finish. Check what ran before trying again.",
  recoverInterrupted: "The request was interrupted. Check the target before continuing.",
  step: (position: number, text: string): string => `${position}. ${text}`,
  notRun: (action: string): string => `Not run: ${action}`,
  stepFailed: (action: string): string => `Failed: ${action}`,
  incomplete: (action: string): string => `Not confirmed: ${action}`,
  queued: (action: string): string => `${action} · Queued`,
  kindTitle: "Macuse",
  hiddenLine: "Agents here and below can’t use Macuse.",
  tickRead: "See Macuse settings",
  tickEdit: "Change Macuse settings and switch tools on or off",
  settingsNote:
    "Macuse tools are available only when the session runs on an Apple Silicon Mac. Settings in a closer workspace take precedence.",
  groupDirectTools: "Mac control",
  groupRecordingTools: "Workflow recording",
  groupRuntime: "Connection & permissions",
  toolList: "List targets",
  toolListNote: "List running apps, windows, displays, and browser tabs.",
  toolObserve: "Read screen & UI",
  toolObserveNote: "Read app controls, on-screen text, the clipboard, and screenshots.",
  toolAct: "Run actions",
  toolActNote: "Click, type, control menus and windows, and automate signed-in browser tabs.",
  toolWait: "Wait for changes",
  toolWaitNote: "Wait for windows, controls, on-screen text, or clipboard changes.",
  toolReset: "Reset session",
  toolResetNote: "Clear saved screen references or restart Macuse on this Mac.",
  toolRecordStart: "Start workflow recording",
  toolRecordStartNote: "Record a timed desktop workflow for review or replay.",
  toolRecordStartRequiresStop:
    "Turn on Stop workflow recording first so recordings can always be stopped.",
  toolRecordStatus: "Check workflow recording",
  toolRecordStatusNote:
    "Check whether a workflow recording is active and how many steps were captured.",
  toolRecordStop: "Stop workflow recording",
  toolRecordStopNote: "Stop the active workflow recording and return its summary.",
  idleTimeoutMs: "Idle disconnect timeout",
  idleTimeoutMsNote:
    "Milliseconds of inactivity before Macuse disconnects. Leave blank to use this Mac’s configured timeout (5 minutes by default), or enter 0 to disable idle disconnects.",
  idleTimeoutPlaceholder: "Mac default",
  idleTimeoutDefaultValue: "Mac default",
  idleTimeoutDisabledValue: "Off (no idle disconnect)",
  idleTimeoutValue: (ms: number): string => `${formatNumber(ms)} ms`,
  idleTimeoutInvalid:
    "Enter a whole number of milliseconds between 0 and 2,147,483,647, or leave blank for the default.",
  permissionPrompts: "macOS permission prompts",
  permissionPromptsNote:
    "Choose whether Macuse asks for Accessibility and Screen Recording permissions on first use, or follow this Mac’s default setting.",
  permissionPromptsDefault: "Use Mac default",
  permissionPromptsOn: "On",
  permissionPromptsOff: "Off",
  save: "Save",
};

export const enVerbKeys: readonly string[] = [...EN_VERBS.keys()];
export const enConditionKeys: readonly string[] = [...EN_CONDITIONS.keys()];
export const surfaceScopes: ReadonlySet<string> = new Set(EN_SURFACES.keys());
