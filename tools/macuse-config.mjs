#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  readdirSync,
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
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  format,
  modify,
  parseTree,
} from "jsonc-parser";
import { withCleanup, withSignals } from "../lib/process-signals.mjs";
import { ensureDir, REPO_ROOT, VERSION, writeAtomic } from "./macuse-utils.mjs";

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

/** @param {import("jsonc-parser").Node | undefined} parent @param {string} key @param {string} path */
function configMember(parent, key, path) {
  const members = properties(parent, key);
  // JSON.parse validates the last occurrence, while jsonc-parser edits the first.
  if (members.length > 1) {
    throw new Error(`${path}: duplicate keys for ${JSON.stringify(key)}.`);
  }
  return members[0]?.children?.[1];
}

/** @param {import("jsonc-parser").Node | undefined} parent @param {string} key */
function properties(parent, key) {
  return parent?.children?.filter((node) => node.children?.[0]?.value === key) ?? [];
}

/** @param {string} text @param {import("jsonc-parser").Node} property */
function removeProperty(text, property) {
  // jsonc-parser's deletion can swallow a neighboring member's comments.
  // Remove only the property and one comma, leaving trivia between members intact.
  const scanner = createScanner(text, true);
  /** @param {number} offset */
  const commaAfter = (offset) => {
    scanner.setPosition(offset);
    scanner.scan();
    const next = scanner.getTokenOffset();
    return text[next] === "," ? next : undefined;
  };
  let comma = commaAfter(property.offset + property.length);
  if (comma === undefined) {
    const siblings = property.parent?.children ?? [];
    const previous = siblings[siblings.indexOf(property) - 1];
    if (previous !== undefined) {
      comma = commaAfter(previous.offset + previous.length);
    }
  }
  return applyEdits(text, [
    { offset: property.offset, length: property.length, content: "" },
    ...(comma === undefined ? [] : [{ offset: comma, length: 1, content: "" }]),
  ]);
}

/** @param {string} raw @param {string[]} path @param {boolean} keepLast */
function removeMembers(raw, path, keepLast) {
  const tree = parseTree(raw);
  const parent = tree && findNodeAtLocation(tree, path.slice(0, -1));
  const name = path.at(-1) ?? "";
  const members = properties(parent, name);
  if (keepLast) {
    members.pop();
  }
  return members.reverse().reduce(removeProperty, raw);
}

/** @param {string} raw @param {string[]} path @param {unknown} value */
function setMember(raw, path, value) {
  const text = removeMembers(raw, path, true);
  // Insert before existing members to keep trailing comments on their original values.
  return applyEdits(text, modify(text, path, value, { getInsertionIndex: () => 0 }));
}

/** @param {import("jsonc-parser").Node | undefined} env @param {string} label */
function validateEnv(env, label) {
  if (env === undefined) {
    return;
  }
  if (env.type !== "object") {
    throw new Error(`${label}.env must be a JSON object.`);
  }
  const members = new Map(
    env.children?.map(({ children }) => [String(children?.[0]?.value), children?.[1]?.type]),
  );
  for (const [key, type] of members) {
    if (type !== "string") {
      throw new Error(`${label}.env[${JSON.stringify(key)}] must be a string.`);
    }
  }
}

/** @param {string} raw @param {string[]} path @param {string} label @param {import("jsonc-parser").Node} node @param {ServerEntry} entry */
function updateEntry(raw, path, label, node, { env, ...entry }) {
  if (node.type !== "object") {
    throw new Error(`${label} must be a JSON object.`);
  }
  const currentEnv = properties(node, "env").at(-1)?.children?.[1];
  validateEnv(currentEnv, label);
  let text = raw;
  const remoteFields = ["serverUrl", "url", "httpUrl", "transport", "headers"];
  const type = /** @type {unknown} */ (properties(node, "type").at(-1)?.children?.[1]?.value);
  if (typeof type === "string" && remoteTypes.has(type.toLowerCase())) {
    remoteFields.push("type");
  }
  for (const key of remoteFields) {
    text = removeMembers(text, [...path, key], false);
  }
  for (const [key, value] of Object.entries(entry)) {
    text = setMember(text, [...path, key], value);
  }
  const envPath = [...path, "env"];
  if (currentEnv === undefined) {
    return setMember(text, envPath, env);
  }
  text = removeMembers(text, envPath, true);
  for (const [key, value] of Object.entries(env)) {
    text = setMember(text, [...envPath, key], value);
  }
  return text;
}

/** @param {string} raw @param {string[]} path */
function prettyEntry(raw, path) {
  const tree = parseTree(raw);
  const node = tree && findNodeAtLocation(tree, path);
  if (node === undefined) {
    return raw;
  }
  const { offset, length } = node;
  const value = raw.slice(offset, offset + length);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lineStart = raw.lastIndexOf("\n", offset - 1) + 1;
  const indent = /^[ \t]*/u.exec(raw.slice(lineStart, offset))?.[0] ?? "";
  const edits = format(value, undefined, { eol, tabSize: 2, insertSpaces: true });
  const pretty = applyEdits(value, edits).replaceAll(eol, `${eol}${indent}`);
  return raw.slice(0, offset) + pretty + raw.slice(offset + length);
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
  const entryPath = ["mcpServers", name];
  const updated =
    entryNode === undefined
      ? applyEdits(raw, modify(raw, entryPath, entry, {}))
      : updateEntry(raw, entryPath, `${path}: mcpServers.${name}`, entryNode, entry);
  return pretty ? prettyEntry(updated, entryPath) : updated;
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

/** @param {string} path @param {boolean} [unpublished] */
function lockOwnerIsDead(path, unpublished = false) {
  try {
    const record = readFileSync(path, "utf8");
    if (unpublished && !record.endsWith("\n")) {
      // A contender may have opened its owner file but not finished writing it.
      return false;
    }
    const pid = Number(record);
    if (!/^[1-9]\d*\n?$/u.test(record) || pid > 2_147_483_647) {
      return !unpublished;
    }
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (
      hasCode(error, "ENOENT") ||
      hasCode(error, "EPERM") ||
      (unpublished && hasCode(error, "EACCES"))
    ) {
      return false;
    }
    if (hasCode(error, "ESRCH")) {
      return true;
    }
    throw error;
  }
}

/** @param {string} path */
function reapDeadOwners(path) {
  const dir = dirname(path);
  const prefix = `${basename(path)}.`;
  let files;
  try {
    files = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // Updating a known config does not require permission to list its directory.
    if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) {
      return;
    }
    throw error;
  }
  for (const file of files) {
    if (
      file.isFile() &&
      file.name.startsWith(prefix) &&
      /^(?:reap\.)*[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(file.name.slice(prefix.length))
    ) {
      const owner = resolve(dir, file.name);
      if (lockOwnerIsDead(owner, true)) {
        rmSync(owner, { force: true });
      }
    }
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
          await withCleanup(
            async () => {
              rmSync(owner);
              reapDeadOwners(path);
              await run();
            },
            () => rmSync(path, { force: true }),
          );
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
