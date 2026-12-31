import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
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

nodeTest("idle deadlines above Node's maximum are clamped for both inputs", async (t) => {
  const { NativeClient } = await nativeFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const limit = 2 ** 31 - 1;
  t.mock.property(process, "env", { ...process.env, MACUSE_IDLE_TIMEOUT_MS: String(limit + 1) });
  for (const options of [undefined, { idleTimeoutMs: limit + 1 }]) {
    const client = new NativeClient(options);
    t.after(() => client.stop());
    await client.call("list");
    t.mock.timers.tick(limit - 1);
    await nextTurn();
    assert.equal(client.status().running, true);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(client.status().running, false);
  }
});

for (const restart of [false, true]) {
  nodeTest(
    `${restart ? "restart" : "stop"} joins an abandoned startup before continuing`,
    async (t) => {
      const { NativeClient, sessions } = await nativeFixture(t);
      const client = new NativeClient({ stdio: true });
      /** @type {PromiseWithResolvers<void>} */
      const gate = Promise.withResolvers();
      sessions.bundleGate = gate.promise;
      t.after(() => {
        delete sessions.bundleGate;
        gate.resolve();
        return client.stop();
      });
      const call = assert.rejects(client.call("list"), {
        details: { outcome: "not_dispatched", dispatched: false },
      });
      await nextTurn();
      delete sessions.bundleGate;
      const opened = sessions.opened;
      const operation = restart ? client.reset({ restart }) : client.stop();
      await call;
      assert.equal(await Promise.race([operation, nextTurn("pending")]), "pending");
      assert.equal(sessions.opened, opened);
      gate.resolve();
      await operation;
      assert.equal(client.status().running, restart);
      assert.equal(client.status().launchError, undefined);
    },
  );
}

nodeTest("a broken idle transport and async disposal each close exactly once", async (t) => {
  const { NativeClient, sessions, controls, socket } = await sharedFixture(t);
  const session = await socket();
  controls.launch = async () => session;
  const closed = sessions.closed;
  {
    const client = new NativeClient();
    t.after(() => client.stop());
    await client.call("list");
    session.input.push("invalid\n");
    await nextTurn();
    assert.equal(sessions.closed, closed + 1);
  }
  {
    controls.launch = async () => socket();
    await using client = new NativeClient();
    await client.call("list");
  }
  assert.equal(sessions.closed, closed + 2);
});

nodeTest(
  "tool sessions opt into first-use prompts; diagnostics and unattended runs do not",
  async (t) => {
    const { NativeClient, sessions, loadSession } = await nativeFixture(t);
    const { MacuseSession } = await loadSession();
    const env = { ...process.env };
    delete env["CI"];
    delete env["NODE_TEST_CONTEXT"];
    delete env["MACUSE_NO_PERMISSION_PROMPT"];
    t.mock.property(process, "env", env);
    const diagnostic = new NativeClient();
    t.after(() => diagnostic.stop());
    await diagnostic.call("permissions");
    assert.equal(sessions.promptOnFirstUse, false);
    for (const key of [undefined, "CI", "NODE_TEST_CONTEXT", "MACUSE_NO_PERMISSION_PROMPT"]) {
      if (key !== undefined) {
        env[key] = "1";
      }
      const session = new MacuseSession();
      t.after(() => session.stop());
      const result = await session.callTool("macuse_list");
      assert.equal(result.isError, false);
      assert.equal(sessions.promptOnFirstUse, key === undefined);
      if (key !== undefined) {
        delete env[key];
      }
    }
  },
);

