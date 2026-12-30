import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { firstText, monitorChild, withCleanup } from "./macuse-utils.mjs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{
 *   title: string,
 *   isKey: boolean,
 *   isSelectedTab: boolean,
 *   userInputValue: string,
 *   becameKeyCount: number,
 *   cardMoved?: boolean,
 * }} FixtureWindowAState
 */

/**
 * @typedef {{
 *   title: string,
 *   isKey: boolean,
 *   pressCount: number,
 *   agentInputValue: string,
 *   checkboxState: boolean,
 *   mouseClickCount: number,
 *   rightClickCount: number,
 *   scrollCount: number,
 *   scrollOffset: number,
 *   sheetOpen: boolean,
 *   sheetConfirmCount: number,
 *   sheetInputValue: string,
 *   popoverOpen: boolean,
 *   popoverActionCount: number,
 *   popupMenuCount: number,
 *   lastPopupCommand: string,
 *   richTextValue: string,
 *   richTextSelectedLocation: number,
 *   richTextSelectedLength: number,
 *   outlineSelectedTitles: string[],
 *   outlineExpandedTitles: string[],
 *   outlinePinnedTitles: string[],
 *   outlineVisibleTitles: string[],
 * }} FixtureWindowBState
 */

/**
 * @typedef {{
 *   pid: number,
 *   bundleId: string,
 *   menuInvocations: number,
 *   lastMenuCommand: string,
 *   lastMenuWindowTitle: string,
 *   windowA: FixtureWindowAState,
 *   windowB: FixtureWindowBState,
 * }} FixtureState
 */

/**
 * @typedef {{
 *   signal?: AbortSignal | undefined,
 *   twoWindows?: boolean | undefined,
 *   paintedBoard?: boolean | undefined,
 *   statusItemTitle?: string | undefined,
 *   titlePrefix?: string | undefined,
 *   bundleId?: string | undefined,
 * }} StartActuatorFixtureOptions
 */

/**
 * @typedef {{
 *   app: string,
 *   bundleId: string,
 *   pid: number,
 *   path: string,
 *   title: string,
 *   titlePrefix: string,
 *   windowA: { title: string },
 *   windowB: { title: string },
 *   stateFile: string,
 *   readState: () => Promise<FixtureState>,
 *   stop: () => Promise<void>,
 * }} ActuatorFixtureHandle
 */

/** @typedef {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>} FixtureProcess */

const defaultTitlePrefix = "MAC-203 Fixture";
const legacyTitle = "macuse disposable actuator fixture";

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {unknown} value
 * @returns {value is FixtureWindowAState}
 */
function isWindowAState(value) {
  return (
    isRecord(value) &&
    typeof value.title === "string" &&
    typeof value.isKey === "boolean" &&
    typeof value.isSelectedTab === "boolean" &&
    typeof value.userInputValue === "string" &&
    typeof value.becameKeyCount === "number" &&
    (value.cardMoved === undefined || typeof value.cardMoved === "boolean")
  );
}

/** @param {Record<string, unknown>} value */
function hasWindowBSurfaceFields(value) {
  return (
    typeof value.sheetOpen === "boolean" &&
    typeof value.sheetConfirmCount === "number" &&
    typeof value.sheetInputValue === "string" &&
    typeof value.popoverOpen === "boolean" &&
    typeof value.popoverActionCount === "number" &&
    typeof value.popupMenuCount === "number" &&
    typeof value.lastPopupCommand === "string"
  );
}

/** @param {Record<string, unknown>} value */
function hasWindowBCoreFields(value) {
  return (
    typeof value.title === "string" &&
    typeof value.isKey === "boolean" &&
    typeof value.pressCount === "number" &&
    typeof value.agentInputValue === "string" &&
    typeof value.checkboxState === "boolean"
  );
}

/** @param {Record<string, unknown>} value */
function hasWindowBPointerFields(value) {
  return (
    typeof value.mouseClickCount === "number" &&
    typeof value.rightClickCount === "number" &&
    typeof value.scrollCount === "number" &&
    typeof value.scrollOffset === "number"
  );
}

