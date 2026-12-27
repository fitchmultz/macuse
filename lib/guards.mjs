/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const objectCtorString = Function.prototype.toString.call(Object);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isPlainObject = (value) => {
  if (!isObject(value)) {
    return false;
  }
  const proto = /** @type {unknown} */ (Object.getPrototypeOf(value));
  if (proto === null || proto === Object.prototype) {
    return true;
  }
  if (typeof proto !== "object" || Object.getPrototypeOf(proto) !== null) {
    return false;
  }
  const ctor = /** @type {unknown} */ (
    Object.getOwnPropertyDescriptor(proto, "constructor")?.value
  );
  return (
    typeof ctor === "function" &&
    ctor.prototype === proto &&
    Function.prototype.toString.call(ctor) === objectCtorString
  );
};

/**
 * @param {unknown} value
 * @returns {value is unknown[]}
 */
export const isUnknownArray = (value) => Array.isArray(value);