nodeTest(
  "a window wait lets list and observe finish on the same helper, but fences actions",
  async (t) => {
    const { gates, methods, sessions, loadSession } = await nativeFixture(t);
    const { MacuseSession } = await loadSession();
    const release = hold(t, gates, "wait");
    const session = new MacuseSession();
    t.after(() => session.stop());
    const start = methods.length;
    const opened = sessions.opened;
    const wait = session.callTool("macuse_wait", waitInput);
    const secondWait = session.callTool("macuse_wait", { ...waitInput, app: "second" });
    const list = session.callTool("macuse_list", { includeApps: false });
    const observe = session.callTool("macuse_observe", { windowId: 7 });
    const action = session.callTool("macuse_act", {
      snapshotId: "s",
      action: { type: "press", ref: "e2" },
    });
    const after = session.callTool("macuse_list");
    await nextTurn();
    assert.deepEqual(methods.slice(start), ["wait", "wait", "list", "observe"]);
    assert.equal(sessions.opened, opened + 1);
    assert.equal((await list).details.macuse["includeApps"], false);
    assert.equal((await observe).details.macuse["windowId"], 7);
    assert.equal(session.status().native.activeRequests, 2);
    release();
    assert.equal((await wait).details.macuse["app"], waitInput.app);
    assert.equal((await secondWait).details.macuse["app"], "second");
    await nextTurn();
    assert.deepEqual(methods.slice(start), ["wait", "wait", "list", "observe", "act"]);
    await session.stop();
    assert.equal((await action).details.macuse["outcome"], "unknown");
    assert.equal((await after).details.macuse["outcome"], "not_dispatched");
  },
);

nodeTest("stop disconnects a shared socket; only restart requests daemon shutdown", async (t) => {
  const { NativeClient, methods, sessions, controls, socket } = await sharedFixture(t);
  controls.launch = async () => socket({ pid: 4242 });
  const client = new NativeClient();
  t.after(() => client.stop());
  const start = methods.length;
  const closed = sessions.closed;
  await client.call("list");
  assert.equal(client.status().sharedDaemon, true);
  assert.equal(client.status().transport, "socket");
  await client.stop();
  assert.equal(sessions.closed, closed + 1);
  assert.deepEqual(methods.slice(start), ["list"]);
  await client.call("list");
  assert.deepEqual(await client.reset({ restart: true }), { restarted: true });
  assert.deepEqual(methods.slice(start), ["list", "list", "shutdown", "terminate:4242", "ping"]);
  assert.equal(sessions.closed, closed + 2);
  assert.equal(client.status().running, true);
});

nodeTest(
  "fresh restart waits for the listening daemon to exit before opening a replacement",
  async (t) => {
    const { NativeClient, methods, controls, ...fixture } = await sharedFixture(t);
    await listeningDaemon(t, { controls, methods, ...fixture });
    await using client = new NativeClient();
    const start = methods.length;
    const launch = t.mock.method(controls, "launch");
    /** @type {PromiseWithResolvers<number>} */
    const terminating = Promise.withResolvers();
    const exited = Promise.withResolvers();
    controls.terminate = async (pid) => {
      assert.equal(pid, 4242);
      terminating.resolve(pid);
      await exited.promise;
    };
    const restart = client.reset({ restart: true });
    const pid = await Promise.race([terminating.promise, restart]);
    exited.resolve(undefined);
    assert.equal(pid, 4242);
    assert.deepEqual(methods.slice(start), ["shutdown"]);
    assert.equal(launch.mock.callCount(), 0);
    assert.deepEqual(await restart, { restarted: true });
    assert.deepEqual(methods.slice(start), ["shutdown", "ping"]);
    assert.equal(client.status().pid, 123);
  },
);

nodeTest(
  "restart fails without relaunching if the original daemon cannot be terminated",
  async (t) => {
    const { NativeClient, controls, ...fixture } = await sharedFixture(t);
    await listeningDaemon(t, { controls, ...fixture });
    await using client = new NativeClient();
    const launch = t.mock.method(controls, "launch");
    controls.terminate = async () => {
      throw new Error("Daemon still running");
    };
    await assert.rejects(client.reset({ restart: true }), /Daemon still running/u);
    assert.equal(launch.mock.callCount(), 0);
  },
);

