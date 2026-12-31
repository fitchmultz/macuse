import assert from "node:assert/strict";
import nodeTest from "node:test";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

nodeTest("a tab closed before page_open records ownership is not retained", async (t) => {
  const fx = await loadWorkerFixture(t);
  fx.tabs.create = async (props) => {
    fx.onRemoved.fire(9);
    return { id: 9, ...props };
  };
  // A vanished tab rejects tabs.get just like Chrome does, even though create returned its ID.
  t.mock.method(fx.tabs, "get", async () => {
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
  assert.equal(fx.session.size, 0);
});

nodeTest("invalid tab routing does not touch browser tabs or windows", async (t) => {
  const fx = await loadWorkerFixture(t);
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
  assert.partialDeepStrictEqual(
    await workerReply(fx, undefined, {
      type: "page_open",
      url: "https://example.org/",
      timeoutMs: 1e16,
    }),
    { dispatched: false, error: { code: "invalid_argument" } },
  );
  assert.equal(windows.mock.callCount(), 0);
  assert.equal(query.mock.callCount(), 0);
  assert.equal(get.mock.callCount(), 0);
});

nodeTest("gallery preflight blocks only gallery scripting, never closing its tabs", async (t) => {
  const fx = await loadWorkerFixture(t);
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
  assert.partialDeepStrictEqual(await workerReply(fx, "5", { type: "page_close" }), {
    dispatched: false,
    error: { code: "focus_required" },
  });
  assert.equal(remove.mock.callCount(), 2);
});

nodeTest("worker maps open failures to action_failed and adds recovery hints", async (t) => {
  const session = new Map([["tab:9", { windowId: 1, shown: { windowId: 4, index: 1 } }]]);
  const fx = await loadWorkerFixture(t, { session });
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
  const read = t.mock.method(fx.sessionStorage, "get");
  read.mock.mockImplementationOnce(async () => {
    throw new Error("Session storage offline");
  });
  assert.partialDeepStrictEqual(await workerReply(fx, undefined, openStep), {
    dispatched: false,
    error: { code: "action_failed" },
  });
  assert.equal(create.mock.callCount(), 0);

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

nodeTest("tab inventory exposes the pending URL before its first commit", async (t) => {
  const fx = await loadWorkerFixture(t);
  fx.tabMap.set(12, {
    id: 12,
    windowId: 1,
    index: 2,
    active: false,
    url: "",
    pendingUrl: "https://pending.example/",
    status: "loading",
  });
  const reply = await workerReply(fx, undefined, { type: "page_tabs" });
  assert.ok(isObject(reply) && isUnknownArray(reply["tabs"]));
  const pending = reply["tabs"].find((tab) => isObject(tab) && tab["tabId"] === "12");
  assert.partialDeepStrictEqual(pending, { url: "https://pending.example/" });
});

nodeTest(
  "tab metadata comes from Chrome even if the page script supplies a different tab",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    const tab = { ...fx.tabMap.get(8), url: "https://trusted.example/", title: "Trusted" };
    const meta = { url: tab.url, title: tab.title };
    fx.tabMap.set(8, { ...tab, pendingUrl: "https://next.example/", status: "loading" });
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", { type: "page_wait", text: "ready" }),
      {
        matched: false,
        ...meta,
        tab: meta,
      },
    );
    fx.tabMap.set(8, { ...tab, status: "complete" });
    fx.setScriptImpl(() => [{ result: { items: [], tab: { url: "https://spoofed.example/" } } }]);
    assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_read" }), { tab: meta });
    for (const [message, code] of [
      ["Frame with ID 0 was removed.", "target_changed"],
      ["Custom extension boom", "action_failed"],
    ]) {
      fx.setScriptImpl(() => {
        throw new Error(message);
      });
      assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_read" }), {
        error: { code },
      });
    }
  },
);

nodeTest(
  "page_open creates exactly one inactive tab when storing its ownership fails",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    const url = "https://example.org/";
    const create = t.mock.method(
      fx.tabs,
      "create",
      async (/** @type {Record<string, unknown>} */ props) => {
        const tab = { id: 9, index: 2, status: "complete", ...props };
        fx.tabMap.set(9, tab);
        return tab;
      },
    );
    fx.setScriptImpl(() => [{ documentId: "new", result: { state: "complete" } }]);
    t.mock.method(fx.sessionStorage, "set", async () => {
      throw new Error("Session storage offline");
    });
    assert.partialDeepStrictEqual(
      await workerReply(fx, undefined, { type: "page_open", url, timeoutMs: 500 }),
      { tabId: "9", dispatched: true, verified: true, browserTabChanged: false },
    );
    assert.deepEqual(
      create.mock.calls.map(({ arguments: args }) => args),
      [[{ active: false, windowId: 1, url }]],
    );
  },
);
