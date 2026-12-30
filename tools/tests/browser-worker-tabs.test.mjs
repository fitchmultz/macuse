import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

nodeTest(
  "only an opened background tab can move out and back across worker restarts",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("show-tab");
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

    const closed = await loadWorkerFixture("return-closed-original", { session: fx.session });
    closed.windowsState.list = [{ id: 4, focused: false }];
    closed.tabMap.delete(5);
    closed.tabMap.delete(8);
    closed.tabMap.set(9, { ...tab, windowId: 4, index: 0, active: true });
    const closedOriginal = await workerReply(closed, "9", back);
    assert.partialDeepStrictEqual(closedOriginal, {
      dispatched: false,
      error: { code: "target_not_found" },
    });
    assert.match(JSON.stringify(closedOriginal), /original window closed/iu);
    assert.deepEqual([...closed.session.values()], [{ windowId: 4 }]);
    closed.tabs.create = async (props) => {
      const created = { id: 12, index: 1, ...props };
      closed.tabMap.set(12, created);
      return created;
    };
    closed.windows.getLastFocused = async () => ({ id: 4 });
    closed.setScriptImpl(() => [{ documentId: "after-close", result: { state: "complete" } }]);
    assert.partialDeepStrictEqual(await workerReply(closed, undefined, open), { tabId: "12" });
    assert.partialDeepStrictEqual(closed.tabMap.get(12), { windowId: 4, active: false });

    const resumed = await loadWorkerFixture("return-tab", { session: fx.session });
    resumed.windowsState.list = [{ id: 4, focused: true }];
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
    resumed.tabMap.delete(5);
    resumed.tabMap.delete(8);
    assert.equal(move.mock.callCount(), 0);

    const lastFocused = t.mock.fn(async () => ({ id: 4, tabs: [dedicated] }));
    Object.assign(resumed.windows, { getLastFocused: lastFocused });
    resumed.tabs.create = async (props) => {
      const created = { id: 12, index: 1, ...props };
      resumed.tabMap.set(12, created);
      return created;
    };
    resumed.setScriptImpl(() => [{ documentId: "another", result: { state: "complete" } }]);
    // Without the original window, the remaining window still accepts inactive tabs.
    assert.partialDeepStrictEqual(await workerReply(resumed, undefined, open), { tabId: "12" });
    assert.partialDeepStrictEqual(resumed.tabMap.get(12), { windowId: 4, active: false });
    resumed.tabMap.delete(12);
    resumed.tabs.onRemoved.fire(12);

    // A second page_open must preserve a usable return path and the current selection.
    // Returning the only tab from a focused window transfers browser focus.
    resumed.windowsState.list.push({ id: 1, focused: false });
    resumed.tabMap.set(8, { ...tab, id: 8, active: true, index: 0 });
    assert.partialDeepStrictEqual(await workerReply(resumed, undefined, open), { tabId: "12" });
    assert.deepEqual(await workerReply(resumed, "9", back), {
      ...moved,
      browserWindowId: 1,
      browserFocusChanged: true,
    });
    assert.deepEqual(move.mock.calls[0]?.arguments, [9, { windowId: 1, index: 1 }]);
    assert.deepEqual(lastFocused.mock.calls[0]?.arguments, [
      { windowTypes: ["normal"], populate: true },
    ]);
    assert.partialDeepStrictEqual(resumed.tabMap.get(12), { windowId: 1, active: false });
    resumed.tabs.onRemoved.fire(12);
    assert.deepEqual([...resumed.session.values()], [{ windowId: 1 }]);
    resumed.tabs.onRemoved.fire(9);
    assert.equal(resumed.session.size, 0);
    assert.partialDeepStrictEqual(
      await workerReply(resumed, "9", { type: "page_show" }),
      unchanged,
    );
  },
);