/** @param {unknown} value */
const isStringArray = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** @param {Record<string, unknown>} value */
function hasWindowBRichAndOutlineFields(value) {
  return (
    typeof value.richTextValue === "string" &&
    typeof value.richTextSelectedLocation === "number" &&
    typeof value.richTextSelectedLength === "number" &&
    isStringArray(value.outlineSelectedTitles) &&
    isStringArray(value.outlineExpandedTitles) &&
    isStringArray(value.outlinePinnedTitles) &&
    isStringArray(value.outlineVisibleTitles)
  );
}

/**
 * @param {unknown} value
 * @returns {value is FixtureWindowBState}
 */
function isWindowBState(value) {
  return (
    isRecord(value) &&
    hasWindowBCoreFields(value) &&
    hasWindowBPointerFields(value) &&
    hasWindowBSurfaceFields(value) &&
    hasWindowBRichAndOutlineFields(value)
  );
}

/**
 * @param {unknown} value
 * @returns {value is FixtureState}
 */
function isFixtureState(value) {
  return (
    isRecord(value) &&
    typeof value.pid === "number" &&
    typeof value.bundleId === "string" &&
    typeof value.menuInvocations === "number" &&
    typeof value.lastMenuCommand === "string" &&
    typeof value.lastMenuWindowTitle === "string" &&
    isWindowAState(value.windowA) &&
    isWindowBState(value.windowB)
  );
}

/**
 * Read and validate the live JSON state written by the fixture app.
 * @param {string} stateFile
 * @returns {Promise<FixtureState>}
 */
async function readFixtureState(stateFile) {
  const raw = await readFile(stateFile, "utf8");
  /** @type {unknown} */
  const parsed = JSON.parse(raw);
  if (!isFixtureState(parsed)) {
    throw new Error(`Invalid fixture state payload in ${stateFile}`);
  }
  return parsed;
}

/**
 * Compile the fixture app binary with the system Swift compiler.
 * @param {string} binary
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function compileFixture(binary, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const compiler = spawn(
      "/usr/bin/xcrun",
      [
        "swiftc",
        "-swift-version",
        "6",
        "-default-isolation",
        "MainActor",
        "-warnings-as-errors",
        "-target",
        "arm64-apple-macosx14.0",
        fileURLToPath(new URL("./fixtures/actuator-app.swift", import.meta.url)),
        "-o",
        binary,
      ],
      { stdio: ["ignore", "ignore", "pipe"], signal, killSignal: "SIGKILL" },
    );
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      compiler.kill("SIGKILL");
    }, 60_000);
    compiler.stderr.setEncoding("utf8");
    compiler.stderr.on("data", (/** @type {string} */ chunk) => {
      stderr = (stderr + chunk).slice(-8000);
    });
    /** @type {Error | undefined} */
    let failure;
    compiler.once("error", (error) => {
      failure = error;
    });
    compiler.once("close", (code, closeSignal) => {
      clearTimeout(timer);
      if (failure !== undefined) {
        reject(failure);
      } else if (code === 0) {
        resolve();
      } else {
        let status = `exit code ${code === null ? "unknown" : String(code)}`;
        if (timedOut) {
          status = "timed out after 60000ms";
        } else if (closeSignal !== null) {
          status = `signal ${closeSignal}`;
        }
        const detail = stderr.trim();
        reject(
          new Error(
            detail === ""
              ? `Fixture compilation failed (${status})`
              : `Fixture compilation failed (${status}): ${detail}`,
          ),
        );
      }
    });
  });
}

/**
 * Wait for the fixture process to print its owned identity receipt.
 * @param {FixtureProcess} proc
 * @param {() => string} readStderr
 * @returns {Promise<void>}
 */
