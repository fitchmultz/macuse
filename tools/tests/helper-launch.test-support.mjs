import assert from "node:assert/strict";

export const HELPER_BUNDLE_ID = "com.fitchmultz.macuse.helper";

/**
 * @typedef {{
 *   appPath: string,
 *   bundleId: string,
 *   signingMode: "release",
 *   buildTag: string,
 * }} ReleasedHelper
 */

/**
 * @typedef {{
 *   launch: (
 *     file: string,
 *     args: string[],
 *     options: import("node:child_process").SpawnOptions,
 *   ) => import("node:child_process").ChildProcess,
 *   installReleasedHelper: (baseDir: string, signal?: AbortSignal) => Promise<ReleasedHelper>,
 * }} LaunchScope
 */

/** @type {LaunchScope} */
export const scope = {
  launch(file, args, _options) {
    assert.fail(`Unexpected launch ${file} ${args.join(" ")}`);
  },
  async installReleasedHelper(_baseDir, _signal) {
    assert.fail("Unexpected installReleasedHelper");
  },
};

/** @type {LaunchScope["launch"]} */
export const spawn = (file, args, options) => scope.launch(file, args, options);

/** @type {LaunchScope["installReleasedHelper"]} */
export const installReleasedHelper = (baseDir, signal) =>
  scope.installReleasedHelper(baseDir, signal);
