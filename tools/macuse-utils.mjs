import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "..");

/** Canonical package version. Single source of truth; read from package.json once. */
export const VERSION = (() => {
  try {
    const pkg = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"))
    );
    if (typeof pkg === "object" && pkg !== null && "version" in pkg) {
      const version = pkg.version;
      if (typeof version === "string") {
        return version;
      }
    }
  } catch {
    // Fall through; readFileSync failure is unrecoverable for a tool run from the repo.
  }
  throw new Error(`macuse: could not read version from ${resolve(REPO_ROOT, "package.json")}`);
})();

/**
 * @param {string} path
 * @returns {void}
 */
export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

/**
 * @param {string} path
 * @param {unknown} value
 * @returns {void}
 */
export function writeJsonFile(path, value) {
  ensureDir(dirname(path));
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * First nonempty text value, or null. Preserves the explicit `||` fallback order
 * for null and empty-string values.
 * @param {(string | null | undefined)[]} values
 * @returns {string | null}
 */
export const firstText = (values) =>
  values.find((value) => typeof value === "string" && value.length > 0) ?? null;

/**
 * Normalize spawn output. Node types declare stdout/stderr as strings, but a
 * failed spawn returns undefined at runtime.
 * @param {string | undefined} value
 * @returns {string}
 */
const spawnText = (value) => value ?? "";

/**
 * @param {string} name
 * @param {string} command
 * @param {string[]} [args]
 * @param {import("./macuse-utils.mjs").RunCommandOptions} [opts]
 * @returns {import("./macuse-utils.mjs").RunCommandResult}
 */
export function runCommand(name, command, args = [], opts = {}) {
  const started = Date.now();
  const cwd = opts.cwd ?? REPO_ROOT;
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...opts.env },
    encoding: "utf8",
    input: opts.input,
    timeout: opts.timeoutMs ?? 120_000,
    maxBuffer: opts.maxBuffer ?? 20 * 1024 * 1024,
  });
  return {
    name,
    command,
    args,
    cwd,
    durationMs: Date.now() - started,
    status: result.status,
    signal: result.signal,
    error: result.error ? result.error.message : null,
    stdout: spawnText(result.stdout),
    stderr: spawnText(result.stderr),
    ok: !result.error && result.status === 0,
  };
}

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
  return cellText(value).replace(/\|/g, "\\|").replace(/\n/g, "<br>");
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
