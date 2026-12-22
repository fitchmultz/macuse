import { isObject } from "./guards.mjs";
import {
  action,
  boolean,
  choice,
  integer,
  maxUploadMiB,
  nonempty,
  nullable,
  number,
  object,
  objects,
  position,
  schema,
  string,
} from "./tool-schema.mjs";

const positive = { ...position, minimum: 1 };
export const pageTarget = {
  browserId: {
    ...nonempty,
    description: "Linked profile from macuse_list. Omit only for a single link or with windowId.",
  },
  tabId: {
    ...nonempty,
    description: "Tab for all page_* steps. Required unless opening a tab or using tabIndex.",
  },
  tabIndex: {
    ...positive,
    description: "One-based tab in windowId instead of tabId. Use this for Safari.",
  },
};
const target = {
  anyOf: [
    schema({ ref: nonempty }, ["ref"]),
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
  action(
    "page_read",
    {
      frame,
      format: { ...choice("controls", "text", "links", "rows", "frames"), default: "controls" },
      css: { ...nonempty, description: "CSS scope for this read." },
      query: { ...nonempty, description: "Case-insensitive substring filter." },
      start: { ...position, description: "Zero-based offset in items or UTF-16 units for text." },
      count: positive,
    },
    [],
  ),
  action("page_click", { target, frame }, ["target"]),
  action("page_fill", { target, frame, value: string }, ["target", "value"]),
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
      key: nonempty,
      modifiers: { type: "array", items: choice("alt", "control", "meta", "shift") },
    },
    ["key"],
  ),
  {
    ...action(
      "page_scroll",
      { target, dx: number, dy: number, to: choice("top", "bottom", "center") },
      [],
    ),
    minProperties: 2,
    description: "Scroll a target into view or supply dx, dy or to.",
  },
  {
    ...action(
      "page_upload",
      {
        target,
        path: nonempty,
        paths: { type: "array", items: nonempty, minItems: 1 },
      },
      ["target"],
    ),
    // type + target + exactly one path field. A required-only oneOf makes
    // Pi lose the entire action union and is rejected by Gemini.
    minProperties: 3,
    maxProperties: 3,
    description: `Set a file input from local path or paths (${maxUploadMiB} MiB total). The site may upload the files immediately.`,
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
        description: "Test exactly one target, text substring or URL substring.",
      },
      timeoutMs: positive,
    },
    [],
  ),
  action("page_eval", {
    expression: {
      ...nonempty,
      description:
        "One JavaScript expression returning JSON in step.result. Linked profiles require the unpacked extension with Allow User Scripts (Store installs support bundled page_* actions only) and can await promises. Apple Events is synchronous.",
    },
  }),
];

export const pageActionNames = pageActions.map(({ title }) => title);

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
  isObject(step) && typeof step.type === "string" && step.type.startsWith("page_");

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

/** @param {Record<string, unknown> & {type: string}} step @param {boolean} native */
function validatePageStep(step, native) {
  const { type } = step;
  if (native && ["page_open", "page_close", "page_navigate"].includes(type)) {
    throw new Error(`${type} requires a linked profile, not windowId.`);
  }
  if (
    type === "page_wait" &&
    [step.target, step.text, step.url].filter((field) => field !== undefined).length !== 1
  ) {
    throw new Error("page_wait requires exactly one of target, text or url.");
  }
  if (type !== "page_wait" && typeof step.url === "string") {
    const protocol = URL.parse(step.url)?.protocol;
    if (protocol !== "http:" && protocol !== "https:") {
      throw new Error(`${type} requires an absolute HTTP or HTTPS URL.`);
    }
  }
}

/** @param {unknown[]} batch @param {Record<string, unknown>} params */
export function validatePageBatch(batch, params) {
  if (!batch.every(isPageAction)) {
    throw new Error("Do not mix page_* and native actions in one batch.");
  }
  const unsupported = Object.keys(params).find((key) => !pageOptions.has(key));
  if (unsupported !== undefined) {
    throw new Error(`${unsupported} is not supported with page_* actions.`);
  }
  for (const [index, step] of batch.entries()) {
    if (step.type === "page_open" && index !== 0) {
      throw new Error("page_open must be first.");
    }
    if (step.type === "page_close" && index !== batch.length - 1) {
      throw new Error("page_close must be last.");
    }
    validatePageStep(step, params.windowId !== undefined);
  }
  validatePageTarget(params, batch[0]?.type === "page_open");
}
