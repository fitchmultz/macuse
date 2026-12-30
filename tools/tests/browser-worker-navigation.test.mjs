import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { isObject } from "../../lib/guards.mjs";
import { loadWorkerFixture } from "./browser-worker.test-support.mjs";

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
        fx.tabMap.get(8)?.["url"] === "https://app.example/no-document-id" ? undefined : "original",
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
