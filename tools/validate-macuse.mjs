#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  Client,
  SERVER_INFO_META_KEY,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { NativeClient, NativeRpcError } from "../lib/native-client.mjs";
import { tools } from "../lib/tools.mjs";
import { liveFixture } from "./validate-live-fixture.mjs";
import { expectSame } from "./validate-assert.mjs";
import { monitorChild, VERSION, withCleanup, withSignals } from "./macuse-utils.mjs";

/** @param {string} name */
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
/** @param {AbortController} controller */
async function quick({ signal }) {
  const client = new NativeClient();
  return withCleanup(
    async () => {
      const ping = await client.call("ping", {}, { signal });
      assert.ok(isObject(ping) && ping["pong"] === true && typeof ping["pid"] === "number");
      const access = await client.call("permissions", {}, { signal });
      assert.ok(
        isObject(access) &&
          typeof access["accessibility"] === "boolean" &&
          typeof access["screenCapture"] === "boolean",
      );
      const listing = await client.call(
        "list",
        {
          includeApps: true,
          includeWindows: true,
          includeDisplays: true,
        },
        { signal },
      );
      assert.ok(
        isObject(listing) &&
          isUnknownArray(listing["apps"]) &&
          isUnknownArray(listing["windows"]) &&
          isUnknownArray(listing["displays"]),
      );
      await assert.rejects(
        client.call(
          "wait",
          {
            condition: { kind: "window_absent" },
            saveImagePath: "/tmp/macuse-never.png",
          },
          { signal },
        ),
        (error) => error instanceof NativeRpcError && error.code === "invalid_argument",
      );
      await client.stop();
      assert.equal(client.status().running, false);
      return {
        permissions: access,
        apps: listing["apps"].length,
        windows: listing["windows"].length,
        displays: listing["displays"].length,
        helperDisconnected: true,
      };
    },
    () => client.stop(),
  );
}
const smallClipboard = "Copied text from the fixture.";
const largeClipboardBytes = 6 * 1024 * 1024;
const nearLimitImageLength = 9.25 * 1024 * 1024;
const nearLimitAxLength = 256 * 1024;
const nearLimitElementLength = 200 * 1024;
const completedStep = {
  type: "press",
  status: "ok",
  dispatched: true,
  focusBefore: { frontmostPid: 42, targetFocusedWindowId: 7 },
  focusAfter: { frontmostPid: 42, targetFocusedWindowId: null },
  focusChanged: true,
  userFocusChanged: false,
};

function offlineMcpTransport() {
  // Choose a payload that fits once but not twice in the SDK's real stdio buffer.
  const imageBytes = Math.floor(STDIO_DEFAULT_MAX_BUFFER_SIZE * 0.4);
  const preload = `
    import { mock } from "node:test";
    import { NativeClient } from ${JSON.stringify(new URL("../lib/native-client.mjs", import.meta.url).href)};
    import { MacuseSession } from ${JSON.stringify(new URL("../lib/macuse-session.mjs", import.meta.url).href)};
    mock.method(NativeClient.prototype, "call", async (method, params) => {
      if (method === "act") {
        const observationAfter = { axText: "x".repeat(${STDIO_DEFAULT_MAX_BUFFER_SIZE}) };
        return {
          steps: [${JSON.stringify(completedStep)}], completedCount: 1, totalCount: 1, dispatched: true,
          focusChanged: true, userFocusChanged: false,
          ...observationAfter, observationAfter,
          screenshot: { base64: "A".repeat(${STDIO_DEFAULT_MAX_BUFFER_SIZE}), mimeType: "image/png" },
        };
      }
      if (method !== "observe") throw new Error("Unexpected native call: " + method);
      if (params.textRange) {
        const text = "é".repeat(params.textRange.length);
        return {
          snapshotId: "text-slice",
          axText: "Document tree\\n[e4] AXTextArea\\n" + text,
          textSlice: { text, range: params.textRange },
          ...(params.screenshot ? {
            screenshot: { base64: "A".repeat(${STDIO_DEFAULT_MAX_BUFFER_SIZE}), mimeType: "image/png" }
          } : {}),
        };
      }
      if (params.scope === "clipboard") {
        return {
          scope: "clipboard", format: "text",
          clipboardData: params.clipboard.itemIndex === 1 ? "x".repeat(${largeClipboardBytes}) : ${JSON.stringify(smallClipboard)},
        };
      }
      if (params.windowId === 8) {
        return {
          snapshotId: "near-stdio-limit",
          axText: "x".repeat(${nearLimitAxLength}),
          elements: [{ ref: "e1", role: "AXTextArea", value: "y".repeat(${nearLimitElementLength}) }],
          screenshot: { base64: "A".repeat(${nearLimitImageLength}), mimeType: "image/png" },
        };
      }
      return {
        snapshotId: "mcp-fixture",
        screenshot: {
          base64: Buffer.alloc(${imageBytes}).toString("base64"),
          mimeType: "image/png", width: 2048, height: 2048, bytes: ${imageBytes},
        },
      };
    });
    const callTool = MacuseSession.prototype.callTool;
    mock.method(MacuseSession.prototype, "callTool", async function (name, ...args) {
      if (name === "macuse_reset") throw new Error("Unexpected session failure");
      return callTool.call(this, name, ...args);
    });
  `;
  return new StdioClientTransport({
    command: process.execPath,
    args: [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      script("./macuse-mcp.mjs"),
    ],
  });
}

