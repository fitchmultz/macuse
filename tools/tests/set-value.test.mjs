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
  "native set_value readback, verify modes, AXWebArea normalization, and secure redaction work offline",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-set-value-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = join(dir, "set-value-test");
    await exec("xcrun", [
      "swiftc",
      "-parse-as-library",
      "-target",
      `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.0`,
      repoPath("../../native/Protocol.swift"),
      repoPath("../../native/Discovery.swift"),
      repoPath("../../native/BrowserMetadata.swift"),
      repoPath("../../native/BrowserScripting.swift"),
      repoPath("../../native/Accessibility.swift"),
      repoPath("../../native/Observer.swift"),
      repoPath("../../native/ClipboardWorkspace.swift"),
      repoPath("../../native/Input.swift"),
      repoPath("../../native/ScreenshotRaster.swift"),
      repoPath("../../native/Shortcut.swift"),
      repoPath("./set-value.swift"),
      "-o",
      binary,
    ]);
    const { stdout } = await exec(binary);
    assert.match(
      stdout,
      /Passed set_value readback, verify modes, AXWebArea normalization, and secure redaction/u,
    );
  },
);
