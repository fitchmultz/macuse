import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { MAX_TIMEOUT_MS, requestBudget } from "../../lib/request-budget.mjs";
import {
  isReadAction,
  isReadNativeAction,
  isReadPageStep,
  READ_METHODS,
  READ_NATIVE_ACTIONS,
  requestAccess,
  RequestQueue,
  sessionRequestAccess,
} from "../../lib/request-queue.mjs";
import { fixture, press, pressRequest } from "./macuse-session.test-support.mjs";

nodeTest("request queue classifies shared read methods, actions, and exclusive requests", () => {
  const expectedReadMethods = [
    "ping",
    "list",
    "observe",
    "snapshot",
    "screenshot",
    "record_status",
    "wait",
    "focus_next",
  ];
  const expectedReadNativeActions = ["read_rows", "read_text", "read_value", "find_text"];
  assert.deepEqual([...READ_METHODS], expectedReadMethods);
  assert.deepEqual([...READ_NATIVE_ACTIONS], expectedReadNativeActions);

  for (const method of expectedReadMethods) {
    assert.equal(requestAccess(method, {}), "shared", method);
    assert.equal(sessionRequestAccess(method, {}), "shared", method);
  }
  for (const method of ["reset", "record_start", "record_stop", "cancel", "unknown_method"]) {
    assert.equal(requestAccess(method, {}), "exclusive", method);
    assert.equal(sessionRequestAccess(method, {}), "exclusive", method);
  }
  assert.equal(requestAccess("browser_page", { mutating: false }), "shared");
  assert.equal(requestAccess("browser_page", { mutating: true }), "exclusive");
  assert.equal(requestAccess("browser_page", {}), "exclusive");

  for (const type of expectedReadNativeActions) {
    assert.equal(isReadNativeAction({ type }), true);
    assert.equal(isReadPageStep({ type }), false);
    assert.equal(isReadAction({ type }), true);
    assert.equal(requestAccess("act", { actions: [{ type }] }), "shared");
    assert.equal(sessionRequestAccess("act", { actions: [{ type }] }), "shared");
  }
  for (const type of ["page_read", "page_wait"]) {
    assert.equal(isReadNativeAction({ type }), false);
    assert.equal(isReadPageStep({ type }), true);
    assert.equal(isReadAction({ type }), true);
    assert.equal(requestAccess("act", { actions: [{ type }] }), "exclusive");
    assert.equal(sessionRequestAccess("act", { actions: [{ type }] }), "shared");
  }
  assert.equal(
    sessionRequestAccess("act", { actions: [{ type: "read_text" }, { type: "page_read" }] }),
    "exclusive",
  );
  assert.equal(requestAccess("act", { action: "read_text" }), "shared");
  assert.equal(requestAccess("act", { action: "page_read" }), "exclusive");
  assert.equal(sessionRequestAccess("act", { action: "page_read" }), "shared");
  assert.equal(requestAccess("act", { action: "click" }), "exclusive");
});

nodeTest("reads overlap, then an exclusive action fences all later reads", async () => {
  const { session, nativeClient } = fixture({});
  const list = Promise.withResolvers();
  const observe = Promise.withResolvers();
  const act = Promise.withResolvers();
  /** @type {string[]} */
  const started = [];
  nativeClient.call = (method) => {
    started.push(method);
    if (method === "act") {
      return act.promise;
    }
    return method === "observe" ? observe.promise : list.promise;
  };
  const first = session.callTool("macuse_list");
  const second = session.callTool("macuse_observe", { windowId: 7 });
  const mutation = session.callTool("macuse_act", pressRequest);
  const last = session.callTool("macuse_list");
  await nextTurn();
  assert.deepEqual(started, ["list", "observe"]);
  observe.resolve({});
  await second;
  assert.deepEqual(started, ["list", "observe"]);
  list.resolve({});
  await first;
  assert.deepEqual(started, ["list", "observe", "act"]);
  act.resolve({});
  await mutation;
  assert.equal((await last).isError, false);
  assert.deepEqual(started, ["list", "observe", "act", "list"]);
});

nodeTest("read actions overlap until a mixed batch queues, then resume on abort", async () => {
  const gate = Promise.withResolvers();
  const { session, calls } = fixture(gate.promise);
  const read = { type: "read_text", ref: "e2" };
  const first = session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "window_present" },
  });
  const second = session.callTool("macuse_act", {
    snapshotId: "s",
    actions: [{ type: "read_rows" }, read],
  });
  const list = session.callTool("macuse_list");
  const controller = new AbortController();
  const mixed = session.callTool(
    "macuse_act",
    { snapshotId: "s", actions: [read, press] },
    { signal: controller.signal },
  );
  const last = session.callTool("macuse_act", { snapshotId: "s", action: read });
  read.type = "press";
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["wait", "act", "list"],
  );
  controller.abort();
  const cancelled = await mixed;
  assert.equal(cancelled.structuredContent.outcome, "not_dispatched");
  assert.equal(cancelled.structuredContent.totalCount, 2);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3]?.params["actions"], [{ type: "read_text", ref: "e2" }]);
  gate.resolve({});
  for (const result of await Promise.all([first, second, list, last])) {
    assert.equal(result.isError, false);
  }
});

nodeTest("a queued read aborts before the active mutation finishes", async () => {
  const gate = Promise.withResolvers();
  const { session, calls } = fixture(gate.promise);
  const mutation = session.callTool("macuse_act", pressRequest);
  const controller = new AbortController();
  const read = session.callTool("macuse_list", {}, { signal: controller.signal });
  controller.abort();
  const result = await Promise.race([read, nextTurn()]);
  assert.equal(result?.structuredContent.outcome, "not_dispatched");
  assert.equal(result.structuredContent.dispatched, false);
  gate.resolve({});
  assert.equal((await mutation).isError, false);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["act"],
  );
});

