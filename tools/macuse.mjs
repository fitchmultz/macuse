#!/usr/bin/env node
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { tools } from "../lib/tools.mjs";

/** @typedef {import("../lib/macuse-session.mjs").MacuseSession} MacuseSession */

async function printUsage() {
  const { VERSION } = await import("./macuse-utils.mjs");
  process.stdout.write(
    `macuse ${VERSION}\n\nUsage:\n  macuse tools [--pretty]\n  macuse call <tool> [json] [--file path]\n  macuse session\n  macuse browser install\n  macuse --help\n\nUse inline JSON or --file for the argument object. Omit both for {}.\nSession input: one {"tool":"macuse_list","input":{}} per line, with one JSON result per request. Snapshots persist within the session.\n`,
  );
}

/** @param {unknown} value @param {boolean} [pretty] */
function print(value, pretty = false) {
  return process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : 0)}\n`);
}

/** @param {MacuseSession} session @param {string} name @param {unknown} input @param {AbortSignal} signal */
async function call(session, name, input, signal) {
  const result = await session.callTool(name, input, { signal });
  if (!print(result)) {
    await once(process.stdout, "drain", { signal });
  }
  if (result.isError) {
    process.exitCode ??= 1;
  }
}

/** @param {MacuseSession} session @param {AbortSignal} signal */
async function runSessionLines(session, signal) {
  const { isObject } = await import("../lib/guards.mjs");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, signal });
  try {
    for await (const line of lines) {
      if (signal.aborted) {
        break;
      }
      if (line.trim() === "") {
        continue;
      }
      const request = /** @type {unknown} */ (JSON.parse(line));
      if (!isObject(request) || typeof request.tool !== "string" || !isObject(request.input)) {
        throw new Error('Expected a JSON object with a "tool" name and an "input" object.');
      }
      await call(session, request.tool, request.input, signal);
    }
  } finally {
    lines.close();
  }
}

/** @param {(session: MacuseSession, signal: AbortSignal) => Promise<void>} run */
async function withSession(run) {
  const { MacuseSession } = await import("../lib/macuse-session.mjs");
  const session = new MacuseSession();
  const controller = new AbortController();
  /** @param {NodeJS.Signals} signal */
  const cancel = (signal) => {
    process.exitCode = 128 + constants.signals[signal];
    controller.abort();
  };
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) {
    process.on(signal, cancel);
  }
  try {
    await run(session, controller.signal);
  } finally {
    try {
      await session.stop();
    } finally {
      for (const signal of signals) {
        process.off(signal, cancel);
      }
    }
  }
}

/** @param {string[]} args @param {string | undefined} file */
async function runCall(args, file) {
  const [tool, json, extra] = args;
  if (tool === undefined || extra !== undefined) {
    throw new Error("Usage: macuse call <tool> [json] [--file path]");
  }
  if (json !== undefined && file !== undefined) {
    throw new Error("Use inline JSON or --file, not both.");
  }
  await withSession(async (session, signal) => {
    const text =
      file === undefined ? (json ?? "{}") : await readFile(file, { encoding: "utf8", signal });
    const input = /** @type {unknown} */ (JSON.parse(text));
    await call(session, tool, input, signal);
  });
}

/** @param {string} command @param {string[]} args @param {{ file?: string, pretty?: boolean }} values */
function checkArguments(command, args, values) {
  if (values.file !== undefined && command !== "call") {
    throw new Error("--file is only valid with call.");
  }
  if (values.pretty === true && command !== "tools") {
    throw new Error("--pretty is only valid with tools.");
  }
  if (command === "browser") {
    if (args.length !== 1 || args[0] !== "install") {
      throw new Error("Usage: macuse browser install");
    }
  } else if (args.length > 0 && command !== "call") {
    throw new Error(`${command} does not take positional arguments.`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      pretty: { type: "boolean" },
      file: { type: "string" },
    },
  });
  const [command, ...args] = positionals;
  if (values.help === true || command === undefined) {
    await printUsage();
    return;
  }
  checkArguments(command, args, values);
  switch (command) {
    case "browser": {
      const { installBrowserHost } = await import("../lib/browser-install.mjs");
      const directory = await installBrowserHost();
      process.stdout.write(
        `Registered the Macuse host for Chrome and Brave on macOS.\nOnce per profile, open chrome://extensions or brave://extensions, turn on Developer mode and choose Load unpacked.\nPress Command-Shift-G and paste this folder path:\n${directory}\n`,
      );
      break;
    }
    case "tools":
      print(tools, values.pretty === true);
      break;
    case "session":
      await withSession(runSessionLines);
      break;
    case "call":
      await runCall(args, values.file);
      break;
    default:
      throw new Error(`Unknown command: ${command}. See macuse --help.`);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`macuse: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode ??= 1;
}
