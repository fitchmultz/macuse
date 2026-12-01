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
  "native observer wakes and settles offline",
  { skip: process.platform !== "darwin" },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-observer-test-"));
    const binary = join(dir, "observer-wake-test");
    try {
      await exec("xcrun", [
        "swiftc",
        "-warnings-as-errors",
        "-parse-as-library",
        "-target",
        `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.0`,
        repoPath("../../native/Protocol.swift"),
        repoPath("../../native/Observer.swift"),
        repoPath("./observer-wake.swift"),
        "-o",
        binary,
      ]);
      const { stdout } = await exec(binary, { timeout: 15000 });
      assert.match(stdout, /Passed AX wake/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
