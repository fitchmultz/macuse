#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ensureDir, REPO_ROOT, VERSION } from "./macuse-utils.mjs";

function help() {
  process.stdout.write(
    `macuse config ${VERSION}\n\nUsage:\n  macuse-config [cursor|generic|claude-desktop] [options]\n\nGenerates the stdio MCP configuration for the native macuse server.\n\nOptions:\n  --out <path>       Write config to a file instead of stdout.\n  --server <name>    MCP server name. Default: macuse.\n  --cwd <path>       Base directory for relative paths. Default: package root.\n  --pretty           Pretty-print JSON.\n  -h, --help         Show this help.\n`,
  );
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
  if (!new Set(["cursor", "generic", "claude-desktop"]).has(client) || extra !== undefined) {
    throw new Error("Expected cursor, generic, or claude-desktop. See macuse-config --help.");
  }
  const config = {
    mcpServers: {
      [values.server]: {
        command: process.execPath,
        args: [resolve(REPO_ROOT, "tools/macuse-mcp.mjs")],
        env: { MACUSE_CWD: resolve(values.cwd) },
      },
    },
  };
  const json = `${JSON.stringify(config, null, values.pretty === true ? 2 : 0)}\n`;
  if (values.out === undefined) {
    process.stdout.write(json);
    return;
  }
  const path = resolve(values.out);
  ensureDir(dirname(path));
  writeFileSync(path, json);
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
