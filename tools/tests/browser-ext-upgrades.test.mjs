import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createContext, runInContext, Script } from "node:vm";
import { runPage } from "../../browser/page.js";
import { toBrowser } from "../../lib/browser-wire.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";

const hostScript = fileURLToPath(new URL("../macuse-browser-host.mjs", import.meta.url));
const workerURL = new URL("../../browser/worker.js", import.meta.url).href;

/** @param {unknown} message */
function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** @param {import('node:stream').Readable} stream */
async function* readNativeFrames(stream) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    assert.ok(Buffer.isBuffer(chunk));
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const end = 4 + buffer.readUInt32LE();
      const raw = buffer.subarray(4, end);
      buffer = buffer.subarray(end);
      yield {
        bytes: raw.length,
        message: /** @type {unknown} */ (JSON.parse(raw.toString("utf8"))),
      };
    }
  }
}

/** @param {import('node:test').TestContext} t */
async function spawnHost(t) {
  const prevHome = process.env.HOME;
  /** @type {{home?: string, child?: import('node:child_process').ChildProcessWithoutNullStreams, exited?: Promise<unknown[]>}} */
  const state = {};
  t.after(async () => {
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    if (
      state.child !== undefined &&
      state.child.exitCode === null &&
      state.child.signalCode === null
    ) {
      state.child.stdin.destroy();
      state.child.stdout.destroy();
      state.child.kill("SIGKILL");
    }
    if (state.exited !== undefined) {
      await state.exited;
    }
    if (state.home !== undefined) {
      await rm(state.home, { recursive: true, force: true });
    }
  });
  const home = await mkdtemp("/tmp/macuse-chunk-");
  state.home = home;
  process.env.HOME = home;
  const dir = join(home, "Library", "Application Support", "macuse", "links");
  const child = spawn(process.execPath, [hostScript], {
    cwd: home,
    env: { ...process.env, TMPDIR: home },
  });
  state.child = child;
  state.exited = once(child, "exit");
  const sock = await t.waitFor(async () => {
    const entry = (await readdir(dir)).find((name) => name.endsWith(".sock"));
    assert.ok(entry !== undefined);
    return join(dir, entry);
  });
  const frames = readNativeFrames(child.stdout);
  const next = async () => {
    const item = await frames.next();
    assert.ok(item.done !== true);
    return item.value;
  };
  assert.deepEqual((await next()).message, { id: "" });
  return { child, sock, next };
}

nodeTest(
  "browser host chunks large ASCII and heavily escaped payloads under Chrome's 1 MiB cap",
  { timeout: 10_000 },
  async (t) => {
    const { child, sock, next } = await spawnHost(t);

    /** @param {Record<string, unknown>} payload */
    const sendSocket = async (payload) => {
      const client = connect(sock);
      client.resume();
      await once(client, "connect");
      client.write(encodeFrame(payload));
      return client;
    };

    // A 1.1 worker only understands complete messages, including at Chrome's exact limit.
    const single = {
      id: "single",
      tabId: "7",
      step: { type: "page_fill", value: "" },
    };
    single.step.value = "x".repeat(toBrowser - Buffer.byteLength(JSON.stringify(single)));
    const singleClient = await sendSocket(single);
    const whole = await next();
    assert.equal(whole.bytes, toBrowser);
    assert.deepEqual(whole.message, single);
    child.stdin.write(encodeFrame({ id: single.id, dispatched: true, verified: true }));
    await once(singleClient, "close");

    for (const [id, value] of /** @type {const} */ ([
      ["large-b64", "A".repeat(1_300_000)],
      ["large-escaped", '"\\'.repeat(400_000)],
    ])) {
      const payload = {
        id,
        tabId: "7",
        step: {
          type: "page_upload",
          target: { css: "input[type=file]" },
          files: [{ name: "doc.pdf", mimeType: "application/pdf", base64: value }],
        },
      };
      const client = await sendSocket(payload);
      const first = await next();
      assert.ok(isObject(first.message) && typeof first.message.__macuseChunk === "string");
      assert.ok(isObject(first.message) && typeof first.message.total === "number");
      const total = first.message.total;
      const chunkId = first.message.__macuseChunk;
      assert.ok(total >= 2, `expected chunking for ${id}`);
      /** @type {string[]} */
      const parts = Array.from({ length: total }, () => "");
      const collect = (/** @type {{bytes: number, message: unknown}} */ frame) => {
        assert.ok(frame.bytes < toBrowser, `frame ${frame.bytes} exceeded 1 MiB`);
        assert.ok(isObject(frame.message));
        assert.equal(frame.message.__macuseChunk, chunkId);
        assert.equal(frame.message.total, total);
        assert.ok(
          typeof frame.message.index === "number" && typeof frame.message.slice === "string",
        );
        parts[frame.message.index] = frame.message.slice;
      };
      collect(first);
      for (let i = 1; i < total; i += 1) {
        collect(await next());
      }
      assert.deepEqual(JSON.parse(parts.join("")), payload);
      child.stdin.write(encodeFrame({ id, dispatched: true, verified: true, count: 1 }));
      await once(client, "close");
    }
  },
);

function createEvent() {
  /** @type {Set<(...args: unknown[]) => void>} */
  const listeners = new Set();
  return {
    listeners,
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

/** @param {string} caseName @param {{lastError?: {message?: string}, userScriptsDescriptor?: PropertyDescriptor, session?:Map<string,unknown>}} [options] */
async function loadWorkerFixture(caseName, options = {}) {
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
    getManifest: () => ({ version: "9.8.7" }),
    onStartup,
    onInstalled,
    onConnect,
    connectNative() {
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
      local: { get: async () => ({ enabled: true }) },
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
            (filter.active !== true || tab.active === true) &&
            (filter.windowId === undefined || tab.windowId === filter.windowId),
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
  await import(`${workerURL}?case=${caseName}`);
  const flush = async () => {
    await nextTurn();
    await nextTurn();
    await nextTurn();
  };
  return {
    ports,
    posted,
    tabs: chromeMock.tabs,
    windows: chromeMock.windows,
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
    flush,
  };
}

/** @param {Awaited<ReturnType<typeof loadWorkerFixture>>} fx @param {string | undefined} tabId @param {Record<string,unknown>} step */
async function workerReply(fx, tabId, step) {
  fx.ports[0]?.onMessage.fire({ id: "request", tabId, step });
  await fx.flush();
  assert.equal(fx.posted.length, 1);
  return fx.posted.pop();
}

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
  "private code injection validates its wire fields, pins the tab and omits inputs",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("code-wire");
    const step = {
      type: "page_enter_code",
      timeoutMs: 500,
      target: { ref: "element" },
      origin: "https://example.org",
      value: "001234",
    };
    const inject = t.mock.fn(() => [{ result: { dispatched: true, verified: true, ...step } }]);
    fx.setScriptImpl(inject);
    const tab = fx.tabMap.get(5);
    fx.tabMap.set(5, { ...tab, url: "http://example.org/sign-in" });
    assert.partialDeepStrictEqual(
      await workerReply(fx, "5", { ...step, origin: "http://example.org" }),
      { error: { code: "invalid_argument" }, dispatched: false },
    );
    fx.tabMap.set(5, { ...tab, url: "https://example.org/" });
    for (const extra of [
      { origin: "https://example.org/path" },
      { origin: undefined },
      { target: { ref: "", css: "input" } },
      { target: { ref: "element", name: "Input" } },
      { target: { css: "input" } },
      { label: "Input" },
      { frame: ["iframe"] },
      { value: "" },
      { value: "123x" },
      { value: 123 },
    ]) {
      assert.partialDeepStrictEqual(await workerReply(fx, "5", { ...step, ...extra }), {
        error: { code: "invalid_argument" },
        dispatched: false,
      });
    }
    assert.partialDeepStrictEqual(
      await workerReply(fx, "5", { ...step, origin: "https://other.test" }),
      {
        error: { code: "target_changed" },
        dispatched: false,
      },
    );
    assert.equal(inject.mock.callCount(), 0);
    assert.deepEqual(await workerReply(fx, "5", step), {
      id: "request",
      tabId: "5",
      dispatched: true,
      verified: true,
      browserTabChanged: false,
      browserFocusChanged: false,
    });
    assert.partialDeepStrictEqual(inject.mock.calls[0]?.arguments, [
      { target: { tabId: 5 }, args: [step] },
    ]);
    for (const origin of [
      "http://127.42.3.1:8080",
      "http://[::1]",
      "http://localhost",
      "http://auth.localhost.",
    ]) {
      fx.tabMap.set(5, { ...tab, url: `${origin}/sign-in` });
      assert.partialDeepStrictEqual(await workerReply(fx, "5", { ...step, origin }), {
        dispatched: true,
        verified: true,
      });
    }
    fx.tabMap.set(5, { ...tab, url: "https://example.org/" });
    for (const fail of [
      () => [{ error: step.value }],
      () => [
        { result: { dispatched: true, error: { code: "action_failed", message: step.value } } },
      ],
      () => {
        throw new Error(step.value);
      },
    ]) {
      fx.setScriptImpl(fail);
      const reply = await workerReply(fx, "5", step);
      assert.partialDeepStrictEqual(reply, {
        error: { code: "unknown_outcome" },
        dispatched: true,
      });
      assert.ok(!JSON.stringify(reply).includes(step.value));
    }
    assert.equal(fx.session.size, 0);
  },
);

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
    assert.ok(isObject(reply) && isUnknownArray(reply.tabs));
    const pending = reply.tabs.find((tab) => isObject(tab) && tab.tabId === "12");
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
  "worker reassembles out-of-order chunks, ignores duplicates, and cleans up on disconnect",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("chunk-reassemble");
    const full = JSON.stringify({
      id: "chunked-1",
      tabId: "8",
      step: {
        type: "page_upload",
        target: { css: "input" },
        files: [{ name: "a.txt", mimeType: "text/plain", base64: "YQ==" }],
      },
    });
    const mid = Math.floor(full.length / 2);
    const port = fx.ports[0];
    assert.ok(port !== undefined);
    // Out of order + duplicate + invalid chunk.
    port.onMessage.fire({ __macuseChunk: "bad", index: 0, total: 999, slice: "x" });
    port.onMessage.fire({ __macuseChunk: "c1", index: 1, total: 2, slice: full.slice(mid) });
    port.onMessage.fire({ __macuseChunk: "c1", index: 1, total: 2, slice: "ignored" });
    assert.equal(fx.posted.length, 0);
    port.onMessage.fire({ __macuseChunk: "c1", index: 0, total: 2, slice: full.slice(0, mid) });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "chunked-1",
      dispatched: true,
      verified: true,
    });
    // Partial chunk dropped across disconnect must not leak into next port.
    port.onMessage.fire({ id: "" });
    port.onMessage.fire({ __macuseChunk: "c2", index: 0, total: 2, slice: full.slice(0, mid) });
    port.onDisconnect.fire();
    assert.equal(fx.ports.length, 2);
    fx.ports[1]?.onMessage.fire({
      __macuseChunk: "c2",
      index: 1,
      total: 2,
      slice: full.slice(mid),
    });
    await fx.flush();
    assert.equal(fx.posted.length, 1);
  },
);

/** @param {import("node:test").TestContext} t */
function mockNavigationTimers(t) {
  // Node's built-in AbortSignal.timeout bypasses the test runner's virtual clock.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (/** @type {number} */ ms) => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), ms);
    return deadline.signal;
  });
}

nodeTest("long navigation and eval stay pending until the browser deadline", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const fx = await loadWorkerFixture("long-deadlines");
  const timeoutMs = 2 ** 31;
  // Browser AbortSignal.timeout supports safe integers; Node's version overflows.
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", (/** @type {number} */ ms) => {
    assert.equal(ms, timeoutMs);
    return deadline.signal;
  });
  const url = "https://app.example/";
  fx.tabMap.set(9, { id: 9, windowId: 1, active: false, pendingUrl: url, status: "loading" });
  const execute = t.mock.fn(() => Promise.withResolvers().promise);
  fx.setEvalImpl(execute);
  const port = fx.ports[0];
  assert.ok(port);
  port.onMessage.fire({ id: "open", step: { type: "page_open", url, timeoutMs } });
  port.onMessage.fire({
    id: "eval",
    tabId: "8",
    step: { type: "page_eval", expression: "42", timeoutMs },
  });
  await fx.flush();
  await delay(10);
  assert.equal(execute.mock.callCount(), 1);
  assert.deepEqual(fx.posted, []);
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  await fx.flush();
  assert.equal(fx.posted.length, 2);
  for (const reply of fx.posted) {
    assert.partialDeepStrictEqual(reply, { dispatched: true, error: { code: "unknown_outcome" } });
  }
  assert.equal(fx.onUpdated.listeners.size, 0);
  assert.equal(execute.mock.callCount(), 1);
});

