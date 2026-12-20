#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { applyEdits, modify, parseTree } from "jsonc-parser";
import writeFileAtomic from "write-file-atomic";
import { ensureDir, REPO_ROOT, VERSION } from "./macuse-utils.mjs";

const supportedClients = new Set([
  "antigravity",
  "cursor",
  "claude-desktop",
  "claude-code",
  "codex",
  "generic",
]);
const remoteTypes = new Set([
  "remote",
  "http",
  "https",
  "sse",
  "streamable-http",
  "streamablehttp",
]);

/** @typedef {{ type?: "stdio", command: string, args: string[], env: Record<string, string> }} ServerEntry */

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
    `Macuse MCP configuration ${VERSION}

Usage:
  node tools/macuse-config.mjs [client] [options]

Clients: antigravity, cursor (default), claude-desktop, claude-code, codex, generic.
If macuse-config is on your PATH, use it in place of node tools/macuse-config.mjs.

Preview the stdio MCP configuration without changing any files:
  node tools/macuse-config.mjs cursor --pretty
  node tools/macuse-config.mjs claude-code --pretty
  node tools/macuse-config.mjs codex

Options:
  --out <path>       Create or update a JSON mcpServers file, keeping other servers.
  --server <name>    Name of the MCP server entry. Default: macuse.
  --cwd <path>       Resolve relative paths from here. Default: package root.
  --pretty           Format JSON output for reading.
  -h, --help         Show this help.

The configuration uses the full paths to Node and this checkout. If either
moves, regenerate the configuration and restart the MCP server.
`,
  );
}

/** @param {string} value */
function tomlString(value) {
  return JSON.stringify(value).replaceAll("\u007f", "\\u007f");
}

/** @param {string} key */
function tomlKey(key) {
  return /^[A-Za-z0-9_-]+$/u.test(key) ? key : tomlString(key);
}

/** @param {string} name @param {ServerEntry} entry */
function formatCodexToml(name, entry) {
  const key = tomlKey(name);
  const args = entry.args.map(tomlString).join(", ");
  const lines = [
    `[mcp_servers.${key}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [${args}]`,
  ];
  const envEntries = Object.entries(entry.env);
  if (envEntries.length > 0) {
    lines.push("", `[mcp_servers.${key}.env]`);
    for (const [envKey, envValue] of envEntries) {
      lines.push(`${tomlKey(envKey)} = ${tomlString(envValue)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** @param {unknown} current @param {string} entryPath @param {ServerEntry} entry */
function mergeEntry(current, entryPath, entry) {
  if (current === undefined) {
    return entry;
  }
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

/** @param {import("jsonc-parser").Node | undefined} parent @param {string} key @param {string} path */
function configMember(parent, key, path) {
  const members = parent?.children?.filter((node) => node.children?.[0]?.value === key) ?? [];
  // JSON.parse validates the last occurrence, while jsonc-parser edits the first.
  if (members.length > 1) {
    throw new Error(`${path}: duplicate keys for ${JSON.stringify(key)}.`);
  }
  return members[0]?.children?.[1];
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
  configMember(configMember(parseTree(raw), "mcpServers", path), name, path);
  const current = servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;
  const merged = mergeEntry(current, `${path}: mcpServers.${name}`, entry);
  // Keep jsonc-parser edits strictly bounded (no formattingOptions) so unrelated lines and
  // whitespace outside the owned mcpServers entry are never rewritten, even under --pretty.
  const edits = modify(raw, ["mcpServers", name], merged, {});
  if (pretty) {
    const compactValue = JSON.stringify(merged);
    const prettyValue = JSON.stringify(merged, null, 2);
    return applyEdits(
      raw,
      edits.map((edit) => ({
        ...edit,
        content: edit.content.replace(compactValue, () => prettyValue),
      })),
    );
  }
  return applyEdits(raw, edits);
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
  // Atomic writes alone lost 6 of 12 concurrent registrations; proper-lockfile hasn't been maintained since 2021.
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
  // write-file-atomic@8 ignores short writes; verify its staged output before publishing.
  const staging = mkdtempSync(resolve(dirname(path), ".macuse-config-"));
  const stagedPath = resolve(staging, basename(path));
  try {
    writeFileAtomic.sync(stagedPath, content, { mode: mode ?? 0o600 });
    if (statSync(stagedPath).size !== Buffer.byteLength(content)) {
      throw new Error(`Short write while saving config ${path}.`);
    }
    renameSync(stagedPath, path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** @param {string} path */
function configPath(path) {
  const seen = new Set();
  let target = path;
  while (true) {
    const parent = realpathSync.native(dirname(target));
    target = resolve(parent, basename(target));
    if (seen.has(target)) {
      throw new Error(`Config symlink cycle at ${target}.`);
    }
    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
      return target;
    }
    seen.add(target);
    const link = readlinkSync(target);
    target = isAbsolute(link) ? link : `${parent}/${link}`;
  }
}

/** @param {string} outPath @param {{ name: string, entry: ServerEntry, pretty: boolean }} server */
async function writeJsonConfig(outPath, server) {
  const path = resolve(outPath);
  ensureDir(dirname(path));
  const target = configPath(path);
  const release = await acquireLock(`${target}.lock`, performance.now() + 10_000);
  try {
    const info = statSync(target, { throwIfNoEntry: false });
    const raw = info === undefined ? "" : readFileSync(target, "utf8");
    const merged = mergeConfig(raw, target, server);
    writeAtomic(target, merged, info?.mode);
  } finally {
    release();
  }
  return path;
}

/** @param {string} client @param {string} cwd @returns {ServerEntry} */
function createServerEntry(client, cwd) {
  return {
    ...(client === "claude-code" ? { type: "stdio" } : {}),
    command: process.execPath,
    args: [resolve(REPO_ROOT, "tools/macuse-mcp.mjs")],
    env: { MACUSE_CWD: resolve(cwd) },
  };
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
      "Expected antigravity, cursor, claude-desktop, claude-code, codex, or generic. See node tools/macuse-config.mjs --help.",
    );
  }
  const serverEntry = createServerEntry(client, values.cwd);
  if (client === "codex") {
    if (values.out !== undefined) {
      throw new Error(
        "--out only supports JSON mcpServers files. For Codex, omit --out to print the TOML snippet for ~/.codex/config.toml or run `codex mcp add`.",
      );
    }
    process.stdout.write(formatCodexToml(values.server, serverEntry));
    return;
  }
  if (values.out === undefined) {
    const config = { mcpServers: { [values.server]: serverEntry } };
    process.stdout.write(`${JSON.stringify(config, null, values.pretty === true ? 2 : 0)}\n`);
    return;
  }
  const path = await writeJsonConfig(values.out, {
    name: values.server,
    entry: serverEntry,
    pretty: values.pretty === true,
  });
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
