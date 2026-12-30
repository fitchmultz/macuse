import { isObject } from "./guards.mjs";
import {
  action,
  boolean,
  choice,
  integer,
  nonempty,
  nullable,
  number,
  object,
  objects,
  position,
  schema,
  string,
  timeoutMs,
} from "./tool-schema.mjs";

const positive = { ...position, minimum: 1 };
export const pageTarget = {
  browserId: {
    ...nonempty,
    description: "From macuse_list. Optional for one link except page_enter_code.",
  },
  tabId: {
    ...nonempty,
    description: "Required unless using page_open or tabIndex.",
  },
  tabIndex: {
    ...positive,
    description: "1-based tab in windowId (Safari).",
  },
};
const reference = schema({ ref: nonempty }, ["ref"]);
const target = {
  anyOf: [
    reference,
    {
      ...schema({ css: nonempty, role: nonempty, name: nonempty, text: nonempty }),
      title: "PageSelector",
      minProperties: 1,
    },
  ],
};
const frame = { type: "array", items: nonempty };
const url = { ...nonempty, description: "Absolute HTTP(S) URL." };

export const pageActions = [
  action("page_open", { url }),
  action("page_navigate", { url }),
  action("page_close"),
  action("page_show"),
  action("page_return"),
  action(
    "page_read",
    {
      frame,
      format: { ...choice("controls", "text", "links", "rows", "frames"), default: "controls" },
      css: { ...nonempty, description: "Read scope." },
      query: { ...nonempty, description: "Case-insensitive substring." },
      start: { ...position, description: "0-based item or UTF-16 offset." },
      count: positive,
    },
    [],
  ),
  action("page_click", { target, frame }, ["target"]),
  action("page_fill", { target, frame, value: string }, ["target", "value"]),
  action("page_enter_code", { target: reference }),
  action(
    "page_select",
    {
      target,
      frame,
      value: { ...string, description: "Visible option label or value." },
    },
    ["target", "value"],
  ),
  action("page_check", { target, frame, checked: boolean }, ["target", "checked"]),
  action(
    "page_press",
    {
      target,
      frame,
      key: nonempty,
      modifiers: { type: "array", items: choice("alt", "control", "meta", "shift") },
    },
    ["key"],
  ),
  {
    ...action(
      "page_scroll",
      { target, frame, dx: number, dy: number, to: choice("top", "bottom", "center") },
      [],
    ),
    minProperties: 2,
    dependencies: { frame: { minProperties: 3 } },
    description: "Scroll a target into view or supply dx, dy or to.",
  },
  {
    ...action(
      "page_upload",
      {
        target,
        frame,
        path: nonempty,
        paths: { type: "array", items: nonempty, minItems: 1 },
      },
      ["target"],
    ),
    // Require one path field in addition to type, target and any frame.
    // A required-only oneOf breaks Pi action discovery and Gemini.
    minProperties: 3,
    dependencies: { frame: { minProperties: 4 }, path: { properties: { paths: false } } },
    description:
      "Set a file input from local path or paths. Linked requests must fit 64 MiB after base64 and JSON encoding. The site may upload the files immediately.",
  },
  action(
    "page_wait",
    {
      frame,
      target,
      text: nonempty,
      url: nonempty,
      state: {
        ...choice("present", "absent"),
        default: "present",
        description: "One target, text or URL substring.",
      },
      timeoutMs: { ...timeoutMs, ...positive },
    },
    [],
  ),
  action("page_eval", {
    expression: {
      ...nonempty,
      description:
        "JS expression → step.result (JSON). Linked: unpacked + Allow User Scripts (Reload); promises OK. Apple Events: synchronous.",
    },
  }),
];

export const pageActionNames = pageActions.map(({ title }) => title);
const pageActionNameSet = new Set(pageActionNames);