nodeTest(
  "navigation observes a late commit and DOM readiness without waiting for load",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    mockNavigationTimers(t);
    const fx = await loadWorkerFixture("nav-late-commit");
    const old = "https://app.example/";
    const next = "https://other.example/";
    for (const [id, requested, committed] of /** @type {const} */ ([
      ["open", next, next],
      ["navigate", next, next],
      ["reload", old, old],
      ["redirect", next, old],
    ])) {
      const opening = id === "open";
      const tabId = opening ? 9 : 8;
      const original = { id: tabId, windowId: 1, active: false, url: opening ? "" : old };
      fx.tabMap.set(
        tabId,
        opening
          ? { ...original, status: "loading", pendingUrl: requested }
          : { ...original, status: "complete" },
      );
      const document = Object.assign(new EventTarget(), { readyState: "loading" });
      let committedNow = false;
      const probe = t.mock.fn(
        /** @param {Record<string, unknown>} injection */ async (injection) => {
          const { target, func, args, injectImmediately } = injection;
          assert.deepEqual(target, { tabId });
          assert.equal(injectImmediately, true);
          const documentId = committedNow ? "new" : "original";
          const result = /** @type {unknown} */ (
            await runInContext(
              `(${String(func)})(...args)`,
              createContext({
                args: args ?? [],
                performance,
                document: committedNow ? document : { readyState: "complete" },
              }),
            )
          );
          return [{ documentId, result }];
        },
      );
      fx.setScriptImpl(probe);
      fx.ports[0]?.onMessage.fire({
        id,
        ...(opening ? {} : { tabId: String(tabId) }),
        step: { type: opening ? "page_open" : "page_navigate", url: requested, timeoutMs: 120 },
      });
      await fx.flush();
      const pending = { ...original, status: "loading", pendingUrl: requested };
      fx.tabMap.set(tabId, pending);
      fx.onUpdated.fire(tabId, { status: "loading" }, pending);
      t.mock.timers.tick(100);
      await fx.flush();
      assert.equal(fx.posted.length, 0);
      assert.equal(probe.mock.callCount(), opening ? 0 : 1);
      committedNow = true;
      const tab = { ...original, status: "loading", url: committed };
      fx.tabMap.set(tabId, tab);
      fx.onUpdated.fire(tabId, { status: "loading" }, tab);
      await fx.flush();
      assert.equal(fx.posted.length, 0);
      document.readyState = "interactive";
      document.dispatchEvent(new Event("readystatechange"));
      await fx.flush();
      assert.partialDeepStrictEqual(fx.posted.pop(), {
        id,
        tabId: String(tabId),
        verified: true,
        url: committed,
        browserTabChanged: false,
      });
      assert.equal(fx.onUpdated.listeners.size, 0);
    }
  },
);

nodeTest("navigation distinguishes a missing document from a resumed or unknown one", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  mockNavigationTimers(t);
  const fx = await loadWorkerFixture("nav-recovered-document");
  const update = t.mock.method(fx.tabs, "update");
  t.mock.method(performance, "now", () => 100);
  const original = { id: 8, windowId: 1, url: "https://app.example/", status: "complete" };
  for (const [id, state, verified] of /** @type {const} */ ([
    ["error-recovered", {}, true],
    ["error-no-content", {}, false],
    ["error-no-id", {}, false],
    ["no-probe", {}, false],
    ["discarded", { discarded: true }, true],
    ["frozen-unchanged", { frozen: true }, false],
    ["frozen-recovered", { frozen: true }, true],
    ["frozen-next", { frozen: true }, true],
    ["frozen-resumed", { frozen: true }, false],
    ["frozen-fragment", { frozen: true }, true],
  ])) {
    const initial = { ...original, ...state };
    const suspended = "discarded" in state || "frozen" in state;
    let url = original.url;
    if (id === "frozen-next" || id === "frozen-resumed") {
      url = "https://next.example/";
    } else if (id === "frozen-fragment") {
      url = `${original.url}#target`;
    }
    fx.tabMap.set(8, initial);
    const execute = t.mock.fn(() => {
      if (fx.tabMap.get(8) === initial) {
        if (suspended) {
          return Promise.withResolvers().promise;
        }
        throw new Error(
          id === "no-probe" ? "Cannot find context" : "Frame with ID 0 is showing error page",
        );
      }
      const fresh = id === "frozen-recovered" || id === "frozen-next";
      const timeOrigin = performance.timeOrigin + (fresh ? 101 : 99);
      if (id === "frozen-recovered") {
        const refrozen = { ...original, frozen: true };
        fx.tabMap.set(8, refrozen);
        fx.onUpdated.fire(8, { frozen: true }, refrozen);
      }
      return [
        {
          documentId: id === "error-no-id" ? undefined : "current",
          result: { state: "interactive", timeOrigin },
        },
      ];
    });
    fx.setScriptImpl(execute);
    update.mock.resetCalls();
    fx.ports[0]?.onMessage.fire({
      id,
      tabId: "8",
      step: { type: "page_navigate", url, timeoutMs: 120 },
    });
    await fx.flush();
    assert.equal(update.mock.callCount(), 1, id);
    if (suspended) {
      fx.onUpdated.fire(8, { status: "loading" }, initial);
      await fx.flush();
      assert.equal(execute.mock.callCount(), 0, id);
    }
    if (id !== "error-no-content") {
      // A resumed page can change its own URL even if the request returned 204.
      const current = {
        ...original,
        url: id === "frozen-resumed" ? `${original.url}resumed` : url,
        status: "loading",
        frozen: false,
        discarded: false,
      };
      fx.tabMap.set(8, current);
      fx.onUpdated.fire(
        8,
        suspended ? { frozen: false, discarded: false } : { status: "loading" },
        current,
      );
      await fx.flush();
    }
    t.mock.timers.tick(120);
    await fx.flush();
    assert.partialDeepStrictEqual(
      fx.posted.pop(),
      verified
        ? { id, tabId: "8", verified, url }
        : { id, tabId: "8", dispatched: true, error: { code: "unknown_outcome" } },
    );
  }
});

nodeTest("navigation never dispatches after its initial document check expires", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  mockNavigationTimers(t);
  const fx = await loadWorkerFixture("nav-old-document-unavailable");
  const update = t.mock.method(fx.tabs, "update");
  for (const id of ["timeout", "closed", "replaced"]) {
    const before = Promise.withResolvers();
    fx.setScriptImpl(() => before.promise);
    fx.ports[0]?.onMessage.fire({
      id,
      tabId: "8",
      step: { type: "page_navigate", url: "https://app.example/", timeoutMs: 120 },
    });
    await fx.flush();
    if (id === "closed") {
      fx.tabs.onRemoved.fire(8);
    } else if (id === "replaced") {
      fx.tabs.onReplaced.fire(9, 8);
    } else {
      t.mock.timers.tick(120);
    }
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.pop(), {
      id,
      tabId: "8",
      dispatched: false,
      error: { code: "action_failed" },
    });
    before.resolve([{ documentId: "old", result: { state: "complete" } }]);
    await fx.flush();
    assert.equal(update.mock.callCount(), 0);
    assert.equal(fx.onUpdated.listeners.size, 0);
    assert.equal(fx.posted.length, 0);
  }
});

nodeTest("navigation rejects an unchanged document, but preserves fragment changes", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  mockNavigationTimers(t);
  const fx = await loadWorkerFixture("nav-old-document");
  const old = { id: 8, windowId: 1, url: "https://app.example/", status: "complete" };
  fx.setScriptImpl(() => [
    {
      documentId:
        fx.tabMap.get(8)?.url === "https://app.example/no-document-id" ? undefined : "original",
      result: { state: "complete" },
    },
  ]);
  for (const [id, url] of [
    ["unchanged", old.url],
    ["reload", old.url],
    ["download", "https://download.example/"],
    ["pending", "https://pending.example/"],
    ["no-document-id", "https://app.example/no-document-id"],
    ["fragment", `${old.url}#target`],
  ]) {
    fx.tabMap.set(8, old);
    fx.ports[0]?.onMessage.fire({
      id,
      tabId: "8",
      step: { type: "page_navigate", url, timeoutMs: 120 },
    });
    await fx.flush();
    if (id === "pending") {
      const pending = { ...old, url, pendingUrl: "https://next.example/" };
      fx.tabMap.set(8, pending);
      fx.onUpdated.fire(8, { status: "complete" }, pending);
    } else if (id === "fragment" || id === "no-document-id") {
      const tab = { ...old, url };
      fx.tabMap.set(8, tab);
      fx.onUpdated.fire(8, { url }, tab);
    } else if (id !== "unchanged") {
      fx.onUpdated.fire(8, { status: "loading" }, { ...old, status: "loading" });
      fx.onUpdated.fire(8, { status: "complete" }, old);
    }
    await fx.flush();
    t.mock.timers.tick(120);
    await fx.flush();
    assert.partialDeepStrictEqual(
      fx.posted.pop(),
      id === "fragment"
        ? { id, verified: true, url }
        : { id, dispatched: true, error: { code: "unknown_outcome" } },
    );
  }
});

nodeTest("navigation rechecks the active document after an outstanding DOM probe", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  mockNavigationTimers(t);
  const fx = await loadWorkerFixture("nav-probe-redirect");
  const url = "https://slow.example/app";
  const destination = "https://next.example/";
  for (const [id, change] of /** @type {const} */ ([
    ["pending", { pendingUrl: destination }],
    ["redirected", { url: destination }],
    ["replaced", {}],
    ["stable", { title: "Fresh title" }],
  ])) {
    const loading = { id: 9, windowId: 1, url, status: "loading", title: "Intermediate" };
    fx.tabMap.set(9, loading);
    const probe = Promise.withResolvers();
    const replacement = Promise.withResolvers();
    const execute = t.mock.fn(() => replacement.promise);
    execute.mock.mockImplementationOnce(() => probe.promise);
    fx.setScriptImpl(execute);
    fx.ports[0]?.onMessage.fire({ id, step: { type: "page_open", url, timeoutMs: 120 } });
    await fx.flush();
    assert.equal(execute.mock.callCount(), 1);
    fx.tabMap.set(9, { ...loading, ...change });
    if (id === "replaced") {
      fx.onUpdated.fire(9, { status: "loading" }, loading);
    }
    probe.resolve([{ documentId: "initial", result: { state: "interactive" } }]);
    await fx.flush();
    if (id === "stable") {
      assert.partialDeepStrictEqual(fx.posted.pop(), {
        id,
        verified: true,
        url,
        title: "Fresh title",
      });
    } else {
      assert.equal(fx.posted.length, 0, id);
      t.mock.timers.tick(120);
      await fx.flush();
      assert.partialDeepStrictEqual(fx.posted.pop(), { id, error: { code: "unknown_outcome" } });
    }
    replacement.resolve([{ documentId: "new", result: { state: "complete" } }]);
    await fx.flush();
    assert.equal(fx.posted.length, 0);
  }
});

nodeTest(
  "navigation separates Chromium error pages from legitimate restricted pages",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("nav-browser-errors");
    mockNavigationTimers(t);
    const errorPage = "Frame with ID 0 is showing error page";
    for (const [id, message] of /** @type {const} */ ([
      ["error", errorPage],
      ["frame-error", `${errorPage}.`],
      ["denied", "Cannot access contents of the page. Extension manifest must request permission."],
      ["store-error", errorPage],
      ["store", "The extensions gallery cannot be scripted."],
      ["store-removed", "Frame with ID 0 was removed."],
    ])) {
      const url = id.startsWith("store")
        ? "https://chromewebstore.google.com/"
        : "https://app.example/";
      const navigate = id === "frame-error";
      const tabId = navigate ? 8 : 9;
      const committed = { id: tabId, windowId: 1, status: "complete", url, title: errorPage };
      if (!navigate) {
        fx.tabMap.set(tabId, committed);
      }
      const execute = t.mock.fn(() => {
        if (navigate) {
          return fx.tabMap.get(tabId) === committed
            ? [{ error: message }]
            : [{ documentId: "original", result: { state: "complete" } }];
        }
        throw new Error(message);
      });
      fx.setScriptImpl(execute);
      fx.ports[0]?.onMessage.fire({
        id,
        ...(navigate ? { tabId: String(tabId) } : {}),
        step: { type: navigate ? "page_navigate" : "page_open", url, timeoutMs: 120 },
      });
      await fx.flush();
      if (navigate) {
        fx.tabMap.set(tabId, committed);
        fx.onUpdated.fire(tabId, { status: "complete" }, committed);
        await fx.flush();
      }
      t.mock.timers.tick(120);
      await fx.flush();
      const reply = fx.posted.pop();
      if (id.endsWith("error")) {
        assert.partialDeepStrictEqual(reply, {
          id,
          tabId: String(tabId),
          dispatched: true,
          verified: false,
          error: {
            code: "action_failed",
            message: "The browser displayed an error page instead of the requested page.",
          },
        });
      } else if (id === "store-removed") {
        assert.partialDeepStrictEqual(reply, { id, error: { code: "unknown_outcome" } });
      } else {
        assert.partialDeepStrictEqual(reply, {
          id,
          tabId: "9",
          dispatched: true,
          verified: false,
          url,
          title: errorPage,
        });
        assert.ok(isObject(reply) && !Object.hasOwn(reply, "error"));
      }
      assert.equal(execute.mock.callCount(), navigate ? 2 : 1);
    }
  },
);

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
  "linked page_eval preserves dispatch evidence through the native host and session",
  { timeout: 10_000 },
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const { child, next } = await spawnHost(t);
    const fx = await loadWorkerFixture("eval-session");
    const session = new MacuseSession();
    t.after(() => session.stop());
    async function relay() {
      const { message } = await next();
      fx.ports[0]?.onMessage.fire(message);
      await fx.flush();
      child.stdin.write(encodeFrame(fx.posted.at(-1)));
      assert.ok(isObject(message) && isObject(message.step));
      return message.step;
    }
    /** @param {string} expression */
    async function evaluate(expression) {
      const pending = session.callTool("macuse_act", {
        tabId: "8",
        action: { type: "page_eval", expression },
      });
      const first = await relay();
      if (first.type === "page_tabs") {
        assert.equal(first.capabilitiesOnly, true);
        await relay();
      }
      return (await pending).structuredContent;
    }
    const runtime = await evaluate(
      '(() => { globalThis.changed = true; throw new SyntaxError("runtime"); })()',
    );
    assert.partialDeepStrictEqual(runtime, {
      dispatched: true,
      steps: [{ dispatched: true, status: "failed", error: { code: "action_failed" } }],
    });
    assert.notEqual(runtime.outcome, "not_dispatched");
    assert.partialDeepStrictEqual(await evaluate("1+"), {
      dispatched: false,
      outcome: "not_dispatched",
      error: { code: "action_failed" },
    });
    fx.setEvalImpl(async () => [{ error: "Frame with ID 0 was removed." }]);
    assert.partialDeepStrictEqual(await evaluate("location.reload()"), {
      dispatched: true,
      outcome: "unknown",
      error: { code: "unknown_outcome" },
    });
    const execute = t.mock.fn(async () => {
      throw new Error("Cannot find context after navigation");
    });
    fx.setEvalImpl(execute);
    assert.partialDeepStrictEqual(await evaluate("location.reload()"), {
      dispatched: true,
      outcome: "unknown",
      error: { code: "unknown_outcome" },
    });
    fx.tabMap.set(8, { ...fx.tabMap.get(8), url: "https://chromewebstore.google.com/detail/test" });
    assert.partialDeepStrictEqual(await evaluate("42"), {
      dispatched: false,
      outcome: "not_dispatched",
      error: { code: "permission_denied" },
    });
    assert.equal(execute.mock.callCount(), 1);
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