nodeTest(
  "the worker reports unconfirmed moves without retrying or changing selection",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("uncertain-move");
    const tab = { id: 9, windowId: 1, index: 2, active: false, url: "https://example.org/" };
    fx.tabMap.set(9, tab);
    fx.setScriptImpl(() => [{ documentId: "new", result: { state: "complete" } }]);
    await workerReply(fx, undefined, { type: "page_open", url: tab.url, timeoutMs: 500 });
    const bounds = { left: -50, top: 50, width: 800, height: 700 };
    for (const step of [
      { type: "page_show", focused: true },
      { type: "page_show", bounds: { ...bounds, focused: true } },
      { type: "page_show", bounds: { ...bounds, tabId: 5 } },
      { type: "page_show", bounds: { ...bounds, width: 0 } },
      { type: "page_show", bounds: { ...bounds, left: 0.5 } },
      { type: "page_return", windowId: 1 },
      { type: "page_return", bounds },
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
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const { moveTab } = await import("../../browser/tab-windows.js");
    const home = { windowId: 1 };
    const shown = { ...home, shown: { windowId: 4, index: 2 } };
    for (const seam of [
      "show-query",
      "show-get",
      "return-get",
      "return-missing-window",
      "return-query",
      "rollback",
    ]) {
      await t.test(seam, async (sub) => {
        const fx = await loadWorkerFixture(seam, {
          session: new Map([
            ["tab:9", seam === "show-query" || seam === "rollback" ? home : shown],
          ]),
        });
        const dedicated = seam === "return-query" || seam === "return-missing-window";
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
          const get = fx.tabs.get;
          sub.mock.method(fx.tabs, "get", async (/** @type {number} */ id) => {
            const tab = await get(id);
            close();
            return tab;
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
              if (filter?.windowId === (dedicated ? 4 : 1)) {
                close();
              }
              return tabs;
            },
          );
        }
        const result = await moveTab(9, {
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
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("corrupt-tab-home");
    const { moveTab } = await import("../../browser/tab-windows.js");
    const query = t.mock.method(fx.tabs, "query");
    const get = t.mock.method(fx.tabs, "get");
    for (const home of [
      { windowId: -1 },
      { windowId: 1, shown: { windowId: -1, index: 0 } },
      { windowId: 1, shown: { windowId: 4, index: -1 } },
      { windowId: 1, shown: { windowId: 1, index: 0 } },
      /** @type {unknown} */ (Object.setPrototypeOf({}, { windowId: 1 })),
      /** @type {unknown} */ (
        Object.setPrototypeOf({ windowId: 1 }, { shown: { windowId: 4, index: 0 } })
      ),
      {
        windowId: 1,
        shown: /** @type {unknown} */ (Object.setPrototypeOf({ windowId: 4 }, { index: 0 })),
      },
    ]) {
      fx.session.set("tab:8", home);
      assert.partialDeepStrictEqual(await moveTab(8, { type: "page_show" }), {
        dispatched: false,
        error: {
          code: "target_changed",
          message: "Use a tab opened by page_open in this browser session.",
        },
      });
    }
    assert.equal(query.mock.callCount(), 0);
    assert.equal(get.mock.callCount(), 0);
    t.mock.method(fx.sessionStorage, "get", async () => {
      throw new Error("Session storage offline");
    });
    const failed = await moveTab(8, { type: "page_return" });
    assert.partialDeepStrictEqual(failed, {
      dispatched: false,
      error: { code: "target_changed" },
    });
    assert.match(JSON.stringify(failed), /Session storage offline/u);
  },
);

nodeTest("dedicated windows always use the pinned tab ID and stay unfocused", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const fx = await loadWorkerFixture("pinned-window-bounds", {
    session: new Map([["tab:8", { windowId: 1 }]]),
  });
  const { moveTab } = await import("../../browser/tab-windows.js");
  const create = t.mock.fn(async () => ({ id: 4 }));
  Object.assign(fx.windows, { create });
  const bounds = { left: 1, top: 2, width: 700, height: 500, tabId: 5, focused: true };
  await moveTab(8, { type: "page_show", bounds });
  assert.deepEqual(create.mock.calls[0]?.arguments, [{ ...bounds, tabId: 8, focused: false }]);
});

nodeTest("a tab closed before page_open records ownership is not retained", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const fx = await loadWorkerFixture("closed-open");
  fx.tabs.create = async (props) => {
    fx.onRemoved.fire(9);
    return { id: 9, ...props };
  };
  // A vanished tab rejects tabs.get just like Chrome does, even though create returned its ID.
  const get = t.mock.method(fx.tabs, "get", async () => {
    throw new Error("No tab with id: 9.");
  });
  assert.partialDeepStrictEqual(
    await workerReply(fx, undefined, {
      type: "page_open",
      url: "https://example.org/",
      timeoutMs: 500,
    }),
    { tabId: "9", dispatched: true, error: { code: "unknown_outcome" } },
  );
  // Navigation and the final focus sample each look up the tab once; cleanup reuses the latter.
  assert.deepEqual(
    get.mock.calls.map((call) => call.arguments),
    [[9], [9]],
  );
  assert.equal(fx.session.size, 0);
});

nodeTest(
  "worker validates tab routing before sampling focus and fetches one dispatch snapshot",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("tab-routing");
    const get = t.mock.method(fx.tabs, "get");
    const query = t.mock.method(fx.tabs, "query");
    const windows = t.mock.method(fx.windows, "getAll");
    for (const id of [undefined, "", "01", "-1", "1.5"]) {
      assert.deepEqual(await workerReply(fx, id, { type: "page_close" }), {
        id: "request",
        dispatched: false,
        error: {
          code: "invalid_argument",
          message: "Supply a valid tab ID except when opening a new tab.",
        },
      });
    }
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", {
        type: "page_open",
        url: "https://example.org/",
        timeoutMs: 500,
      }),
      { dispatched: false, error: { code: "invalid_argument" } },
    );
    assert.equal(windows.mock.callCount(), 0);
    assert.equal(query.mock.callCount(), 0);
    assert.equal(get.mock.callCount(), 0);

    const inject = t.mock.fn(() => {
      assert.equal(get.mock.callCount(), 2, "one focus sample and one dispatch snapshot");
      return [{ result: { items: [] } }];
    });
    fx.setScriptImpl(inject);
    assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_read" }), { items: [] });
    assert.equal(inject.mock.callCount(), 1);
    assert.equal(get.mock.callCount(), 3, "one final focus sample");
  },
);

