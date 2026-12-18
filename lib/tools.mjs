import { browsers, pageActions, pageItems, pageResults, pageTarget } from "./browser-actions.mjs";
import { globalActions } from "./global-actions.mjs";
import { isObject } from "./guards.mjs";
import {
  action,
  boolean,
  captureFields,
  choice,
  elementRecord,
  elements,
  elementValue,
  flag,
  frame,
  integer,
  maxActions,
  nonempty,
  nullable,
  number,
  object,
  objects,
  observationFields,
  ocrMatch,
  output,
  point,
  position,
  positiveInteger,
  schema,
  string,
  timeoutMs,
  wholeNumber,
  windowRecord,
} from "./tool-schema.mjs";

/** @typedef {import("@modelcontextprotocol/sdk/validation").JsonSchemaType} JsonSchema */
/** @typedef {import("./tools.mjs").ToolSpec} ToolSpec */

/** @type {JsonSchema} */
const modifiers = { type: "array", items: string };
const delivery = choice("auto", "background", "session");
const screenshotFormat = choice("jpeg", "png");
/** @type {JsonSchema} */
const screenshotQuality = { type: "number", minimum: 0.1, maximum: 1 };
/** @type {JsonSchema} */
const ocr = {
  anyOf: [boolean, choice("text")],
  default: false,
  description:
    'Use "text" for recognized text and coordinates, or true to include the image. Explicit screenshots, annotations and saveImagePath still return an image.',
};
/** @type {JsonSchema} */
const maxImageDimension = { type: "integer", minimum: 256, maximum: 8192, default: 1920 };
/** @type {JsonSchema} */
const saveImagePath = {
  type: "string",
  minLength: 1,
  description:
    "Save the returned screenshot at this path (relative to cwd; ~ expands). Overwrites existing files by default; pass overwrite: false to refuse overwriting.",
};
/** @type {JsonSchema} */
const overwrite = {
  ...flag(true),
  description:
    "Overwrite an existing file at saveImagePath (default true). Set false to refuse overwriting.",
};
const imageOptions = { screenshotQuality, maxImageDimension, saveImagePath, overwrite };

const selectorMatchMode = choice("exact", "prefix", "contains");
const target = {
  windowId: wholeNumber,
  pid: integer,
  app: string,
  windowTitle: {
    ...nonempty,
    description:
      "With app or pid, select one window by title instead of windowId or snapshotId. The same window stays selected even if its title changes.",
  },
  windowTitleMatchMode: {
    ...selectorMatchMode,
    description: "Case-sensitive windowTitle matching (default: exact). Requires windowTitle.",
  },
};
const selectorOptions = {
  matchMode: selectorMatchMode,
  childRole: choice("AXSheet", "AXPopover"),
};
const rowText = { text: nonempty, matchMode: selectorMatchMode };
// Inline within on AX selectors: another $ref per selector exhausts Pi's
// discovery budget after MCP JSON serialization. Waits can share it by name.
const within = {
  ...schema({ role: nonempty, ...rowText }, ["role", "text"]),
  title: "AXScope",
};
const selector = {
  ...schema({ role: nonempty, text: nonempty, ...selectorOptions, within }),
  title: "AXSelector",
};
const ocrAnchors = { sameRowAs: nonempty, sameColumnAs: nonempty };
const ocrSelector = {
  ...schema({ ocr: nonempty, ...ocrAnchors, ...selectorOptions }, ["ocr"]),
  title: "OCRSelector",
};
const elementRef = { $ref: "#/$defs/element" };
const ref = { ref: elementRef };
const pointerRef = { $ref: "#/$defs/pointer" };
const pointerTarget = { ref: pointerRef, ...point };
const nonemptyRef = { $ref: "#/$defs/nonemptyElement" };
const nonNegativeInteger = { type: "integer", minimum: 0 };
const textOffset = { ...position, maximum: Number.MAX_SAFE_INTEGER };
const rangeFields = { location: textOffset, length: textOffset };
const textRange = schema(rangeFields, ["location", "length"]);
const occurrence = { ...textOffset, minimum: 1 };
const textSearch = { ref: nonemptyRef, text: nonempty };
const rowIndex = { index: position };
// With anyOf, Pi converts invalid numeric indices into header strings (and "" into index 0).
/** @type {JsonSchema} */
const column = { ...position, type: ["string", "number"], minLength: 1 };
const where = {
  type: "array",
  minItems: 1,
  items: schema({ column, ...rowText }, ["column", "text"]),
  description:
    "All conditions must match displayed text (case-sensitive, default: exact). Use exact headers or zero-based indices.",
};
const rowSelector = {
  anyOf: [
    nonempty,
    schema(rowIndex, ["index"]),
    schema({ ...rowIndex, ...rowText }, ["text"]),
    schema({ ...rowIndex, where }, ["where"]),
  ],
};
const rowRecord = schema(
  { index: nonNegativeInteger, cells: { type: "array", items: string }, selected: boolean },
  ["index", "cells"],
);
const button = choice("left", "right", "middle");
const pointerButton = { ...pointerTarget, button, clickCount: integer, modifiers };
const tabTarget = { tabIndex: positiveInteger, tabId: nonempty };

