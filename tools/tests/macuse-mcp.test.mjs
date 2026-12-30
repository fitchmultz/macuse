import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  Client,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { isObject } from "../../lib/guards.mjs";
import { focusGuidance } from "../../lib/tools.mjs";

const mcpScript = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));
const session = new URL("../../lib/macuse-session.mjs", import.meta.url).href;

/** @param {string} implementation */
function withSessionStub(implementation) {
  const replacement = `
    import { failureResult } from ${JSON.stringify(session)};
    export { failureResult };
    ${implementation}
  `;
  const preload = `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      return context.parentURL?.endsWith("/macuse-mcp.mjs") && specifier.endsWith("/macuse-session.mjs")
        ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(replacement)}`)}, shortCircuit: true }
        : next(specifier, context);
    } });
  `;
  return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, mcpScript];
}

/** @param {import("node:test").TestContext} t @param {string[]} [args] */
function spawnMcp(t, args = [mcpScript]) {
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stderr += chunk;
  });
  return { child, getStderr: () => stderr };
}

nodeTest(
  "MCP retries failed session initialization and bounds oversized dispatch evidence",
  async () => {
    const args = withSessionStub(`
    let calls = 0;
    export class MacuseSession {
      constructor() {
        if (++calls === 1) throw new Error("startup unavailable");
      }
      async callTool(name, args) {
        const message = args.short ? "permission denied" : "x".repeat(11_000_000);
        const result = failureResult(name, message, "unknown");
        result.structuredContent.error.code = "unknown_outcome";
        Object.assign(result.structuredContent, {
          browserTabChanged: false, browserFocusChanged: true, dispatched: true,
          steps: [{
            type: "page_click", status: "unknown", dispatched: true,
            error: { code: "unknown_outcome", message },
            focusBefore: "x".repeat(11_000_000),
          }],
        });
        return result;
      }
      async stop() {}
    }
  `);
    const transport = new StdioClientTransport({ command: process.execPath, args });
    const client = new Client({ name: "macuse-recovery", version: "1" });
    try {
      await client.connect(transport);
      const request = { name: "macuse_act", arguments: {} };
      const first = await client.callTool(request);
      assert.ok(isObject(first.structuredContent));
      assert.equal(first.structuredContent["outcome"], "not_dispatched");
      assert.deepEqual(first.structuredContent["error"], {
        message: "Macuse failed to start: startup unavailable",
      });
      for (const short of [false, true]) {
        const retry = await client.callTool({ ...request, arguments: { short } });
        assert.ok(isObject(retry.structuredContent));
        assert.equal(retry.structuredContent["outcome"], "unknown");
        assert.deepEqual(retry.structuredContent["error"], {
          message: short
            ? "permission denied"
            : "The original error exceeded the MCP stdio reply budget.",
          code: "unknown_outcome",
        });
        assert.equal(retry.structuredContent["dispatched"], true);
        assert.equal(retry.structuredContent["browserTabChanged"], false);
        assert.equal(retry.structuredContent["browserFocusChanged"], true);
        assert.deepEqual(retry.structuredContent["steps"], [
          {
            type: "page_click",
            status: "unknown",
            dispatched: true,
            error: { code: "unknown_outcome", ...(short ? { message: "permission denied" } : {}) },
          },
        ]);
      }
    } finally {
      await client.close();
    }
  },
);

nodeTest("macuse-mcp publishes concise client-neutral instructions on initialize", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpScript],
    stderr: "pipe",
  });
  const client = new Client({ name: "macuse-mcp-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const instructions = client.getInstructions();
    if (instructions === undefined) {
      assert.fail("macuse-mcp server did not return instructions on initialize");
    }
    for (const expected of [
      focusGuidance,
      "focus_required",
      "Never app_activate to restore focus",
      "launch_app",
      "activate: false",
      "args",
      "macuse_list({ includeBrowserTabs: true, includeWindows: false, includeApps: false })",
      "browsers[].supportedActions",
      "page_open",
      "page_read",
      "page_click",
      "page_fill",
      "page_press",
      "page_scroll",
      "page_upload",
      "64 MiB after base64 and JSON encoding",
      "browsers[].pageEvalAvailable",
      "Keep page actions on one pinned tab",
      "Never substitute the selected tab",
      "Stalled page or missing data?",
      "Don’t ask the user to switch tabs",
      "page_show",
      "visibilityState",
      "documentHasFocus",
      "separate native AX",
      "Never request codes in chat",
      "page_enter_code requires interactive Pi",
      "page_return",
      "reloading an extension in settings",
      "durationMs: 80-100",
      "ocr_present",
      "unknown_outcome",
    ]) {
      assert.ok(instructions.includes(expected), `Missing instruction fragment: ${expected}`);
    }
    assert.doesNotMatch(instructions, /default true/u);
    assert.doesNotMatch(
      instructions,
      /\/macuse-setup|codemode|tool_search|agent_browser|browser\/CDP/u,
    );
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 8);
  } finally {
    await client.close();
  }
});

nodeTest(
  "macuse-mcp reports protocol errors without failing shutdown",
  { timeout: 5000 },
  async (t) => {
    const { child, getStderr } = spawnMcp(t);
    const closed = once(child, "close", { signal: t.signal });
    child.stdin.end('{"foo":1}\n');
    const [status] = /** @type {unknown[]} */ (await closed);
    const stderr = getStderr();
    assert.equal(status, 0, stderr);
    assert.match(stderr, /^macuse: /mu);
    assert.doesNotMatch(stderr, /^(?:macuse: Error:|macuse shutdown failed)/mu);
  },
);

nodeTest(
  "MCP 2026-07-28 reports a thrown tool call and exits 1 on shutdown failure",
  { timeout: 5000 },
  async (t) => {
    const args = withSessionStub(`
    export class MacuseSession {
      callTool() { throw new Error("tool call threw"); }
      async stop() { throw new Error("session stop rejected"); }
    }
  `);
    const { child, getStderr } = spawnMcp(t, args);
    const lines = createInterface({ input: child.stdout });
    t.after(() => lines.close());
    const response = once(lines, "line", { signal: t.signal });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "macuse_act",
          arguments: {},
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: { name: "macuse-modern-test", version: "1" },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      })}\n`,
    );
    const [line] = /** @type {unknown[]} */ (await response);
    const reply = /** @type {unknown} */ (JSON.parse(String(line)));
    assert.ok(isObject(reply) && isObject(reply["result"]), String(line));
    assert.equal(reply["id"], 1);
    const { result } = reply;
    assert.equal(result["resultType"], "complete");
    assert.ok(isObject(result["_meta"]));
    const server = result["_meta"][SERVER_INFO_META_KEY];
    assert.ok(isObject(server));
    assert.equal(server["name"], "macuse");
    assert.equal(result["isError"], true);
    assert.ok(isObject(result["structuredContent"]));
    assert.equal(result["structuredContent"]["outcome"], "unknown");
    assert.deepEqual(result["structuredContent"]["error"], {
      message:
        "macuse failed: tool call threw. Inspect application state; do not automatically replay an action.",
    });
    const closed = once(child, "close", { signal: t.signal });
    child.stdin.end();
    const [status] = /** @type {unknown[]} */ (await closed);
    assert.equal(status, 1, getStderr());
    assert.equal(getStderr(), "macuse shutdown failed: session stop rejected\n");
  },
);