nodeTest("gallery preflight blocks only gallery scripting, never closing its tabs", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const fx = await loadWorkerFixture("gallery-preflight");
  const tab = fx.tabMap.get(8);
  const inject = t.mock.fn(() => [{ result: { items: [] } }]);
  fx.setScriptImpl(inject);
  for (const url of [
    "https://chrome.google.com/webstore?hl=en",
    "https://microsoftedge.microsoft.com/addons#extensions",
    "https://chromewebstore.google.com:443/",
  ]) {
    fx.tabMap.set(8, { ...tab, url });
    assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_read" }), {
      dispatched: false,
      error: { code: "permission_denied" },
    });
  }
  assert.equal(inject.mock.callCount(), 0);
  for (const url of [
    "https://chrome.google.com/webstorex",
    "https://chromewebstore.google.com.example.org/",
  ]) {
    fx.tabMap.set(8, { ...tab, url });
    assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_read" }), { items: [] });
  }
  assert.equal(inject.mock.callCount(), 2);

  fx.tabMap.set(8, { ...tab, url: "https://chromewebstore.google.com/" });
  const remove = t.mock.method(fx.tabs, "remove");
  assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_close", windowId: 1 }), {
    dispatched: false,
    error: { code: "invalid_argument" },
  });
  assert.equal(remove.mock.callCount(), 0);
  remove.mock.mockImplementationOnce(async () => {
    throw new Error("Tabs cannot be edited right now");
  });
  assert.partialDeepStrictEqual(
    await workerReply(fx, "8", { type: "page_close", timeoutMs: 500 }),
    {
      dispatched: true,
      error: { code: "unknown_outcome", message: "Tabs cannot be edited right now" },
    },
  );
  remove.mock.mockImplementationOnce(async () => {
    throw new Error("No tab with id: 8");
  });
  assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_close" }), {
    dispatched: false,
    error: {
      code: "target_changed",
      message: "The tab closed or changed before the action finished.",
    },
  });
  assert.equal(remove.mock.callCount(), 2);
});

