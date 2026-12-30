import type { Theme } from "@earendil-works/pi-coding-agent";
import { isObject } from "../lib/guards.mjs";
import {
  arrayField,
  batchLabel,
  booleanField,
  browserTarget,
  captureLabel,
  clipInline,
  clipLiteralInline,
  dataActionLabel,
  dragLabel,
  isOcrCondition,
  numberField,
  pageControlLabel,
  pageLabel,
  pageReadLabel,
  rangeLabel,
  recordField,
  rowContext,
  selectorLabel,
  stringField,
  verification,
  withinLabel,
} from "./macuse-render-utils.ts";

type Evidence = Record<string, unknown>;

export const menubarSurface = {
  call: "menu bar",
  singular: "menu bar element",
  plural: "menu bar elements",
};

export const displaySurface = {
  call: "display",
  singular: "display element",
  plural: "display elements",
};

export const surfaceLabels: Record<string, { call: string; singular: string; plural: string }> = {
  menubar: menubarSurface,
  display: displaySurface,
  extras: { call: "menu bar extras", singular: "menu bar extra", plural: "menu bar extras" },
  dock: { call: "Dock", singular: "Dock item", plural: "Dock items" },
  notifications: {
    call: "Notification Center",
    singular: "notification element",
    plural: "notification elements",
  },
  menus: { call: "open menus", singular: "menu element", plural: "menu elements" },
};

export const targetLabel = (target: Evidence | undefined): string => {
  const app =
    stringField(target, "appName") ?? stringField(target, "bundleId") ?? stringField(target, "app");
  const pid = numberField(target, "pid");
  const windowId = numberField(target, "windowId");
  const title = stringField(target, "windowTitle");
  const rawMode = clipInline(stringField(target, "windowTitleMatchMode") ?? "exact", 24);
  const mode = rawMode === "" ? "exact" : rawMode;
  const displayId = numberField(target, "displayId");
  return [
    clipInline(app ?? "", 42),
    pid === undefined ? "" : `PID ${pid}`,
    windowId === undefined ? "" : `window #${windowId}`,
    browserTarget(target),
    title === undefined ? "" : `window ${mode}:${JSON.stringify(clipLiteralInline(title, 42))}`,
    displayId === undefined ? "" : `display #${displayId}`,
  ]
    .filter(Boolean)
    .join(" · ");
};

const callBadges = (args: Evidence | undefined, theme: Theme): string[] =>
  booleanField(args, "restart") === true ? [theme.fg("warning", "[restart helper]")] : [];

const selectRowsLabel = (action: Evidence | undefined): string => {
  const rowRefs = action?.["rowRefs"];
  const count =
    numberField(action, "selectedCount") ?? (Array.isArray(rowRefs) ? rowRefs.length : undefined);
  return count === undefined
    ? "select_rows"
    : `select_rows (${count} ${count === 1 ? "row" : "rows"})`;
};

export const actionContext = (action: Evidence | undefined): string => {
  if (action === undefined) {
    return "";
  }
  const type = action["type"];
  if (type === "drag") {
    return dragLabel(action);
  }
  const ref = recordField(action, "ref");
  if (ref?.["ocr"] !== undefined) {
    return selectorLabel(ref);
  }
  const scope = withinLabel(ref);
  const target = stringField(action, "ref") ?? selectorLabel(ref);
  switch (type) {
    case "page_fill":
    case "page_click":
    case "page_select":
    case "page_check":
    case "page_enter_code":
    case "page_press":
    case "page_scroll":
    case "page_upload":
    case "page_wait":
      return pageControlLabel(recordField(action, "target"));
    case "find_text":
      return [target, scope, pageLabel(action)].filter(Boolean).join(" ");
    case "select_text":
    case "replace_text":
    case "read_value":
    case "set_checked":
      return [target, scope].filter(Boolean).join(" ");
  }
  if (type !== "read_rows" && type !== "select_rows") {
    return [target, scope].filter(Boolean).join(" ");
  }
  return rowContext(action, target, scope);
};

const textRangeCallLabel = (args: Evidence | undefined): string | undefined => {
  const range = recordField(args, "textRange");
  if (range === undefined) {
    return undefined;
  }
  const slice = rangeLabel(range) ?? "slice";
  const ref = stringField(args, "rootRef");
  return ref === undefined ? `text ${slice}` : `text ${ref} ${slice}`;
};

