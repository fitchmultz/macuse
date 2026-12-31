import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  SessionManager,
  formatDimensionNote,
  resizeImage as realResize,
} from "@earendil-works/pi-coding-agent";
import { macuseImageIndex, restoreMacuseImages } from "../../lib/pi-images.mjs";
import { deepFreeze } from "../../lib/tool-schema.mjs";

const model = { id: "gpt-5", api: "openai-responses", input: ["text", "image"] };
const twoByTwoPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII=";
const profile = { maxWidth: 1, maxHeight: 1 };

const resizedResult = await realResize(Buffer.from(twoByTwoPng, "base64"), "image/png", profile);
if (resizedResult === null || !resizedResult.wasResized) {
  throw new Error("Expected 2x2 PNG fixture to resize under 1x1 profile");
}
const resizedOnce = resizedResult;
const dimensionNote = formatDimensionNote(resizedOnce) ?? "";

export { convertToPng, formatDimensionNote } from "@earendil-works/pi-coding-agent";
/** @type {typeof realResize} */
const deterministicResize = async (_bytes, _mime, options) => {
  await nextTurn();
  return options?.maxWidth === 1 && options.maxHeight === 1
    ? resizedOnce
    : { ...resizedOnce, wasResized: false, width: 2, height: 2 };
};
export const resizeImage = nodeTest.mock.fn(deterministicResize);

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
    return (await load()).macuseImageIndex();
  } finally {
    hooks.deregister();
  }
}

function makeScreenshot() {
  const original = {
    type: /** @type {const} */ ("image"),
    mimeType: "image/png",
    data: twoByTwoPng,
  };
  /** @type {Parameters<SessionManager["appendMessage"]>[0]} */
  const message = {
    role: "toolResult",
    toolName: "macuse_observe",
    toolCallId: "image",
    timestamp: 1,
    isError: false,
    content: [
      { type: "image", mimeType: resizedOnce.mimeType, data: resizedOnce.data },
      { type: "text", text: dimensionNote },
    ],
    details: { macuse: { originalContent: [original] } },
  };
  return { message, original };
}

/** @param {string} callId */
function wirePayload(callId) {
  const preview = {
    type: "input_image",
    detail: "auto",
    image_url: `data:${resizedOnce.mimeType};base64,${resizedOnce.data}`,
  };
  const item = {
    type: "function_call_output",
    call_id: callId,
    output: [preview, { type: "input_text", text: dimensionNote }],
  };
  return { preview, item };
}

nodeTest(
  "context and provider restoration leave shared journal messages and the wire payload frozen",
  async () => {
    const { message, original } = makeScreenshot();
    const sm = SessionManager.inMemory();
    sm.appendMessage(message);
    const event = { messages: [message] };
    const untouched = { type: "message", content: [] };
    const { preview, item } = wirePayload("image");
    const payload = { input: [untouched, item, null] };
    deepFreeze(event);
    deepFreeze(payload);
    const selected = await macuseImageIndex().select(sm, event.messages, profile);
    deepFreeze(selected.get("image"));
    const restored = restoreMacuseImages(payload, selected, model);
    assert.deepEqual(restored, {
      input: [
        untouched,
        { ...item, output: [{ ...preview, image_url: `data:image/png;base64,${original.data}` }] },
        null,
      ],
    });
    assert.notEqual(restored, payload);
    assert.equal(restored.input[0], untouched);
    assert.deepEqual(message.details, { macuse: { originalContent: [original] } });
  },
);

nodeTest("retained images use their true slot and require the exact saved own keys", async () => {
  const { message, original } = makeScreenshot();
  Object.assign(original, { index: 7 });
  const preview = message.content[0];
  assert.ok(preview);
  Object.assign(preview, { optional: undefined });
  await macuseImageIndex().messageEnd(message, profile);
  assert.deepEqual(message.details, {
    macuse: {
      originalImages: [{ ...original, index: 0 }],
      originalText: "",
      originalResizeOptions: profile,
    },
  });
  const retained = new Map([["image", message]]);
  const payload = { input: [wirePayload("image").item] };
  assert.ok(restoreMacuseImages(payload, retained, model));
  Reflect.deleteProperty(preview, "optional");
  Object.assign(preview, { other: 1 });
  assert.equal(restoreMacuseImages(payload, retained, model), undefined);
});

