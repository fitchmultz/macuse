import { readFileSync } from "node:fs";

/** @typedef {{ path: string, rule: string, id: string, owner: string, conditions: string[], operation: string }} DirectiveSite */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {string} path */
function isSource(path) {
  return /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/.test(path);
}

/** @param {unknown} item @returns {DirectiveSite} */
function parseManifestSite(item) {
  if (
    !isRecord(item) ||
    typeof item.path !== "string" ||
    typeof item.rule !== "string" ||
    typeof item.id !== "string" ||
    typeof item.owner !== "string" ||
    !Array.isArray(item.conditions) ||
    !item.conditions.every((condition) => typeof condition === "string") ||
    typeof item.operation !== "string"
  ) {
    throw new Error("Invalid directive inventory entry");
  }
  return {
    path: item.path,
    rule: item.rule,
    id: item.id,
    owner: item.owner,
    conditions: item.conditions,
    operation: item.operation,
  };
}

/** @param {unknown[]} manifest @param {Set<string>} maintainedSources @param {string} records */
export function checkManifestInventory(manifest, maintainedSources, records) {
  const sites = manifest.map(parseManifestSite);
  const keys = sites.map((site) => JSON.stringify(site));
  if (new Set(keys).size !== keys.length) {
    throw new Error("Duplicate exception selector");
  }
  for (const site of sites) {
    if (!maintainedSources.has(site.path)) {
      throw new Error(`Directive inventory targets unowned or missing source: ${site.path}`);
    }
    if (!records.includes(`### ${site.id}:`)) {
      throw new Error(`Missing decision record for ${site.id}`);
    }
  }
}

/** @param {string[]} files */
export function checkDirectives(files) {
  const manifest = /** @type {unknown} */ (
    JSON.parse(readFileSync("configs/engineering-directive-sites.json", "utf8"))
  );
  if (!Array.isArray(manifest)) {
    throw new Error("Directive inventory must be an array");
  }
  const maintainedSources = new Set(files.filter(isSource));
  const records = readFileSync("docs/reference/engineering-standard-records.md", "utf8");
  checkManifestInventory(manifest, maintainedSources, records);
}
