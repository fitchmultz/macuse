#!/usr/bin/env node
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { withCleanup, withSignals } from "./macuse-utils.mjs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { tools } from "../lib/tools.mjs";

/** @typedef {import("../lib/macuse-session.mjs").MacuseSession} MacuseSession */

/** @type {AbortController | undefined} */
let activeController;
const outputState = { closed: false };
const commands = new Set(["browser", "tools", "session", "focus", "call"]);

function abortActive() {
  activeController?.abort();
}

process.stdout.on("error", (/** @type {NodeJS.ErrnoException} */ error) => {
  outputState.closed = true;
  if (error.code === "EPIPE") {
    process.exitCode ??= 0;
  } else {
    process.stderr.write(`macuse: ${error.message}\n`);
    process.exitCode ??= 1;
  }
  abortActive();
});
process.stdout.once("close", abortActive);

async function printUsage() {
  const { VERSION } = await import("./macuse-utils.mjs");
  process.stdout.write(
    `Macuse ${VERSION}

Usage:
  node tools/macuse.mjs tools [--pretty]
  node tools/macuse.mjs call <tool> [json | --file path]
  node tools/macuse.mjs session
  node tools/macuse.mjs focus [--last 10m]
  node tools/macuse.mjs browser install
  node tools/macuse.mjs --help

If macuse is on your PATH, use it in place of node tools/macuse.mjs.

List running apps without requesting Accessibility:
  node tools/macuse.mjs call macuse_list '{"includeWindows":false}'

The tools command lists each tool and the inputs it accepts. When calling
a tool, pass a JSON object inline or with --file. The default input is {}.

Use session to keep snapshots and recordings across calls. Send one request
per line and read one JSON result per request. For example:
  {"tool":"macuse_list","input":{"includeWindows":false}}

Use focus to stream focus changes and Macuse actions as JSON Lines until
Ctrl-C. Use focus --last 10m for best-effort WindowServer history instead.

To link Chrome or Brave, run browser install once, then follow the printed
steps in each profile you want to use.
`,
  );
}

