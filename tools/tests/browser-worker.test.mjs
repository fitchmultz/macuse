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
    /** @type {boolean | undefined} */
    let enabled;
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime,
        tabs,
        windows,
        storage: {
          local: { get: () => ({ enabled }) },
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
    onStartup.fire();
    /** @type {boolean[]} */
    const states = [];
    const popup = { postMessage: states.push.bind(states), onDisconnect: event() };
    onConnect.fire(popup);
    onMessage.fire({ id: "" });
    assert.deepEqual(states, [{ status: "connecting" }, { status: "connected" }]);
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
    enabled = false;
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
    enabled = true;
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
      {
        type: "page_enter_code",
        target: { ref: "code" },
        origin: "https://example.org",
        value: "001234",
      },
    ]) {
      const { type } = step;
      const sent = postMessage.mock.callCount();
      const scripts = executeScript.mock.callCount();
      const privateCode = type === "page_enter_code";
      if (type !== "page_tabs") {
        executeScript.mock.mockImplementationOnce(() => [
          {
            result: privateCode
              ? { dispatched: true, verified: true }
              : { matched: true, items: [] },
          },
        ]);
      }
      postMessage.mock.mockImplementationOnce(() => {
        throw new Error(privateCode ? "Could not send private code 001234" : "Reply too large");
      });
      onMessage.fire({ id: type, tabId: type === "page_tabs" ? undefined : "8", step });
      await nextTurn();
      assert.equal(postMessage.mock.callCount(), sent + 2);
      const dispatched = type === "page_click" || privateCode;
      const code = dispatched ? "unknown_outcome" : "action_failed";
      const fallback = postMessage.mock.calls[sent + 1]?.arguments;
      assert.partialDeepStrictEqual(fallback, [{ id: type, dispatched, error: { code } }]);
      const text = JSON.stringify(fallback);
      if (privateCode) {
        assert.doesNotMatch(text, /001234|Could not send private code/u);
      } else {
        assert.match(text, /Reply too large/u);
      }
      assert.equal(executeScript.mock.callCount(), scripts + (type === "page_tabs" ? 0 : 1));
    }
    onDisconnect.fire();
    assert.deepEqual(states, [
      { status: "connecting" },
      { status: "connected" },
      { status: "connecting" },
    ]);
    popup.onDisconnect.fire();
    assert.equal(connectNative.mock.callCount(), 2);
    reconnect.fire();
    assert.equal(connectNative.mock.callCount(), 2);
  },
);

