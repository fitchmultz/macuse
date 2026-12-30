import assert from "node:assert/strict";
import nodeTest from "node:test";
import { repoTestPath, runSwiftTestModes, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

nodeTest(
  "native recorder filters, redacts, coalesces and exports offline",
  { skip: process.platform !== "darwin", timeout: swiftSuiteTimeoutMs() },
  async (t) => {
    await runSwiftTestModes(t, {
      prefix: "macuse-recorder-test-",
      binaryName: "recorder-test",
      compileArgs: [
        repoTestPath("../../native/Protocol.swift"),
        repoTestPath("../../native/RecorderArtifacts.swift"),
        repoTestPath("./test-helpers.swift"),
        repoTestPath("./RecorderTests.swift"),
      ],
      checkOutput(stdout) {
        assert.match(stdout, /Passed RecorderArtifacts partial-init cleanup/u);
        assert.match(
          stdout,
          /Passed recorder coalescing, secure redaction, synthetic filtering, and private export/u,
        );
      },
    });
  },
);