nodeTest(
  "worker registers onInstalled and backs off rapid crash loops while keeping idle exits alive",
  async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("reconnect-backoff", {
      lastError: { message: "Native host has exited." },
    });
    assert.equal(fx.onStartup.listeners.size, 1);
    assert.equal(fx.onInstalled.listeners.size, 1);

    // Two idle handshake-only host exits spaced >= 5s apart keep reconnecting immediately.
    fx.ports[0]?.onMessage.fire({ id: "" });
    t.mock.timers.tick(6_000);
    fx.ports[0]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 2);
    fx.ports[1]?.onMessage.fire({ id: "" });
    t.mock.timers.tick(6_000);
    fx.ports[1]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 3);

    // A request replied to just before each crash must not reset the backoff.
    const request = { id: "list", step: { type: "page_tabs" } };
    fx.ports[2]?.onMessage.fire(request);
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.pop(), {
      id: request.id,
      tabs: [{ tabId: "5" }, { tabId: "8" }],
    });
    t.mock.timers.tick(5);
    fx.ports[2]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 3);
    t.mock.timers.tick(249);
    assert.equal(fx.ports.length, 3);
    t.mock.timers.tick(1);
    assert.equal(fx.ports.length, 4);
    fx.ports[3]?.onMessage.fire(request);
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.pop(), { id: request.id });
    t.mock.timers.tick(5);
    fx.ports[3]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 4);
    t.mock.timers.tick(999);
    assert.equal(fx.ports.length, 4);
    t.mock.timers.tick(1);
    assert.equal(fx.ports.length, 5);
    fx.ports[4]?.onMessage.fire({ id: "" });
    t.mock.timers.tick(5_000);
    fx.ports[4]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 6);
    fx.onInstalled.fire();
    assert.equal(fx.ports.length, 6);
  },
);

/** Minimal self-contained DOM VM harness executing the exact serialized runPage(). */
function createDomFixture() {
  const code = `
    class Event {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
        this.composed = Boolean(init.composed);
        this.defaultPrevented = false;
        this.target = null;
      }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    }
    class InputEvent extends Event {
      constructor(type, init = {}) { super(type, init); this.inputType = init.inputType ?? ""; }
    }
    class MouseEvent extends Event {
      constructor(type, init = {}) { super(type, init); this.button = init.button ?? 0; this.buttons = init.buttons ?? 0; }
    }
    class PointerEvent extends MouseEvent {
      constructor(type, init = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
        this.pointerType = init.pointerType ?? "";
        this.isPrimary = Boolean(init.isPrimary);
      }
    }
    class KeyboardEvent extends Event {
      constructor(type, init = {}) {
        super(type, init);
        this.key = init.key ?? "";
        this.altKey = Boolean(init.altKey);
        this.ctrlKey = Boolean(init.ctrlKey);
        this.metaKey = Boolean(init.metaKey);
        this.shiftKey = Boolean(init.shiftKey);
      }
    }
    class File {
      constructor(parts, name, opts = {}) {
        this.name = name;
        this.type = opts.type ?? "";
        this.bytes = parts[0];
        this.size = parts[0]?.byteLength ?? 0;
      }
    }
    class DataTransfer {
      constructor() {
        const list = [];
        this.items = { add: (file) => list.push(file) };
        this.files = list;
      }
    }
    class Node {
      constructor() { this.parentElement = null; this.childNodes = []; this.ownerDocument = null; this._connected = true; }
      get isConnected() {
        let n = this;
        while (n) {
          if (!n._connected) return false;
          n = n.parentElement ?? (n.host ?? null);
        }
        return true;
      }
      getRootNode() {
        let n = this;
        while (n.parentElement) n = n.parentElement;
        return n._root ?? this.ownerDocument;
      }
    }
    class Text extends Node {
      constructor(data) { super(); this.data = data; this.nodeType = 3; }
      get textContent() { return this.data; }
      set textContent(v) { this.data = String(v); }
    }
    class ShadowRoot extends Node {
      constructor(host) { super(); this.host = host; this.children = []; this.ownerDocument = host.ownerDocument; }
      append(...nodes) {
        for (const el of nodes) {
          el.parentElement = null;
          el._root = this;
          el.ownerDocument = this.ownerDocument;
          if (el instanceof Element) this.children.push(el);
          this.childNodes.push(el);
        }
      }
      querySelectorAll(css) { return matchAll(this.children, css); }
      getElementById(id) { return walk(this.children).find((el) => el.attrs.id === id) ?? null; }
    }
    class Element extends Node {
      constructor(tag, attrs = {}) {
        super();
        this.localName = tag.toLowerCase();
        this.nodeType = 1;
        this.attrs = { ...attrs };
        this.children = [];
        this.shadowRoot = null;
        this.style = { display: "", visibility: "", whiteSpace: "", overflowX: "", overflowY: "" };
        this.listeners = new Map();
        this.events = [];
        this.scrollTop = 0;
        this.scrollLeft = 0;
        this.scrollHeight = 0;
        this.scrollWidth = 0;
        this.clientHeight = 0;
        this.clientWidth = 0;
        this.scrolledIntoView = null;
        this.focused = false;
        this.clicked = 0;
        this.isContentEditable = false;
        this.textRectCount = 1;
        this.assignedSlot = null;
      }
      append(...nodes) {
        const setDoc = (node, owner) => {
          node.ownerDocument = owner;
          for (const child of node.childNodes ?? []) setDoc(child, owner);
        };
        for (const n of nodes) {
          setDoc(n, this.ownerDocument);
          if (n instanceof Element) {
            n.parentElement = this;
            this.children.push(n);
          } else {
            n.parentElement = this;
          }
          this.childNodes.push(n);
        }
        return this;
      }
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? String(this.attrs[k]) : null; }
      getAttributeNS(_ns, k) { return this.getAttribute(k); }
      hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
      get textContent() { return this.childNodes.map((n) => n.textContent ?? "").join(""); }
      set textContent(v) { this.childNodes = [Object.assign(new Text(String(v)), { ownerDocument: this.ownerDocument, parentElement: this })]; this.children = []; }
      get innerText() { return this.textContent; }
      get id() { return this.attrs.id ?? ""; }
      get className() { return this.attrs.class ?? ""; }
      attachShadow() { this.shadowRoot = new ShadowRoot(this); return this.shadowRoot; }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatchEvent(ev) {
        ev.target = this;
        this.events.push({ type: ev.type, inputType: ev.inputType, key: ev.key, altKey: ev.altKey, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, shiftKey: ev.shiftKey });
        for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
        if (ev.bubbles && this.parentElement) this.parentElement.dispatchEvent(ev);
        return !ev.defaultPrevented;
      }
      focus(opts) { this.focused = opts ?? true; this.ownerDocument.activeElement = this; }
      click() { this.clicked += 1; this.events.push({ type: "native-click" }); }
      scrollIntoView(opts) { this.scrolledIntoView = opts; }
      scrollBy(opts) { this.scrollLeft += opts.left ?? 0; this.scrollTop += opts.top ?? 0; }
      matches(css) { return css.split(",").some((part) => matchOne(this, part.trim())); }
      closest(css) {
        let n = this;
        while (n instanceof Element) {
          if (n.matches(css)) return n;
          n = n.parentElement;
        }
        return null;
      }
      querySelector(css) { return this.querySelectorAll(css)[0] ?? null; }
      querySelectorAll(css) { return matchAll(this.children, css); }
    }
    class HTMLElement extends Element {}
    class SVGElement extends Element {}
    class HTMLInputElement extends HTMLElement {
      constructor(attrs = {}) {
        super("input", attrs);
        this.type = attrs.type ?? "text";
        this._value = attrs.value ?? "";
        this.checked = Boolean(attrs.checked);
        this.multiple = Boolean(attrs.multiple);
        this.files = [];
        this.form = null;
        this.labels = [];
        this.formatter = null;
      }
      get value() { return this._value; }
      set value(v) { this._value = this.formatter ? this.formatter(String(v)) : String(v); }
    }
    class HTMLTextAreaElement extends HTMLElement {
      constructor(attrs = {}) { super("textarea", attrs); this._value = attrs.value ?? ""; this.labels = []; }
      get value() { return this._value; }
      set value(v) { this._value = String(v).replace(/\\r\\n?/gu, "\\n"); }
    }
    class HTMLOptionElement extends HTMLElement {
      constructor(attrs = {}, label = "") {
        super("option", attrs);
        this.value = attrs.value ?? label;
        this.label = label;
        this._selected = Boolean(attrs.selected);
      }
      get selected() { return this._selected; }
      set selected(v) {
        if (v && this.parentElement instanceof HTMLSelectElement && !this.parentElement.multiple) {
          for (const opt of this.parentElement.options) opt._selected = false;
        }
        this._selected = Boolean(v);
      }
    }
    class HTMLSelectElement extends HTMLElement {
      constructor(attrs = {}) { super("select", attrs); this.options = []; this.multiple = Boolean(attrs.multiple); this.labels = []; }
      get value() { return this.options.find((o) => o.selected)?.value ?? ""; }
      get selectedOptions() { return this.options.filter((o) => o.selected); }
    }
    class HTMLButtonElement extends HTMLElement {
      constructor(attrs = {}) { super("button", attrs); this.type = attrs.type ?? "button"; this.form = null; this.labels = []; }
    }
    class HTMLLabelElement extends HTMLElement {
      constructor(attrs = {}) { super("label", attrs); this.control = null; }
    }
    class HTMLIFrameElement extends HTMLElement {
      constructor(attrs = {}) { super("iframe", attrs); this.contentDocument = null; }
      get title() { return this.attrs.title ?? ""; }
      get name() { return this.attrs.name ?? ""; }
      get src() { return this.attrs.src ?? ""; }
    }
    class HTMLSlotElement extends HTMLElement {
      constructor(attrs = {}) { super("slot", attrs); this._assigned = []; }
      assignedNodes() { return this._assigned; }
    }
    class HTMLAnchorElement extends HTMLElement {
      constructor(attrs = {}) { super("a", attrs); this.href = attrs.href ?? ""; }
    }
    class HTMLAreaElement extends HTMLElement {}
    class HTMLImageElement extends HTMLElement {}
    class SVGAElement extends SVGElement {}

    function walk(roots) {
      const out = [];
      for (const r of roots) {
        out.push(r);
        out.push(...walk(r.children));
      }
      return out;
    }
    function matchSimple(el, sel) {
      if (sel === "" || sel === "*") return true;
      if (sel.startsWith(":not(")) {
        const inner = sel.slice(5, -1);
        return !matchSimple(el, inner);
      }
      if (sel === ":disabled") return el.hasAttribute("disabled");
      if (sel === ":required") return el.hasAttribute("required");
      if (sel === ":any-link") return (el.localName === "a" || el.localName === "area") && el.hasAttribute("href");
      const attr = /^\\[([^=\\s~]+)(?:(~?=)"?([^"\\]]*)"?)?\\]$/u.exec(sel);
      if (attr) {
        const [, k, op, v] = attr;
        if (!el.hasAttribute(k)) return false;
        const actual = el.getAttribute(k) ?? "";
        if (!op) return true;
        if (op === "=") return actual === v;
        return actual.split(/\\s+/u).includes(v);
      }
      if (sel.startsWith("#")) return el.id === sel.slice(1);
      if (sel.startsWith(".")) return el.className.split(/\\s+/u).includes(sel.slice(1));
      return el.localName === sel.toLowerCase();
    }
    function matchOne(el, sel) {
      const tokens = sel.match(/\\[[^\\]]*\\]|:not\\([^)]*\\)|:[a-z-]+|[#.][^\\s#.[:]+|[a-z0-9-]+/giu) ?? [];
      return tokens.length > 0 && tokens.every((t) => matchSimple(el, t));
    }
    function matchAll(roots, css) {
      return walk(roots).filter((el) => el.matches(css));
    }
    const html = new HTMLElement("html");
    const body = new HTMLElement("body");
    const doc = {
      URL: "https://fixture.test/",
      title: "Fixture",
      visibilityState: "hidden",
      hasFocus: () => false,
      documentElement: html,
      body,
      scrollingElement: html,
      activeElement: body,
      querySelectorAll: (css) => matchAll([html], css),
      querySelector: (css) => matchAll([html], css)[0] ?? null,
      getElementById: (id) => walk([html]).find((el) => el.id === id) ?? null,
      createRange: () => {
        let node = null;
        return {
          selectNodeContents: (n) => { node = n; },
          getClientRects: () => (node?.parentElement?.textRectCount ?? 1) > 0 ? [{}] : [],
        };
      },
      createNodeIterator: (root) => {
        const list = root instanceof ShadowRoot ? walk(root.children) : walk([root]);
        let idx = 0;
        return { nextNode: () => list[idx++] ?? null };
      },
    };
    html.ownerDocument = doc;
    body.ownerDocument = doc;
    html.append(body);
    globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
    globalThis.Event = Event;
    globalThis.InputEvent = InputEvent;
    globalThis.MouseEvent = MouseEvent;
    globalThis.PointerEvent = PointerEvent;
    globalThis.KeyboardEvent = KeyboardEvent;
    globalThis.File = File;
    globalThis.DataTransfer = DataTransfer;
    globalThis.Node = Node;
    globalThis.Text = Text;
    globalThis.ShadowRoot = ShadowRoot;
    globalThis.Element = Element;
    globalThis.HTMLElement = HTMLElement;
    globalThis.SVGElement = SVGElement;
    globalThis.HTMLInputElement = HTMLInputElement;
    globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
    globalThis.HTMLSelectElement = HTMLSelectElement;
    globalThis.HTMLOptionElement = HTMLOptionElement;
    globalThis.HTMLButtonElement = HTMLButtonElement;
    globalThis.HTMLLabelElement = HTMLLabelElement;
    globalThis.HTMLIFrameElement = HTMLIFrameElement;
    globalThis.HTMLSlotElement = HTMLSlotElement;
    globalThis.HTMLAnchorElement = HTMLAnchorElement;
    globalThis.HTMLAreaElement = HTMLAreaElement;
    globalThis.HTMLImageElement = HTMLImageElement;
    globalThis.SVGAElement = SVGAElement;
    globalThis.document = doc;
    globalThis.window = globalThis;
    globalThis.top = globalThis;
    globalThis.location = new URL(doc.URL);
    globalThis.origin = location.origin;
    globalThis.isSecureContext = true;
    const computedVisibility = (el) => {
      let cur = el;
      while (cur) {
        if (cur.style?.visibility) return cur.style.visibility;
        const root = cur.getRootNode?.();
        cur = cur.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      return "visible";
    };
    globalThis.getComputedStyle = (el) => ({
      display: el.style.display || "block",
      visibility: computedVisibility(el),
      whiteSpace: el.style.whiteSpace || "",
      overflowX: el.style.overflowX || "visible",
      overflowY: el.style.overflowY || "visible",
    });
    globalThis.atob = (b64) => Buffer.from(b64, "base64").toString("binary");
    globalThis.CSS = { escape: (value) => String(value).replace(/[^a-zA-Z0-9_-]/gu, (c) => "\\\\" + c) };
    doc.defaultView = globalThis;
    globalThis.mk = { Element, HTMLElement, SVGElement, HTMLInputElement, HTMLSelectElement, HTMLOptionElement, HTMLButtonElement, HTMLLabelElement, HTMLIFrameElement, HTMLSlotElement, Text };
  `;
  const ctx = createContext({
    Buffer,
    URL,
    TextEncoder,
    FinalizationRegistry,
    WeakRef,
    crypto: globalThis.crypto,
  });
  runInContext(code, ctx);
  /** @param {string} expr @returns {unknown} */
  const evalJson = (expr) => {
    const raw = /** @type {unknown} */ (runInContext(`JSON.stringify(${expr})`, ctx));
    return typeof raw === "string" ? JSON.parse(raw) : undefined;
  };
  /** @param {Record<string, unknown>} step @returns {Record<string, unknown>} */
  const run = (step) => {
    const result = evalJson(`(${runPage.toString()})(${JSON.stringify(step)})`);
    assert.ok(isObject(result));
    return result;
  };
  return { ctx, run, evalJson };
}

