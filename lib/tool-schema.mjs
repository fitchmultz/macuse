/** @typedef {import("./tools.mjs").JsonSchema} JsonSchema */
/** @typedef {import("./tools.mjs").ToolSpec} ToolSpec */

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function deepFreeze(value) {
  const seen = new WeakSet();
  /** @param {unknown} item */
  function freeze(item) {
    if (item === null || typeof item !== "object" || seen.has(item)) {
      return;
    }
    seen.add(item);
    for (const key of Reflect.ownKeys(item)) {
      freeze(Object.getOwnPropertyDescriptor(item, key)?.value);
    }
    Object.freeze(item);
  }
  freeze(value);
  return value;
}

/**
 * @template K
 * @template V
 * @param {readonly (readonly [K, V])[]} entries
 * @returns {ReadonlyMap<K, V>}
 */
export function readonlyMap(entries) {
  const map = new Map(entries);
  /** @type {ReadonlyMap<K, V>} */
  const view = {
    get size() {
      return map.size;
    },
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    forEach: (callback, thisArg) => {
      map.forEach((value, key) => {
        callback.call(thisArg, value, key, view);
      });
    },
    [Symbol.iterator]: () => map[Symbol.iterator](),
  };
  return Object.freeze(view);
}

/**
 * @template T
 * @param {readonly T[]} values
 * @returns {ReadonlySet<T>}
 */
export function readonlySet(values) {
  const set = new Set(values);
  /** @type {ReadonlySet<T>} */
  const view = {
    get size() {
      return set.size;
    },
    has: (value) => set.has(value),
    entries: () => set.entries(),
    keys: () => set.keys(),
    values: () => set.values(),
    forEach: (callback, thisArg) => {
      set.forEach((value, key) => {
        callback.call(thisArg, value, key, view);
      });
    },
    /**
     * @template U
     * @param {ReadonlySetLike<U>} other
     */
    union(other) {
      return set.union(other);
    },
    /**
     * @template U
     * @param {ReadonlySetLike<U>} other
     */
    intersection(other) {
      return set.intersection(other);
    },
    difference: (other) => set.difference(other),
    /**
     * @template U
     * @param {ReadonlySetLike<U>} other
     */
    symmetricDifference(other) {
      return set.symmetricDifference(other);
    },
    isSubsetOf: (other) => set.isSubsetOf(other),
    isSupersetOf: (other) => set.isSupersetOf(other),
    isDisjointFrom: (other) => set.isDisjointFrom(other),
    [Symbol.iterator]: () => set[Symbol.iterator](),
  };
  return Object.freeze(view);
}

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

/** @satisfies {JsonSchema} */
export const string = deepFreeze({ type: "string" });
/** @satisfies {JsonSchema} */
export const integer = deepFreeze({ type: "integer" });
export const nonNegativeInteger = deepFreeze({ ...integer, minimum: 0 });
/** @satisfies {JsonSchema} */
export const number = deepFreeze({ type: "number" });
// Pi truncates fractions for type: "integer". Use multipleOf to reject them in inputs.
export const wholeNumber = deepFreeze({ ...number, multipleOf: 1 });
export const positiveWholeNumber = deepFreeze({ ...wholeNumber, minimum: 1 });
export const position = deepFreeze({ ...wholeNumber, minimum: 0 });
/** @satisfies {JsonSchema} */
export const boolean = deepFreeze({ type: "boolean" });

/** @param {boolean} value */
export const flag = (value) => ({ type: "boolean", default: value });

/** @param {...string} values */
export const choice = (...values) => ({ type: "string", enum: values });

export const nonempty = deepFreeze({ ...string, minLength: 1 });
/** @satisfies {JsonSchema} */
export const milliseconds = deepFreeze({
  ...position,
  maximum: Number.MAX_SAFE_INTEGER,
});
export const timeoutMs = deepFreeze({ ...milliseconds, minimum: 1 });
export const point = deepFreeze({ x: number, y: number });

/**
 * @param {string} type
 * @param {Record<string, JsonSchema>} [fields]
 * @param {string[]} [required]
 * @returns {ToolSpec["inputSchema"] & {title: string}}
 */
export const action = (type, fields = {}, required = Object.keys(fields)) => ({
  ...schema({ type: { const: type, type: "string" }, ...fields }, ["type", ...required]),
  // Pi names objects, not unions. Share each branch between action and actions.
  title: type,
});

/** @satisfies {JsonSchema} */
export const object = deepFreeze({ type: "object" });
/** @satisfies {JsonSchema} */
export const objects = deepFreeze({ type: "array", items: object });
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

export const captureFields = deepFreeze({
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
});
export const rowRecord = deepFreeze(
  schema(
    {
      index: nonNegativeInteger,
      cells: { type: "array", items: string },
      columnIndices: {
        type: "array",
        items: nonNegativeInteger,
        description: "Source indices for compact cells on sparse rows without a known table width.",
      },
      selected: boolean,
    },
    ["index", "cells"],
  ),
);
export const windowRecord = deepFreeze({
  ...object,
  title: "AXWindow",
  properties: {
    windowId: nullable(integer),
    pid: integer,
    appName: nullable(string),
    title: nullable(string),
    role: nullable(string),
    isFocused: boolean,
    axAccessible: boolean,
  },
});
export const elementValue = deepFreeze({ anyOf: [string, number, boolean] });
export const elementRecord = deepFreeze({
  ...object,
  title: "AXElement",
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
});
export const elements = deepFreeze({ ...objects, items: elementRecord });
export const frame = deepFreeze(
  schema({ ...point, width: number, height: number }, ["x", "y", "width", "height"]),
);
const ocrMatchFields = {
  text: string,
  confidence: number,
  frame,
  center: schema(point, ["x", "y"]),
};
export const ocrMatch = deepFreeze({
  ...schema(ocrMatchFields, Object.keys(ocrMatchFields)),
  title: "OCRMatch",
});

export const observationFields = deepFreeze({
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
});
