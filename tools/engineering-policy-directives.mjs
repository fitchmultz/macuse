import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import semver from "semver";

/**
 * @typedef {{ path: string, rule: string, id: string, owner: string, conditions: string[], operation: string }} DirectiveSite
 * @typedef {{ type: "oxlint-override-active", reason: string }} OxlintOverrideExpiry
 * @typedef {{ type: "date", onOrBefore: string, reason: string }} DateExpiry
 * @typedef {{ type: "release-tag-unchanged", manifest: string, pinnedTag: string, reason: string }} ReleaseTagExpiry
 * @typedef {{ type: "swift-min-version", minVersion: string, observedCiVersion: string, reason: string }} SwiftVersionExpiry
 * @typedef {OxlintOverrideExpiry | DateExpiry | ReleaseTagExpiry | SwiftVersionExpiry} WaiverExpiry
 * @typedef {{ id: string, kind: "oxlint-override", rule: string, files: string[], rules: Record<string, unknown>, expiry: OxlintOverrideExpiry | DateExpiry }} OxlintOverrideWaiver
 * @typedef {{ id: string, kind: "native-pragma", path: string, pragma: string, expiry: SwiftVersionExpiry | DateExpiry }} NativePragmaWaiver
 * @typedef {{ id: string, kind: "compiler-flag", path: string, exportName: string, expectedArgs: string[], expiry: ReleaseTagExpiry | DateExpiry }} CompilerFlagWaiver
 * @typedef {OxlintOverrideWaiver | NativePragmaWaiver | CompilerFlagWaiver} WaiverEntry
 */

export const RETIRED_QX_IDS = new Set([
  "QX-001",
  "QX-002",
  "QX-003",
  "QX-004",
  "QX-005",
  "QX-006",
  "QX-007",
  "QX-009",
  "QX-010",
  "QX-014",
]);

const POLICY_NAMESPACE = "repo-policy";
const QX_ID_PATTERN = /^QX-\d{3}$/u;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const RELEASE_TAG_PATTERN = /^helper-[a-f0-9]{64}$/u;
const FENCE_OPEN_PATTERN = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/u;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const ANY_QX_HEADING = /^ {0,3}###\s+QX-/iu;
const VALID_QX_HEADING = /^ {0,3}###\s+(QX-\d{3}):\s+\S/u;
const NATIVE_SOURCE_PATTERN = /\.(?:h|m|mm|c)$/u;
const GLOB_META_PATTERN = /[*?[{]/u;
const C_COMMENTS_AND_LITERALS =
  /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu;
const OBJCPP_COMMENTS_AND_LITERALS =
  /(?:u8|[uUL])?R"(?<rawDelim>[^()\\\s]{0,16})\([\s\S]*?\)\k<rawDelim>"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu;
const C_DIAGNOSTIC_OR_LITERAL =
  /^\s*#\s*pragma\s+(?:clang|GCC)\s+diagnostic\s+ignored\b(?:\s+"(?<pragma>[^"]+)")?|(?<pragmaOp>\b_Pragma\s*\()|(?<literal>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gmu;
const OBJCPP_DIAGNOSTIC_OR_LITERAL =
  /^\s*#\s*pragma\s+(?:clang|GCC)\s+diagnostic\s+ignored\b(?:\s+"(?<pragma>[^"]+)")?|(?<pragmaOp>\b_Pragma\s*\()|(?<literal>(?:u8|[uUL])?R"(?<rawDelim>[^()\\\s]{0,16})\([\s\S]*?\)\k<rawDelim>"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gmu;
const PRAGMA_STRING_ARG = /^\s*(?:u8|[uUL])?"(?<body>(?:\\.|[^"\\])*)"\s*\)/u;
const PRAGMA_RAW_STRING_ARG =
  /^\s*(?:u8|[uUL])?R"(?<rawDelim>[^()\\\s]{0,16})\((?<body>[\s\S]*?)\)\k<rawDelim>"\s*\)/u;
const DIAGNOSTIC_IGNORED_BODY = /\bdiagnostic\s+ignored\b/u;
const SWIFT_VERSION_PATTERN = /Apple Swift version (\d+\.\d+(?:\.\d+)?)/u;

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string[]} */
function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** @param {string} path */
function isSource(path) {
  return /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/.test(path);
}