nodeTest("page reads and targets use reflected labels and support older ID references", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    const host = new HTMLElement("x-address");
    const label = new HTMLElement("span");
    label.textContent = "Delivery";
    document.body.append(label, host);
    const root = host.attachShadow();
    const street = new HTMLElement("span", { id: "street" });
    street.textContent = "Street";
    const input = new HTMLInputElement({ "aria-labelledby": "" });
    // Assigning element references clears the attribute, even for labels outside this root.
    input.ariaLabelledByElements = [label, street];
    root.append(street);
    root.append(input);
    root.append(new HTMLInputElement({ "aria-labelledby": "street" }));
    `,
    ctx,
  );
  assert.partialDeepStrictEqual(run({ type: "page_read" }), {
    items: [{ name: "Delivery Street" }, { name: "Street" }],
    total: 2,
  });
  const target = { role: "textbox", name: "Delivery Street" };
  assert.equal(run({ type: "page_wait", target }).matched, true);
  assert.equal(run({ type: "page_fill", target, value: "Broadway" }).verified, true);
});

nodeTest("implicit page_press follows focus through nested open shadow roots", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const host = new HTMLElement("x-address");
    const picker = new HTMLElement("x-picker");
    const field = new HTMLInputElement();
    document.body.append(host);
    host.attachShadow().append(picker);
    picker.attachShadow().append(field);
    document.activeElement = host;
    host.shadowRoot.activeElement = picker;
    picker.shadowRoot.activeElement = field;
    `,
    ctx,
  );
  assert.equal(run({ type: "page_press", key: "ArrowDown" }).dispatched, true);
  assert.deepEqual(evalJson("field.events.map(e => [e.type, e.key])"), [
    ["keydown", "ArrowDown"],
    ["keyup", "ArrowDown"],
  ]);
});

nodeTest("CSS considers matching controls in the document and every open shadow root", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const outer = new HTMLButtonElement();
    outer.textContent = "Cancel";
    const host = new HTMLElement("x-panel");
    document.body.append(outer, host);
    const nested = new HTMLElement("x-actions");
    host.attachShadow().append(nested);
    const inner = new HTMLButtonElement();
    inner.textContent = "Send";
    nested.attachShadow().append(inner);
    `,
    ctx,
  );
  const target = { css: "button", name: "Send" };
  assert.equal(run({ type: "page_wait", target }).matched, true);
  assert.equal(run({ type: "page_read", css: "button" }).total, 2);
  assert.equal(run({ type: "page_click", target }).dispatched, true);
  assert.deepEqual(evalJson("[outer.clicked, inner.clicked]"), [0, 1]);
  runInContext('outer.textContent = "Send"', ctx);
  assert.partialDeepStrictEqual(run({ type: "page_click", target }), {
    error: { code: "ambiguous_target" },
    dispatched: false,
  });
  assert.deepEqual(evalJson("[outer.clicked, inner.clicked]"), [0, 1]);
  runInContext('outer.style.display = "none"', ctx);
  assert.equal(run({ type: "page_click", target: { css: "button" } }).dispatched, true);
  assert.deepEqual(evalJson("[outer.clicked, inner.clicked]"), [0, 2]);
});

nodeTest("page_read searches full control names before clipping previews", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    for (const suffix of ["Keep", "Remove"]) {
      document.body.append(new HTMLButtonElement({ "aria-label": "X".repeat(300) + suffix }));
    }
    `,
    ctx,
  );
  const result = run({ type: "page_read", query: "remove" });
  assert.partialDeepStrictEqual(result, {
    total: 1,
    hasMore: false,
    items: [{ name: `${"X".repeat(239)}…` }],
  });
  assert.equal(run({ type: "page_read", query: "…" }).total, 0);
});

nodeTest("only a presence wait treats a missing frame in the path as pending", () => {
  const { ctx, run } = createDomFixture();
  const panel = createDomFixture();
  const editor = createDomFixture();
  ctx.panelDoc = /** @type {unknown} */ (panel.ctx.document);
  panel.ctx.editorDoc = /** @type {unknown} */ (editor.ctx.document);
  runInContext(
    `
    const panel = new HTMLIFrameElement({ id: "panel" });
    panel.contentDocument = panelDoc;
    document.body.append(panel);
    `,
    ctx,
  );
  const frame = ["#panel", "#editor"];
  const wait = { type: "page_wait", frame, target: { css: "#save" } };
  assert.equal(run(wait).matched, false);
  assert.partialDeepStrictEqual(run({ ...wait, state: "absent" }), {
    error: { code: "target_not_found" },
  });
  assert.partialDeepStrictEqual(run({ ...wait, type: "page_click" }), {
    error: { code: "target_not_found" },
    dispatched: false,
  });
  runInContext(
    `
    const editor = new HTMLIFrameElement({ id: "editor" });
    const host = new HTMLElement("x-editor");
    document.body.append(host);
    host.attachShadow().append(editor);
    `,
    panel.ctx,
  );
  assert.partialDeepStrictEqual(run(wait), { error: { code: "unsupported_action" } });
  runInContext("editor.contentDocument = editorDoc", panel.ctx);
  runInContext('document.body.append(new HTMLButtonElement({ id: "save" }))', editor.ctx);
  assert.equal(run(wait).matched, true);
  runInContext('document.body.append(new HTMLIFrameElement({ id: "editor" }))', panel.ctx);
  assert.partialDeepStrictEqual(run(wait), { error: { code: "ambiguous_target" } });
});

nodeTest("a linked fill spanning native frames reaches the pinned textarea once", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const { child, next } = await spawnHost(t);
  const fx = await loadWorkerFixture("chunked-fill");
  const { ctx, run, evalJson } = createDomFixture();
  runInContext('const box = new HTMLTextAreaElement({id:"box"}); document.body.append(box)', ctx);
  fx.setScriptImpl(({ args, target }) => {
    assert.deepEqual(target, { tabId: 8 });
    assert.ok(isUnknownArray(args) && isObject(args[0]));
    return [{ result: run(args[0]) }];
  });
  const value = '字"\\🎨'.repeat(120_000);
  const session = new MacuseSession();
  const pending = session.callTool("macuse_act", {
    tabId: "8",
    action: { type: "page_fill", target: { css: "#box" }, value },
  });
  const relay = async () => {
    const { bytes, message } = await next();
    assert.ok(bytes <= toBrowser);
    fx.ports[0]?.onMessage.fire(message);
    await fx.flush();
    const reply = fx.posted.shift();
    if (reply !== undefined) {
      child.stdin.write(encodeFrame(reply));
    }
    return reply;
  };
  assert.notEqual(await relay(), undefined); // Live capability probe.
  while ((await Promise.race([relay(), pending])) === undefined) {
    // The worker only replies after the last frame.
  }
  const result = await pending;
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  assert.equal(evalJson("box.value"), value);
  assert.deepEqual(evalJson("box.events.map(e => e.type)"), ["input", "change"]);
});

nodeTest("page_read paginates before adding escaped UTF-8 tab metadata", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const fx = await loadWorkerFixture("read-budget");
  const { ctx, run } = createDomFixture();
  runInContext("document.body.append(new mk.HTMLButtonElement(), new mk.HTMLButtonElement())", ctx);
  const tab = { url: "https://example.org/", title: '漢字"\\'.repeat(30) };
  fx.tabMap.set(8, { ...fx.tabMap.get(8), ...tab });
  const read = { type: "page_read", format: "controls" };
  const first = run({ ...read, count: 1 });
  const replyBytes = Buffer.byteLength(JSON.stringify({ ...first, tab }));
  const step = { ...read, count: 2, replyBytes };
  fx.setScriptImpl(({ args }) => {
    assert.ok(isUnknownArray(args) && isObject(args[0]));
    return [{ result: run(args[0]) }];
  });
  fx.ports[0]?.onMessage.fire({ id: "budget", tabId: "8", step });
  await fx.flush();
  assert.equal(step.replyBytes, replyBytes);
  const reply = fx.posted.at(-1);
  assert.partialDeepStrictEqual(reply, { tab, total: 2, hasMore: true });
  assert.ok(isObject(reply) && isUnknownArray(reply.items));
  assert.equal(reply.items.length, 1);
});