/** @param {Client} client */
async function checkMcpClipboard(client) {
  for (const [itemIndex, clipboardData] of [
    [0, smallClipboard],
    [1, "x".repeat(largeClipboardBytes)],
  ]) {
    const result = await client.callTool(
      {
        name: "macuse_observe",
        arguments: {
          scope: "clipboard",
          clipboard: { format: "text", itemIndex },
        },
      },
      { timeout: 5_000 },
    );
    assert.equal(result.isError, false);
    assert.ok(isObject(result.structuredContent));
    assert.ok(
      result.structuredContent["clipboardData"] === clipboardData,
      "Incomplete clipboard data",
    );
    assert.ok(isUnknownArray(result.content));
    const text = result.content.flatMap((part) =>
      isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    );
    const inlineClipboard = text.find((block) => block.startsWith('{"clipboardData":'));
    if (itemIndex === 0) {
      assert.equal(inlineClipboard, JSON.stringify({ clipboardData }));
    } else {
      assert.ok(inlineClipboard === undefined, "Large clipboard data was also returned inline");
      assert.ok(text.some((block) => block.includes("structuredContent")));
    }
  }
}

/** @param {Client} client */
async function checkMcpTextSlice(client) {
  // Two-byte characters: one copy fits, two exceed the SDK's stdio buffer.
  for (const screenshot of [false, true]) {
    const textRange = { location: 0, length: Math.ceil(STDIO_DEFAULT_MAX_BUFFER_SIZE / 4) };
    const result = await client.callTool({
      name: "macuse_observe",
      arguments: { windowId: 7, snapshotId: "prior", rootRef: "e4", textRange, screenshot },
    });
    assert.equal(result.isError, false);
    const evidence = result.structuredContent;
    assert.ok(isObject(evidence) && isObject(evidence["textSlice"]), "Missing text slice");
    assert.ok(evidence["textSlice"]["text"] === "é".repeat(textRange.length), "Incomplete slice");
    assert.deepEqual(evidence["textSlice"]["range"], textRange);
    assert.equal(evidence["axText"], "Document tree\n[e4] AXTextArea");
    assert.equal(evidence["snapshotId"], "text-slice");
    if (screenshot) {
      assert.match(String(evidence["mcpNotice"]), /screenshot.*omitted/iu);
    }
  }
}

/** @param {Client} client */
function protocolMetadata(client) {
  return client.getProtocolEra() === "modern"
    ? { [SERVER_INFO_META_KEY]: { name: "macuse", version: VERSION } }
    : undefined;
}

