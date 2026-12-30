import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import nodeTest from "node:test";
import { formatDimensionNote, SessionManager } from "@earendil-works/pi-coding-agent";
import { restoreMacuseImages } from "../../lib/pi-images.mjs";

const original = {
  type: /** @type {const} */ ("image"),
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII=",
};
const resized = {
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4AQEFAPr/AAAAAAAABQABZHiVOAAAAABJRU5ErkJggg==",
  mimeType: "image/png",
  originalWidth: 2,
  originalHeight: 2,
  width: 1,
  height: 1,
  wasResized: true,
};
const preview = { type: original.type, data: resized.data, mimeType: resized.mimeType };
const webp = {
  ...preview,
  data: "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==",
  mimeType: "image/webp",
};
const noteText = formatDimensionNote(resized);
assert.ok(noteText !== undefined);
const note = { type: /** @type {const} */ ("text"), text: noteText };
const options = { maxWidth: 1, maxHeight: 1 };
const model = { id: "gpt-5", api: "openai-responses", input: ["text", "image"] };

export { formatDimensionNote } from "@earendil-works/pi-coding-agent";
/** @type {typeof import("@earendil-works/pi-coding-agent").resizeImage} */
const resizeFixture = async () => resized;
/** @type {typeof import("@earendil-works/pi-coding-agent").convertToPng} */
const convertFixture = async () => ({ data: resized.data, mimeType: resized.mimeType });
export const resizeImage = nodeTest.mock.fn(resizeFixture);
export const convertToPng = nodeTest.mock.fn(convertFixture);

async function mockedImages() {
  const url = new URL("../../lib/pi-images.mjs?verify-pi-images", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === url && specifier === "@earendil-works/pi-coding-agent"
        ? { url: import.meta.url, shortCircuit: true }
        : next(specifier, context);
    },
  });
  /** @returns {Promise<typeof import("../../lib/pi-images.mjs")>} */
  const load = () => import(url);
  return load().finally(() => hooks.deregister());
}

/** @template {object} T @param {T} macuse @param {typeof preview} [image] @param {string} [caption] */
function messageWith(macuse, image = preview, caption) {
  return {
    role: /** @type {const} */ ("toolResult"),
    toolName: "macuse_observe",
    toolCallId: "image",
    timestamp: 1,
    isError: false,
    content: [...(caption === undefined ? [] : [{ ...note, text: caption }]), image, note],
    details: { macuse, diagnostic: { kept: true } },
  };
}

/** @param {typeof preview} image */
const wireImage = (image) => ({
  type: "input_image",
  detail: "auto",
  image_url: `data:${image.mimeType};base64,${image.data}`,
});

/** @param {string} text */
const wireText = (text) => ({ type: "input_text", text });

/** @param {unknown[]} output */
const payloadWith = (...output) => ({
  input: [{ type: "function_call_output", call_id: "image", output }],
});

nodeTest(
  "lossless WebP previews only retain originals after an exact PNG round-trip",
  async (t) => {
    const { retainMacuseOriginals } = await mockedImages();
    const oversize = Buffer.from(webp.data, "base64");
    // The VP8L width and height fields store dimension minus one in 14 bits each.
    oversize.writeUInt32LE((16_383 << 14) | 16_383, 21);
    const cases = [
      { name: "same bytes", data: webp.data, converted: preview, expected: true, converts: true },
      {
        name: "different bytes",
        data: webp.data,
        converted: original,
        expected: false,
        converts: true,
      },
      {
        name: "conversion returns null",
        data: webp.data,
        converted: null,
        expected: false,
        converts: true,
      },
      {
        name: "WebP dimensions exceed budget",
        data: oversize.toString("base64"),
        converted: null,
        expected: false,
        converts: false,
      },
    ];
    for (const { name, data, converted, expected, converts } of cases) {
      await t.test(name, async () => {
        const resizedBefore = resizeImage.mock.callCount();
        const convertedBefore = convertToPng.mock.callCount();
        if (converts) {
          convertToPng.mock.mockImplementationOnce(async () => converted);
        }
        const message = messageWith({ originalContent: [original] }, { ...webp, data });
        await retainMacuseOriginals(message, options);
        assert.deepEqual(resizeImage.mock.calls[resizedBefore]?.arguments, [
          Buffer.from(original.data, "base64"),
          original.mimeType,
          options,
        ]);
        assert.equal(convertToPng.mock.callCount() - convertedBefore, Number(converts));
        if (converts) {
          assert.deepEqual(convertToPng.mock.calls[convertedBefore]?.arguments, [
            data,
            webp.mimeType,
          ]);
        }
        assert.deepEqual(
          message.details.macuse,
          expected
            ? {
                originalImages: [{ ...original, index: 0 }],
                originalText: "",
                originalResizeOptions: options,
              }
            : {},
        );
      });
    }
  },
);

