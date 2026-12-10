#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ensureDir, REPO_ROOT, VERSION } from "./macuse-utils.mjs";

const supportedClients = new Set(["antigravity", "cursor", "generic", "claude-desktop"]);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function help() {
  process.stdout.write(
    `macuse config ${VERSION}\n\nUsage:\n  macuse-config [antigravity|cursor|claude-desktop|generic] [options]\n\nGenerates the stdio MCP configuration for the native macuse server.\n\nOptions:\n  --out <path>       Write or merge config into a JSON file instead of stdout.\n  --server <name>    MCP server name. Default: macuse.\n  --cwd <path>       Base directory for relative paths. Default: package root.\n  --pretty           Pretty-print JSON.\n  -h, --help         Show this help.\n`,
  );
}

/**
 * @param {string} path
 * @param {string} serverName
 * @param {{ command: string, args: string[], env: Record<string, string> }} serverEntry
 * @returns {Record<string, unknown>}
 */
function mergeExistingConfig(path, serverName, serverEntry) {
  if (!existsSync(path)) {
    return { mcpServers: { [serverName]: serverEntry } };
  }
  const raw = readFileSync(path, "utf8").trim();
  if (raw === "") {
    return { mcpServers: { [serverName]: serverEntry } };
  }
  const existing = /** @type {unknown} */ (JSON.parse(raw));
  if (!isRecord(existing)) {
    throw new Error(`${path}: expected a JSON object.`);
  }
  const existingServers = existing.mcpServers;
  if (existingServers !== undefined && !isRecord(existingServers)) {
    throw new Error(`${path}: expected "mcpServers" to be a JSON object.`);
  }
  const existingEntry = existingServers?.[serverName];
  const existingEnv = isRecord(existingEntry) ? existingEntry.env : undefined;
  return {
    ...existing,
    mcpServers: {
      ...existingServers,
      [serverName]: {
        ...(isRecord(existingEntry) ? existingEntry : {}),
        ...serverEntry,
        env: {
          ...(isRecord(existingEnv) ? existingEnv : {}),
          ...serverEntry.env,
        },
      },
    },
  };
}

function main() {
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
  const merged = mergeExistingConfig(path, values.server, serverEntry);
  const indent = values.pretty === true || existsSync(path) ? 2 : 0;
  ensureDir(dirname(path));
  writeFileSync(path, `${JSON.stringify(merged, null, indent)}\n`);
  process.stdout.write(`${path}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `macuse-config: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
