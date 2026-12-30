import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdtempDisposable, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import {
  SessionManager,
  formatDimensionNote,
  resizeImage as resize,
} from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { terminateHelperPid } from "../../lib/helper-bundle.mjs";
import { checkImageDimensions, saveImage } from "../../lib/image-save.mjs";
import { MACUSE_IMAGE_TOOLS, macuseImageIndex, restoreMacuseImages } from "../../lib/pi-images.mjs";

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
    const payload = { input: [untouched, item, null] };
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
        null,
      ],
    });
    assert.notEqual(restored, payload);
    assert.equal(restored.input[0], untouched);
    assert.deepEqual(message.details, { macuse: { originalContent: [original] } });
  },
);

nodeTest("screenshot overwrite never follows a symlink or replaces a directory", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "mu-image-"));
  const target = join(dir.path, "target");
  await writeFile(target, "untouched", { mode: 0o640 });
  const mode = (await stat(target)).mode;
  await symlink(target, join(dir.path, "link"));
  const { original } = await resizedScreenshot();
  const image = { data: original.data, mimeType: /** @type {const} */ ("image/png") };
  for (const path of ["link", "."]) {
    await assert.rejects(saveImage(dir.path, path, image), /regular file/u);
  }
  assert.equal(await readFile(target, "utf8"), "untouched");
  assert.equal((await stat(target)).mode, mode);
  await saveImage(dir.path, "target", image);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir.path), ["link", "target"]);
});

export { lstat, mkdir } from "node:fs/promises";

