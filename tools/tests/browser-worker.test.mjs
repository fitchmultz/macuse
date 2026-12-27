import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Script } from "node:vm";
import manifest from "../../browser/manifest.json" with { type: "json" };
import { pageActions } from "../../lib/browser-actions.mjs";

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
    const onConnect = event();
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
    /** @type {typeof old & { title?: string }} */
    let targetTab = old;
    let documentId = "original";
    const url = "https://example.org/new";
    const update = t.mock.fn(() => ({ ...old, pendingUrl: url }));
    const create = t.mock.fn(() => ({ id: 9 }));
    const executeScript = t.mock.fn(/** @returns {unknown[]} */ () => []);
    // Exercise the worker's generated expression with only fixture data and a JSON round trip.
    const execute = t.mock.fn(
      /** @param {{js:[{code:string}]}} injection */
      async ({ js }) => {
        const result = /** @type {unknown} */ (await new Script(js[0].code).runInNewContext());
        return /** @type {unknown} */ (JSON.parse(JSON.stringify([{ result }])));
      },
    );
    let available = false;
    let permitted = false;
    let supportsExecute = false;
    const userScripts = {
      getScripts() {
        if (!permitted) {
          throw new Error("User scripts disabled");
        }
        return [];
      },
      get execute() {
        return supportsExecute ? execute : undefined;
      },
    };
    const remove = t.mock.fn();
    const runtime = {
      connectNative,
      getManifest: () => manifest,
      onStartup,
      onConnect,
      lastError: { message: "Native messaging host not found." },
    };
    const query = t.mock.fn(() => [current]);
    const tabs = {
      update,
      create,
      remove,
      onUpdated,
      onActivated,
      onCreated: event(),
      onRemoved: event(),
      onReplaced: event(),
      /** @param {number} id */
      get: (id) =>
        Promise.resolve([current, targetTab, { ...old, id: 9, url }].find((tab) => tab.id === id)),
      query,
    };
    const windows = {
      onFocusChanged,
      getAll: () => [{ id: 1, focused: false, tabs: [current, old] }],
      getLastFocused: () => Promise.resolve({ id: 1 }),
    };
    const onChanged = event();
    const settings = Promise.withResolvers();
    const getSettings = t.mock.fn(() => settings.promise);
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime,
        tabs,
        windows,
        storage: {
          onChanged,
          local: { get: getSettings },
          session: {
            set: async () => {
              throw new Error("Session storage unavailable");
            },
          },
        },
        scripting: {
          /** @param {{injectImmediately?:boolean}} injection */
          executeScript: (injection) =>
            injection.injectImmediately === true
              ? [{ documentId, result: { state: "complete" } }]
              : executeScript(),
        },
        get userScripts() {
          return available ? userScripts : undefined;
        },
      },
    });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    await import("../../browser/worker.js");
    assert.equal(getSettings.mock.callCount(), 1);
    onStartup.fire();
    /** @type {boolean[]} */
    const states = [];
    const popup = { postMessage: states.push.bind(states), onDisconnect: event() };
    onConnect.fire(popup);
    onMessage.fire({ id: "" });
    assert.deepEqual(states, [false, true]);
    assert.equal(connectNative.mock.callCount(), 1);
    onMessage.fire({
      id: "nav",
      tabId: "8",
      step: { type: "page_navigate", url, timeoutMs: 5000 },
    });
    await nextTurn();
    assert.equal(update.mock.callCount(), 0);
    onChanged.fire({ enabled: { newValue: true } }, "local");
    settings.resolve({ enabled: false });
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
    documentId = "next";
    targetTab = { ...old, url };
    onUpdated.fire(8, { status: "complete" }, targetTab);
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
    for (const signal of [onActivated, onFocusChanged, tabs.onCreated, onUpdated]) {
      assert.equal(signal.listeners.size, 0);
    }
    // Only permanent cleanup listeners remain after navigation.
    assert.equal(tabs.onRemoved.listeners.size, 1);
    assert.equal(tabs.onReplaced.listeners.size, 1);
    targetTab = old;
    onMessage.fire({
      id: "same",
      tabId: "8",
      step: { type: "page_navigate", url: old.url, timeoutMs: 5000 },
    });
    await nextTurn();
    onUpdated.fire(8, { title: "Old title" }, old);
    await nextTurn();
    assert.equal(postMessage.mock.callCount(), 1);
    onUpdated.fire(8, { status: "loading" }, { ...old, status: "loading" });
    documentId = "reloaded";
    targetTab = { ...old, title: "New title" };
    onUpdated.fire(8, { status: "complete" }, targetTab);
    await nextTurn();
    assert.partialDeepStrictEqual(postMessage.mock.calls[1]?.arguments, [
      { id: "same", verified: true, title: "New title" },
    ]);
    /** @param {object} message */
    async function reply(message) {
      const count = postMessage.mock.callCount();
      onMessage.fire(message);
      await nextTurn();
      assert.equal(postMessage.mock.callCount(), count + 1);
      return postMessage.mock.calls[count]?.arguments;
    }
    onChanged.fire({ enabled: { newValue: false } }, "local");
    onChanged.fire({ enabled: { newValue: true } }, "session");
    onChanged.fire({ other: { newValue: true } }, "local");
    const queries = query.mock.callCount();
    const skipped = await reply({ id: "skip", step: { type: "page_tabs", browser: "Brave" } });
    assert.partialDeepStrictEqual(skipped, [{ id: "skip", browser: "Chrome", skipped: true }]);
    for (const step of [
      { type: "page_tabs" },
      { type: "page_tabs", browser: "Chrome" },
      { type: "page_tabs", capabilitiesOnly: true },
      { type: "page_close" },
    ]) {
      const paused = await reply({ id: step.type, tabId: "8", step });
      assert.partialDeepStrictEqual(paused, [
        { error: { code: "permission_denied" }, dispatched: false },
      ]);
      assert.match(JSON.stringify(paused), /paused.*Allow Macuse in this profile/u);
    }
    assert.equal(query.mock.callCount(), queries);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(getSettings.mock.callCount(), 1);
    onChanged.fire({ enabled: { oldValue: false } }, "local");
    update.mock.mockImplementationOnce(() => {
      documentId = "cached";
      targetTab = { ...old, title: "Cached" };
      onUpdated.fire(8, { status: "complete" }, targetTab);
      return { ...old, pendingUrl: old.url };
    });
    const cached = await reply({
      id: "cached",
      tabId: "8",
      step: { type: "page_navigate", url: old.url, timeoutMs: 5000 },
    });
    assert.partialDeepStrictEqual(cached, [{ id: "cached", verified: true, title: "Cached" }]);
    // A failed session write must not strand or replay the new tab.
    const opened = await reply({ id: "new", step: { type: "page_open", url, timeoutMs: 5000 } });
    assert.partialDeepStrictEqual(opened, [
      { tabId: "9", verified: true, browserTabChanged: false },
    ]);
    assert.deepEqual(create.mock.calls[0]?.arguments, [{ active: false, windowId: 1, url }]);
    assert.equal(create.mock.callCount(), 1);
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
    assert.match(JSON.stringify(denied), /135.*Allow User Scripts/u);
    available = true;
    const revoked = await reply({
      id: "revoked",
      tabId: "5",
      step: { type: "page_eval", expression: "42" },
    });
    assert.partialDeepStrictEqual(revoked, [
      { error: { code: "permission_denied" }, dispatched: false },
    ]);
    assert.equal(execute.mock.callCount(), 0);
    assert.equal(executeScript.mock.callCount(), 0);
    permitted = true;
    const unsupported = await reply({
      id: "unsupported",
      tabId: "5",
      step: { type: "page_eval", expression: "42" },
    });
    assert.partialDeepStrictEqual(unsupported, [
      {
        error: { code: "unsupported_action", message: "page_eval requires Chromium 135 or newer." },
        dispatched: false,
      },
    ]);
    supportsExecute = true;
    const inventory = await reply({ id: "list", step: { type: "page_tabs" } });
    const actions = pageActions.map(({ title }) => title);
    const profile = {
      browser: "Chrome",
      extensionVersion: manifest.version,
      installation: "unpacked",
    };
    assert.partialDeepStrictEqual(inventory, [
      { ...profile, pageEvalAvailable: true, supportedActions: actions, tabs: [{ tabId: "5" }] },
    ]);
    const beforeProbe = query.mock.callCount();
    for (const allowed of [false, true]) {
      permitted = allowed;
      const probe = await reply({
        id: "probe",
        step: { type: "page_tabs", capabilitiesOnly: true },
      });
      assert.deepEqual(probe, [
        {
          ...profile,
          id: "probe",
          pageEvalAvailable: allowed,
          supportedActions: actions.filter((type) => allowed || type !== "page_eval"),
          tabs: [],
        },
      ]);
    }
    assert.equal(query.mock.callCount(), beforeProbe);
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
    const voidResult = await reply({
      id: "void",
      tabId: "8",
      step: { type: "page_eval", expression: "Promise.resolve(undefined)" },
    });
    assert.partialDeepStrictEqual(voidResult, [{ id: "void", result: null, dispatched: true }]);
    execute.mock.mockImplementationOnce(async () => [{ result: {} }]);
    const lostEval = await reply({
      id: "lost",
      tabId: "8",
      step: { type: "page_eval", expression: "42" },
    });
    assert.partialDeepStrictEqual(lostEval, [
      { error: { code: "unknown_outcome" }, dispatched: true },
    ]);
    const lost = await reply({
      id: "edit",
      tabId: "8",
      step: { type: "page_click", target: { css: "button" } },
    });
    assert.partialDeepStrictEqual(lost, [{ error: { code: "unknown_outcome" }, dispatched: true }]);
    assert.equal(executeScript.mock.callCount(), 1);
    const target = { css: "button" };
    for (const step of [
      { type: "page_tabs" },
      { type: "page_read" },
      { type: "page_wait", target },
      { type: "page_click", target },
    ]) {
      const { type } = step;
      const sent = postMessage.mock.callCount();
      const scripts = executeScript.mock.callCount();
      if (type !== "page_tabs") {
        executeScript.mock.mockImplementationOnce(() => [{ result: { matched: true, items: [] } }]);
      }
      postMessage.mock.mockImplementationOnce(() => {
        throw new Error("Reply too large");
      });
      onMessage.fire({ id: type, tabId: type === "page_tabs" ? undefined : "8", step });
      await nextTurn();
      assert.equal(postMessage.mock.callCount(), sent + 2);
      const dispatched = type === "page_click";
      const code = dispatched ? "unknown_outcome" : "action_failed";
      assert.partialDeepStrictEqual(postMessage.mock.calls[sent + 1]?.arguments, [
        { id: type, dispatched, error: { code } },
      ]);
      assert.equal(executeScript.mock.callCount(), scripts + (type === "page_tabs" ? 0 : 1));
    }
    onDisconnect.fire();
    assert.deepEqual(states, [false, true, false]);
    popup.onDisconnect.fire();
    assert.equal(connectNative.mock.callCount(), 2);
    reconnect.fire();
    assert.equal(connectNative.mock.callCount(), 2);
  },
);
