import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createInterface } from "node:readline";
import { isObject } from "../../lib/guards.mjs";
import {
  hold,
  listeningDaemon,
  nativeFixture,
  openDaemon,
  sharedFixture,
} from "./native-stream-fixture.mjs";

const waitInput = {
  app: "fixture",
  condition: { kind: "window_title", text: "ready", matchMode: "exact" },
};

nodeTest("invalid options and throwing getters preserve their pre-dispatch cause", async (t) => {
  const { NativeClient, NativeRpcError } = await nativeFixture(t);
  const client = new NativeClient({ promptOnFirstUse: true });
  t.after(() => client.stop());
  const failure = new Error("unreadable");
  const params = {
    get value() {
      throw failure;
    },
  };
  for (const method of ["list", "ping"]) {
    await assert.rejects(client.call(method, params), {
      name: "NativeRpcError",
      details: { outcome: "not_dispatched", dispatched: false },
      cause: failure,
    });
  }
  await assert.rejects(client.call("ping", {}, { timeoutMs: -1 }), (error) => {
    assert.ok(error instanceof NativeRpcError && error.cause instanceof RangeError);
    assert.deepEqual(error.details, { outcome: "not_dispatched", dispatched: false });
    return true;
  });
});

nodeTest(
  "an oversized incoming frame closes transport and rejects every pending read",
  async (t) => {
    const { NativeClient, MAX_RPC_FRAME_BYTES, gates, sessions, controls, socket } =
      await sharedFixture(t);
    const session = await socket();
    controls.launch = async () => session;
    hold(t, gates, "wait");
    hold(t, gates, "list");
    await using client = new NativeClient();
    const reads = ["wait", "list"].map((method) =>
      assert.rejects(client.call(method), {
        code: "unknown_outcome",
        message: /maximum size/u,
      }),
    );
    await nextTurn();
    const closed = sessions.closed;
    const block = Buffer.alloc(1024 * 1024, 97);
    for (let total = 0; total < MAX_RPC_FRAME_BYTES; total += block.length) {
      session.input.write(block);
    }
    assert.equal(client.status().running, true);
    session.input.write("x");
    await Promise.all(reads);
    assert.equal(sessions.closed, closed + 1);
  },
);

nodeTest(
  "a queued action snapshots nested parameters and capture settings at call time",
  async (t) => {
    const { NativeClient, controls, ...fixture } = await sharedFixture(t);
    await listeningDaemon(t, { controls, ...fixture });
    controls.launch = openDaemon;
    await using client = new NativeClient();
    const first = client.call("list");
    const key = { type: "key", key: "a" };
    const params = { actions: [key], screenshotAfter: false };
    const call = client.call("act", params);
    key.key = "b";
    params.actions.push(key);
    params.screenshotAfter = true;
    await first;
    assert.deepEqual(await call, {
      actions: [{ type: "key", key: "a" }],
      screenshotAfter: false,
    });
  },
);

nodeTest("cancelling an inspection drains its late reply without cancelling a wait", async (t) => {
  const { NativeClient, gates, methods } = await nativeFixture(t);
  const releaseWait = hold(t, gates, "wait");
  const releaseList = hold(t, gates, "list");
  const client = new NativeClient();
  t.after(() => client.stop());
  const start = methods.length;
  const controller = new AbortController();
  const wait = client.call("wait", waitInput);
  const list = assert.rejects(client.call("list", {}, { signal: controller.signal }), {
    code: "unknown_outcome",
  });
  await nextTurn();
  assert.equal(client.status().activeRequests, 2);
  controller.abort();
  await list;
  releaseList();
  assert.deepEqual(await client.call("observe", { windowId: 7 }), { windowId: 7 });
  assert.deepEqual(methods.slice(start), ["wait", "list", "cancel", "observe"]);
  releaseWait();
  assert.deepEqual(await wait, waitInput);
});