nodeTest("worker handles listTabs URL fallback and safe pageEvalAvailable detection", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });

  await t.test("returns true when userScripts works and falls back to pendingUrl", async () => {
    const fx = await loadWorkerFixture("list-enabled");
    fx.tabMap.set(12, {
      id: 12,
      windowId: 1,
      index: 2,
      active: false,
      url: "",
      pendingUrl: "https://pending.example/",
      status: "loading",
    });
    fx.ports[0]?.onMessage.fire({ id: "list-1", step: { type: "page_tabs" } });
    await fx.flush();
    const reply = fx.posted.at(-1);
    assert.partialDeepStrictEqual(reply, {
      id: "list-1",
      extensionVersion: "9.8.7",
      pageEvalAvailable: true,
    });
    assert.ok(isObject(reply) && isUnknownArray(reply["tabs"]));
    const pending = reply["tabs"].find((tab) => isObject(tab) && tab["tabId"] === "12");
    assert.partialDeepStrictEqual(pending, { url: "https://pending.example/" });
  });

  await t.test("returns false when chrome.userScripts is undefined", async () => {
    const fx = await loadWorkerFixture("list-undef", {
      userScriptsDescriptor: { configurable: true, value: undefined },
    });
    fx.ports[0]?.onMessage.fire({ id: "list-2", step: { type: "page_tabs" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), { id: "list-2", pageEvalAvailable: false });
  });

  await t.test("returns false when chrome.userScripts getter throws", async () => {
    const fx = await loadWorkerFixture("list-throws", {
      userScriptsDescriptor: {
        configurable: true,
        get() {
          throw new Error("Allow User Scripts is disabled");
        },
      },
    });
    fx.ports[0]?.onMessage.fire({ id: "list-3", step: { type: "page_tabs" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), { id: "list-3", pageEvalAvailable: false });
  });
});

nodeTest(
  "worker ignores unrelated user focus changes and classifies script and eval errors accurately",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("focus-errors");
    const port = fx.ports[0];
    assert.ok(port !== undefined);
    fx.windowsState.list = [
      { id: 1, focused: false },
      { id: 2, focused: true },
    ];
    fx.setScriptImpl(() => {
      fx.onActivated.fire({ windowId: 2, tabId: 99 });
      fx.onFocusChanged.fire(2);
      return [{ result: { matched: true } }];
    });
    port.onMessage.fire({ id: "quiet", tabId: "8", step: { type: "page_wait", text: "ok" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "quiet",
      browserTabChanged: false,
      browserFocusChanged: false,
      tab: { url: "https://idmsa.apple.com/auth", title: "" },
    });

    // Pending page_wait carries url, title, and transport-owned tab metadata.
    fx.tabMap.set(8, {
      id: 8,
      windowId: 1,
      index: 1,
      active: false,
      url: "https://example.org/",
      pendingUrl: "https://next.example/",
      title: "Loading",
      status: "loading",
    });
    port.onMessage.fire({ id: "pending", tabId: "8", step: { type: "page_wait", text: "ready" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "pending",
      matched: false,
      url: "https://example.org/",
      title: "Loading",
      tab: { url: "https://example.org/", title: "Loading" },
    });

    // page_read overwrites/attaches transport-owned tab metadata after frame spread.
    fx.tabMap.set(8, {
      id: 8,
      windowId: 1,
      index: 1,
      active: false,
      url: "https://trusted.example/app",
      title: "Trusted Title",
      status: "complete",
    });
    fx.setScriptImpl(() => [
      { result: { items: [], tab: { url: "https://spoofed.example/", title: "Spoof" } } },
    ]);
    port.onMessage.fire({ id: "read-tab", tabId: "8", step: { type: "page_read" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "read-tab",
      tab: { url: "https://trusted.example/app", title: "Trusted Title" },
    });

    // Web Store URL blocked up front.
    fx.tabMap.set(8, {
      id: 8,
      windowId: 1,
      index: 1,
      active: false,
      url: "https://chromewebstore.google.com/detail/macuse/abc",
      status: "complete",
    });
    port.onMessage.fire({ id: "store", tabId: "8", step: { type: "page_read" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "store",
      error: {
        code: "permission_denied",
        message:
          "Browser restricts extension scripting on Web Store or internal pages; use native macuse_observe/macuse_act on windowId.",
      },
    });

    // Frame teardown mid-navigation.
    fx.tabMap.set(8, {
      id: 8,
      windowId: 1,
      index: 1,
      active: false,
      url: "https://example.org/app",
      status: "complete",
    });
    fx.setScriptImpl(() => {
      throw new Error("Frame with ID 0 was removed.");
    });
    port.onMessage.fire({ id: "teardown", tabId: "8", step: { type: "page_read" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "teardown",
      error: {
        code: "target_changed",
        message: "The tab navigated before the page script finished. Wait or retry.",
      },
    });

    // Unknown real error preserves its message.
    fx.setScriptImpl(() => {
      throw new Error("Custom extension boom");
    });
    port.onMessage.fire({ id: "real-err", tabId: "8", step: { type: "page_read" } });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "real-err",
      error: { code: "action_failed", message: "Custom extension boom" },
    });

    // evaluate.js wraps runtime errors, non-JSON values, frame.error, and respects timeoutMs.
    port.onMessage.fire({
      id: "eval-throw",
      tabId: "8",
      step: { type: "page_eval", expression: '(() => { throw new Error("boom"); })()' },
    });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "eval-throw",
      dispatched: true,
      error: { code: "action_failed", message: "boom" },
    });
    port.onMessage.fire({
      id: "eval-fn",
      tabId: "8",
      step: { type: "page_eval", expression: "() => 1" },
    });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "eval-fn",
      dispatched: true,
      error: { code: "action_failed", message: "page_eval result must be JSON-serializable." },
    });
    port.onMessage.fire({
      id: "eval-bigint",
      tabId: "8",
      step: { type: "page_eval", expression: "1n" },
    });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "eval-bigint",
      dispatched: true,
      error: { code: "action_failed" },
    });
    assert.match(JSON.stringify(fx.posted.at(-1)), /JSON-serializable/u);

    fx.setEvalImpl(async () => [{ error: "SyntaxError: Unexpected end of input" }]);
    port.onMessage.fire({
      id: "eval-syntax",
      tabId: "8",
      step: { type: "page_eval", expression: "1+" },
    });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "eval-syntax",
      dispatched: false,
      error: { code: "action_failed", message: "SyntaxError: Unexpected end of input" },
    });

    fx.setEvalImpl(() => Promise.withResolvers().promise);
    port.onMessage.fire({
      id: "eval-timeout",
      tabId: "8",
      step: { type: "page_eval", expression: "new Promise(() => {})", timeoutMs: 40 },
    });
    await delay(70);
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "eval-timeout",
      dispatched: true,
      error: { code: "unknown_outcome", message: "page_eval timed out before returning a result." },
    });
  },
);

