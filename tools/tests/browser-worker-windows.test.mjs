import assert from "node:assert/strict";
import nodeTest from "node:test";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

nodeTest(
  "only an opened background tab can move out and back across worker restarts",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    const url = "https://example.org/start";
    const tab = { id: 9, windowId: 1, index: 2, active: false, url };
    fx.tabMap.set(9, tab);
    fx.setScriptImpl(() => [{ documentId: "new", result: { state: "complete" } }]);
    const create = t.mock.fn(async () => {
      fx.tabMap.set(9, { ...tab, windowId: 4, index: 0, active: true });
      fx.windowsState.list.push({ id: 4, focused: false });
      return { id: 4, focused: false };
    });
    Object.assign(fx.windows, { create });
    const bounds = { left: -800, top: 20, width: 720, height: 600 };
    const show = { type: "page_show", bounds, timeoutMs: 500 };
    const back = { type: "page_return" };
    const unchanged = { dispatched: false, error: { code: "target_changed" } };
    assert.partialDeepStrictEqual(await workerReply(fx, "8", show), unchanged);
    const open = { type: "page_open", url, timeoutMs: 500 };
    assert.partialDeepStrictEqual(await workerReply(fx, undefined, open), { tabId: "9" });
    assert.deepEqual([...fx.session.values()], [{ windowId: 1 }]);
    assert.partialDeepStrictEqual(await workerReply(fx, "9", back), unchanged);
    fx.tabMap.set(9, { ...tab, active: true });
    assert.partialDeepStrictEqual(await workerReply(fx, "9", show), {
      dispatched: false,
      error: { code: "focus_required" },
    });
    fx.tabMap.set(9, { ...tab, windowId: 3 });
    assert.partialDeepStrictEqual(await workerReply(fx, "9", show), unchanged);
    assert.equal(create.mock.callCount(), 0);

    // Capture the live index at detachment, not the one at page_open.
    fx.tabMap.set(9, { ...tab, index: 1 });
    const moved = {
      id: "request",
      tabId: "9",
      browserTabChanged: true,
      browserFocusChanged: false,
      dispatched: true,
      verified: true,
    };
    assert.deepEqual(await workerReply(fx, "9", show), { ...moved, browserWindowId: 4 });
    assert.deepEqual(create.mock.calls[0]?.arguments, [{ tabId: 9, focused: false, ...bounds }]);
    assert.partialDeepStrictEqual(await workerReply(fx, "9", show), unchanged);
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual([...fx.session.values()], [{ windowId: 1, shown: { windowId: 4, index: 1 } }]);

    // page_close refuses the selected tab even in its dedicated window and points to page_return.
    const removeTab = t.mock.fn(async () => undefined);
    Object.assign(fx.tabs, { remove: removeTab });
    const closeSelected = await workerReply(fx, "9", { type: "page_close" });
    assert.partialDeepStrictEqual(closeSelected, {
      dispatched: false,
      error: { code: "focus_required" },
    });
    assert.match(JSON.stringify(closeSelected), /page_return/u);
    assert.equal(removeTab.mock.callCount(), 0);

    const resumed = await loadWorkerFixture(t, { session: fx.session });
    resumed.windowsState.list = [
      { id: 1, focused: false },
      { id: 4, focused: true },
    ];
    const dedicated = { ...tab, windowId: 4, index: 0, active: true };
    const move = t.mock.fn(async () => {
      resumed.tabMap.set(9, { ...tab, index: 1 });
      resumed.windowsState.list = [{ id: 1, focused: true }];
    });
    Object.assign(resumed.tabs, { move });
    resumed.tabMap.set(9, { ...dedicated, windowId: 7 });
    assert.partialDeepStrictEqual(await workerReply(resumed, "9", back), {
      ...unchanged,
      error: { ...unchanged.error, message: "The tab left its dedicated window." },
    });
    resumed.tabMap.set(9, dedicated);
    resumed.tabMap.set(11, { ...dedicated, id: 11, active: false });
    assert.partialDeepStrictEqual(await workerReply(resumed, "9", back), unchanged);
    resumed.tabMap.delete(11);
    assert.equal(move.mock.callCount(), 0);

    const lastFocused = t.mock.fn(async () => ({ id: 4, tabs: [dedicated] }));
    Object.assign(resumed.windows, { getLastFocused: lastFocused });
    resumed.tabs.create = async (props) => {
      const created = { id: 12, index: 1, ...props };
      resumed.tabMap.set(12, created);
      return created;
    };
    resumed.setScriptImpl(() => [{ documentId: "another", result: { state: "complete" } }]);
    // Another page_open must preserve a usable return path and the current selection.
    // Returning the only tab from a focused window transfers browser focus.
    assert.partialDeepStrictEqual(await workerReply(resumed, undefined, open), { tabId: "12" });
    assert.deepEqual(await workerReply(resumed, "9", back), {
      ...moved,
      browserWindowId: 1,
      browserFocusChanged: true,
    });
    assert.deepEqual(move.mock.calls[0]?.arguments, [9, { windowId: 1, index: 1 }]);
    assert.partialDeepStrictEqual(resumed.tabMap.get(12), { windowId: 1, active: false });
  },
);

