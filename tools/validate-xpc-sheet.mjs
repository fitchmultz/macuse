import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { helperSwiftArgs, objcBridgeFlags } from "../lib/helper-build.mjs";
import { monitorChild, withCleanup } from "./macuse-utils.mjs";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { MacuseSession } from "../lib/macuse-session.mjs";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const marker = "macuse disposable search";

/** @typedef {{ pid: number, windowId: number, parentWindowId: number }} Sheet */
/** @typedef {(action: Record<string, unknown>) => ReturnType<MacuseSession["callTool"]>} Act */

/** @param {string} raw */
function record(raw) {
  const parsed = /** @type {unknown} */ (JSON.parse(raw));
  assert.ok(isObject(parsed));
  return parsed;
}

/** @param {unknown} value */
function records(value) {
  assert.ok(isUnknownArray(value) && value.every(isObject));
  return value;
}

/** @param {AsyncIterator<string>} lines */
async function receipt(lines) {
  /** @type {PromiseWithResolvers<never>} */
  const timeout = Promise.withResolvers();
  using _timer = setTimeout(
    () => timeout.reject(new Error("Timed out waiting for the XPC sheet fixture.")),
    10_000,
  );
  const result = await Promise.race([lines.next(), timeout.promise]);
  assert.equal(result.done, false, "Fixture exited without a receipt.");
  assert.equal(typeof result.value, "string");
  return record(result.value);
}

/** @param {string} dir */
async function buildFixture(dir) {
  const app = join(dir, "XPCSheetFixture.app");
  const contents = join(app, "Contents");
  const binary = join(contents, "MacOS", "XPCSheetFixture");
  const probe = join(dir, "inspect-xpc-sheet");
  const entitlements = join(dir, "entitlements.plist");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await writeFile(
    join(contents, "Info.plist"),
    `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.fitchmultz.macuse.xpc-sheet-fixture</string>
    <key>CFBundleExecutable</key><string>XPCSheetFixture</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    </dict></plist>`,
  );
  await writeFile(
    entitlements,
    `<plist version="1.0"><dict>
    <key>com.apple.security.app-sandbox</key><true/>
    <key>com.apple.security.files.user-selected.read-only</key><true/>
    </dict></plist>`,
  );
  const native = join(root, "native");
  const sources = (await readdir(native))
    .filter((name) => name.endsWith(".swift") && name !== "Main.swift" && name !== "Daemon.swift")
    .sort();
  await exec("/usr/bin/xcrun", [
    ...helperSwiftArgs,
    ...objcBridgeFlags,
    "-import-objc-header",
    join(native, "ApplicationName.h"),
    ...sources.map((name) => join(native, name)),
    // The fixture owns @main. Use the offline observation stub for Wait.swift.
    join(root, "tools/tests/wait-conditions.swift"),
    join(root, "tools/fixtures/xpc-sheet.swift"),
    "-o",
    probe,
  ]);
  await copyFile(probe, binary);
  await exec("/usr/bin/codesign", ["--force", "--sign", "-", "--entitlements", entitlements, app]);
  return { binary, probe };
}

/** @param {string} probe @param {...(string | number)} args */
async function inspect(probe, ...args) {
  const { stdout } = await exec(probe, ["--inspect", ...args.map(String)]);
  return record(stdout);
}

/** @param {MacuseSession} session @param {string} tool @param {Record<string, unknown>} input */
async function checked(session, tool, input) {
  const result = await session.callTool(tool, input);
  assert.equal(result.isError, false, JSON.stringify(result.details.macuse));
  return result.details.macuse;
}

/** @param {Record<string, unknown>} details @param {Record<string, unknown>} focus */
function assertDesktopFocus(details, { frontmostPid, keyWindowId }) {
  for (const state of [details.focusBefore, details.focusAfter]) {
    assert.ok(isObject(state));
    assert.equal(state.frontmostPid, frontmostPid);
    assert.equal(state.frontmostWindowId, keyWindowId);
  }
}

/** @param {Record<string, unknown>[]} elements */
function panelControls(elements) {
  const search = elements.find(
    ({ identifier, role }) => identifier === "Search" && role === "AXTextField",
  );
  const name = elements.find(
    ({ identifier, role }) => identifier === "name" && role === "AXButton",
  );
  const cancel = elements.find(
    ({ identifier, role }) => identifier === "CancelButton" && role === "AXButton",
  );
  assert.ok(
    search && name && cancel,
    `Expected Search, Name column and Cancel controls: ${JSON.stringify(
      elements.filter(({ role }) =>
        ["AXButton", "AXTextField", "AXSearchField"].includes(String(role)),
      ),
    )}`,
  );
  return { search, name, cancel };
}