const tabFields = {
  tabId: string,
  title: string,
  url: string,
  selected: boolean,
  index: positive,
  browserWindowId: integer,
};
export const browsers = {
  ...objects,
  items: schema(
    {
      browserId: string,
      browser: string,
      extensionVersion: nullable(string),
      versionSkew: nullable(boolean),
      installation: choice("store", "unpacked", "unknown"),
      supportedActions: { type: "array", items: choice(...pageActionNames) },
      pageEvalAvailable: boolean,
      tabs: {
        ...objects,
        items: schema(
          { ...tabFields, discarded: boolean, frozen: boolean },
          Object.keys(tabFields),
        ),
      },
    },
    [
      "browserId",
      "browser",
      "extensionVersion",
      "versionSkew",
      "installation",
      "supportedActions",
      "tabs",
    ],
  ),
};
export const pageResults = {
  browserId: string,
  tabId: string,
  tabIndex: positive,
  windowId: integer,
  browserTabChanged: nullable(boolean),
  browserFocusChanged: nullable(boolean),
};
export const pageItems = {
  ...objects,
  items: {
    ...object,
    properties: {
      ref: string,
      role: string,
      name: string,
      text: string,
      href: string,
      src: string,
      title: string,
      value: string,
      values: { type: "array", items: string },
      selector: string,
      id: string,
      cells: { type: "array", items: string },
      sameOrigin: boolean,
      disabled: boolean,
      checked: boolean,
      selected: boolean,
      expanded: boolean,
      required: boolean,
      readOnly: boolean,
    },
  },
};

// The action union has already checked each discriminator before routing.
/** @param {unknown} step @returns {step is Record<string, unknown> & {type: `page_${string}`}} */
export const isPageAction = (step) =>
  isObject(step) && typeof step["type"] === "string" && step["type"].startsWith("page_");

const pageOptions = new Set([
  ...Object.keys(pageTarget),
  "windowId",
  "allowFocus",
  "allowMutating",
  "timeoutMs",
]);

/** @param {Record<string, unknown>} params @param {boolean} opening */
function validatePageTarget({ windowId, browserId, tabId, tabIndex }, opening) {
  if (windowId !== undefined) {
    if (browserId !== undefined) {
      throw new Error("Use browserId or windowId, not both.");
    }
    if ((tabId === undefined) === (tabIndex === undefined)) {
      throw new Error("With windowId, supply exactly one of tabId or tabIndex.");
    }
    return;
  }
  if (tabIndex !== undefined) {
    throw new Error("tabIndex requires windowId instead of a linked profile.");
  }
  if (opening && tabId !== undefined) {
    throw new Error("page_open creates a new tab; omit tabId.");
  }
  if (!opening && tabId === undefined) {
    throw new Error("Supply tabId or start with page_open.");
  }
}

/** @param {string} type @param {unknown} rawUrl */
function validatePageUrl(type, rawUrl) {
  if (type === "page_wait" || typeof rawUrl !== "string") {
    return;
  }
  const parsed = URL.parse(rawUrl);
  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname === ""
  ) {
    throw new Error(`${type} requires an absolute HTTP or HTTPS URL.`);
  }
}

/** @param {Record<string, unknown> & {type: string}} step @param {boolean} native */
function validatePageStep(step, native) {
  const { type } = step;
  if (!pageActionNameSet.has(type)) {
    throw new Error(`Unsupported page action: ${type}.`);
  }
  if (
    native &&
    [
      "page_open",
      "page_close",
      "page_navigate",
      "page_show",
      "page_return",
      "page_enter_code",
    ].includes(type)
  ) {
    throw new Error(`${type} requires a linked profile, not windowId.`);
  }
  if (
    type === "page_wait" &&
    [step["target"], step["text"], step["url"]].filter((field) => field !== undefined).length !== 1
  ) {
    throw new Error("page_wait requires exactly one of target, text or url.");
  }
  validatePageUrl(type, step["url"]);
}

/** @param {string} type @param {number} index @param {number} length @param {unknown} browserId */
function validatePageOrder(type, index, length, browserId) {
  if (type === "page_open" && index !== 0) {
    throw new Error("page_open must be first.");
  }
  if (type === "page_close" && index !== length - 1) {
    throw new Error("page_close must be last.");
  }
  if (type === "page_enter_code" && (length !== 1 || browserId === undefined)) {
    throw new Error("Use page_enter_code alone with a linked browserId and tabId.");
  }
}

/** @param {unknown[]} batch @param {Record<string, unknown>} params */
export function validatePageBatch(batch, params) {
  if (batch.length === 0) {
    throw new Error("Supply at least one page action.");
  }
  if (!batch.every(isPageAction)) {
    throw new Error("Do not mix page_* and native actions in one batch.");
  }
  const unsupported = Object.keys(params).find((key) => !pageOptions.has(key));
  if (unsupported !== undefined) {
    throw new Error(`${unsupported} is not supported with page_* actions.`);
  }
  for (const [index, step] of batch.entries()) {
    validatePageStep(step, params["windowId"] !== undefined);
    validatePageOrder(step.type, index, batch.length, params["browserId"]);
  }
  validatePageTarget(params, batch[0]?.type === "page_open");
}
