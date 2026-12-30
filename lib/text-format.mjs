/**
 * First nonempty text value, or null. Preserves the explicit `||` fallback order
 * for null and empty-string values.
 * @param {(string | null | undefined)[]} values
 * @returns {string | null}
 */
export const firstText = (values) =>
  values.find((value) => typeof value === "string" && value.length > 0) ?? null;

/**
 * Render any report cell value as text. Primitives keep their String()
 * representation; composite values render as JSON instead of `[object Object]`.
 * @param {unknown} value
 * @returns {string}
 */
function cellText(value) {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    const json = /** @type {unknown} */ (JSON.stringify(value));
    return typeof json === "string" ? json : "[object]";
  } catch {
    return "[object]";
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function markdownEscape(value) {
  return cellText(value)
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replace(/\r\n|\r|\n/gu, "<br>");
}

/**
 * @param {unknown[]} headers
 * @param {unknown[][]} rows
 * @returns {string}
 */
export function markdownTable(headers, rows) {
  const header = `| ${headers.map(markdownEscape).join(" | ")} |`;
  const sep = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map(markdownEscape).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}