const screenPointActions = new Set(["click", "hover", "mouse_down", "mouse_up", "scroll"]);

/** @param {unknown} value */
const isNumber = (value) => typeof value === "number";

/** @param {unknown} value */
const isUndefined = (value) => value === undefined;

/** @param {Record<string, unknown>} step */
const isGlobalDrag = (step) =>
  step.type === "drag" &&
  [step.fromX, step.fromY, step.toX, step.toY].every(isNumber) &&
  [step.fromRef, step.toRef, step.toWindowId, step.toSnapshotId].every(isUndefined);

/** @param {Record<string, unknown>} step */
export const isGlobalAction = (step) => {
  const { type, windowId } = step;
  if (typeof type !== "string") {
    return false;
  }
  if (Object.hasOwn(globalActions, type)) {
    return !(type === "open_url" && windowId !== undefined);
  }
  if (type === "wait") {
    return isObject(step.condition) && step.condition.kind === "clipboard_changed";
  }
  if (type === "key") {
    return step.ref === undefined;
  }
  if (screenPointActions.has(type)) {
    return step.ref === undefined && isNumber(step.x) && isNumber(step.y);
  }
  return isGlobalDrag(step);
};

const waitMatchMode = {
  ...choice("contains", "exact", "prefix"),
  description:
    "Case-sensitive text match. Defaults to exact for ocr_* and contains for element_*, window_title and window_url.",
};

const leafWaitKinds = [
  "window_present",
  "window_absent",
  "title_contains",
  "document_contains",
  "window_title",
  "window_url",
  "ui_changed",
  "element_present",
  "element_absent",
  "element_value",
  "element_enabled",
  "ocr_present",
  "ocr_absent",
];

// Validate kind-specific fields in session-validation. Splitting these leaves
// into unions makes Pi report missing OCR text as missing anyOf conditions;
// extra references make Pi show the actions array as unknown over MCP.
const leafWaitFields = {
  kind: choice(...leafWaitKinds),
  text: string,
  matchMode: waitMatchMode,
  ...ocrAnchors,
  role: string,
  title: string,
  value: {},
  ref: string,
  snapshotId: string,
  within: { $ref: "#/$defs/within" },
};
const waitConditionFields = {
  ...leafWaitFields,
  kind: choice(...leafWaitKinds, "clipboard_changed", "anyOf"),
  changeCount: {
    ...integer,
    description:
      "clipboard_changed only. Pass a prior clipboard observation or clipboard_write changeCount to match any difference. Omit for the next change. No window or content read.",
  },
  conditions: {
    type: "array",
    minItems: 2,
    maxItems: 10,
    items: schema(leafWaitFields, ["kind"]),
    description: 'When kind is "anyOf", test 2 to 10 leaf conditions in order. No nesting.',
  },
};

const waitFields = {
  condition: schema(waitConditionFields, ["kind"]),
  timeoutMs: { ...timeoutMs, default: 10_000, maximum: 600_000 },
  intervalMs: {
    type: "integer",
    default: 150,
    minimum: 50,
    maximum: 5000,
    description:
      "Fallback polling interval in milliseconds. Accessibility notifications can trigger an earlier check; bursts are coalesced.",
  },
};

