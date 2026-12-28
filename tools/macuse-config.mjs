#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { applyEdits, getNodeValue, modify, parseTree } from "jsonc-parser";
import {
  ensureDir,
  REPO_ROOT,
  VERSION,
  withCleanup,
  withSignals,
  writeAtomic,
} from "./macuse-utils.mjs";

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
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  if (text.trim() === "") {
    return `${JSON.stringify({ mcpServers: { [name]: entry } }, null, pretty ? 2 : 0)}\n`;
  }
  /** @type {import("jsonc-parser").ParseError[]} */
  const errors = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  const syntaxError = errors[0];
  if (syntaxError !== undefined) {
    const { line, column } = errorPosition(text, syntaxError.offset);
    throw new Error(`${path}: invalid JSON at line ${line} column ${column}`);
  }
  if (tree?.type !== "object") {
    throw new Error(`${path}: expected a JSON object.`);
  }
  const serversNode = configMember(tree, "mcpServers", path);
  if (serversNode !== undefined && serversNode.type !== "object") {
    throw new Error(`${path}: expected "mcpServers" to be a JSON object.`);
  }
  const entryNode = configMember(serversNode, name, path);
  /** @type {unknown} */
  const current = entryNode === undefined ? undefined : getNodeValue(entryNode);
  const merged = mergeEntry(current, `${path}: mcpServers.${name}`, entry);
  const edits = modify(raw, ["mcpServers", name], merged, {});
  if (pretty) {
    const compactValue = JSON.stringify(merged);
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    return applyEdits(
      raw,
      edits.map((edit) => {
        const lineStart = raw.lastIndexOf("\n", edit.offset - 1) + 1;
        const indent = /^[ \t]*/u.exec(raw.slice(lineStart, edit.offset))?.[0] ?? "";
        const prettyValue = JSON.stringify(merged, null, 2).replaceAll("\n", `${eol}${indent}`);
        return {
          ...edit,
          content: edit.content.replace(compactValue, () => prettyValue),
        };
      }),
    );
  }
  return applyEdits(raw, edits);
}

/** @param {string} text @param {number} offset @returns {{ line: number, column: number }} */
function errorPosition(text, offset) {
  let line = 1;
  let column = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

/** @param {string} path */
function lockOwnerIsDead(path) {
  try {
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) {
      // linkSync publishes only complete owner records, so malformed locks cannot be in progress.
      return true;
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

/**
 * @param {string} path
 * @param {{deadline: number, signal: AbortSignal}} options
 * @param {() => Promise<void>} run
 * @returns {Promise<void>}
 */
async function withLock(path, options, run) {
  const { deadline, signal } = options;
  const owner = `${path}.${randomUUID()}`;
  await withCleanup(
    async () => {
      writeFileSync(owner, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      let backoff = 5;
      do {
        signal.throwIfAborted();
        if (publishLock(owner, path)) {
          await withCleanup(run, () => rmSync(path, { force: true }));
          return;
        }
        if (lockOwnerIsDead(path)) {
          // Recheck while serialized: another writer might have replaced the dead owner.
          await withLock(`${path}.reap`, options, async () => {
            if (lockOwnerIsDead(path)) {
              rmSync(path, { force: true });
            }
          });
        }
        await delay(backoff, undefined, { signal });
        backoff = Math.min(80, backoff * 2);
      } while (performance.now() < deadline);
      throw new Error(`Timed out waiting for config lock ${path}.`);
    },
    () => rmSync(owner, { force: true }),
  );
}

/** @param {string} path */
function configPath(path) {
  const seen = new Set();
  let target = path;
  while (true) {
    ensureDir(dirname(target));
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
  const target = configPath(path);
  return withSignals(async ({ signal }) => {
    await withLock(`${target}.lock`, { deadline: performance.now() + 10_000, signal }, async () => {
      const info = statSync(target, { throwIfNoEntry: false });
      const raw = info === undefined ? "" : readFileSync(target, "utf8");
      const merged = mergeConfig(raw, target, server);
      writeAtomic(target, merged, 0o600);
    });
    return path;
  });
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
    positionals: [client = "cursor", ...extra],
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
  if (!supportedClients.has(client)) {
    throw new Error(
      `Unknown client ${JSON.stringify(client)}. Expected antigravity, cursor, claude-desktop, claude-code, codex, or generic. See node tools/macuse-config.mjs --help.`,
    );
  }
  if (extra.length > 0) {
    throw new Error(
      "Unexpected extra positional argument. To update a config file, pass --out <path>. See node tools/macuse-config.mjs --help.",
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
  if (path !== undefined) {
    process.stdout.write(`${path}\n`);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `macuse-config: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode ??= 1;
}