nodeTest(
  "worker guards timeoutMs, storage read errors, dead popups, sync connectNative throws, and parseTabId",
  async (t) => {
    const onMessage = event();
    const onDisconnect = event();
    const onConnect = event();
    const onStartup = event();
    const createTab = t.mock.fn(() => ({ id: 9 }));
    const postNative = t.mock.fn();
    let failConnect = true;
    let failStorage = false;
    let failSessionGet = false;
    const connectNative = t.mock.fn(() => {
      if (failConnect) {
        throw new Error("Native host unavailable");
      }
      return { onMessage, onDisconnect, postMessage: postNative };
    });
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime: {
          connectNative,
          getManifest: () => manifest,
          onStartup,
          onConnect,
        },
        tabs: {
          create: createTab,
          get: async () => ({
            id: 8,
            windowId: 1,
            index: 0,
            active: false,
            url: "https://example.org/",
          }),
          query: async () => [],
          onRemoved: event(),
          onReplaced: event(),
          onActivated: event(),
          onCreated: event(),
        },
        windows: {
          WINDOW_ID_NONE: -1,
          onFocusChanged: event(),
          getAll: async () => [],
          getLastFocused: async () => ({
            id: 1,
            tabs: [{ id: 9, windowId: 1, index: 0, active: true }],
          }),
        },
        storage: {
          local: {
            get: async () => {
              if (failStorage) {
                throw new Error("Storage offline");
              }
              return { enabled: true };
            },
          },
          session: {
            get: async () => {
              if (failSessionGet) {
                throw new Error("Session storage offline");
              }
              return {};
            },
            set: async () => undefined,
            remove: async () => undefined,
          },
        },
        scripting: { executeScript: async () => [] },
      },
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const workerPath = new URL("../../browser/worker.js?remediation=1", import.meta.url).href;
    await import(workerPath);
    assert.equal(connectNative.mock.callCount(), 1);
    /** @type {unknown[]} */
    const earlyStates = [];
    const earlyPopup = {
      postMessage: (/** @type {unknown} */ message) => earlyStates.push(message),
      onDisconnect: event(),
    };
    onConnect.fire(earlyPopup);
    assert.deepEqual(earlyStates, [{ status: "unavailable" }]);
    failConnect = false;
    // Advance the scheduled backoff timer directly to prove scheduleReconnect fired after sync throws.
    t.mock.timers.tick(1000);
    assert.equal(connectNative.mock.callCount(), 3);
    t.mock.timers.reset();
    let popupPosts = 0;
    const deadPopup = {
      postMessage: t.mock.fn(() => {
        popupPosts += 1;
        if (popupPosts > 1) {
          throw new Error("Popup disconnected");
        }
      }),
      onDisconnect: event(),
    };
    onConnect.fire(deadPopup);
    assert.equal(connectNative.mock.callCount(), 3);
    assert.equal(deadPopup.postMessage.mock.callCount(), 1);
    onMessage.fire({ id: "" });
    assert.equal(deadPopup.postMessage.mock.callCount(), 2);

    // Invalid timeoutMs (1e16 exceeds MAX_SAFE_INTEGER) rejected before tabs.create.
    onMessage.fire({
      id: "bad-open",
      step: { type: "page_open", url: "https://example.org/", timeoutMs: 1e16 },
    });
    await nextTurn();
    assert.equal(createTab.mock.callCount(), 0);
    assert.partialDeepStrictEqual(postNative.mock.calls.at(-1)?.arguments, [
      { id: "bad-open", error: { code: "invalid_argument" }, dispatched: false },
    ]);

    // Pre-dispatch storage read failure returns action_failed with dispatched: false.
    failStorage = true;
    onMessage.fire({
      id: "storage-fail",
      tabId: "8",
      step: { type: "page_click", target: { css: "button" } },
    });
    await nextTurn();
    assert.partialDeepStrictEqual(postNative.mock.calls.at(-1)?.arguments, [
      { id: "storage-fail", error: { code: "action_failed" }, dispatched: false },
    ]);
    failStorage = false;

    // Pre-dispatch session storage read failure in page_open returns action_failed, not target_not_found.
    failSessionGet = true;
    onMessage.fire({
      id: "session-open-fail",
      step: { type: "page_open", url: "https://example.org/", timeoutMs: 5000 },
    });
    await nextTurn();
    assert.equal(createTab.mock.callCount(), 0);
    assert.partialDeepStrictEqual(postNative.mock.calls.at(-1)?.arguments, [
      { id: "session-open-fail", error: { code: "action_failed" }, dispatched: false },
    ]);
    failSessionGet = false;

    // Empty and leading-zero tab IDs rejected cleanly.
    for (const badTabId of ["", "01"]) {
      onMessage.fire({ id: `bad-${badTabId}`, tabId: badTabId, step: { type: "page_close" } });
      await nextTurn();
      assert.partialDeepStrictEqual(postNative.mock.calls.at(-1)?.arguments, [
        { id: `bad-${badTabId}`, error: { code: "invalid_argument" }, dispatched: false },
      ]);
    }
    // Subsequent broadcasts skip the dead popup port after postPopup deleted it.
    onDisconnect.fire();
    assert.equal(deadPopup.postMessage.mock.callCount(), 2);
  },
);

nodeTest("evaluate.js rejects non-safe-integer timeoutMs before AbortSignal.timeout", async (t) => {
  const { evaluate } = await import("../../browser/evaluate.js");
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const res = await evaluate(1, "42", 1e16);
  assert.partialDeepStrictEqual(res, { error: { code: "invalid_argument" } });
});

