import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { objcBridgeFlags, swiftTestArgs } from "../../lib/helper-build.mjs";
import { isObject } from "../../lib/guards.mjs";
import { observeOptionProperties } from "../../lib/tools.mjs";

/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * @param {string} command
 * @param {string[]} args
 * @param {number} timeoutMs
 * @param {NodeJS.ProcessEnv} [env]
 */
async function run(command, args, timeoutMs, env = process.env) {
  // Keep compiler workers and test subprocesses in the invoking command's group.
  const child = spawn(command, args, { detached: true, env, stdio: ["ignore", "pipe", "inherit"] });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stdout += chunk;
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    if (child.pid === undefined) {
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, timeoutMs);
  try {
    const result = await once(child, "close");
    assert.ok(!timedOut, `${command} timed out after ${timeoutMs}ms`);
    assert.deepEqual(result, [0, null], `${command} failed`);
    return stdout;
  } finally {
    clearTimeout(timeout);
  }
}

const inputs = [
  "-j",
  "4",
  "-import-objc-header",
  repoPath("../../native/ApplicationName.h"),
  repoPath("../../native/Protocol.swift"),
  repoPath("../../native/Discovery.swift"),
  repoPath("../../native/Accessibility.swift"),
  repoPath("../../native/RowQuery.swift"),
  repoPath("../../native/RowScope.swift"),
  repoPath("../../native/Rows.swift"),
  repoPath("../../native/LiveActionRef.swift"),
  repoPath("../../native/Drag.swift"),
  repoPath("../../native/BrowserMetadata.swift"),
  repoPath("../../native/BrowserScripting.swift"),
  repoPath("../../native/Observer.swift"),
  repoPath("../../native/FocusTrace.swift"),
  repoPath("../../native/ClipboardWorkspace.swift"),
  repoPath("../../native/Input.swift"),
  repoPath("../../native/TextEditing.swift"),
  repoPath("../../native/WindowLayout.swift"),
  repoPath("../../native/ScreenshotRaster.swift"),
  repoPath("../../native/Shortcut.swift"),
  repoPath("../../native/Screenshot.swift"),
  repoPath("../../native/Wait.swift"),
  repoPath("./native-observation.swift"),
  repoPath("./set-value.swift"),
  repoPath("./wait-conditions.swift"),
];

const modes = [
  { name: "release (-O)", args: swiftTestArgs({ optimize: true }), env: {} },
  {
    name: "ASan",
    args: swiftTestArgs({ sanitize: "address" }),
    env: { ASAN_OPTIONS: "halt_on_error=1:abort_on_error=1:detect_leaks=0" },
  },
  {
    name: "TSan",
    args: swiftTestArgs({ sanitize: "thread" }),
    env: { TSAN_OPTIONS: "halt_on_error=1" },
  },
];

/** @param {string} stdout */
function checkOutput(stdout) {
  assert.match(
    stdout,
    /Passed set_value readback, verify modes, AXWebArea normalization, and secure redaction/u,
  );
  assert.match(
    stdout,
    /Passed window_title, window_url, anyOf validation, and single-pass multi-predicate waits/u,
  );
  assert.match(stdout, /Passed offline first-use permission checks/u);
  assert.match(
    stdout,
    /Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs/u,
  );
  assert.match(stdout, /Passed offline AX process pins/u);
  assert.match(stdout, /Passed offline native row slices and named selection/u);
  assert.match(stdout, /Passed offline browser scan and window correlation/u);
  assert.match(stdout, /Passed remote sheet and window diagnostics/u);
  assert.match(
    stdout,
    /Passed pre-dispatch act validation: refs, diff baseline identity, and snapshot target/u,
  );
  assert.match(stdout, /Passed surface sleep settle watch arming/u);
  assert.match(stdout, /Passed offline text matching, AXFilter, and AXProjection equality checks/u);
  assert.match(stdout, /Passed offline WaitPredicate matchMode and strict validation checks/u);
  const keysMatch = /^OBSERVE_OPTION_KEYS=(.+)$/mu.exec(stdout);
  assert.ok(keysMatch?.[1] !== undefined, "missing OBSERVE_OPTION_KEYS output from Swift");
  const swiftKeys = /** @type {unknown} */ (JSON.parse(keysMatch[1]));
  assert.ok(isObject(swiftKeys));
  const expectedAllowed = Object.keys(observeOptionProperties).sort();
  const nonAxKeys = new Set([
    "includeBrowserMetadata",
    "cropRef",
    "cropRect",
    "annotate",
    "snapshotId",
  ]);
  const expectedAx = expectedAllowed.filter((key) => !nonAxKeys.has(key));
  assert.deepEqual(swiftKeys.allowed, expectedAllowed);
  assert.deepEqual(swiftKeys.ax, expectedAx);
  assert.match(
    stdout,
    /Passed offline walk budgets, truncation reasons, and waitMatch deadline checks/u,
  );
  assert.match(stdout, /Passed offline timed-out AX diff checks/u);
  assert.match(stdout, /Passed shortcut post-exit pipe drain with open descendant/u);
}

nodeTest(
  "native observation, set_value and wait conditions work offline",
  { skip: process.platform !== "darwin" },
  async (t) => {
    for (const { name, args, env } of modes) {
      await t.test(name, async (subtest) => {
        const dir = await mkdtemp(join(tmpdir(), "macuse-native-observation-"));
        subtest.after(() => rm(dir, { recursive: true, force: true }));
        const binary = join(dir, "native-observation-test");
        await run("xcrun", [...args, ...objcBridgeFlags, ...inputs, "-o", binary], 300_000);
        const stdout = await run(binary, [], 30_000, {
          ...process.env,
          ...env,
          TMPDIR: dir,
        });
        checkOutput(stdout);
      });
    }
  },
);