nodeTest(
  "worker attributes selection changes to the target and its newly opened tabs",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("popup-focus");
    fx.windowsState.list = [
      { id: 1, focused: true },
      { id: 2, focused: false },
    ];
    /** @param {string} tabId @param {() => void} act */
    async function observe(tabId, act) {
      fx.setScriptImpl(() => {
        act();
        return [{ result: { dispatched: true, verified: false } }];
      });
      fx.ports[0]?.onMessage.fire({ id: "focus", tabId, step: { type: "page_click" } });
      await fx.flush();
      assert.equal(fx.onCreated.listeners.size, 0);
      return fx.posted.pop();
    }
    assert.partialDeepStrictEqual(
      await observe("8", () => {
        fx.onCreated.fire({ id: 11, openerTabId: 5, active: true });
        fx.onActivated.fire({ windowId: 1, tabId: 11 });
      }),
      { browserTabChanged: false, browserFocusChanged: false },
    );
    assert.partialDeepStrictEqual(
      await observe("8", () => {
        fx.onCreated.fire({ id: 12, openerTabId: 8, active: false });
        fx.onActivated.fire({ windowId: 3, tabId: 12 });
        fx.onFocusChanged.fire(3);
      }),
      { browserTabChanged: true, browserFocusChanged: true },
    );
    assert.partialDeepStrictEqual(
      await observe("5", () => {
        fx.onCreated.fire({ id: 13, windowId: 1, openerTabId: 5, active: false });
        fx.onActivated.fire({ windowId: 1, tabId: 13 });
        fx.onRemoved.fire(13, { windowId: 1, isWindowClosing: false });
        fx.onActivated.fire({ windowId: 1, tabId: 5 });
      }),
      { browserTabChanged: true, browserFocusChanged: false },
    );
    assert.partialDeepStrictEqual(
      await observe("5", () => {
        fx.windowsState.list = [
          { id: 1, focused: false },
          { id: 2, focused: true },
        ];
      }),
      { browserTabChanged: true, browserFocusChanged: false },
    );
    assert.partialDeepStrictEqual(
      await observe("5", () => {
        fx.tabMap.set(5, { ...fx.tabMap.get(5), active: false });
        fx.tabMap.set(8, { ...fx.tabMap.get(8), active: true });
      }),
      { browserTabChanged: true, browserFocusChanged: false },
    );
  },
);

