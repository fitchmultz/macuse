#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { NativeClient, NativeRpcError } from "../lib/native-client.mjs";
import { tools } from "../lib/tools.mjs";
import { assertExited, liveFixture } from "./validate-live-fixture.mjs";
import { VERSION } from "./macuse-utils.mjs";

/** @param {string} name */
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
async function quick() {
  const client = new NativeClient();
  try {
    const ping = await client.call("ping");
    assert.ok(isObject(ping) && ping.pong === true && typeof ping.pid === "number");
    const access = await client.call("permissions");
    assert.ok(
      isObject(access) &&
        typeof access.accessibility === "boolean" &&
        typeof access.screenCapture === "boolean",
    );
    const listing = await client.call("list", {
      includeApps: true,
      includeWindows: true,
      includeDisplays: true,
    });
    assert.ok(
      isObject(listing) &&
        isUnknownArray(listing.apps) &&
        isUnknownArray(listing.windows) &&
        isUnknownArray(listing.displays),
    );
    await assert.rejects(
      client.call("wait", {
        condition: { kind: "window_absent" },
        saveImagePath: "/tmp/macuse-never.png",
      }),
      (error) => error instanceof NativeRpcError && error.code === "invalid_argument",
    );
    await client.stop();
    assertExited(ping.pid);
    return {
      permissions: access,
      apps: listing.apps.length,
      windows: listing.windows.length,
      displays: listing.displays.length,
      helperExited: true,
    };
  } finally {
    await client.stop();
  }
}
async function offlineMcp() {
  const client = new Client({ name: "macuse-validation", version: VERSION });
  try {
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [script("./macuse-mcp.mjs")] }),
    );
    const list = await client.listTools();
    assert.deepEqual(
      list.tools.map((t) => [t.name, t.inputSchema]),
      tools.map((t) => [t.name, t.inputSchema]),
    );
    for (const name of ["macuse_act", "macuse_unknown"]) {
      const r = await client.callTool({ name, arguments: {} });
      assert.equal(r.isError, true);
      assert.ok(isObject(r._meta?.macuse) && r._meta.macuse.dispatched === false);
    }
    const browserOnDisplay = await client.callTool({
      name: "macuse_observe",
      arguments: { scope: "display", includeBrowserMetadata: true },
    });
    assert.equal(browserOnDisplay.isError, true);
    assert.ok(
      isObject(browserOnDisplay._meta?.macuse) &&
        browserOnDisplay._meta.macuse.dispatched === false,
    );
    return list.tools.length;
  } finally {
    await client.close();
  }
}
async function liveMcp() {
  const child = spawn(process.execPath, [script("./macuse-mcp.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 90000);
  try {
    const lines = reader[Symbol.asyncIterator]();
    /** @param {number} id @param {string} method @param {Record<string,unknown>} params */
    const rpc = async (id, method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const line = await lines.next();
      assert.ok(line.done !== true);
      const reply = /** @type {unknown} */ (JSON.parse(line.value));
      assert.ok(isObject(reply) && reply.id === id && isObject(reply.result));
      return reply.result;
    };
    await rpc(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "macuse-validation", version: VERSION },
    });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const result = await rpc(2, "tools/call", {
      name: "macuse_list",
      arguments: { includeWindows: false, includeDisplays: true },
    });
    assert.ok(
      result.isError === false &&
        isObject(result._meta) &&
        isObject(result._meta.macuse) &&
        isUnknownArray(result._meta.macuse.displays),
    );
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    return { roundTrip: true, stdinEofExit: 0 };
  } finally {
    clearTimeout(timer);
    reader.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await closed;
  }
}
/** @param {string[]} args */
export function parseValidationArgs(args) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "mcp-only": { type: "boolean" },
      "with-capture": { type: "boolean" },
      "skip-capture": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [mode = "quick"] = positionals;
  const withCapture = values["with-capture"] === true;
  const skipCapture = values["skip-capture"] === true;
  if (values.help !== true) {
    assert.ok(
      positionals.length <= 1 &&
        (values["mcp-only"] !== true || mode === "extension") &&
        (!(withCapture || skipCapture) || mode === "live-fixture") &&
        !(withCapture && skipCapture),
      "Invalid validation arguments",
    );
  }
  return { mode, values, withCapture };
}

async function main() {
  const { mode, values, withCapture } = parseValidationArgs(process.argv.slice(2));
  if (values.help === true) {
    console.log(
      "Usage: validate-macuse.mjs extension [--mcp-only] | quick | read-only | live-fixture [--with-capture | --skip-capture] | mcp",
    );
    return;
  }
  switch (mode) {
    case "extension": {
      const count = await offlineMcp();
      if (values["mcp-only"] !== true) {
        const cli = execFileSync(process.execPath, [script("./macuse.mjs"), "tools"], {
          encoding: "utf8",
        });
        assert.deepEqual(JSON.parse(cli), tools);
        execFileSync(
          process.execPath,
          [
            "--test",
            script("./tests/pi-extension.test.mjs"),
            script("./tests/pi-lifecycle.test.mjs"),
          ],
          { stdio: "inherit" },
        );
        if (process.platform === "darwin") {
          execFileSync(process.execPath, [script("./validate-pi-host.mjs")], { stdio: "inherit" });
        }
      }
      console.log({ mode, tools: count });
      break;
    }
    case "quick":
    case "read-only":
      console.log(await quick());
      break;
    case "mcp":
      console.log(await liveMcp());
      break;
    case "live-fixture":
      console.log(await liveFixture({ withCapture }));
      break;
    default:
      throw new Error(`Unknown validation mode: ${mode}`);
  }
}
if (import.meta.main) {
  await main();
}
