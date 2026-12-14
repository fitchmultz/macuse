/** @typedef {import("@modelcontextprotocol/sdk/validation").JsonSchemaType} JsonSchema */
/** @typedef {import("./tools.mjs").ToolSpec} ToolSpec */

/**
 * @param {Record<string, JsonSchema>} properties
 * @param {string[]} [required]
 * @returns {ToolSpec["inputSchema"]}
 */
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/** @type {JsonSchema} */
const string = { type: "string" };
/** @type {JsonSchema} */
const integer = { type: "integer" };
/** @type {JsonSchema} */
const number = { type: "number" };
/** @type {JsonSchema} */
const boolean = { type: "boolean" };

/** @param {boolean} value @returns {JsonSchema} */
const flag = (value) => ({ type: "boolean", default: value });

/** @param {...string} values @returns {JsonSchema} */
const choice = (...values) => ({ type: "string", enum: values });

const target = { windowId: integer, pid: integer, app: string };
const ref = { ref: string };
const point = { x: number, y: number };
/** @type {JsonSchema} */
const modifiers = { type: "array", items: string };
const screenshotFormat = choice("jpeg", "png");
/** @type {JsonSchema} */
const screenshotQuality = { type: "number", minimum: 0.1, maximum: 1 };
/** @type {JsonSchema} */
const imageDimension = { type: "integer", minimum: 256, maximum: 4096, default: 1920 };
/** @type {JsonSchema} */
const timeoutMs = { type: "integer", minimum: 1 };
/** @type {JsonSchema} */
const saveImagePath = {
  type: "string",
  minLength: 1,
  description:
    "Save the returned screenshot at this path (relative to cwd; ~ expands). Never overwrites.",
};

/**
 * @param {string} type
 * @param {Record<string, JsonSchema>} [fields]
 * @param {string[]} [required]
 * @returns {JsonSchema}
 */
const action = (type, fields = {}, required = Object.keys(fields)) =>
  schema({ type: { const: type, type: "string" }, ...fields }, ["type", ...required]);

const nonempty = { ...string, minLength: 1 };
const clipboardItem = {
  ...schema({
    text: string,
    html: string,
    rtfPath: nonempty,
    pngPath: nonempty,
    fileURL: nonempty,
  }),
  minProperties: 1,
};
const globalActions = {
  sleep: action("sleep", { ms: integer }),
  launch_app: action("launch_app", { app: string, newInstance: boolean, activate: boolean }, [
    "app",
  ]),
  clipboard_write: action("clipboard_write", {
    items: { type: "array", items: clipboardItem, minItems: 1 },
  }),
  open_url: action(
    "open_url",
    { url: nonempty, application: nonempty, windowId: { ...integer, minimum: 1 }, newTab: boolean },
    ["url"],
  ),
  open_file: action("open_file", { path: nonempty, application: nonempty }, ["path"]),
  run_shortcut: action(
    "run_shortcut",
    {
      shortcut: nonempty,
      inputPaths: { type: "array", items: nonempty },
      outputPath: nonempty,
      outputType: nonempty,
    },
    ["shortcut"],
  ),
};

/** @param {Record<string, unknown>} step */
export const isGlobalAction = ({ type, windowId }) =>
  typeof type === "string" &&
  Object.hasOwn(globalActions, type) &&
  !(type === "open_url" && windowId !== undefined);