nodeTest(
  "page_press respects key cancellation, releases the key, and activates reset without submitting",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
    const form = new mk.HTMLElement("form");
    let submits = 0;
    form.requestSubmit = () => { submits++; };
    const input = new mk.HTMLInputElement({ id: "q" });
    const reset = new mk.HTMLInputElement({ id: "reset", type: "reset" });
    input.form = reset.form = form;
    form.append(input, reset);
    document.body.append(form);
    input.addEventListener("keypress", e => e.preventDefault());
  `,
      ctx,
    );
    const press = { type: "page_press", target: { css: "#q" }, key: "Enter" };
    run(press);
    assert.deepEqual(evalJson("input.events.map(e => e.type)"), ["keydown", "keypress", "keyup"]);
    assert.equal(evalJson("submits"), 0);
    runInContext('input.addEventListener("keydown", e => e.preventDefault())', ctx);
    run(press);
    run({ ...press, key: "x" });
    assert.deepEqual(evalJson("input.events.slice(3).map(e => e.type)"), [
      "keydown",
      "keyup",
      "keydown",
      "keyup",
    ]);
    run({ ...press, target: { css: "#reset" } });
    assert.equal(evalJson("reset.clicked"), 1);
    assert.equal(evalJson("submits"), 0);
  },
);

nodeTest(
  "page_fill redacts password values even when the input changes type during the edit",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
    const input = new mk.HTMLInputElement({ id: "pwd", type: "password" });
    document.body.append(input);
  `,
      ctx,
    );
    const step = { type: "page_fill", target: { css: "#pwd" }, value: "fixture-only" };
    const reply = run(step);
    assert.partialDeepStrictEqual(reply, { dispatched: true, verified: true });
    assert.equal(evalJson("input.value"), step.value);
    assert.equal(Object.hasOwn(reply, "value"), false);
    runInContext(
      'input.addEventListener("input", () => { input.type = "text"; input._connected = false; })',
      ctx,
    );
    const unmounted = run(step);
    assert.equal(unmounted.unmounted, true);
    assert.equal(Object.hasOwn(unmounted, "value"), false);
  },
);

nodeTest("page_read reports document visibility independently of focus for items and text", () => {
  const { ctx, run } = createDomFixture();
  const read = { type: "page_read" };
  assert.partialDeepStrictEqual(run(read), { visibilityState: "hidden", documentHasFocus: false });
  runInContext('document.visibilityState = "visible"', ctx);
  assert.partialDeepStrictEqual(run({ ...read, format: "text" }), {
    visibilityState: "visible",
    documentHasFocus: false,
  });
  runInContext("document.hasFocus = () => true", ctx);
  assert.partialDeepStrictEqual(run(read), { visibilityState: "visible", documentHasFocus: true });
});

function codeFixture() {
  const fixture = createDomFixture();
  runInContext(
    `
    const input = new mk.HTMLInputElement({ "aria-label": "Code" });
    const other = new mk.HTMLInputElement({ value: "ordinary" });
    document.body.append(input, other);
    let submits = 0;
    input.form = { requestSubmit() { submits++; } };
  `,
    fixture.ctx,
  );
  const { items } = fixture.run({ type: "page_read" });
  assert.ok(isUnknownArray(items) && isObject(items[0]) && typeof items[0].ref === "string");
  const step = {
    type: "page_enter_code",
    target: { ref: items[0].ref },
    origin: "https://fixture.test",
    value: "000042",
  };
  return { ...fixture, step };
}

nodeTest("page_enter_code fills only the observed input, without submitting or echoing it", () => {
  const { ctx, run, step, evalJson } = codeFixture();
  runInContext(
    `input.addEventListener("input", () => { input.attrs["aria-label"] = input.value; })`,
    ctx,
  );
  assert.deepEqual(run(step), { dispatched: true, verified: true });
  assert.equal(evalJson("input.value"), step.value);
  assert.deepEqual(evalJson("input.events.map(e => e.type)"), ["input", "change"]);
  assert.equal(evalJson("submits"), 0);
  const read = { type: "page_read" };
  const reply = run(read);
  assert.ok(isUnknownArray(reply.items) && isObject(reply.items[0]));
  assert.equal(reply.items[0].ref, step.target.ref);
  assert.equal(Object.hasOwn(reply.items[0], "value"), false);
  assert.equal(JSON.stringify(reply).includes(step.value), false);
  assert.partialDeepStrictEqual(reply.items[1], { value: "ordinary" });
  assert.equal(run({ ...read, query: step.value }).total, 0);
  runInContext("input.formatter = () => input.value", ctx);
  const rejected = run({ type: "page_fill", target: step.target, value: "other" });
  assert.partialDeepStrictEqual(rejected, { error: { code: "verification_failed" } });
  assert.equal(Object.hasOwn(rejected, "value"), false);
  runInContext(
    'delete input.attrs["aria-label"]; input.type = "submit"; input.attrs.type = input.type',
    ctx,
  );
  assert.equal(JSON.stringify(run(read)).includes(step.value), false);
});

nodeTest("page_enter_code requires digits and a live ref on the same secure page", () => {
  const { ctx, run, step, evalJson } = codeFixture();
  for (const override of [
    { target: { css: "input" } },
    { target: { ...step.target, name: "Code" } },
    { value: "1x" },
    { value: "" },
    { value: 42 },
    { frame: ["iframe"] },
    { origin: "https://fixture.test:1234" },
  ]) {
    assert.partialDeepStrictEqual(run({ ...step, ...override }), { dispatched: false });
  }
  assert.deepEqual(evalJson("input.events"), []);
  runInContext(
    'document.URL = "http://localhost:8080/"; window.location = new URL(document.URL); window.origin = location.origin',
    ctx,
  );
  assert.deepEqual(run({ ...step, origin: "http://localhost:8080" }), {
    dispatched: true,
    verified: true,
  });
  for (const [change, code] of /** @type {const} */ ([
    ["window.top = {}", "target_changed"],
    ["window.isSecureContext = false", "target_changed"],
    ['window.origin = "null"', "target_changed"],
    ['window.location.protocol = "http:"', "target_changed"],
    ["input._connected = false", "stale_snapshot"],
    ["input.ownerDocument = {}", "stale_snapshot"],
    ['input.style.display = "none"', "target_not_found"],
    ['input.type = "file"', "unsupported_action"],
    ["input.attrs.readonly = true", "action_failed"],
    ["input.attrs.disabled = true", "action_failed"],
    ["input.focus = () => { input._connected = false; }", "stale_snapshot"],
  ])) {
    const fx = codeFixture();
    runInContext(change, fx.ctx);
    const result = fx.run(fx.step);
    assert.partialDeepStrictEqual(result, { dispatched: false, error: { code } }, change);
    assert.equal(fx.evalJson("input.value"), "");
    assert.equal(JSON.stringify(result).includes(step.value), false);
  }
});

nodeTest("page_enter_code keeps failed, detached and uncertain writes private", () => {
  for (const [handler, expected] of /** @type {const} */ ([
    ['input.value = "changed"', { error: { code: "verification_failed" } }],
    ["input._connected = false", { unmounted: true, verified: false }],
    ["throw new Error(input.value)", { error: { code: "unknown_outcome" } }],
  ])) {
    const { ctx, run, step } = codeFixture();
    runInContext(`input.addEventListener("input", () => { ${handler} });`, ctx);
    const result = run(step);
    assert.equal(result.dispatched, true);
    assert.partialDeepStrictEqual(result, expected);
    assert.equal(Object.hasOwn(result, "value"), false);
    assert.equal(JSON.stringify(result).includes(step.value), false);
    assert.equal(JSON.stringify(run({ type: "page_read" })).includes(step.value), false);
  }
});

nodeTest("page_fill verifies textarea values with normalized line breaks", () => {
  const { ctx, run } = createDomFixture();
  runInContext('document.body.append(new HTMLTextAreaElement({ id: "notes" }))', ctx);
  for (const value of ["a\r\nb", "a\rb"]) {
    assert.partialDeepStrictEqual(run({ type: "page_fill", target: { css: "#notes" }, value }), {
      dispatched: true,
      verified: true,
      value: "a\nb",
    });
  }
});

nodeTest(
  "page_fill accepts formatting masks but preserves signs, letter case and text precision",
  () => {
    const { ctx, run } = createDomFixture();
    runInContext(
      `
    const input = new mk.HTMLInputElement({ id: "field" });
    document.body.append(input);
  `,
      ctx,
    );
    for (const [type, value, actual, verified] of /** @type {const} */ ([
      ["text", "-50", "50", false],
      ["text", "+100", "100", false],
      ["text", "Hello", "hello", false],
      ["text", "my_slug", "myslug", false],
      ["text", "$100", "100%", false],
      ["text", "ABC-123", "ABC123", false],
      ["text", "hello world", "helloworld", false],
      ["text", "2114", "2,114", true],
      ["tel", "5551234567", "(555) 123-4567", true],
      ["text", "1234.50", "1,234.50", true],
      ["text", "12.34", "1234", false],
      ["text", "1.00", "1", false],
      ["number", "1.00", "1", true],
      ["number", "0", "", false],
    ])) {
      runInContext(
        `input.type = "${type}"; input.formatter = () => ${JSON.stringify(actual)}`,
        ctx,
      );
      const reply = run({ type: "page_fill", target: { css: "#field" }, value });
      assert.equal(reply.verified, verified, `${type}: ${value} → ${actual}`);
      assert.equal(reply.value, actual);
      if (!verified) {
        assert.partialDeepStrictEqual(reply, {
          dispatched: true,
          error: { code: "verification_failed" },
        });
      }
    }
  },
);

nodeTest("press, scroll and upload stay in the chosen same-origin frame", async (t) => {
  const cwd = await mkdtemp("/tmp/macuse-frame-");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "report.txt"), "abc");
  const root = createDomFixture();
  const child = createDomFixture();
  for (const { ctx } of [root, child]) {
    runInContext(
      `const subject = new HTMLInputElement({ id: "subject" });
       const file = new HTMLInputElement({ id: "file", type: "file" });
       document.body.append(subject, file);`,
      ctx,
    );
  }
  root.ctx.nested = /** @type {unknown} */ (child.ctx.document);
  runInContext(
    `const editor = new HTMLIFrameElement({ id: "editor" });
     editor.contentDocument = nested;
     document.body.append(editor);`,
    root.ctx,
  );
  const session = new MacuseSession({
    cwd,
    nativeClient: {
      async call(method, params) {
        assert.equal(method, "browser_page");
        assert.ok(typeof params.script === "string");
        const reply = /** @type {unknown} */ (runInContext(params.script, root.ctx));
        return { reply, tabIndex: 1 };
      },
      async reset() {
        return {};
      },
      stop: async () => undefined,
      status: () => ({ running: false, activeRequests: 0 }),
    },
  });
  const frame = ["iframe#editor"];
  const result = await session.callTool("macuse_act", {
    windowId: 7,
    tabIndex: 1,
    actions: [
      { type: "page_press", frame, target: { css: "#subject" }, key: "Escape" },
      { type: "page_scroll", frame, dy: 125 },
      { type: "page_upload", frame, target: { css: "#file" }, path: "report.txt" },
    ],
  });
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  const state = `[subject.events.map(e => e.type), document.scrollingElement.scrollTop, file.files?.[0]?.name]`;
  assert.deepEqual(child.evalJson(state), [["keydown", "keyup"], 125, "report.txt"]);
  assert.deepEqual(root.evalJson(state), [[], 0, null]);
});

