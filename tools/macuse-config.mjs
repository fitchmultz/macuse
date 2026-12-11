#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { ensureDir, REPO_ROOT, VERSION } from "./macuse-utils.mjs";

const supportedClients = new Set(["antigravity", "cursor", "generic", "claude-desktop"]);
const remoteTypes = new Set([
  "remote",
  "http",
  "https",
  "sse",
  "streamable-http",
  "streamablehttp",
]);

const jsonNesting = new Map([
  ["{", 1],
  ["[", 1],
  ["}", -1],
  ["]", -1],
]);

/** @typedef {{ command: string, args: string[], env: Record<string, string> }} ServerEntry */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} error @param {string} code */
function hasCode(error, code) {
  return error instanceof Error && "code" in error && error.code === code;
}

function help() {
  process.stdout.write(
    `macuse config ${VERSION}\n\nUsage:\n  macuse-config [antigravity|cursor|claude-desktop|generic] [options]\n\nGenerates the stdio MCP configuration for the native macuse server.\n\nOptions:\n  --out <path>       Write or merge config into a JSON file instead of stdout.\n  --server <name>    MCP server name. Default: macuse.\n  --cwd <path>       Base directory for relative paths. Default: package root.\n  --pretty           Pretty-print JSON.\n  -h, --help         Show this help.\n`,
  );
}

/**
 * Find an immediate member of an already validated JSON object. Offsets refer to the original
 * string, including all whitespace, escapes and numeric lexemes. Duplicate keys are last-wins,
 * as in JSON.parse.
 * @param {string} raw @param {number} start @param {string} name
 */
function objectMember(raw, start, name) {
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s"{}[\]:,]+/gu;
  tokens.lastIndex = start + 1;
  let depth = 0;
  let insertAt = start + 1;
  let key = "";
  /** @type {number | undefined} */
  let valueStart;
  /** @type {{ start: number, end: number } | undefined} */
  let span;
  for (const { 0: token, index } of raw.matchAll(tokens)) {
    if (valueStart === undefined) {
      if (token === "}") {
        return { span, insertAt, hasMembers: insertAt > start + 1 };
      }
      if (token === ":" || token === ",") {
        continue;
      }
      if (key === "") {
        key = token;
        continue;
      }
      valueStart = index;
    }
    depth += jsonNesting.get(token) ?? 0;
    if (depth === 0) {
      insertAt = index + token.length;
      if (JSON.parse(key) === name) {
        span = { start: valueStart, end: insertAt };
      }
      key = "";
      valueStart = undefined;
    }
  }
  throw new Error("Missing closing brace in JSON object.");
}

/** @param {string} raw @param {ReturnType<typeof objectMember>} member @param {string} key @param {unknown} value */
function spliceMember(raw, { span, insertAt, hasMembers }, key, value) {
  const text = JSON.stringify(value);
  if (span !== undefined) {
    return raw.slice(0, span.start) + text + raw.slice(span.end);
  }
  const property = `${hasMembers ? "," : ""}${JSON.stringify(key)}:${text}`;
  return raw.slice(0, insertAt) + property + raw.slice(insertAt);
}

/** @param {Record<string, unknown>} servers @param {string} name @param {string} path @param {ServerEntry} entry */
function mergeEntry(servers, name, path, entry) {
  if (!Object.hasOwn(servers, name)) {
    return entry;
  }
  const current = servers[name];
  const entryPath = `${path}: mcpServers.${name}`;
  if (!isRecord(current)) {
    throw new Error(`${entryPath} must be a JSON object.`);
  }
  const { env, ...custom } = current;
  if (env !== undefined) {
    if (!isRecord(env)) {
      throw new Error(`${entryPath}.env must be a JSON object.`);
    }
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== "string") {
        throw new Error(`${entryPath}.env[${JSON.stringify(key)}] must be a string.`);
      }
    }
  }
  for (const key of ["serverUrl", "url", "httpUrl", "transport", "headers"]) {
    delete custom[key];
  }
  if (typeof custom.type === "string" && remoteTypes.has(custom.type.toLowerCase())) {
    delete custom.type;
  }
  return { ...custom, ...entry, env: { ...env, ...entry.env } };
}

