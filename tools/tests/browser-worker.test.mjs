import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

function event() {
  /** @type {Set<(...args:unknown[]) => void>} */
  const listeners = new Set();
  return {
    addListener: listeners.add.bind(listeners),
    removeListener: listeners.delete.bind(listeners),
    listeners,
    /** @param {...unknown} args */
    fire(...args) {
      for (const listener of listeners) {
        listener(...args);
      }
    },
  };
}

nodeTest(
  "browser worker pins the tab, waits for commits, and reports transient focus changes",
  async (t) => {
    const onMessage = event();
    const onDisconnect = event();
    const onStartup = event();
    const onUpdated = event();
    const onActivated = event();
    const onFocusChanged = event();
    const postMessage = t.mock.fn();
    const reconnect = event();
    const connectNative = t.mock.fn(() => ({
      onMessage,
      onDisconnect: onDisconnect.listeners.size !== 0 ? reconnect : onDisconnect,
      postMessage,
    }));
    const current = { active: true, id: 5, windowId: 1, index: 0, url: "https://example.org/" };
    const old = { ...current, active: false, id: 8, index: 1, status: "complete" };
    const url = "https://example.org/new";
    const update = t.mock.fn(() => ({ ...old, pendingUrl: url }));
    const create = t.mock.fn(() => ({ id: 9 }));
    const executeScript = t.mock.fn(() => []);
    const execute = t.mock.fn(() => [{ result: { result: { id: "page", tabId: "other" } } }]);
    let permitted = false;
    const userScripts = {
      getScripts() {
        if (!permitted) {
          throw new Error("User scripts disabled");
        }
        return [];
      },
      execute,
    };
    const remove = t.mock.fn();
    const runtime = {
      connectNative,
      onStartup,
      lastError: { message: "Native messaging host not found." },
    };
    const tabs = {
      update,
      create,
      remove,
      onUpdated,
      onActivated,
      onRemoved: event(),
      onReplaced: event(),
      /** @param {number} id */
      get: (id) =>
        Promise.resolve([current, old, { ...old, id: 9, url }].find((tab) => tab.id === id)),
      query: () => [current],
    };
    const windows = {
      onFocusChanged,
      getAll: () => [{ id: 1, focused: false, tabs: [current, old] }],
      getLastFocused: () => Promise.resolve({ id: 1 }),
    };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: { runtime, tabs, windows, userScripts, scripting: { executeScript } },
    });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    await import("../../browser/worker.js");
    onStartup.fire();
    assert.equal(connectNative.mock.callCount(), 1);
    onMessage.fire({
      id: "nav",
      tabId: "8",
      step: { type: "page_navigate", url, timeoutMs: 5000 },
    });
    await nextTurn();
    assert.deepEqual(update.mock.calls[0]?.arguments, [8, { url }]);
    assert.equal(postMessage.mock.callCount(), 0);
    onUpdated.fire(5, { status: "complete" }, current);
    onActivated.fire({ windowId: 1, tabId: 8 });
    onActivated.fire({ windowId: 1, tabId: 5 });
    onFocusChanged.fire(1);
    onFocusChanged.fire(-1);
    await nextTurn();
    assert.equal(postMessage.mock.callCount(), 0);
    onUpdated.fire(8, { status: "complete" }, { ...old, url });
    await nextTurn();
    assert.deepEqual(postMessage.mock.calls[0]?.arguments, [
      {
        id: "nav",
        tabId: "8",
        dispatched: true,
        verified: true,
        url,
        title: "",
        browserFocusChanged: true,
        browserTabChanged: true,
      },
    ]);
    for (const signal of [
      onActivated,
      onFocusChanged,
      onUpdated,
      tabs.onRemoved,
      tabs.onReplaced,
    ]) {
      assert.equal(signal.listeners.size, 0);
    }
    /** @param {object} message */
    async function reply(message) {
      const count = postMessage.mock.callCount();
      onMessage.fire(message);
      await nextTurn();
      assert.equal(postMessage.mock.callCount(), count + 1);
      return postMessage.mock.calls[count]?.arguments;
    }
    const opened = await reply({ id: "new", step: { type: "page_open", url, timeoutMs: 5000 } });
    assert.partialDeepStrictEqual(opened, [
      { tabId: "9", verified: true, browserTabChanged: false },
    ]);
    assert.deepEqual(create.mock.calls[0]?.arguments, [{ active: false, windowId: 1, url }]);
    const close = await reply({ id: "close", tabId: "5", step: { type: "page_close" } });
    assert.partialDeepStrictEqual(close, [
      { error: { code: "focus_required" }, dispatched: false },
    ]);
    assert.equal(remove.mock.callCount(), 0);
    const denied = await reply({
      id: "eval",
      tabId: "5",
      step: { type: "page_eval", expression: "42" },
    });
    assert.partialDeepStrictEqual(denied, [
      { error: { code: "permission_denied" }, dispatched: false },
    ]);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(executeScript.mock.callCount(), 0);
    permitted = true;
    const value = await reply({
      id: "run",
      tabId: "8",
      step: { type: "page_eval", expression: "Promise.resolve({id:'page', tabId:'other'})" },
    });
    assert.partialDeepStrictEqual(execute.mock.calls[0]?.arguments, [
      { target: { tabId: 8 }, world: "USER_SCRIPT" },
    ]);
    assert.partialDeepStrictEqual(value, [
      { id: "run", tabId: "8", result: { id: "page", tabId: "other" } },
    ]);
    const lost = await reply({
      id: "edit",
      tabId: "8",
      step: { type: "page_click", target: { css: "button" } },
    });
    assert.partialDeepStrictEqual(lost, [{ error: { code: "unknown_outcome" }, dispatched: true }]);
    assert.equal(executeScript.mock.callCount(), 1);
    onDisconnect.fire();
    assert.equal(connectNative.mock.callCount(), 2);
    reconnect.fire();
    assert.equal(connectNative.mock.callCount(), 2);
  },
);