/** @param {number} width @param {number} height */
function pngHeader(width, height) {
  const bytes = Buffer.from(
    "89504e470d0a1a0a0000000d494844520000000000000000080600000000000000",
    "hex",
  );
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

/** @param {string} chunk @param {string} hex @param {{riff?: number, chunk?: number, pad?: boolean}} [sizes] */
function webpHeader(chunk, hex, sizes = {}) {
  const payload = Buffer.from(hex, "hex");
  const bytes = Buffer.alloc(20 + payload.length + (sizes.pad === false ? 0 : payload.length % 2));
  bytes.write("RIFF");
  bytes.writeUInt32LE(sizes.riff ?? bytes.length - 8, 4);
  bytes.write(`WEBP${chunk}`, 8);
  bytes.writeUInt32LE(sizes.chunk ?? payload.length, 16);
  payload.copy(bytes, 20);
  return bytes;
}

nodeTest("image dimension checks validate headers and the shared RGBA pixel budget", async (t) => {
  const png = pngHeader(3, 2);
  const jpeg = Buffer.from(
    "ffd8ffe000104a46494600010100000100010000ffe10008457869660000ffc0000b080002000301011100",
    "hex",
  );
  const gif = Buffer.from("47494638396103000200000000", "hex");
  const vp8 = "1000009d012a03000200";
  const vp8l = "2f02400000";
  const vp8x = "00000000020000010000";
  /** @type {Array<[string, string, Buffer, boolean]>} */
  const cases = [
    ["PNG", "image/png", png, true],
    ["PNG truncated IHDR", "image/png", png.subarray(0, 32), false],
    ["PNG zero height", "image/png", pngHeader(3, 0), false],
    ["PNG exceeds signed width limit", "image/png", pngHeader(2 ** 31, 1), false],
    ["PNG exceeds signed height limit", "image/png", pngHeader(1, 2 ** 31), false],
    ["PNG exactly 128 MiB RGBA", "image/png", pngHeader(8192, 4096), true],
    ["PNG exceeds 128 MiB RGBA", "image/png", pngHeader(8193, 4096), false],
    ["JPEG with APP0 and EXIF APP1", "image/jpeg", jpeg, true],
    ["JPEG truncated SOF", "image/jpeg", jpeg.subarray(0, -1), false],
    ["JPEG truncated APP1", "image/jpeg", jpeg.subarray(0, 26), false],
    [
      "JPEG declares an invalid segment length",
      "image/jpeg",
      Buffer.from("ffd8ffe10001", "hex"),
      false,
    ],
    ["GIF89a", "image/gif", gif, true],
    ["GIF87a", "image/gif", Buffer.from("47494638376103000200000000", "hex"), true],
    ["GIF truncated", "image/gif", gif.subarray(0, 9), false],
    ["GIF zero width", "image/gif", Buffer.from("47494638396100000200000000", "hex"), false],
    ["WebP VP8", "image/webp", webpHeader("VP8 ", vp8), true],
    ["WebP VP8X", "image/webp", webpHeader("VP8X", vp8x), true],
    ["WebP VP8L minimum header", "image/webp", webpHeader("VP8L", vp8l, { pad: false }), true],
    ["WebP VP8L 26 bytes including pad", "image/webp", webpHeader("VP8L", vp8l), true],
    ["WebP VP8 bad start code", "image/webp", webpHeader("VP8 ", "1000009d012b03000200"), false],
    ["WebP VP8 zero width", "image/webp", webpHeader("VP8 ", "1000009d012a00000200"), false],
    ["WebP VP8 zero height", "image/webp", webpHeader("VP8 ", "1000009d012a03000000"), false],
    ["WebP VP8L bad signature", "image/webp", webpHeader("VP8L", "2e02400000"), false],
    ["WebP VP8L alpha bit", "image/webp", webpHeader("VP8L", "2f02400010"), true],
    ["WebP VP8L nonzero version", "image/webp", webpHeader("VP8L", "2f02400020"), false],
    ["WebP VP8L truncated", "image/webp", webpHeader("VP8L", vp8l).subarray(0, 24), false],
    ["WebP VP8 short declared chunk", "image/webp", webpHeader("VP8 ", vp8, { chunk: 9 }), false],
    ["WebP VP8X short declared chunk", "image/webp", webpHeader("VP8X", vp8x, { chunk: 9 }), false],
    ["WebP VP8L short declared chunk", "image/webp", webpHeader("VP8L", vp8l, { chunk: 4 }), false],
    ["WebP chunk exceeds RIFF", "image/webp", webpHeader("VP8L", vp8l, { riff: 16 }), false],
    [
      "WebP declared RIFF exceeds buffer",
      "image/webp",
      webpHeader("VP8L", vp8l, { riff: 20 }),
      false,
    ],
    [
      "WebP declared chunk exceeds buffer",
      "image/webp",
      webpHeader("VP8X", vp8x, { chunk: 11 }),
      false,
    ],
    [
      "WebP VP8X exceeds RGBA budget",
      "image/webp",
      webpHeader("VP8X", "00000000002000ff0f00"),
      false,
    ],
    ["PNG is not JPEG", "image/jpeg", png, false],
    ["unsupported MIME", "image/unknown", png, false],
  ];
  for (const [label, mime, bytes, valid] of cases) {
    await t.test(label, () => assert.equal(checkImageDimensions(bytes, mime), valid));
  }
});

const saveFailure = new Error("disk full");
const directoryCloseFailure = new Error("directory close failed");
/** @type {"openDirectory" | "writeFile" | "datasync" | "close" | "rename" | "sync" | "closeDirectory" | undefined} */
let failAt;
/** @type {import("node:fs/promises").FileHandle | undefined} */
let partial;
/** @type {import("node:fs/promises").FileHandle | undefined} */
let directory;
/** @type {number[]} */
const descriptorsAtRemoval = [];
/** @param {string} path @param {number} flags @param {number} [mode] */
export async function open(path, flags, mode) {
  if (mode === undefined) {
    assert.equal(flags, constants.O_RDONLY);
    if (failAt === "openDirectory") {
      throw saveFailure;
    }
    const file = await fs.open(path, flags);
    directory = file;
    const close = file.close.bind(file);
    return Object.assign(file, {
      async sync() {
        if (failAt === "sync") {
          throw saveFailure;
        }
      },
      async close() {
        await close();
        if (failAt === "sync" || failAt === "closeDirectory") {
          throw directoryCloseFailure;
        }
      },
    });
  }
  const file = await fs.open(path, flags, mode);
  partial = file;
  const close = file.close.bind(file);
  const datasync = file.datasync.bind(file);
  const write = file.writeFile.bind(file);
  return Object.assign(file, {
    async writeFile(/** @type {Buffer} */ bytes) {
      if (failAt === "writeFile") {
        await file.write(bytes.subarray(0, 1));
        throw saveFailure;
      }
      await write(bytes);
    },
    async datasync() {
      if (failAt === "datasync") {
        throw saveFailure;
      }
      await datasync();
    },
    async close() {
      await close();
      if (failAt === "close") {
        throw saveFailure;
      }
      if (failAt === "datasync") {
        throw new Error("secondary close error");
      }
    },
  });
}
/** @param {string} from @param {string} to */
export async function rename(from, to) {
  if (failAt === "rename") {
    throw saveFailure;
  }
  await fs.rename(from, to);
}
/** @param {string} path */
export async function rm(path) {
  assert.ok(partial);
  descriptorsAtRemoval.push(partial.fd);
  await fs.rm(path);
  throw new Error("failed cleanup");
}

nodeTest(
  "screenshot publish failures preserve the original error, remove partials, and keep existing files",
  async (t) => {
    await using dir = await mkdtempDisposable(join(tmpdir(), "mu-image-"));
    const url = new URL("../../lib/image-save.mjs?partial", import.meta.url).href;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return context.parentURL === url && specifier === "node:fs/promises"
          ? { url: import.meta.url, shortCircuit: true }
          : next(specifier, context);
      },
    });
    /** @returns {Promise<typeof import("../../lib/image-save.mjs")>} */
    const load = () => import(url);
    const mocked = await load().finally(() => hooks.deregister());
    const bytes = pngHeader(3, 2);
    const image = { data: bytes.toString("base64"), mimeType: /** @type {const} */ ("image/png") };
    const target = join(dir.path, "out");
    for (const overwrite of [false, true]) {
      if (overwrite) {
        await writeFile(target, "existing");
      }
      for (const stage of /** @type {const} */ (["writeFile", "datasync", "close", "rename"])) {
        if (stage === "rename" && !overwrite) {
          continue;
        }
        await t.test(`${stage} (${overwrite ? "overwrite" : "exclusive"})`, async () => {
          failAt = stage;
          descriptorsAtRemoval.length = 0;
          await assert.rejects(
            mocked.saveImage(dir.path, "out", image, overwrite),
            (error) => error === saveFailure,
          );
          assert.deepEqual(await readdir(dir.path), overwrite ? ["out"] : []);
          if (overwrite) {
            assert.equal(await readFile(target, "utf8"), "existing");
          }
          assert.equal(directory?.fd, -1);
          assert.deepEqual(descriptorsAtRemoval, [-1]);
        });
      }
    }
    await t.test("exclusive EEXIST does not remove the destination", async () => {
      failAt = undefined;
      descriptorsAtRemoval.length = 0;
      await assert.rejects(mocked.saveImage(dir.path, "out", image, false), { code: "EEXIST" });
      assert.equal(await readFile(target, "utf8"), "existing");
      assert.deepEqual(await readdir(dir.path), ["out"]);
      assert.deepEqual(descriptorsAtRemoval, []);
    });
    for (const overwrite of [false, true]) {
      const mode = overwrite ? "overwrite" : "exclusive";
      await t.test(
        `directory open failure leaves the destination untouched (${mode})`,
        async () => {
          const filename = `${mode}-open`;
          const path = join(dir.path, filename);
          if (overwrite) {
            await writeFile(path, "existing");
          }
          const entries = await readdir(dir.path);
          failAt = "openDirectory";
          partial = undefined;
          await assert.rejects(
            mocked.saveImage(dir.path, filename, image, overwrite),
            (error) => error === saveFailure,
          );
          assert.deepEqual(await readdir(dir.path), entries);
          if (overwrite) {
            assert.equal(await readFile(path, "utf8"), "existing");
          }
          assert.equal(partial, undefined);
        },
      );
      for (const stage of /** @type {const} */ (["sync", "closeDirectory"])) {
        await t.test(
          `directory ${stage} failure reports the published file (${mode})`,
          async () => {
            const filename = `${mode}-${stage}`;
            const path = join(dir.path, filename);
            failAt = stage;
            const cause = stage === "sync" ? saveFailure : directoryCloseFailure;
            if (overwrite) {
              await writeFile(path, "existing");
            }
            await assert.rejects(
              mocked.saveImage(dir.path, filename, image, overwrite),
              (error) => {
                assert.ok(error instanceof Error);
                assert.ok(error.message.includes("file published; durability not confirmed"));
                assert.ok(error.message.includes(path));
                assert.equal(error.cause, cause);
                return true;
              },
            );
            assert.deepEqual(await readFile(path), bytes);
            assert.equal(directory?.fd, -1);
            assert.ok((await readdir(dir.path)).every((name) => !name.startsWith(".macuse-")));
          },
        );
      }
    }
  },
);