/** @param {string} raw @param {string} path @param {{ name: string, entry: ServerEntry, pretty: boolean }} server */
function mergeConfig(raw, path, { name, entry, pretty }) {
  if (raw.trim() === "") {
    return `${JSON.stringify({ mcpServers: { [name]: entry } }, null, pretty ? 2 : 0)}\n`;
  }
  const existing = /** @type {unknown} */ (JSON.parse(raw.trim()));
  if (!isRecord(existing)) {
    throw new Error(`${path}: expected a JSON object.`);
  }
  const servers = existing.mcpServers;
  if (servers !== undefined && !isRecord(servers)) {
    throw new Error(`${path}: expected "mcpServers" to be a JSON object.`);
  }
  const serverMap = objectMember(raw, raw.indexOf("{"), "mcpServers");
  if (servers === undefined || serverMap.span === undefined) {
    return spliceMember(raw, serverMap, "mcpServers", { [name]: entry });
  }
  const member = objectMember(raw, serverMap.span.start, name);
  return spliceMember(raw, member, name, mergeEntry(servers, name, path, entry));
}

/** @param {string} path */
function lockOwnerIsDead(path) {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) {
      return false;
    }
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "EPERM")) {
      return false;
    }
    if (hasCode(error, "ESRCH")) {
      return true;
    }
    throw error;
  }
}

/** @param {string} owner @param {string} path */
function publishLock(owner, path) {
  try {
    // Like wx, link fails if the lock exists, but publishes the PID atomically with it.
    linkSync(owner, path);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  }
}

/** @param {string} path @param {number} deadline */
async function reapLock(path, deadline) {
  // Serialize stale-lock recovery. Another writer may have replaced the dead owner
  // since the first check, so recheck after claiming the recovery lock.
  const release = await acquireLock(`${path}.reap`, deadline);
  try {
    if (lockOwnerIsDead(path)) {
      unlinkSync(path);
    }
  } finally {
    release();
  }
}

/** @param {string} path @param {number} deadline @returns {Promise<() => void>} */
async function acquireLock(path, deadline) {
  const owner = `${path}.${randomUUID()}`;
  const fd = openSync(owner, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    let backoff = 5;
    do {
      if (publishLock(owner, path)) {
        return () => unlinkSync(path);
      }
      if (lockOwnerIsDead(path)) {
        await reapLock(path, deadline);
      }
      await delay(backoff);
      backoff = Math.min(80, backoff * 2);
    } while (performance.now() < deadline);
    throw new Error(`Timed out waiting for config lock ${path}.`);
  } finally {
    unlinkSync(owner);
  }
}

/** @param {string} path @param {string} content @param {number | undefined} mode */
function writeAtomic(path, content, mode) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
      if (mode !== undefined) {
        fchmodSync(fd, mode & 0o7777);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

/** @param {string} path */
function configPath(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      throw error;
    }
    return resolve(realpathSync(dirname(path)), basename(path));
  }
}

async function main() {
  const {
    values,
    positionals: [client = "cursor", extra],
  } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      out: { type: "string" },
      server: { type: "string", default: "macuse" },
      cwd: { type: "string", default: REPO_ROOT },
      pretty: { type: "boolean" },
    },
  });
  if (values.help === true) {
    help();
    return;
  }
  if (!supportedClients.has(client) || extra !== undefined) {
    throw new Error(
      "Expected antigravity, cursor, claude-desktop, or generic. See macuse-config --help.",
    );
  }
  const serverEntry = {
    command: process.execPath,
    args: [resolve(REPO_ROOT, "tools/macuse-mcp.mjs")],
    env: { MACUSE_CWD: resolve(values.cwd) },
  };
  if (values.out === undefined) {
    const config = { mcpServers: { [values.server]: serverEntry } };
    process.stdout.write(`${JSON.stringify(config, null, values.pretty === true ? 2 : 0)}\n`);
    return;
  }
  const path = resolve(values.out);
  ensureDir(dirname(path));
  const target = configPath(path);
  const release = await acquireLock(`${target}.lock`, performance.now() + 10_000);
  try {
    const info = statSync(target, { throwIfNoEntry: false });
    const raw = info === undefined ? "" : readFileSync(target, "utf8");
    const merged = mergeConfig(raw, target, {
      name: values.server,
      entry: serverEntry,
      pretty: values.pretty === true,
    });
    writeAtomic(target, merged, info?.mode);
  } finally {
    release();
  }
  process.stdout.write(`${path}\n`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `macuse-config: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