/** @param {string} rule @returns {boolean} */
export function isForbiddenPolicyRule(rule) {
  return rule === POLICY_NAMESPACE || rule === "*" || rule.startsWith(`${POLICY_NAMESPACE}/`);
}

/** @param {string} id @param {string} context */
function assertActiveQxId(id, context) {
  if (!QX_ID_PATTERN.test(id)) {
    throw new Error(`${context}: invalid exception ID ${id}`);
  }
  if (RETIRED_QX_IDS.has(id)) {
    throw new Error(`${context}: retired exception ID ${id} is reserved and cannot be reused`);
  }
}

/**
 * @param {string} line
 * @param {{ char: string, len: number }} fence
 * @returns {{ fence: { char: string, len: number }, skip: boolean }}
 */
function nextFenceState(line, fence) {
  if (fence.char === "") {
    const open = FENCE_OPEN_PATTERN.exec(line);
    const marker = open?.[1] ?? open?.[2];
    if (marker === undefined) {
      return { fence, skip: false };
    }
    return { fence: { char: marker[0] ?? "", len: marker.length }, skip: true };
  }
  const close = FENCE_CLOSE_PATTERN.exec(line);
  if (close?.[1] !== undefined && close[1][0] === fence.char && close[1].length >= fence.len) {
    return { fence: { char: "", len: 0 }, skip: true };
  }
  return { fence, skip: true };
}

/** @param {string} records @returns {Set<string>} */
export function parseActiveQxHeadings(records) {
  /** @type {Set<string>} */
  const ids = new Set();
  let fence = { char: "", len: 0 };
  for (const rawLine of records.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    const state = nextFenceState(line, fence);
    fence = state.fence;
    if (state.skip || !ANY_QX_HEADING.test(line)) {
      continue;
    }
    const match = VALID_QX_HEADING.exec(line);
    if (match?.[1] === undefined) {
      throw new Error(`Malformed exception heading in records: ${line}`);
    }
    const id = match[1];
    assertActiveQxId(id, "Records heading");
    if (ids.has(id)) {
      throw new Error(`Duplicate exception heading in records: ${id}`);
    }
    ids.add(id);
  }
  return ids;
}

