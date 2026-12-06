import assert from "node:assert/strict";
import nodeTest from "node:test";
import { registerHooks } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { sessions } from "./native-stream-fixture.mjs";
const helper = new URL("./native-stream-fixture.mjs", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "./helper-bundle.mjs" &&
      context.parentURL?.endsWith("/native-client.mjs") === true
      ? { url: helper, shortCircuit: true }
      : next(specifier, context);
  },
});
const { NativeClient, NativeRpcError } = await import("../../lib/native-client.mjs");
hooks.deregister();
nodeTest("a helper disconnect after reading record_stop leaves the outcome unknown", async (t) => {
  const c = new NativeClient();
  t.after(() => c.stop());
  await assert.rejects(c.call("record_stop"), {
    code: "unknown_outcome",
    details: { dispatched: true, outcome: "unknown" },
  });
});
nodeTest(
  "split JSONL frames, structured native errors and reset/restart/stop ownership",
  async (t) => {
    const c = new NativeClient();
    t.after(() => c.stop());
    const before = { ...sessions };
    assert.deepEqual(await c.call("echo", { text: "Ω\nsecond line" }), { text: "Ω\nsecond line" });
    await assert.rejects(c.call("refuse"), (e) => {
      assert.ok(e instanceof NativeRpcError);
      assert.equal(e.code, "stale_snapshot");
      assert.equal(e.message, "Expired");
      assert.deepEqual(e.details, { snapshotId: "expired" });
      return true;
    });
    assert.deepEqual(await c.reset(), { restarted: false, cleared: 1 });
    assert.deepEqual(await c.reset({ restart: true }), { restarted: true });
    assert.equal(c.status().pid, 123);
    await Promise.all([c.stop(), c.stop()]);
    assert.equal(c.status().running, false);
    assert.equal(sessions.opened - before.opened, 2);
    assert.equal(sessions.closed - before.closed, 2);
  },
);
nodeTest(
  "queued abort is not dispatched; active timeout reports unknown mutation and closes the transport",
  async (t) => {
    const c = new NativeClient();
    t.after(() => c.stop());
    const keepAlive = setInterval(() => {
      /* In-memory streams do not keep AbortSignal.timeout alive. */
    }, 1000);
    t.after(() => clearInterval(keepAlive));
    const timeout = assert.rejects(c.call("act", {}, { timeoutMs: 100 }), {
      code: "unknown_outcome",
      details: { dispatched: true, outcome: "unknown" },
    });
    await nextTurn();
    assert.equal(c.status().activeRequests, 1);
    const controller = new AbortController();
    const cancelled = assert.rejects(c.call("echo", {}, { signal: controller.signal }), {
      details: { outcome: "not_dispatched" },
    });
    controller.abort();
    await cancelled;
    await timeout;
    assert.equal(c.status().running, false);
    assert.equal(c.status().activeRequests, 0);
  },
);
nodeTest(
  "cold and stopped reset({ restart: false }) returns cleared: 0 without launching helper",
  async (t) => {
    const c = new NativeClient();
    t.after(() => c.stop());
    const before = { ...sessions };
    assert.deepEqual(await c.reset(), { restarted: false, cleared: 0 });
    assert.deepEqual(await c.reset({ restart: false }), { restarted: false, cleared: 0 });
    assert.equal(c.status().running, false);
    assert.equal(sessions.opened, before.opened);
    assert.deepEqual(await c.call("echo", { text: "warm" }), { text: "warm" });
    assert.equal(sessions.opened - before.opened, 1);
    await c.stop();
    assert.deepEqual(await c.reset({ restart: false }), { restarted: false, cleared: 0 });
    assert.equal(c.status().running, false);
    assert.equal(sessions.opened - before.opened, 1);
  },
);
nodeTest(
  "queued reset({ restart: false }) rejects immediately with not_dispatched when stop() aborts during bundle build",
  async (t) => {
    const c = new NativeClient();
    /** @type {(() => void) | undefined} */
    let releaseBuild;
    sessions.bundleGate = new Promise((resolve) => {
      releaseBuild = resolve;
    });
    t.after(async () => {
      releaseBuild?.();
      delete sessions.bundleGate;
      await c.stop();
    });
    const before = { ...sessions };
    const first = assert.rejects(c.call("echo", { text: "building" }), {
      details: { outcome: "not_dispatched" },
    });
    await nextTurn();
    const queuedReset = assert.rejects(c.reset({ restart: false }), {
      details: { outcome: "not_dispatched" },
    });
    const stopped = c.stop();
    // Must settle before the helper bundle build finishes.
    await queuedReset;
    releaseBuild?.();
    await first;
    await stopped;
    assert.equal(sessions.opened, before.opened);
  },
);
