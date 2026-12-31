import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { Text } from "@earendil-works/pi-tui";
import { NativeClient, NativeRpcError } from "../../lib/native-client.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  assertNotDispatchedRefusal,
  runtimeFixture,
  mac,
  mockSessionResult,
} from "./pi-extension.test-support.mjs";

/** @param {import("node:test").TestContext} t */
function commandFixture(t) {
  const f = runtimeFixture(t);
  const call = t.mock.method(NativeClient.prototype, "call", async () => ({}));
  /** @param {string} name @param {string} [choice] */
  async function run(name, choice, hasUI = true) {
    const command = f.commands.get(name);
    assert.ok(command, name);
    const select = t.mock.fn(
      async (/** @type {string} */ _title, /** @type {string[]} */ _options) => choice,
    );
    const notify = t.mock.fn((/** @type {string} */ message, /** @type {string} */ level) => ({
      message,
      level,
    }));
    await command.handler("", { hasUI, ui: { select, notify } });
    const { message, level } = notify.mock.calls[0]?.result ?? { message: "", level: "" };
    return { select, notify, message, level };
  }
  return { call, run, tools: f.tools };
}

nodeTest("headless commands and cancelled setup leave Macuse idle", mac, async (t) => {
  const { call, run } = commandFixture(t);
  for (const name of ["macuse-setup", "macuse-status", "macuse-stop", "macuse-reset"]) {
    const { notify, select } = await run(name, undefined, false);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(select.mock.callCount(), 0);
  }
  const { notify, select } = await run("macuse-setup");
  assert.deepEqual(select.mock.calls[0]?.arguments[1], [
    "Mac apps",
    "Screenshots and OCR",
    "Chrome",
    "Brave",
    "Safari",
  ]);
  assert.equal(notify.mock.callCount(), 0);
  assert.match((await run("macuse-status")).message, /Macuse is idle/);
  assert.equal(call.mock.callCount(), 0);
});

nodeTest(
  "setup requests only the selected Mac permission and reports the result",
  mac,
  async (t) => {
    const { call, run } = commandFixture(t);
    for (const [choice, flag, granted, permissions, message] of /** @type {const} */ ([
      [
        "Mac apps",
        "promptAccessibility",
        false,
        { accessibility: false, screenCapture: true },
        /System Settings.*Accessibility/,
      ],
      [
        "Mac apps",
        "promptAccessibility",
        true,
        { accessibility: true, screenCapture: false },
        /Accessibility: granted/,
      ],
      [
        "Screenshots and OCR",
        "promptScreenCapture",
        false,
        { accessibility: true, screenCapture: false },
        /Screen & System Audio Recording/,
      ],
      [
        "Screenshots and OCR",
        "promptScreenCapture",
        true,
        { accessibility: false, screenCapture: true },
        /Screen Recording.*granted/,
      ],
    ])) {
      call.mock.mockImplementation(async () => ({ permissions }));
      const notice = await run("macuse-setup", choice);
      assert.match(notice.message, message);
      assert.equal(notice.level, granted ? "info" : "warning");
      if (choice === "Screenshots and OCR" && !granted) {
        assert.match(notice.message, /macuse_reset\(\{ restart: true \}\)/);
      }
      assert.deepEqual(call.mock.calls.at(-1)?.arguments.slice(0, 2), [
        "list",
        { includeWindows: false, includeApps: false, [flag]: true },
      ]);
    }
  },
);

nodeTest("Safari setup separates Automation from the manual JavaScript setting", mac, async (t) => {
  const { call, run } = commandFixture(t);
  const bundleId = "com.apple.Safari";
  for (const noSafari of [
    async () => ({ apps: [], permissions: { automation: [] } }),
    async () => {
      throw new NativeRpcError("target_not_found", "No matching running application.");
    },
  ]) {
    call.mock.mockImplementation(noSafari);
    const notice = await run("macuse-setup", "Safari");
    assert.equal(notice.level, "warning");
    assert.match(notice.message, /Open Safari.*\/macuse-setup/);
    assert.doesNotMatch(notice.message, /granted|System Settings|Show features/);
  }
  for (const [status, label] of /** @type {const} */ ([
    ["denied", "denied"],
    ["not_determined", "awaiting permission"],
    ["unavailable", "unavailable"],
    ["granted", "granted"],
  ])) {
    call.mock.mockImplementation(async () => ({
      permissions: { automation: [{ bundleId, status }] },
    }));
    const notice = await run("macuse-setup", "Safari");
    assert.equal(notice.level, status === "granted" ? "info" : "warning");
    assert.ok(notice.message.includes(`Safari Automation: ${label}`));
    assert.match(notice.message, /Show features for web developers/);
    assert.match(notice.message, /Developer.*Allow JavaScript from Apple Events/);
    assert.match(notice.message, /Accessibility.*\/macuse-setup.*Mac apps/);
    assert.equal(notice.message.includes("System Settings"), status !== "granted");
  }
  for (const status of ["granted", "unavailable"]) {
    const error = { message: "Safari probe timed out." };
    for (const permissions of [
      { automation: [{ bundleId, status, error }] },
      { automation: [{ bundleId, status }], automationError: error },
    ]) {
      call.mock.mockImplementation(async () => ({ permissions }));
      const notice = await run("macuse-setup", "Safari");
      assert.equal(notice.level, "warning");
      assert.match(notice.message, /Safari probe timed out/);
      assert.match(notice.message, /System Settings.*Automation.*Macuse Helper/);
    }
  }
  assert.deepEqual(call.mock.calls[0]?.arguments.slice(0, 2), [
    "list",
    { includeWindows: false, includeApps: false, app: bundleId, promptAutomation: true },
  ]);
});