nodeTest(
  "runPage executes page_press, page_scroll, and page_upload synchronously and self-contained",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const form = new mk.HTMLElement("form");
      form.submitted = 0;
      form.requestSubmit = () => { form.submitted += 1; };
      const input = new mk.HTMLInputElement({ id: "q" });
      input.form = form;
      form.append(input);
      const btn = new mk.HTMLButtonElement({ id: "go" });
      btn.textContent = "Go";
      const scrollBox = new mk.HTMLElement("div");
      scrollBox.attrs.id = "box";
      scrollBox.style.overflowY = "auto";
      scrollBox.scrollHeight = 500;
      scrollBox.clientHeight = 100;
      const plain = new mk.HTMLElement("section");
      plain.attrs.id = "plain";
      const hiddenFile = new mk.HTMLInputElement({ id: "file-hidden", type: "file" });
      hiddenFile.style.display = "none";
      const label = new mk.HTMLLabelElement({ id: "file-label" });
      label.control = hiddenFile;
      const wrapper = new mk.HTMLElement("div");
      wrapper.attrs.id = "file-wrap";
      const wrappedFile = new mk.HTMLInputElement({ type: "file", multiple: "true" });
      wrappedFile.multiple = true;
      wrappedFile.style.display = "none";
      wrapper.append(wrappedFile);
      document.body.append(form, btn, scrollBox, plain, hiddenFile, label, wrapper);
      globalThis.nodes = { form, input, btn, scrollBox, plain, hiddenFile, label, wrappedFile };
    `,
      ctx,
    );

    const enter = run({ type: "page_press", target: { css: "#q" }, key: "Enter" });
    assert.partialDeepStrictEqual(enter, { dispatched: true, verified: false, key: "Enter" });
    assert.equal(runInContext("nodes.form.submitted", ctx), 1);
    assert.deepEqual(evalJson("nodes.input.events.map(e => e.type)"), [
      "keydown",
      "keypress",
      "keyup",
    ]);

    const esc = run({ type: "page_press", key: "Escape", modifiers: ["shift", "control"] });
    assert.partialDeepStrictEqual(esc, { dispatched: true, verified: false, key: "Escape" });
    assert.deepEqual(
      evalJson("nodes.input.events.slice(-2).map(e => [e.type, e.shiftKey, e.ctrlKey])"),
      [
        ["keydown", true, true],
        ["keyup", true, true],
      ],
    );

    const scrolledBox = run({ type: "page_scroll", target: { css: "#box" }, to: "bottom" });
    assert.partialDeepStrictEqual(scrolledBox, {
      dispatched: true,
      verified: true,
      scrollX: 0,
      scrollY: 500,
    });
    const scrolledPlain = run({ type: "page_scroll", target: { css: "#plain" }, to: "top" });
    assert.partialDeepStrictEqual(scrolledPlain, { dispatched: true, verified: true });
    assert.deepEqual(evalJson("nodes.plain.scrolledIntoView"), {
      block: "start",
      inline: "nearest",
    });
    const scrolledPage = run({ type: "page_scroll", dx: 12, dy: 45 });
    assert.partialDeepStrictEqual(scrolledPage, {
      dispatched: true,
      verified: true,
      scrollX: 12,
      scrollY: 45,
    });

    const upHidden = run({
      type: "page_upload",
      target: { css: "#file-hidden" },
      files: [
        {
          name: "a.pdf",
          mimeType: "application/pdf",
          base64: Buffer.from("pdf").toString("base64"),
        },
      ],
    });
    assert.partialDeepStrictEqual(upHidden, {
      dispatched: true,
      verified: true,
      count: 1,
      names: ["a.pdf"],
    });
    assert.equal(runInContext("nodes.hiddenFile.files[0].name", ctx), "a.pdf");

    const upLabel = run({
      type: "page_upload",
      target: { css: "#file-label" },
      files: [
        { name: "b.txt", mimeType: "text/plain", base64: Buffer.from("hi").toString("base64") },
      ],
    });
    assert.partialDeepStrictEqual(upLabel, {
      dispatched: true,
      verified: true,
      count: 1,
      names: ["b.txt"],
    });

    const upWrap = run({
      type: "page_upload",
      target: { css: "#file-wrap" },
      files: [
        { name: "1.txt", mimeType: "text/plain", base64: "MQ==" },
        { name: "2.txt", mimeType: "text/plain", base64: "Mg==" },
      ],
    });
    assert.partialDeepStrictEqual(upWrap, {
      dispatched: true,
      verified: true,
      count: 2,
      names: ["1.txt", "2.txt"],
    });

    const badB64 = run({
      type: "page_upload",
      target: { css: "#file-hidden" },
      files: [{ name: "x.bin", mimeType: "", base64: "!!!" }],
    });
    // Buffer.from tolerates garbage in Node; swap atob to strict thrower to verify pre-dispatch guard.
    assert.equal(badB64.dispatched, true);
    runInContext('globalThis.atob = () => { throw new Error("bad b64"); };', ctx);
    const badStrict = run({
      type: "page_upload",
      target: { css: "#file-hidden" },
      files: [{ name: "x.bin", mimeType: "", base64: "!!!" }],
    });
    assert.partialDeepStrictEqual(badStrict, {
      dispatched: false,
      error: { code: "invalid_argument" },
    });
  },
);

nodeTest(
  "runPage covers SPA clicks, auto-format fills, unmount safety, display:contents, shadow CSS, controls cap, and clear errors",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const iconBtn = new mk.HTMLButtonElement({ id: "icon-btn" });
      const svg = new mk.SVGElement("svg");
      const path = new mk.SVGElement("path");
      path.attrs.id = "icon-path";
      svg.append(path);
      iconBtn.append(svg);

      const loneSvg = new mk.SVGElement("svg");
      loneSvg.attrs.id = "lone-svg";

      const amt = new mk.HTMLInputElement({ id: "amt" });
      amt.formatter = (v) => v === "2114" ? "2,114" : v === "bad" ? "0" : v;

      const phone = new mk.HTMLInputElement({ id: "phone" });
      phone.formatter = (v) => v === "5551234567" ? "(555) 123-4567" : v;

      const unmountInput = new mk.HTMLInputElement({ id: "unmount" });
      unmountInput.addEventListener("change", () => { unmountInput._connected = false; });

      const sel = new mk.HTMLSelectElement({ id: "sel" });
      const opt1 = new mk.HTMLOptionElement({ value: "a" }, "Alpha");
      const opt2 = new mk.HTMLOptionElement({ value: "b" }, "Beta");
      opt1.selected = true;
      sel.options = [opt1, opt2];
      sel.append(opt1, opt2);
      sel.addEventListener("change", () => { sel._connected = false; });

      const contentsWrap = new mk.HTMLElement("div");
      contentsWrap.attrs.id = "contents";
      contentsWrap.style.display = "contents";
      const contentsBtn = new mk.HTMLButtonElement({ id: "contents-btn" });
      contentsBtn.textContent = "Inside";
      contentsWrap.append(contentsBtn);

      const contentsText = new mk.HTMLElement("span");
      contentsText.attrs.id = "contents-text";
      contentsText.style.display = "contents";
      contentsText.append(new mk.Text("Label"));

      const contentsHidden = new mk.HTMLElement("div");
      contentsHidden.attrs.id = "contents-hidden";
      contentsHidden.style.display = "contents";
      const hiddenChild = new mk.HTMLElement("span");
      hiddenChild.style.display = "none";
      contentsHidden.append(hiddenChild);

      const host = new mk.HTMLElement("div");
      const shadow = host.attachShadow();
      const shadowBtn = new mk.HTMLButtonElement({ id: "shadow-btn" });
      shadowBtn.textContent = "Deep";
      shadow.append(shadowBtn);

      const negTab = new mk.HTMLElement("div");
      negTab.attrs.tabindex = "-1";
      negTab.textContent = "Focus guard";

      const huge = new mk.HTMLButtonElement({ id: "huge" });
      huge.textContent = "X".repeat(400);

      const h1 = new mk.HTMLElement("div"); h1.attrs.class = "ghost"; h1.style.display = "none";
      const h2 = new mk.HTMLElement("div"); h2.attrs.class = "ghost"; h2.style.display = "none";
      const d1 = new mk.HTMLButtonElement({ class: "dup" }); d1.textContent = "First";
      const d2 = new mk.HTMLButtonElement({ class: "dup" }); d2.textContent = "Second";
      const d3 = new mk.HTMLButtonElement({ class: "dup" }); d3.textContent = "Third";
      const d4 = new mk.HTMLButtonElement({ class: "dup" }); d4.textContent = "Fourth";

      document.body.append(iconBtn, loneSvg, amt, phone, unmountInput, sel, contentsWrap, contentsText, contentsHidden, host, negTab, huge, h1, h2, d1, d2, d3, d4);
      globalThis.nodes = { iconBtn, loneSvg, amt, phone, contentsBtn };
    `,
      ctx,
    );

    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: "#icon-path" } }), {
      dispatched: true,
      verified: false,
    });
    assert.deepEqual(evalJson("nodes.iconBtn.events.map(e => e.type)"), [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "native-click",
    ]);
    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: "#lone-svg" } }), {
      dispatched: true,
      verified: false,
    });
    assert.deepEqual(evalJson("nodes.loneSvg.events.map(e => e.type)"), [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
    ]);

    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#amt" }, value: "2114" }),
      {
        dispatched: true,
        verified: true,
        value: "2,114",
      },
    );
    assert.equal(
      runInContext("nodes.amt.events.find(e => e.type === 'input').inputType", ctx),
      "insertText",
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#phone" }, value: "5551234567" }),
      { dispatched: true, verified: true, value: "(555) 123-4567" },
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#amt" }, value: "bad" }),
      {
        dispatched: true,
        error: { code: "verification_failed" },
      },
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#unmount" }, value: "gone" }),
      { dispatched: true, verified: false, unmounted: true, value: "gone" },
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_select", target: { css: "#sel" }, value: "Beta" }),
      { dispatched: true, verified: false, unmounted: true, value: "b" },
    );

    assert.equal(run({ type: "page_wait", target: { css: "#contents" } }).matched, true);
    assert.equal(run({ type: "page_wait", target: { css: "#contents-text" } }).matched, true);
    assert.equal(run({ type: "page_wait", target: { css: "#contents-hidden" } }).matched, false);
    assert.equal(run({ type: "page_wait", target: { css: "#shadow-btn" } }).matched, true);

    const controls = run({ type: "page_read", format: "controls", count: 100 });
    assert.ok(isUnknownArray(controls.items));
    assert.equal(
      controls.items.some((item) => isObject(item) && item.name === "Focus guard"),
      false,
    );
    const hugeItem = controls.items.find(
      (item) => isObject(item) && typeof item.name === "string" && item.name.startsWith("XXX"),
    );
    assert.ok(
      isObject(hugeItem) && typeof hugeItem.name === "string" && hugeItem.name.length === 240,
    );

    const missing = run({ type: "page_click", target: { css: ".ghost" } });
    assert.partialDeepStrictEqual(missing, {
      error: {
        code: "target_not_found",
        message: "No matching visible element (2 hidden matches found).",
      },
    });
    const ambiguous = run({ type: "page_click", target: { css: ".dup" } });
    assert.partialDeepStrictEqual(ambiguous, {
      error: {
        code: "ambiguous_target",
        message:
          'Multiple matching visible elements (4 found: button "First", button "Second", button "Third"). Narrow the selector.',
      },
    });
  },
);

