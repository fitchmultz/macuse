import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { writeAtomicFile, writeExclusiveFileSync } from "../../lib/atomic-write.mjs";
import {
  createRuntimeTargets,
  isLocalExecutionEnv,
  resolveHostId,
  targetMetadata,
} from "../../lib/host-locality.mjs";

nodeTest("isLocalExecutionEnv rejects null and non-object inputs safely", () => {
  assert.equal(isLocalExecutionEnv(undefined), false);
  for (const invalid of [null, "node:local", [], 42]) {
    assert.equal(Reflect.apply(isLocalExecutionEnv, undefined, [invalid]), false);
  }
  assert.equal(isLocalExecutionEnv({ id: "node:local" }), true);
  assert.equal(isLocalExecutionEnv({ id: "node:local", os: "darwin", arch: "arm64" }), true);
  assert.equal(isLocalExecutionEnv({ id: "node:local", os: "linux", arch: "arm64" }), false);
});

nodeTest("persistentHostId unlinks its temporary file if writeFileSync throws", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mu-host-id-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = new URL("../../lib/host-locality.mjs?write-fail", import.meta.url).href;
  const atomicWriteUrl = new URL("../../lib/atomic-write.mjs?write-fail", import.meta.url).href;
  const fsStubUrl = `data:text/javascript,${encodeURIComponent(
    `import * as fs from "node:fs";
     export * from "node:fs";
     export function writeFileSync(path, data, options) {
       fs.writeFileSync(path, "", options);
       const err = new Error("ENOSPC: no space left on device");
       err.code = "ENOSPC";
       throw err;
     }`,
  )}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url && specifier === "./atomic-write.mjs") {
        return { url: atomicWriteUrl, shortCircuit: true };
      }
      if (context.parentURL === atomicWriteUrl && specifier === "node:fs") {
        return { url: fsStubUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  /** @returns {Promise<typeof import("../../lib/host-locality.mjs")>} */
  const load = () => import(url);
  const mod = await load().finally(() => hooks.deregister());
  const id = mod.resolveHostId({ stateDir: dir });
  assert.match(id, /^[a-f0-9]{16}$/u);
  assert.deepEqual(await readdir(dir), []);
  // Regular persistence still works normally on the real module.
  const persisted = resolveHostId({ stateDir: dir });
  assert.match(persisted, /^[a-f0-9]{16}$/u);
  assert.deepEqual(await readdir(dir), ["host-id"]);
});

nodeTest(
  "writeAtomicFile and writeExclusiveFileSync succeed in an unlistable mode 0o300 directory",
  async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root bypasses directory mode 0o300");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "mu-atomic-300-"));
    const unlistable = join(dir, "unlistable");
    await mkdir(unlistable, { mode: 0o300 });
    await chmod(unlistable, 0o300);
    t.after(async () => {
      await chmod(unlistable, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    });
    try {
      const atomicPath = join(unlistable, "atomic.txt");
      await writeAtomicFile(atomicPath, "atomic-payload");
      assert.equal(await readFile(atomicPath, "utf8"), "atomic-payload");

      const exclusivePath = join(unlistable, "exclusive.txt");
      assert.equal(writeExclusiveFileSync(exclusivePath, "exclusive-payload"), true);
      assert.equal(writeExclusiveFileSync(exclusivePath, "ignored-payload"), false);
      assert.equal(await readFile(exclusivePath, "utf8"), "exclusive-payload");
    } finally {
      await chmod(unlistable, 0o700);
    }
  },
);

nodeTest(
  "checkCall ignores explicit undefined keys on selectors so verification cannot be bypassed",
  () => {
    const tracker = createRuntimeTargets("restarted");
    tracker.recordResult({
      tool: "macuse_list",
      windows: [{ windowId: 42, pid: 100 }],
      browsers: [{ browserId: "profile", tabs: [{ tabId: "t1" }] }],
    });
    // Unobserved window 42 must still be refused even when action carries windowId: undefined.
    const nativeBypass = tracker.checkCall("macuse_act", {
      windowId: 42,
      action: { type: "click", x: 1, y: 2, windowId: undefined },
    });
    assert.ok("code" in nativeBypass);
    assert.equal(nativeBypass.code, "stale_snapshot");

    // Drag without toWindowId generates a synthetic selector with windowId: undefined; must still require observation.
    const dragBypass = tracker.checkCall("macuse_act", {
      windowId: 42,
      action: { type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
    });
    assert.ok("code" in dragBypass);
    assert.equal(dragBypass.code, "stale_snapshot");

    // Unread tab must still be refused even when action carries tabId: undefined or browserId: undefined.
    const pageBypass = tracker.checkCall("macuse_act", {
      browserId: "profile",
      tabId: "t1",
      action: { type: "page_click", target: { ref: "p1" }, tabId: undefined },
    });
    assert.ok("code" in pageBypass);
    assert.equal(pageBypass.code, "stale_snapshot");

    // After genuine observation / page_read, mutations succeed.
    tracker.recordResult({ tool: "macuse_observe", window: { windowId: 42, pid: 100 } });
    tracker.recordResult({
      tool: "macuse_act",
      browserId: "profile",
      tabId: "t1",
      steps: [{ type: "page_read", status: "ok" }],
    });
    assert.ok(
      "args" in
        tracker.checkCall("macuse_act", {
          windowId: 42,
          action: { type: "click", x: 1, y: 2, windowId: undefined },
        }),
    );
    assert.ok(
      "args" in
        tracker.checkCall("macuse_act", {
          windowId: 42,
          action: { type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } },
        }),
    );
    assert.ok(
      "args" in
        tracker.checkCall("macuse_act", {
          browserId: "profile",
          tabId: "t1",
          action: { type: "page_click", target: { ref: "p1" }, tabId: undefined },
        }),
    );
  },
);

nodeTest(
  "recordPages preserves input < result < requested[index] < step precedence and ignores null route fields",
  () => {
    const tracker = createRuntimeTargets("restarted");
    const pageRead = { type: "page_read", status: "ok" };
    const pageClick = { type: "page_click", target: { ref: "p1" } };

    // Verify Safari tabs 1 and 2 in window 7.
    tracker.recordResult({
      tool: "macuse_list",
      windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }, { index: 2 }] } }],
    });
    tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
    for (const tabIndex of [1, 2]) {
      tracker.recordResult({
        tool: "macuse_act",
        windowId: 7,
        tabId: null,
        tabIndex,
        steps: [pageRead],
      });
    }
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: pageClick }),
    );
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: pageClick }),
    );

    // Per-step requested[index].tabIndex (2) must beat result.tabIndex (1), and result.tabId: null must not hide tabIndex.
    tracker.recordResult(
      {
        tool: "macuse_act",
        windowId: 7,
        tabId: null,
        tabIndex: 1,
        steps: [{ type: "page_close", status: "ok", tabIndex: null }],
      },
      { windowId: 7, actions: [{ type: "page_close", tabIndex: 2 }] },
    );
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: pageClick }),
    );
    assert.ok(
      "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: pageRead }),
    );

    // step route fields override requested[index], and null tabId on a browser result does not verify a bogus null tab.
    tracker.recordResult(
      {
        tool: "macuse_act",
        browserId: "profile",
        tabId: null,
        steps: [{ type: "page_open", status: "ok", tabId: "step-tab" }],
      },
      { browserId: "profile", actions: [{ type: "page_open", tabId: "req-tab" }] },
    );
    assert.ok(
      "args" in
        tracker.checkCall("macuse_act", {
          browserId: "profile",
          tabId: "step-tab",
          action: pageClick,
        }),
    );
    assert.ok(
      "code" in
        tracker.checkCall("macuse_act", {
          browserId: "profile",
          tabId: "req-tab",
          action: pageClick,
        }),
    );
  },
);

nodeTest("filtered macuse_list never overwrites or clears singleBrowser pinning", () => {
  const tracker = createRuntimeTargets("restarted");
  const open = { type: "page_open", url: "https://example.org/" };

  // Two browsers present -> singleBrowser is undefined.
  tracker.recordResult({
    tool: "macuse_list",
    browsers: [
      { browserId: "chrome", tabs: [{ tabId: "c1" }] },
      { browserId: "brave", tabs: [{ tabId: "b1" }] },
    ],
  });
  // A filtered list returning only 1 browser must NOT set singleBrowser = "chrome".
  tracker.recordResult(
    {
      tool: "macuse_list",
      browsers: [{ browserId: "chrome", tabs: [{ tabId: "c1" }] }],
    },
    { query: "github" },
  );
  const checkMulti = tracker.checkCall("macuse_act", { action: open });
  assert.ok("args" in checkMulti);
  assert.equal("browserId" in checkMulti.args, false);

  // Unfiltered list with 1 browser sets singleBrowser = "chrome".
  tracker.recordResult({
    tool: "macuse_list",
    browsers: [{ browserId: "chrome", tabs: [{ tabId: "c1" }] }],
  });
  // Filtered list with 0 matching browsers (via result.filtered: true) must NOT wipe singleBrowser.
  tracker.recordResult({
    tool: "macuse_list",
    filtered: true,
    browsers: [],
  });
  const checkSingle = tracker.checkCall("macuse_act", { action: open });
  assert.ok("args" in checkSingle);
  assert.equal(/** @type {Record<string, unknown>} */ (checkSingle.args)["browserId"], "chrome");
});

nodeTest(
  "app- and pid-scoped lists do not infer singleBrowser (live or replay) and partial results invalidate stale pins",
  () => {
    const open = { type: "page_open", url: "https://example.org/" };
    const pageRead = { type: "page_read", status: "ok" };
    const pageClick = { type: "page_click", target: { ref: "p1" } };

    // Live app-scoped list without query must not infer singleBrowser = "chrome".
    const liveTracker = createRuntimeTargets("restarted");
    liveTracker.recordResult(
      {
        tool: "macuse_list",
        browsers: [{ browserId: "chrome", tabs: [{ tabId: "c1" }] }],
      },
      { app: "Chrome", includeBrowserTabs: true },
    );
    const liveCheck = liveTracker.checkCall("macuse_act", { action: open });
    assert.ok("args" in liveCheck);
    assert.equal("browserId" in liveCheck.args, false);

    // Per-window Safari tab reconciliation still runs for app-scoped lists (filtered remains false).
    liveTracker.recordResult({
      tool: "macuse_list",
      windows: [
        {
          windowId: 7,
          pid: 100,
          browser: { tabs: [{ index: 1 }, { index: 2 }], truncated: false },
        },
      ],
    });
    liveTracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
    liveTracker.recordResult({ tool: "macuse_act", windowId: 7, tabIndex: 2, steps: [pageRead] });
    assert.ok(
      "args" in
        liveTracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: pageClick }),
    );
    liveTracker.recordResult(
      {
        tool: "macuse_list",
        windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } }],
      },
      { app: "Safari", includeBrowserTabs: true },
    );
    assert.ok(
      "code" in liveTracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: pageRead }),
    );

    // Replay using targetMetadata preserves browserFiltered without setting filtered.
    for (const request of [
      { app: "Chrome", includeBrowserTabs: true },
      { pid: 4242, includeBrowserTabs: true },
    ]) {
      const baseResult = {
        tool: "macuse_list",
        browsers: [{ browserId: "chrome", tabs: [{ tabId: "c1" }] }],
      };
      const meta = targetMetadata(baseResult, request);
      assert.equal(meta["browserFiltered"], true);
      assert.equal(meta["filtered"], undefined);
      const replayTracker = createRuntimeTargets("restarted");
      replayTracker.recordResult({ ...baseResult, ...meta });
      const replayCheck = replayTracker.checkCall("macuse_act", { action: open });
      assert.ok("args" in replayCheck);
      assert.equal("browserId" in replayCheck.args, false);
    }

    // Partial result revealing a different browser invalidates an existing singleBrowser pin.
    const pinTracker = createRuntimeTargets("restarted");
    pinTracker.recordResult({
      tool: "macuse_list",
      browsers: [{ browserId: "chrome", tabs: [{ tabId: "c1" }] }],
    });
    const beforePin = pinTracker.checkCall("macuse_act", { action: open });
    assert.ok("args" in beforePin);
    assert.equal(/** @type {Record<string, unknown>} */ (beforePin.args)["browserId"], "chrome");

    pinTracker.recordResult(
      {
        tool: "macuse_list",
        browsers: [{ browserId: "brave", tabs: [{ tabId: "b1" }] }],
      },
      { app: "Brave", includeBrowserTabs: true },
    );
    const afterPin = pinTracker.checkCall("macuse_act", { action: open });
    assert.ok("args" in afterPin);
    assert.equal("browserId" in afterPin.args, false);
  },
);