nodeTest(
  "permission prompts are scoped to each client's requests on the same daemon",
  async (t) => {
    const { NativeClient, controls, ...fixture } = await sharedFixture(t);
    await listeningDaemon(t, { controls, ...fixture });
    controls.launch = openDaemon;
    await using interactive = new NativeClient({ promptOnFirstUse: true });
    await using unattended = new NativeClient({ promptOnFirstUse: false });
    for (const method of ["list", "observe", "act", "wait", "record_start"]) {
      assert.deepEqual(await interactive.call(method), { promptOnFirstUse: true });
      assert.deepEqual(await unattended.call(method), { promptOnFirstUse: false });
    }
    assert.deepEqual(await interactive.call("permissions"), {});
  },
);

nodeTest("reset aborts both active calls and clears queued work", async (t) => {
  const { NativeClient, gates, loadSession } = await nativeFixture(t);
  const { MacuseSession } = await loadSession();
  hold(t, gates, "wait");
  hold(t, gates, "observe");
  const session = new MacuseSession({ nativeClient: new NativeClient() });
  t.after(() => session.stop());
  const wait = session.callTool("macuse_wait", waitInput);
  const observe = session.callTool("macuse_observe", { windowId: 7 });
  const action = session.callTool("macuse_act", { action: { type: "sleep", ms: 1 } });
  const list = session.callTool("macuse_list");
  await nextTurn();
  assert.equal(session.status().native.activeRequests, 2);
  assert.equal((await session.reset()).isError, false);
  assert.equal((await wait).details.macuse["outcome"], "unknown");
  assert.equal((await observe).details.macuse["outcome"], "unknown");
  assert.equal((await action).details.macuse["outcome"], "not_dispatched");
  assert.equal((await list).details.macuse["outcome"], "not_dispatched");
  assert.equal(session.status().native.activeRequests, 0);
});

