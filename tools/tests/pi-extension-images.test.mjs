import assert from "node:assert/strict";
import nodeTest from "node:test";
import { formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";
import {
  canRestoreMacuseImages,
  restoreMacuseImages,
  retainMacuseOriginals,
} from "../../lib/pi-images.mjs";
import { extensionFixture, mac } from "./pi-extension.test-support.mjs";
import { renderCard } from "./pi-tool-cards.test-support.mjs";
import { png } from "./pi-png.test-support.mjs";
import { isRecord, isUnknownArray, pick } from "./pi-test-values.test-support.mjs";

/** @typedef {{ type: "text", text: string } | { type: "image", mimeType: string, data: string }} ContentMock */
/** @typedef {import("@earendil-works/pi-coding-agent").MessageEndEvent["message"]} AgentMessage */
/** @typedef {Extract<AgentMessage, { role: "toolResult" }>} ToolResultMessage */
/** @typedef {{ type: "input_text", text: string } | { type: "input_image", detail: string, image_url: string }} OutputMock */

nodeTest("macuse defers images when restoring branch tool state", mac, async (t) => {
  const f = extensionFixture([
    { name: "macuse_record_start" },
    { name: "tool_search", reachesTools: true },
  ]);
  const getBranch = t.mock.fn(() => [
    { type: "message", message: { role: "system", toolsRemoved: [{ name: "tool_search" }] } },
  ]);
  for (const event of ["session_start", "session_tree"]) {
    const handler = f.handlers.get(event);
    assert.ok(handler);
    await handler({}, { sessionManager: { getBranch } });
  }
  assert.deepEqual(
    getBranch.mock.calls.map(({ arguments: args }) => args),
    [
      [undefined, { images: "defer" }],
      [undefined, { images: "defer" }],
    ],
  );
});

for (const toolName of /** @type {const} */ (["macuse_observe", "macuse_act", "macuse_reset"])) {
  nodeTest(
    `${toolName} cards sanitize terminal controls and expand truncated output with malformed or missing details`,
    () => {
      const payload = "Fixture\x1b[31m\x1b]52;c;unsafePayload\x07\u0085";
      const args = { app: payload, safetyNote: payload };
      for (const details of [undefined, null, { macuse: "invalid" }, { macuse: {} }]) {
        const lines = [payload, ...Array.from({ length: 10 }, (_, i) => `AX row ${i}`)];
        const result = {
          content: [{ type: "text", text: lines.join("\n") }],
          details,
          isError: false,
        };
        const collapsed = renderCard(toolName, args, result);
        const expanded = renderCard(toolName, args, result, { expanded: true });
        assert.match(collapsed, /more lines,/);
        assert.doesNotMatch(collapsed, /AX row 9/);
        assert.doesNotMatch(expanded, /more lines,/);
        assert.match(expanded, /AX row 9/);
        assert.match(expanded, /Fixture/);
        assert.doesNotMatch(expanded, /unsafePayload|\x1b\[31m|\u0085/);
      }
    },
  );
}

nodeTest("text-only turns return synchronously without opening the journal", mac, () => {
  const handlers = extensionFixture().handlers;
  const ctx = {
    model: { id: "gpt-6-astra", api: "openai-responses", input: ["text", "image"] },
    sessionManager: {},
  };
  const message = { role: "user", content: [{ type: "text", text: "hello" }] };
  assert.equal(handlers.get("message_end")?.({ message }, ctx), undefined);
  assert.equal(handlers.get("context_with_system")?.({ messages: [message] }, ctx), undefined);
});

nodeTest(
  "canRestoreMacuseImages matches vision-capable OpenAI Responses API models and rejects others",
  () => {
    for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"]) {
      for (const id of [
        "gpt-6.2-sol",
        "gpt-6.1-terra",
        "gpt-6.2-astra",
        "gpt-daybreak-blue-latest",
      ]) {
        assert.equal(
          canRestoreMacuseImages({ id, api, input: ["text", "image"] }),
          true,
          `${id} on ${api}`,
        );
      }
      assert.equal(
        canRestoreMacuseImages({ id: "gpt-6.2-sol", api, input: ["text"] }),
        false,
        `text-only on ${api}`,
      );
      assert.equal(
        canRestoreMacuseImages({ id: "gpt-6.2-sol", api }),
        false,
        `missing input on ${api}`,
      );
    }
    for (const model of [
      { id: "claude-sonnet-4-5", api: "anthropic-messages", input: ["text", "image"] },
      { id: "gemini-2.5-pro", api: "google-generative-ai", input: ["text", "image"] },
      { id: "gpt-6.2-sol", api: "openai-completions", input: ["text", "image"] },
      undefined,
      null,
    ]) {
      assert.equal(canRestoreMacuseImages(model), false);
    }
  },
);

/**
 * @param {string} data
 * @returns {ContentMock}
 */
const image = (data) => ({ type: "image", mimeType: "image/png", data });

/**
 * @param {string} value
 * @returns {ContentMock}
 */
const text = (value) => ({ type: "text", text: value });

const originalBytes = png(2200, 16),
  smallBytes = png(16, 16);

const resized = await resizeImage(Buffer.from(originalBytes, "base64"), "image/png");

if (resized === null) {
  assert.fail("resize failed");
}

const resizedData = resized.data;

assert.notEqual(resizedData, undefined, "resize result must include image data");

assert.equal(resized.wasResized, true);

/** @type {ContentMock[]} */
const original = [text("Observed"), image(originalBytes), image(smallBytes)];

/** @type {ContentMock[]} */
const normalized = [
  text("Observed"),
  image(resizedData),
  text(formatDimensionNote(resized) ?? ""),
  image(smallBytes),
];

/** @type {{ type: "message", message: ToolResultMessage }} */
const entry = {
  type: "message",
  message: {
    role: "toolResult",
    toolName: "macuse_observe",
    toolCallId: "call_one|fc_one",
    isError: false,
    timestamp: 123,
    content: normalized,
    details: { macuse: { originalContent: original } },
  },
};

/** @type {OutputMock[]} */
const output = [
  { type: "input_text", text: `Observed\n${formatDimensionNote(resized) ?? ""}` },
  ...normalized
    .filter((p) => p.type === "image")
    .map(
      /** @returns {OutputMock} */
      (p) => ({
        type: "input_image",
        detail: "auto",
        image_url: `data:${p.mimeType};base64,${p.data}`,
      }),
    ),
];

nodeTest("a reset discards image selection that finishes after compaction", mac, async () => {
  const { handlers } = extensionFixture();
  const select = handlers.get("context_with_system");
  const reset = handlers.get("session_compact");
  const restore = handlers.get("before_provider_request");
  assert.ok(select && reset && restore);
  const retained = structuredClone(entry);
  const ctx = {
    model: { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
    sessionManager: { getLeafId: () => "leaf", buildContextEntries: () => [retained] },
  };
  const event = { messages: [retained.message] };
  const request = {
    payload: { input: [{ type: "function_call_output", call_id: "call_one", output }] },
  };
  const pending = select(event, ctx);
  assert.ok(pending instanceof Promise);
  await reset();
  await pending;
  assert.equal(await restore(request, ctx), undefined);
  await select(event, ctx);
  assert.notEqual(await restore(request, ctx), undefined);
});

nodeTest(
  "Responses vision models restore only matching retained macuse images and remove only obsolete resize notes",
  () => {
    const models = ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra"].flatMap((id) =>
      ["openai-responses", "openai-codex-responses", "azure-openai-responses"].map((api) => ({
        id,
        api,
        input: ["text", "image"],
      })),
    );
    for (const model of models) {
      const { api } = model;
      for (const type of ["function_call_output", "custom_tool_call_output"]) {
        const payload = {
          input: [
            { type, call_id: "call_one", output },
            { type, call_id: "foreign", output },
          ],
        };
        const restored = restoreMacuseImages(
          payload,
          new Map([["call_one", entry.message]]),
          model,
        );
        assert.equal(
          pick(restored, "input", 0, "output", 1, "image_url"),
          `data:image/png;base64,${originalBytes}`,
        );
        assert.equal(pick(restored, "input", 0, "output", 0, "text"), "Observed");
        assert.equal(pick(restored, "input", 0, "output", 1, "detail"), "auto");
        assert.deepEqual(pick(restored, "input", 1), pick(payload, "input", 1));
        assert.equal(
          pick(payload, "input", 0, "output", 1, "image_url"),
          `data:image/png;base64,${resizedData}`,
        );
        assert.equal(
          restoreMacuseImages(payload, new Map(), model),
          undefined,
          "compacted/omitted entries stay omitted",
        );
        for (const filtered of [
          output.slice(0, 1),
          output.slice(0, 2),
          [{ type: "input_text", text: "redacted" }, ...output.slice(1)],
        ]) {
          assert.equal(
            restoreMacuseImages(
              { input: [{ type, call_id: "call_one", output: filtered }] },
              new Map([["call_one", entry.message]]),
              model,
            ),
            undefined,
          );
        }
        assert.equal(
          restoreMacuseImages(payload, new Map([["call_one", entry.message]]), {
            id: "text-only-model",
            api,
            input: ["text"],
          }),
          undefined,
        );
        assert.equal(
          restoreMacuseImages(payload, new Map([["call_one", entry.message]]), {
            id: model.id,
            api: "openai-completions",
            input: ["text", "image"],
          }),
          undefined,
        );
        const unchanged = { ...entry, message: { ...entry.message, content: original } };
        assert.equal(
          restoreMacuseImages(payload, new Map([["call_one", unchanged.message]]), model),
          undefined,
        );
      }
    }
  },
);

nodeTest(
  "Responses restores exact grouped and interleaved layouts without moving captions",
  async () => {
    const note = formatDimensionNote(resized) ?? "";
    const message = structuredClone(entry.message);
    message.content = [
      text("Before"),
      image(resizedData),
      text(note),
      text("After"),
      text("After"),
      image(smallBytes),
      image(resizedData),
      text(note),
      text("Footer"),
    ];
    message.details = {
      macuse: {
        originalContent: [
          text("Before"),
          image(originalBytes),
          text("After"),
          text("After"),
          image(smallBytes),
          image(originalBytes),
          text("Footer"),
        ],
      },
    };
    await retainMacuseOriginals(message);
    // A resume starts from the compact record, not the original tool result.
    const saved = structuredClone(message);
    await retainMacuseOriginals(saved);
    const retained = new Map([["call_one", saved]]);
    const model = { id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] };
    /** @param {string} value */
    const caption = (value) => ({ type: "input_text", text: value });
    /** @param {string} bytes */
    const picture = (bytes) => ({
      type: "input_image",
      detail: "auto",
      image_url: `data:image/png;base64,${bytes}`,
    });
    const preview = picture(resizedData);
    const full = picture(originalBytes);
    const small = picture(smallBytes);
    const before = caption("Before");
    const between = caption(`${note}\nAfter\nAfter`);
    const end = caption(`${note}\nFooter`);
    const ordered = [before, preview, between, small, preview, end];
    const grouped = [
      caption(`Before\n${note}\nAfter\nAfter\n${note}\nFooter`),
      preview,
      small,
      preview,
    ];
    /** @param {unknown[]} blocks */
    const restore = (blocks) =>
      restoreMacuseImages(
        { input: [{ type: "function_call_output", call_id: "call_one", output: blocks }] },
        retained,
        model,
      );
    assert.deepEqual(pick(restore(ordered), "input", 0, "output"), [
      before,
      full,
      caption("After\nAfter"),
      small,
      full,
      caption("Footer"),
    ]);
    assert.deepEqual(pick(restore(grouped), "input", 0, "output"), [
      caption("Before\nAfter\nAfter\nFooter"),
      full,
      small,
      full,
    ]);
    for (const edited of [
      [before, preview, small, between, preview, end],
      [before, preview, between, preview, small, end],
      [before, preview, between, small, preview, end, end],
      [before, preview, between, small, preview, caption("Footer")],
      [before, preview, between, small, preview, { ...end, extra: true }],
    ]) {
      assert.equal(restore(edited), undefined);
    }
  },
);

