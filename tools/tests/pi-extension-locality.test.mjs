import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { createRuntimeTargets } from "../../lib/host-locality.mjs";
import { NativeClient } from "../../lib/native-client.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  assertNotDispatchedRefusal,
  extensionFixture,
  mac,
  mockSessionResult,
} from "./pi-extension.test-support.mjs";
import { png } from "./pi-png.test-support.mjs";
import { isRecord, pick } from "./pi-test-values.test-support.mjs";

nodeTest(
  "resolveExecutionCwd uses ctx.executionCwd on Fitch Pi and falls back to ctx.cwd on Vanilla Pi",
  mac,
  async (t) => {
    const launchDir = await mkdtemp(join(tmpdir(), "macuse-pi-exec-cwd-"));
    t.after(() => rm(launchDir, { recursive: true, force: true }));
    const activeDir = join(launchDir, "fitch-active");
    await mkdir(activeDir);
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const observe = f.tools.get("macuse_observe");
    assert.ok(observe);
    const data = png(1, 1);
    t.mock.method(NativeClient.prototype, "call", async () => ({
      screenshot: { mimeType: "image/png", base64: data, width: 1, height: 1 },
    }));

    // No pi-change-working-dir listener: Fitch Pi supplies ctx.executionCwd.
    const fitchResult = await observe.execute(
      "fitch-cwd",
      { windowId: 7, screenshot: true, saveImagePath: "fitch.png" },
      undefined,
      undefined,
      { cwd: launchDir, executionCwd: activeDir },
    );
    assert.equal(fitchResult.isError, false);
    assert.deepEqual(await readFile(join(activeDir, "fitch.png")), Buffer.from(data, "base64"));

    // Vanilla Pi omits ctx.executionCwd and falls back cleanly to ctx.cwd.
    const vanillaResult = await observe.execute(
      "vanilla-cwd",
      { windowId: 7, screenshot: true, saveImagePath: "vanilla.png" },
      undefined,
      undefined,
      { cwd: launchDir },
    );
    assert.equal(vanillaResult.isError, false);
    assert.deepEqual(await readFile(join(launchDir, "vanilla.png")), Buffer.from(data, "base64"));

    // Invalid ctx.executionCwd also falls back to ctx.cwd rather than using a relative path.
    const fallbackResult = await observe.execute(
      "invalid-exec-cwd",
      { windowId: 7, screenshot: true, saveImagePath: "fallback.png" },
      undefined,
      undefined,
      { cwd: launchDir, executionCwd: "relative/dir" },
    );
    assert.equal(fallbackResult.isError, false);
    assert.deepEqual(await readFile(join(launchDir, "fallback.png")), Buffer.from(data, "base64"));
  },
);