function fixtureReady(proc, readStderr) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => finish(new Error("Fixture startup timed out.")), 10_000);
    /**
     * @param {Error} [error]
     */
    const finish = (error) => {
      clearTimeout(timer);
      proc.stdout.off("data", onData);
      proc.stdout.resume();
      proc.off("error", finish);
      proc.off("close", onClose);
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };
    const onClose = () => finish(new Error(`Fixture exited before ready: ${readStderr()}`));
    /** @param {string} chunk */
    const onData = (chunk) => {
      output += chunk;
      if (output.length > 4000) {
        finish(new Error("Fixture startup output exceeds budget."));
        return;
      }
      if (output.includes("\n")) {
        try {
          /** @type {unknown} */
          const parsed = JSON.parse(output.split("\n")[0] ?? "");
          const receipt = isRecord(parsed) ? parsed : {};
          finish(
            receipt.ready === true && receipt.pid === proc.pid
              ? undefined
              : new Error("Fixture identity receipt did not match owned process."),
          );
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      }
    };
    proc.stdout.setEncoding("utf8");
    proc.once("error", finish);
    proc.once("close", onClose);
    proc.stdout.on("data", onData);
  });
}

/**
 * Build the Info.plist XML for the disposable app bundle.
 * @param {string} bundleId
 * @returns {string}
 */