nodeTest(
  "screenshot metadata differentiates the wrong MIME from corrupt or oversized data",
  async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), "mu-image-"));
    const data = pngHeader(3, 2).toString("base64");
    await assert.rejects(saveImage(dir.path, "out", { data, mimeType: "image/jpeg" }), {
      message: "Screenshot data is image/png, expected image/jpeg.",
    });
    for (const bytes of [Buffer.from("corrupt"), pngHeader(8193, 4096)]) {
      await assert.rejects(
        saveImage(dir.path, "out", { data: bytes.toString("base64"), mimeType: "image/png" }),
        { message: "Screenshot data has no valid image/png header and dimensions." },
      );
    }
    assert.deepEqual(await readdir(dir.path), []);
  },
);

nodeTest(
  "screenshot validation rejects non-string, noncanonical padding, and oversized data",
  async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), "mu-image-"));
    const { original } = await resizedScreenshot();
    const valid = original.data;
    const noncanonical = valid.slice(0, -2) + "J=";
    assert.deepEqual(Buffer.from(noncanonical, "base64"), Buffer.from(valid, "base64"));
    for (const data of [
      noncanonical,
      valid + " ",
      valid.slice(0, -1),
      Buffer.from(valid),
      "A".repeat(128 * 1024 * 1024 + 4),
    ]) {
      const image = { data: valid, mimeType: /** @type {const} */ ("image/png") };
      Object.assign(image, { data });
      await assert.rejects(saveImage(dir.path, "out", image), /base64/u);
    }
    assert.deepEqual(await readdir(dir.path), []);
  },
);