const queryCallLabel = (text: string | undefined, matchMode: string | undefined): string => {
  if (text === undefined) {
    return "";
  }
  const quoted = JSON.stringify(clipLiteralInline(text, 24));
  return matchMode === "exact" || matchMode === "prefix" ? `${matchMode}:${quoted}` : quoted;
};

const surfaceCallLabel = (args: Evidence | undefined): string => {
  const scope = stringField(args, "scope");
  return scope === undefined ? "" : (surfaceLabels[scope]?.call ?? "");
};

const observeFilterLabel = (args: Evidence | undefined): string =>
  [
    stringField(args, "role"),
    queryCallLabel(stringField(args, "query"), stringField(args, "matchMode")),
  ]
    .filter(Boolean)
    .join(" ");

export const observeOperation = (args: Evidence | undefined): string => {
  const filter = observeFilterLabel(args);
  if (stringField(args, "diffFromSnapshotId") !== undefined) {
    return filter === "" ? "AX diff" : `AX diff ${filter}`;
  }
  const textSlice = textRangeCallLabel(args);
  if (textSlice !== undefined) {
    return filter !== "" && args?.["includeAx"] !== false ? `${textSlice} ${filter}` : textSlice;
  }
  const scope = stringField(args, "scope");
  if (scope === "clipboard") {
    const clipboard = recordField(args, "clipboard");
    const format = stringField(clipboard, "format") ?? "read";
    const uti = format === "uti" ? stringField(clipboard, "uti") : undefined;
    return `clipboard · ${clipInline(uti ?? format, 48)}`;
  }
  return [surfaceCallLabel(args), filter].filter(Boolean).join(" ");
};