/** @param {string} probe @param {Sheet} sheet @param {Record<string, unknown>} focus */
async function inspectBridge(probe, { pid, windowId, parentWindowId }, focus) {
  const live = await inspect(probe, pid, windowId);
  assert.equal(live.frontmostPid, focus.frontmostPid);
  assert.equal(live.keyWindowId, focus.keyWindowId);
  const stack = records(live.windows).filter(({ id }) => id === parentWindowId || id === windowId);
  assert.equal(stack.length, 2);
  assert.ok(
    stack.every(({ layer }) => typeof layer === "number" && layer < 0),
    JSON.stringify(stack),
  );
  const remote = panelControls(records(live.controls));
  const remotePid = remote.name.windowPid;
  assert.ok(typeof remotePid === "number");
  assert.notEqual(remotePid, pid);
  assert.notEqual(remote.name.windowId, windowId);
  assert.equal(remote.name.pid, remotePid, "Name column button must be owned by the XPC process.");
  assert.equal(remote.search.pid, pid, "Search must report the host PID through the AX bridge.");
  assert.equal(remote.search.windowPid, remotePid, "Search's backing window must be remote.");
  assert.ok(
    remote.cancel.pid === remotePid || remote.cancel.windowPid === remotePid,
    "Cancel must be a remote button or backed by the XPC window.",
  );
  assert.equal(remote.name.windowBundleId, "com.apple.appkit.xpc.openAndSavePanelService");
  return stack;
}

/** @param {Act} act @param {ReturnType<typeof panelControls>} controls */
async function assertPointerRefusal(act, controls) {
  for (const action of [
    { type: "click", x: 10, y: 10 },
    { type: "click", ref: controls.search.ref },
    { type: "click", delivery: "background", ref: controls.name.ref },
    { type: "drag", fromX: 10, fromY: 10, toX: 20, toY: 20 },
    { type: "scroll", ref: controls.search.ref, direction: "down" },
  ]) {
    const result = await act(action);
    assert.equal(
      result.isError,
      true,
      `Expected ${JSON.stringify(action)} to refuse: ${JSON.stringify(result.details.macuse)}`,
    );
    const { error, steps } = result.details.macuse;
    assert.ok(isObject(error));
    assert.equal(error.code, "focus_required");
    const [step] = records(steps);
    assert.equal(step?.status, "refused");
    assert.equal(step.dispatched, false);
  }
  console.log("PASS pointer: coordinate and ref click, drag, and scroll refused before dispatch");
}

/** @param {Act} act @param {unknown} ref @param {number} windowId */
async function cancelSheet(act, ref, windowId) {
  const result = await act({ type: "click", ref });
  assert.equal(result.isError, false, JSON.stringify(result.details.macuse));
  const cancel = result.details.macuse;
  const [step] = records(cancel.steps);
  assert.equal(step?.method, "AXPress");
  assert.equal(step.delivery, "background");
  assert.equal(step.dispatched, true);
  if (cancel.focusChanged === true) {
    // Closing the background sheet can clear its app-local AXFocusedWindow without taking desktop focus.
    assert.ok(isObject(cancel.focusBefore) && isObject(cancel.focusAfter));
    assert.equal(cancel.focusBefore.targetFocusedWindowId, windowId);
    assert.equal(cancel.focusAfter.targetFocusedWindowId, null);
    console.log("PASS Cancel focus: only the background app lost its dismissed AX focused window");
  }
}

/**
 * @param {MacuseSession} session
 * @param {Sheet} sheet
 * @param {string} probe
 * @param {Record<string, unknown>} focus
 */