nodeTest("malformed compact retained originals are never restored or resized", async (t) => {
  const { retainMacuseOriginals } = await mockedImages();
  const entry = { ...original, index: 0 };
  const sparse = [entry];
  sparse.length = 2;
  const cases = [
    { name: "duplicate index", originalImages: [entry, entry], originalText: "Caption" },
    { name: "negative index", originalImages: [{ ...entry, index: -1 }], originalText: "Caption" },
    {
      name: "noninteger index",
      originalImages: [{ ...entry, index: 0.5 }],
      originalText: "Caption",
    },
    {
      name: "out-of-range index",
      originalImages: [{ ...entry, index: 1 }],
      originalText: "Caption",
    },
    { name: "sparse image array", originalImages: sparse, originalText: "Caption" },
    { name: "missing originalText", originalImages: [entry], originalText: undefined },
    { name: "nonstring originalText", originalImages: [entry], originalText: ["Caption"] },
    { name: "mismatched originalText", originalImages: [entry], originalText: "Different caption" },
  ];
  const payload = payloadWith(wireText("Caption"), wireImage(preview), wireText(noteText));
  for (const { name, originalImages, originalText } of cases) {
    await t.test(name, async () => {
      const calls = resizeImage.mock.callCount();
      const message = messageWith({ originalImages, originalText }, preview, "Caption");
      assert.equal(restoreMacuseImages(payload, new Map([["image", message]]), model), undefined);
      await retainMacuseOriginals(message, options);
      assert.equal(resizeImage.mock.callCount(), calls);
      assert.deepEqual(message.details.macuse, {});
    });
  }
});

nodeTest(
  "caption matching removes unpaired UTF-16 units while preserving emoji and literal U+FFFD",
  async () => {
    const { retainMacuseOriginals } = await mockedImages();
    const raw = "Some \ud800caption \udc00with 🙈 and �";
    const clean = "Some caption with 🙈 and �";
    const originalImages = [{ ...original, index: 0 }];
    const message = messageWith({ originalImages, originalText: clean }, preview, raw);
    await retainMacuseOriginals(message, options);
    assert.deepEqual(message.details.macuse, {
      originalImages,
      originalText: clean,
      originalResizeOptions: options,
    });
    const retained = new Map([["image", message]]);
    assert.deepEqual(
      restoreMacuseImages(
        payloadWith(wireText(`${clean}\n${noteText}`), wireImage(preview)),
        retained,
        model,
      ),
      payloadWith(wireText(clean), wireImage(original)),
    );
    assert.equal(
      restoreMacuseImages(
        payloadWith(wireText(`${raw.toWellFormed()}\n${noteText}`), wireImage(preview)),
        retained,
        model,
      ),
      undefined,
    );
    const lone = messageWith({ originalImages, originalText: "" }, preview, "\ud800");
    assert.deepEqual(
      restoreMacuseImages(
        payloadWith(wireText(""), wireImage(preview), wireText(noteText)),
        new Map([["image", lone]]),
        model,
      ),
      payloadWith(wireText(""), wireImage(original)),
    );
  },
);

nodeTest(
  "context projection preserves other detail keys without modifying the journal message",
  async () => {
    const caption = "Caption";
    const originalContent = [{ ...note, text: caption }, original];
    const message = messageWith(Object.freeze({ originalContent }), preview, caption);
    Object.freeze(message.details);
    Object.freeze(message);
    const { macuseImageIndex: index } = await mockedImages();
    const sm = SessionManager.inMemory();
    sm.appendMessage(message);
    const selected = await index().select(sm, [message], options);
    const copy = selected.get(message.toolCallId);
    assert.ok(copy?.role === "toolResult");
    assert.notEqual(copy, message);
    assert.deepEqual(copy.details, {
      diagnostic: message.details.diagnostic,
      macuse: {
        originalImages: [{ ...original, index: 0 }],
        originalText: caption,
        originalResizeOptions: options,
      },
    });
    assert.deepEqual(message.details.macuse, { originalContent });
  },
);

nodeTest(
  "a context result does not match a previously indexed message with a different role",
  async () => {
    const { macuseImageIndex } = await mockedImages();
    const saved = messageWith({ originalContent: [original] });
    const sm = SessionManager.inMemory();
    sm.appendMessage(saved);
    const index = macuseImageIndex();
    const live = { ...saved };
    const first = await index.select(sm, [live], options);
    assert.equal(first.size, 1);
    Object.assign(saved, { role: "assistant" });
    const selected = await index.select(sm, [live], options);
    assert.equal(selected.size, 0);
  },
);
