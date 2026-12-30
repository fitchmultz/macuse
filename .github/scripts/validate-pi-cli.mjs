#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { monitorChild, withCleanup, withSignals } from "../../tools/macuse-utils.mjs";
import { expectSame } from "../../tools/validate-assert.mjs";
import { primaryTools, tools } from "../../lib/tools.mjs";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {unknown} value @returns {value is string} */
const nonempty = (value) => typeof value === "string" && value.trim() !== "";

/** @param {string | null | undefined} stderr @param {string | null | undefined} stdout */
function processOutput(stderr, stdout) {
  return stderr !== null && stderr !== undefined && stderr !== "" ? stderr : (stdout ?? "");
}

/**
 * Parses the RPC event stream and checks the prompt ran to completion.
 *
 * @param {string} stdout
 */
function checkProbeEvents(stdout) {
  /** @type {Record<string, unknown>[]} */
  const events = [];
  for (const line of stdout.split("\n")) {
    if (line === "") {
      continue;
    }
    const parsed = /** @type {unknown} */ (JSON.parse(line));
    if (isRecord(parsed)) {
      events.push(parsed);
    }
  }
  assert.deepEqual(
    events.filter((event) => event["type"] === "extension_error"),
    [],
    "Pi extension startup failed",
  );
  assert.ok(
    events.some(
      (event) =>
        event["id"] === "macuse-ci" && event["type"] === "response" && event["success"] === true,
    ),
    "The prompt was not accepted",
  );
  assert.ok(
    events.some((event) => event["type"] === "agent_settled" && event["aborted"] === false),
    "The run did not settle",
  );
}

/**
 * Reads the CI observer's record of the loaded host, tools, and commands.
 *
 * @param {string} path
 */
function readObservation(path) {
  const observedJson = /** @type {unknown} */ (JSON.parse(readFileSync(path, "utf8")));
  if (!isRecord(observedJson)) {
    throw new Error("The CI observer produced a malformed observation.");
  }
  const packageDir = observedJson["packageDir"];
  if (!nonempty(packageDir)) {
    throw new Error("The CI observer reported no package directory.");
  }
  const observedVersion = observedJson["version"];
  if (!nonempty(observedVersion)) {
    throw new Error("The CI observer reported no version.");
  }
  /**
   * @param {string} key
   * @returns {string[]}
   */
  const readStringArray = (key) => {
    const value = observedJson[key];
    if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) {
      throw new Error(`The CI observer reported no usable ${key}.`);
    }
    return value;
  };
  return {
    packageDir,
    version: observedVersion,
    tools: readStringArray("tools"),
    activeTools: readStringArray("activeTools"),
    commands: readStringArray("commands"),
  };
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node .github/scripts/validate-pi-cli.mjs [PI_PACKAGE_DIR] [MACUSE_PACKAGE_DIR]\nOffline CLI extension-registration check.\nExample: node .github/scripts/validate-pi-cli.mjs /tmp/pi/node_modules/@earendil-works/pi-coding-agent /tmp/packed/package\nExit: 0 checks passed; 1 validation failure.",
  );
  process.exit(0);
}
function piPackageDir() {
  const explicit = process.argv[2] ?? process.env["PI_PACKAGE_DIR"];
  if (explicit !== undefined) {
    assert.ok(explicit.trim() !== "", "PI_PACKAGE_DIR must not be empty.");
    return resolve(explicit);
  }
  const discovered = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
  if (discovered === undefined) {
    throw new Error(
      "Cannot locate the installed @earendil-works/pi-coding-agent package; pass PI_PACKAGE_DIR explicitly.",
    );
  }
  return dirname(discovered);
}
const root = piPackageDir();
/** @type {unknown} */
const manifestJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (!isRecord(manifestJson)) {
  throw new Error(`The Pi host package manifest at ${root} is malformed.`);
}
const bin = manifestJson["bin"];
if (!isRecord(bin) || !nonempty(bin["pi"])) {
  throw new Error(`The Pi host package manifest at ${root} has no usable pi binary.`);
}
const piBin = join(root, bin["pi"]);
const manifestVersion = manifestJson["version"];
if (!nonempty(manifestVersion)) {
  throw new Error(`The Pi host package manifest at ${root} has no version.`);
}
const macuseArg = process.argv[3];
const extension =
  macuseArg !== undefined
    ? join(resolve(macuseArg), "dist/extensions/macuse.js")
    : fileURLToPath(new URL("../../dist/extensions/macuse.js", import.meta.url));
await withSignals(async ({ signal }) => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-cli-"));
  const directory = temp.path;
  const observer = join(directory, "observe.ts");
  const observation = join(directory, "observation.json");
  cpSync(fileURLToPath(new URL("./ci-observer.ts", import.meta.url)), observer);
  const env = {
    ...process.env,
    PI_PACKAGE_DIR: root,
    PI_CODING_AGENT_DIR: join(directory, "agent"),
    MACUSE_CI_OBSERVATION: observation,
  };
  // Run an offline RPC prompt using the observer’s local provider.
  const child = spawn(
    process.execPath,
    [
      piBin,
      "--offline",
      "--mode",
      "rpc",
      "-ne",
      "-ns",
      "-np",
      "-nc",
      "--no-themes",
      "--no-approve",
      "--no-session",
      "--provider",
      "macuse-ci",
      "--model",
      "native",
      "-e",
      extension,
      "-e",
      observer,
    ],
    { cwd: directory, env },
  );
  const processState = monitorChild(child, signal);
  child.stdin.on("error", () => undefined);
  using _timeout = setTimeout(processState.terminate, 45_000);
  /** @type {string[]} */
  const stdoutChunks = [];
  /** @type {string[]} */
  const stderrChunks = [];
  child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stdoutChunks.push(chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stderrChunks.push(chunk);
  });
  // RPC mode exits when stdin ends, so stdin stays open; the observer shuts Pi down once the run settles.
  const status = await withCleanup(async () => {
    child.stdin.write(
      `${JSON.stringify({ id: "macuse-ci", type: "prompt", message: "Reply ok." })}\n`,
    );
    const { code } = await processState.closed;
    return code;
  }, processState.stop);
  if (signal.aborted) {
    return;
  }
  const stdout = stdoutChunks.join("");
  const stderr = stderrChunks.join("");
  assert.equal(status, 0, processOutput(stderr, stdout));
  checkProbeEvents(stdout);
  const observed = readObservation(observation);
  expectSame(realpathSync(observed.packageDir), realpathSync(root), "The wrong Pi host loaded");
  expectSame(observed.version, manifestVersion);
  const expectedTools = tools.map(({ name }) => name).sort();
  const macuseTools = (/** @type {string[]} */ names) =>
    names.filter((name) => name.startsWith("macuse_")).sort();
  assert.deepEqual(macuseTools(observed.tools), expectedTools, "Wrong registered macuse tools");
  assert.deepEqual(
    macuseTools(observed.activeTools),
    primaryTools.map(({ name }) => name).sort(),
    "Wrong active macuse tools",
  );
  assert.ok(observed.commands.includes("macuse-status"), "macuse commands were not registered");
  console.log(
    JSON.stringify({
      host: observed.packageDir,
      version: observed.version,
      activeTools: macuseTools(observed.activeTools),
    }),
  );
});
