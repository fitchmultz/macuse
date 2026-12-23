import assert from "node:assert/strict";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { focusGuidance } from "../../lib/tools.mjs";

const mcpScript = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));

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
