import assert from "node:assert/strict";
import nodeTest from "node:test";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  assertNotDispatchedRefusal,
  runtimeFixture,
  mac,
  mockSessionResult,
} from "./pi-extension.test-support.mjs";
import { isRecord, pick } from "./pi-test-values.test-support.mjs";

for (const moved of [true, false]) {
  nodeTest(
    `Pi ${moved ? "Mac move" : "same-Mac restart"} requires fresh reads before mutating recycled targets`,
    mac,
    async (t) => {
      const code = moved ? "wrong_host" : "stale_snapshot";
      const source = runtimeFixture(t, "mac-a");
      const window = { windowId: 42, pid: 400 };
      const tab = { browserId: "profile", tabId: "7" };
      const safari = { windowId: 90, tabIndex: 1 };
      const display = { displayId: 10 };
      const browsers = [{ browserId: "profile", tabs: [{ tabId: "7" }] }];
      const appName = "Notes";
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
      assert.doesNotMatch(JSON.stringify(marker.data), /Notes/);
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
      const f = runtimeFixture(t, moved ? "mac-b" : "mac-a");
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
        if (!moved) {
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
  const f = runtimeFixture(t);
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
    const f = runtimeFixture(t, "mac-host-same");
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
