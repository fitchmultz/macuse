import assert from "node:assert/strict";
import nodeTest from "node:test";
import { repoTestPath, runSwiftTestModes, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

nodeTest(
  "clipboard workspace round trips on an isolated named pasteboard",
  { skip: process.platform !== "darwin", timeout: swiftSuiteTimeoutMs() },
  async (t) => {
    await runSwiftTestModes(t, {
      prefix: "macuse-clipboard-",
      binaryName: "clipboard-workspace-test",
      compileArgs: [
        "-framework",
        "AppKit",
        repoTestPath("../../native/Protocol.swift"),
        repoTestPath("../../native/ClipboardWorkspace.swift"),
        repoTestPath("./test-helpers.swift"),
        repoTestPath("./ClipboardWorkspaceTests.swift"),
      ],
      binaryArgs: (dir) => [dir],
      checkOutput(stdout) {
        assert.match(
          stdout,
          /Passed named pasteboard formats, item ordering, atomic preparation and private exports/u,
        );
        assert.match(
          stdout,
          /Passed interrupted paste restoration on a background queue and preservation of a newer copy/u,
        );
        assert.match(
          stdout,
          /Passed clipboard workspace failure-mode and StagedArtifact symlink checks/u,
        );
      },
    });
  },
);
