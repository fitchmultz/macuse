import assert from "node:assert/strict";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdtempDisposable, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { checkImageDimensions, saveImage } from "../../lib/image-save.mjs";

const twoByTwoPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAC0lEQVR4nGNgQAcAABIAAXfx+gAAAAAASUVORK5CYII=";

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

nodeTest(
  "screenshot overwrite refuses symlinks and directories and preserves existing exclusive files",
  async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), "mu-image-"));
    const target = join(dir.path, "target");
    await writeFile(target, "untouched", { mode: 0o640 });
    const mode = (await stat(target)).mode;
    await symlink(target, join(dir.path, "link"));
    const image = { data: twoByTwoPng, mimeType: /** @type {const} */ ("image/png") };
    for (const path of ["link", "."]) {
      await assert.rejects(saveImage(dir.path, path, image), /regular file/u);
    }
    await assert.rejects(saveImage(dir.path, "target", image, false), { code: "EEXIST" });
    assert.equal(await readFile(target, "utf8"), "untouched");
    assert.equal((await stat(target)).mode, mode);
    await saveImage(dir.path, "target", image);
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(dir.path)).sort(), ["link", "target"]);
  },
);

nodeTest("image dimension checks validate headers and the shared RGBA pixel budget", () => {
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
    ["JPEG invalid segment length", "image/jpeg", Buffer.from("ffd8ffe10001", "hex"), false],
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
    ["WebP RIFF exceeds buffer", "image/webp", webpHeader("VP8L", vp8l, { riff: 20 }), false],
    ["WebP chunk exceeds buffer", "image/webp", webpHeader("VP8X", vp8x, { chunk: 11 }), false],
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
    assert.equal(checkImageDimensions(bytes, mime), valid, label);
  }
});

nodeTest(
  "screenshot validation differentiates MIME mismatches and rejects invalid base64 payloads",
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
    const noncanonical = twoByTwoPng.slice(0, -2) + "J=";
    assert.deepEqual(Buffer.from(noncanonical, "base64"), Buffer.from(twoByTwoPng, "base64"));
    for (const bad of [
      noncanonical,
      twoByTwoPng + " ",
      twoByTwoPng.slice(0, -1),
      Buffer.from(twoByTwoPng),
      "A".repeat(128 * 1024 * 1024 + 4),
    ]) {
      const image = { data: twoByTwoPng, mimeType: /** @type {const} */ ("image/png") };
      Object.assign(image, { data: bad });
      await assert.rejects(saveImage(dir.path, "out", image), /base64/u);
    }
    assert.deepEqual(await readdir(dir.path), []);
  },
);

export { lstat, mkdir } from "node:fs/promises";

/** @typedef {"openDirectory" | "writeFile" | "datasync" | "close" | "rename" | "sync" | "closeDirectory"} FaultStage */

const saveFailure = new Error("disk full");
const directoryCloseFailure = new Error("directory close failed");
/** @type {{ stage: FaultStage | undefined, partial: import("node:fs/promises").FileHandle | undefined, directory: import("node:fs/promises").FileHandle | undefined, descriptorsAtRemoval: number[] }} */
const fault = {
  stage: undefined,
  partial: undefined,
  directory: undefined,
  descriptorsAtRemoval: [],
};

/** @param {string} path @param {number} flags @param {number} [mode] */
export async function open(path, flags, mode) {
  if (mode === undefined) {
    assert.equal(flags, constants.O_RDONLY);
    if (fault.stage === "openDirectory") {
      throw saveFailure;
    }
    const file = await fs.open(path, flags);
    fault.directory = file;
    const close = file.close.bind(file);
    return Object.assign(file, {
      async sync() {
        if (fault.stage === "sync") {
          throw saveFailure;
        }
      },
      async close() {
        await close();
        if (fault.stage === "sync" || fault.stage === "closeDirectory") {
          throw directoryCloseFailure;
        }
      },
    });
  }
  const file = await fs.open(path, flags, mode);
  fault.partial = file;
  const close = file.close.bind(file);
  const datasync = file.datasync.bind(file);
  const write = file.writeFile.bind(file);
  return Object.assign(file, {
    async writeFile(/** @type {Buffer} */ bytes) {
      if (fault.stage === "writeFile") {
        await file.write(bytes.subarray(0, 1));
        throw saveFailure;
      }
      await write(bytes);
    },
    async datasync() {
      if (fault.stage === "datasync") {
        throw saveFailure;
      }
      await datasync();
    },
    async close() {
      await close();
      if (fault.stage === "close") {
        throw saveFailure;
      }
      if (fault.stage === "datasync") {
        throw new Error("secondary close error");
      }
    },
  });
}

