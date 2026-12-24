import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { helperSwiftArgs } from "../../lib/helper-build.mjs";

const exec = promisify(execFile);
const mac = { skip: process.platform !== "darwin" };
/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

nodeTest("native screenshot raster cropping, marks, and OCR pass offline", mac, async () => {
  const dir = await mkdtemp(join(tmpdir(), "macuse-raster-test-"));
  const binary = join(dir, "screenshot-raster-test");
  try {
    await exec("xcrun", [
      ...helperSwiftArgs,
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
    ]);
    const { stdout } = await exec(binary);
    assert.match(
      stdout,
      /Passed crop sampling, PNG\/JPEG encoding, mark placement, and Vision OCR/u,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