async function validateSheet(session, sheet, probe, focus) {
  const { pid, windowId, parentWindowId } = sheet;
  const target = { pid, windowId };
  const listing = await checked(session, "macuse_list", { pid });
  assert.ok(
    records(listing.windows).some(
      (window) =>
        window.role === "AXSheet" &&
        window.windowId === windowId &&
        window.parentWindowId === parentWindowId,
    ),
  );
  console.log("PASS list: sandboxed NSOpenPanel is an AXSheet with parentWindowId");
  const ready = await checked(session, "macuse_wait", {
    ...target,
    condition: { kind: "element_present", text: "CancelButton" },
    includeAx: false,
  });
  assert.equal(ready.matched, true, JSON.stringify(ready));
  const stack = await inspectBridge(probe, sheet, focus);
  const { snapshotId, elements } = await checked(session, "macuse_observe", target);
  const controls = panelControls(records(elements));
  const nameReady = await checked(session, "macuse_wait", {
    ...target,
    condition: { kind: "element_present", snapshotId, ref: controls.name.ref },
    includeAx: false,
  });
  assert.equal(nameReady.matched, true);
  console.log("PASS observe/wait: Search, remote-PID Name column, and Cancel controls");

  /** @type {Act} */
  const act = async (action) => {
    const result = await session.callTool("macuse_act", {
      ...target,
      snapshotId,
      allowFocus: false,
      action,
    });
    assertDesktopFocus(result.details.macuse, focus);
    if (action.ref !== controls.cancel.ref) {
      assert.equal(
        result.details.macuse.focusChanged,
        false,
        JSON.stringify(result.details.macuse.steps),
      );
    }
    return result;
  };
  await assertPointerRefusal(act, controls);
  const { details, isError } = await act({ type: "type", text: "" });
  assert.equal(isError, true);
  assert.ok(isObject(details.macuse.error));
  assert.equal(details.macuse.error.code, "focus_required");
  console.log("PASS keyboard guard: a background XPC sheet requires frontmost key focus");
  for (const action of [
    { type: "press", ref: controls.name.ref },
    { type: "set_value", ref: controls.search.ref, value: marker },
  ]) {
    const result = await act(action);
    assert.equal(result.isError, false, JSON.stringify(result.details.macuse));
  }
  const readback = await checked(session, "macuse_wait", {
    ...target,
    includeAx: false,
    condition: {
      kind: "element_value",
      snapshotId,
      ref: controls.search.ref,
      value: marker,
    },
  });
  assert.equal(readback.matched, true, JSON.stringify(readback));
  console.log("PASS AX: Name press and Search set_value/ref wait succeeded without focus changes");
  const after = records((await inspect(probe, pid, windowId)).windows).filter(
    ({ id }) => id === parentWindowId || id === windowId,
  );
  assert.deepEqual(after, stack, "Fixture windows changed level or order before Cancel.");
  await cancelSheet(act, controls.cancel.ref, windowId);
}

assert.equal(process.platform, "darwin", "This live validation requires macOS.");
const dir = await mkdtemp(join(tmpdir(), "macuse-xpc-sheet-"));
await withCleanup(
  async () => {
    const session = new MacuseSession();
    await withCleanup(
      async () => {
        const { binary, probe } = await buildFixture(dir);
        const focus = await inspect(probe);
        assert.equal(typeof focus.frontmostPid, "number");
        assert.equal(
          typeof focus.keyWindowId,
          "number",
          "Keep a regular app window key for validation.",
        );
        const { permissions } = await checked(session, "macuse_list", { includeWindows: false });
        assert.ok(
          isObject(permissions) && permissions.accessibility === true,
          "Grant MacuseHelper Accessibility.",
        );

        const fixture = spawn(binary, [], { stdio: ["ignore", "pipe", "inherit"] });
        const child = monitorChild(fixture);
        const lines = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
        await withCleanup(async () => {
          const { pid, parentWindowId } = await receipt(lines);
          assert.ok(typeof pid === "number");
          assert.equal(pid, fixture.pid);
          assert.ok(typeof parentWindowId === "number");
          const { matched, observation } = await checked(session, "macuse_wait", {
            pid,
            windowId: parentWindowId,
            condition: { kind: "window_present", role: "AXSheet" },
            includeAx: false,
          });
          assert.equal(matched, true);
          assert.ok(isObject(observation) && isObject(observation.window));
          const { windowId } = observation.window;
          assert.ok(typeof windowId === "number");
          await validateSheet(session, { pid, windowId, parentWindowId }, probe, focus);
          assert.deepEqual(await receipt(lines), {
            cancelled: true,
            activations: 0,
            becameKey: 0,
            fixtureActive: false,
          });
          const absent = await checked(session, "macuse_wait", {
            pid,
            windowId: parentWindowId,
            condition: { kind: "window_absent", role: "AXSheet" },
            includeAx: false,
          });
          assert.equal(absent.matched, true);
          console.log(
            "PASS Cancel: auto click used background AXPress and dismissed the XPC sheet",
          );
        }, child.stop);
        assert.deepEqual(await inspect(probe), focus);
        console.log("PASS focus: frontmost app and key window unchanged; fixture stayed behind");
      },
      () => session.stop(),
    );
  },
  () => rm(dir, { recursive: true, force: true }),
);
