import assert from "node:assert/strict";
import nodeTest from "node:test";
import { repoTestPath, runSwiftTestModes, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

const runTimeoutMs = 60_000;

nodeTest(
  "native screenshot raster cropping, marks, and OCR pass offline",
  { skip: process.platform !== "darwin", timeout: swiftSuiteTimeoutMs(undefined, runTimeoutMs) },
  async (t) => {
    await runSwiftTestModes(t, {
      prefix: "macuse-raster-test-",
      binaryName: "screenshot-raster-test",
      runTimeoutMs,
      // Keep the default TMPDIR: Vision OCR returns CRImageReaderError.e5rtError code 13 otherwise.
      isolateTmpdir: false,
      compileArgs: [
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
        repoTestPath("../../native/Protocol.swift"),
        repoTestPath("../../native/ScreenshotRaster.swift"),
        repoTestPath("./test-helpers.swift"),
        repoTestPath("./ScreenshotRasterTests.swift"),
        repoTestPath("./ScreenshotRasterOCRTests.swift"),
      ],
      checkOutput(stdout) {
        assert.match(stdout, /Passed native screenshot raster and offline OCR/u);
      },
    });
  },
);
