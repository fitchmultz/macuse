import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { swiftTestArgs } from "../../lib/helper-build.mjs";

const exec = promisify(execFile);
const mac = { skip: process.platform !== "darwin" };
/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

/** @type {ReadonlyArray<{ name: string, options: { optimize?: boolean, sanitize?: "address" | "thread" | null }, env: NodeJS.ProcessEnv }>} */
const MODES = [
  { name: "release (-O)", options: { optimize: true }, env: {} },
  {
    name: "ASan",
    options: { sanitize: "address" },
    env: { ASAN_OPTIONS: "halt_on_error=1:abort_on_error=1:detect_leaks=0" },
  },
  {
    name: "TSan",
    options: { sanitize: "thread" },
    env: { TSAN_OPTIONS: "halt_on_error=1" },
  },
];

nodeTest("native screenshot raster cropping, marks, and OCR pass offline", mac, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macuse-raster-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [index, mode] of MODES.entries()) {
    await t.test(mode.name, async () => {
      const binary = join(dir, `screenshot-raster-test-${index}`);
      await exec(
        "xcrun",
        [
          ...swiftTestArgs(mode.options),
          "-framework",
          "CoreGraphics",
          "-framework",
          "CoreText",
          "-framework",
          "ImageIO",
          "-framework",
          "UniformTypeIdentifiers",
          "-framework",
          "Vision",
          repoPath("../../native/Protocol.swift"),
          repoPath("../../native/ScreenshotRaster.swift"),
          repoPath("./screenshot-raster.swift"),
          "-o",
          binary,
        ],
        { timeout: 120_000, killSignal: "SIGKILL" },
      );
      // Keep the default TMPDIR: Vision OCR returns CRImageReaderError.e5rtError code 13 otherwise.
      const { stdout } = await exec(binary, {
        timeout: 60_000,
        killSignal: "SIGKILL",
        env: { ...process.env, ...mode.env },
      });
      assert.match(
        stdout,
        /Passed crop sampling, PNG\/JPEG encoding, mark placement, and Vision OCR/u,
      );
    });
  }
});