nodeTest(
  "Chrome and Brave setup provide copyable per-profile steps without starting the helper",
  mac,
  async (t) => {
    const browserFolder = "Library/Application Support/macuse/browser";
    const directory = join(homedir(), browserFolder);
    let moduleSource = `export async function installBrowserHost() { return ${JSON.stringify(directory)}; }`;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return specifier === "../lib/browser-install.mjs"
          ? { url: `data:text/javascript,${encodeURIComponent(moduleSource)}`, shortCircuit: true }
          : next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    const { call, run } = commandFixture(t);
    for (const browser of ["Chrome", "Brave"]) {
      const { message } = await run("macuse-setup", browser);
      assert.match(
        message,
        /https:\/\/chromewebstore\.google\.com\/detail\/macuse\/nbjndgjgnjgibbdkofmeppjoakpfdjhl/,
      );
      assert.match(message, /profile.*Developer mode.*Load unpacked.*Cmd-Shift-G/s);
      assert.match(message, /Macuse → Details → Allow User Scripts/u);
      assert.match(message, /Chrome 138\+; Developer mode on 135–137/u);
      assert.match(message, /Reload.*extension/u);
      // Copying either value from a narrow notification must preserve it on one line.
      const rows = new Set(new Text(message, 1, 0).render(46).map((line) => line.trim()));
      assert.ok(rows.has(`${browser.toLowerCase()}://extensions`));
      assert.ok(rows.has(`~/${browserFolder}`));
    }
    moduleSource =
      'export async function installBrowserHost() { throw new Error("\\u001b[31mCould not write the browser files\\u001b[0m"); }';
    const failed = await run("macuse-setup", "Chrome");
    assert.equal(failed.level, "error");
    assert.equal(failed.message, "Could not write the browser files");
    assert.equal(call.mock.callCount(), 0);
  },
);

nodeTest(
  "Macuse commands describe the connection and disconnect only this session",
  mac,
  async (t) => {
    const { run } = commandFixture(t);
    const stop = t.mock.method(NativeClient.prototype, "stop", async () => undefined);
    t.mock.method(NativeClient.prototype, "status", () => ({
      running: true,
      sharedDaemon: true,
      pid: 123,
      transport: "socket",
      activeRequests: 2,
      signingMode: "release",
      bundlePath: "/fixture/\u001b[31mMacuseHelper.app\u001b[0m",
    }));
    await run("macuse-setup", "Mac apps");
    const { message } = await run("macuse-status");
    assert.match(message, /connected.*shared.*socket.*PID 123.*Active requests: 2/);
    assert.match(message, /Signing: release/);
    assert.match(message, /\/fixture\/MacuseHelper\.app/);
    assert.doesNotMatch(message, /[{}]/);
    assert.match((await run("macuse-stop")).message, /disconnected/);
    assert.equal(stop.mock.callCount(), 1);
    assert.match((await run("macuse-status")).message, /Macuse is idle/);
  },
);

