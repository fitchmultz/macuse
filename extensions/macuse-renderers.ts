import { Spacer, Text, type Component } from "@earendil-works/pi-tui";
import type {
  AgentToolResult,
  Theme,
  ToolRenderResultOptions,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { ToolSpec } from "../lib/tools.mjs";
import { isUnknownArray } from "../lib/guards.mjs";
import {
  addPreviewText,
  arrayField,
  batchLabel,
  booleanField,
  browserTabCountTag,
  browserTabLines,
  browserTarget,
  callNote,
  captureLabel,
  clipInline,
  clipLiteralInline,
  countImageBlocks,
  dataActionLabel,
  dragLabel,
  extractMacuseMeta,
  extractTextBlocks,
  findTextLabel,
  isOcrCondition,
  isRecord,
  numberField,
  ocrReceipt,
  pageControlLabel,
  pageLabel,
  pageReadLabel,
  pageStepMetadata,
  rangeLabel,
  readRowsLabel,
  recordField,
  requestsOcr,
  resetContainer,
  verification,
  rowContext,
  sanitizeInlineText,
  selectorLabel,
  stringField,
  styleOutputBlocks,
  type RenderContext,
  withinLabel,
} from "./macuse-render-utils.ts";

type Evidence = Record<string, unknown>;
const previewLines = 6;

const targetLabel = (target: Evidence | undefined): string => {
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
  const count =
    numberField(action, "selectedCount") ??
    (Array.isArray(action?.rowRefs) ? action.rowRefs.length : undefined);
  return count === undefined
    ? "select_rows"
    : `select_rows (${count} ${count === 1 ? "row" : "rows"})`;
};

const actionContext = (action: Evidence | undefined): string => {
  if (action === undefined) {
    return "";
  }
  if (action.type === "drag") {
    return dragLabel(action);
  }
  const ref = recordField(action, "ref");
  if (ref?.ocr !== undefined) {
    return selectorLabel(ref);
  }
  const scope = withinLabel(ref);
  const target = stringField(action, "ref") ?? selectorLabel(ref);
  switch (action.type) {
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
  if (action.type !== "read_rows" && action.type !== "select_rows") {
    return [target, scope].filter(Boolean).join(" ");
  }
  return rowContext(action, target, scope);
};

const waitActionLabel = (action: Evidence | undefined): string => {
  const condition = recordField(action, "condition");
  if (condition !== undefined) {
    return `wait ${waitCallLabel(action, condition)}`;
  }
  const elapsed = numberField(action, "elapsedMs");
  let label = "wait";
  if (action?.timedOut === true) {
    label = "wait timed out";
  } else if (action?.matched === true) {
    const index = numberField(action, "matchedIndex");
    label = index === undefined ? "wait matched" : `wait matched #${index}`;
  } else if (action?.matched === false) {
    label = "wait not matched";
  }
  return elapsed === undefined ? label : `${label} · ${elapsed} ms`;
};

const isPageWaitInput = (action: Evidence | undefined): action is Evidence =>
  action !== undefined &&
  action.status === undefined &&
  action.matched === undefined &&
  action.timedOut === undefined &&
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

const actionLabel = (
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

const menubarSurface = {
  call: "menu bar",
  singular: "menu bar element",
  plural: "menu bar elements",
};
const displaySurface = { call: "display", singular: "display element", plural: "display elements" };
const surfaceLabels: Record<string, { call: string; singular: string; plural: string }> = {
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

const observeOperation = (args: Evidence | undefined): string => {
  const filter = observeFilterLabel(args);
  if (stringField(args, "diffFromSnapshotId") !== undefined) {
    return filter === "" ? "AX diff" : `AX diff ${filter}`;
  }
  const textSlice = textRangeCallLabel(args);
  if (textSlice !== undefined) {
    return filter !== "" && args?.includeAx !== false ? `${textSlice} ${filter}` : textSlice;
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

const waitCallLabel = (args: Evidence | undefined, condition: Evidence): string => {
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

const callOperation = (args: Evidence | undefined, action: Evidence | undefined): string => {
  const batch = arrayField(args, "actions");
  const [first] = batch;
  if (batch.length === 1 && isRecord(first)) {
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
  return [args?.includeBrowserTabs === true ? "browser tabs" : "", observeOperation(args)]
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
  return target !== "" || action?.type === "window_tile" ? target : targetLabel(action);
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

const formatCall = (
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

const truncationTag = (source: Evidence | undefined): string => {
  if (booleanField(source, "truncated") !== true) {
    return "";
  }
  const reasons = arrayField(source, "truncatedReasons")
    .filter((reason): reason is string => typeof reason === "string")
    .map((reason) => sanitizeInlineText(reason))
    .filter(Boolean);
  return reasons.length > 0 ? `[truncated: ${reasons.join(", ")}]` : "[truncated]";
};

const matchedConditionLabel = (meta: Evidence): string => {
  const matchedIndex = numberField(meta, "matchedIndex");
  if (matchedIndex === undefined) {
    return "✓ condition met";
  }
  const condition = recordField(meta, "matchedCondition");
  const kind = stringField(condition, "kind");
  const target = isOcrCondition(condition) ? ` ${clipInline(selectorLabel(condition), 128)}` : "";
  return kind === undefined
    ? `✓ condition met · matched #${matchedIndex}`
    : `✓ condition met · matched #${matchedIndex} (${kind})${target}`;
};

const failureLabel = (meta: Evidence, notDispatched: boolean): string => {
  if (meta.dispatched === true) {
    return "✗ failed after action was dispatched";
  }
  const first = arrayField(meta, "steps")[0];
  const started =
    (numberField(meta, "completedCount") ?? 0) > 0 || (isRecord(first) && first.timedOut === true);
  return notDispatched && !started ? "✗ refused (not dispatched)" : "✗ failed";
};

const resultStatus = (meta: Evidence, theme: Theme, isError: boolean): string => {
  const outcome = stringField(meta, "outcome");
  if (outcome === "unknown") {
    return theme.fg("warning", "? unknown outcome");
  }
  const notDispatched =
    outcome === "not_dispatched" ||
    (meta.dispatched === false && meta.completedCount === undefined);
  if (isError || notDispatched) {
    return theme.fg("error", failureLabel(meta, notDispatched));
  }
  if (booleanField(meta, "matched") === false) {
    const tag = truncationTag(recordField(meta, "observation"));
    return theme.fg("warning", tag === "" ? "Condition not met" : `Condition not met ${tag}`);
  }
  return theme.fg(
    "success",
    booleanField(meta, "matched") === true ? matchedConditionLabel(meta) : "✓ completed",
  );
};

const screenshotSummary = (meta: Evidence, imageCount: number): string => {
  const screenshot = recordField(meta, "screenshot");
  if (imageCount === 0) {
    return "";
  }
  const width = numberField(screenshot, "width");
  const height = numberField(screenshot, "height");
  return width === undefined || height === undefined
    ? `${imageCount} screenshot${imageCount === 1 ? "" : "s"}`
    : `screenshot ${width}×${height}`;
};

const mediaSummary = (meta: Evidence, imageCount: number): string[] => {
  const image = screenshotSummary(meta, imageCount);
  const ocr =
    meta.ocr ?? recordField(meta, "observation")?.ocr ?? recordField(meta, "screenshot")?.ocr;
  const savedPath = stringField(recordField(meta, "savedImage"), "path");
  return [
    image === "" ? "" : `[${image}]`,
    ocrReceipt(meta),
    Array.isArray(ocr) ? `[OCR: ${ocr.length} line${ocr.length === 1 ? "" : "s"}]` : "",
    savedPath === undefined ? "" : `saved: ${clipInline(savedPath, 48)}`,
  ].filter(Boolean);
};

const surfaceSummary = ({ scope, elements }: Evidence): string => {
  if (typeof scope !== "string" || !Array.isArray(elements)) {
    return "";
  }
  const label = surfaceLabels[scope];
  if (label === undefined) {
    return "";
  }
  const items = elements.filter(isRecord);
  const count = `${items.length} ${items.length === 1 ? label.singular : label.plural}`;
  if (scope === "dock" || scope === "notifications" || scope === "menubar" || scope === "display") {
    return count;
  }
  const owners = [...new Set(items.map(targetLabel).filter(Boolean))];
  const owner = owners.length > 1 ? `${owners.length} owners` : owners[0];
  return owner === undefined ? count : `${count} · ${owner}`;
};

const browserSummary = (window: Evidence | undefined): string => {
  const browser = recordField(window, "browser");
  if (browser === undefined) {
    return "";
  }
  const url = clipInline(stringField(browser, "url") ?? "", 72);
  return [url, browserTabCountTag(browser)].filter(Boolean).join(" ");
};

const textSliceSummary = (meta: Evidence): string => {
  const slice = recordField(meta, "textSlice");
  const range = recordField(slice, "range");
  const loc = numberField(range, "location");
  const len = numberField(range, "length");
  if (loc === undefined || len === undefined) {
    return "";
  }
  const chars = numberField(slice, "characterCount");
  return `[slice ${loc}..${loc + len}${chars === undefined ? "" : ` / ${chars} chars`}]`;
};

const focusBadge = (meta: Evidence, theme: Theme): string => {
  const badges = [];
  if (meta.focusChanged === true) {
    badges.push(meta.userFocusChanged === false ? "[background focus changed]" : "[focus changed]");
  }
  if (meta.browserTabChanged === true) {
    badges.push("[tab changed]");
  }
  if (meta.browserFocusChanged === true) {
    badges.push("[browser focus changed]");
  }
  return badges.length === 0 ? "" : theme.fg("warning", badges.join(" "));
};

const headerBadges = (meta: Evidence, theme: Theme): string[] => {
  const settle = stringField(recordField(meta, "settle"), "reason");
  const truncated = booleanField(meta, "matched") === undefined ? truncationTag(meta) : "";
  return [
    focusBadge(meta, theme),
    truncated === "" ? "" : theme.fg("warning", truncated),
    settle === "deadline" || settle === "timer_only"
      ? theme.fg("muted", `[settle: ${settle}]`)
      : "",
  ];
};

const observationElements = (meta: Evidence): unknown[] | undefined => {
  const direct = meta.elements;
  if (isUnknownArray(direct)) {
    return direct;
  }
  const nested = recordField(meta, "observation")?.elements;
  return isUnknownArray(nested) ? nested : undefined;
};

const ownerLabel = (window: Evidence | undefined): string => {
  if (window === undefined) {
    return "";
  }
  const app = clipInline(
    stringField(window, "appName") ?? stringField(window, "bundleId") ?? "",
    42,
  );
  const pid = numberField(window, "pid");
  return [app, pid === undefined ? "" : `PID ${pid}`].filter(Boolean).join(" · ");
};

const surfaceTargetLabel = (
  scope: string,
  meta: Evidence,
  window: Evidence | undefined,
  displayId: number | undefined,
): string => {
  if (scope === "menubar") {
    const elements = observationElements(meta);
    const target =
      elements === undefined ? menubarSurface.call : surfaceSummary({ scope: "menubar", elements });
    return [target, ownerLabel(window)].filter(Boolean).join(" · ");
  }
  if (scope === "display") {
    const elements = observationElements(meta);
    if (elements !== undefined) {
      return surfaceSummary({ scope: "display", elements });
    }
    return displayId === undefined ? displaySurface.call : `${displaySurface.call} #${displayId}`;
  }
  const label = surfaceLabels[scope];
  if (label === undefined) {
    return "";
  }
  const elements = observationElements(meta);
  const summary = elements === undefined ? "" : surfaceSummary({ scope, elements });
  return summary === "" ? label.call : summary;
};

const resultScope = (meta: Evidence, args: Evidence | undefined, id?: number): string | undefined =>
  stringField(meta, "scope") ??
  stringField(recordField(meta, "observation"), "scope") ??
  stringField(args, "scope") ??
  (id === undefined ? undefined : "display");

const resultTarget = (
  meta: Evidence,
  args: Evidence | undefined,
): { window: Evidence | undefined; target: string } => {
  const observation = recordField(meta, "observation");
  const window = recordField(meta, "window") ?? recordField(observation, "window");
  const displayId =
    numberField(meta, "displayId") ??
    numberField(observation, "displayId") ??
    numberField(args, "displayId");
  const scope = resultScope(meta, args, displayId);
  let target = scope === undefined ? "" : surfaceTargetLabel(scope, meta, window, displayId);
  if (target === "") {
    target = window === undefined ? surfaceSummary(meta) : targetLabel(window);
  }
  return { window, target };
};

const resultHeader = (
  meta: Evidence,
  theme: Theme,
  context: RenderContext,
  imageCount: number,
): string => {
  const args = isRecord(context.args) ? context.args : undefined;
  const { window, target } = resultTarget(meta, args);
  const tab = browserTarget(meta);
  const browser = browserSummary(window);
  const slice = textSliceSummary(meta);
  return [
    resultStatus(meta, theme, context.isError),
    target === "" ? "" : theme.fg("accent", target),
    tab === "" ? "" : theme.fg("accent", tab),
    ...headerBadges(meta, theme),
    browser === "" ? "" : theme.fg("muted", browser),
    slice === "" ? "" : theme.fg("muted", slice),
    ...mediaSummary(meta, imageCount).map((part) => theme.fg("muted", part)),
  ]
    .filter(Boolean)
    .join(" ");
};

const stepTarget = (step: Evidence, input: Evidence | undefined, batch: boolean): string => {
  if (step.type !== "wait") {
    return batch ? actionContext(input) : "";
  }
  const condition = recordField(input, "condition");
  const index = numberField(step, "matchedIndex");
  const branch = index === undefined ? undefined : arrayField(condition, "conditions")[index];
  if (isRecord(branch) && isOcrCondition(branch)) {
    return waitCallLabel(input, branch);
  }
  if (!batch || condition === undefined) {
    return "";
  }
  return isOcrCondition(condition) ? waitCallLabel(input, condition) : withinLabel(condition);
};

const stepLine = (step: Evidence, theme: Theme, expanded: boolean, label: string): string => {
  const status = stringField(step, "status") ?? "status unavailable";
  const colors = { ok: "success", unknown: "warning" } as const;
  const color = status === "ok" || status === "unknown" ? colors[status] : "error";
  const error = stringField(recordField(step, "error"), "message");
  const receipt = ocrReceipt(step);
  return [
    theme.fg("toolTitle", clipInline(label, expanded ? 200 : 128)),
    theme.fg(color, clipInline(status, 24)),
    receipt === "" ? "" : theme.fg("muted", receipt),
    focusBadge(step, theme),
    error === undefined ? "" : theme.fg("error", clipInline(error, expanded ? 200 : 72)),
  ]
    .filter(Boolean)
    .join(" ");
};

const stepLabel = (step: Evidence, input: Evidence | undefined): string => {
  switch (step.type) {
    case "page_read":
      return pageReadLabel(step, input);
    case "read_rows":
      return readRowsLabel(step, input);
    case "find_text":
      return findTextLabel(step, input);
    default:
      return actionLabel(step, "matchedPath") ?? "action";
  }
};

const stepPreview = (
  steps: Evidence[],
  theme: Theme,
  expanded: boolean,
  args: unknown,
): { text: string; omitted: number } => {
  const visible = expanded ? steps : steps.slice(-previewLines);
  const omitted = steps.length - visible.length;
  const request = isRecord(args) ? args : undefined;
  const batch = arrayField(request, "actions");
  const text = visible
    .map((step, index) => {
      const action = batch[omitted + index] ?? recordField(request, "action");
      const input = isRecord(action) ? action : undefined;
      const target = stepTarget(step, input, batch.length > 1);
      const label = stepLabel(step, input);
      return stepLine(step, theme, expanded, [label, target].filter(Boolean).join(" "));
    })
    .join("\n");
  return { text, omitted };
};

const surfaceRoleTag = (entry: Evidence): string => {
  const role = stringField(entry, "role");
  if (role !== "AXSheet" && role !== "AXPopover") {
    return "";
  }
  const kind = role === "AXSheet" ? "sheet" : "popover";
  const parentId = numberField(entry, "parentWindowId");
  return parentId === undefined ? `[${kind}]` : `[${kind} of #${parentId}]`;
};

const visibilityTags = (entry: Evidence): string[] => [
  entry.visibility === "minimized" ? "[minimized]" : "",
  entry.visibility === "app_hidden" ? "[hidden]" : "",
  entry.visibility === "off_space" ? "[off-Space]" : "",
  entry.isFullScreen === true ? "[full-screen]" : "",
  entry.axAccessible === false ? "[CG-only]" : "",
];

const countLabel = (count: number, plural: string): string =>
  `${count} ${count === 1 ? plural.replace(/s$/u, "") : plural}`;

const listLines = (meta: Evidence): string[] => {
  const groups = ["browsers", "windows", "apps", "displays"].flatMap((key) => {
    const entries = meta[key];
    return Array.isArray(entries) ? [{ key, entries: entries.filter(isRecord) }] : [];
  });
  const counts = groups.map(({ key, entries }) => countLabel(entries.length, key)).join(" · ");
  const lines = groups.flatMap(({ key, entries }) =>
    entries.flatMap((entry) => {
      if (key === "browsers") {
        const browser = clipInline(stringField(entry, "browser") ?? "", 42);
        return [
          [browser, browserTarget(entry)].filter(Boolean).join(" · "),
          ...browserTabLines(entry),
        ];
      }
      const browser = recordField(entry, "browser");
      const name = clipInline(stringField(entry, "name") ?? stringField(entry, "title") ?? "", 56);
      const tags = key === "windows" ? visibilityTags(entry) : [];
      const prefix = [targetLabel(entry), surfaceRoleTag(entry), ...tags].filter(Boolean).join(" ");
      const header = [prefix, name].filter(Boolean).join(" — ");
      const incomplete = browser?.truncated === true ? browserTabCountTag(browser) : "";
      return [[header, incomplete].filter(Boolean).join(" "), ...browserTabLines(browser)];
    }),
  );
  return counts === "" ? lines : [counts, ...lines];
};

const evidenceFooter = (block: string, name: string): Evidence | undefined => {
  if (!block.startsWith("{")) {
    return undefined;
  }
  try {
    const data: unknown = JSON.parse(block);
    return isRecord(data) && data.tool === name && typeof data.isError === "boolean"
      ? data
      : undefined;
  } catch {
    return undefined;
  }
};

// Native footers are compact JSON. Only the expanded card needs the evidence tree.
const isFooter = (block: string, name: string): boolean =>
  block.startsWith("{") &&
  block.endsWith("}") &&
  block.includes(`"tool":"${name}"`) &&
  (block.includes('"isError":false') || block.includes('"isError":true'));

const compactDiff = (record: Evidence): Evidence => {
  const diff = recordField(record, "diff");
  return diff === undefined
    ? record
    : {
        ...record,
        diff: {
          fromSnapshotId: diff.fromSnapshotId,
          baselineTruncated: diff.baselineTruncated,
          ...(diff.additionsUnknown === true ? { additionsUnknown: true } : {}),
          ...(diff.removalsUnknown === true ? { removalsUnknown: true } : {}),
        },
      };
};

const expandedFooter = (evidence: Evidence): string => {
  const preview = { ...compactDiff(evidence) };
  const matched = recordField(evidence, "matchedCondition");
  const within = recordField(matched, "within");
  if (within !== undefined) {
    preview.matchedCondition = { ...matched, within: selectorLabel(within) };
  } else if (matched !== undefined && isOcrCondition(matched)) {
    preview.matchedCondition = waitCallLabel(undefined, matched);
  }
  if (Array.isArray(evidence.steps)) {
    preview.steps = evidence.steps.map((step: unknown) => {
      if (!isRecord(step)) {
        return step;
      }
      if (stringField(step, "type")?.startsWith("page_") === true) {
        return pageStepMetadata(step);
      }
      if (step.type === "read_text" || step.type === "read_value" || step.type === "find_text") {
        const { text: _text, value: _value, ranges: _ranges, ...metadata } = step;
        return metadata;
      }
      if (step.type !== "read_rows") {
        return step;
      }
      const { rows: _rows, columns: _columns, ...metadata } = step;
      return metadata;
    });
  }
  for (const key of ["observationAfter", "observation"]) {
    const observation = recordField(evidence, key);
    if (observation !== undefined) {
      preview[key] = compactDiff(observation);
    }
  }
  return JSON.stringify(preview, null, 2);
};

const clipboardSummary = (meta: Evidence | undefined, args: unknown): string | undefined => {
  if (meta?.scope === "clipboard") {
    const format = stringField(meta, "format") ?? "read";
    const uti = format === "uti" ? stringField(meta, "uti") : undefined;
    const path = stringField(recordField(meta, "artifact"), "path");
    return [
      `Clipboard · ${clipInline(uti ?? format, 48)}`,
      path === undefined ? "" : `saved: ${clipInline(path, 48)}`,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (isRecord(args) && args.scope === "clipboard") {
    return observeOperation(args);
  }
  return undefined;
};

const recordingCard = (meta: Evidence): string[] => {
  if (meta.sessionId === undefined) {
    return ["No workflow recording in this helper session."];
  }
  const rawState = stringField(meta, "state");
  let state = "Recording stopped";
  if (rawState === "stopping") {
    state = "Recording stopping";
  } else if (meta.active === true || rawState === "recording") {
    state = "Recording active";
  }
  const counts = [
    { key: "stepCount", label: "steps" },
    { key: "eventCount", label: "events" },
    { key: "redactedCount", label: "redacted" },
  ].flatMap(({ key, label }) => {
    const count = numberField(meta, key);
    return count === undefined ? [] : [countLabel(count, label)];
  });
  const directory = stringField(meta, "directory");
  const paths = ["stepsPath", "eventsPath", "sessionPath"].flatMap((key) => {
    const path = stringField(meta, key);
    if (path === undefined) {
      return [];
    }
    return [directory === undefined ? path : path.replace(`${directory}/`, "")];
  });
  const elapsed = numberField(meta, "elapsedMs");
  const reason = stringField(meta, "stopReason");
  const steps = arrayField(meta, "stepsPreview");
  const kinds = steps
    .slice(0, 5)
    .filter(isRecord)
    .map((step) => stringField(step, "kind"))
    .filter(Boolean)
    .join(" → ");
  return [
    [state, ...counts, elapsed === undefined ? "" : `${elapsed} ms`].filter(Boolean).join(" · "),
    reason === undefined ? "" : `Stop reason: ${clipInline(reason, 64)}`,
    directory ?? "",
    paths.join(" · "),
    kinds === ""
      ? ""
      : `Step preview: ${kinds}${steps.length > 5 || meta.previewTruncated === true ? " → …" : ""}`,
  ].filter(Boolean);
};

const collapsedResult = (
  details: unknown,
  name: string,
  { expanded, isError, args }: { expanded: boolean; isError: boolean; args: unknown },
): string[] | undefined => {
  if (expanded || isError) {
    return;
  }
  const meta = extractMacuseMeta(details);
  if (name.startsWith("macuse_record_") && meta !== undefined) {
    return recordingCard(meta);
  }
  const clipboard = clipboardSummary(meta, args);
  return clipboard === undefined ? undefined : [clipboard];
};

const resultText = (
  result: AgentToolResult<unknown>,
  name: string,
  options: { expanded: boolean; isError: boolean; args: unknown },
): string[] => {
  const collapsed = collapsedResult(result.details, name, options);
  if (collapsed !== undefined) {
    return collapsed;
  }
  const blocks = extractTextBlocks(result.content);
  for (const index of [blocks.length - 1, blocks.length - 2]) {
    const block = blocks[index];
    if (block === undefined) {
      continue;
    }
    if (!options.expanded) {
      if (isFooter(block, name)) {
        blocks.splice(index, 1);
        break;
      }
      continue;
    }
    const evidence = evidenceFooter(block, name);
    if (evidence !== undefined) {
      blocks[index] = expandedFooter(evidence);
      break;
    }
  }
  if (!options.expanded && isRecord(options.args) && requestsOcr(options.args)) {
    return blocks.filter((block) => !block.startsWith("OCR:\n"));
  }
  return blocks;
};

const missingError = (
  meta: Evidence | undefined,
  blocks: string[],
  steps: Evidence[],
): string | undefined => {
  const message = stringField(recordField(meta, "error"), "message");
  if (
    message !== undefined &&
    !blocks.includes(message) &&
    !steps.some((step) => stringField(recordField(step, "error"), "message") === message)
  ) {
    return message;
  }
  return undefined;
};

const listHint = (meta: Evidence): string => {
  const hint = stringField(meta, "browserSetupHint");
  const unavailable = arrayField(meta, "unavailable").length;
  return [
    hint === undefined || hint.trim() === "" ? "" : clipInline(hint, 120),
    unavailable === 0 ? "" : `${unavailable} unavailable target${unavailable === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" · ");
};

export const renderersForTool = (name: ToolSpec["name"]): ToolRenderers => ({
  renderCall(args: unknown, theme: Theme, context: RenderContext): Component {
    const component = resetContainer(context.lastComponent);
    const input = isRecord(args) ? args : undefined;
    component.addChild(new Text(formatCall(name, input, theme, context.expanded), 0, 0));
    const note = callNote(input, context.expanded, name);
    if (note !== undefined && note.trim() !== "") {
      component.addChild(
        new Text(theme.fg("muted", `note: ${clipInline(note, context.expanded ? 200 : 64)}`), 0, 0),
      );
    }
    return component;
  },

  renderResult(
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: RenderContext,
  ): Component {
    const component = resetContainer(context.lastComponent);
    const meta = extractMacuseMeta(result.details);
    const imageCount = countImageBlocks(result.content);
    const steps = arrayField(meta, "steps").filter(isRecord);
    const preview = { expanded: options.expanded, maxVisualLines: previewLines, theme, context };
    component.addChild(new Spacer(1));
    if (meta !== undefined && (!name.startsWith("macuse_record_") || context.isError)) {
      component.addChild(new Text(resultHeader(meta, theme, context, imageCount), 0, 0));
      if (steps.length > 0) {
        const { text, omitted } = stepPreview(steps, theme, options.expanded, context.args);
        addPreviewText(component, text, {
          ...preview,
          omitted,
          keep: "end",
        });
      }
    }
    const blocks = resultText(result, name, {
      expanded: options.expanded,
      isError: context.isError,
      args: context.args,
    });
    const error = missingError(meta, blocks, steps);
    if (error !== undefined) {
      blocks.unshift(error);
    }
    if (meta !== undefined && name === "macuse_list") {
      blocks.unshift(...listLines(meta));
    }
    const { text, omitted } = styleOutputBlocks(blocks, theme, context.isError, preview);
    if (text !== "") {
      addPreviewText(component, text, { ...preview, omitted });
    } else if (meta === undefined) {
      component.addChild(
        new Text(theme.fg("muted", options.isPartial ? "Running…" : "(no output)"), 0, 0),
      );
    }
    if (!options.expanded && meta !== undefined && name === "macuse_list") {
      const hint = listHint(meta);
      if (hint !== "") {
        component.addChild(new Text(theme.fg("muted", hint), 0, 0));
      }
    }
    return component;
  },
});