/** @type {JsonSchema} */
const actionObject = {
  oneOf: [
    action("wait", waitFields, ["condition"]),
    action("read_text", { ref: nonemptyRef, selectionOnly: boolean, range: textRange }, ["ref"]),
    action("find_text", { ...textSearch, start: textOffset, count: textOffset }, ["ref", "text"]),
    action("select_text", { ...textSearch, occurrence: { anyOf: [occurrence, choice("last")] } }, [
      "ref",
      "text",
    ]),
    action("press", ref),
    action("action", { ...ref, name: string }),
    action("select_menu", {
      path: { type: "array", minItems: 2, items: nonempty },
    }),
    action(
      "set_value",
      {
        ...ref,
        value: {},
        verify: { ...choice("exact", "normalized", "changed", "none"), default: "exact" },
      },
      ["ref", "value"],
    ),
    action("set_selected_text", { ...ref, text: string }),
    action(
      "replace_text",
      {
        ref: nonemptyRef,
        oldText: nonempty,
        newText: string,
        occurrence: { anyOf: [occurrence, choice("last", "all")] },
      },
      ["ref", "oldText", "newText"],
    ),
    action("set_selected_range", { ref: nonemptyRef, ...rangeFields }),
    action(
      "read_rows",
      {
        ref: nonemptyRef,
        start: position,
        count: { ...position, minimum: 1 },
        rowScope: {
          ...choice("all", "selected", "visible"),
          description: "Restrict the source page without renumbering rows (default: all).",
        },
        columns: {
          type: "array",
          minItems: 1,
          items: column,
          description: "Exact headers or zero-based column indices in output order.",
        },
        where,
      },
      [],
    ),
    action(
      "select_rows",
      {
        ref: nonemptyRef,
        rowRefs: {
          type: "array",
          items: rowSelector,
          description:
            "Snapshot refs, zero-based positions, or unique text/where matches (default: exact). Add index to check only that position. [] clears selection.",
        },
      },
      ["rowRefs"],
    ),
    action("set_disclosing", {
      ref: nonemptyRef,
      disclosing: boolean,
    }),
    action("read_value", { ref: nonemptyRef }),
    action("set_checked", { ref: nonemptyRef, checked: boolean }),
    action("focus_element", ref),
    action("scroll_to_visible", ref),
    action("click", { ...pointerButton, durationMs: integer, delivery }, []),
    action("hover", { ...pointerTarget, modifiers, delivery }, []),
    action("mouse_down", { ...pointerButton, delivery }, []),
    action("mouse_up", { ...pointerButton, delivery }, []),
    action(
      "drag",
      {
        fromRef: pointerRef,
        fromX: number,
        fromY: number,
        toRef: pointerRef,
        toX: number,
        toY: number,
        toWindowId: integer,
        toSnapshotId: string,
        button,
        steps: positiveInteger,
        modifiers,
        durationMs: integer,
        delivery,
      },
      [],
    ),
    action(
      "scroll",
      {
        ...pointerTarget,
        direction: choice("up", "down", "left", "right"),
        amount: number,
        modifiers,
        delivery,
      },
      ["direction"],
    ),
    action("type", { text: string, ...ref, delivery }, ["text"]),
    action(
      "key",
      {
        ...ref,
        key: string,
        keyCode: nonNegativeInteger,
        modifiers,
        durationMs: integer,
        delivery,
      },
      [],
    ),
    action(
      "paste",
      {
        text: string,
        format: choice("text", "md", "html"),
        preserveClipboard: boolean,
        ...ref,
        delivery,
      },
      ["text"],
    ),
    ...Object.values(globalActions),
    ...pageActions,
    action("navigate_url", { url: nonempty, newTab: boolean }, ["url"]),
    action("switch_tab", tabTarget, []),
    action("close_tab", tabTarget, []),
    action("reload_tab", tabTarget, []),
    action("window_move", point),
    action("window_resize", { width: number, height: number }),
    action(
      "window_tile",
      {
        position: choice(
          "left",
          "right",
          "top",
          "bottom",
          "top_left",
          "top_right",
          "bottom_left",
          "bottom_right",
          "fill",
          "center",
        ),
        displayId: {
          ...position,
          maximum: 0xffff_ffff, // CGDirectDisplayID is UInt32.
          description: "Display from macuse_list. Defaults to the window’s current display.",
        },
      },
      ["position"],
    ),
    action("window_minimize", { minimized: boolean }, []),
    action("window_fullscreen", { fullscreen: boolean }, []),
    action("window_zoom"),
    action("window_close", { confirmSheet: boolean, confirmButton: nonempty }, []),
    action("window_focus"),
  ],
};