nodeTest(
  "macuse-status reads transport launchError instead of tool result errors",
  mac,
  async (t) => {
    const { call, run, tools } = commandFixture(t);
    const idle = "Macuse is idle. Pi connects to Macuse Helper on first use.";
    assert.equal((await run("macuse-status")).message, idle);
    const observe = tools.get("macuse_observe");
    assert.ok(observe);
    const invalid = await observe.execute("invalid", {}, undefined, undefined, {
      cwd: process.cwd(),
      sessionManager: {},
    });
    assert.equal(invalid.isError, true);
    assert.equal((await run("macuse-status")).message, idle);
    call.mock.mockImplementation(async () => {
      throw new NativeRpcError("focus_required", "Browser tab requires focus.");
    });
    const result = await observe.execute("id", { windowId: 7 }, undefined, undefined, {
      cwd: process.cwd(),
      sessionManager: {},
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error?.["code"], "focus_required");
    assert.equal((await run("macuse-status")).message, idle);
    /** @type {import("../../lib/native-client.mjs").NativeStatus} */
    let native = {
      running: false,
      activeRequests: 0,
      launchError: "Failed to launch \u001b[31mMacuseHelper.app\u001b[0m: missing binary",
    };
    t.mock.method(NativeClient.prototype, "status", () => native);
    const failed = await run("macuse-status");
    assert.match(
      failed.message,
      /Macuse Helper failed to start: Failed to launch MacuseHelper\.app: missing binary/u,
    );
    assert.doesNotMatch(failed.message, /\u001b/u);
    assert.equal(failed.level, "warning");
    native = {
      running: true,
      activeRequests: 0,
      transport: "socket",
      pid: 99,
      launchError: "stale launch error",
    };
    const live = await run("macuse-status");
    assert.match(live.message, /Macuse Helper: connected.*PID 99/u);
    assert.doesNotMatch(live.message, /failed to start/u);
    assert.equal(live.level, "info");
  },
);

nodeTest(
  "idle /macuse-reset notifies without creating a session or starting helper",
  mac,
  async (t) => {
    const { run, call } = commandFixture(t);
    const reset = await run("macuse-reset");
    assert.equal(reset.message, "No snapshots to clear");
    assert.equal(reset.level, "info");
    assert.match((await run("macuse-status")).message, /Macuse is idle/);
    assert.equal(call.mock.callCount(), 0);
  },
);
nodeTest(
  "/macuse-stop invalidates locality on teardown rejection while /macuse-reset preserves locality on failure",
  mac,
  async (t) => {
    const f = runtimeFixture(t);
    const list = f.tools.get("macuse_list");
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const stopCmd = f.commands.get("macuse-stop");
    const resetCmd = f.commands.get("macuse-reset");
    assert.ok(list && observe && act && stopCmd && resetCmd);

    const callTool = t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool) =>
        mockSessionResult(
          tool,
          tool === "macuse_observe" ? { window: { windowId: 7 }, snapshotId: "s1" } : {},
        ),
    );
    const ctx = { cwd: process.cwd() };
    const observed = await observe.execute("obs-1", { windowId: 7 }, undefined, undefined, ctx);
    assert.equal(observed.isError, false);
    const entriesBefore = f.entries.length;

    t.mock.method(MacuseSession.prototype, "reset", async () => {
      throw new Error("\u001b[31mreset transport\nbroke\u001b[0m");
    });
    let failStop = true;
    t.mock.method(MacuseSession.prototype, "stop", async () => {
      if (failStop) {
        throw new Error("\u001b[31mstop transport\nbroke\u001b[0m");
      }
    });

    /** @type {Array<{ message: string, level: string }>} */
    const notices = [];
    const uiCtx = {
      hasUI: true,
      ui: {
        notify: (/** @type {string} */ message, /** @type {string} */ level) => {
          notices.push({ message, level });
        },
      },
    };

    // Failed /macuse-reset notifies without mutating locality or appending a reset entry.
    await resetCmd.handler("", uiCtx);
    assert.deepEqual(notices.at(-1), { message: "reset transport broke", level: "error" });
    assert.equal(f.entries.length, entriesBefore, "failed reset must not append locality entry");
    const stillValidAfterReset = await act.execute(
      "use-s1-after-failed-reset",
      { windowId: 7, snapshotId: "s1", action: { type: "press", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(stillValidAfterReset.isError, false);

    // Failed /macuse-stop notifies sanitized error AND invalidates locality because the old session is gone.
    await stopCmd.handler("", uiCtx);
    assert.deepEqual(notices.at(-1), { message: "stop transport broke", level: "error" });
    const callsBeforeStale = callTool.mock.callCount();
    const staleSnapshot = await act.execute(
      "use-s1-after-failed-stop",
      { windowId: 7, snapshotId: "s1", action: { type: "press", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assertNotDispatchedRefusal(staleSnapshot, "stale_snapshot");
    const staleWindow = await act.execute(
      "use-win7-after-failed-stop",
      { windowId: 7, action: { type: "click", x: 1, y: 1 } },
      undefined,
      undefined,
      ctx,
    );
    assertNotDispatchedRefusal(staleWindow, "stale_snapshot");
    assert.equal(
      callTool.mock.callCount(),
      callsBeforeStale,
      "stale handles after failed /macuse-stop must be refused before callTool",
    );

    // Headless failures must also be caught cleanly without throwing.
    await list.execute("reopen-headless", { includeWindows: false }, undefined, undefined, ctx);
    await resetCmd.handler("", { hasUI: false, ui: {} });
    await stopCmd.handler("", { hasUI: false, ui: {} });

    failStop = false;
  },
);