/** @param {string} from @param {string} to */
export async function rename(from, to) {
  if (fault.stage === "rename") {
    throw saveFailure;
  }
  await fs.rename(from, to);
}

/** @param {string} path */
export async function rm(path) {
  assert.ok(fault.partial);
  fault.descriptorsAtRemoval.push(fault.partial.fd);
  await fs.rm(path);
  throw new Error("failed cleanup");
}

/**
 * @param {FaultStage} stage
 * @param {() => Promise<void>} run
 */
async function withFault(stage, run) {
  fault.stage = stage;
  fault.partial = undefined;
  fault.directory = undefined;
  fault.descriptorsAtRemoval.length = 0;
  try {
    await run();
  } finally {
    fault.stage = undefined;
  }
}

nodeTest(
  "screenshot publish failures preserve the original error, close descriptors, and clean partials",
  async () => {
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

    // Pre-publish failure in exclusive mode leaves no partial file or open FD.
    await withFault("writeFile", async () => {
      await assert.rejects(
        mocked.saveImage(dir.path, "out", image, false),
        (error) => error === saveFailure,
      );
      assert.deepEqual(await readdir(dir.path), []);
      assert.equal(fault.directory?.fd, -1);
      assert.deepEqual(fault.descriptorsAtRemoval, [-1]);
    });

    // Pre-publish failures in overwrite mode preserve existing target and close FDs before unlink.
    await writeFile(target, "existing");
    for (const stage of /** @type {const} */ (["writeFile", "datasync", "close", "rename"])) {
      await withFault(stage, async () => {
        await assert.rejects(
          mocked.saveImage(dir.path, "out", image, true),
          (error) => error === saveFailure,
        );
        assert.deepEqual(await readdir(dir.path), ["out"]);
        assert.equal(await readFile(target, "utf8"), "existing");
        assert.equal(fault.directory?.fd, -1);
        assert.deepEqual(fault.descriptorsAtRemoval, [-1]);
      });
    }

    // Directory open failure never creates a partial file.
    await withFault("openDirectory", async () => {
      await assert.rejects(
        mocked.saveImage(dir.path, "out", image, true),
        (error) => error === saveFailure,
      );
      assert.equal(await readFile(target, "utf8"), "existing");
      assert.equal(fault.partial, undefined);
    });

    // Post-publish directory durability failures report the published file and preserve cause.
    for (const [stage, overwrite, cause] of /** @type {const} */ ([
      ["sync", false, saveFailure],
      ["sync", true, saveFailure],
      ["closeDirectory", true, directoryCloseFailure],
    ])) {
      const filename = `${overwrite ? "overwrite" : "exclusive"}-${stage}`;
      const path = join(dir.path, filename);
      if (overwrite) {
        await writeFile(path, "existing");
      }
      await withFault(stage, async () => {
        await assert.rejects(mocked.saveImage(dir.path, filename, image, overwrite), (error) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes("file published; durability not confirmed"));
          assert.ok(error.message.includes(path));
          assert.equal(error.cause, cause);
          return true;
        });
        assert.deepEqual(await readFile(path), bytes);
        assert.equal(fault.directory?.fd, -1);
        assert.ok((await readdir(dir.path)).every((name) => !name.startsWith(".macuse-")));
      });
    }
  },
);
