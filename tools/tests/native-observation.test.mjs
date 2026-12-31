import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import nodeTest from "node:test";
import { objcBridgeFlags } from "../../lib/helper-build.mjs";
import { isObject } from "../../lib/guards.mjs";
import { observeOptionProperties } from "../../lib/tools.mjs";
import { repoTestPath, runSwiftTestModes, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

const excludedNativeFiles = new Set(["Main.swift", "ActBatch.swift"]);

async function collectCompileInputs() {
  const nativeDir = repoTestPath("../../native");
  const nativeSources = (await readdir(nativeDir))
    .filter(
      (name) =>
        name.endsWith(".swift") &&
        !excludedNativeFiles.has(name) &&
        !name.startsWith("Daemon") &&
        !name.startsWith("Recorder"),
    )
    .sort()
    .map((name) => repoTestPath(`../../native/${name}`));
  const testSources = (await readdir(repoTestPath(".")))
    .filter(
      (name) =>
        name === "test-helpers.swift" ||
        /^(?:NativeObservation|WaitConditions|SetValue).*Tests\.swift$/u.test(name),
    )
    .sort()
    .map((name) => repoTestPath(`./${name}`));
  return [
    "-j",
    "8",
    "-D",
    "MACUSE_OFFLINE_TESTS",
    "-import-objc-header",
    repoTestPath("../../native/ApplicationName.h"),
    ...nativeSources,
    ...testSources,
  ];
}

/** @param {string} stdout */
function checkOutput(stdout) {
  assert.match(stdout, /^NATIVE_OBSERVATION_SUITE_COMPLETE$/mu);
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
  assert.deepEqual(swiftKeys["allowed"], expectedAllowed);
  assert.deepEqual(swiftKeys["ax"], expectedAx);
}

const compileTimeoutMs = 600_000;
const runTimeoutMs = 30_000;

nodeTest(
  "native observation, set_value and wait conditions work offline",
  {
    skip: process.platform !== "darwin",
    timeout: swiftSuiteTimeoutMs(compileTimeoutMs, runTimeoutMs),
  },
  async (t) => {
    const inputs = await collectCompileInputs();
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