nodeTest(
  "closing the original window leaves the shown tab in place and allows a new background tab",
  async (t) => {
    const fx = await loadWorkerFixture(t, {
      session: new Map([["tab:8", { windowId: 1, shown: { windowId: 4, index: 1 } }]]),
    });
    const tab = { ...fx.tabMap.get(8), windowId: 4, index: 0, active: true };
    fx.tabMap.set(8, tab);
    fx.tabMap.delete(5);
    fx.windowsState.list = [{ id: 4, focused: true }];
    fx.windows.getLastFocused = async () => ({ id: 4, tabs: [tab] });
    const query = fx.tabs.query;
    fx.tabs.query = async (filter) => {
      if (filter?.windowId === 1) {
        throw new Error("No window with id: 1");
      }
      return query(filter);
    };
    const create = t.mock.method(
      fx.tabs,
      "create",
      async (/** @type {Record<string, unknown>} */ props) => {
        const opened = { ...props, id: 9, status: "complete" };
        fx.tabMap.set(9, opened);
        return opened;
      },
    );
    fx.setScriptImpl(() => [{ documentId: "ready", result: { state: "complete" } }]);
    const open = { type: "page_open", url: "https://example.org/", timeoutMs: 500 };
    assert.partialDeepStrictEqual(await workerReply(fx, undefined, open), {
      tabId: "9",
      verified: true,
    });
    assert.partialDeepStrictEqual(create.mock.calls[0]?.arguments, [
      { windowId: 4, active: false },
    ]);
    fx.tabMap.delete(9);
    fx.onRemoved.fire(9);
    const reply = await workerReply(fx, "8", { type: "page_return" });
    assert.partialDeepStrictEqual(reply, {
      dispatched: false,
      error: { code: "target_not_found" },
    });
    assert.match(JSON.stringify(reply), /original window closed/iu);
    assert.partialDeepStrictEqual(fx.tabMap.get(8), { windowId: 4, active: true });
  },
);

