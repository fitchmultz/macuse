import assert from "node:assert/strict";
import nodeTest from "node:test";
import { repoTestPath, runSwiftTestModes, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

nodeTest(
  "native observer wakes and settles offline",
  { skip: process.platform !== "darwin", timeout: swiftSuiteTimeoutMs() },
  async (t) => {
    await runSwiftTestModes(t, {
      prefix: "macuse-observer-test-",
      binaryName: "observer-wake-test",
      compileArgs: [
        repoTestPath("../../native/Protocol.swift"),
        repoTestPath("../../native/Observer.swift"),
        repoTestPath("./test-helpers.swift"),
        repoTestPath("./ObserverWakeTests.swift"),
      ],
      checkOutput(stdout) {
        assert.match(stdout, /Passed AXObserver teardown/u);
        assert.match(stdout, /Passed AX wake/u);
      },
    });
  },
);
