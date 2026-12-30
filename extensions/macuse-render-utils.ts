import {
  Container,
  Text,
  sliceByColumn,
  visibleWidth,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import {
  truncateToVisualLines,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  sanitizeInlineText,
  sanitizeLiteralText,
  sanitizeMultilineText,
} from "../lib/inline-text.mjs";

export { sanitizeInlineText };

export type RenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const stringField = (
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined => {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
};

export const booleanField = (
  record: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined => {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
};

export const numberField = (
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined => {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

export const arrayField = (record: Record<string, unknown> | undefined, key: string): unknown[] => {
  const value = record?.[key];
  return Array.isArray(value) ? value : [];
};

export const recordField = (
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined => {
  const value = record?.[key];
  return isRecord(value) ? value : undefined;
};

export const clipInline = (value: string, maxWidth = 72): string => {
  const plain = sanitizeInlineText(value);
  if (visibleWidth(plain) <= maxWidth) {
    return plain;
  }
  // truncateToWidth emits ANSI resets that would cancel the surrounding theme color mid-line.
  return sanitizeInlineText(truncateToWidth(plain, maxWidth, "..."));
};

/** Sanitize and clip a quoted literal while preserving leading and trailing spaces. */
export const clipLiteralInline = (value: string, maxWidth = 24): string => {
  if (maxWidth <= 0) {
    return "";
  }
  const plain = sanitizeLiteralText(value);
  if (visibleWidth(plain) <= maxWidth) {
    return plain;
  }
  if (maxWidth <= 3) {
    return ".".repeat(maxWidth);
  }
  // Strict column slicing keeps a double-width grapheme at the boundary from overflowing maxWidth.
  return `${sliceByColumn(plain, 0, maxWidth - 3, true)}...`;
};

type Evidence = Record<string, unknown>;

export const browserTarget = (target: Evidence | undefined): string => {
  const browser = stringField(target, "browserId");
  const tab = stringField(target, "tabId");
  const index = numberField(target, "tabIndex");
  return [
    browser === undefined ? "" : `browser ${clipInline(browser, 40)}`,
    tab === undefined ? "" : `tab ${clipInline(tab, 40)}`,
    tab !== undefined || index === undefined ? "" : `tab index ${index}`,
  ]
    .filter(Boolean)
    .join(" · ");
};

export const browserTabCountTag = (browser: Evidence | undefined): string => {
  const tabs = arrayField(browser, "tabs").length;
  const incomplete = browser?.truncated === true ? "; scan incomplete" : "";
  return `[${tabs} tab${tabs === 1 ? "" : "s"} shown${incomplete}]`;
};

export const browserTabLines = (browser: Evidence | undefined): string[] =>
  arrayField(browser, "tabs")
    .filter(isRecord)
    .flatMap((tab) => {
      const target = browserTarget({ tabId: tab.tabId, tabIndex: tab.index });
      if (target === "") {
        return [];
      }
      const selected = tab.selected === true ? " [selected]" : "";
      const title = clipInline(stringField(tab, "title") ?? "", 56);
      return [[target + selected, title].filter(Boolean).join(" — ")];
    });

export const pageControlLabel = (target: Evidence | undefined): string =>
  ["ref", "css", "role", "name", "text"]
    .map((key) => {
      const value = stringField(target, key);
      if (value === undefined) {
        return "";
      }
      return key === "name" || key === "text"
        ? JSON.stringify(clipLiteralInline(value))
        : clipInline(value, 32);
    })
    .filter(Boolean)
    .join(" ");

export const pageReadLabel = (step: Evidence, input: Evidence | undefined): string => {
  const format = stringField(step, "format") ?? stringField(input, "format") ?? "controls";
  const total = numberField(step, "total");
  const count = Array.isArray(step.items) ? step.items.length : stringField(step, "text")?.length;
  const more = step.hasMore === true ? ", more" : "";
  const summary =
    count === undefined || total === undefined ? "" : ` (${count} of ${total}${more})`;
  return `page_read ${format}${summary}`;
};

export const pageStepMetadata = (step: Evidence): Evidence => {
  const {
    text: _text,
    items: _items,
    expression: _expression,
    result: _result,
    value: _value,
    values: _values,
    names: _names,
    ...metadata
  } = step;
  return metadata;
};

export const batchLabel = (actions: unknown[]): string => {
  const count = `${actions.length} actions`;
  const types = actions.filter(isRecord).map((step) => stringField(step, "type"));
  return types[0]?.startsWith("page_") === true ? `${count} · ${types.join(" → ")}` : count;
};

const sensitiveNativeActions = new Set([
  "clipboard_write",
  "type",
  "paste",
  "set_value",
  "replace_text",
]);

export const callNote = (
  args: Evidence | undefined,
  expanded: boolean,
  name: string,
): string | undefined => {
  const note = stringField(args, "safetyNote");
  if (note === undefined) {
    return undefined;
  }
  const actions = [args?.action, ...arrayField(args, "actions")].filter(isRecord);
  // Free-form notes can repeat an expression or the text being entered.
  if (actions.some((step) => stringField(step, "type")?.startsWith("page_") === true)) {
    return undefined;
  }
  const privateCall =
    args?.scope === "clipboard" ||
    name === "macuse_record_start" ||
    actions.some((step) => {
      const type = stringField(step, "type");
      return type !== undefined && sensitiveNativeActions.has(type);
    });
  return !expanded && privateCall ? undefined : note;
};

export const isOcrCondition = (condition: Evidence | undefined): boolean =>
  condition?.kind === "ocr_present" || condition?.kind === "ocr_absent";

export const selectorLabel = (selector: Evidence | undefined): string => {
  const ocr = stringField(selector, "ocr");
  const text = ocr ?? stringField(selector, "text");
  const mode = stringField(selector, "matchMode") ?? "exact";
  const row = stringField(selector, "sameRowAs");
  const column = stringField(selector, "sameColumnAs");
  return [
    ocr === undefined ? clipInline(stringField(selector, "role") ?? "", 24) : "OCR",
    text === undefined ? "" : `${mode}:${JSON.stringify(clipLiteralInline(text))}`,
    row === undefined ? "" : `row:${JSON.stringify(clipLiteralInline(row))}`,
    column === undefined ? "" : `column:${JSON.stringify(clipLiteralInline(column))}`,
    stringField(selector, "childRole"),
  ]
    .filter(Boolean)
    .join(" ");
};

export const withinLabel = (selector: Evidence | undefined): string => {
  const scope = selectorLabel(recordField(selector, "within"));
  return scope === "" ? "" : `in ${scope}`;
};

const columnLabel = (column: unknown): string => {
  if (typeof column === "string") {
    return JSON.stringify(clipLiteralInline(column));
  }
  return typeof column === "number" ? String(column) : "";
};

const rowPreview = (
  values: unknown[],
  label: (value: unknown) => string,
  separator: string,
): string => {
  const shown = values.slice(0, 2);
  const remaining = values.length - shown.length;
  return shown.map(label).join(separator) + (remaining > 0 ? ` +${remaining}` : "");
};

const whereLabel = (query: Evidence): string | undefined => {
  const filters = arrayField(query, "where");
  const condition = (value: unknown): string =>
    isRecord(value) ? `${columnLabel(value.column)} ${selectorLabel(value)}` : "";
  return filters.length === 0 ? undefined : `where ${rowPreview(filters, condition, " and ")}`;
};

const rowScope = (input: Evidence | undefined): string => {
  const scope = stringField(input, "rowScope");
  return scope === "visible" || scope === "selected" ? scope : "";
};

export const readRowsLabel = (action: Evidence, input: Evidence | undefined): string => {
  const total = numberField(action, "rowCount");
  if (total === undefined || !Array.isArray(action.rows)) {
    return "read_rows";
  }
  const columns = Array.isArray(action.columns) ? action.columns.length : undefined;
  const width = columns === undefined ? "" : `, ${columns} column${columns === 1 ? "" : "s"}`;
  const filtered = rowScope(input) !== "" || arrayField(input, "where").length > 0;
  const counts = filtered
    ? `${action.rows.length} matched, ${total} total`
    : `${action.rows.length} of ${total}`;
  return `read_rows (${counts} row${total === 1 ? "" : "s"}${width})`;
};

const rowSelectionLabel = (rows: unknown[]): string => {
  const shown: Evidence[] = [];
  for (const row of rows) {
    if (
      isRecord(row) &&
      (shown.length === 0 || row.index !== undefined || row.where !== undefined)
    ) {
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
    const guard = whereLabel(row) ?? selectorLabel(row);
    return index === undefined ? guard : [`index ${index}`, guard].filter(Boolean).join(" ");
  });
  const others = rows.length > shown.length ? ` +${rows.length - shown.length}` : "";
  return `${labels.join(", ")}${others}`;
};

export const pageLabel = (action: Evidence | undefined): string => {
  const start = numberField(action, "start");
  const count = numberField(action, "count");
  return [start === undefined ? "" : `start ${start}`, count === undefined ? "" : `count ${count}`]
    .filter(Boolean)
    .join(" ");
};

export const findTextLabel = (step: Evidence, input: Evidence | undefined): string => {
  const total = numberField(step, "matchCount");
  if (total === undefined) {
    return "find_text";
  }
  const returned = Array.isArray(step.ranges) ? step.ranges.length : undefined;
  const paged = returned !== undefined && (returned !== total || pageLabel(input) !== "");
  const count = paged ? `${returned} of ${total}` : String(total);
  const more = step.hasMore === true ? ", more" : "";
  return `find_text (${count} ${total === 1 ? "match" : "matches"}${more})`;
};

export const rowContext = (action: Evidence, target: string, scope: string): string => {
  if (action.type === "read_rows") {
    const columns = arrayField(action, "columns");
    return [
      target,
      scope,
      rowScope(action),
      pageLabel(action),
      columns.length === 0 ? "" : `columns ${rowPreview(columns, columnLabel, ", ")}`,
      whereLabel(action),
    ]
      .filter(Boolean)
      .join(" ");
  }
  const row = rowSelectionLabel(arrayField(action, "rowRefs"));
  return [row, target === "" ? "" : `on ${target}`, scope].filter(Boolean).join(" ");
};

export const wantsOcrText = (args: Evidence | undefined): boolean =>
  args?.ocr === "text" || args?.ocrAfter === "text";

export const requestsOcr = (args: Evidence | undefined): boolean =>
  args?.ocr === true ||
  args?.ocr === "text" ||
  args?.ocrAfter === true ||
  args?.ocrAfter === "text";

export const captureLabel = (args: Evidence | undefined): string => {
  const crop = recordField(recordField(args, "observeOptions") ?? args, "cropRef");
  const region = [selectorLabel(crop), withinLabel(crop)].filter(Boolean).join(" ");
  return [wantsOcrText(args) ? "OCR text" : "", region === "" ? "" : `crop ${region}`]
    .filter(Boolean)
    .join(" · ");
};

export const rangeLabel = (range: Evidence | undefined): string | undefined => {
  const loc = numberField(range, "location");
  const len = numberField(range, "length");
  return loc === undefined || len === undefined ? undefined : `${loc}..${loc + len}`;
};

export const verification = (action: Evidence | undefined): string => {
  const verified = booleanField(action, "verified");
  if (verified === undefined) {
    return "";
  }
  return verified ? "verified" : "not verified";
};

const valueLabel = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    return `(${value.length} chars)`;
  }
  return typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
};

const editLabel = (action: Evidence | undefined): string => {
  const details = recordField(recordField(action, "error"), "details");
  const count = numberField(action, "replacedCount") ?? numberField(details, "replacedCount");
  if (count !== undefined) {
    const total = numberField(details, "matchCount");
    return total === undefined ? `(${count} replaced)` : `(${count} of ${total} replaced)`;
  }
  if (recordField(action, "replacedRange") !== undefined) {
    return "(1 replaced)";
  }
  const occurrence = numberField(action, "occurrence") ?? stringField(action, "occurrence");
  return typeof occurrence === "number" ? `#${occurrence}` : (occurrence ?? "");
};

const tileLabel = (action: Evidence | undefined): string => {
  const frame = recordField(action, "frame");
  const width = numberField(frame, "width");
  const height = numberField(frame, "height");
  const display = numberField(action, "displayId");
  return [
    stringField(action, "position")?.replaceAll("_", " "),
    display === undefined ? "" : `display #${display}`,
    width === undefined || height === undefined ? "" : `${width}×${height}`,
  ]
    .filter(Boolean)
    .join(" ");
};

const readTextLabel = (action: Evidence | undefined): string =>
  [
    "read_text",
    valueLabel(action?.text) ?? stringField(action, "ref"),
    action?.selectionOnly === true ? "selection" : rangeLabel(recordField(action, "range")),
  ]
    .filter(Boolean)
    .join(" ");

const switchTabLabel = (action: Evidence | undefined): string => {
  const tabId = stringField(action, "tabId");
  const tabIndex = numberField(action, "tabIndex");
  return [
    tabId === undefined ? "" : `tab ${clipInline(tabId, 32)}`,
    tabIndex === undefined ? "" : `tab index ${tabIndex}`,
  ]
    .filter(Boolean)
    .join(" ");
};

const scrollLabel = (action: Evidence | undefined): string => {
  const amount = numberField(action, "amount");
  return [stringField(action, "direction"), amount === undefined ? "" : `amount ${amount}`]
    .filter(Boolean)
    .join(" ");
};

const resizeLabel = (action: Evidence | undefined): string => {
  const width = numberField(action, "width");
  const height = numberField(action, "height");
  return width === undefined || height === undefined
    ? [width === undefined ? "" : `width ${width}`, height === undefined ? "" : `height ${height}`]
        .filter(Boolean)
        .join(" ")
    : `${width}×${height}`;
};

const sleepLabel = (action: Evidence | undefined): string => {
  const ms = numberField(action, "ms");
  return ms === undefined ? "" : `${ms} ms`;
};

const openUrlLabel = (action: Evidence | undefined): string => {
  const url = stringField(action, "url");
  const application = stringField(action, "application");
  const windowId = numberField(action, "windowId");
  return [
    url === undefined ? "" : clipInline(url, 64),
    application === undefined ? "" : `in ${clipInline(application, 32)}`,
    windowId === undefined ? "" : `window #${windowId}`,
    booleanField(action, "newTab") === true ? "new tab" : "",
  ]
    .filter(Boolean)
    .join(" ");
};

const clipboardWriteLabel = (action: Evidence | undefined): string => {
  if (!Array.isArray(action?.items)) {
    return "";
  }
  const count = action.items.length;
  return `(${count} ${count === 1 ? "item" : "items"})`;
};

const toggleLabel = (
  action: Evidence | undefined,
  key: string,
  whenTrue: string,
  whenFalse: string,
): string | undefined => {
  const value = booleanField(action, key);
  if (value === undefined) {
    return undefined;
  }
  return value ? whenTrue : whenFalse;
};

export const dataActionLabel = (type: string, action: Evidence | undefined): string => {
  let detail: string | undefined;
  switch (type) {
    case "read_text":
      return readTextLabel(action);
    case "select_text":
    case "replace_text":
      detail = rangeLabel(recordField(action, "selectedRange")) ?? editLabel(action);
      break;
    case "read_value":
      detail = valueLabel(action?.value);
      break;
    case "action": {
      const name = stringField(action, "name");
      detail = name === undefined ? "" : clipInline(name, 32);
      break;
    }
    case "page_fill":
    case "page_click":
    case "page_select":
      break;
    case "page_check":
    case "set_checked":
      detail = toggleLabel(action, "checked", "checked", "unchecked");
      break;
    case "window_minimize":
      detail = toggleLabel(action, "minimized", "minimize", "restore");
      break;
    case "window_fullscreen":
      detail = toggleLabel(action, "fullscreen", "enter", "exit");
      break;
    case "window_tile":
      detail = tileLabel(action);
      break;
    case "switch_tab":
      detail = switchTabLabel(action);
      break;
    case "scroll":
      detail = scrollLabel(action);
      break;
    case "window_resize":
      detail = resizeLabel(action);
      break;
    case "sleep":
      detail = sleepLabel(action);
      break;
    case "open_url":
      detail = openUrlLabel(action);
      break;
    case "navigate_url":
    case "page_open":
    case "page_navigate": {
      const url = stringField(action, "url");
      detail = url === undefined ? "" : clipInline(url, 64);
      break;
    }
    case "clipboard_write":
      detail = clipboardWriteLabel(action);
      break;
    default:
      return type;
  }
  return [type, detail].filter(Boolean).join(" ");
};

const dragEndpoint = (action: Evidence, side: "from" | "to"): string => {
  const ref = recordField(action, `${side}Ref`);
  const x = numberField(action, `${side}X`);
  const y = numberField(action, `${side}Y`);
  const windowId = side === "to" ? numberField(action, "toWindowId") : undefined;
  return clipInline(
    [
      windowId === undefined ? "" : `window #${windowId}`,
      stringField(action, `${side}Ref`) ?? selectorLabel(ref),
      withinLabel(ref),
      x === undefined || y === undefined ? "" : `(${x}, ${y})`,
    ]
      .filter(Boolean)
      .join(" "),
    60,
  );
};

export const dragLabel = (action: Evidence): string =>
  [dragEndpoint(action, "from"), dragEndpoint(action, "to")].filter(Boolean).join(" → ");

export const ocrReceipt = (result: Evidence): string => {
  const count = numberField(recordField(result, "observation"), "ocrMatchCount");
  if (count !== undefined) {
    return `[OCR: ${count} ${count === 1 ? "match" : "matches"}]`;
  }
  const endpoints = ["from", "to"].filter(
    (side) => recordField(result, `${side}OcrMatch`) !== undefined,
  );
  if (endpoints.length > 0) {
    return `[OCR matched: ${endpoints.join(", ")}]`;
  }
  return recordField(result, "ocrMatch") === undefined ? "" : "[OCR matched]";
};

class VisualPreview implements Component {
  readonly #text: string;
  readonly #maxVisualLines: number;
  readonly #omitted: number;
  readonly #keep: "start" | "end";
  readonly #formatHint: (hidden: number) => string;
  #cachedWidth: number | undefined;
  #cachedLines: string[] | undefined;

  constructor(options: {
    text: string;
    maxVisualLines: number;
    omitted: number;
    keep: "start" | "end";
    formatHint: (hidden: number) => string;
  }) {
    this.#text = options.text;
    this.#maxVisualLines = options.maxVisualLines;
    this.#omitted = options.omitted;
    this.#keep = options.keep;
    this.#formatHint = options.formatHint;
  }

  render(width: number): string[] {
    if (this.#cachedLines === undefined || this.#cachedWidth !== width) {
      this.#cachedLines = this.#layout(width);
      this.#cachedWidth = width;
    }
    return this.#cachedLines;
  }

  #layout(width: number): string[] {
    const lines = this.#text.split("\n");
    const rows: string[] = [];
    const tail = this.#keep === "end";
    let clipped = false;
    while (lines.length > 0 && rows.length < this.#maxVisualLines) {
      const line = (tail ? lines.pop() : lines.shift()) ?? "";
      const remaining = this.#maxVisualLines - rows.length;
      const preview = truncateToVisualLines(
        line === "" ? " " : line,
        remaining,
        width,
        0,
        this.#keep,
      );
      clipped = preview.skippedCount > 0;
      if (tail) {
        rows.unshift(...preview.visualLines);
      } else {
        rows.push(...preview.visualLines);
      }
    }
    // Count only entirely hidden logical lines. A clipped line still needs an expand hint.
    const hidden = this.#omitted + lines.length;
    if (!clipped && hidden === 0) {
      return rows;
    }
    const hint = truncateToWidth(this.#formatHint(hidden), width, "...");
    return tail ? [hint, ...rows] : [...rows, hint];
  }

  invalidate(): void {
    this.#cachedWidth = undefined;
    this.#cachedLines = undefined;
  }
}

export const resetContainer = (lastComponent: Component | undefined): Container => {
  const container = lastComponent instanceof Container ? lastComponent : new Container();
  container.clear();
  return container;
};

export const extractTextBlocks = (content: unknown): string[] => {
  if (!Array.isArray(content)) {
    return [];
  }
  const texts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    }
  }
  return texts;
};

export const countImageBlocks = (content: unknown): number => {
  if (!Array.isArray(content)) {
    return 0;
  }
  let count = 0;
  for (const part of content) {
    if (isRecord(part) && part.type === "image") {
      count++;
    }
  }
  return count;
};

export const extractMacuseMeta = (details: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(details) || !isRecord(details.macuse)) {
    return undefined;
  }
  return details.macuse;
};

export const styleOutputBlocks = (
  blocks: string[],
  theme: Theme,
  isError: boolean,
  preview: { expanded: boolean; maxVisualLines: number },
): { text: string; omitted: number } => {
  const color = isError ? "error" : "toolOutput";
  const lines = blocks
    .filter((block) => block.trim() !== "")
    .flatMap((block) => block.split(/\r\n?|\n/u));
  const visible = preview.expanded ? lines : lines.slice(0, preview.maxVisualLines);
  const text = visible.map((line) => theme.fg(color, sanitizeMultilineText(line))).join("\n");
  return { text, omitted: lines.length - visible.length };
};

export const addPreviewText = (
  component: Container,
  styled: string,
  options: {
    expanded: boolean;
    maxVisualLines: number;
    omitted: number;
    keep?: "start" | "end";
    theme: Theme;
    context: RenderContext;
  },
): void => {
  if (options.expanded) {
    component.addChild(new Text(styled, 0, 0));
    return;
  }
  component.addChild(
    new VisualPreview({
      text: styled,
      maxVisualLines: options.maxVisualLines,
      omitted: options.omitted,
      keep: options.keep ?? "start",
      formatHint: (hidden) => {
        const count = hidden === 0 ? "" : `${hidden} more ${hidden === 1 ? "line" : "lines"}, `;
        const key = options.context.keyHint("app.tools.expand", "to expand");
        return `${options.theme.fg("muted", `… (${count}`)}${key}${options.theme.fg("muted", ")")}`;
      },
    }),
  );
};