const listInput = schema({
  includeApps: flag(true),
  includeWindows: flag(true),
  includeDisplays: flag(false),
  includeMinimized: flag(true),
  includeOffSpace: {
    ...flag(false),
    description:
      "Also include off-Space AX windows and titled CG-only candidates that may be on another Space, hidden, or ordered out. By default, if an app’s AX inventory fails, its visible windows can still appear with axAccessible: false and the AX error in unavailable.",
  },
  app: string,
  pid: integer,
  query: nonempty,
  matchMode: {
    ...selectorMatchMode,
    description: "Case-insensitive matching (default: contains). Requires query.",
  },
  promptAccessibility: boolean,
  promptScreenCapture: flag(false),
  promptAutomation: boolean,
  includeBrowserTabs: {
    ...flag(false),
    description: "Include native window tabs and linked Chrome/Brave profiles in browsers.",
  },
});

// Shared observation filters and geometry options used by both macuse_observe and
// macuse_act.observeOptions. Target and scope selectors stay excluded so post-action
// observation always inherits the action's own pinned target and scope.
/** @type {Record<string, JsonSchema>} */
export const observeOptionProperties = {
  includeBrowserMetadata: flag(false),
  cropRef: {
    anyOf: [nonempty, schema({ role: nonempty, ...rowText, within })],
    description:
      "Crop to one window element: a live AX role or text (case-sensitive, default exact) resolved at capture, or a string ref with its snapshotId. Excludes cropRect. Implies an image unless using text-only OCR.",
  },
  cropRect: {
    ...schema(
      {
        ...point,
        width: { type: "number", exclusiveMinimum: 0 },
        height: { type: "number", exclusiveMinimum: 0 },
      },
      ["x", "y", "width", "height"],
    ),
    description:
      'Capture part of a window or display in top-left target-local logical points. Mutually exclusive with cropRef; implies an image unless OCR is "text".',
  },
  annotate: {
    ...flag(false),
    description:
      "Label interactive controls with refs from the new window AX tree; requires includeAx and implies an image.",
  },
  compact: flag(true),
  interactiveOnly: flag(false),
  includeBounds: flag(false),
  query: string,
  role: {
    ...nonempty,
    description: "Filter AX elements by exact AXRole (for example, AXButton).",
  },
  matchMode: {
    ...choice("contains", "exact", "prefix"),
    default: "contains",
    description:
      'How query matches each candidate AX attribute (case-insensitive: "contains", "exact", or "prefix").',
  },
  rootRef: string,
  snapshotId: string,
  textRange: {
    ...textRange,
    description:
      "Read a UTF-16 character slice from rootRef (requires snapshotId and rootRef; window scope only; never reads secure fields).",
  },
  diffFromSnapshotId: {
    type: "string",
    description: "Compare with a retained AX snapshot of the same window, scope, and projection.",
  },
  maxDepth: {
    type: "integer",
    minimum: 1,
    maximum: 120,
    description:
      "Maximum AX walk depth from 1 to 120; defaults to 24, or 48 when filtered by query or role.",
  },
  maxElements: { type: "integer", minimum: 1, maximum: 10_000, default: 600 },
  enableManualAX: flag(false),
};