/** @param {Client} client */
async function checkNearLimitCapture(client) {
  const result = await client.callTool(
    { name: "macuse_observe", arguments: { windowId: 8, screenshot: true } },
    { timeout: 5_000 },
  );
  assert.equal(result.isError, false);
  assert.deepEqual(result._meta, protocolMetadata(client));
  assert.ok(isObject(result.structuredContent));
  assert.equal(result.structuredContent["snapshotId"], "near-stdio-limit");
  assert.ok(
    result.structuredContent["axText"] === "x".repeat(nearLimitAxLength),
    "AX text changed",
  );
  const elements = result.structuredContent["elements"];
  assert.ok(isUnknownArray(elements) && elements.length === 1 && isObject(elements[0]));
  assert.ok(elements[0]["value"] === "y".repeat(nearLimitElementLength), "AX elements changed");
  assert.ok(isUnknownArray(result.content));
  const image = result.content.find((part) => isObject(part) && part.type === "image");
  assert.ok(isObject(image) && image.data === "A".repeat(nearLimitImageLength), "Image changed");
}

/** @param {Client} client */
async function checkOversizeAction(client) {
  const result = await client.callTool(
    {
      name: "macuse_act",
      arguments: {
        windowId: 8,
        snapshotId: "near-stdio-limit",
        action: { type: "press", ref: "e1" },
        observeAfter: true,
        screenshotAfter: true,
      },
    },
    { timeout: 5_000 },
  );
  assert.equal(result.isError, false);
  assert.ok(isObject(result.structuredContent));
  const { isError, dispatched, outcome, steps, error, completedCount, totalCount, savedImage } =
    result.structuredContent;
  assert.deepEqual(
    { isError, dispatched, outcome, steps, error, completedCount, totalCount, savedImage },
    {
      isError: false,
      dispatched: true,
      outcome: null,
      steps: [completedStep],
      error: null,
      completedCount: 1,
      totalCount: 1,
      savedImage: null,
    },
  );
  assert.equal(result.structuredContent["focusChanged"], true);
  assert.equal(result.structuredContent["userFocusChanged"], false);
  assert.match(String(result.structuredContent["mcpNotice"]), /screenshot.*omitted/iu);
  assert.equal(result.structuredContent["axText"], undefined);
  assert.ok(isUnknownArray(result.content));
  assert.deepEqual(result.content, [{ type: "text", text: result.structuredContent["mcpNotice"] }]);
}

