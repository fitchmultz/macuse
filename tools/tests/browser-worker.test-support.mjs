import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Script } from "node:vm";

const workerURL = new URL("../../browser/worker.js", import.meta.url).href;

export function createEvent() {
  /** @type {Set<(...args: unknown[]) => void>} */
  const listeners = new Set();
  return {
    addListener: listeners.add.bind(listeners),
    removeListener: listeners.delete.bind(listeners),
    /** @param {...unknown} args */
    fire(...args) {
      for (const listener of listeners) {
        listener(...args);
      }
    },
  };
}

/** @param {string | import("node:test").TestContext} test @param {{lastError?: {message?: string}, initialConnectError?: Error, userScriptsDescriptor?: PropertyDescriptor, session?:Map<string,unknown>, url?: URL, version?: string}} [options] */
export async function loadWorkerFixture(test, options = {}) {
  const onStartup = createEvent();
  const onInstalled = createEvent();
  const onConnect = createEvent();
  const onUpdated = createEvent();
  const onRemoved = createEvent();
  const onReplaced = createEvent();
  const onActivated = createEvent();
  const onCreated = createEvent();
  const onFocusChanged = createEvent();
  /** @type {Array<{onMessage: ReturnType<typeof createEvent>, onDisconnect: ReturnType<typeof createEvent>, postMessage: (msg: unknown) => void}>} */
  const ports = [];
  /** @type {unknown[]} */
  const posted = [];
  const runtime = {
    lastError: options.lastError,
    connectError: options.initialConnectError,
    getManifest: () => ({ version: options.version ?? "9.8.7" }),
    onStartup,
    onInstalled,
    onConnect,
    connectNative() {
      if (runtime.connectError !== undefined) {
        throw runtime.connectError;
      }
      const port = {
        onMessage: createEvent(),
        onDisconnect: createEvent(),
        /** @param {unknown} message */
        postMessage(message) {
          posted.push(message);
        },
      };
      ports.push(port);
      return port;
    },
  };
  /** @type {Map<number, Record<string, unknown>>} */
  const tabMap = new Map([
    [
      5,
      {
        id: 5,
        windowId: 1,
        index: 0,
        active: true,
        url: "https://example.org/",
        status: "complete",
      },
    ],
    [
      8,
      {
        id: 8,
        windowId: 1,
        index: 1,
        active: false,
        url: "https://idmsa.apple.com/auth",
        status: "complete",
      },
    ],
  ]);
  const windowsState = {
    list: [{ id: 1, focused: false }],
  };
  /** @type {Map<string,unknown>} */
  const session = new Map(options.session);
  /** @type {(args: Record<string, unknown>) => unknown} */
  let scriptImpl = () => [{ result: { dispatched: true, verified: true } }];
  /** @type {(args: {js:[{code:string}]}) => Promise<unknown[]>} */
  let evalImpl = async ({ js }) => {
    const raw = /** @type {unknown} */ (await new Script(js[0].code).runInNewContext());
    return [{ result: /** @type {unknown} */ (JSON.parse(JSON.stringify(raw))) }];
  };
  const chromeMock = {
    runtime,
    storage: {
      local: { get: async () => ({ enabled: /** @type {boolean | undefined} */ (true) }) },
      session: {
        get: async (/** @type {string} */ key) => ({ [key]: session.get(key) }),
        set: async (/** @type {Record<string,unknown>} */ entries) => {
          for (const [key, value] of Object.entries(entries)) {
            session.set(key, structuredClone(value));
          }
        },
        remove: async (/** @type {string} */ key) => session.delete(key),
      },
    },
    tabs: {
      TAB_ID_NONE: -1,
      onUpdated,
      onRemoved,
      onReplaced,
      onActivated,
      onCreated,
      query: async (/** @type {{active?: boolean, windowId?: number}} */ filter = {}) =>
        [...tabMap.values()].filter(
          (tab) =>
            (filter.active !== true || tab["active"] === true) &&
            (filter.windowId === undefined || tab["windowId"] === filter.windowId),
        ),
      get: async (/** @type {number} */ id) => tabMap.get(id),
      update: async (/** @type {number} */ id, /** @type {Record<string, unknown>} */ props) => {
        const current = tabMap.get(id);
        return current === undefined ? undefined : { ...current, ...props };
      },
      create: async (/** @type {Record<string, unknown>} */ props) => ({ id: 9, ...props }),
      remove: async () => undefined,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged,
      getAll: async () => windowsState.list,
      getLastFocused: async () => ({ id: 1 }),
    },
    scripting: {
      executeScript: async (/** @type {Record<string, unknown>} */ args) => scriptImpl(args),
    },
  };
  if (options.userScriptsDescriptor !== undefined) {
    Object.defineProperty(chromeMock, "userScripts", options.userScriptsDescriptor);
  } else {
    Object.defineProperty(chromeMock, "userScripts", {
      configurable: true,
      get() {
        return {
          getScripts: async () => [],
          execute: (/** @type {{js:[{code:string}]}} */ args) => evalImpl(args),
        };
      },
    });
  }
  Object.defineProperty(globalThis, "chrome", { configurable: true, value: chromeMock });
  if (typeof test !== "string") {
    test.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
  }
  const url = new URL(options.url ?? workerURL);
  url.searchParams.set("test", randomUUID());
  await import(url.href);
  return {
    ports,
    posted,
    tabs: chromeMock.tabs,
    windows: chromeMock.windows,
    localStorage: chromeMock.storage.local,
    sessionStorage: chromeMock.storage.session,
    session,
    tabMap,
    windowsState,
    runtime,
    onStartup,
    onInstalled,
    onConnect,
    onUpdated,
    onRemoved,
    onActivated,
    onCreated,
    onFocusChanged,
    setScriptImpl: (/** @type {(args: Record<string, unknown>) => unknown} */ fn) => {
      scriptImpl = fn;
    },
    setEvalImpl: (/** @type {(args: {js:[{code:string}]}) => Promise<unknown[]>} */ fn) => {
      evalImpl = fn;
    },
    flush: nextTurn,
  };
}

/** @param {Awaited<ReturnType<typeof loadWorkerFixture>>} fx @param {string | undefined} tabId @param {Record<string,unknown>} step */
export async function workerReply(fx, tabId, step) {
  fx.ports[0]?.onMessage.fire({ id: "request", tabId, step });
  await fx.flush();
  assert.equal(fx.posted.length, 1);
  return fx.posted.pop();
}