nodeTest(
  "tab-windows reconciles stale shown state, propagates openWindowId read errors, and reports storage write failures",
  async (t) => {
    /** @type {Map<string, unknown>} */
    const session = new Map();
    let failGet = false;
    let failSet = false;
    let failMove = false;
    let failQueryWindow1 = false;
    let missingWindow1 = false;
    let failQueryWindow4 = false;
    /** @type {Record<number, {id:number, windowId:number, index:number, active:boolean}>} */
    const tabsById = {
      5: { id: 5, windowId: 1, index: 0, active: true },
      9: { id: 9, windowId: 1, index: 1, active: false },
    };
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        storage: {
          session: {
            get: async (/** @type {string} */ k) => {
              if (failGet) {
                throw new Error("read failed");
              }
              return { [k]: session.get(k) };
            },
            set: async (/** @type {Record<string, unknown>} */ obj) => {
              if (failSet) {
                throw new Error("write failed");
              }
              for (const [k, v] of Object.entries(obj)) {
                session.set(k, v);
              }
            },
            remove: async (/** @type {string} */ k) => {
              session.delete(k);
            },
          },
        },
        tabs: {
          get: async (/** @type {number} */ id) => {
            const item = tabsById[id];
            return item === undefined ? undefined : { ...item };
          },
          query: async (/** @type {{windowId?: number}} */ { windowId }) => {
            if (failQueryWindow1 && windowId === 1) {
              throw new Error("query failed");
            }
            if (missingWindow1 && windowId === 1) {
              throw new Error("No window with id: 1");
            }
            if (failQueryWindow4 && windowId === 4) {
              throw new Error("query failed");
            }
            return Object.values(tabsById)
              .filter((tab) => tab.windowId === windowId)
              .map((tab) => Object.assign({}, tab));
          },
          move: async (
            /** @type {number} */ id,
            /** @type {{windowId: number, index: number}} */ { windowId, index },
          ) => {
            if (failMove) {
              throw new Error("move failed");
            }
            const item = tabsById[id];
            if (item !== undefined) {
              item.windowId = windowId;
              item.index = index;
              item.active = false;
            }
          },
        },
        windows: {
          getLastFocused: async () => ({ id: 4, tabs: [tabsById[9]] }),
          create: async (/** @type {{tabId: number}} */ { tabId }) => {
            const item = tabsById[tabId];
            if (item !== undefined) {
              item.windowId = 4;
              item.index = 0;
              item.active = true;
            }
            return { id: 4 };
          },
        },
      },
    });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const { moveTab, openWindowId } = await import("../../browser/tab-windows.js");

    // Stale home.shown when tab 9 is actually back in window 1 reconciles and allows page_show.
    session.set("tab:9", { windowId: 1, shown: { windowId: 4, index: 1 } });
    const shown = await moveTab(9, { type: "page_show" });
    assert.partialDeepStrictEqual(shown, { browserWindowId: 4, verified: true, dispatched: true });

    // openWindowId propagates storage read errors instead of swallowing them.
    failGet = true;
    await assert.rejects(openWindowId(), /read failed/u);
    failGet = false;

    // openWindowId falls back when the original window is confirmed closed.
    tabsById[9] = { id: 9, windowId: 4, index: 0, active: true };
    tabsById[5] = { id: 5, windowId: 1, index: 0, active: true };
    session.set("tab:9", { windowId: 1, shown: { windowId: 4, index: 1 } });
    missingWindow1 = true;
    assert.equal(await openWindowId(), 4);
    missingWindow1 = false;

    // openWindowId propagates transient tabs.query errors instead of treating them as closed.
    failQueryWindow1 = true;
    await assert.rejects(openWindowId(), /query failed/u);
    failQueryWindow1 = false;
    tabsById[9] = { id: 9, windowId: 4, index: 0, active: true };

    // putBack preserves verified success even when clearing storage.session fails.
    failSet = true;
    const returned = await moveTab(9, { type: "page_return" });
    assert.partialDeepStrictEqual(returned, {
      browserWindowId: 1,
      dispatched: true,
      verified: true,
    });
    assert.deepEqual(session.get("tab:9"), { windowId: 1, shown: { windowId: 4, index: 1 } });
    failSet = false;

    // detach rolls the tab back immediately if saving fails, even if post-move query fails.
    session.set("tab:9", { windowId: 1 });
    failSet = true;
    failQueryWindow4 = true;
    const rolledBack = await moveTab(9, { type: "page_show" });
    assert.partialDeepStrictEqual(rolledBack, {
      dispatched: true,
      verified: false,
      error: { code: "action_failed" },
    });
    assert.deepEqual(tabsById[9], { id: 9, windowId: 1, index: 1, active: false });
    failQueryWindow4 = false;

    // detach reports unknown_outcome if both saving and rollback fail.
    failMove = true;
    const detached = await moveTab(9, { type: "page_show" });
    assert.partialDeepStrictEqual(detached, {
      dispatched: true,
      verified: false,
      error: { code: "unknown_outcome" },
    });
    failMove = false;
    failSet = false;

    // putBack reconciles stale shown state when the tab is already back home.
    tabsById[9] = { id: 9, windowId: 1, index: 1, active: false };
    session.set("tab:9", { windowId: 1, shown: { windowId: 4, index: 1 } });
    const reconciled = await moveTab(9, { type: "page_return" });
    assert.partialDeepStrictEqual(reconciled, {
      browserWindowId: 1,
      dispatched: false,
      verified: true,
    });
    assert.deepEqual(session.get("tab:9"), { windowId: 1 });

    // A closed original window is reported explicitly and clears stale shown state.
    tabsById[9] = { id: 9, windowId: 4, index: 0, active: true };
    tabsById[5].windowId = 2;
    session.set("tab:9", { windowId: 1, shown: { windowId: 4, index: 1 } });
    const closedOriginal = await moveTab(9, { type: "page_return" });
    assert.partialDeepStrictEqual(closedOriginal, {
      dispatched: false,
      error: { code: "target_not_found" },
    });
    assert.match(JSON.stringify(closedOriginal), /original window closed/iu);
    assert.deepEqual(session.get("tab:9"), { windowId: 4 });
  },
);