nodeTest(
  "the worker reports unconfirmed moves without retrying or changing selection",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    const tab = { id: 9, windowId: 1, index: 2, active: false, url: "https://example.org/" };
    fx.tabMap.set(9, tab);
    fx.setScriptImpl(() => [{ documentId: "new", result: { state: "complete" } }]);
    await workerReply(fx, undefined, { type: "page_open", url: tab.url, timeoutMs: 500 });
    const bounds = { left: -50, top: 50, width: 800, height: 700 };
    for (const step of [
      { type: "page_show", focused: true },
      { type: "page_show", bounds: { ...bounds, tabId: 5 } },
      { type: "page_show", bounds: { ...bounds, width: 0 } },
      { type: "page_show", bounds: { ...bounds, left: 0.5 } },
      { type: "page_return", windowId: 1 },
    ]) {
      assert.partialDeepStrictEqual(await workerReply(fx, "9", step), {
        error: { code: "invalid_argument" },
        dispatched: false,
      });
    }
    const show = { type: "page_show" };
    const uncertain = { dispatched: true, verified: false, error: { code: "unknown_outcome" } };
    const create = t.mock.fn(async () => {
      fx.tabMap.set(9, { ...tab, windowId: 4, index: 0, active: true });
      return { id: 4 };
    });
    create.mock.mockImplementationOnce(async () => {
      throw new Error("Window closed");
    });
    Object.assign(fx.windows, { create });
    assert.partialDeepStrictEqual(await workerReply(fx, "9", show), uncertain);
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(create.mock.calls[0]?.arguments, [{ tabId: 9, focused: false }]);
    assert.partialDeepStrictEqual(await workerReply(fx, "9", show), { verified: true });
    const update = t.mock.method(fx.tabs, "update");
    const move = t.mock.fn(async () => {
      fx.tabMap.set(9, { ...tab, active: true });
      fx.tabMap.set(5, { ...tab, id: 5, active: false });
    });
    Object.assign(fx.tabs, { move });
    assert.partialDeepStrictEqual(await workerReply(fx, "9", { type: "page_return" }), uncertain);
    assert.equal(move.mock.callCount(), 1);
    assert.equal(update.mock.callCount(), 0);
    fx.tabs.onReplaced.fire(10, 9);
    assert.equal(fx.session.size, 0);

    // A late window result must not recreate state for a closed tab.
    fx.tabMap.set(9, tab);
    fx.tabMap.set(5, { ...tab, id: 5, active: true });
    await workerReply(fx, undefined, { type: "page_open", url: tab.url, timeoutMs: 500 });
    create.mock.mockImplementationOnce(async () => {
      fx.tabMap.delete(9);
      fx.tabs.onRemoved.fire(9);
      return { id: 7 };
    });
    assert.partialDeepStrictEqual(await workerReply(fx, "9", show), uncertain);
    assert.equal(fx.session.size, 0);
  },
);

nodeTest(
  "moving a closed or replaced tab never restores ownership or dispatches again",
  async (t) => {
    const home = { windowId: 1 };
    const shown = { ...home, shown: { windowId: 4, index: 2 } };
    for (const seam of ["show-query", "return-get", "return-missing-window", "rollback"]) {
      await t.test(seam, async (sub) => {
        const fx = await loadWorkerFixture(sub, {
          session: new Map([
            ["tab:9", seam === "show-query" || seam === "rollback" ? home : shown],
          ]),
        });
        const dedicated = seam.startsWith("return");
        fx.tabMap.set(9, {
          id: 9,
          windowId: dedicated ? 4 : 1,
          index: dedicated ? 0 : 2,
          active: dedicated,
        });
        if (seam === "return-missing-window") {
          fx.tabMap.delete(5);
          fx.tabMap.delete(8);
        }
        const close = () => {
          fx.tabMap.delete(9);
          fx.tabs.onReplaced.fire(10, 9);
        };
        const create = sub.mock.fn(async () => ({ id: 4 }));
        const move = sub.mock.fn(async () => undefined);
        Object.assign(fx.windows, { create });
        Object.assign(fx.tabs, { move });
        const set = sub.mock.method(fx.sessionStorage, "set");
        if (seam.endsWith("-get")) {
          const getTab = fx.tabs.get;
          const getHome = fx.sessionStorage.get;
          sub.mock.method(fx.sessionStorage, "get", async (/** @type {string} */ key) => {
            sub.mock.method(fx.tabs, "get", async (/** @type {number} */ id) => {
              const tab = await getTab(id);
              close();
              return tab;
            });
            return getHome(key);
          });
        } else if (seam === "rollback") {
          set.mock.mockImplementationOnce(async () => {
            await Promise.resolve();
            close();
            throw new Error("Could not store the dedicated window");
          });
        } else {
          const query = fx.tabs.query;
          sub.mock.method(
            fx.tabs,
            "query",
            async (/** @type {Parameters<typeof query>[0]} */ filter) => {
              const tabs = await query(filter);
              if (filter?.active !== true && filter?.windowId === (dedicated ? 4 : 1)) {
                close();
              }
              return tabs;
            },
          );
        }
        const result = await workerReply(fx, "9", {
          type: seam.startsWith("return") ? "page_return" : "page_show",
        });
        assert.partialDeepStrictEqual(
          result,
          seam === "rollback"
            ? { dispatched: true, error: { code: "unknown_outcome" } }
            : { dispatched: false, error: { code: "target_changed" } },
        );
        assert.equal(create.mock.callCount(), seam === "rollback" ? 1 : 0);
        assert.equal(move.mock.callCount(), 0);
        assert.equal(set.mock.callCount(), seam === "rollback" ? 1 : 0);
        assert.equal(fx.session.size, 0);
      });
    }
  },
);