/** @type {JsonSchema} */
const actionObject = {
  oneOf: [
    action("press", ref),
    action("action", { ...ref, name: string }),
    action("select_menu", {
      path: { type: "array", minItems: 2, items: { type: "string", minLength: 1 } },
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
    action("set_selected_range", {
      ref: nonempty,
      location: { type: "integer", minimum: 0 },
      length: { type: "integer", minimum: 0 },
    }),
    action("select_rows", {
      ref: nonempty,
      rowRefs: { type: "array", items: nonempty },
    }),
    action("set_disclosing", {
      ref: nonempty,
      disclosing: boolean,
    }),
    action("focus_element", ref),
    action("scroll_to_visible", ref),
    action(
      "click",
      {
        ...ref,
        ...point,
        button: choice("left", "right", "middle"),
        clickCount: integer,
        modifiers,
        durationMs: integer,
      },
      [],
    ),
    action(
      "drag",
      {
        fromRef: string,
        fromX: number,
        fromY: number,
        toRef: string,
        toX: number,
        toY: number,
        modifiers,
        durationMs: integer,
      },
      [],
    ),
    action(
      "scroll",
      {
        ...ref,
        ...point,
        direction: choice("up", "down", "left", "right"),
        amount: number,
        modifiers,
      },
      ["direction"],
    ),
    action("type", { text: string, ...ref }, ["text"]),
    action("key", { key: string, modifiers, durationMs: integer }, ["key"]),
    action("paste", { text: string, format: choice("text", "md", "html"), ...ref }, ["text"]),
    ...Object.values(globalActions),
    action("navigate_url", { url: nonempty, newTab: boolean }, ["url"]),
    action("window_move", point),
    action("window_resize", { width: number, height: number }),
    action("window_minimize", { minimized: boolean }, []),
    action("window_close", { confirmSheet: boolean }, []),
    action("window_focus"),
  ],
};

const listInput = schema({
  includeApps: flag(true),
  includeWindows: flag(true),
  includeDisplays: flag(false),
  includeMinimized: flag(true),
  app: string,
  pid: integer,
  promptAccessibility: boolean,
  promptScreenCapture: flag(false),
  promptAutomation: boolean,
  includeBrowserTabs: flag(false),
});

// Shared observation filters and geometry options used by both macuse_observe and
// macuse_act.observeOptions. Target and scope selectors stay excluded so post-action
// observation always inherits the action's own pinned target and scope.
/** @type {Record<string, JsonSchema>} */
export const observeOptionProperties = {
  includeBrowserMetadata: flag(false),
  cropRef: {
    ...string,
    minLength: 1,
    description:
      "Capture a window element's bounds using a previous window snapshotId. Mutually exclusive with cropRect; implies an image.",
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
      "Capture part of a window or display in top-left target-local logical points. Mutually exclusive with cropRef; implies an image.",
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
    ...schema(
      {
        location: { type: "integer", minimum: 0 },
        length: { type: "integer", minimum: 0 },
      },
      ["location", "length"],
    ),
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
    maximum: 60,
    description:
      "Maximum AX walk depth from 1 to 60; defaults to 24, or 48 when filtered by query or role.",
  },
  maxElements: { type: "integer", minimum: 1, maximum: 2000, default: 600 },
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
  clipboard: schema(
    {
      format: choice("text", "html", "rtf", "png", "fileURLs"),
      itemIndex: { type: "integer", minimum: 0 },
      outputPath: nonempty,
    },
    ["format"],
  ),
  safetyNote: {
    ...string,
    pattern: "\\S",
    description: "Required for an authorized clipboard read.",
  },
  includeAx: flag(true),
  screenshot: flag(false),
  screenshotFormat: { ...screenshotFormat, default: "jpeg" },
  screenshotQuality,
  maxImageDimension: imageDimension,
  ocr: flag(false),
  ...observeOptionProperties,
  saveImagePath,
  timeoutMs,
});

const actInput = schema(
  {
    ...target,
    snapshotId: string,
    allowMutating: { type: "boolean", const: true },
    safetyNote: {
      type: "string",
      pattern: "\\S",
      description: "Name the authorized target, intended effect, and stop boundary.",
    },
    allowFocus: {
      ...flag(false),
      description: "Opt in only when raising the target or changing key focus is authorized.",
    },
    action: actionObject,
    actions: { type: "array", items: actionObject, minItems: 1, maxItems: 25 },
    settleMs: {
      type: "integer",
      minimum: 0,
      maximum: 5000,
      default: 0,
      description:
        "After a successful batch, wait for this many milliseconds without a delivered Accessibility change (capped at twice this value), even without observeAfter, screenshotAfter, or ocrAfter. Zero disables settling.",
    },
    observeAfter: flag(false),
    observeOptions: {
      ...schema(observeOptionProperties),
      description:
        "Filter or customize the post-action observation of the action's own target and scope. AX options imply observeAfter: true (refused if observeAfter: false); cropRef, cropRect, or annotate: true imply screenshotAfter: true.",
    },
    screenshotAfter: flag(false),
    screenshotFormat,
    screenshotQuality,
    maxImageDimension: imageDimension,
    ocrAfter: flag(false),
    saveImagePath,
    timeoutMs,
  },
  ["allowMutating", "safetyNote"],
);

const waitMatchMode = {
  ...choice("contains", "exact", "prefix"),
  description:
    'How condition.text matches on element_*, window_title, and window_url waits (case-sensitive: "contains", "exact", or "prefix"; defaults to "contains"). Requires condition.text.',
};

const leafWaitCondition = schema(
  {
    kind: choice(
      "window_present",
      "window_absent",
      "title_contains",
      "document_contains",
      "window_title",
      "window_url",
      "element_present",
      "element_absent",
      "element_value",
      "element_enabled",
    ),
    text: string,
    matchMode: waitMatchMode,
    role: string,
    title: string,
    value: {},
    ...ref,
    snapshotId: string,
  },
  ["kind"],
);

const waitInput = schema(
  {
    ...target,
    snapshotId: string,
    scope: { ...choice("window", "extras", "dock", "notifications", "menus"), default: "window" },
    condition: schema(
      {
        kind: choice(
          "window_present",
          "window_absent",
          "title_contains",
          "document_contains",
          "window_title",
          "window_url",
          "element_present",
          "element_absent",
          "element_value",
          "element_enabled",
          "anyOf",
        ),
        conditions: {
          type: "array",
          minItems: 2,
          maxItems: 10,
          items: leafWaitCondition,
          description:
            '2 to 10 leaf wait conditions to evaluate together when kind is "anyOf". Nested "anyOf" is not allowed.',
        },
        text: string,
        matchMode: waitMatchMode,
        role: string,
        title: string,
        value: {},
        ...ref,
        snapshotId: string,
      },
      ["kind"],
    ),
    timeoutMs: { ...timeoutMs, default: 10_000, maximum: 120_000 },
    intervalMs: {
      type: "integer",
      default: 150,
      minimum: 50,
      maximum: 5000,
      description:
        "Fallback polling interval in milliseconds. Accessibility notifications can trigger an earlier check; bursts are coalesced.",
    },
    includeAx: flag(true),
    screenshot: flag(false),
    screenshotFormat: { ...screenshotFormat, default: "jpeg" },
    screenshotQuality,
    maxImageDimension: imageDimension,
    ocr: flag(false),
    saveImagePath,
  },
  ["condition"],
);

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** @type {JsonSchema} */
const object = { type: "object" };
/** @type {JsonSchema} */
const objects = { type: "array", items: object };
/** @param {JsonSchema} value @returns {JsonSchema} */
const nullable = (value) => ({ anyOf: [value, { type: "null" }] });

const resultFields = {
  tool: string,
  isError: boolean,
  error: nullable({
    type: "object",
    properties: { message: string, code: string },
    required: ["message"],
  }),
  dispatched: nullable(boolean),
  outcome: nullable(choice("not_dispatched", "unknown")),
  steps: objects,
  completedCount: nullable(integer),
  totalCount: nullable(integer),
  savedImage: nullable(
    schema(
      {
        path: string,
        bytes: integer,
        sha256: string,
        mimeType: string,
        width: integer,
        height: integer,
      },
      ["path", "bytes", "sha256", "mimeType", "width", "height"],
    ),
  ),
};

/**
 * Native records can contain additional evidence specific to the target or action.
 * @param {Record<string, JsonSchema>} properties
 * @returns {ToolSpec["outputSchema"]}
 */
const output = (properties) => ({
  type: "object",
  properties: { ...resultFields, summary: string, mcpNotice: string, ...properties },
  required: Object.keys(resultFields),
});

const captureFields = {
  screenshot: nullable(object),
  ocr: objects,
  image: {
    ...schema({ type: choice("image"), data: string, mimeType: string }, [
      "type",
      "data",
      "mimeType",
    ]),
    description: "Pi codemode only. MCP clients read the image block in content.",
  },
};
const observationFields = {
  scope: string,
  window: object,
  snapshotId: string,
  axText: string,
  elements: objects,
  diff: object,
  textSlice: object,
  focusedRef: nullable(string),
  truncated: boolean,
  unavailable: objects,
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
      "List native macOS apps, windows (including sheets and popovers), and displays. Window discovery can request Accessibility on first use; includeBrowserTabs can request Automation for each supported browser with windows. Set promptAccessibility or promptAutomation to false to suppress that request, or set prompt flags to true to request only those permissions explicitly.",
    inputSchema: listInput,
    outputSchema: output({
      permissions: object,
      apps: objects,
      windows: objects,
      displays: objects,
      unavailable: objects,
    }),
    annotations: readOnly,
  },
  {
    name: "macuse_observe",
    description:
      'Read a window (including sheets and popovers), app menu bar, display, non-window Accessibility scope ("extras", "dock", "notifications", or "menus"), or clipboard. Pass windowId, pid, app, displayId, or a non-window scope. Non-window AX scopes use Accessibility only; extras and menus optionally filter by owner pid or app. Use includeBrowserMetadata for native URL and tab metadata on a window. For an authorized clipboard read, use scope: "clipboard", clipboard.format, and safetyNote alone; PNG and RTF require clipboard.outputPath. Observe before acting.',
    inputSchema: observeInput,
    outputSchema: output({
      ...observationFields,
      ...captureFields,
      clipboardData: { anyOf: [string, objects] },
      artifact: object,
    }),
    annotations: readOnly,
  },
  {
    name: "macuse_act",
    description:
      "Apply authorized actions in order. Pass exactly one of action or actions. Use navigate_url or an open_url action with its own windowId for pinned browser navigation. Use refs from a fresh snapshot for element actions. Inspect unknown outcomes before proceeding; never automatically replay a dispatched action.",
    inputSchema: actInput,
    outputSchema: output({
      ...observationFields,
      ...captureFields,
      focusBefore: nullable(object),
      focusAfter: nullable(object),
      focusChanged: nullable(boolean),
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
    description:
      "Wait for a window, child AXSheet/AXPopover (condition.role), window title or URL (window_title/window_url), Accessibility element, or anyOf composite of 2 to 10 leaf conditions. For a retained target or ref, pass snapshotId or condition.snapshotId. Only non-absent window waits support screenshots and OCR.",
    inputSchema: waitInput,
    outputSchema: output({
      ...captureFields,
      matched: boolean,
      matchedIndex: integer,
      matchedCondition: object,
      timedOut: boolean,
      elapsedMs: integer,
      observation: object,
      axText: string,
    }),
    annotations: readOnly,
  },
  {
    name: "macuse_reset",
    description:
      "Clear held snapshots, or restart the owned MacuseHelper.app with restart:true. Restart ends active recording. Does not undo or replay application actions.",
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
      "Start a session-scoped workflow recording of desktop interactions. Requires exact user intent, allowRecording: true, and a concrete safetyNote. Uses Accessibility only; no video.",
    inputSchema: schema(
      {
        allowRecording: { type: "boolean", const: true },
        safetyNote: { type: "string", pattern: "\\S" },
        maxDurationSec: { type: "integer", minimum: 1, maximum: 1800, default: 1800 },
      },
      ["allowRecording", "safetyNote"],
    ),
    outputSchema: output(recordingFields),
    annotations: { ...readOnly, readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "macuse_record_status",
    exposure: "deferred",
    description:
      "Report the active or most recent workflow recording in this helper session. Status can reveal private activity.",
    inputSchema: schema({}),
    outputSchema: output(recordingFields),
    annotations: readOnly,
  },
  {
    name: "macuse_record_stop",
    exposure: "deferred",
    description:
      "Stop the active workflow recording and return private artifact paths and a bounded step preview. If already stopped, return the last recording's summary.",
    inputSchema: schema({}),
    outputSchema: output({ ...recordingFields, stepsPreview: objects, previewTruncated: boolean }),
    annotations: { ...readOnly, readOnlyHint: false },
  },
];

export const tools = [...primaryTools, ...recordingTools];
export const toolByName = new Map(tools.map((spec) => [spec.name, spec]));
