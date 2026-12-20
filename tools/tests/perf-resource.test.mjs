import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import {
  SessionManager,
  formatDimensionNote,
  resizeImage as resize,
} from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { terminateHelperPid } from "../../lib/helper-bundle.mjs";
import { macuseImageIndex, restoreMacuseImages } from "../../lib/pi-images.mjs";

const model = { id: "gpt-5", api: "openai-responses", input: ["text", "image"] };

export { convertToPng, formatDimensionNote } from "@earendil-works/pi-coding-agent";
export const resizeImage = nodeTest.mock.fn(resize);

async function countedImageIndex() {
  resizeImage.mock.resetCalls();
  const url = new URL("../../lib/pi-images.mjs?count-resizes", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === url && specifier === "@earendil-works/pi-coding-agent"
        ? { url: import.meta.url, shortCircuit: true }
        : next(specifier, context);
    },
  });
  try {
    /** @returns {Promise<typeof import("../../lib/pi-images.mjs")>} */
    const load = () => import(url);
    const images = await load();
    return images.macuseImageIndex();
  } finally {
    hooks.deregister();
  }
}

async function resizedScreenshot() {
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII=";
  const profile = { maxWidth: 1, maxHeight: 1 };
  const resized = await resize(Buffer.from(data, "base64"), "image/png", profile);
  assert.ok(resized?.wasResized === true);
  const original = { type: "image", mimeType: "image/png", data };
  /** @type {Parameters<SessionManager["appendMessage"]>[0]} */
  const message = {
    role: "toolResult",
    toolName: "macuse_observe",
    toolCallId: "image",
    timestamp: 1,
    isError: false,
    content: [
      { type: "image", mimeType: resized.mimeType, data: resized.data },
      { type: "text", text: formatDimensionNote(resized) ?? "" },
    ],
    details: { macuse: { originalContent: [original] } },
  };
  return { message, profile, original, resized };
}

/** @param {unknown} value */
function deepFreeze(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
}

nodeTest(
  "context and provider restoration leave shared journal messages and the wire payload frozen",
  async () => {
    const { message, profile, resized, original } = await resizedScreenshot();
    const sm = SessionManager.inMemory();
    sm.appendMessage(message);
    const event = { messages: [message] };
    const untouched = { type: "message", content: [] };
    const preview = {
      type: "input_image",
      detail: "auto",
      image_url: `data:${resized.mimeType};base64,${resized.data}`,
    };
    const item = {
      type: "function_call_output",
      call_id: "image",
      output: [preview, { type: "input_text", text: formatDimensionNote(resized) }],
    };
    const payload = { input: [untouched, item] };
    deepFreeze(event);
    deepFreeze(payload);
    const index = macuseImageIndex();
    const selected = await index.select(sm, event.messages, profile);
    deepFreeze(selected.get("image"));
    const restored = restoreMacuseImages(payload, selected, model);
    assert.deepEqual(restored, {
      input: [
        untouched,
        { ...item, output: [{ ...preview, image_url: `data:image/png;base64,${original.data}` }] },
      ],
    });
    assert.notEqual(restored, payload);
    assert.equal(restored.input[0], untouched);
    assert.deepEqual(message.details, { macuse: { originalContent: [original] } });
  },
);

nodeTest("message_end and context verify the same resized screenshot only once", async () => {
  const index = await countedImageIndex();
  const sm = SessionManager.inMemory();
  const { message, profile, original } = await resizedScreenshot();
  await index.messageEnd(message, profile);
  assert.equal(resizeImage.mock.callCount(), 1);
  sm.appendMessage(message);
  const selected = await index.select(sm, [message], profile);
  assert.equal(selected.get("image"), message);
  assert.deepEqual(message.details, {
    macuse: {
      originalImages: [{ index: 0, ...original }],
      originalText: "",
      originalResizeOptions: profile,
    },
  });
  assert.equal(resizeImage.mock.callCount(), 1);
  index.reset();
  const resumed = SessionManager.inMemory();
  resumed.appendMessage(structuredClone(message));
  await index.select(resumed, [message], profile);
  assert.equal(resizeImage.mock.callCount(), 2, "rehydrated bytes must be verified again");
});

