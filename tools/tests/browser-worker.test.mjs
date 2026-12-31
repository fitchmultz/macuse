import assert from "node:assert/strict";
import nodeTest from "node:test";
import { createEvent, loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

nodeTest(
  "host startup failures and disconnects reach the popup without breaking reconnection",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fx = await loadWorkerFixture(t, { initialConnectError: new Error("Host unavailable") });
    /** @type {unknown[]} */
    const states = [];
    fx.onConnect.fire({ postMessage: states.push.bind(states), onDisconnect: createEvent() });
    assert.deepEqual(states.at(-1), { status: "unavailable" });
    fx.runtime.connectError = undefined;
    t.mock.timers.tick(1_000);
    const port = fx.ports[0];
    assert.ok(port);
    const dead = t.mock.fn(() => {
      throw new Error("Popup disconnected");
    });
    fx.onConnect.fire({ postMessage: dead, onDisconnect: createEvent() });
    port.onMessage.fire({ id: "" });
    assert.deepEqual(states.at(-1), { status: "connected" });
    port.onDisconnect.fire();
    assert.deepEqual(states.at(-1), { status: "connecting" });
    assert.equal(dead.mock.callCount(), 1);
    t.mock.timers.tick(3_000);
    assert.ok(fx.ports[1]);
  },
);

nodeTest("extension installation can recover a disconnected native link", async (t) => {
  const fx = await loadWorkerFixture(t, {
    lastError: { message: "Native messaging host not found." },
  });
  const first = fx.ports[0];
  assert.ok(first);
  first.onDisconnect.fire();
  assert.equal(fx.ports.length, 1);
  fx.onInstalled.fire();
  assert.equal(fx.ports.length, 2);
});

nodeTest("paused and unreadable profile settings block dispatch", async (t) => {
  const fx = await loadWorkerFixture(t);
  const setting = t.mock.method(fx.localStorage, "get", async () => ({ enabled: false }));
  const query = t.mock.method(fx.tabs, "query");
  const remove = t.mock.method(fx.tabs, "remove");
  assert.partialDeepStrictEqual(
    await workerReply(fx, undefined, { type: "page_tabs", browser: "Brave" }),
    { skipped: true },
  );
  for (const step of [{ type: "page_tabs" }, { type: "page_close" }]) {
    assert.partialDeepStrictEqual(await workerReply(fx, "8", step), {
      dispatched: false,
      error: { code: "permission_denied" },
    });
  }
  setting.mock.mockImplementationOnce(async () => {
    throw new Error("Storage offline");
  });
  assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_close" }), {
    dispatched: false,
    error: { code: "action_failed" },
  });
  assert.equal(query.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
});

nodeTest(
  "missing replies distinguish reads and writes without replaying or leaking a code",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    fx.tabMap.set(8, { ...fx.tabMap.get(8), url: "https://example.org/" });
    const port = fx.ports[0];
    assert.ok(port);
    const post = t.mock.method(port, "postMessage");
    const inject = t.mock.fn(() => [{ result: { dispatched: true, verified: true } }]);
    fx.setScriptImpl(inject);
    for (const [step, dispatched] of /** @type {const} */ ([
      [{ type: "page_read" }, false],
      [
        {
          type: "page_enter_code",
          target: { ref: "code" },
          origin: "https://example.org",
          value: "001234",
        },
        true,
      ],
    ])) {
      post.mock.mockImplementationOnce(() => {
        throw new Error(dispatched ? "Could not send private code 001234" : "Reply too large");
      });
      const reply = await workerReply(fx, "8", step);
      assert.partialDeepStrictEqual(reply, {
        dispatched,
        error: { code: dispatched ? "unknown_outcome" : "action_failed" },
      });
      if (dispatched) {
        assert.doesNotMatch(JSON.stringify(reply), /001234|Could not send private code/u);
      } else {
        assert.match(JSON.stringify(reply), /Reply too large/u);
      }
    }
    assert.equal(inject.mock.callCount(), 2);
    inject.mock.mockImplementationOnce(() => []);
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", { type: "page_click", target: { css: "button" } }),
      { dispatched: true, error: { code: "unknown_outcome" } },
    );
  },
);