nodeTest(
  "cold and stopped reset({ restart: false }) returns cleared: 0 without launching helper",
  async (t) => {
    const { NativeClient, sessions } = await nativeFixture(t);
    const c = new NativeClient();
    t.after(() => c.stop());
    const before = { ...sessions };
    assert.deepEqual(await c.reset(), { restarted: false, cleared: 0 });
    assert.equal(sessions.opened, 0);
    await c.call("list");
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
    const { NativeClient, sessions } = await nativeFixture(t);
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
      details: { outcome: "not_dispatched", dispatched: false },
    });
    await nextTurn();
    const queuedReset = assert.rejects(c.reset({ restart: false }), {
      details: { outcome: "not_dispatched", dispatched: false },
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

nodeTest(
  "records helper PID from hello frame and auto-closes idle helper unless recording is active",
  async (t) => {
    const { NativeClient, sessions } = await nativeFixture(t);
    sessions.helloPid = 4242;
    delete sessions.recordedPid;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const c = new NativeClient({ idleTimeoutMs: 60 });
    t.after(async () => {
      delete sessions.helloPid;
      delete sessions.recordedPid;
      await c.stop();
    });
    const before = { ...sessions };
    await c.call("echo", { ok: true });
    assert.equal(c.status().pid, 4242);
    assert.equal(sessions.recordedPid, 4242);
    assert.equal(c.status().running, true);

    // Wait past idleTimeoutMs: helper closes cleanly without blocking exit, then respawns on next call.
    t.mock.timers.tick(60);
    await nextTurn();
    assert.equal(c.status().running, false);
    assert.equal(sessions.closed - before.closed, 1);

    // Active recording pauses idle auto-shutdown until recording stops.
    await c.call("record_start", { active: true });
    assert.equal(sessions.opened - before.opened, 2);
    t.mock.timers.tick(60);
    await nextTurn();
    assert.equal(c.status().running, true, "active recording must keep helper alive");
    assert.equal(sessions.closed - before.closed, 1);

    await c.call("record_status", { active: false });
    t.mock.timers.tick(60);
    await nextTurn();
    assert.equal(c.status().running, false, "idle auto-shutdown resumes after recording ends");
    assert.equal(sessions.closed - before.closed, 2);
  },
);

nodeTest("a timed-out recording expiry check retries on the same live helper", async (t) => {
  const { NativeClient, gates, methods, sessions } = await nativeFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const advance = async (/** @type {number} */ ms) => {
    now += ms;
    t.mock.timers.tick(ms);
    await nextTurn();
  };
  await using client = new NativeClient({ idleTimeoutMs: 60 });
  const release = hold(t, gates, "record_status");
  sessions.recordStatusReply = () => ({ active: false });
  t.after(() => {
    delete sessions.recordStatusReply;
  });
  const start = methods.length;
  const opened = sessions.opened;
  await client.call("record_start", { active: true, elapsedMs: 0, maxDurationSec: 1 });
  await advance(1025);
  await advance(5000);
  release();
  await advance(500);
  await advance(60);
  assert.deepEqual(methods.slice(start), [
    "record_start",
    "record_status",
    "cancel",
    "record_status",
  ]);
  assert.equal(sessions.opened, opened + 1);
  assert.equal(client.status().running, false);
});

nodeTest("a disconnected recording clears status and joins cleanup before reconnect", async (t) => {
  const { NativeClient, controls, socket } = await sharedFixture(t);
  const session = await socket();
  const replacement = controls.launch;
  controls.launch = async () => {
    controls.launch = replacement;
    return session;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await using client = new NativeClient({ idleTimeoutMs: 60 });
  await client.call("record_start", { active: true, maxDurationSec: 1 });
  const close = session.close;
  const gate = Promise.withResolvers();
  t.mock.method(session, "close", async () => {
    await gate.promise;
    await close();
  });
  session.input.push(null);
  await nextTurn();
  const lost = client.status();
  assert.equal(lost.running, false);
  assert.equal(lost.transport, undefined);
  assert.equal(lost.sharedDaemon, undefined);
  assert.equal(lost.pid, undefined);
  const read = client.call("list");
  const pending = await Promise.race([read, nextTurn("pending")]);
  gate.resolve(undefined);
  assert.equal(pending, "pending");
  await read;
  t.mock.timers.tick(60);
  await nextTurn();
  assert.equal(client.status().running, false);
});

nodeTest(
  "reset({ restart: false }) returns cleared: 0 if the connection disconnects before dispatch",
  async (t) => {
    const { NativeClient, gates, controls, socket } = await sharedFixture(t);
    const session = await socket();
    controls.launch = async () => session;
    const release = hold(t, gates, "list");
    const client = new NativeClient();
    t.after(() => client.stop());
    const pendingList = assert.rejects(client.call("list"), { code: "unknown_outcome" });
    await nextTurn();
    const resetPromise = client.reset({ restart: false });
    session.input.push(null);
    release();
    await pendingList;
    assert.deepEqual(await resetPromise, { restarted: false, cleared: 0 });
  },
);

nodeTest(
  "record_status without maxDurationSec preserves an armed recording expiry timer",
  async (t) => {
    const { NativeClient, sessions } = await nativeFixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let checks = 0;
    sessions.recordStatusReply = () => {
      checks += 1;
      if (checks === 1) {
        return { active: true };
      }
      return { active: false };
    };
    const client = new NativeClient({ idleTimeoutMs: 60 });
    t.after(async () => {
      delete sessions.recordStatusReply;
      await client.stop();
    });
    await client.call("record_start", { active: true, elapsedMs: 0, maxDurationSec: 0.1 });
    // First manual status omits maxDurationSec; armed timer must stay intact.
    await client.call("record_status");
    assert.equal(checks, 1);
    t.mock.timers.tick(125);
    await nextTurn();
    assert.equal(
      checks,
      2,
      "armed expiry timer must still fire after status omitted maxDurationSec",
    );
    t.mock.timers.tick(60);
    await nextTurn();
    assert.equal(client.status().running, false);
  },
);
