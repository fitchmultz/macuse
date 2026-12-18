import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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
export function isFixtureState(value) {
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
export async function readFixtureState(stateFile) {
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
 * @returns {Promise<void>}
 */
function compileFixture(binary) {
  return new Promise((resolve, reject) => {
    const compiler = spawn(
      "/usr/bin/xcrun",
      [
        "swiftc",
        "-warnings-as-errors",
        fileURLToPath(new URL("./fixtures/actuator-app.swift", import.meta.url)),
        "-o",
        binary,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    const timer = setTimeout(() => compiler.kill("SIGKILL"), 60_000);
    compiler.stderr.on("data", (chunk) => {
      if (!Buffer.isBuffer(chunk)) {
        return;
      }
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    compiler.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    compiler.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Fixture compilation failed: ${stderr}`));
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
    const timer = setTimeout(() => reject(new Error("Fixture startup timed out.")), 10_000);
    /**
     * @param {Error} [error]
     */
    const finish = (error) => {
      clearTimeout(timer);
      proc.stdout.removeAllListeners("data");
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };
    proc.once("error", finish);
    proc.once("close", () => finish(new Error(`Fixture exited before ready: ${readStderr()}`)));
    proc.stdout.on("data", (chunk) => {
      if (!Buffer.isBuffer(chunk)) {
        return;
      }
      output += chunk.toString();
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
    });
  });
}

/**
 * Build the Info.plist XML for the disposable app bundle.
 * @param {string} bundleId
 * @returns {string}
 */
function buildInfoPlist(bundleId) {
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
 * @param {() => FixtureProcess | undefined} getChild
 * @param {string} directory
 * @returns {() => Promise<void>}
 */
function createStopper(getChild, directory) {
  /** @type {Promise<void> | undefined} */
  let closing;
  const runStop = async () => {
    const proc = getChild();
    if (proc !== undefined && proc.exitCode === null && proc.signalCode === null) {
      /** @type {Promise<void>} */
      const exited = new Promise((resolve) => {
        const timer = setTimeout(() => proc.kill("SIGKILL"), 1000);
        proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill("SIGTERM");
      });
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  };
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
export async function startActuatorFixture(options = {}) {
  if (process.platform !== "darwin") {
    throw new Error("The actuator fixture requires macOS.");
  }
  const twoWindows = options.twoWindows === true;
  const titlePrefix =
    options.titlePrefix !== undefined && options.titlePrefix !== ""
      ? options.titlePrefix
      : defaultTitlePrefix;
  const app =
    options.bundleId !== undefined && options.bundleId !== ""
      ? options.bundleId
      : `com.macuse.actuator-fixture.${randomUUID()}`;
  const directory = await mkdtemp(join(tmpdir(), "macuse-actuator-fixture-"));
  const stateFile = join(directory, "state.json");
  const contents = join(directory, "ActuatorFixture.app", "Contents");
  const binary = join(contents, "MacOS", "ActuatorFixture");
  /** @type {FixtureProcess | undefined} */
  let child;
  const stop = createStopper(() => child, directory);
  try {
    await mkdir(join(contents, "MacOS"), { recursive: true });
    await writeFile(join(contents, "Info.plist"), buildInfoPlist(app));
    await compileFixture(binary);
    const args = buildLaunchArgs({
      twoWindows,
      paintedBoard: options.paintedBoard === true,
      stateFile,
      bundleId: app,
      titlePrefix,
      statusItemTitle: options.statusItemTitle,
    });
    child = spawn(await realpath(binary), args, { stdio: ["ignore", "pipe", "pipe"] });
    const proc = child;
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      if (!Buffer.isBuffer(chunk)) {
        return;
      }
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    await fixtureReady(proc, () => stderr);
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
    await stop();
    throw error;
  }
}

/**
 * Convenience launcher for the MAC-203 two-window AppKit fixture.
 * @param {{ titlePrefix?: string | undefined, bundleId?: string | undefined, paintedBoard?: boolean | undefined }} [options]
 * @returns {Promise<ActuatorFixtureHandle>}
 */
export async function startTwoWindowFixture(options = {}) {
  return startActuatorFixture({
    twoWindows: true,
    paintedBoard: options.paintedBoard,
    titlePrefix: options.titlePrefix,
    bundleId: options.bundleId,
  });
}

/** @param {string} title */
export function startStatusItemFixture(title) {
  return startActuatorFixture({ statusItemTitle: title });
}