function buildInfoPlist(bundleId) {
  if (!/^[A-Za-z0-9.-]+$/u.test(bundleId)) {
    throw new Error("Invalid fixture bundle identifier.");
  }
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>macuse actuator fixture</string><key>CFBundleExecutable</key><string>ActuatorFixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`;
}

/**
 * Build CLI arguments for the fixture binary.
 * @param {{ twoWindows: boolean, paintedBoard: boolean, stateFile: string, bundleId: string, titlePrefix: string, statusItemTitle: string | undefined }} config
 * @returns {string[]}
 */
function buildLaunchArgs(config) {
  return [
    config.twoWindows ? "--two-windows" : "--single-window",
    ...(config.paintedBoard ? ["--painted-board"] : []),
    "--state-file",
    config.stateFile,
    "--bundle-id",
    config.bundleId,
    "--title-prefix",
    config.titlePrefix,
    ...(config.statusItemTitle === undefined ? [] : ["--status-item", config.statusItemTitle]),
  ];
}

/**
 * Terminate a fixture child process cleanly and remove its temp directory.
 * @param {() => ReturnType<typeof monitorChild> | undefined} getChild
 * @param {string} directory
 * @returns {() => Promise<void>}
 */
function createStopper(getChild, directory) {
  /** @type {Promise<void> | undefined} */
  let closing;
  const runStop = () =>
    withCleanup(
      async () => {
        await getChild()?.stop();
      },
      () => rm(directory, { recursive: true, force: true }),
    );
  return () => {
    if (closing === undefined) {
      closing = runStop();
    }
    return closing;
  };
}

/**
 * Launch a task-owned real AppKit fixture app. Never targets a user's existing app.
 * Defaults to legacy single-window qualification mode when called with no arguments;
 * pass `{ twoWindows: true }` (or call `startTwoWindowFixture()`) for the MAC-203 two-window fixture.
 * @param {StartActuatorFixtureOptions} [options]
 * @returns {Promise<ActuatorFixtureHandle>}
 */
async function startActuatorFixture(options = {}) {
  if (process.platform !== "darwin") {
    throw new Error("The actuator fixture requires macOS.");
  }
  const twoWindows = options.twoWindows === true;
  const titlePrefix = firstText([options.titlePrefix]) ?? defaultTitlePrefix;
  const app = firstText([options.bundleId]) ?? `com.macuse.actuator-fixture.${randomUUID()}`;
  const directory = await mkdtemp(join(tmpdir(), "macuse-actuator-fixture-"));
  const stateFile = join(directory, "state.json");
  const contents = join(directory, "ActuatorFixture.app", "Contents");
  const binary = join(contents, "MacOS", "ActuatorFixture");
  /** @type {ReturnType<typeof monitorChild> | undefined} */
  let child;
  const stop = createStopper(() => child, directory);
  try {
    await mkdir(join(contents, "MacOS"), { recursive: true });
    await writeFile(join(contents, "Info.plist"), buildInfoPlist(app));
    await compileFixture(binary, options.signal);
    const args = buildLaunchArgs({
      twoWindows,
      paintedBoard: options.paintedBoard === true,
      stateFile,
      bundleId: app,
      titlePrefix,
      statusItemTitle: options.statusItemTitle,
    });
    const executable = await realpath(binary);
    options.signal?.throwIfAborted();
    const proc = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"] });
    child = monitorChild(proc, options.signal);
    let stderr = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (/** @type {string} */ chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    await fixtureReady(proc, () => stderr);
    options.signal?.throwIfAborted();
    if (typeof proc.pid !== "number") {
      throw new Error("Fixture process did not expose a PID.");
    }
    const windowATitle = `${titlePrefix} User Active`;
    const windowBTitle = `${titlePrefix} Agent Target`;
    return {
      app,
      bundleId: app,
      pid: proc.pid,
      path: await realpath(join(directory, "ActuatorFixture.app")),
      title: twoWindows ? windowATitle : legacyTitle,
      titlePrefix,
      windowA: { title: windowATitle },
      windowB: { title: windowBTitle },
      stateFile,
      readState: () => readFixtureState(stateFile),
      stop,
    };
  } catch (error) {
    await stop().catch((/** @type {unknown} */ cleanupError) => {
      process.stderr.write(`Fixture cleanup failed: ${String(cleanupError)}\n`);
    });
    throw error;
  }
}

/**
 * Runtime strict equality check without narrowing type predicates.
 * @template T
 * @param {T} actual
 * @param {T} expected
 * @param {string} [message]
 * @returns {void}
 */
export function expectSame(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new assert.AssertionError({
      actual,
      expected,
      operator: "strictEqual",
      stackStartFn: expectSame,
      ...(message === undefined ? {} : { message }),
    });
  }
}

/**
 * Runtime deep strict equality check without narrowing type predicates.
 * @template T
 * @param {T} actual
 * @param {T} expected
 * @param {string} [message]
 * @returns {void}
 */
export function expectDeepSame(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new assert.AssertionError({
      actual,
      expected,
      operator: "deepStrictEqual",
      stackStartFn: expectDeepSame,
      ...(message === undefined ? {} : { message }),
    });
  }
}

/** @param {unknown} value */
export function records(value) {
  assert.ok(isUnknownArray(value) && value.every(isObject));
  return value;
}

/** @param {ReturnType<typeof import("./macuse-utils.mjs").validationSession>} session @param {string} tool @param {Record<string, unknown>} input */
export async function checked(session, tool, input) {
  const result = await session.callTool(tool, input);
  assert.equal(result.isError, false, JSON.stringify(result.details.macuse));
  return result.details.macuse;
}

/** @param {ActuatorFixtureHandle} fixture @param {(state: FixtureState) => boolean} predicate */
export async function waitState(fixture, predicate) {
  const end = Date.now() + 3000;
  let state = await fixture.readState();
  while (!predicate(state) && Date.now() < end) {
    await delay(40);
    state = await fixture.readState();
  }
  assert.ok(predicate(state), JSON.stringify(state));
  return state;
}

/** @param {ActuatorFixtureHandle} fixture */
export async function stopFixture(fixture) {
  await fixture.stop();
  const { pid } = fixture;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `PID ${pid} did not exit`);
}

/**
 * Convenience launcher for the MAC-203 two-window AppKit fixture.
 * @param {Omit<StartActuatorFixtureOptions, "twoWindows" | "statusItemTitle">} [options]
 * @returns {Promise<ActuatorFixtureHandle>}
 */
export async function startTwoWindowFixture(options = {}) {
  return startActuatorFixture({
    ...options,
    twoWindows: true,
  });
}

/** @param {string} title @param {AbortSignal} [signal] */
export function startStatusItemFixture(title, signal) {
  return startActuatorFixture({ statusItemTitle: title, signal });
}