nodeTest(
  "malformed parts, unsafe image dimensions and invalid profiles never reach resize",
  async () => {
    const index = await countedImageIndex();
    const { message, original } = makeScreenshot();
    const huge = Buffer.from(original.data, "base64");
    huge.writeUInt32BE(0x7fff_ffff, 16);
    for (const part of [
      { ...original, data: 3 },
      { ...original, mimeType: 3 },
      { ...original, data: "!?" },
      { ...original, data: huge.toString("base64") },
      Object.assign([], original),
    ]) {
      await index.messageEnd(
        { ...message, details: { macuse: { originalContent: [part] } } },
        profile,
      );
    }
    for (const maxWidth of [NaN, Infinity, -1]) {
      await index.messageEnd(structuredClone(message), { ...profile, maxWidth });
      await index.messageEnd(
        {
          ...message,
          details: { macuse: { originalContent: [original], originalResizeOptions: { maxWidth } } },
        },
        profile,
      );
    }
    const sparse = structuredClone(message);
    sparse.content.length++;
    await index.messageEnd(sparse, profile);
    const malformed = structuredClone(message);
    Object.assign(malformed.content, { 1: { type: "text", text: 3 } });
    await index.messageEnd(malformed, profile);
    assert.equal(resizeImage.mock.callCount(), 0);
    const sm = SessionManager.inMemory();
    Object.assign(message, { toolCallId: 42 });
    sm.appendMessage(message);
    assert.equal((await index.select(sm, [message], profile)).size, 0);
  },
);

nodeTest("a resize exception leaves no verified originals and never rejects the hook", async () => {
  const index = await countedImageIndex();
  const { message } = makeScreenshot();
  resizeImage.mock.mockImplementationOnce(async () => {
    throw new Error("invalid image");
  });
  await index.messageEnd(message, profile);
  assert.deepEqual(message.details, { macuse: {} });
});

nodeTest("reset discards pending message and context verification", async () => {
  const index = await countedImageIndex();
  const { message } = makeScreenshot();
  const sm = SessionManager.inMemory();
  const copy = structuredClone(message);
  sm.appendMessage(copy);
  const pending = index.messageEnd(message, profile);
  const selected = index.select(sm, [copy], profile);
  index.reset();
  await pending;
  assert.deepEqual(message.details, { macuse: {} });
  assert.equal((await selected).size, 0);
  const reselected = await index.select(sm, [copy], profile);
  assert.equal(reselected.size, 1);
  assert.ok(restoreMacuseImages({ input: [wirePayload("image").item] }, reselected, model));
});