/** @param {import("@modelcontextprotocol/client").ProtocolEra} era */
async function offlineMcp(era) {
  // Pin discovery so a fallback to initialize cannot hide a broken modern server.
  const client = new Client(
    { name: "macuse-validation", version: VERSION },
    { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
  );
  return withCleanup(
    async () => {
      await client.connect(offlineMcpTransport());
      assert.equal(client.getProtocolEra(), era);
      const list = await client.listTools();
      assert.deepEqual(
        list.tools,
        tools.map(({ exposure: _exposure, ...spec }) => spec),
      );
      for (const name of ["macuse_act", "macuse_unknown"]) {
        const r = await client.callTool({ name, arguments: {} });
        assert.equal(r.isError, true);
        assert.deepEqual(r._meta, protocolMetadata(client));
        assert.ok(isObject(r.structuredContent));
        assert.equal(r.structuredContent["isError"], true);
        assert.equal(r.structuredContent["dispatched"], false);
        assert.equal(r.structuredContent["outcome"], "not_dispatched");
      }
      const browserOnDisplay = await client.callTool({
        name: "macuse_observe",
        arguments: { scope: "display", includeBrowserMetadata: true },
      });
      assert.equal(browserOnDisplay.isError, true);
      assert.deepEqual(browserOnDisplay._meta, protocolMetadata(client));
      assert.ok(isObject(browserOnDisplay.structuredContent));
      assert.equal(browserOnDisplay.structuredContent["dispatched"], false);
      const capture = await client.callTool(
        { name: "macuse_observe", arguments: { windowId: 7, screenshot: true } },
        { timeout: 5_000 },
      );
      assert.equal(capture.isError, false);
      assert.ok(isObject(capture.structuredContent));
      assert.equal(capture.structuredContent["snapshotId"], "mcp-fixture");
      assert.equal(capture.structuredContent["image"], undefined);
      assert.equal(capture.structuredContent["savedImage"], null);
      assert.ok(isUnknownArray(capture.content));
      const images = capture.content.filter((part) => isObject(part) && part.type === "image");
      assert.equal(images.length, 1);
      const image = images[0];
      assert.ok(isObject(image) && typeof image.data === "string");
      assert.equal(image.mimeType, "image/png");
      assert.ok(image.data.length > STDIO_DEFAULT_MAX_BUFFER_SIZE / 2);
      assert.deepEqual(capture.structuredContent["screenshot"], {
        mimeType: "image/png",
        width: 2048,
        height: 2048,
        bytes: Buffer.byteLength(image.data, "base64"),
      });
      await checkMcpClipboard(client);
      await checkMcpTextSlice(client);
      await checkNearLimitCapture(client);
      await checkOversizeAction(client);
      const unexpected = await client.callTool({ name: "macuse_reset" });
      assert.equal(unexpected.isError, true);
      assert.deepEqual(unexpected.structuredContent, {
        tool: "macuse_reset",
        isError: true,
        error: {
          message:
            "macuse failed: Unexpected session failure. Inspect application state; do not automatically replay an action.",
        },
        dispatched: null,
        outcome: "unknown",
        steps: [],
        completedCount: null,
        totalCount: null,
        savedImage: null,
      });
      return client.getInstructions();
    },
    () => client.close(),
  );
}
/** @param {AbortController} controller */
async function liveMcp({ signal }) {
  const child = spawn(process.execPath, [script("./macuse-mcp.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const monitor = monitorChild(child, signal);
  child.stdin.on("error", () => undefined);
  const reader = createInterface({ input: child.stdout });
  using _timer = setTimeout(monitor.terminate, 90_000);
  return await withCleanup(
    async () => {
      const lines = reader[Symbol.asyncIterator]();
      /** @param {number} id @param {string} method @param {Record<string,unknown>} params */
      const rpc = async (id, method, params) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        const line = await lines.next();
        assert.ok(line.done !== true);
        const reply = /** @type {unknown} */ (JSON.parse(line.value));
        assert.ok(isObject(reply) && reply["id"] === id && isObject(reply["result"]));
        return reply["result"];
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
      assert.equal(result["isError"], false);
      assert.equal(result["_meta"], undefined);
      assert.ok(
        isObject(result["structuredContent"]) &&
          isUnknownArray(result["structuredContent"]["displays"]),
      );
      child.stdin.end();
      assert.deepEqual(await monitor.closed, { code: 0, signal: null, error: undefined });
      return { roundTrip: true, stdinEofExit: 0 };
    },
    async () => {
      reader.close();
      await monitor.stop();
    },
  );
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

/** @param {unknown} result */
function report(result) {
  if (result !== undefined) {
    console.log(result);
  }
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
      const instructions = await offlineMcp("legacy");
      expectSame(await offlineMcp("modern"), instructions);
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
            script("./tests/pi-extension-images.test.mjs"),
            script("./tests/pi-extension-locality.test.mjs"),
            script("./tests/pi-action-cards.test.mjs"),
            script("./tests/pi-observation-cards.test.mjs"),
            script("./tests/pi-lifecycle.test.mjs"),
          ],
          { stdio: "inherit" },
        );
        if (process.platform === "darwin") {
          execFileSync(process.execPath, [script("./validate-pi-host.mjs")], { stdio: "inherit" });
        }
      }
      console.log({ mode, tools: tools.length });
      break;
    }
    case "quick":
    case "read-only":
      report(await withSignals(quick));
      break;
    case "mcp":
      report(await withSignals(liveMcp));
      break;
    case "live-fixture":
      report(await liveFixture({ withCapture }));
      break;
    default:
      throw new Error(`Unknown validation mode: ${mode}`);
  }
}
if (import.meta.main) {
  await main().catch((/** @type {unknown} */ error) => {
    console.error(error);
    process.exitCode ??= 1;
  });
}