/** @param {unknown} value @param {boolean} [pretty] */
function print(value, pretty = false) {
  return process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : 0)}\n`);
}

/** @param {unknown} row @param {AbortSignal} signal */
async function printLine(row, signal) {
  // A live action marker can fill stdout while a native sample is in flight.
  while (process.stdout.writableNeedDrain) {
    await once(process.stdout, "drain", { signal });
  }
  if (!print(row)) {
    await once(process.stdout, "drain", { signal });
  }
}

/** @param {MacuseSession} session @param {string} name @param {unknown} input @param {AbortSignal} signal */
async function call(session, name, input, signal) {
  const result = await session.callTool(name, input, { signal });
  await printLine(result, signal);
  if (result.isError) {
    process.exitCode ??= 1;
  }
}

/** @param {string} line @returns {{ tool: string, input: Record<string, unknown> } | { error: string }} */
function parseSessionRequest(line) {
  let request;
  try {
    request = /** @type {unknown} */ (JSON.parse(line));
  } catch {
    return { error: 'Expected a valid JSON object with a "tool" name.' };
  }
  if (!isObject(request) || typeof request.tool !== "string") {
    return { error: 'Expected a JSON object with a "tool" name and an optional "input" object.' };
  }
  const input = request.input === undefined ? {} : request.input;
  if (!isObject(input)) {
    return { error: 'Expected "input" to be a JSON object.' };
  }
  return { tool: request.tool, input };
}

/** @param {MacuseSession} session @param {AbortSignal} signal */
async function runSessionLines(session, signal) {
  const { failureResult } = await import("../lib/macuse-session.mjs");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, signal });
  try {
    for await (const line of lines) {
      if (signal.aborted) {
        break;
      }
      if (line.trim() === "") {
        continue;
      }
      const request = parseSessionRequest(line);
      if ("error" in request) {
        await printLine(failureResult("session", request.error, "not_dispatched"), signal);
        process.exitCode ??= 1;
        continue;
      }
      await call(session, request.tool, request.input, signal);
    }
  } finally {
    lines.close();
  }
}

/** @param {(controller: AbortController) => Promise<void>} run */
async function withCliSignals(run) {
  await withSignals(async (controller) => {
    activeController = controller;
    try {
      await run(controller);
    } finally {
      if (activeController === controller) {
        activeController = undefined;
      }
    }
  });
}

/** @param {(session: MacuseSession, signal: AbortSignal) => Promise<void>} run */
async function withSession(run) {
  const { MacuseSession } = await import("../lib/macuse-session.mjs");
  await withCliSignals(async ({ signal }) => {
    const session = new MacuseSession();
    await withCleanup(
      () => run(session, signal),
      () => session.stop(),
    );
  });
}

/** @param {AbortSignal} signal */
async function streamFocus(signal) {
  const { NativeClient } = await import("../lib/native-client.mjs");
  const { listenFocusActions } = await import("../lib/focus-actions.mjs");
  const client = new NativeClient({ promptOnFirstUse: false });
  let dropped = 0;
  const reportDrops = () => {
    if (!signal.aborted) {
      print({ source: "macuse", event: "dropped", count: dropped, at: new Date().toISOString() });
    }
    dropped = 0;
  };
  await withCleanup(
    async () => {
      const stop = await listenFocusActions((row) => {
        if (signal.aborted) {
          return;
        }
        if (process.stdout.writableNeedDrain) {
          dropped++;
          if (dropped === 1) {
            process.stdout.once("drain", reportDrops);
          }
          return;
        }
        print(row);
      }, signal);
      await withCleanup(async () => {
        while (!signal.aborted) {
          while (process.stdout.writableNeedDrain) {
            await once(process.stdout, "drain", { signal });
          }
          const reply = await client.call("focus_next", { promptAccessibility: false }, { signal });
          if (!isObject(reply) || !isUnknownArray(reply.events) || !reply.events.every(isObject)) {
            throw new Error("Invalid focus response.");
          }
          for (const row of reply.events) {
            await printLine(row, signal);
          }
        }
      }, stop);
    },
    async () => {
      process.stdout.off("drain", reportDrops);
      await client.stop();
    },
  );
}

/** @param {string | undefined} last @param {AbortController} controller */
async function runFocus(last, controller) {
  const { signal } = controller;
  try {
    if (last === undefined) {
      await streamFocus(signal);
      return;
    }
    const { focusHistory } = await import("../lib/focus-history.mjs");
    for await (const row of focusHistory(last, signal)) {
      await printLine(row, signal);
    }
  } catch (error) {
    if (!signal.aborted) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(last === undefined ? `Unable to stream focus events: ${message}` : message, {
        cause: error,
      });
    }
  }
}

/** @param {string[]} args @param {string | undefined} file */
async function runCall(args, file) {
  const [tool, json, extra] = args;
  if (tool === undefined || extra !== undefined) {
    throw new Error("Usage: node tools/macuse.mjs call <tool> [json | --file path]");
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
      throw new Error("Usage: node tools/macuse.mjs browser install");
    }
  } else if (args.length > 0 && command !== "call") {
    throw new Error(`${command} does not take positional arguments.`);
  }
}

function parseCommand() {
  const options = /** @type {const} */ ({
    help: { type: "boolean", short: "h" },
    pretty: { type: "boolean" },
    file: { type: "string" },
    last: { type: "string" },
  });
  try {
    return parseArgs({ allowPositionals: true, options });
  } catch (error) {
    const { positionals } = parseArgs({ options, strict: false });
    if (positionals[0] === "focus") {
      throw new Error("Usage: node tools/macuse.mjs focus [--last 10m]", { cause: error });
    }
    throw error;
  }
}

async function main() {
  const { values, positionals } = parseCommand();
  const [command, ...args] = positionals;
  if (command !== undefined && !commands.has(command) && values.help !== true) {
    throw new Error(`Unknown command: ${command}. See node tools/macuse.mjs --help.`);
  }
  if (values.last !== undefined && command !== "focus") {
    throw new Error("--last is only valid with focus.");
  }
  if (values.help === true || command === undefined) {
    await printUsage();
    return;
  }
  checkArguments(command, args, values);
  switch (command) {
    case "browser": {
      if (process.platform !== "darwin") {
        throw new Error("browser install requires macOS.");
      }
      await withCliSignals(async ({ signal }) => {
        const { installBrowserHost } = await import("../lib/browser-install.mjs");
        signal.throwIfAborted();
        const directory = await installBrowserHost();
        signal.throwIfAborted();
        process.stdout.write(
          `Macuse is ready to link Chrome and Brave.

Once per profile, click Add to Chrome or Add to Brave:
https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl

Or for custom page_eval:
1. Open chrome://extensions or brave://extensions.
2. Turn on Developer mode and choose Load unpacked.
3. Press Command-Shift-G, paste this path and select the folder:
${directory}
4. Open Macuse → Details → Allow User Scripts, turn it on, then click Reload.
`,
        );
      });
      break;
    }
    case "tools":
      print(tools, values.pretty === true);
      break;
    case "session":
      await withSession(runSessionLines);
      break;
    case "focus":
      if (values.last !== undefined && !/^(?:0*[1-9]\d*[smhd]?|boot)$/u.test(values.last)) {
        throw new Error("Expected --last <number>[s|m|h|d] or boot, for example --last 10m.");
      }
      await withCliSignals((controller) => runFocus(values.last, controller));
      break;
    case "call":
      await runCall(args, values.file);
      break;
  }
}

try {
  await main();
} catch (error) {
  if (!outputState.closed) {
    process.stderr.write(`macuse: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode ??= 1;
  }
}
