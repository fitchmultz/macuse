import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { swiftTestArgs } from "../../lib/helper-build.mjs";

const exec = promisify(execFile);
/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

/** @type {ReadonlyArray<{ name: string, options: { optimize?: boolean, sanitize?: "address" | "thread" | null }, env: NodeJS.ProcessEnv }>} */
const MODES = [
  { name: "release (-O)", options: { optimize: true }, env: {} },
  {
    name: "ASan",
    options: { sanitize: "address" },
    env: { ASAN_OPTIONS: "halt_on_error=1:abort_on_error=1:detect_leaks=0" },
  },
  {
    name: "TSan",
    options: { sanitize: "thread" },
    env: { TSAN_OPTIONS: "halt_on_error=1" },
  },
];

nodeTest(
  "clipboard workspace round trips on an isolated named pasteboard",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-clipboard-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const [index, mode] of MODES.entries()) {
      await t.test(mode.name, async () => {
        const binary = join(dir, `clipboard-workspace-test-${index}`);
        await exec(
          "xcrun",
          [
            ...swiftTestArgs(mode.options),
            "-framework",
            "AppKit",
            repoPath("../../native/Protocol.swift"),
            repoPath("../../native/ClipboardWorkspace.swift"),
            repoPath("./clipboard-workspace.swift"),
            "-o",
            binary,
          ],
          { timeout: 120_000, killSignal: "SIGKILL" },
        );
        const { stdout } = await exec(binary, [dir], {
          timeout: 30_000,
          killSignal: "SIGKILL",
          env: { ...process.env, TMPDIR: dir, ...mode.env },
        });
        assert.match(
          stdout,
          /Passed named pasteboard formats, item ordering, atomic preparation and private exports/u,
        );
        assert.match(
          stdout,
          /Passed interrupted paste restoration on a background queue and preservation of a newer copy/u,
        );
      });
    }
  },
);