nodeTest(
  "page_open reports active child tabs even before the new tab ID is returned",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("open-popup-focus");
    fx.setScriptImpl(() => [{ documentId: "opened", result: { state: "complete" } }]);
    const step = { type: "page_open", url: "https://example.org/", timeoutMs: 500 };
    for (const [openerTabId, active, changed] of /** @type {const} */ ([
      [5, true, false],
      [9, false, false],
      [9, true, true],
    ])) {
      fx.tabs.create = async (props) => {
        const tab = { id: 9, ...props };
        fx.tabMap.set(9, tab);
        fx.onCreated.fire({ id: 12, windowId: 3, openerTabId, active });
        if (active) {
          fx.onActivated.fire({ tabId: 12, windowId: 3 });
        }
        return tab;
      };
      assert.partialDeepStrictEqual(await workerReply(fx, undefined, step), {
        tabId: "9",
        verified: true,
        browserTabChanged: changed,
      });
      assert.equal(fx.onCreated.listeners.size, 0);
    }
  },
);

nodeTest("worker maps open failures to action_failed and adds recovery hints", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const session = new Map([["tab:9", { windowId: 1, shown: { windowId: 4, index: 1 } }]]);
  const fx = await loadWorkerFixture("open-failures", { session });
  const dedicated = { ...fx.tabMap.get(8), id: 9, windowId: 4, index: 0, active: true };
  fx.tabMap.set(9, dedicated);
  fx.windows.getLastFocused = async () => ({ id: 4, tabs: [dedicated] });
  const create = t.mock.fn(async () => ({ id: 12 }));
  Object.assign(fx.tabs, { create });
  const query = fx.tabs.query;
  fx.tabs.query = async (filter) => {
    if (filter?.windowId === 1) {
      throw new Error("window query failed");
    }
    return query(filter);
  };
  const openStep = { type: "page_open", url: "https://example.org/new", timeoutMs: 500 };
  const queryFailed = await workerReply(fx, undefined, openStep);
  assert.partialDeepStrictEqual(queryFailed, {
    error: { code: "action_failed" },
    dispatched: false,
  });
  assert.equal(create.mock.callCount(), 0);

  fx.tabs.query = query;
  create.mock.mockImplementationOnce(async () => {
    throw new Error("No window with id: 4");
  });
  const createFailed = await workerReply(fx, undefined, openStep);
  assert.partialDeepStrictEqual(createFailed, {
    error: { code: "action_failed" },
    dispatched: false,
  });
  assert.match(JSON.stringify(createFailed), /No window with id: 4/u);

  fx.tabMap.set(8, { ...fx.tabMap.get(8), discarded: true });
  const discarded = await workerReply(fx, "8", { type: "page_wait", text: "ready" });
  assert.partialDeepStrictEqual(discarded, { error: { code: "target_changed" } });
  assert.match(
    JSON.stringify(discarded),
    /Select or reload the tab in the browser, then re-run macuse_list\./u,
  );
});

nodeTest(
  "worker ignores unrelated third-window focus and detects transient target tab switches",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("focus-third-window");
    fx.windowsState.list = [
      { id: 1, focused: false },
      { id: 2, focused: true },
      { id: 3, focused: false },
    ];
    /** @param {() => void} act */
    async function observeTab5(act) {
      fx.setScriptImpl(() => {
        act();
        return [{ result: { dispatched: true, verified: false } }];
      });
      fx.ports[0]?.onMessage.fire({ id: "focus", tabId: "5", step: { type: "page_click" } });
      await fx.flush();
      return fx.posted.pop();
    }
    assert.partialDeepStrictEqual(
      await observeTab5(() => {
        fx.windowsState.list = [
          { id: 1, focused: false },
          { id: 2, focused: false },
          { id: 3, focused: true },
        ];
        fx.onFocusChanged.fire(3);
      }),
      { browserTabChanged: false, browserFocusChanged: false },
    );
    assert.partialDeepStrictEqual(
      await observeTab5(() => {
        fx.windowsState.list.push({ id: 4, focused: true });
        for (const entry of fx.windowsState.list) {
          entry.focused = entry.id === 4;
        }
        fx.onFocusChanged.fire(4);
      }),
      { browserTabChanged: false, browserFocusChanged: true },
    );
    assert.partialDeepStrictEqual(
      await observeTab5(() => {
        fx.onActivated.fire({ windowId: 1, tabId: 8 });
        fx.onActivated.fire({ windowId: 1, tabId: 5 });
      }),
      { browserTabChanged: true, browserFocusChanged: false },
    );
    assert.partialDeepStrictEqual(
      await observeTab5(() => {
        fx.onActivated.fire({ windowId: 2, tabId: 99 });
      }),
      { browserTabChanged: false, browserFocusChanged: false },
    );
  },
);
