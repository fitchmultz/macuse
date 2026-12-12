import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

nodeTest(
  "native wait conditions validate window_title, window_url, anyOf, and single-pass evaluation offline",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-wait-conditions-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = join(dir, "wait-conditions-test");
    await exec("xcrun", [
      "swiftc",
      "-parse-as-library",
      "-target",
      "arm64-apple-macosx14.0",
      repoPath("../../native/Protocol.swift"),
      repoPath("../../native/Discovery.swift"),
      repoPath("../../native/BrowserMetadata.swift"),
      repoPath("../../native/BrowserScripting.swift"),
      repoPath("../../native/Accessibility.swift"),
      repoPath("../../native/Observer.swift"),
      repoPath("../../native/ClipboardWorkspace.swift"),
      repoPath("../../native/Input.swift"),
      repoPath("../../native/ScreenshotRaster.swift"),
      repoPath("../../native/Screenshot.swift"),
      repoPath("../../native/Shortcut.swift"),
      repoPath("../../native/Wait.swift"),
      repoPath("./wait-conditions.swift"),
      "-o",
      binary,
    ]);
    const { stdout } = await exec(binary, { timeout: 15_000 });
    assert.match(
      stdout,
      /Passed window_title, window_url, anyOf validation, and single-pass multi-predicate waits/u,
    );
  },
);