nodeTest("only a verified resize note is removed when a caption has the same text", async () => {
  const note = formatDimensionNote(resized) ?? "";
  const preview = image(resizedData);
  const caption = text(note);
  const message = structuredClone(entry.message);
  message.details = { macuse: { originalContent: [image(originalBytes), caption] } };
  for (const content of [
    [preview, text("edited"), caption],
    [preview, caption],
    [caption, preview, caption],
  ]) {
    const changed = { ...structuredClone(message), content };
    await retainMacuseOriginals(changed);
    assert.equal(pick(changed, "details", "macuse", "originalImages"), undefined);
  }
  message.content = [preview, text(note), caption];
  await retainMacuseOriginals(message);
  const payload = {
    input: [
      {
        type: "function_call_output",
        call_id: "call_one",
        output: [output[1], { type: "input_text", text: `${note}\n${note}` }],
      },
    ],
  };
  const retained = new Map([["call_one", message]]);
  const model = { id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] };
  const restored = restoreMacuseImages(payload, retained, model);
  assert.deepEqual(pick(restored, "input", 0, "output", 1), { type: "input_text", text: note });
  assert.equal(restoreMacuseImages(restored, retained, model), undefined);
});

nodeTest(
  "image hook does no non-target history work and reconciles only target appends across lifecycle and edits",
  mac,
  async () => {
    const f = extensionFixture();
    const rows = Array.from({ length: 43000 }, (_, i) => ({
      id: `e${i}`,
      parentId: i > 0 ? `e${i - 1}` : null,
      type: "custom",
    }));
    rows.push({ ...structuredClone(entry), id: "result", parentId: "e42999" });
    const entries = new Map(rows.map((row) => [row.id, row]));
    let leaf = "result",
      projections = 0,
      reads = 0;
    const sm = {
      getLeafId: () => leaf,
      getEntry: (/** @type {string} */ id) => {
        reads++;
        return entries.get(id);
      },
      buildContextEntries: () => {
        projections++;
        return rows;
      },
    };
    /**
     * @type {{ sessionManager: Record<string, unknown>, model: { id: string, api: string, input?: string[], inputLimits?: { images: { resize: { maxWidth: number } } } } }}
     */
    const ctx = {
      sessionManager: sm,
      model: { id: "claude-sonnet-4-5", api: "anthropic-messages", input: ["text", "image"] },
    };
    const payload = { input: [{ type: "function_call_output", call_id: "call_one", output }] };
    const contextHandler = f.handlers.get("context_with_system");
    const requestHandler = f.handlers.get("before_provider_request");
    if (contextHandler === undefined || requestHandler === undefined) {
      assert.fail("missing provider-request handlers");
    }
    const request = async (messages = [entry.message]) => {
      await contextHandler({ messages }, ctx);
      return requestHandler({ payload }, ctx);
    };
    const runNonTargetPass = async () => {
      for (let i = 0; i < 20; i++) {
        assert.equal(await request(), undefined);
      }
    };
    const runRepeatedPass = async () => {
      for (let i = 0; i < 20; i++) {
        assert.ok((await request()) !== undefined);
      }
    };
    const verifyMessageEndRetention = async () => {
      const ended = structuredClone(entry.message);
      ended.toolCallId = "next|fc_next";
      const messageEndHandler = f.handlers.get("message_end");
      if (messageEndHandler === undefined) {
        assert.fail("missing message_end handler");
      }
      await messageEndHandler({ message: ended }, ctx);
      const endedDetails = isRecord(ended.details) ? ended.details : undefined;
      const endedMeta =
        endedDetails !== undefined && isRecord(endedDetails["macuse"])
          ? endedDetails["macuse"]
          : undefined;
      if (endedMeta === undefined) {
        assert.fail("missing ended macuse meta");
      }
      assert.equal(endedMeta["originalContent"], undefined);
      assert.deepEqual(
        isUnknownArray(endedMeta["originalImages"])
          ? endedMeta["originalImages"].map((p) => (isRecord(p) ? p["data"] : undefined))
          : undefined,
        [originalBytes],
      );
      // The host appends only AFTER message_end; next-request suffix reconciliation
      // must not assume that entry already existed in the event callback.
      const appended = { type: "message", id: "next", parentId: leaf, message: ended };
      rows.push(appended);
      entries.set(appended.id, appended);
      leaf = appended.id;
      await request([ended]);
      assert.equal(reads, 1);
      assert.equal(projections, 1);
    };
    const verifyBranchReseed = async () => {
      ctx.model.inputLimits = { images: { resize: { maxWidth: 100 } } };
      const treeHandler = f.handlers.get("session_tree");
      if (treeHandler === undefined) {
        assert.fail("missing session_tree handler");
      }
      await treeHandler();
      assert.ok((await request()) !== undefined);
      assert.equal(projections, 2, "branch/resume invalidation reseeds the retained window");
    };
    const verifyCollisionRejection = async () => {
      const collision = structuredClone(entry.message);
      const collisionDetails = isRecord(collision.details) ? collision.details : undefined;
      const collisionMeta =
        collisionDetails !== undefined && isRecord(collisionDetails["macuse"])
          ? collisionDetails["macuse"]
          : undefined;
      const collisionContent =
        collisionMeta !== undefined && isUnknownArray(collisionMeta["originalContent"])
          ? collisionMeta["originalContent"]
          : undefined;
      const collisionTarget = collisionContent !== undefined ? collisionContent[1] : undefined;
      if (!isRecord(collisionTarget)) {
        assert.fail("missing collision original");
      }
      collisionTarget["data"] = "different-original-same-normalized-bytes";
      const repeated = { type: "message", id: "reused-id", parentId: leaf, message: collision };
      rows.push(repeated);
      entries.set(repeated.id, repeated);
      leaf = repeated.id;
      assert.equal(
        await request(),
        undefined,
        "reused wire IDs cannot prove original-image provenance",
      );
    };
    const verifyCompactionRejection = async () => {
      const compacted = { id: "compact", parentId: leaf, type: "compaction" };
      entries.set(compacted.id, compacted);
      leaf = compacted.id;
      rows.splice(0, rows.length, compacted);
      assert.equal(
        await request(),
        undefined,
        "post-handler compaction drafts cannot resurrect images",
      );
      assert.equal(projections, 3);
    };
    await runNonTargetPass();
    assert.equal(projections + reads, 0, "non-target models must not touch history");
    ctx.model.id = "gpt-6.2-sol";
    ctx.model.api = "openai-responses";
    assert.equal(
      pick(await request(), "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
    assert.equal(projections, 1);
    await runRepeatedPass();
    assert.equal(projections, 1);
    assert.equal(reads, 0, "unchanged requests are independent of journal size");
    assert.equal(await request([]), undefined, "a filtered output cannot return via the cache");
    const moved = {
      ...entry.message,
      content: [
        text("Observed"),
        text(formatDimensionNote(resized) ?? ""),
        image(resizedData),
        image(smallBytes),
      ],
    };
    assert.equal(await request([moved]), undefined, "a moved note changes the snapshot");
    const edited = { ...entry.message, content: [text("redacted"), ...normalized.slice(1)] };
    assert.equal(
      await request([edited]),
      undefined,
      "edited content is never the restoration baseline",
    );
    await verifyMessageEndRetention();
    await verifyBranchReseed();
    await verifyCollisionRejection();
    await verifyCompactionRejection();
  },
);

nodeTest(
  "resized originals serialize once while unchanged originals stay solely in normalized content",
  async () => {
    const message = structuredClone(entry.message);
    await retainMacuseOriginals(message);
    const serialized = JSON.stringify(message);
    assert.equal(serialized.split(originalBytes).length - 1, 1);
    assert.equal(serialized.split(smallBytes).length - 1, 1);
    const restored = restoreMacuseImages(
      { input: [{ type: "custom_tool_call_output", call_id: "call_one", output }] },
      new Map([["call_one", message]]),
      { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
    );
    assert.equal(pick(restored, "input", 0, "output", 0, "text"), "Observed");
    assert.equal(
      pick(restored, "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
    assert.equal(
      restoreMacuseImages(
        {
          input: [
            {
              type: "custom_tool_call_output",
              call_id: "call_one",
              output: output.map((p) => Object.assign({}, p, { untrusted: true })),
            },
          ],
        },
        new Map([["call_one", message]]),
        { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
      ),
      undefined,
    );
  },
);

nodeTest(
  "every resized original in one result is verified and retained at its own image index",
  async () => {
    const wideBytes = png(2400, 16),
      tallBytes = png(16, 2600);
    const [wide, tall] = await Promise.all(
      [wideBytes, tallBytes].map((data) => resizeImage(Buffer.from(data, "base64"), "image/png")),
    );
    if (!wide || !tall) {
      assert.fail("resize failed");
    }
    // Pi may re-encode a resized screenshot as JPEG when that is smaller.
    const [shownWide, shownTall] = [wide, tall].map(
      /** @returns {ContentMock} */
      ({ mimeType, data }) => ({ type: "image", mimeType, data }),
    );
    if (!shownWide || !shownTall) {
      assert.fail("missing resized parts");
    }
    /** @type {ToolResultMessage} */
    const message = {
      role: "toolResult",
      toolName: "macuse_observe",
      toolCallId: "call_two|fc_two",
      isError: false,
      timestamp: 456,
      content: [
        text("Observed"),
        shownWide,
        text(formatDimensionNote(wide) ?? ""),
        image(smallBytes),
        shownTall,
        text(formatDimensionNote(tall) ?? ""),
      ],
      details: {
        macuse: {
          originalContent: [
            text("Observed"),
            image(wideBytes),
            image(smallBytes),
            image(tallBytes),
          ],
        },
      },
    };
    await retainMacuseOriginals(message);
    assert.deepEqual(pick(message, "details", "macuse", "originalImages"), [
      { index: 0, ...image(wideBytes) },
      { index: 2, ...image(tallBytes) },
    ]);
    const restored = restoreMacuseImages(
      {
        input: [
          {
            type: "function_call_output",
            call_id: "call_two",
            output: [
              {
                type: "input_text",
                text: `Observed\n${formatDimensionNote(wide) ?? ""}\n${formatDimensionNote(tall) ?? ""}`,
              },
              ...[shownWide, image(smallBytes), shownTall].map(
                /** @returns {OutputMock} */
                (part) => ({
                  type: "input_image",
                  detail: "auto",
                  image_url:
                    part.type === "image" ? `data:${part.mimeType};base64,${part.data}` : "",
                }),
              ),
            ],
          },
        ],
      },
      new Map([["call_two", message]]),
      { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
    );
    assert.deepEqual(
      [0, 1, 2, 3].map((i) =>
        pick(restored, "input", 0, "output", i, i === 0 ? "text" : "image_url"),
      ),
      [
        "Observed",
        ...[wideBytes, smallBytes, tallBytes].map((data) => `data:image/png;base64,${data}`),
      ],
    );
  },
);

for (const toolName of ["macuse_observe", "macuse_act", "macuse_wait"]) {
  nodeTest(`Responses vision model restores a host-resized ${toolName} image`, async () => {
    const message = { ...structuredClone(entry.message), toolName };
    await retainMacuseOriginals(message);
    const restored = restoreMacuseImages(
      { input: [{ type: "function_call_output", call_id: "call_one", output }] },
      new Map([["call_one", message]]),
      { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
    );
    assert.equal(
      pick(restored, "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
  });
}