nodeTest("pure action reads overlap and cancellation preserves snapshots", async (t) => {
  const { NativeClient, methods } = await nativeFixture(t);
  const client = new NativeClient();
  t.after(() => client.stop());
  const start = methods.length;
  const controller = new AbortController();
  const read = { type: "read_text", ref: "e1" };
  const actions = [
    { type: "read_rows" },
    read,
    { type: "find_text", ref: "e1", text: "ready" },
    { type: "read_value", ref: "e2" },
  ];
  const batches = [
    { actions },
    { actions: Array.from({ length: 201 }, () => read) },
    { action: read },
    { action: "read_rows" },
  ];
  const pending = batches.map((params) =>
    assert.rejects(client.call("act", params, { signal: controller.signal }), {
      code: "unknown_outcome",
      details: { dispatched: true, outcome: "unknown" },
    }),
  );
  const observe = client.call("observe", { windowId: 7 });
  await nextTurn();
  const sent = methods.slice(start);
  controller.abort();
  const [observed] = await Promise.all([observe, ...pending]);
  assert.deepEqual(sent, ["act", "act", "act", "act", "observe"]);
  assert.deepEqual(observed, { windowId: 7 });
  assert.deepEqual(await client.reset(), { restarted: false, cleared: 1 });
  assert.deepEqual(methods.slice(start), [
    ...sent,
    "cancel",
    "cancel",
    "cancel",
    "cancel",
    "reset_snapshots",
  ]);
});

nodeTest("a non-read or malformed batch on the wire fences later reads", async (t) => {
  const { NativeClient, gates, methods } = await nativeFixture(t);
  const release = hold(t, gates, "wait");
  const client = new NativeClient();
  t.after(() => client.stop());
  const start = methods.length;
  const wait = client.call("wait", waitInput);
  const read = { type: "read_rows" };
  const press = { type: "press", ref: "e1" };
  for (const params of [
    { actions: [] },
    { actions: [null] },
    { actions: [...Array.from({ length: 200 }, () => read), press] },
    { actions: [read], action: read },
    { actions: null, action: read },
    { actions: [{ type: "future_action" }] },
    { actions: [{ type: "wait", condition: waitInput.condition }] },
    { actions: [{ ...read, toJSON: () => press }] },
  ]) {
    const controller = new AbortController();
    const act = client.call("act", params, { signal: controller.signal });
    const cancelled = assert.rejects(act, {
      details: { outcome: "not_dispatched", dispatched: false },
    });
    const list = client.call("list");
    const active = client.status().activeRequests;
    controller.abort();
    await Promise.all([cancelled, list]);
    assert.equal(active, 1);
  }
  assert.ok(!methods.slice(start).includes("act"));
  release();
  await wait;
});

nodeTest("a helper disconnect after reading record_stop leaves the outcome unknown", async (t) => {
  const { NativeClient } = await nativeFixture(t);
  const c = new NativeClient();
  t.after(() => c.stop());
  await assert.rejects(c.call("record_stop"), {
    code: "unknown_outcome",
    details: { dispatched: true, outcome: "unknown" },
  });
});

nodeTest(
  "split JSONL frames preserve unicode, escaped newlines, and structured native errors",
  async (t) => {
    const { NativeClient, NativeRpcError } = await nativeFixture(t);
    await using c = new NativeClient();
    assert.deepEqual(await c.call("echo", { text: "Ω\nsecond line" }), { text: "Ω\nsecond line" });
    await assert.rejects(c.call("refuse"), (e) => {
      assert.ok(e instanceof NativeRpcError);
      assert.equal(e.code, "stale_snapshot");
      assert.equal(e.message, "Expired");
      assert.deepEqual(e.details, { snapshotId: "expired" });
      return true;
    });
  },
);

nodeTest("a long request deadline spans Node timers without repeating the action", async (t) => {
  const { NativeClient, methods } = await nativeFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const client = new NativeClient();
  t.after(() => client.stop());
  const start = methods.length;
  const chunk = 2 ** 31 - 1;
  const pending = assert.rejects(client.call("act", {}, { timeoutMs: chunk * 2 + 25 }), {
    code: "unknown_outcome",
    details: { dispatched: true, outcome: "unknown" },
  });
  await nextTurn();
  for (const elapsed of [chunk, chunk, 24]) {
    now += elapsed;
    t.mock.timers.tick(elapsed);
    await nextTurn();
    assert.equal(client.status().activeRequests, 1);
  }
  now++;
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(methods.slice(start), ["act", "cancel"]);
});

nodeTest("aborting an exclusive action sends its cancellation before daemon EOF", async (t) => {
  const { NativeClient, controls, ...fixture } = await sharedFixture(t);
  const controller = new AbortController();
  /** @type {Record<string, unknown>[]} */
  const frames = [];
  const ended = Promise.withResolvers();
  await listeningDaemon(t, { controls, ...fixture }, (socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const frame = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(frame));
      frames.push(frame);
      controller.abort();
    });
    socket.once("end", () => ended.resolve(undefined));
  });
  controls.launch = openDaemon;
  await using client = new NativeClient();
  await assert.rejects(
    client.call("act", { action: { type: "sleep", ms: 1000 } }, { signal: controller.signal }),
    { code: "unknown_outcome", details: { dispatched: true, outcome: "unknown" } },
  );
  await ended.promise;
  assert.equal(frames[0]?.["method"], "act");
  assert.deepEqual(frames.slice(1), [{ cancel: frames[0]["id"] }]);
  assert.equal(client.status().running, false);
});