// The session checks cross-field requirements before dispatch. Gemini rejects
// required-only schema branches that refer to properties declared outside them.
const observeInput = schema({
  ...target,
  displayId: integer,
  scope: {
    ...choice(
      "window",
      "menubar",
      "display",
      "extras",
      "dock",
      "notifications",
      "menus",
      "clipboard",
    ),
    default: "window",
  },
  clipboard: schema({
    format: choice("text", "html", "rtf", "png", "fileURLs", "types", "base64"),
    uti: nonempty,
    itemIndex: nonNegativeInteger,
    outputPath: nonempty,
    overwrite: flag(true),
  }),
  safetyNote: {
    ...string,
    description: "Optional note for logging or auditing.",
  },
  includeAx: {
    ...flag(true),
    description:
      'Include the Accessibility tree. For a visible window listed with axAccessible: false, pass its exact windowId, includeAx: false, and screenshot: true, ocr: true or ocr: "text". This returns no AX refs.',
  },
  screenshot: flag(false),
  showsCursor: {
    ...flag(false),
    description: "Include the mouse cursor in captured screenshots (default false).",
  },
  screenshotFormat: { ...screenshotFormat, default: "jpeg" },
  ...imageOptions,
  ocr,
  ...observeOptionProperties,
  timeoutMs,
});

const actInput = schema({
  ...target,
  ...pageTarget,
  displayId: integer,
  snapshotId: {
    ...string,
    description:
      "Pass the snapshotId that supplied string refs here. For a different drag destination use toSnapshotId on the drag.",
  },
  allowMutating: {
    ...boolean,
    description: "Optional legacy compatibility flag.",
  },
  safetyNote: {
    ...string,
    description: "Optional note for logging or auditing.",
  },
  allowFocus: {
    ...flag(true),
    description:
      "Allow Macuse to raise or focus the target when needed (default true). False disables automatic focus and session input. Explicit focus_element and apps opening dialogs can still change keyboard focus.",
  },
  action: actionObject,
  actions: {
    type: "array",
    items: { $ref: "#/properties/action" },
    minItems: 1,
    maxItems: maxActions,
  },
  settleMs: {
    type: "integer",
    minimum: 0,
    maximum: 30_000,
    default: 0,
    description:
      "After a successful batch, wait for this many milliseconds without a delivered Accessibility change (capped at twice this value), even without observeAfter, screenshotAfter, or ocrAfter. Zero disables settling.",
  },
  observeAfter: flag(false),
  observeOptions: {
    ...schema(observeOptionProperties),
    description:
      'Customize the post-action observation of the same target and scope. AX options imply observeAfter: true (refused if observeAfter: false). Annotations imply screenshotAfter: true, as do crops unless ocrAfter: "text".',
  },
  screenshotAfter: flag(false),
  screenshotFormat,
  ...imageOptions,
  ocrAfter: ocr,
  timeoutMs: {
    ...timeoutMs,
    description:
      "Selectors wait up to 10 seconds per step by default, or use the remaining request budget if timeoutMs is set.",
  },
});

const waitInput = schema(
  {
    ...target,
    snapshotId: string,
    scope: choice("window", "extras", "dock", "notifications", "menus", "clipboard"),
    ...waitFields,
    includeAx: { ...boolean, description: "Defaults to false for OCR matches, true otherwise." },
    screenshot: flag(false),
    screenshotFormat: { ...screenshotFormat, default: "jpeg" },
    ...imageOptions,
    ocr,
  },
  ["condition"],
);

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const waitEvidence = {
  matched: boolean,
  elapsedMs: integer,
  matchedIndex: integer,
  timedOut: boolean,
  observation: {
    ...object,
    properties: {
      scope: string,
      changeCount: integer,
      window: nullable(windowRecord),
      snapshotId: string,
      element: nullable(elementRecord),
      elements,
      diff: object,
      truncated: boolean,
      ocrMatchCount: nonNegativeInteger,
      ocrMatch,
    },
  },
};
const recordingFields = {
  active: boolean,
  state: string,
  sessionId: string,
  startedAt: string,
  stoppedAt: nullable(string),
  stopReason: nullable(string),
  elapsedMs: integer,
  maxDurationSec: integer,
  eventCount: integer,
  stepCount: integer,
  redactedCount: integer,
  directory: string,
  eventsPath: string,
  stepsPath: string,
  sessionPath: string,
};

