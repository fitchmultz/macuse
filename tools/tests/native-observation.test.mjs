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
  "native observation renders display coordinates and AX state offline",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-native-observation-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = join(dir, "native-observation-test");
    await exec("xcrun", [
      "swiftc",
      "-parse-as-library",
      "-target",
      `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.0`,
      repoPath("../../native/Protocol.swift"),
      repoPath("../../native/Discovery.swift"),
      repoPath("../../native/Accessibility.swift"),
      repoPath("../../native/BrowserMetadata.swift"),
      repoPath("../../native/BrowserScripting.swift"),
      repoPath("../../native/Observer.swift"),
      repoPath("../../native/ClipboardWorkspace.swift"),
      repoPath("../../native/Input.swift"),
      repoPath("../../native/ScreenshotRaster.swift"),
      repoPath("../../native/Shortcut.swift"),
      repoPath("./native-observation.swift"),
      "-o",
      binary,
    ]);
    const { stdout } = await exec(binary);
    assert.match(
      stdout,
      /Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs/u,
    );
    assert.match(stdout, /Passed offline AX process pins/u);
    assert.match(stdout, /Passed offline browser scan and window correlation/u);
    assert.match(stdout, /Passed remote sheet and window diagnostics/u);
    assert.match(
      stdout,
      /Passed offline text matching, AXFilter, and AXProjection equality checks/u,
    );
    assert.match(stdout, /Passed offline WaitPredicate matchMode and strict validation checks/u);
    assert.match(
      stdout,
      /Passed offline walk budgets, truncation reasons, and waitMatch deadline checks/u,
    );
    assert.match(stdout, /Passed offline timed-out AX diff checks/u);
  },
);
