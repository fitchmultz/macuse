/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {unknown} value
 * @returns {value is unknown[]}
 */
export const isUnknownArray = (value) => Array.isArray(value);

/**
 * Pluck a nested value from an unknown result for assertion plumbing.
 *
 * @param {unknown} value
 * @param {...(string | number)} path
 * @returns {unknown}
 */
export const pick = (value, ...path) => {
  let current = value;
  for (const key of path) {
    if (typeof key === "number") {
      if (!isUnknownArray(current)) {
        return;
      }
      current = current[key];
    } else {
      if (!isRecord(current)) {
        return;
      }
      current = current[key];
    }
  }
  return current;
};