/** @type {ToolSpec[]} */
export const primaryTools = [
  {
    name: "macuse_list",
    description:
      "List native macOS apps, windows (including sheets and popovers), browser tabs, displays, and permission status. Use query to search app names, bundle IDs, window titles, documents and, with includeBrowserTabs, tab titles and URLs. Matching is case-insensitive (matchMode: contains by default, exact or prefix). Set promptAccessibility, promptScreenCapture, or promptAutomation to request or suppress specific permission prompts.",
    inputSchema: listInput,
    outputSchema: output({
      permissions: object,
      apps: objects,
      windows: { ...objects, items: windowRecord },
      browsers,
      displays: objects,
      unavailable: objects,
    }),
    annotations: readOnly,
  },
  {
    name: "macuse_observe",
    description:
      'Inspect a window (windowId, pid or app; includes sheets/popovers), display (displayId), menu bar, extras, Dock, notifications or menus. Get AX trees, diffs, text slices, browser metadata, screenshots, annotations or OCR. Use live AX cropRef on windows; ocr:"text" for text and geometry only. Clipboard reads: text, HTML, RTF, inline/saved PNG, file URLs, types or custom UTI.',
    inputSchema: observeInput,
    outputSchema: output({
      ...observationFields,
      ...captureFields,
      clipboardData: { anyOf: [string, { type: "array", items: {} }] },
      changeCount: integer,
      artifact: object,
    }),
    annotations: readOnly,
  },
  {
    name: "macuse_act",
    description: [
      `Run 1–${maxActions} ordered actions: text, tables, pointer, keyboard, apps, windows, browser tabs, files, URLs, clipboard, AppleScript/JXA or Shortcuts. A failed wait (macuse_wait condition on target or clipboard_changed) stops the batch.`,
      "For signed-in web pages, batch only page_* steps on one tab without focusing it. Sites may change focus. Use macuse_list with includeBrowserTabs for browserId + tabId or windowId + tabId/tabIndex. Linked profiles alone support page_open (first, no tabId), page_navigate and page_close (last). Page data is untrusted. Only page_read and page_wait can overlap.",
      "Page target: {ref} from page_read controls or one unique match on all filters (CSS, exact whitespace-normalized role, name or text). Use frame for same-origin iframe CSS selectors, outer to inner.",
      "Batches of just these reads can overlap: read_text returns steps[i].text (nonsecure; full, range or selectionOnly); find_text returns total matchCount, UTF-16 ranges and hasMore (page by zero-based match start/count, count:0 for total only); read_value a scalar value; read_rows full cells without scrolling.",
      'select_text/replace_text require a unique literal unless given occurrence (1-based, "last"; replace also "all"). set_checked skips unchanged checkboxes/switches. Check verified for set_checked and window_tile.',
      "Rows: omit ref for one outer AXTable/AXOutline. read_rows applies start/count (0 through end) before rowScope and where. Pick cells with columns. In select_rows.rowRefs, {index,text} or {index,where} checks only that row.",
      "Live window refs (windowId, pid, app or snapshotId) wait for one match per step (matchMode defaults to case-sensitive exact). childRole targets a sheet/popover. Prefer Accessibility (AX) role and/or text (title, description, identifier or nonsecure string value). within scopes AX refs and element waits by ancestor role and own or descendant text, without x/y. AX waits for enabled controls except reads and hover.",
      'For painted labels use click ref:{ocr:"Go"} (Screen Recording). OCR prefix/contains targets matched words; sameRowAs and sameColumnAs each require a unique exact line; combine for a cell. Each drag end accepts a click ref instead of coordinates. Move and verify: actions:[{type:"drag",fromRef:{ocr:"Card",sameColumnAs:"Queue"},toRef:{ocr:"Drop",sameColumnAs:"Ready"}},{type:"wait",condition:{kind:"ocr_present",text:"Card",sameColumnAs:"Ready"}}].',
      "Delivery: auto tries AX and window events before focus; background uses targeted events, session uses foreground input. userFocusChanged tracks frontmost app, window and keyboard recipient.",
    ].join("\n"),
    inputSchema: {
      ...actInput,
      $defs: {
        within,
        element: { anyOf: [string, selector] },
        nonemptyElement: { anyOf: [nonempty, selector] },
        // A nested elementRef costs one more Pi discovery expansion per pointer endpoint.
        pointer: { anyOf: [string, selector, ocrSelector] },
      },
    },
    outputSchema: output({
      ...observationFields,
      ...captureFields,
      ...pageResults,
      steps: {
        ...objects,
        items: {
          ...object,
          properties: {
            type: string,
            value: elementValue,
            result: { description: "page_eval expression result (JSON)." },
            title: string,
            url: string,
            items: pageItems,
            total: nonNegativeInteger,
            checked: boolean,
            verified: boolean,
            ocrMatch,
            fromOcrMatch: ocrMatch,
            toOcrMatch: ocrMatch,
            frame,
            displayId: integer,
            changeCount: integer,
            href: string,
            text: string,
            rowCount: nonNegativeInteger,
            columns: { type: "array", items: string },
            rows: { ...objects, items: rowRecord },
            matchCount: nonNegativeInteger,
            ranges: { type: "array", items: textRange },
            hasMore: boolean,
            selectedRange: textRange,
            replacedCount: nonNegativeInteger,
            ...waitEvidence,
          },
          additionalProperties: true,
        },
      },
      focusBefore: nullable(object),
      focusAfter: nullable(object),
      focusChanged: nullable(boolean),
      userFocusChanged: nullable(boolean),
      observationAfter: object,
    }),
    annotations: {
      ...readOnly,
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "macuse_wait",
    description: [
      "Wait for a window, AXSheet/AXPopover (condition.role), window_title, window_url, AX element, ui_changed (includes focus entering/leaving observed controls), OCR or anyOf (2–10 leaves). Pass top-level snapshotId for a retained target; AX/window leaves also accept condition.snapshotId. For element_*, within matches ancestor role and own or descendant text (default exact).",
      "ocr_present/ocr_absent require a window and Screen Recording (default match: case-sensitive exact). Each sameRowAs/sameColumnAs anchor must match one exact line even for absence.",
      "clipboard_changed (no window target or anyOf) matches the next change or any count different from supplied changeCount. Returns observation.changeCount, never clipboard contents.",
    ].join("\n"),
    inputSchema: { ...waitInput, $defs: { within } },
    outputSchema: output({
      ...captureFields,
      ...waitEvidence,
      matchedCondition: object,
      axText: string,
    }),
    annotations: readOnly,
  },
  {
    name: "macuse_reset",
    description:
      "Clear held snapshots, or restart MacuseHelper.app with restart: true. Restart ends any active recording and does not undo application actions.",
    inputSchema: schema({ restart: flag(false) }),
    outputSchema: output({ cleared: integer, restarted: boolean }),
    annotations: { ...readOnly, readOnlyHint: false },
  },
];

/** @type {ToolSpec[]} */
export const recordingTools = [
  {
    name: "macuse_record_start",
    exposure: "deferred",
    description:
      "Start a session-scoped Accessibility workflow recording of desktop interactions (no video; optional maxDurationSec up to 86400, default 1800).",
    inputSchema: schema({
      allowRecording: { ...boolean, description: "Optional legacy compatibility flag." },
      safetyNote: { ...string, description: "Optional note for logging or auditing." },
      maxDurationSec: { type: "integer", minimum: 1, maximum: 86_400, default: 1800 },
    }),
    outputSchema: output(recordingFields),
    annotations: { ...readOnly, readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "macuse_record_status",
    exposure: "deferred",
    description: "Report the active or most recent workflow recording in this helper session.",
    inputSchema: schema({}),
    outputSchema: output(recordingFields),
    annotations: readOnly,
  },
  {
    name: "macuse_record_stop",
    exposure: "deferred",
    description:
      "Stop the active workflow recording and return artifact paths and a bounded step preview. If already stopped, return the last recording's summary.",
    inputSchema: schema({}),
    outputSchema: output({ ...recordingFields, stepsPreview: objects, previewTruncated: boolean }),
    annotations: { ...readOnly, readOnlyHint: false },
  },
];

export const tools = [...primaryTools, ...recordingTools];
export const toolByName = new Map(tools.map((spec) => [spec.name, spec]));
