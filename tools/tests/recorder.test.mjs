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
  "native recorder filters, redacts, coalesces and exports offline",
  {
    skip: process.platform !== "darwin",
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-recorder-test-"));
    const binary = join(dir, "recorder-test");
    try {
      await exec("xcrun", [
        "swiftc",
        "-warnings-as-errors",
        "-parse-as-library",
        "-target",
        `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.0`,
        repoPath("../../native/Protocol.swift"),
        repoPath("../../native/RecorderArtifacts.swift"),
        repoPath("./recorder.swift"),
        "-o",
        binary,
      ]);
      const { stdout } = await exec(binary, { timeout: 15_000 });
      assert.match(
        stdout,
        /Passed recorder coalescing, secure redaction, synthetic filtering, and private export/u,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
