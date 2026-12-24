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
/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

nodeTest(
  "clipboard workspace round trips on an isolated named pasteboard",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-clipboard-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = join(dir, "clipboard-workspace-test");
    await exec("xcrun", [
      ...helperSwiftArgs,
      "-framework",
      "AppKit",
      repoPath("../../native/Protocol.swift"),
      repoPath("../../native/ClipboardWorkspace.swift"),
      repoPath("./clipboard-workspace.swift"),
      "-o",
      binary,
    ]);
    const { stdout } = await exec(binary, [dir]);
    assert.match(
      stdout,
      /Passed named pasteboard formats, item ordering, atomic preparation and private exports/u,
    );
    assert.match(
      stdout,
      /Passed interrupted paste restoration on a background queue and preservation of a newer copy/u,
    );
  },
);
