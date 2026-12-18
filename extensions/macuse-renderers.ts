import { Spacer, Text, type Component } from "@earendil-works/pi-tui";
import type {
  AgentToolResult,
  Theme,
  ToolRenderResultOptions,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { ToolSpec } from "../lib/tools.mjs";
import {
  addPreviewText,
  arrayField,
  booleanField,
  clipInline,
  clipLiteralInline,
  countImageBlocks,
  dragLabel,
  extractMacuseMeta,
  extractTextBlocks,
  isOcrCondition,
  isRecord,
  numberField,
  ocrReceipt,
  recordField,
  resetContainer,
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
  const mode = stringField(target, "windowTitleMatchMode") ?? "exact";
  const displayId = numberField(target, "displayId");
  return [
    clipInline(app ?? "", 42),
    pid === undefined ? "" : `PID ${pid}`,
    windowId === undefined ? "" : `window #${windowId}`,
    title === undefined ? "" : `window ${mode}:${JSON.stringify(clipLiteralInline(title, 42))}`,
    displayId === undefined ? "" : `display #${displayId}`,
  ]
    .filter(Boolean)
    .join(" · ");
};

const callBadges = (args: Evidence | undefined, theme: Theme): string[] =>
  booleanField(args, "restart") === true ? [theme.fg("warning", "[restart helper]")] : [];

const selectedRangeLabel = (action: Evidence | undefined): string => {
  const range = recordField(action, "selectedRange") ?? action;
  const loc = numberField(range, "location");
  const len = numberField(range, "length");
  return loc !== undefined && len !== undefined
    ? `set_selected_range ${loc}..${loc + len}`
    : "set_selected_range";
};

const selectRowsLabel = (action: Evidence | undefined): string => {
  const count =
    numberField(action, "selectedCount") ??
    (Array.isArray(action?.rowRefs) ? action.rowRefs.length : undefined);
  return count === undefined
    ? "select_rows"
    : `select_rows (${count} ${count === 1 ? "row" : "rows"})`;
};

const readRowsLabel = (action: Evidence | undefined): string => {
  const total = numberField(action, "rowCount");
  if (total === undefined || !Array.isArray(action?.rows)) {
    return "read_rows";
  }
  const columns = Array.isArray(action.columns) ? action.columns.length : undefined;
  const width = columns === undefined ? "" : `, ${columns} column${columns === 1 ? "" : "s"}`;
  return `read_rows (${action.rows.length} of ${total} row${total === 1 ? "" : "s"}${width})`;
};

const rowSelectionLabel = (rows: unknown[]): string => {
  const shown: Evidence[] = [];
  for (const row of rows) {
    if (isRecord(row) && (shown.length === 0 || row.index !== undefined)) {
      shown.push(row);
    }
    if (shown.length === 2) {
      break;
    }
  }
  if (shown.length === 0) {
    return "";
  }
  const labels = shown.map((row) => {
    const index = numberField(row, "index");
    const guard = selectorLabel(row);
    return index === undefined ? guard : [`index ${index}`, guard].filter(Boolean).join(" ");
  });
  const others = rows.length > shown.length ? ` +${rows.length - shown.length}` : "";
  return `${labels.join(", ")}${others}`;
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
  if (action.type !== "read_rows" && action.type !== "select_rows") {
    return scope === "" ? "" : `${selectorLabel(ref)} ${scope}`;
  }
  const target = stringField(action, "ref") ?? selectorLabel(ref);
  return rowContext(action, target, scope);
};

const rowContext = (action: Evidence, target: string, scope: string): string => {
  if (action.type === "read_rows") {
    const start = numberField(action, "start");
    const count = numberField(action, "count");
    return [
      target,
      scope,
      start === undefined ? "" : `start ${start}`,
      count === undefined ? "" : `count ${count}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  const row = rowSelectionLabel(arrayField(action, "rowRefs"));
  return [row, target === "" ? "" : `on ${target}`, scope].filter(Boolean).join(" ");
};

const waitActionLabel = (action: Evidence | undefined): string => {
  const condition = recordField(action, "condition");
  if (condition !== undefined) {
    return `wait ${waitCallLabel(action, condition, true)}`;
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

const richActionLabel = (type: string, action: Evidence | undefined): string => {
  if (type === "wait") {
    return waitActionLabel(action);
  }
  if (type === "read_text") {
    const text = stringField(action, "text");
    return text === undefined
      ? [type, stringField(action, "ref")].filter(Boolean).join(" ")
      : `${type} (${text.length} chars)`;
  }
  if (type === "set_selected_range") {
    return selectedRangeLabel(action);
  }
  if (type === "select_rows") {
    return selectRowsLabel(action);
  }
  if (type === "read_rows") {
    return readRowsLabel(action);
  }
  if (type === "set_disclosing") {
    const disclosing = booleanField(action, "disclosing");
    return disclosing === undefined ? type : `${type} ${disclosing ? "expand" : "collapse"}`;
  }
  return type;
};

const actionLabel = (
  action: Evidence | undefined,
  pathKey: "path" | "matchedPath",
): string | undefined => {
  const type = stringField(action, "type");
  if (type === undefined) {
    return undefined;
  }
  if (type !== "select_menu") {
    const label = richActionLabel(type, action);
    return pathKey === "path" ? [label, actionContext(action)].filter(Boolean).join(" ") : label;
  }
  const path = arrayField(action, pathKey)
    .filter((segment) => typeof segment === "string")
    .join(" › ");
  return path === "" ? type : `${type} ${path}`;
};

const surfaceLabels: Record<string, { call: string; singular: string; plural: string }> = {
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
  const loc = numberField(range, "location");
  const len = numberField(range, "length");
  const slice = loc !== undefined && len !== undefined ? `${loc}..${loc + len}` : "slice";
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
    return `clipboard · ${stringField(recordField(args, "clipboard"), "format") ?? "read"}`;
  }
  return [surfaceCallLabel(args), filter].filter(Boolean).join(" ");
};

const waitCallLabel = (args: Evidence | undefined, condition: Evidence, step = false): string => {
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
    step ? "" : queryCallLabel(stringField(condition, "text"), stringField(condition, "matchMode")),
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
  return batch.length > 0 ? `${batch.length} actions` : observeOperation(args);
};

const formatCall = (name: string, args: Evidence | undefined, theme: Theme): string => {
  const action = recordField(args, "action");
  const target = targetLabel(args);
  const targetText = target !== "" ? target : targetLabel(action);
  const duration = name === "macuse_record_start" ? numberField(args, "maxDurationSec") : undefined;
  const operation = duration === undefined ? callOperation(args, action) : `up to ${duration}s`;
  return [
    theme.fg("toolTitle", theme.bold(name)),
    targetText === "" ? "" : theme.fg("accent", targetText),
    operation === "" ? "" : theme.fg("muted", clipInline(operation, 128)),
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
    Array.isArray(ocr) ? `[OCR: ${ocr.length} lines]` : "",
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
  if (scope === "dock" || scope === "notifications") {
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
  const tabs = arrayField(browser, "tabs").length;
  const incomplete = browser.truncated === true ? "; scan incomplete" : "";
  return [url, `[${tabs} tab${tabs === 1 ? "" : "s"} shown${incomplete}]`]
    .filter(Boolean)
    .join(" ");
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
  if (meta.focusChanged !== true) {
    return "";
  }
  return theme.fg(
    "warning",
    meta.userFocusChanged === false ? "[background focus changed]" : "[focus changed]",
  );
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

const resultHeader = (
  meta: Evidence,
  theme: Theme,
  context: RenderContext,
  imageCount: number,
): string => {
  const window =
    recordField(meta, "window") ?? recordField(recordField(meta, "observation"), "window");
  const target = window === undefined ? surfaceSummary(meta) : targetLabel(window);
  const browser = browserSummary(window);
  const slice = textSliceSummary(meta);
  return [
    resultStatus(meta, theme, context.isError),
    target === "" ? "" : theme.fg("accent", target),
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

const stepLine = (step: Evidence, theme: Theme, expanded: boolean, target: string): string => {
  const status = stringField(step, "status") ?? "status unavailable";
  const colors = { ok: "success", unknown: "warning" } as const;
  const color = status === "ok" || status === "unknown" ? colors[status] : "error";
  const action = actionLabel(step, "matchedPath") ?? "action";
  const error = stringField(recordField(step, "error"), "message");
  const receipt = ocrReceipt(step);
  return [
    theme.fg(
      "toolTitle",
      clipInline([action, target].filter(Boolean).join(" "), expanded ? 200 : 128),
    ),
    theme.fg(color, clipInline(status, 24)),
    receipt === "" ? "" : theme.fg("muted", receipt),
    focusBadge(step, theme),
    error === undefined ? "" : theme.fg("error", clipInline(error, expanded ? 200 : 72)),
  ]
    .filter(Boolean)
    .join(" ");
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
      const target = stepTarget(step, isRecord(action) ? action : undefined, batch.length > 1);
      return stepLine(step, theme, expanded, target);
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

const listLines = (meta: Evidence): string[] => {
  const groups = ["windows", "apps", "displays"].flatMap((key) => {
    const entries = meta[key];
    return Array.isArray(entries) ? [{ key, entries: entries.filter(isRecord) }] : [];
  });
  const counts = groups.map(({ key, entries }) => `${entries.length} ${key}`).join(" · ");
  const lines = groups.flatMap(({ key, entries }) =>
    entries.map((entry) => {
      const name = clipInline(stringField(entry, "name") ?? stringField(entry, "title") ?? "", 56);
      const tags = key === "windows" ? visibilityTags(entry) : [];
      const prefix = [targetLabel(entry), surfaceRoleTag(entry), ...tags].filter(Boolean).join(" ");
      return [prefix, name].filter(Boolean).join(" — ");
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
      if (!isRecord(step) || step.type !== "read_rows") {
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
    return `Clipboard · ${stringField(meta, "format") ?? "read"}`;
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
  const state = meta.active === true ? "Recording active" : "Recording stopped";
  const counts = [
    { key: "stepCount", label: "steps" },
    { key: "eventCount", label: "events" },
    { key: "redactedCount", label: "redacted" },
  ].flatMap(({ key, label }) => {
    const count = numberField(meta, key);
    return count === undefined ? [] : [`${count} ${label}`];
  });
  const directory = stringField(meta, "directory");
  const paths = ["stepsPath", "eventsPath", "sessionPath"].flatMap((key) => {
    const path = stringField(meta, key);
    if (path === undefined) {
      return [];
    }
    return [directory === undefined ? path : path.replace(`${directory}/`, "")];
  });
  const steps = arrayField(meta, "stepsPreview");
  const kinds = steps
    .slice(0, 5)
    .filter(isRecord)
    .map((step) => stringField(step, "kind"))
    .filter(Boolean)
    .join(" → ");
  return [
    [state, ...counts].join(" · "),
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
  // Native results end with JSON evidence; macuse_act can append a replay warning.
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

const touchesClipboard = (args: Evidence | undefined): boolean =>
  args?.scope === "clipboard" ||
  recordField(args, "action")?.type === "clipboard_write" ||
  arrayField(args, "actions").some((step) => isRecord(step) && step.type === "clipboard_write");

export const renderersForTool = (name: ToolSpec["name"]): ToolRenderers => ({
  renderCall(args: unknown, theme: Theme, context: RenderContext): Component {
    const component = resetContainer(context.lastComponent);
    const input = isRecord(args) ? args : undefined;
    component.addChild(new Text(formatCall(name, input, theme), 0, 0));
    const privateCall = touchesClipboard(input) || name === "macuse_record_start";
    const note = !context.expanded && privateCall ? undefined : stringField(input, "safetyNote");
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
    if (meta !== undefined && !name.startsWith("macuse_record_")) {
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
    return component;
  },
});
