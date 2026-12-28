import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { isObject } from "../../lib/guards.mjs";
import { focusGuidance } from "../../lib/tools.mjs";

const mcpScript = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));

nodeTest(
  "MCP retries failed session initialization and bounds oversized dispatch evidence",
  async () => {
    const session = new URL("../../lib/macuse-session.mjs", import.meta.url).href;
    const replacement = `
    import { failureResult } from ${JSON.stringify(session)};
    export { failureResult };
    let calls = 0;
    export class MacuseSession {
      constructor() {
        if (++calls === 1) throw new Error("startup unavailable");
      }
      async callTool(name) {
        const result = failureResult(name, "x".repeat(11_000_000), "unknown");
        result.structuredContent.error.code = "unknown_outcome";
        Object.assign(result.structuredContent, {
          browserTabChanged: false, browserFocusChanged: true, dispatched: true,
          steps: [{ type: "page_click", status: "unknown", dispatched: true, error: { code: "unknown_outcome" }, focusBefore: "x".repeat(11_000_000) }],
        });
        return result;
      }
      async stop() {}
    }
  `;
    const preload = `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      return context.parentURL?.endsWith("/macuse-mcp.mjs") && specifier.endsWith("/macuse-session.mjs")
        ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(replacement)}`)}, shortCircuit: true }
        : next(specifier, context);
    } });
  `;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, mcpScript],
    });
    const client = new Client({ name: "macuse-recovery", version: "1" });
    try {
      await client.connect(transport);
      const request = { name: "macuse_act", arguments: {} };
      const first = await client.callTool(request);
      assert.ok(isObject(first.structuredContent));
      assert.equal(first.structuredContent.outcome, "not_dispatched");
      const retry = await client.callTool(request);
      assert.ok(isObject(retry.structuredContent));
      assert.equal(retry.structuredContent.outcome, "unknown");
      assert.ok(isObject(retry.structuredContent.error));
      assert.equal(retry.structuredContent.error.code, "unknown_outcome");
      assert.equal(retry.structuredContent.dispatched, true);
      assert.equal(retry.structuredContent.browserTabChanged, false);
      assert.equal(retry.structuredContent.browserFocusChanged, true);
      assert.deepEqual(retry.structuredContent.steps, [
        {
          type: "page_click",
          status: "unknown",
          dispatched: true,
          error: { code: "unknown_outcome" },
        },
      ]);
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

nodeTest("macuse-mcp reports protocol errors without failing shutdown", async () => {
  const child = spawn(process.execPath, [mcpScript], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stderr += chunk;
  });
  child.stdin.end('{"foo":1}\n');
  /** @type {unknown[]} */
  const closeEvent = await once(child, "close");
  assert.equal(closeEvent[0], 0, stderr);
  assert.match(stderr, /^macuse: /mu);
  assert.doesNotMatch(stderr, /shutdown failed/u);
});