for (const moved of [true, false]) {
  nodeTest(
    `Pi ${moved ? "Mac move" : "same-Mac restart"} requires fresh reads before mutating recycled targets`,
    mac,
    async (t) => {
      const code = moved ? "wrong_host" : "stale_snapshot";
      const previousHost = process.env["MACUSE_HOST_ID"];
      process.env["MACUSE_HOST_ID"] = "mac-a";
      t.after(() => {
        if (previousHost === undefined) {
          delete process.env["MACUSE_HOST_ID"];
        } else {
          process.env["MACUSE_HOST_ID"] = previousHost;
        }
      });
      const source = extensionFixture();
      t.after(async () => {
        await source.handlers.get("session_shutdown")?.();
      });
      const window = { windowId: 42, pid: 400 };
      const tab = { browserId: "profile", tabId: "7" };
      const safari = { windowId: 90, tabIndex: 1 };
      const display = { displayId: 10 };
      const browsers = [{ browserId: "profile", tabs: [{ tabId: "7" }] }];
      let appName = "Notes";
      let minted = 0;
      const calls = t.mock.method(
        MacuseSession.prototype,
        "callTool",
        async (/** @type {string} */ tool, /** @type {unknown} */ args) => {
          assert.ok(isRecord(args));
          if (tool === "macuse_list") {
            return mockSessionResult(
              tool,
              args["includeWindows"] === false
                ? { browsers, apps: [{ pid: 400 }] }
                : {
                    windows: [
                      { ...window, appName },
                      { windowId: 90, browser: { tabs: [{ index: 1 }] } },
                    ],
                    displays: [display],
                    browsers,
                  },
            );
          }
          if (tool === "macuse_observe") {
            if (args["displayId"] !== undefined) {
              return mockSessionResult(tool, { screenshot: { width: 100 } });
            }
            return mockSessionResult(tool, {
              window: { ...window, appName },
              snapshotId: `s${++minted}`,
            });
          }
          if (pick(args, "action", "type") === "page_read") {
            return mockSessionResult(tool, {
              ...(args["windowId"] === undefined ? tab : safari),
              steps: [{ type: "page_read", status: "ok" }],
            });
          }
          return mockSessionResult(tool);
        },
      );
      const ctx = { cwd: process.cwd() };
      const prior = source.tools.get("macuse_observe");
      const oldList = source.tools.get("macuse_list");
      assert.ok(prior && oldList);
      const old = await prior.execute("old", window, undefined, undefined, ctx);
      await oldList.execute("nested", { includeBrowserTabs: true }, undefined, undefined, ctx);
      const marker = source.entries.at(-1);
      assert.equal(marker?.customType, "macuse.locality");
      assert.deepEqual(marker.data, {
        tool: "macuse_list",
        hostId: "mac-a",
        runtimeId: old.details.macuse["runtimeId"],
        toolCallId: "nested",
        isError: false,
        windows: [window, { windowId: 90, browser: { tabs: [{ index: 1 }] } }],
        displays: [display],
        browsers,
      });
      // A nested codemode call has no independent toolResult.
      const history = moved
        ? [marker]
        : [
            {
              type: "message",
              message: {
                role: "toolResult",
                toolName: "macuse_observe",
                isError: false,
                details: old.details,
              },
            },
          ];
      appName = "Calculator";
      process.env["MACUSE_HOST_ID"] = moved ? "mac-b" : "mac-a";
      const f = extensionFixture();
      t.after(async () => {
        await f.handlers.get("session_shutdown")?.();
      });
      const start = f.handlers.get("session_start");
      const tree = f.handlers.get("session_tree");
      assert.ok(start && tree);
      /** @type {unknown[]} */
      const branch = [...history];
      const session = { sessionManager: { getBranch: () => branch } };
      await start({ reason: "resume" }, session);
      let id = 0;
      /** @param {string} name @param {Record<string,unknown>} args @param {"wrong_host" | "stale_snapshot"} [error] */
      const call = async (name, args, error) => {
        const tool = f.tools.get(name);
        assert.ok(tool);
        const count = calls.mock.callCount();
        const toolCallId = String(++id);
        const result = await tool.execute(toolCallId, args, undefined, undefined, ctx);
        branch.push(...f.entries.splice(0));
        if (!moved && name !== "macuse_reset") {
          branch.push({
            type: "message",
            message: {
              role: "toolResult",
              toolName: name,
              toolCallId,
              isError: result.isError,
              details: result.details,
            },
          });
        }
        if (error !== undefined) {
          assertNotDispatchedRefusal(result, error);
          assert.equal(calls.mock.callCount(), count);
        } else {
          assert.equal(
            result.isError,
            false,
            JSON.stringify({ name, args, error: result.structuredContent.error }),
          );
          assert.equal(calls.mock.callCount(), count + 1);
        }
      };
      /** @param {Record<string,unknown>} args @param {"wrong_host" | "stale_snapshot"} [error] */
      const act = (args, error) => call("macuse_act", args, error);
      const action = { type: "click", x: 10, y: 20 };
      const read = { type: "page_read" };
      const click = { type: "page_click", target: { ref: "p1" } };
      const targets = [{ windowId: 42 }, { pid: 400 }, display];
      for (const target of targets) {
        await call("macuse_observe", target, code);
        await act({ ...target, action }, code);
      }
      for (const target of [tab, safari]) {
        await act({ ...target, action: read }, code);
      }
      await act({ snapshotId: "s1", action }, "stale_snapshot");
      await call("macuse_list", { includeWindows: false, includeBrowserTabs: true });
      for (const target of targets) {
        await call("macuse_observe", target, code);
      }
      await call("macuse_list", { includeBrowserTabs: true, includeDisplays: true });
      await call("macuse_wait", { windowId: 42, condition: { kind: "window_present" } });
      for (const target of targets) {
        await act({ ...target, action }, code);
      }
      await act({ windowId: 42, action: { type: "read_text", ref: "e1" } });
      for (const target of [tab, safari]) {
        await act({ ...target, action: click }, code);
        await act({ ...target, action: read });
        await act({ ...target, action: click });
      }
      for (const target of targets) {
        await call("macuse_observe", target);
        await act({ ...target, action });
      }
      await act({ windowId: 777, action }, code);
      await act({ snapshotId: "s1", action }, "stale_snapshot");
      await tree({}, session);
      await act({ windowId: 42, snapshotId: "s2", action }, "stale_snapshot");
      await act({ ...tab, action: click }, code);
      await act({ ...safari, action: click }, code);
      await call("macuse_list", { includeBrowserTabs: true, includeDisplays: true });
      await call("macuse_observe", { windowId: 42 });
      const postTreeSnapshot = `s${minted}`;
      await act({ windowId: 42, snapshotId: postTreeSnapshot, action });
      await call("macuse_reset", {});
      await act({ snapshotId: postTreeSnapshot, action }, "stale_snapshot");
    },
  );
}