export const waitCallLabel = (args: Evidence | undefined, condition: Evidence): string => {
  const surface = surfaceCallLabel(args);
  const kind = stringField(condition, "kind");
  if (isOcrCondition(condition)) {
    return [kind, selectorLabel(condition)].join(" ");
  }
  if (kind === "anyOf") {
    const count = arrayField(condition, "conditions").length;
    const summary = count > 0 ? `anyOf (${count} conditions)` : "anyOf";
    return [surface, summary].filter(Boolean).join(" ");
  }
  if (kind === "ui_changed") {
    const baseline = stringField(condition, "snapshotId") ?? stringField(args, "snapshotId");
    return [
      "UI change",
      stringField(condition, "role"),
      stringField(condition, "ref"),
      baseline === undefined ? "" : `since ${baseline}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  return [
    surface,
    kind,
    stringField(condition, "role"),
    queryCallLabel(stringField(condition, "text"), stringField(condition, "matchMode")),
    withinLabel(condition),
  ]
    .filter(Boolean)
    .join(" ");
};

const waitActionLabel = (action: Evidence | undefined): string => {
  const condition = recordField(action, "condition");
  if (condition !== undefined) {
    return `wait ${waitCallLabel(action, condition)}`;
  }
  const elapsed = numberField(action, "elapsedMs");
  let label = "wait";
  if (action?.["timedOut"] === true) {
    label = "wait timed out";
  } else if (action?.["matched"] === true) {
    const index = numberField(action, "matchedIndex");
    label = index === undefined ? "wait matched" : `wait matched #${index}`;
  } else if (action?.["matched"] === false) {
    label = "wait not matched";
  }
  return elapsed === undefined ? label : `${label} · ${elapsed} ms`;
};

const isPageWaitInput = (action: Evidence | undefined): action is Evidence =>
  action !== undefined &&
  action["status"] === undefined &&
  action["matched"] === undefined &&
  action["timedOut"] === undefined &&
  numberField(action, "elapsedMs") === undefined;

const pageWaitInputLabel = (action: Evidence): string => {
  const target = pageControlLabel(recordField(action, "target"));
  const text = stringField(action, "text");
  const url = stringField(action, "url");
  const state = stringField(action, "state");
  return [
    "page_wait",
    target,
    text === undefined ? "" : `text:${JSON.stringify(clipLiteralInline(text, 48))}`,
    url === undefined ? "" : `url:${JSON.stringify(clipLiteralInline(url, 48))}`,
    state === undefined ? "" : `state:${state}`,
  ]
    .filter(Boolean)
    .join(" ");
};

const richActionLabel = (type: string, action: Evidence | undefined): string => {
  if (type === "page_wait") {
    if (isPageWaitInput(action)) {
      return pageWaitInputLabel(action);
    }
    return `page_${waitActionLabel(action)}`;
  }
  if (type === "wait") {
    return waitActionLabel(action);
  }
  if (type === "set_selected_range") {
    return [type, rangeLabel(recordField(action, "selectedRange") ?? action)]
      .filter(Boolean)
      .join(" ");
  }
  if (type === "select_rows") {
    return selectRowsLabel(action);
  }
  if (type === "set_disclosing") {
    const disclosing = booleanField(action, "disclosing");
    return disclosing === undefined ? type : `${type} ${disclosing ? "expand" : "collapse"}`;
  }
  return dataActionLabel(type, action);
};

export const actionLabel = (
  action: Evidence | undefined,
  pathKey: "path" | "matchedPath",
): string | undefined => {
  const type = stringField(action, "type");
  if (type === undefined) {
    return undefined;
  }
  if (type === "page_read" && action !== undefined) {
    return [pageReadLabel(action, undefined), pageLabel(action)].filter(Boolean).join(" ");
  }
  if (type !== "select_menu") {
    const label = [richActionLabel(type, action), verification(action)].filter(Boolean).join(" ");
    const context =
      pathKey === "path" && !(type === "page_wait" && isPageWaitInput(action))
        ? actionContext(action)
        : "";
    return [label, context].filter(Boolean).join(" ");
  }
  const path = arrayField(action, pathKey)
    .filter((segment) => typeof segment === "string")
    .join(" › ");
  return [type, path, verification(action)].filter(Boolean).join(" ");
};

const callOperation = (args: Evidence | undefined, action: Evidence | undefined): string => {
  const batch = arrayField(args, "actions");
  const [first] = batch;
  if (batch.length === 1 && isObject(first)) {
    return actionLabel(first, "path") ?? "";
  }
  const condition = recordField(args, "condition");
  if (condition !== undefined) {
    return waitCallLabel(args, condition);
  }
  const operation = actionLabel(action, "path");
  if (operation !== undefined) {
    return operation;
  }
  if (batch.length > 0) {
    return batchLabel(batch);
  }
  return [args?.["includeBrowserTabs"] === true ? "browser tabs" : "", observeOperation(args)]
    .filter(Boolean)
    .join(" ");
};

const menubarCallLabel = (args: Evidence | undefined): string => {
  const app = clipInline(
    stringField(args, "appName") ?? stringField(args, "bundleId") ?? stringField(args, "app") ?? "",
    42,
  );
  const pid = numberField(args, "pid");
  return [menubarSurface.call, app, pid === undefined ? "" : `PID ${pid}`]
    .filter(Boolean)
    .join(" · ");
};

const callTarget = (args: Evidence | undefined, action: Evidence | undefined): string => {
  const scope = stringField(args, "scope");
  const target = scope === "menubar" ? menubarCallLabel(args) : targetLabel(args);
  return target !== "" || action?.["type"] === "window_tile" ? target : targetLabel(action);
};

const stripTargetPrefix = (
  operation: string,
  target: string,
  scope: string | undefined,
): string => {
  if (target === "") {
    return operation;
  }
  if (operation === target) {
    return "";
  }
  if (operation.startsWith(`${target} · `)) {
    return operation.slice(target.length + 3);
  }
  if (operation.endsWith(` ${target}`)) {
    return operation.slice(0, -(target.length + 1));
  }
  let surface: { call: string; singular: string; plural: string } | undefined;
  if (scope === "menubar") {
    surface = menubarSurface;
  } else if (scope === "display") {
    surface = displaySurface;
  }
  if (surface !== undefined) {
    if (operation === surface.call) {
      return "";
    }
    if (operation.startsWith(`${surface.call} `)) {
      return operation.slice(surface.call.length + 1);
    }
  }
  return operation;
};

export const formatCall = (
  name: string,
  args: Evidence | undefined,
  theme: Theme,
  expanded: boolean,
): string => {
  const action = recordField(args, "action");
  const scope = stringField(args, "scope");
  const targetText = callTarget(args, action);
  const duration = name === "macuse_record_start" ? numberField(args, "maxDurationSec") : undefined;
  const rawOperation =
    duration === undefined
      ? [callOperation(args, action), captureLabel(args)].filter(Boolean).join(" · ")
      : `up to ${duration}s`;
  const operation = stripTargetPrefix(rawOperation, targetText, scope);
  return [
    theme.fg("toolTitle", theme.bold(name)),
    targetText === "" ? "" : theme.fg("accent", targetText),
    operation === "" ? "" : theme.fg("muted", clipInline(operation, expanded ? 400 : 128)),
    ...callBadges(args, theme),
  ]
    .filter(Boolean)
    .join(" ");
};