nodeTest(
  "tab move state must describe real, distinct windows and a valid return index",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    const create = t.mock.fn(async () => ({ id: 4 }));
    const move = t.mock.fn(async () => undefined);
    Object.assign(fx.windows, { create });
    Object.assign(fx.tabs, { move });
    for (const home of [
      { windowId: -1 },
      { windowId: 1, shown: { windowId: -1, index: 0 } },
      { windowId: 1, shown: { windowId: 4, index: -1 } },
      { windowId: 1, shown: { windowId: 1, index: 0 } },
    ]) {
      fx.session.set("tab:8", home);
      assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_show" }), {
        dispatched: false,
        error: {
          code: "target_changed",
          message: "Use a tab opened by page_open in this browser session.",
        },
      });
    }
    t.mock.method(fx.sessionStorage, "get", async () => {
      throw new Error("Session storage offline");
    });
    const failed = await workerReply(fx, "8", { type: "page_return" });
    assert.partialDeepStrictEqual(failed, {
      dispatched: false,
      error: { code: "target_changed" },
    });
    assert.match(JSON.stringify(failed), /Session storage offline/u);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(move.mock.callCount(), 0);
  },
);

nodeTest("a failed ownership write rolls back detachment without retrying it", async (t) => {
  for (const rollbackWorks of [true, false]) {
    await t.test(rollbackWorks ? "restored" : "unconfirmed", async (sub) => {
      const fx = await loadWorkerFixture(sub, {
        // A previously shown tab can already be back in the original window after a manual move.
        session: new Map([["tab:8", { windowId: 1, shown: { windowId: 3, index: 1 } }]]),
      });
      const background = fx.tabMap.get(8);
      const create = sub.mock.fn(async () => {
        fx.tabMap.set(8, { ...background, windowId: 4, index: 0, active: true });
        return { id: 4 };
      });
      const move = sub.mock.fn(async () => {
        if (!rollbackWorks || background === undefined) {
          throw new Error("Tab cannot be moved");
        }
        fx.tabMap.set(8, background);
      });
      Object.assign(fx.windows, { create });
      Object.assign(fx.tabs, { move });
      sub.mock.method(fx.sessionStorage, "set", async () => {
        throw new Error("Session storage offline");
      });
      assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_show" }), {
        dispatched: true,
        verified: false,
        error: { code: rollbackWorks ? "action_failed" : "unknown_outcome" },
      });
      assert.equal(create.mock.callCount(), 1);
      assert.equal(move.mock.callCount(), 1);
      if (rollbackWorks) {
        assert.partialDeepStrictEqual(fx.tabMap.get(8), { windowId: 1, active: false });
      }
    });
  }
});

nodeTest("tab return remains verified when ownership persistence is unavailable", async (t) => {
  const fx = await loadWorkerFixture(t, {
    session: new Map([["tab:8", { windowId: 1, shown: { windowId: 4, index: 1 } }]]),
  });
  const tab = fx.tabMap.get(8);
  assert.ok(tab);
  fx.tabMap.set(8, { ...tab, windowId: 4, index: 0, active: true });
  Object.assign(fx.tabs, { move: async () => fx.tabMap.set(8, tab) });
  const set = t.mock.method(fx.sessionStorage, "set", async () => {
    throw new Error("Session storage offline");
  });
  assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_return" }), {
    dispatched: true,
    verified: true,
    browserWindowId: 1,
  });
  set.mock.restore();
  assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_return" }), {
    dispatched: false,
    verified: true,
    browserWindowId: 1,
  });
  assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_return" }), {
    dispatched: false,
    error: { code: "target_changed" },
  });
});
