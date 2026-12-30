import assert from "node:assert/strict";
import nodeTest from "node:test";
import { objcBridgeFlags } from "../../lib/helper-build.mjs";
import { isObject } from "../../lib/guards.mjs";
import { observeOptionProperties } from "../../lib/tools.mjs";
import { repoTestPath, runSwiftTestModes, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

const inputs = [
  "-j",
  "4",
  "-D",
  "MACUSE_OFFLINE_TESTS",
  "-import-objc-header",
  repoTestPath("../../native/ApplicationName.h"),
  repoTestPath("../../native/Protocol.swift"),
  repoTestPath("../../native/Discovery.swift"),
  repoTestPath("../../native/Accessibility.swift"),
  repoTestPath("../../native/RowQuery.swift"),
  repoTestPath("../../native/RowScope.swift"),
  repoTestPath("../../native/Rows.swift"),
  repoTestPath("../../native/LiveActionRef.swift"),
  repoTestPath("../../native/Drag.swift"),
  repoTestPath("../../native/BrowserMetadata.swift"),
  repoTestPath("../../native/BrowserScripting.swift"),
  repoTestPath("../../native/Observer.swift"),
  repoTestPath("../../native/FocusTrace.swift"),
  repoTestPath("../../native/ClipboardWorkspace.swift"),
  repoTestPath("../../native/Input.swift"),
  repoTestPath("../../native/TextEditing.swift"),
  repoTestPath("../../native/WindowLayout.swift"),
  repoTestPath("../../native/ScreenshotRaster.swift"),
  repoTestPath("../../native/Shortcut.swift"),
  repoTestPath("../../native/Screenshot.swift"),
  repoTestPath("../../native/Wait.swift"),
  repoTestPath("./test-helpers.swift"),
  repoTestPath("./native-observation.swift"),
  repoTestPath("./set-value.swift"),
  repoTestPath("./wait-conditions.swift"),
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
  assert.match(
    stdout,
    /Passed standalone wait validation, child ownership pinning, and timed-out URL evidence/u,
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
  assert.match(stdout, /Passed Dock\/list error resilience and menu capture bounds checks/u);
}

const compileTimeoutMs = 300_000;
const runTimeoutMs = 30_000;

nodeTest(
  "native observation, set_value and wait conditions work offline",
  {
    skip: process.platform !== "darwin",
    timeout: swiftSuiteTimeoutMs(compileTimeoutMs, runTimeoutMs),
  },
  async (t) => {
    await runSwiftTestModes(t, {
      prefix: "macuse-native-observation-",
      binaryName: "native-observation-test",
      compileTimeoutMs,
      runTimeoutMs,
      compileArgs: [...objcBridgeFlags, ...inputs],
      checkOutput,
    });
  },
);