nodeTest("the image tool allowlist cannot be extended externally", () => {
  assert.equal("add" in MACUSE_IMAGE_TOOLS, false);
  assert.ok(Object.isFrozen(MACUSE_IMAGE_TOOLS));
  assert.equal(MACUSE_IMAGE_TOOLS.has("macuse_observe"), true);
});

nodeTest("retained images use their true slot and require the exact saved own keys", async () => {
  const { message, profile, original, resized } = await resizedScreenshot();
  Object.assign(original, { index: 7 });
  const preview = message.content[0];
  assert.ok(preview);
  Object.assign(preview, { optional: undefined });
  const index = macuseImageIndex();
  await index.messageEnd(message, profile);
  assert.deepEqual(message.details, {
    macuse: {
      originalImages: [{ ...original, index: 0 }],
      originalText: "",
      originalResizeOptions: profile,
    },
  });
  const retained = new Map([["image", message]]);
  const payload = {
    input: [
      {
        type: "function_call_output",
        call_id: "image",
        output: [
          {
            type: "input_image",
            detail: "auto",
            image_url: `data:${resized.mimeType};base64,${resized.data}`,
          },
          { type: "input_text", text: formatDimensionNote(resized) },
        ],
      },
    ],
  };
  assert.ok(restoreMacuseImages(payload, retained, model));
  Reflect.deleteProperty(preview, "optional");
  Object.assign(preview, { other: 1 });
  assert.equal(restoreMacuseImages(payload, retained, model), undefined);
});

nodeTest(
  "malformed parts, unsafe image dimensions and invalid profiles never reach resize",
  async () => {
    const index = await countedImageIndex();
    const { message, profile, original } = await resizedScreenshot();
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
  const { message, profile } = await resizedScreenshot();
  resizeImage.mock.mockImplementationOnce(async () => {
    throw new Error("invalid image");
  });
  await index.messageEnd(message, profile);
  assert.deepEqual(message.details, { macuse: {} });
});

nodeTest("reset discards pending message and context verification", async () => {
  const index = await countedImageIndex();
  const { message, profile } = await resizedScreenshot();
  const sm = SessionManager.inMemory();
  const copy = structuredClone(message);
  sm.appendMessage(copy);
  const pending = index.messageEnd(message, profile);
  const selected = index.select(sm, [copy], profile);
  index.reset();
  await pending;
  assert.deepEqual(message.details, { macuse: {} });
  assert.equal((await selected).size, 0);
  await index.select(sm, [copy], profile);
  assert.equal(resizeImage.mock.callCount(), 3);
});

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

nodeTest("termination finishes SIGKILL escalation before reporting a caller abort", async (t) => {
  const stubborn = spawn(
    process.execPath,
    [
      "-e",
      'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 60_000);',
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(stubborn, "exit");
  t.after(async () => {
    if (stubborn.exitCode === null && stubborn.signalCode === null) {
      stubborn.kill("SIGKILL");
    }
    await exited;
  });
  await once(stubborn.stdout, "data");
  assert.ok(stubborn.pid !== undefined);
  assert.equal(isAlive(stubborn.pid), true);
  const caller = new AbortController();
  const terminating = terminateHelperPid(stubborn.pid, caller.signal);
  caller.abort();
  await assert.rejects(terminating, { name: "AbortError" });
  assert.notEqual(stubborn.signalCode, null);
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.equal(isAlive(stubborn.pid), false, "terminateHelperPid must kill stubborn orphan PID");
});

nodeTest("macuse-mcp defers MacuseSession import until tools/call", async () => {
  const guard = `import { registerHooks } from "node:module";
    registerHooks({load(url,context,next){
      if (new URL(url).pathname.endsWith("/macuse-session.mjs")) throw new Error("premature session load");
      return next(url,context);
    }});`;
  const script = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", `data:text/javascript,${encodeURIComponent(guard)}`, script],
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
