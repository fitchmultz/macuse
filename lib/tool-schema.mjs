/** @typedef {import("@modelcontextprotocol/sdk/validation").JsonSchemaType} JsonSchema */
/** @typedef {import("./tools.mjs").ToolSpec} ToolSpec */

/**
 * @param {Record<string, JsonSchema>} properties
 * @param {string[]} [required]
 * @returns {ToolSpec["inputSchema"]}
 */
export const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/** @type {JsonSchema} */
export const string = { type: "string" };
/** @type {JsonSchema} */
export const integer = { type: "integer" };
/** @type {JsonSchema} */
export const number = { type: "number" };
// Pi truncates fractions for type: "integer". Never round a target or position.
export const wholeNumber = { ...number, multipleOf: 1 };
export const position = { ...wholeNumber, minimum: 0 };
/** @type {JsonSchema} */
export const boolean = { type: "boolean" };

/** @param {boolean} value @returns {JsonSchema} */
export const flag = (value) => ({ type: "boolean", default: value });

/** @param {...string} values @returns {JsonSchema} */
export const choice = (...values) => ({ type: "string", enum: values });

export const nonempty = { ...string, minLength: 1 };
export const positiveInteger = { type: "integer", minimum: 1 };
/** @type {JsonSchema} */
export const timeoutMs = { type: "integer", minimum: 1 };
export const point = { x: number, y: number };
export const maxActions = 200;

/**
 * @param {string} type
 * @param {Record<string, JsonSchema>} [fields]
 * @param {string[]} [required]
 * @returns {JsonSchema}
 */
export const action = (type, fields = {}, required = Object.keys(fields)) => ({
  ...schema({ type: { const: type, type: "string" }, ...fields }, ["type", ...required]),
  // Pi discovery renders both action and actions. Name selector-bearing branches so
  // they are expanded only once within its 32-reference budget.
  ...(fields.ref || fields.fromRef || fields.condition || fields.frame
    ? { title: `Macuse_${type}` }
    : {}),
});

/** @type {JsonSchema} */
export const object = { type: "object" };
/** @type {JsonSchema} */
export const objects = { type: "array", items: object };
/** @param {JsonSchema} value @returns {JsonSchema} */
export const nullable = (value) => ({ anyOf: [value, { type: "null" }] });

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
export const output = (properties) => ({
  type: "object",
  properties: { ...resultFields, summary: string, mcpNotice: string, ...properties },
  required: Object.keys(resultFields),
});

export const captureFields = {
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
export const windowRecord = {
  ...object,
  properties: {
    windowId: nullable(integer),
    pid: integer,
    appName: nullable(string),
    title: nullable(string),
    role: nullable(string),
    isFocused: boolean,
    axAccessible: boolean,
  },
};
export const elementValue = { anyOf: [string, number, boolean] };
export const elementRecord = {
  ...object,
  properties: {
    ref: string,
    role: string,
    title: nullable(string),
    description: nullable(string),
    identifier: nullable(string),
    value: elementValue,
    actions: { type: "array", items: string },
    enabled: nullable(boolean),
    settable: boolean,
  },
};
export const elements = { ...objects, items: elementRecord };
export const frame = schema({ ...point, width: number, height: number }, [
  "x",
  "y",
  "width",
  "height",
]);
const ocrMatchFields = {
  text: string,
  confidence: number,
  frame,
  center: schema(point, ["x", "y"]),
};
export const ocrMatch = {
  ...schema(ocrMatchFields, Object.keys(ocrMatchFields)),
  title: "OCRMatch",
};

export const observationFields = {
  scope: string,
  window: windowRecord,
  snapshotId: string,
  axText: string,
  elements,
  diff: object,
  textSlice: object,
  focusedRef: nullable(string),
  truncated: boolean,
  unavailable: objects,
};