nodeTest(
  "RequestQueue rejects pre-aborted signals, releases slots on failures, and drains on writer abort",
  async (t) => {
    const queue = new RequestQueue();
    const aborted = AbortSignal.abort(new Error("Before enqueue."));
    const task = t.mock.fn(async () => 42);
    await assert.rejects(queue.enqueue("exclusive", task, aborted), /Before enqueue/u);
    assert.equal(task.mock.callCount(), 0);
    const { signal } = new AbortController();
    for (const access of /** @type {const} */ (["shared", "exclusive"])) {
      assert.equal(await queue.enqueue(access, task, signal), 42);
    }
    assert.equal(task.mock.callCount(), 2);

    for (const access of /** @type {const} */ (["shared", "exclusive"])) {
      for (const fails of [
        () => {
          throw new Error("Task failed.");
        },
        async () => {
          throw new Error("Task failed.");
        },
      ]) {
        const isolated = new RequestQueue();
        const release = Promise.withResolvers();
        const active = isolated.enqueue("exclusive", () => release.promise);
        const failure = assert.rejects(isolated.enqueue(access, fails), /Task failed/u);
        const after = isolated.enqueue("exclusive", async () => "next");
        release.resolve(undefined);
        await active;
        await failure;
        assert.equal(await after, "next");
      }
    }

    const reentrant = new RequestQueue();
    const writer = new AbortController();
    /** @type {string[]} */
    const starts = [];
    const release = Promise.withResolvers();
    /** @type {Promise<void> | undefined} */
    let rejected;
    /** @type {Promise<void> | undefined} */
    let read;
    const first = reentrant.enqueue("shared", async () => {
      starts.push("first");
      rejected = assert.rejects(
        reentrant.enqueue(
          "exclusive",
          async () => {
            assert.fail("An aborted writer must not run.");
          },
          writer.signal,
        ),
        /Drop writer/u,
      );
      read = reentrant.enqueue("shared", async () => {
        starts.push("read");
      });
      assert.deepEqual(starts, ["first"]);
      writer.abort(new Error("Drop writer."));
      await release.promise;
    });
    const final = reentrant.enqueue("exclusive", async () => {
      starts.push("final");
    });
    assert.deepEqual(starts, ["first", "read"]);
    release.resolve(undefined);
    await first;
    await rejected;
    await read;
    await final;
    assert.deepEqual(starts, ["first", "read", "final"]);
  },
);

nodeTest(
  "requestBudget validates inputs, handles zero/omitted/aborted parents, and cleans up timers",
  (t) => {
    for (const timeout of [-1, NaN, Infinity, 1.5]) {
      assert.throws(() => requestBudget(new AbortController().signal, timeout), RangeError);
    }

    const setSpy = t.mock.method(globalThis, "setTimeout");
    const clearSpy = t.mock.method(globalThis, "clearTimeout");
    const parent = new AbortController();
    {
      using unlimited = requestBudget(parent.signal);
      assert.equal(unlimited.signal, parent.signal);
      assert.equal(unlimited.remainingMs(), Infinity);
      using expired = requestBudget(parent.signal, 0);
      assert.equal(expired.signal.aborted, true);
      assert.ok(expired.signal.reason instanceof DOMException);
      assert.equal(expired.signal.reason.name, "TimeoutError");
      assert.ok(expired.remainingMs() <= 0);
    }
    const preAborted = AbortSignal.abort(new Error("already"));
    {
      using budget = requestBudget(preAborted, 500);
      assert.equal(budget.signal, preAborted);
      using zeroOnAborted = requestBudget(preAborted, 0);
      assert.equal(zeroOnAborted.signal, preAborted);
    }
    assert.equal(setSpy.mock.callCount(), 0);

    const removeSpy = t.mock.method(parent.signal, "removeEventListener");
    {
      using budget = requestBudget(parent.signal, 10_000);
      assert.equal(budget.signal.aborted, false);
      assert.equal(setSpy.mock.callCount(), 1);
      parent.abort(new Error("parent aborted"));
      assert.equal(budget.signal.aborted, true);
      assert.equal(clearSpy.mock.callCount(), 1);
    }
    assert.ok(removeSpy.mock.callCount() >= 1);

    const liveParent = new AbortController();
    const liveRemoveSpy = t.mock.method(liveParent.signal, "removeEventListener");
    {
      using _budget = requestBudget(liveParent.signal, 10_000);
    }
    assert.equal(liveRemoveSpy.mock.callCount(), 1);
    assert.equal(clearSpy.mock.callCount(), 2);
  },
);

nodeTest("requestBudget re-arms past the timer limit and aborts on total expiry", (t) => {
  const clock = t.mock.method(performance, "now", () => 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = new AbortController();
  const remove = t.mock.method(parent.signal, "removeEventListener");
  {
    using budget = requestBudget(parent.signal, MAX_TIMEOUT_MS + 10);
    clock.mock.mockImplementation(() => MAX_TIMEOUT_MS);
    t.mock.timers.tick(MAX_TIMEOUT_MS);
    assert.equal(budget.signal.aborted, false);
    assert.equal(budget.remainingMs(), 10);
    clock.mock.mockImplementation(() => MAX_TIMEOUT_MS + 10);
    t.mock.timers.tick(10);
    assert.equal(budget.signal.aborted, true);
    assert.ok(budget.signal.reason instanceof DOMException);
    assert.equal(budget.signal.reason.name, "TimeoutError");
  }
  assert.equal(remove.mock.callCount(), 1);
});