nodeTest(
  "journal copies reuse only their own verified resize, including the first append",
  async () => {
    const index = await countedImageIndex();
    const sm = SessionManager.inMemory();
    const { message, profile, original, resized } = await resizedScreenshot();
    for (const id of ["first", "next"]) {
      const ended = { ...structuredClone(message), toolCallId: `${id}|fc_${id}` };
      await index.messageEnd(ended, profile);
      // File-backed Fitch Pi hydrates a copy, then isolates the context hook's input.
      const appended = structuredClone(ended);
      sm.appendMessage(appended);
      const selected = await index.select(sm, [structuredClone(appended)], profile);
      const item = { type: "function_call_output", call_id: id };
      const preview = {
        type: "input_image",
        detail: "auto",
        image_url: `data:${resized.mimeType};base64,${resized.data}`,
      };
      const note = { type: "input_text", text: formatDimensionNote(resized) };
      const payload = { input: [{ ...item, output: [preview, note] }] };
      assert.deepEqual(restoreMacuseImages(payload, selected, model), {
        input: [
          {
            ...item,
            output: [{ ...preview, image_url: `data:image/png;base64,${original.data}` }],
          },
        ],
      });
      if (id === "next") {
        sm.appendMessage(appended);
        assert.equal(
          (await index.select(sm, [appended], profile)).size,
          0,
          "two journal entries are ambiguous even with identical messages",
        );
      }
    }
    assert.equal(resizeImage.mock.callCount(), 2);
  },
);

nodeTest(
  "a raw original cannot reuse a projection after its recorded resize profile changes",
  async () => {
    const index = await countedImageIndex();
    const sm = SessionManager.inMemory();
    const { message, profile, original } = await resizedScreenshot();
    const macuse = { originalContent: [original], originalResizeOptions: { ...profile } };
    const appended = { ...message, details: { macuse } };
    sm.appendMessage(appended);
    await index.select(sm, [appended], profile);
    Object.assign(macuse.originalResizeOptions, { maxWidth: 2, maxHeight: 2 });
    const selected = await index.select(sm, [appended], profile);
    assert.equal(resizeImage.mock.callCount(), 2);
    const invalid = selected.get("image");
    assert.equal(invalid?.role, "toolResult");
    assert.deepEqual(invalid.details, { macuse: {} });
  },
);

nodeTest("an edited journal resize profile cannot inherit a live verification", async () => {
  const index = await countedImageIndex();
  const sm = SessionManager.inMemory();
  const { message, profile, original } = await resizedScreenshot();
  await index.messageEnd(message, profile);
  const appended = {
    ...structuredClone(message),
    details: {
      macuse: {
        originalImages: [{ index: 0, ...original }],
        originalText: "",
        originalResizeOptions: { maxWidth: 2, maxHeight: 2 },
      },
    },
  };
  sm.appendMessage(appended);
  deepFreeze(appended);
  const selected = await index.select(sm, [appended], profile);
  assert.equal(resizeImage.mock.callCount(), 2);
  const invalid = selected.get("image");
  assert.equal(invalid?.role, "toolResult");
  assert.deepEqual(invalid.details, { macuse: {} }, "a 2×2 limit does not produce the 1×1 preview");
});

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
  "pi-images restores ordered and grouped wire payloads via zero-concat matching and preserves all retained entries for prompt-cache stability",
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

    // Grouped layout (all text before image) must also match via direct prefix/suffix comparison.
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

    // Tampered image_url, mismatched prefix/length, or extra keys must fail closed.
    const tamperedExtraKey = {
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
    assert.equal(restoreMacuseImages(tamperedExtraKey, retained, model), undefined);

    const tamperedPrefix = {
      input: [
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: "Caption" },
            { type: "input_image", detail: "auto", image_url: `data:image/jpeg;base64,${imgA}` },
            { type: "input_text", text: `${noteA}\nFooter` },
          ],
        },
      ],
    };
    assert.equal(restoreMacuseImages(tamperedPrefix, retained, model), undefined);

    // Retained index keeps >64 live session messages without evicting the prompt-cache prefix.
    const index = macuseImageIndex();
    const sm = SessionManager.inMemory();
    /** @type {Array<Parameters<typeof sm.appendMessage>[0]>} */
    const messages = [];
    for (let i = 0; i < 70; i++) {
      /** @type {Parameters<typeof sm.appendMessage>[0]} */
      const msg = {
        role: "toolResult",
        toolName: "macuse_observe",
        toolCallId: `call_${String(i)}`,
        timestamp: i + 1,
        isError: false,
        content: [{ type: "image", mimeType: "image/png", data: imgA }],
        details: {},
      };
      sm.appendMessage(msg);
      messages.push(msg);
    }
    const selected = index.select(sm, messages);
    assert.ok(selected instanceof Map);
    assert.equal(selected.size, 70);
    assert.equal(
      selected.has("call_0"),
      true,
      "earliest retained entry must stay for prefix cache",
    );
    assert.equal(selected.has("call_69"), true);
    const payload = {
      get input() {
        return assert.fail(
          "Unchanged screenshots have no originals to restore; skip the provider input",
        );
      },
    };
    assert.equal(restoreMacuseImages(payload, selected, model), undefined);
  },
);