nodeTest(
  "runPage redacts flipped password inputs, revalidates fill on focus, guards prototype roles, empty press, and shadow inert",
  () => {
    const ctx = createContext({});
    runInContext(
      `
    class El {
      constructor(tag) {
        this.localName = tag;
        this.attrs = {};
        this.children = [];
        this.childNodes = [];
        this.parentElement = null;
        this.isConnected = true;
        this.ownerDocument = document;
        this.shadowRoot = null;
        this.assignedSlot = null;
        this.textContent = "";
        this.style = { display: "block", visibility: "visible" };
        this.handlers = {};
      }
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
      matches(sel) {
        return sel.split(",").some((part) => {
          const s = part.trim();
          if (s === ":disabled") return this.disabled === true;
          if (s === "button:disabled") return this.localName === "button" && this.disabled === true;
          if (s === '[aria-disabled="true"]') return this.attrs["aria-disabled"] === "true";
          if (s === "[inert]") return Object.hasOwn(this.attrs, "inert");
          if (s === "[readonly]") return Object.hasOwn(this.attrs, "readonly");
          if (s === "[aria-readonly=true]") return this.attrs["aria-readonly"] === "true";
          if (s === "[tabindex]:not([tabindex=\\"-1\\"])") return this.attrs.tabindex !== undefined && this.attrs.tabindex !== "-1";
          if (s === "input:not([type=hidden])") return this.localName === "input" && this.type !== "hidden";
          if (s === "#pw") return this.attrs.id === "pw";
          if (s === "#flip") return this.attrs.id === "flip";
          if (s === "#hide") return this.attrs.id === "hide";
          if (s === "#inner-btn") return this.attrs.id === "inner-btn";
          if (s === "body") return this.localName === "body";
          return false;
        });
      }
      closest() { return null; }
      getRootNode() { return this._root ?? document; }
      dispatchEvent(ev) {
        const list = this.handlers[ev.type] ?? [];
        for (const fn of list) fn(ev);
        return true;
      }
      focus() {
        if (typeof this.onfocus === "function") this.onfocus();
      }
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (child.matches(sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    }
    class HTMLElement extends El {}
    class HTMLInputElement extends HTMLElement {
      constructor(id, type) {
        super("input");
        this.attrs.id = id;
        this.type = type;
        this._value = "";
      }
      get value() { return this._value; }
      set value(v) { this._value = String(v); }
    }
    class HTMLTextAreaElement extends HTMLElement {}
    class HTMLSelectElement extends HTMLElement {}
    class HTMLButtonElement extends HTMLElement {}
    class HTMLAnchorElement extends HTMLElement {}
    class HTMLAreaElement extends HTMLElement {}
    class HTMLIFrameElement extends HTMLElement {}
    class HTMLImageElement extends HTMLElement {}
    class HTMLLabelElement extends HTMLElement {}
    class Text {}
    class ShadowRoot {
      constructor(host) { this.host = host; this.children = []; }
      querySelectorAll(sel) { return this.children.filter((c) => c.matches(sel)); }
    }
    class Event { constructor(type) { this.type = type; } }
    class InputEvent extends Event {}
    globalThis.document = {
      URL: "https://example.test/",
      title: "T",
      visibilityState: "visible",
      hasFocus: () => false,
      activeElement: null,
      body: null,
      documentElement: null,
      querySelector: (s) => s === "body" ? globalThis.document.documentElement.querySelector("body") : globalThis.document.documentElement.querySelector(s),
      querySelectorAll: (s) => globalThis.document.documentElement.querySelectorAll(s),
      createNodeIterator: (root) => {
        const list = [];
        const walk = (n) => {
          for (const c of n.children ?? []) {
            list.push(c);
            walk(c);
          }
        };
        walk(root);
        let i = 0;
        return { nextNode: () => list[i++] ?? null };
      },
    };
    const pw = new HTMLInputElement("pw", "password");
    pw.onfocus = () => { pw.type = "text"; };
    const flip = new HTMLInputElement("flip", "text");
    flip.onfocus = () => { flip.type = "password"; };
    flip.handlers.input = [() => { flip.type = "text"; }];
    const hide = new HTMLInputElement("hide", "text");
    hide.onfocus = () => { hide.type = "hidden"; };
    const ctor = new HTMLElement("constructor");
    ctor.attrs.tabindex = "0";
    const proto = new HTMLElement("__proto__");
    proto.attrs.tabindex = "0";
    const inertHost = new HTMLElement("div");
    inertHost.attrs.inert = "";
    const sr = new ShadowRoot(inertHost);
    inertHost.shadowRoot = sr;
    const innerBtn = new HTMLButtonElement("button");
    innerBtn.attrs.id = "inner-btn";
    innerBtn._root = sr;
    sr.children = [innerBtn];
    const body = new HTMLElement("body");
    body.children = [pw, flip, hide, ctor, proto, inertHost];
    const docEl = new HTMLElement("html");
    docEl.children = [body];
    globalThis.document.documentElement = docEl;
    globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
    globalThis.window = globalThis;
    globalThis.crypto = { getRandomValues: (a) => a.fill(7) };
    globalThis.getComputedStyle = (el) => el.style;
    globalThis.Element = El;
    globalThis.HTMLElement = HTMLElement;
    globalThis.HTMLInputElement = HTMLInputElement;
    globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
    globalThis.HTMLSelectElement = HTMLSelectElement;
    globalThis.HTMLButtonElement = HTMLButtonElement;
    globalThis.HTMLAnchorElement = HTMLAnchorElement;
    globalThis.HTMLAreaElement = HTMLAreaElement;
    globalThis.HTMLIFrameElement = HTMLIFrameElement;
    globalThis.HTMLImageElement = HTMLImageElement;
    globalThis.HTMLLabelElement = HTMLLabelElement;
    globalThis.Text = Text;
    globalThis.ShadowRoot = ShadowRoot;
    globalThis.Event = Event;
    globalThis.InputEvent = InputEvent;
    `,
      ctx,
    );
    /** @param {Record<string, unknown>} step @returns {Record<string, unknown>} */
    const run = (step) => {
      const out = /** @type {unknown} */ (
        runInContext(`(${runPage.toString()})(${JSON.stringify(step)})`, ctx)
      );
      assert.ok(isObject(out));
      return out;
    };

    // Password -> text flip during focus stays redacted in fill reply and later page_read.
    const pwFill = run({ type: "page_fill", target: { css: "#pw" }, value: "s3cr3t" });
    assert.equal(pwFill.verified, true);
    assert.equal("value" in pwFill, false);
    // Text -> password (on focus) -> text (on input) stays redacted in immediate reply and later page_read.
    const flipFill = run({ type: "page_fill", target: { css: "#flip" }, value: "t0p-s3cr3t" });
    assert.equal(flipFill.verified, true);
    assert.equal("value" in flipFill, false);

    const controls = run({ type: "page_read", format: "controls", count: 20 });
    assert.ok(isUnknownArray(controls.items));
    const serialized = JSON.stringify(controls.items);
    assert.equal(serialized.includes("s3cr3t"), false);
    assert.equal(serialized.includes("t0p-s3cr3t"), false);
    assert.equal(
      controls.items.some((item) => isObject(item) && item.role === "constructor"),
      true,
    );
    assert.equal(
      controls.items.some((item) => isObject(item) && item.role === "__proto__"),
      true,
    );

    // Focus handler flipping input type to hidden aborts fill before dispatch.
    const hideFill = run({ type: "page_fill", target: { css: "#hide" }, value: "abc" });
    assert.partialDeepStrictEqual(hideFill, {
      dispatched: false,
      error: { code: "unsupported_action" },
    });

    // Shadow ancestor [inert] disables inner button.
    const inertClick = run({ type: "page_click", target: { css: "#inner-btn" } });
    assert.partialDeepStrictEqual(inertClick, {
      dispatched: false,
      error: { code: "action_failed" },
    });

    // page_press with null activeElement and null body returns target_not_found cleanly.
    runInContext("document.querySelector = () => null;", ctx);
    const nullPress = run({ type: "page_press", key: "Enter" });
    assert.partialDeepStrictEqual(nullPress, {
      dispatched: false,
      error: { code: "target_not_found" },
    });
  },
);

nodeTest("page frames ignore hidden matches and expose unique usable selectors", () => {
  const { ctx, run } = createDomFixture();
  const panel = createDomFixture();
  const hidden = createDomFixture();
  ctx.panelDoc = /** @type {unknown} */ (panel.ctx.document);
  ctx.hiddenDoc = /** @type {unknown} */ (hidden.ctx.document);
  runInContext(
    `
    const save = new HTMLButtonElement({ id: "save" });
    document.body.append(save);
    globalThis.saveButton = save;
    `,
    panel.ctx,
  );
  runInContext(
    `
    const tracked = new HTMLButtonElement({ id: "tracked" });
    document.body.append(tracked);
    globalThis.trackedButton = tracked;
    `,
    hidden.ctx,
  );
  runInContext(
    `
    const tracker = new mk.HTMLIFrameElement({ id: "panel", name: "editor", src: "https://tracker.test/" });
    tracker.style.display = "none";
    tracker.contentDocument = hiddenDoc;
    const visiblePanel = new mk.HTMLIFrameElement({ id: "panel", name: "editor", src: "https://panel.test/" });
    visiblePanel.contentDocument = panelDoc;
    const shadowHost = new mk.HTMLElement("x-host");
    const shadowRoot = shadowHost.attachShadow();
    const shadowFrame = new mk.HTMLIFrameElement({ name: "editor", src: "https://panel.test/", title: "Shadow" });
    shadowFrame.contentDocument = hiddenDoc;
    shadowRoot.append(shadowFrame);
    const clash = new mk.HTMLIFrameElement({ id: "clash" });
    clash.contentDocument = hiddenDoc;
    const clashText = new mk.HTMLElement("div");
    clashText.attrs.id = "clash";
    const embed = new mk.HTMLIFrameElement({ src: "https://embed.test/view?a=1" });
    embed.contentDocument = hiddenDoc;
    document.body.append(tracker, visiblePanel, shadowHost, clash, clashText, embed);
    `,
    ctx,
  );

  // A hidden tracking iframe matching the frame selector is ignored for waits, clicks and navigability.
  const hiddenSelector = 'iframe[src="https://tracker.test/"]';
  assert.deepEqual(
    run({ type: "page_wait", frame: [hiddenSelector], target: { css: "#tracked" } }),
    {
      matched: false,
    },
  );
  const hiddenClick = run({
    type: "page_click",
    frame: [hiddenSelector],
    target: { css: "#tracked" },
  });
  assert.partialDeepStrictEqual(hiddenClick, {
    dispatched: false,
    error: { code: "target_not_found" },
  });
  assert.match(JSON.stringify(hiddenClick), /1 hidden match found/u);

  // A duplicate hidden id does not make the visible frame ambiguous.
  const clicked = run({ type: "page_click", frame: ["#panel"], target: { css: "#save" } });
  assert.equal(clicked.dispatched, true);
  assert.equal(panel.evalJson("saveButton.clicked"), 1);
  assert.equal(hidden.evalJson("trackedButton.clicked"), 0);
  assert.equal(
    run({ type: "page_wait", frame: ["#panel"], target: { css: "#save" } }).matched,
    true,
  );

  const read = run({ type: "page_read", format: "frames" });
  assert.equal(read.total, 4);
  assert.ok(isUnknownArray(read.items));
  const items = read.items.filter(isObject);
  const panelItem = items.find((item) => item.id === "panel");
  assert.ok(panelItem);
  assert.equal(panelItem.selector, "#panel");
  const shadowItem = items.find((item) => item.title === "Shadow");
  assert.ok(shadowItem);
  assert.equal(shadowItem.selector, 'iframe[title="Shadow"]');
  assert.equal(shadowItem.id, undefined);
  const embedItem = items.find((item) => item.src === "https://embed.test/view?a=1");
  assert.ok(embedItem);
  assert.equal(embedItem.selector, 'iframe[src="https://embed.test/view?a=1"]');
  const clashItem = items.find((item) => item.id === "clash");
  assert.ok(clashItem);
  assert.equal(clashItem.selector, "iframe#clash");
  assert.equal(
    run({
      type: "page_wait",
      frame: ["iframe#clash"],
      target: { css: "#tracked" },
    }).matched,
    true,
  );
});

nodeTest("page_press handles implicit submission and Space activation", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const form = new mk.HTMLElement("form");
    form.requested = 0;
    form.requestSubmit = () => { form.requested += 1; };
    const text = new mk.HTMLInputElement({ id: "text" });
    const submit = new mk.HTMLButtonElement({ id: "submit", type: "submit" });
    text.form = submit.form = form;
    form.append(text, submit);

    const disabled = new mk.HTMLElement("form");
    disabled.requested = 0;
    disabled.requestSubmit = () => { disabled.requested += 1; };
    const disabledText = new mk.HTMLInputElement({ id: "disabled-text" });
    const disabledSubmit = new mk.HTMLButtonElement({ id: "disabled-submit", type: "submit" });
    disabledSubmit.attrs.disabled = "";
    disabledText.form = disabledSubmit.form = disabled;
    disabled.append(disabledText, disabledSubmit);

    const guarded = new mk.HTMLElement("form");
    const guardedText = new mk.HTMLInputElement({ id: "guarded-text" });
    const guardedSubmit = new mk.HTMLButtonElement({ id: "guarded-submit", type: "submit" });
    guardedSubmit.attrs.formtarget = "_blank";
    guardedText.form = guardedSubmit.form = guarded;
    guarded.append(guardedText, guardedSubmit);

    const nonText = new mk.HTMLElement("form");
    nonText.requested = 0;
    nonText.requestSubmit = () => { nonText.requested += 1; };
    const nonTextSubmit = new mk.HTMLButtonElement({ id: "non-text-submit", type: "submit" });
    nonTextSubmit.form = nonText;
    nonText.append(nonTextSubmit);
    for (const type of ["radio", "checkbox", "date", "range", "time"]) {
      const input = new mk.HTMLInputElement({ id: "type-" + type, type });
      input.form = nonText;
      nonText.append(input);
    }

    const mixed = new mk.HTMLElement("form");
    mixed.requested = 0;
    mixed.requestSubmit = (...args) => { mixed.requested += 1; mixed.args = args; };
    const mixedText = new mk.HTMLInputElement({ id: "mixed-text" });
    const mixedDate = new mk.HTMLInputElement({ id: "mixed-date", type: "date" });
    mixedText.form = mixedDate.form = mixed;
    mixed.append(mixedText, mixedDate);

    const blocked = new mk.HTMLElement("form");
    blocked.requested = 0;
    blocked.requestSubmit = () => { blocked.requested += 1; };
    const blockedA = new mk.HTMLInputElement({ id: "blocked-a" });
    const blockedB = new mk.HTMLInputElement({ id: "blocked-b" });
    blockedA.form = blockedB.form = blocked;
    blocked.append(blockedA, blockedB);

    const imageForm = new mk.HTMLElement("form");
    const imageText = new mk.HTMLInputElement({ id: "image-text" });
    const imageSubmit = new mk.HTMLInputElement({ id: "image-submit", type: "image" });
    imageText.form = imageSubmit.form = imageForm;
    imageForm.append(imageText, imageSubmit);

    const spaceButton = new mk.HTMLButtonElement({ id: "space-button", type: "button" });
    const spaceImage = new mk.HTMLInputElement({ id: "space-image", type: "image" });
    const spaceCheckbox = new mk.HTMLInputElement({ id: "space-checkbox", type: "checkbox" });
    const spaceSummary = new mk.HTMLElement("summary");
    spaceSummary.attrs.id = "space-summary";
    const prevented = new mk.HTMLButtonElement({ id: "prevented", type: "button" });
    prevented.addEventListener("keydown", (event) => event.preventDefault());
    document.body.append(
      form,
      disabled,
      guarded,
      nonText,
      mixed,
      blocked,
      imageForm,
      spaceButton,
      spaceImage,
      spaceCheckbox,
      spaceSummary,
      prevented,
    );
    `,
    ctx,
  );

  run({ type: "page_press", target: { css: "#text" }, key: "Enter" });
  assert.equal(evalJson("submit.clicked"), 1);
  assert.equal(evalJson("form.requested"), 0);

  run({ type: "page_press", target: { css: "#disabled-text" }, key: "Enter" });
  assert.equal(evalJson("disabledSubmit.clicked"), 0);
  assert.equal(evalJson("disabled.requested"), 0);

  const guardedResult = run({ type: "page_press", target: { css: "#guarded-text" }, key: "Enter" });
  assert.partialDeepStrictEqual(guardedResult, { error: { code: "focus_required" } });
  assert.equal(evalJson("guardedSubmit.clicked"), 0);

  // Native Enter clicks an enabled default submitter from any input type.
  for (const type of ["radio", "checkbox", "date", "range", "time"]) {
    run({ type: "page_press", target: { css: `#type-${type}` }, key: "Enter" });
  }
  assert.equal(evalJson("nonTextSubmit.clicked"), 5);
  assert.equal(evalJson("nonText.requested"), 0);

  run({ type: "page_press", target: { css: "#mixed-date" }, key: "Enter" });
  assert.equal(evalJson("mixed.requested"), 0);
  run({ type: "page_press", target: { css: "#mixed-text" }, key: "Enter" });
  assert.equal(evalJson("mixed.requested"), 1);
  assert.equal(evalJson("mixed.args.length"), 0);

  run({ type: "page_press", target: { css: "#blocked-a" }, key: "Enter" });
  assert.equal(evalJson("blocked.requested"), 0);

  run({ type: "page_press", target: { css: "#image-text" }, key: "Enter" });
  assert.equal(evalJson("imageSubmit.clicked"), 1);

  run({ type: "page_press", target: { css: "#space-button" }, key: " " });
  assert.equal(evalJson("spaceButton.clicked"), 1);
  assert.deepEqual(evalJson("spaceButton.events.map(e => e.type)"), [
    "keydown",
    "keypress",
    "keyup",
    "native-click",
  ]);
  run({ type: "page_press", target: { css: "#space-image" }, key: " " });
  assert.equal(evalJson("spaceImage.clicked"), 1);
  run({ type: "page_press", target: { css: "#space-checkbox" }, key: " " });
  assert.equal(evalJson("spaceCheckbox.clicked"), 1);
  run({ type: "page_press", target: { css: "#space-summary" }, key: " " });
  assert.equal(evalJson("spaceSummary.clicked"), 1);
  run({ type: "page_press", target: { css: "#prevented" }, key: " " });
  assert.equal(evalJson("prevented.clicked"), 0);
});