/** @param {unknown} item @returns {DirectiveSite} */
export function parseManifestSite(item) {
  if (
    !isRecord(item) ||
    !isNonEmptyString(item.path) ||
    !isNonEmptyString(item.rule) ||
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.owner) ||
    !isStringArray(item.conditions) ||
    !isNonEmptyString(item.operation)
  ) {
    throw new Error("Invalid directive inventory entry");
  }
  assertActiveQxId(item.id, "Directive inventory");
  if (isForbiddenPolicyRule(item.rule)) {
    throw new Error(`Directive inventory cannot waive policy rule: ${item.rule}`);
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

/** @param {string} value @returns {boolean} */
function isValidIsoDate(value) {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** @param {Record<string, unknown>} raw @param {string} id @returns {ReleaseTagExpiry} */
function parseReleaseTagExpiry(raw, id) {
  if (
    !isNonEmptyString(raw.manifest) ||
    typeof raw.pinnedTag !== "string" ||
    !RELEASE_TAG_PATTERN.test(raw.pinnedTag) ||
    !isNonEmptyString(raw.reason)
  ) {
    throw new Error(`Waiver ${id}: invalid release-tag-unchanged expiry`);
  }
  return {
    type: "release-tag-unchanged",
    manifest: raw.manifest,
    pinnedTag: raw.pinnedTag,
    reason: raw.reason,
  };
}

/** @param {Record<string, unknown>} raw @param {string} id @returns {SwiftVersionExpiry} */
function parseSwiftVersionExpiry(raw, id) {
  if (
    typeof raw.minVersion !== "string" ||
    semver.valid(raw.minVersion) === null ||
    typeof raw.observedCiVersion !== "string" ||
    semver.valid(raw.observedCiVersion) === null ||
    !isNonEmptyString(raw.reason)
  ) {
    throw new Error(`Waiver ${id}: invalid swift-min-version expiry`);
  }
  return {
    type: "swift-min-version",
    minVersion: raw.minVersion,
    observedCiVersion: raw.observedCiVersion,
    reason: raw.reason,
  };
}

/** @param {unknown} raw @param {string} id @returns {WaiverExpiry} */
function parseExpiry(raw, id) {
  if (!isRecord(raw) || !isNonEmptyString(raw.type) || !isNonEmptyString(raw.reason)) {
    throw new Error(`Waiver ${id}: invalid expiry definition`);
  }
  if (raw.type === "oxlint-override-active") {
    return { type: raw.type, reason: raw.reason };
  }
  if (raw.type === "date" && typeof raw.onOrBefore === "string" && isValidIsoDate(raw.onOrBefore)) {
    return { type: raw.type, onOrBefore: raw.onOrBefore, reason: raw.reason };
  }
  if (raw.type === "release-tag-unchanged") {
    return parseReleaseTagExpiry(raw, id);
  }
  if (raw.type === "swift-min-version") {
    return parseSwiftVersionExpiry(raw, id);
  }
  throw new Error(`Waiver ${id}: invalid expiry rule ${raw.type}`);
}

/** @param {string} id @param {string} rule @param {Record<string, unknown>} rules */
export function checkWaiverRules(id, rule, rules) {
  if (!isDeepStrictEqual(Object.keys(rules), [rule])) {
    throw new Error(`Waiver ${id}: rules must contain only ${rule}`);
  }
}

/** @param {Record<string, unknown>} item @param {string} id @param {WaiverExpiry} expiry @returns {OxlintOverrideWaiver} */
function parseOxlintWaiver(item, id, expiry) {
  if (expiry.type !== "oxlint-override-active" && expiry.type !== "date") {
    throw new Error(`Waiver ${id}: incompatible expiry ${expiry.type} for oxlint-override`);
  }
  if (
    !isNonEmptyString(item.rule) ||
    !isStringArray(item.files) ||
    item.files.length === 0 ||
    !item.files.every(isNonEmptyString) ||
    !isRecord(item.rules)
  ) {
    throw new Error(`Waiver ${id}: invalid oxlint-override payload`);
  }
  if (isForbiddenPolicyRule(item.rule)) {
    throw new Error(`Waiver ${id}: cannot waive policy rule ${item.rule}`);
  }
  checkWaiverRules(id, item.rule, item.rules);
  return {
    id,
    kind: "oxlint-override",
    rule: item.rule,
    files: item.files,
    rules: item.rules,
    expiry,
  };
}

/** @param {Record<string, unknown>} item @param {string} id @param {WaiverExpiry} expiry @returns {NativePragmaWaiver} */
function parseNativePragmaWaiver(item, id, expiry) {
  if (expiry.type !== "swift-min-version" && expiry.type !== "date") {
    throw new Error(`Waiver ${id}: incompatible expiry ${expiry.type} for native-pragma`);
  }
  if (!isNonEmptyString(item.path) || !isNonEmptyString(item.pragma)) {
    throw new Error(`Waiver ${id}: invalid native-pragma payload`);
  }
  return { id, kind: "native-pragma", path: item.path, pragma: item.pragma, expiry };
}

/** @param {Record<string, unknown>} item @param {string} id @param {WaiverExpiry} expiry @returns {CompilerFlagWaiver} */
function parseCompilerFlagWaiver(item, id, expiry) {
  if (expiry.type !== "release-tag-unchanged" && expiry.type !== "date") {
    throw new Error(`Waiver ${id}: incompatible expiry ${expiry.type} for compiler-flag`);
  }
  if (
    !isNonEmptyString(item.path) ||
    !isNonEmptyString(item.exportName) ||
    !isStringArray(item.expectedArgs) ||
    item.expectedArgs.length === 0 ||
    !item.expectedArgs.every(isNonEmptyString)
  ) {
    throw new Error(`Waiver ${id}: invalid compiler-flag payload`);
  }
  return {
    id,
    kind: "compiler-flag",
    path: item.path,
    exportName: item.exportName,
    expectedArgs: item.expectedArgs,
    expiry,
  };
}

/** @param {unknown} item @returns {WaiverEntry} */
function parseWaiverEntry(item) {
  if (!isRecord(item) || typeof item.id !== "string" || typeof item.kind !== "string") {
    throw new Error("Invalid waiver manifest entry");
  }
  assertActiveQxId(item.id, "Waiver manifest");
  const expiry = parseExpiry(item.expiry, item.id);
  if (item.kind === "oxlint-override") {
    return parseOxlintWaiver(item, item.id, expiry);
  }
  if (item.kind === "native-pragma") {
    return parseNativePragmaWaiver(item, item.id, expiry);
  }
  if (item.kind === "compiler-flag") {
    return parseCompilerFlagWaiver(item, item.id, expiry);
  }
  throw new Error(`Waiver ${item.id}: invalid kind ${item.kind}`);
}

/** @param {string} [waiverPath] @returns {WaiverEntry[]} */
export function loadWaivers(waiverPath = "configs/engineering-waivers.json") {
  const parsed = /** @type {unknown} */ (JSON.parse(readFileSync(waiverPath, "utf8")));
  if (!Array.isArray(parsed)) {
    throw new Error(`${waiverPath}: waiver manifest must be an array`);
  }
  const waivers = parsed.map(parseWaiverEntry);
  /** @type {Set<string>} */
  const seen = new Set();
  for (const waiver of waivers) {
    if (seen.has(waiver.id)) {
      throw new Error(`Duplicate waiver ID in ${waiverPath}: ${waiver.id}`);
    }
    seen.add(waiver.id);
  }
  return waivers;
}

/** @returns {string | null} */
function detectSwiftVersion() {
  try {
    const out = execFileSync("/usr/bin/xcrun", ["swiftc", "--version"], { encoding: "utf8" });
    const match = SWIFT_VERSION_PATTERN.exec(out);
    return match?.[1] === undefined ? null : (semver.coerce(match[1])?.version ?? null);
  } catch {
    return null;
  }
}

/** @param {string} code @param {string} rule @returns {boolean} */
function matchesWaiverRule(code, rule) {
  const slash = rule.indexOf("/");
  if (slash !== -1) {
    return code === `${rule.slice(0, slash)}(${rule.slice(slash + 1)})`;
  }
  return code === `eslint(${rule})` || code === rule;
}

/** @param {OxlintOverrideWaiver} waiver @returns {string[]} */
function expandWaiverFiles(waiver) {
  /** @type {Set<string>} */
  const targets = new Set();
  for (const pattern of waiver.files) {
    if (GLOB_META_PATTERN.test(pattern)) {
      for (const match of globSync(pattern)) {
        targets.add(match.replace(/^\.\//u, ""));
      }
      continue;
    }
    const normalized = pattern.replace(/^\.\//u, "");
    if (!existsSync(normalized)) {
      throw new Error(`Waiver ${waiver.id}: missing waived file ${normalized}`);
    }
    targets.add(normalized);
  }
  return [...targets].sort();
}

/** @param {OxlintOverrideWaiver} waiver @param {string} cwd @returns {Record<string, unknown>} */
function buildProbeConfig(waiver, cwd) {
  const baseConfig = /** @type {unknown} */ (JSON.parse(readFileSync(".oxlintrc.json", "utf8")));
  if (!isRecord(baseConfig) || !Array.isArray(baseConfig.overrides)) {
    throw new Error(`Waiver ${waiver.id}: invalid .oxlintrc.json`);
  }
  const remaining = baseConfig.overrides.filter(
    (entry) => !(isRecord(entry) && isDeepStrictEqual(entry.files, waiver.files)),
  );
  if (remaining.length === baseConfig.overrides.length) {
    throw new Error(`Waiver ${waiver.id}: override is missing from .oxlintrc.json`);
  }
  /** @type {string[]} */
  const jsPlugins = [];
  if (Array.isArray(baseConfig.jsPlugins)) {
    for (const entry of baseConfig.jsPlugins) {
      if (typeof entry === "string") {
        jsPlugins.push(entry.startsWith(".") ? resolve(cwd, entry) : entry);
      }
    }
  }
  return {
    ...baseConfig,
    $schema: resolve(cwd, "node_modules/oxlint/configuration_schema.json"),
    jsPlugins,
    overrides: remaining,
  };
}

/** @param {OxlintOverrideWaiver} waiver @param {{ stdout: string, stderr: string, status: number | null }} result @returns {Map<string, number>} */
function countWaiverDiagnostics(waiver, result) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    const stderr = result.stderr.trim();
    const detail = stderr !== "" ? stderr : result.stdout.trim();
    const parseMessage = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Waiver ${waiver.id}: oxlint probe exited ${String(result.status)} with invalid JSON output (${parseMessage})${detail === "" ? "" : `: ${detail}`}`,
      { cause: error },
    );
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.diagnostics)) {
    const detail = result.stderr.trim();
    throw new Error(
      `Waiver ${waiver.id}: unexpected oxlint JSON output (exit ${String(result.status)})${detail === "" ? "" : `: ${detail}`}`,
    );
  }
  /** @type {Map<string, number>} */
  const countsByFile = new Map();
  for (const diag of parsed.diagnostics) {
    if (
      isRecord(diag) &&
      typeof diag.code === "string" &&
      typeof diag.filename === "string" &&
      matchesWaiverRule(diag.code, waiver.rule)
    ) {
      const file = diag.filename.replace(/^\.\//u, "");
      countsByFile.set(file, (countsByFile.get(file) ?? 0) + 1);
    }
  }
  return countsByFile;
}

/** @param {OxlintOverrideWaiver} waiver @returns {void} */
function verifyOxlintOverrideActive(waiver) {
  const targets = expandWaiverFiles(waiver);
  if (targets.length === 0) {
    throw new Error(`Waiver ${waiver.id}: matched no files for ${waiver.files.join(", ")}`);
  }
  const cwd = process.cwd();
  const probeConfig = buildProbeConfig(waiver, cwd);
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-waiver-probe-"));
  const tempConfig = join(temp.path, "oxlint.json");
  writeFileSync(tempConfig, JSON.stringify(probeConfig));
  const result = spawnSync(
    resolve(cwd, "node_modules/.bin/oxlint"),
    ["--deny-warnings", "--format=json", "-c", tempConfig, ...targets],
    { cwd, encoding: "utf8", timeout: 60_000 },
  );
  if (result.error !== undefined) {
    throw new Error(`Waiver ${waiver.id}: oxlint probe failed: ${result.error.message}`);
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(
      `Waiver ${waiver.id}: oxlint probe exited ${String(result.signal ?? result.status)}: ${result.stderr.trim()}`,
    );
  }
  const countsByFile = countWaiverDiagnostics(waiver, result);
  let total = 0;
  for (const count of countsByFile.values()) {
    total += count;
  }
  if (total === 0) {
    throw new Error(
      `Waiver ${waiver.id} is stale: removing override produced 0 ${waiver.rule} diagnostics`,
    );
  }
  if (waiver.files.every((entry) => !GLOB_META_PATTERN.test(entry))) {
    const staleFiles = targets.filter((file) => (countsByFile.get(file) ?? 0) === 0);
    if (staleFiles.length > 0) {
      throw new Error(
        `Waiver ${waiver.id} has stale file(s) with 0 ${waiver.rule} diagnostics: ${staleFiles.join(", ")}`,
      );
    }
  }
}

/** @param {string} id @param {ReleaseTagExpiry} expiry */
function checkReleaseTagExpiry(id, expiry) {
  if (!existsSync(expiry.manifest)) {
    throw new Error(`Waiver ${id}: missing release manifest ${expiry.manifest}`);
  }
  const manifest = /** @type {unknown} */ (JSON.parse(readFileSync(expiry.manifest, "utf8")));
  if (!isRecord(manifest) || typeof manifest.tag !== "string") {
    throw new Error(`Waiver ${id}: invalid release manifest ${expiry.manifest}`);
  }
  if (manifest.tag !== expiry.pinnedTag) {
    throw new Error(
      `Waiver ${id} expired: ${expiry.manifest} tag changed from ${expiry.pinnedTag} to ${manifest.tag}`,
    );
  }
}

/** @param {string} id @param {SwiftVersionExpiry} expiry @param {string | null | undefined} override */
function checkSwiftVersionExpiry(id, expiry, override) {
  if (semver.gte(expiry.observedCiVersion, expiry.minVersion)) {
    throw new Error(
      `Waiver ${id} expired: observed CI Swift ${expiry.observedCiVersion} meets ${expiry.minVersion}`,
    );
  }
  let ciSwift = override ?? null;
  if (override === undefined && process.env.CI === "true" && process.platform === "darwin") {
    ciSwift = detectSwiftVersion();
    if (ciSwift === null) {
      throw new Error(`Waiver ${id}: unable to detect Swift version on macOS CI`);
    }
  }
  if (ciSwift !== null && semver.gte(ciSwift, expiry.minVersion)) {
    throw new Error(`Waiver ${id} expired: macOS CI Swift ${ciSwift} meets ${expiry.minVersion}`);
  }
}

/**
 * @param {WaiverEntry} waiver
 * @param {{ today?: string, ciSwiftVersion?: string | null, verifyActiveOverrides?: boolean }} [options]
 */
export function checkWaiverExpiry(waiver, options = {}) {
  const { expiry } = waiver;
  if (expiry.type === "oxlint-override-active") {
    if (waiver.kind === "oxlint-override" && options.verifyActiveOverrides !== false) {
      verifyOxlintOverrideActive(waiver);
    }
    return;
  }
  if (expiry.type === "date") {
    const today = options.today ?? new Date().toISOString().slice(0, 10);
    if (today > expiry.onOrBefore) {
      throw new Error(
        `Waiver ${waiver.id} expired on ${expiry.onOrBefore} (today is ${today}): ${expiry.reason}`,
      );
    }
    return;
  }
  if (expiry.type === "release-tag-unchanged") {
    checkReleaseTagExpiry(waiver.id, expiry);
    return;
  }
  checkSwiftVersionExpiry(waiver.id, expiry, options.ciSwiftVersion);
}

/** @param {string} source @param {boolean} isObjCpp @returns {string} */
function stripComments(source, isObjCpp) {
  const pattern = isObjCpp ? OBJCPP_COMMENTS_AND_LITERALS : C_COMMENTS_AND_LITERALS;
  return source
    .replace(/\\\r?\n/gu, "")
    .replace(pattern, (match) => (match.startsWith("/") ? " " : match));
}

/** @param {string} text @param {number} afterParenIndex @param {string} path @param {boolean} isObjCpp */
function validatePragmaOperator(text, afterParenIndex, path, isObjCpp) {
  const rest = text.slice(afterParenIndex);
  const stringMatch = PRAGMA_STRING_ARG.exec(rest);
  if (stringMatch?.groups?.body !== undefined) {
    if (DIAGNOSTIC_IGNORED_BODY.test(stringMatch.groups.body)) {
      throw new Error(
        `Unregistered Clang diagnostic suppression in ${path}: _Pragma(${stringMatch[0].trim()}`,
      );
    }
    return;
  }
  if (isObjCpp) {
    const rawMatch = PRAGMA_RAW_STRING_ARG.exec(rest);
    if (rawMatch?.groups?.body !== undefined) {
      if (DIAGNOSTIC_IGNORED_BODY.test(rawMatch.groups.body)) {
        throw new Error(
          `Unregistered Clang diagnostic suppression in ${path}: _Pragma(${rawMatch[0].trim()}`,
        );
      }
      return;
    }
  }
  throw new Error(`Unregistered Clang diagnostic suppression in ${path}: non-literal _Pragma(...)`);
}

/** @param {string} path @param {Map<string, NativePragmaWaiver[]>} expected @param {Map<string, number>} counts */
function scanNativeFilePragmas(path, expected, counts) {
  const isObjCpp = path.endsWith(".mm");
  const text = stripComments(readFileSync(path, "utf8"), isObjCpp);
  const pattern = isObjCpp ? OBJCPP_DIAGNOSTIC_OR_LITERAL : C_DIAGNOSTIC_OR_LITERAL;
  for (const match of text.matchAll(pattern)) {
    const groups = match.groups;
    if (groups?.literal !== undefined) {
      continue;
    }
    if (groups?.pragmaOp !== undefined) {
      validatePragmaOperator(text, match.index + match[0].length, path, isObjCpp);
      continue;
    }
    const pragma = groups?.pragma;
    if (pragma === undefined) {
      throw new Error(`Unregistered Clang diagnostic suppression in ${path}: ${match[0].trim()}`);
    }
    const key = `${path}\0${pragma}`;
    const allowed = expected.get(key);
    if (allowed === undefined) {
      throw new Error(`Unregistered Clang diagnostic suppression ${pragma} in ${path}`);
    }
    const nextCount = (counts.get(key) ?? 0) + 1;
    if (nextCount > allowed.length) {
      throw new Error(
        `Unexpected extra Clang diagnostic suppression ${pragma} in ${path} (${nextCount} found, ${allowed.length} registered)`,
      );
    }
    counts.set(key, nextCount);
  }
}

/** @param {string[]} files @param {WaiverEntry[]} waivers */
export function checkNativePragmas(files, waivers) {
  /** @type {Map<string, NativePragmaWaiver[]>} */
  const expected = new Map();
  for (const waiver of waivers) {
    if (waiver.kind === "native-pragma") {
      const key = `${waiver.path}\0${waiver.pragma}`;
      const list = expected.get(key) ?? [];
      list.push(waiver);
      expected.set(key, list);
    }
  }
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const path of files.filter((file) => NATIVE_SOURCE_PATTERN.test(file) && existsSync(file))) {
    scanNativeFilePragmas(path, expected, counts);
  }
  for (const [key, allowed] of expected) {
    const found = counts.get(key) ?? 0;
    if (found !== allowed.length) {
      throw new Error(
        `Stale native pragma waiver ${allowed[0]?.id ?? key} (${found} found, ${allowed.length} registered)`,
      );
    }
  }
}

/** @param {DirectiveSite[]} sites @param {Set<string>} maintainedSources @param {Set<string>} activeHeadings @returns {Set<string>} */
function collectSiteIds(sites, maintainedSources, activeHeadings) {
  /** @type {Set<string>} */
  const registered = new Set();
  for (const site of sites) {
    if (!maintainedSources.has(site.path)) {
      throw new Error(`Directive inventory targets unowned or missing source: ${site.path}`);
    }
    if (!activeHeadings.has(site.id)) {
      throw new Error(`Missing decision record for ${site.id}`);
    }
    registered.add(site.id);
  }
  return registered;
}

/**
 * @param {unknown[]} manifest
 * @param {Set<string>} maintainedSources
 * @param {string} records
 * @param {WaiverEntry[]} [waivers]
 */
export function checkManifestInventory(manifest, maintainedSources, records, waivers = []) {
  const sites = manifest.map(parseManifestSite);
  const keys = sites.map((site) => JSON.stringify(site));
  if (new Set(keys).size !== keys.length) {
    throw new Error("Duplicate exception selector");
  }
  const activeHeadings = parseActiveQxHeadings(records);
  const registeredIds = collectSiteIds(sites, maintainedSources, activeHeadings);
  for (const waiver of waivers) {
    if (registeredIds.has(waiver.id)) {
      throw new Error(`Duplicate exception ID across manifests: ${waiver.id}`);
    }
    if (!activeHeadings.has(waiver.id)) {
      throw new Error(`Missing decision record for ${waiver.id}`);
    }
    registeredIds.add(waiver.id);
  }
  for (const id of activeHeadings) {
    if (!registeredIds.has(id)) {
      throw new Error(`Orphaned decision record without active manifest entry: ${id}`);
    }
  }
}

/**
 * @param {string[]} files
 * @param {WaiverEntry[]} [waivers]
 * @param {{ today?: string, ciSwiftVersion?: string | null, verifyActiveOverrides?: boolean }} [options]
 */
export function checkDirectives(files, waivers = loadWaivers(), options = {}) {
  const manifest = /** @type {unknown} */ (
    JSON.parse(readFileSync("configs/engineering-directive-sites.json", "utf8"))
  );
  if (!Array.isArray(manifest)) {
    throw new Error("Directive inventory must be an array");
  }
  const maintainedSources = new Set(files.filter(isSource));
  const records = readFileSync("docs/reference/engineering-standard-records.md", "utf8");
  checkManifestInventory(manifest, maintainedSources, records, waivers);
  checkNativePragmas(files, waivers);
  for (const waiver of waivers) {
    checkWaiverExpiry(waiver, options);
  }
}
