import { homedir } from "node:os";
import { resolve } from "node:path";
import { isObject, isUnknownArray } from "./guards.mjs";

const uriSchemePattern = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

/** @param {string} cwd @param {string} value */
const resolveLocalPath = (cwd, value) => resolve(cwd, value.replace(/^~(?=\/|$)/u, homedir()));

/** @param {string} cwd @param {string} value */
const resolveFileReference = (cwd, value) =>
  uriSchemePattern.test(value) ? value : resolveLocalPath(cwd, value);

/** @param {string} cwd @param {Record<string, unknown>} obj @param {string[]} keys */
function withResolvedKeys(cwd, obj, keys) {
  /** @type {Record<string, unknown>} */
  const updates = {};
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") {
      updates[key] = resolveLocalPath(cwd, value);
    }
  }
  return { ...obj, ...updates };
}

/** @param {Record<string, unknown>} item @param {string} cwd */
function resolveClipboardItemPaths(item, cwd) {
  const resolved = withResolvedKeys(cwd, item, ["rtfPath", "pngPath"]);
  const fileURL = item["fileURL"];
  return typeof fileURL === "string"
    ? { ...resolved, fileURL: resolveFileReference(cwd, fileURL) }
    : resolved;
}

/** @param {string} cwd @param {unknown[]} paths */
function resolveLocalPaths(cwd, paths) {
  return paths.map((path) => (typeof path === "string" ? resolveLocalPath(cwd, path) : path));
}

/** @param {Record<string, unknown>} step @param {string} cwd */
function resolveShortcutPaths(step, cwd) {
  const resolved = withResolvedKeys(cwd, step, ["outputPath"]);
  const inputPaths = step["inputPaths"];
  return isUnknownArray(inputPaths)
    ? { ...resolved, inputPaths: resolveLocalPaths(cwd, inputPaths) }
    : resolved;
}

/** @param {Record<string, unknown>} step @param {string} cwd */
function resolveWorkspacePaths(step, cwd) {
  const resolved = withResolvedKeys(cwd, step, ["path"]);
  const key = step["type"] === "launch_app" ? "app" : "application";
  const application = step[key];
  return typeof application === "string" && application.includes("/")
    ? { ...resolved, [key]: resolveLocalPath(cwd, application) }
    : resolved;
}

/** @param {unknown} step @param {string} cwd @returns {unknown} */
export function resolveActionPaths(step, cwd) {
  if (!isObject(step)) {
    return step;
  }
  const type = step["type"];
  if (typeof type === "string" && ["launch_app", "open_file", "open_url"].includes(type)) {
    return resolveWorkspacePaths(step, cwd);
  }
  if (type === "page_upload") {
    if (typeof step["path"] === "string") {
      return withResolvedKeys(cwd, step, ["path"]);
    }
    const paths = step["paths"];
    if (isUnknownArray(paths)) {
      return { ...step, paths: resolveLocalPaths(cwd, paths) };
    }
  }
  const items = step["items"];
  if (type === "clipboard_write" && isUnknownArray(items)) {
    return {
      ...step,
      items: items.map((item) => (isObject(item) ? resolveClipboardItemPaths(item, cwd) : item)),
    };
  }
  return type === "run_shortcut" ? resolveShortcutPaths(step, cwd) : step;
}

/** @param {Record<string, unknown>} params @param {string | undefined} cwd @returns {Record<string, unknown>} */
export function resolveObservePaths(params, cwd) {
  const clipboard = params["clipboard"];
  return cwd !== undefined && isObject(clipboard)
    ? { ...params, clipboard: withResolvedKeys(cwd, clipboard, ["outputPath"]) }
    : params;
}
