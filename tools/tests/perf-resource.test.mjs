import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { terminateHelperPid } from "../../lib/helper-bundle.mjs";
import { macuseImageIndex, restoreMacuseImages } from "../../lib/pi-images.mjs";

const model = { id: "gpt-5", api: "openai-responses", input: ["text", "image"] };

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** @param {unknown} payload */
function firstWireOutput(payload) {
  assert.ok(
    typeof payload === "object" &&
      payload !== null &&
      "input" in payload &&
      Array.isArray(payload.input),
  );
  const first = /** @type {unknown} */ (payload.input[0]);
  assert.ok(typeof first === "object" && first !== null && "output" in first);
  return first.output;
}

nodeTest(
  "launchServices drops -W from /usr/bin/open and terminateHelperPid kills stubborn processes",
  async (t) => {
    const source = await readFile(new URL("../../lib/helper-bundle.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(source, /"-W"/u, "launchServices must not pass -W to /usr/bin/open");

    // Spawn a stubborn child that ignores SIGTERM; terminateHelperPid must escalate to SIGKILL.
    const stubborn = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60_000);'],
      { stdio: "ignore" },
    );
    assert.ok(stubborn.pid !== undefined);
    t.after(() => {
      if (stubborn.exitCode === null) {
        stubborn.kill("SIGKILL");
      }
    });
    assert.equal(isAlive(stubborn.pid), true);
    await terminateHelperPid(stubborn.pid);
    assert.equal(isAlive(stubborn.pid), false, "terminateHelperPid must kill stubborn orphan PID");
  },
);

nodeTest("macuse-mcp defers MacuseSession import until CallToolRequestSchema", async () => {
  const mcpSource = await readFile(new URL("../macuse-mcp.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(
    mcpSource,
    /^import\s+.*macuse-session\.mjs/mu,
    "macuse-mcp.mjs must lazy-import MacuseSession instead of top-level static import",
  );

  const script = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [script],
    stderr: "pipe",
  });
  const client = new Client({ name: "perf-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.ok(
      listed.tools.length >= 5,
      "listTools must succeed without instantiating MacuseSession",
    );
  } finally {
    await client.close();
  }
});

nodeTest(
  "pi-images restores ordered and grouped wire payloads via SHA-256 digest and bounds retained map size",
  () => {
    const imgA = Buffer.from("resized-png-payload-a").toString("base64");
    const origA = Buffer.from("original-full-res-payload-a").toString("base64");
    const noteA = "[Image resized from 3000x2000 to 1500x1000]";
    /** @type {import("@earendil-works/pi-coding-agent").MessageEndEvent["message"]} */
    const saved = {
      role: "toolResult",
      toolName: "macuse_observe",
      toolCallId: "call_1",
      timestamp: 1000,
      isError: false,
      content: [
        { type: "text", text: "Caption" },
        { type: "image", mimeType: "image/png", data: imgA },
        { type: "text", text: noteA },
        { type: "text", text: "Footer" },
      ],
      details: {
        macuse: {
          originalImages: [{ index: 0, type: "image", mimeType: "image/png", data: origA }],
          originalText: "Caption\nFooter",
          originalResizeOptions: {},
        },
      },
    };
    const retained = new Map([["call_1", saved]]);

    const orderedPayload = {
      input: [
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: "Caption" },
            { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${imgA}` },
            { type: "input_text", text: `${noteA}\nFooter` },
          ],
        },
      ],
    };
    const restoredOrdered = restoreMacuseImages(orderedPayload, retained, model);
    assert.deepEqual(firstWireOutput(restoredOrdered), [
      { type: "input_text", text: "Caption" },
      { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${origA}` },
      { type: "input_text", text: "Footer" },
    ]);

    // Grouped layout (all text before image) must also match via SHA-256 digest.
    const groupedPayload = {
      input: [
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: `Caption\n${noteA}\nFooter` },
            { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${imgA}` },
          ],
        },
      ],
    };
    const restoredGrouped = restoreMacuseImages(groupedPayload, retained, model);
    assert.deepEqual(firstWireOutput(restoredGrouped), [
      { type: "input_text", text: "Caption\nFooter" },
      { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${origA}` },
    ]);

    // Tampered image_url or extra keys must fail closed (return undefined).
    const tampered = {
      input: [
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: "Caption" },
            {
              type: "input_image",
              detail: "auto",
              image_url: `data:image/png;base64,${imgA}`,
              extra: "tamper",
            },
            { type: "input_text", text: `${noteA}\nFooter` },
          ],
        },
      ],
    };
    assert.equal(restoreMacuseImages(tampered, retained, model), undefined);

    // Bounded retained map evicts oldest entries beyond maxRetained.
    const index = macuseImageIndex({ maxRetained: 2 });
    const sm = SessionManager.inMemory();
    /** @param {string} id @returns {Parameters<typeof sm.appendMessage>[0]} */
    const makeMsg = (id) => ({
      role: "toolResult",
      toolName: "macuse_observe",
      toolCallId: id,
      timestamp: 1,
      isError: false,
      content: [{ type: "image", mimeType: "image/png", data: imgA }],
      details: {},
    });
    const m1 = makeMsg("call_old");
    const m2 = makeMsg("call_mid");
    const m3 = makeMsg("call_new");
    sm.appendMessage(m1);
    sm.appendMessage(m2);
    sm.appendMessage(m3);
    const selected = index.select(sm, [m1, m2, m3]);
    assert.ok(selected instanceof Map);
    assert.equal(selected.has("call_old"), false, "oldest entry must be evicted past maxRetained");
    assert.equal(selected.has("call_mid"), true);
    assert.equal(selected.has("call_new"), true);
  },
);