nodeTest("Pi bounds live AX snapshots even without a previous runtime", mac, async (t) => {
  const f = extensionFixture();
  t.after(async () => {
    await f.handlers.get("session_shutdown")?.();
  });
  let minted = 0;
  t.mock.method(MacuseSession.prototype, "callTool", async (/** @type {string} */ tool) =>
    mockSessionResult(tool, tool === "macuse_observe" ? { snapshotId: `s${++minted}` } : {}),
  );
  const ctx = { cwd: process.cwd() };
  const observe = f.tools.get("macuse_observe");
  const act = f.tools.get("macuse_act");
  assert.ok(observe && act);
  /** @type {unknown[]} */
  const branch = [];
  for (let i = 0; i < 65; i += 1) {
    const result = await observe.execute(String(i), { windowId: 42 }, undefined, undefined, ctx);
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: observe.name,
        details: result.details,
        isError: false,
      },
    });
  }
  /** @param {string} snapshotId */
  const click = (snapshotId) =>
    act.execute(
      snapshotId,
      { snapshotId, action: { type: "click", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
  assertNotDispatchedRefusal(await click("s1"), "stale_snapshot");
  assert.equal((await click("s2")).isError, false);
  assert.equal((await click("s65")).isError, false);
  t.mock.method(MacuseSession.prototype, "reset", async () =>
    mockSessionResult("macuse_reset", { cleared: 64 }),
  );
  await f.commands.get("macuse-reset")?.handler("", ctx);
  const tree = f.handlers.get("session_tree");
  assert.ok(tree);
  await tree({}, { sessionManager: { getBranch: () => [...branch, ...f.entries] } });
  assertNotDispatchedRefusal(await click("s65"), "stale_snapshot");
});

nodeTest(
  "same-host restart rejects stale snapshots and accepts fresh wait, act, and observe snapshots",
  mac,
  async (t) => {
    const previousHostId = process.env["MACUSE_HOST_ID"];
    process.env["MACUSE_HOST_ID"] = "mac-host-same";
    t.after(() => {
      if (previousHostId === undefined) {
        delete process.env["MACUSE_HOST_ID"];
      } else {
        process.env["MACUSE_HOST_ID"] = previousHostId;
      }
    });

    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(observe && act && sessionStart);

    const restartedBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: {
            macuse: {
              hostId: "mac-host-same",
              runtimeId: "old-runtime",
              snapshotId: "snap-old",
            },
          },
        },
      },
    ];
    await sessionStart(
      { type: "session_start", reason: "resume" },
      { sessionManager: { getBranch: () => restartedBranch } },
    );

    const list = f.tools.get("macuse_list");
    const wait = f.tools.get("macuse_wait");
    assert.ok(list && wait);
    const window = { windowId: 7 };
    const calls = t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          return mockSessionResult(tool, { windows: [window] });
        }
        if (tool === "macuse_wait") {
          return mockSessionResult(tool, {
            matched: true,
            observation: { window, snapshotId: "snap-wait" },
          });
        }
        if (tool === "macuse_act" && isRecord(input) && input["observeAfter"] === true) {
          return mockSessionResult(tool, { observationAfter: { window, snapshotId: "snap-act" } });
        }
        return mockSessionResult(
          tool,
          tool === "macuse_observe" ? { window, snapshotId: "snap-fresh" } : {},
        );
      },
    );

    const ctx = { cwd: process.cwd() };
    const refused = await act.execute(
      "stale-snap",
      { snapshotId: "snap-old", action: { type: "click", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assertNotDispatchedRefusal(refused, "stale_snapshot");
    assertNotDispatchedRefusal(
      await observe.execute("old-window", window, undefined, undefined, ctx),
      "stale_snapshot",
    );
    assert.equal(calls.mock.callCount(), 0);
    const listed = await list.execute("list", {}, undefined, undefined, ctx);
    assert.equal(listed.isError, false);
    const waited = await wait.execute(
      "wait",
      { ...window, condition: { kind: "window_present" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(waited.isError, false);
    for (const snapshotId of ["snap-wait", "snap-act"]) {
      /** @type {import("../../lib/macuse-session.mjs").MacuseResult} */
      const result = await act.execute(
        snapshotId,
        {
          snapshotId,
          action: { type: "click", ref: "e1" },
          observeAfter: snapshotId === "snap-wait",
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.isError, false, snapshotId);
    }
    assert.equal(calls.mock.callCount(), 4);

    const observed = await observe.execute(
      "fresh-observe",
      { windowId: 7 },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(observed.isError, false);
    assert.equal(calls.mock.callCount(), 5);

    const allowed = await act.execute(
      "fresh-snap",
      { snapshotId: "snap-fresh", action: { type: "click", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(allowed.isError, false);
    assert.equal(calls.mock.callCount(), 6);
  },
);

nodeTest(
  "filtered macuse_list preserves valid tabs live and across Pi branch replay",
  mac,
  async (t) => {
    const previous = process.env["MACUSE_HOST_ID"];
    t.after(() => {
      if (previous === undefined) {
        delete process.env["MACUSE_HOST_ID"];
      } else {
        process.env["MACUSE_HOST_ID"] = previous;
      }
    });
    process.env["MACUSE_HOST_ID"] = "mac-filter-host";
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const list = f.tools.get("macuse_list");
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(list && observe && act && sessionStart);

    const priorBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: { macuse: { hostId: "mac-filter-host", runtimeId: "old-runtime" } },
        },
      },
    ];
    await sessionStart(
      { type: "session_start", reason: "resume" },
      { sessionManager: { getBranch: () => priorBranch } },
    );

    const fullTabs = [{ index: 1 }, { index: 2 }, { tabId: "t1" }];
    let unfilteredSubset = false;
    t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          const filtered = isRecord(input) && typeof input["query"] === "string";
          const tabs = filtered || unfilteredSubset ? [{ index: 1 }] : fullTabs;
          return mockSessionResult(tool, {
            windows: [{ windowId: 7, pid: 100, browser: { tabs, truncated: false } }],
          });
        }
        if (tool === "macuse_observe") {
          return mockSessionResult(tool, { window: { windowId: 7, pid: 100 } });
        }
        const actions = isRecord(input) && Array.isArray(input["actions"]) ? input["actions"] : [];
        const single = isRecord(input) && isRecord(input["action"]) ? [input["action"]] : actions;
        return mockSessionResult(tool, {
          windowId: 7,
          ...(isRecord(input) && typeof input["tabIndex"] === "number"
            ? { tabIndex: input["tabIndex"] }
            : {}),
          ...(isRecord(input) && typeof input["tabId"] === "string"
            ? { tabId: input["tabId"] }
            : {}),
          steps: single.map((step) => ({
            type: isRecord(step) ? step["type"] : "page_read",
            status: "ok",
          })),
        });
      },
    );

    const ctx = { cwd: process.cwd() };
    /** @type {Record<string, unknown>[]} */
    const recordedDetails = [];
    /** @type {Record<string, unknown>[]} */
    const recordedLocality = [];
    /** @param {string} id @param {string} name @param {Record<string, unknown>} args */
    const run = async (id, name, args) => {
      const tool = f.tools.get(name);
      assert.ok(tool);
      const result = await tool.execute(id, args, undefined, undefined, ctx);
      assert.equal(result.isError, false, `${name}:${id}`);
      const marker = f.entries.pop();
      assert.ok(marker && isRecord(marker.data));
      recordedLocality.push(marker.data);
      recordedDetails.push(result.details.macuse);
      return result;
    };

    await run("list-full", "macuse_list", { includeBrowserTabs: true });
    await run("obs", "macuse_observe", { windowId: 7 });
    await run("read-1", "macuse_act", { windowId: 7, tabIndex: 1, action: { type: "page_read" } });
    await run("read-2", "macuse_act", { windowId: 7, tabIndex: 2, action: { type: "page_read" } });
    await run("read-t1", "macuse_act", { windowId: 7, tabId: "t1", action: { type: "page_read" } });
    const filteredResult = await run("list-filtered", "macuse_list", {
      includeBrowserTabs: true,
      query: "example",
    });
    assert.equal(filteredResult.details.macuse["filtered"], true);
    assert.equal(recordedLocality.at(-1)?.["filtered"], true);

    const click = { type: "page_click", target: { ref: "p1" } };
    const targets = [{ tabIndex: 1 }, { tabIndex: 2 }, { tabId: "t1" }];
    // Valid tabs survive live filtered macuse_list.
    for (const target of targets) {
      const res = await act.execute(
        `live-${JSON.stringify(target)}`,
        { windowId: 7, ...target, action: click },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.isError, false, `live:${JSON.stringify(target)}`);
    }

    // Replaying persisted toolResult details or compact macuse.locality markers without request args preserves valid tabs.
    for (const [label, records] of /** @type {const} */ ([
      ["details", recordedDetails],
      ["locality", recordedLocality],
    ])) {
      const tracker = createRuntimeTargets("restarted");
      for (const record of records) {
        tracker.recordResult(record);
      }
      for (const target of targets) {
        assert.ok(
          "args" in tracker.checkCall("macuse_act", { windowId: 7, ...target, action: click }),
          `${label}:${JSON.stringify(target)}`,
        );
      }
    }

    // An unfiltered list with truncated:false still reconciles missing tabs on replay.
    unfilteredSubset = true;
    await run("list-unfiltered", "macuse_list", { includeBrowserTabs: true });
    for (const records of [recordedDetails, recordedLocality]) {
      const tracker = createRuntimeTargets("restarted");
      for (const record of records) {
        tracker.recordResult(record);
      }
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: click }),
      );
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t1", action: click }),
      );
    }
  },
);