nodeTest(
  "a stalled daemon cannot hold the queue after an exclusive abort",
  { timeout: 5000 },
  async (t) => {
    const { NativeClient, controls, ...fixture } = await sharedFixture(t);
    await listeningDaemon(t, { controls, ...fixture }, (socket) => socket.pause());
    const fallback = controls.launch;
    /** @type {Awaited<ReturnType<typeof openDaemon>> | undefined} */
    let session;
    controls.launch = async (appPath) => {
      controls.launch = fallback;
      session = await openDaemon(appPath);
      return session;
    };
    await using client = new NativeClient();
    const controller = new AbortController();
    const action = assert.rejects(
      client.call(
        "act",
        { action: { type: "paste", text: "x".repeat(4 * 1024 * 1024) } },
        { signal: controller.signal },
      ),
      { code: "unknown_outcome", details: { dispatched: true, outcome: "unknown" } },
    );
    await t.waitFor(() => {
      assert.equal(session?.output.writableNeedDrain, true);
    });
    const read = client.call("list");
    controller.abort();
    await action;
    await read;
    assert.equal(client.status().activeRequests, 0);
  },
);

nodeTest(
  "queued abort is not dispatched; active timeout reports unknown mutation and closes the transport",
  async (t) => {
    const { NativeClient } = await nativeFixture(t);
    const c = new NativeClient();
    t.after(() => c.stop());
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clock = t.mock.method(performance, "now", () => 0);
    const timeout = assert.rejects(c.call("act", {}, { timeoutMs: 100 }), {
      code: "unknown_outcome",
      details: { dispatched: true, outcome: "unknown" },
    });
    await nextTurn();
    assert.equal(c.status().activeRequests, 1);
    const controller = new AbortController();
    const cancelled = assert.rejects(c.call("list", {}, { signal: controller.signal }), {
      details: { outcome: "not_dispatched", dispatched: false },
    });
    controller.abort();
    await cancelled;
    assert.equal(c.status().activeRequests, 1, "queued abort must settle before the action");
    clock.mock.mockImplementation(() => 100);
    t.mock.timers.tick(100);
    await timeout;
    assert.equal(c.status().running, false);
    assert.equal(c.status().activeRequests, 0);
  },
);

nodeTest(
  "surfaces unassociated id:'' framing errors and reconnects on the next request",
  async (t) => {
    const { NativeClient, NativeRpcError, sessions } = await nativeFixture(t);
    const c = new NativeClient({ stdio: true });
    t.after(() => c.stop());
    const before = { ...sessions };
    await assert.rejects(
      c.call("frame_error"),
      (/** @type {unknown} */ error) =>
        error instanceof NativeRpcError &&
        error.code === "invalid_argument" &&
        /maximum size/u.test(error.message),
    );
    assert.equal(c.status().running, false);
    assert.equal(sessions.closed - before.closed, 1);
    assert.deepEqual(await c.call("ping"), { pid: 123 });
    assert.equal(sessions.opened - before.opened, 2);
  },
);

nodeTest(
  "preserves unknown_outcome when an id:'' framing error arrives with multiple pending requests",
  async (t) => {
    const { NativeClient, NativeRpcError, gates, sessions } = await nativeFixture(t);
    const release = hold(t, gates, "list");
    const c = new NativeClient({ stdio: true });
    t.after(() => c.stop());
    const before = { ...sessions };
    const first = c.call("list");
    await nextTurn();
    const second = c.call("observe", { frameError: true });
    const [r1, r2] = await Promise.allSettled([first, second]);
    release();
    for (const settled of [r1, r2]) {
      assert.equal(settled.status, "rejected");
      assert.ok(settled.reason instanceof NativeRpcError);
      assert.equal(settled.reason.code, "unknown_outcome");
      assert.match(settled.reason.message, /maximum size/u);
      assert.deepEqual(settled.reason.details, { outcome: "unknown", dispatched: true });
    }
    assert.equal(c.status().running, false);
    assert.equal(sessions.closed - before.closed, 1);
    assert.deepEqual(await c.call("ping"), { pid: 123 });
    assert.equal(sessions.opened - before.opened, 2);
  },
);