nodeTest("rendered text follows nested shadow roots, slots, and block boundaries", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    const buttonHost = new mk.HTMLButtonElement({ id: "buy" });
    const buttonInner = new mk.HTMLElement("x-button");
    buttonInner.style.display = "inline";
    const buttonRoot = buttonInner.attachShadow();
    buttonHost.append(buttonInner);
    buttonRoot.append(new mk.Text("Buy   "));
    const buttonLabel = new mk.HTMLElement("x-label");
    buttonLabel.style.display = "inline";
    buttonLabel.attachShadow().append(new mk.Text("  now"));
    buttonRoot.append(buttonLabel);
    const style = new mk.HTMLElement("style");
    style.textContent = ".noise{}";
    buttonRoot.append(style);

    const slotHost = new mk.HTMLElement("x-card");
    const slotRoot = slotHost.attachShadow();
    const slot = new mk.HTMLSlotElement();
    slot.style.display = "contents";
    const slotted = new mk.Text("Slotted");
    slot._assigned = [slotted];
    slotRoot.append(new mk.Text("Before "), slot, new mk.Text(" after"));
    slotHost.append(slotted);

    const paragraphs = new mk.HTMLElement("x-paragraphs");
    const paragraphRoot = paragraphs.attachShadow();
    const firstP = new mk.HTMLElement("p");
    firstP.textContent = "First";
    const secondP = new mk.HTMLElement("p");
    secondP.textContent = "Second";
    const lines = new mk.HTMLElement("span");
    const br = new mk.HTMLElement("br");
    lines.append(new mk.Text("Line1"), br, new mk.Text("Line2"));
    const preHost = new mk.HTMLElement("div");
    preHost.style.whiteSpace = "pre-wrap";
    preHost.attachShadow().append(new mk.Text("Pre  Text"));
    const nbspHost = new mk.HTMLElement("x-nbsp");
    nbspHost.style.display = "inline";
    nbspHost.style.whiteSpace = "normal";
    nbspHost.attachShadow().append(new mk.Text("A" + String.fromCharCode(160) + "B   C"));
    paragraphRoot.append(firstP, secondP, lines, preHost, nbspHost);

    const link = new HTMLAnchorElement({ href: "https://example.org/" });
    link.href = "https://example.org/";
    const linkInner = new mk.HTMLElement("x-link");
    linkInner.style.display = "inline";
    const linkRoot = linkInner.attachShadow();
    link.append(linkInner);
    linkRoot.append(new mk.Text("Shadow "));
    const linkIcon = new mk.HTMLElement("x-icon");
    linkIcon.style.display = "inline";
    linkIcon.attachShadow().append(new mk.Text("link"));
    linkRoot.append(linkIcon);

    const row = new mk.HTMLElement("tr");
    const cell = new mk.HTMLElement("td");
    const cellHost = new mk.HTMLElement("x-cell");
    cellHost.attachShadow().append(new mk.Text("Cell"));
    cell.append(cellHost);
    const secondCell = new mk.HTMLElement("td");
    secondCell.textContent = "Two";
    row.append(cell, secondCell);

    const plain = new mk.HTMLElement("div");
    plain.append(new mk.Text("ignored"));
    Object.defineProperty(plain, "innerText", { get: () => "Row1\\nRow2" });

    document.body.append(buttonHost, slotHost, paragraphs, link, row, plain);
    `,
    ctx,
  );

  const controls = run({ type: "page_read", format: "controls" });
  assert.ok(isUnknownArray(controls.items));
  assert.ok(
    controls.items
      .filter(isObject)
      .some((item) => item.role === "button" && item.name === "Buy now"),
  );
  assert.equal(
    run({ type: "page_wait", target: { role: "button", name: "Buy now" } }).matched,
    true,
  );

  const links = run({ type: "page_read", format: "links" });
  assert.ok(isUnknownArray(links.items));
  assert.ok(
    links.items
      .filter(isObject)
      .some((item) => item.name === "Shadow link" && item.text === "Shadow link"),
  );

  const rows = run({ type: "page_read", format: "rows" });
  assert.ok(isUnknownArray(rows.items));
  const rowItem = rows.items.filter(isObject).find((item) => Array.isArray(item.cells));
  assert.ok(rowItem);
  assert.deepEqual(rowItem.cells, ["Cell", "Two"]);

  const text = run({ type: "page_read", format: "text" });
  assert.equal(typeof text.text, "string");
  const content = String(text.text);
  assert.ok(content.includes("Buy now"));
  assert.ok(!content.includes("Buy  now"));
  assert.ok(content.includes("Pre  Text"));
  assert.ok(content.includes(`A${String.fromCharCode(160)}B C`));
  assert.ok(!content.includes(`A${String.fromCharCode(160)}B   C`));
  assert.ok(content.includes("Before Slotted after"));
  assert.ok(content.includes("First\nSecond"));
  assert.ok(!content.startsWith("\n"));
  assert.ok(!content.endsWith("\n"));
  assert.ok(content.includes("Line1\nLine2"));
  assert.ok(content.includes("Shadow link"));
  assert.ok(content.includes("Row1\nRow2"));
  const flat = content.replace(/\s+/gu, " ");
  assert.ok(flat.includes("Cell Two"));
  assert.ok(!flat.includes("FirstSecond"));
});

nodeTest(
  "page_select and reads report multiple selected values without native option controls",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
    const multi = new mk.HTMLSelectElement({ id: "multi", multiple: "true" });
    multi.multiple = true;
    const alpha = new mk.HTMLOptionElement({ value: "a" }, "Alpha");
    alpha.append(new mk.Text("Alpha"));
    const beta = new mk.HTMLOptionElement({ value: "b" }, "Beta");
    beta.append(new mk.Text("Beta"));
    alpha.selected = true;
    multi.options = [alpha, beta];
    multi.append(alpha, beta);
    document.body.append(multi);
    `,
      ctx,
    );

    const chosen = run({ type: "page_select", target: { css: "#multi" }, value: "Beta" });
    assert.partialDeepStrictEqual(chosen, {
      dispatched: true,
      verified: true,
      value: "a",
      values: ["a", "b"],
    });
    assert.equal(evalJson("beta.selected"), true);

    const reselected = run({ type: "page_select", target: { css: "#multi" }, value: "Alpha" });
    assert.partialDeepStrictEqual(reselected, {
      dispatched: false,
      verified: true,
      value: "a",
      values: ["a", "b"],
    });

    const read = run({ type: "page_read", format: "controls" });
    assert.ok(isUnknownArray(read.items));
    const items = read.items.filter(isObject);
    const selectItem = items.find((item) => item.role === "listbox");
    assert.ok(selectItem);
    assert.equal(selectItem.value, "a");
    assert.deepEqual(selectItem.values, ["a", "b"]);
    assert.equal(items.filter((item) => item.role === "option").length, 0);
  },
);

nodeTest("page_scroll centers tall containers and evaluates overflow per requested axis", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const tall = new mk.HTMLElement("div");
    tall.attrs.id = "tall";
    tall.style.overflowY = "auto";
    tall.scrollHeight = 500;
    tall.clientHeight = 100;
    tall.scrollWidth = 100;
    tall.clientWidth = 100;
    const wide = new mk.HTMLElement("div");
    wide.attrs.id = "wide";
    wide.style.overflowX = "auto";
    wide.scrollHeight = 100;
    wide.clientHeight = 100;
    wide.scrollWidth = 500;
    wide.clientWidth = 100;
    document.body.append(tall, wide);
    `,
    ctx,
  );

  const centered = run({ type: "page_scroll", target: { css: "#tall" }, to: "center" });
  assert.partialDeepStrictEqual(centered, {
    dispatched: true,
    verified: true,
    scrollX: 0,
    scrollY: 200,
  });
  assert.equal(evalJson("tall.scrolledIntoView"), null);

  const horizontalOnly = run({ type: "page_scroll", target: { css: "#tall" }, dx: 25 });
  assert.partialDeepStrictEqual(horizontalOnly, {
    dispatched: true,
    verified: true,
    scrollX: 25,
    scrollY: 0,
  });
  assert.equal(evalJson("tall.scrollLeft"), 0);
  assert.equal(evalJson("tall.scrolledIntoView"), null);

  const verticalOnly = run({ type: "page_scroll", target: { css: "#wide" }, dy: 15 });
  assert.partialDeepStrictEqual(verticalOnly, {
    dispatched: true,
    verified: true,
    scrollX: 25,
    scrollY: 15,
  });
  assert.equal(evalJson("wide.scrollTop"), 0);

  const selfHorizontal = run({ type: "page_scroll", target: { css: "#wide" }, dx: 30 });
  assert.partialDeepStrictEqual(selfHorizontal, {
    dispatched: true,
    verified: true,
    scrollX: 30,
    scrollY: 0,
  });
  assert.equal(evalJson("wide.scrollLeft"), 30);
});

nodeTest(
  "page_read text includes visibility:visible children inside visibility:hidden shadow components",
  () => {
    const { ctx, run } = createDomFixture();
    runInContext(
      `
    const host = new mk.HTMLElement("x-secret");
    host.style.visibility = "hidden";
    const root = host.attachShadow();
    const hiddenLeaf = new mk.HTMLElement("span");
    hiddenLeaf.textContent = "Hidden leaf";
    const visibleLeaf = new mk.HTMLElement("span");
    visibleLeaf.style.visibility = "visible";
    visibleLeaf.textContent = "Revealed leaf";
    const wrapper = new mk.HTMLElement("div");
    const revealedNested = new mk.HTMLElement("span");
    revealedNested.style.visibility = "visible";
    revealedNested.textContent = "Nested visible";
    wrapper.append(new mk.Text("Hidden nested"), revealedNested);
    root.append(new mk.Text("Hidden direct"), hiddenLeaf, visibleLeaf, wrapper);
    document.body.append(host);
    `,
      ctx,
    );

    const read = run({ type: "page_read", format: "text" });
    assert.equal(typeof read.text, "string");
    const content = String(read.text);
    assert.ok(content.includes("Revealed leaf"));
    assert.ok(content.includes("Nested visible"));
    assert.ok(!content.includes("Hidden direct"));
    assert.ok(!content.includes("Hidden leaf"));
    assert.ok(!content.includes("Hidden nested"));
  },
);

nodeTest("page_scroll to:center scrolls viewport for tall non-scrollable elements", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const clipped = new mk.HTMLElement("div");
    clipped.attrs.id = "clipped";
    clipped.style.overflowY = "hidden";
    clipped.scrollHeight = 500;
    clipped.clientHeight = 100;
    const visibleTall = new mk.HTMLElement("div");
    visibleTall.attrs.id = "visible-tall";
    visibleTall.scrollHeight = 500;
    visibleTall.clientHeight = 100;
    document.body.append(clipped, visibleTall);
    `,
    ctx,
  );

  const clippedReply = run({ type: "page_scroll", target: { css: "#clipped" }, to: "center" });
  assert.partialDeepStrictEqual(clippedReply, { dispatched: true, verified: true });
  assert.deepEqual(evalJson("clipped.scrolledIntoView"), { block: "center", inline: "nearest" });
  assert.equal(evalJson("clipped.scrollTop"), 0);

  const visibleReply = run({
    type: "page_scroll",
    target: { css: "#visible-tall" },
    to: "center",
  });
  assert.partialDeepStrictEqual(visibleReply, { dispatched: true, verified: true });
  assert.deepEqual(evalJson("visibleTall.scrolledIntoView"), {
    block: "center",
    inline: "nearest",
  });
  assert.equal(evalJson("visibleTall.scrollTop"), 0);
});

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