nodeTest(
  "popup handles connection status and failed or out-of-order storage and tab requests",
  async (t) => {
    const onMessage = event();
    const onDisconnect = event();
    /** @type {((tabs: unknown[]) => void)[]} */
    const queryResolvers = [];
    const makeEl = () => ({
      textContent: "",
      hidden: false,
      checked: true,
      disabled: true,
      classes: new Set(),
      classList: {
        /** @param {string} name @param {boolean} on */
        toggle(name, on) {
          if (on) {
            this._set.add(name);
          } else {
            this._set.delete(name);
          }
        },
        /** @type {Set<string>} */
        _set: new Set(),
      },
      addEventListener: () => undefined,
    });
    class FakeInput extends Object {}
    class FakeButton extends Object {}
    class FakeHTMLElement extends Object {}
    const toggle = Object.assign(new FakeInput(), makeEl(), {
      /** @type {(() => void) | undefined} */
      onChange: undefined,
      addEventListener(/** @type {string} */ name, /** @type {() => void} */ handler) {
        if (name === "change") {
          this.onChange = handler;
        }
      },
    });
    const retry = Object.assign(new FakeButton(), makeEl(), {
      hidden: true,
      disabled: false,
      /** @type {(() => void) | undefined} */
      onClick: undefined,
      addEventListener(/** @type {string} */ name, /** @type {() => void} */ handler) {
        if (name === "click") {
          this.onClick = handler;
        }
      },
    });
    const sharing = makeEl();
    const connection = makeEl();
    const setup = Object.assign(new FakeHTMLElement(), makeEl());
    const tabs = makeEl();
    /** @type {Map<string, unknown>} */
    const elements = new Map([
      ["#enabled", toggle],
      ["#retry", retry],
      ["#sharing", sharing],
      ["#connection", connection],
      ["#setup", setup],
      ["#tabs", tabs],
    ]);
    let storageReads = 0;
    let resolveStorage = false;
    const onCreated = event();
    const onReplaced = event();
    const onChanged = event();
    const setEnabled = t.mock.fn(async (/** @type {{enabled: boolean}} */ _stored) => {});
    const query = t.mock.fn(
      () =>
        new Promise((resolve) => {
          queryResolvers.push(resolve);
        }),
    );
    Object.defineProperty(globalThis, "HTMLInputElement", { configurable: true, value: FakeInput });
    Object.defineProperty(globalThis, "HTMLButtonElement", {
      configurable: true,
      value: FakeButton,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: FakeHTMLElement,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { querySelector: (/** @type {string} */ sel) => elements.get(sel) ?? null },
    });
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime: { connect: () => ({ onMessage, onDisconnect }) },
        storage: {
          local: {
            get: () => {
              storageReads += 1;
              if (storageReads === 1) {
                throw new Error("Extension context invalidated");
              }
              if (!resolveStorage) {
                return Promise.reject(new Error("storage unavailable"));
              }
              return Promise.resolve({ enabled: false });
            },
            set: setEnabled,
            onChanged,
          },
        },
        tabs: {
          query,
          onCreated,
          onRemoved: event(),
          onReplaced,
          onUpdated: event(),
        },
      },
    });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
      Reflect.deleteProperty(globalThis, "document");
      Reflect.deleteProperty(globalThis, "HTMLInputElement");
      Reflect.deleteProperty(globalThis, "HTMLButtonElement");
      Reflect.deleteProperty(globalThis, "HTMLElement");
    });
    await import("../../browser/popup.js");
    await nextTurn();
    assert.equal(connection.textContent, "Connecting…");
    assert.equal(setup.hidden, true);
    assert.equal(storageReads, 1);
    assert.equal(sharing.textContent, "Sharing status unavailable");
    assert.equal(toggle.disabled, true);
    assert.equal(retry.hidden, true);
    await t.waitFor(() => {
      assert.equal(storageReads, 2);
      assert.equal(retry.hidden, false);
    });
    assert.equal(retry.disabled, false);
    assert.equal(toggle.disabled, true);
    resolveStorage = true;
    retry.onClick?.();
    await t.waitFor(() => {
      assert.equal(storageReads, 3);
      assert.equal(toggle.disabled, false);
    });
    assert.equal(toggle.checked, false);
    assert.equal(sharing.textContent, "Sharing paused");
    assert.equal(retry.hidden, true);
    onMessage.fire({ status: "connecting" });
    assert.equal(connection.textContent, "Connecting…");
    assert.equal(setup.hidden, true);
    onMessage.fire({ status: "connected" });
    assert.equal(connection.textContent, "Connected");
    assert.equal(setup.hidden, true);
    onMessage.fire({ status: "unavailable" });
    assert.equal(connection.textContent, "Not connected");
    assert.equal(setup.hidden, false);
    onMessage.fire({ status: "connected" });
    onDisconnect.fire();
    assert.equal(connection.textContent, "Not connected");
    assert.equal(setup.hidden, false);

    onCreated.fire();
    assert.equal(queryResolvers.length, 2);
    queryResolvers[1]?.([{}, {}, {}]);
    await nextTurn();
    assert.equal(tabs.textContent, "3 open web tabs");
    queryResolvers[0]?.([{}]);
    await nextTurn();
    assert.equal(tabs.textContent, "3 open web tabs");

    await t.test("a synchronous tab query failure appears in the popup", async () => {
      query.mock.mockImplementationOnce(() => {
        throw new Error("Extension context invalidated");
      });
      onCreated.fire();
      await nextTurn();
      assert.equal(tabs.textContent, "Tab count unavailable");
    });
    await t.test("tab replacements update the count", async () => {
      onReplaced.fire(12, 10);
      assert.equal(queryResolvers.length, 3);
      queryResolvers[2]?.([{}]);
      await nextTurn();
      assert.equal(tabs.textContent, "1 open web tab");
    });
    await t.test("saves unlock the switch even without a storage change event", async () => {
      assert.ok(toggle.onChange);
      toggle.checked = true;
      toggle.onChange();
      assert.equal(toggle.disabled, true);
      await nextTurn();
      assert.deepEqual(setEnabled.mock.calls.at(-1)?.arguments, [{ enabled: true }]);
      assert.equal(toggle.disabled, false);
      assert.equal(sharing.textContent, "Sharing allowed");
    });
    await t.test("synchronous save errors restore the prior setting", async () => {
      onChanged.fire({ enabled: { newValue: true } });
      setEnabled.mock.mockImplementationOnce(() => {
        throw new Error("Extension context invalidated");
      });
      toggle.checked = false;
      toggle.onChange?.();
      await nextTurn();
      assert.equal(toggle.checked, true);
      assert.equal(toggle.disabled, false);
      assert.equal(sharing.textContent, "Couldn’t save change");
    });
    await t.test("a stale save cannot overwrite newer storage state", async () => {
      for (const succeed of [false, true]) {
        onChanged.fire({ enabled: { newValue: true } });
        const write = Promise.withResolvers();
        setEnabled.mock.mockImplementationOnce(() => write.promise);
        toggle.checked = false;
        toggle.onChange?.();
        onChanged.fire({ enabled: { newValue: true } });
        if (succeed) {
          write.resolve(undefined);
        } else {
          write.reject(new Error("Write failed"));
        }
        await nextTurn();
        assert.equal(toggle.checked, true);
        assert.equal(toggle.disabled, false);
        assert.equal(sharing.textContent, "Sharing allowed");
      }
    });
  },
);
