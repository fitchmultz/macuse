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
        repoTestPath("./RecorderArtifactTests.swift"),
      ],
      checkOutput(stdout) {
        assert.match(stdout, /Passed native recorder/u);
      },
    });
  },
);
