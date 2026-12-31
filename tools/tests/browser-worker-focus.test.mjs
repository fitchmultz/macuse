import assert from "node:assert/strict";
import nodeTest from "node:test";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

nodeTest(
  "worker attributes selection changes to the target and its newly opened tabs",
  async (t) => {
    const fx = await loadWorkerFixture(t);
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
    const fx = await loadWorkerFixture(t);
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
    }
  },
);

nodeTest(
  "worker ignores unrelated third-window focus and detects transient target tab switches",
  async (t) => {
    const fx = await loadWorkerFixture(t);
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