nodeTest("message_end and context verify the same resized screenshot only once", async () => {
  const index = await countedImageIndex();
  const sm = SessionManager.inMemory();
  const { message, original } = makeScreenshot();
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
    const { message, original } = makeScreenshot();
    for (const id of ["first", "next"]) {
      const ended = { ...structuredClone(message), toolCallId: `${id}|fc_${id}` };
      await index.messageEnd(ended, profile);
      const appended = structuredClone(ended);
      sm.appendMessage(appended);
      const selected = await index.select(sm, [structuredClone(appended)], profile);
      const { preview, item } = wirePayload(id);
      assert.deepEqual(restoreMacuseImages({ input: [item] }, selected, model), {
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
  "mutating or editing a recorded resize profile invalidates cached and live verifications",
  async () => {
    const index = await countedImageIndex();
    const { message, original } = makeScreenshot();

    // Mutating originalResizeOptions on a raw journal entry invalidates its cached projection.
    const smRaw = SessionManager.inMemory();
    const macuse = { originalContent: [original], originalResizeOptions: { ...profile } };
    const rawEntry = { ...structuredClone(message), details: { macuse } };
    smRaw.appendMessage(rawEntry);
    await index.select(smRaw, [rawEntry], profile);
    Object.assign(macuse.originalResizeOptions, { maxWidth: 2, maxHeight: 2 });
    const invalidatedRaw = (await index.select(smRaw, [rawEntry], profile)).get("image");
    assert.equal(invalidatedRaw?.role, "toolResult");
    assert.deepEqual(invalidatedRaw.details, { macuse: {} });

    // An edited journal resize profile cannot inherit a live message_end verification.
    index.reset();
    await index.messageEnd(message, profile);
    const edited = {
      ...structuredClone(message),
      details: {
        macuse: {
          originalImages: [{ index: 0, ...original }],
          originalText: "",
          originalResizeOptions: { maxWidth: 2, maxHeight: 2 },
        },
      },
    };
    const smEdited = SessionManager.inMemory();
    smEdited.appendMessage(edited);
    deepFreeze(edited);
    const invalidatedEdited = (await index.select(smEdited, [edited], profile)).get("image");
    assert.equal(invalidatedEdited?.role, "toolResult");
    assert.deepEqual(invalidatedEdited.details, { macuse: {} });
  },
);

nodeTest(
  "pi-images restores compact ordered/grouped layouts, rejects image-block tampering, and preserves >64 entries",
  () => {
    /** @type {import("@earendil-works/pi-coding-agent").MessageEndEvent["message"]} */
    const saved = {
      role: "toolResult",
      toolName: "macuse_observe",
      toolCallId: "call_1",
      timestamp: 1000,
      isError: false,
      content: [
        { type: "text", text: "Caption" },
        { type: "image", mimeType: resizedOnce.mimeType, data: resizedOnce.data },
        { type: "text", text: dimensionNote },
        { type: "text", text: "Footer" },
      ],
      details: {
        macuse: {
          originalImages: [{ index: 0, type: "image", mimeType: "image/png", data: twoByTwoPng }],
          originalText: "Caption\nFooter",
          originalResizeOptions: {},
        },
      },
    };
    const retained = new Map([["call_1", saved]]);
    const previewUrl = `data:${resizedOnce.mimeType};base64,${resizedOnce.data}`;
    const originalUrl = `data:image/png;base64,${twoByTwoPng}`;
    const previewBlock = { type: "input_image", detail: "auto", image_url: previewUrl };
    const originalBlock = { type: "input_image", detail: "auto", image_url: originalUrl };
    /** @param {unknown[]} output */
    const restore = (output) =>
      restoreMacuseImages(
        { input: [{ type: "function_call_output", call_id: "call_1", output }] },
        retained,
        model,
      );

    // Ordered layout with merged resize note + Footer strips only the resize note.
    assert.deepEqual(
      restore([
        { type: "input_text", text: "Caption" },
        previewBlock,
        { type: "input_text", text: `${dimensionNote}\nFooter` },
      ]),
      {
        input: [
          {
            type: "function_call_output",
            call_id: "call_1",
            output: [
              { type: "input_text", text: "Caption" },
              originalBlock,
              { type: "input_text", text: "Footer" },
            ],
          },
        ],
      },
    );

    // Grouped layout (all text before image) rehydrates cleanly from compact details.
    assert.deepEqual(
      restore([{ type: "input_text", text: `Caption\n${dimensionNote}\nFooter` }, previewBlock]),
      {
        input: [
          {
            type: "function_call_output",
            call_id: "call_1",
            output: [{ type: "input_text", text: "Caption\nFooter" }, originalBlock],
          },
        ],
      },
    );

    // Extra keys or MIME prefix tampering on the input_image block fail closed.
    for (const badImage of [
      { ...previewBlock, extra: "tamper" },
      { ...previewBlock, image_url: `data:image/jpeg;base64,${resizedOnce.data}` },
    ]) {
      assert.equal(
        restore([
          { type: "input_text", text: "Caption" },
          badImage,
          { type: "input_text", text: `${dimensionNote}\nFooter` },
        ]),
        undefined,
      );
    }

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
        content: [{ type: "image", mimeType: "image/png", data: twoByTwoPng }],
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