nodeTest(
  "failed non-dispatched close steps preserve open tabs on branch replay while unknown_outcome invalidates them",
  mac,
  async (t) => {
    const previousHost = process.env["MACUSE_HOST_ID"];
    process.env["MACUSE_HOST_ID"] = "mac-close-replay";
    t.after(() => {
      if (previousHost === undefined) {
        delete process.env["MACUSE_HOST_ID"];
      } else {
        process.env["MACUSE_HOST_ID"] = previousHost;
      }
    });
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(act && sessionStart);

    /** @type {unknown[]} */
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: { macuse: { hostId: "mac-close-replay", runtimeId: "old-runtime" } },
        },
      },
    ];
    const branchCtx = { sessionManager: { getBranch: () => branch } };
    await sessionStart({ type: "session_start", reason: "resume" }, branchCtx);

    /** @type {"protected" | "unknown_outcome"} */
    let closeMode = "protected";
    t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          return mockSessionResult(tool, {
            browsers: [{ browserId: "b1", tabs: [{ tabId: "t1" }] }],
            windows: [
              { windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } },
            ],
          });
        }
        if (tool === "macuse_observe") {
          return mockSessionResult(tool, { window: { windowId: 7, pid: 100 } });
        }
        assert.ok(isRecord(input));
        const step = isRecord(input["action"]) ? input["action"] : undefined;
        const stepType = typeof step?.["type"] === "string" ? step["type"] : "page_read";
        const route =
          typeof input["windowId"] === "number"
            ? { windowId: input["windowId"], tabIndex: input["tabIndex"] }
            : { browserId: input["browserId"], tabId: input["tabId"] };
        if (stepType === "page_close" || stepType === "close_tab") {
          const isUnknown = closeMode === "unknown_outcome";
          return {
            ...mockSessionResult(tool, {
              ...route,
              isError: true,
              dispatched: false,
              steps: [
                {
                  type: stepType,
                  status: "error",
                  dispatched: false,
                  error: {
                    code: isUnknown ? "unknown_outcome" : "selected_tab_protected",
                    message: "Private tab title must not enter locality marker",
                  },
                },
              ],
            }),
            isError: true,
          };
        }
        return mockSessionResult(tool, {
          ...route,
          steps: [{ type: stepType, status: "ok" }],
        });
      },
    );

    const ctx = { cwd: process.cwd() };
    /** @type {Record<string, unknown>[]} */
    const recordedLocality = [];
    /** @param {string} id @param {string} name @param {Record<string, unknown>} args */
    const execAndRecord = async (id, name, args) => {
      const tool = f.tools.get(name);
      assert.ok(tool);
      const res = await tool.execute(id, args, undefined, undefined, ctx);
      const marker = f.entries.pop();
      assert.ok(marker !== undefined && isRecord(marker.data));
      recordedLocality.push(marker.data);
      return { res, marker };
    };

    await execAndRecord("list-1", "macuse_list", { includeBrowserTabs: true });
    await execAndRecord("obs-7", "macuse_observe", { windowId: 7 });
    await execAndRecord("read-linked", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_read" },
    });
    await execAndRecord("read-safari", "macuse_act", {
      windowId: 7,
      tabIndex: 1,
      action: { type: "page_read" },
    });

    const failedLinked = await execAndRecord("close-linked-fail", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_close" },
    });
    const failedSafari = await execAndRecord("close-safari-fail", "macuse_act", {
      windowId: 7,
      tabIndex: 1,
      action: { type: "close_tab" },
    });
    for (const marker of [failedLinked.marker, failedSafari.marker]) {
      const step = pick(marker.data, "steps", 0);
      assert.equal(pick(step, "dispatched"), false);
      assert.deepEqual(pick(step, "error"), { code: "selected_tab_protected" });
      assert.doesNotMatch(JSON.stringify(marker.data), /Private tab title/u);
    }

    // Both tabs still accept live actions after non-dispatched close failures.
    const click = { type: "page_click", target: { ref: "r1" } };
    const liveLinked = await act.execute(
      "live-linked",
      { browserId: "b1", tabId: "t1", action: click },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(liveLinked.isError, false);
    const liveSafari = await act.execute(
      "live-safari",
      { windowId: 7, tabIndex: 1, action: click },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(liveSafari.isError, false);

    // Replaying compact locality markers preserves both still-open tabs after non-dispatched close failures.
    const replayedProtected = createRuntimeTargets("restarted");
    for (const record of recordedLocality) {
      replayedProtected.recordResult(record);
    }
    assert.ok(
      "args" in
        replayedProtected.checkCall("macuse_act", { browserId: "b1", tabId: "t1", action: click }),
    );
    assert.ok(
      "args" in
        replayedProtected.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );

    // An unknown_outcome close (even with dispatched:false) invalidates the tab on compact marker replay.
    closeMode = "unknown_outcome";
    const unknownClose = await execAndRecord("close-linked-unknown", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_close" },
    });
    assert.deepEqual(pick(unknownClose.marker.data, "steps", 0, "error"), {
      code: "unknown_outcome",
    });
    const replayedUnknown = createRuntimeTargets("restarted");
    for (const record of recordedLocality) {
      replayedUnknown.recordResult(record);
    }
    assert.equal(
      "code" in
        replayedUnknown.checkCall("macuse_act", { browserId: "b1", tabId: "t1", action: click }),
      true,
    );
    assert.ok(
      "args" in
        replayedUnknown.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );
  },
);
