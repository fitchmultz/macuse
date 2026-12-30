import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isObject } from "../../lib/guards.mjs";
import {
  connectDaemon,
  daemonSocketPath,
  terminateHelperPid as terminatePid,
} from "../../lib/helper-bundle.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  ensureHelperBundle as fixtureBundle,
  gates,
  methods,
  mockHelperBundle,
  sessions,
  launchHelperSession as launchFixture,
} from "./native-stream-fixture.mjs";
const hooks = mockHelperBundle();
const { NativeClient, NativeRpcError, MAX_RPC_FRAME_BYTES } =
  await import("../../lib/native-client.mjs");
hooks.deregister();

// Reuse the split-frame transport, with socket ownership and a fake daemon PID.
export { connectDaemon, daemonSocketPath };
export const ensureHelperBundle = nodeTest.mock.fn(fixtureBundle);
export const launchHelperSession = nodeTest.mock.fn(
  async (/** @type {Parameters<typeof launchFixture>} */ ...args) => {
    const prevHello = sessions.helloPid;
    if (prevHello === undefined) {
      sessions.helloPid = 123;
    }
    try {
      return {
        ...(await launchFixture(...args)),
        transport: "socket",
        sharedDaemon: true,
      };
    } finally {
      if (prevHello === undefined) {
        delete sessions.helloPid;
      }
    }
  },
);
export const terminateHelperPid = nodeTest.mock.fn(async (/** @type {number} */ pid) => {
  methods.push(`terminate:${pid}`);
});

/** @param {ConstructorParameters<typeof NativeClient>[0]} [options] */
async function sharedClient(options) {
  const url = new URL("../../lib/native-client.mjs?shared", import.meta.url).href;
  const redirect = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === url && specifier === "./helper-bundle.mjs"
        ? { url: import.meta.url, shortCircuit: true }
        : next(specifier, context);
    },
  });
  try {
    /** @returns {Promise<typeof import("../../lib/native-client.mjs")>} */
    const load = () => import(url);
    const module = await load();
    return new module.NativeClient(options);
  } finally {
    redirect.deregister();
  }
}

/** @param {import("node:test").TestContext} t @param {(socket:import("node:net").Socket) => void} [handle] */
async function listeningDaemon(t, handle) {
  const dir = await mkdtemp(join(tmpdir(), "mu-rpc-"));
  const bundle = { ...(await fixtureBundle()), appPath: join(dir, "MacuseHelper.app") };
  ensureHelperBundle.mock.mockImplementation(async () => bundle);
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.write(JSON.stringify({ hello: true, pid: 4242, buildTag: bundle.buildTag }) + "\n");
    if (handle !== undefined) {
      handle(socket);
      return;
    }
    createInterface({ input: socket }).on("line", (line) => {
      const request = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(request) && typeof request["method"] === "string");
      methods.push(request["method"]);
      socket.write(
        JSON.stringify({ id: request["id"], ok: true, result: request["params"] }) + "\n",
      );
    });
  });
  t.after(async () => {
    ensureHelperBundle.mock.restore();
    for (const socket of sockets) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
    await rm(dir, { recursive: true, force: true });
  });
  const path = daemonSocketPath(bundle.appPath);
  assert.ok(path !== undefined);
  server.listen(path);
  await once(server, "listening");
}

/** @param {import("node:test").TestContext} t @param {string} method */
function hold(t, method) {
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  gates.set(method, gate.promise);
  t.after(() => {
    gates.delete(method);
    gate.resolve();
  });
  return gate.resolve;
}

const waitInput = {
  app: "fixture",
  condition: { kind: "window_title", text: "ready", matchMode: "exact" },
};

nodeTest("idle deadlines above Node's maximum are clamped for both inputs", async (t) => {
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

nodeTest("invalid options and throwing getters preserve their pre-dispatch cause", async () => {
  const client = new NativeClient({ promptOnFirstUse: true });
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

for (const restart of [false, true]) {
  nodeTest(
    `${restart ? "restart" : "stop"} joins an abandoned startup before continuing`,
    async (t) => {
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

nodeTest("malformed daemon identities close once without dispatch", async (t) => {
  const start = methods.length;
  for (const fields of [
    { appPath: "bad\0path" },
    { appPath: 1 },
    { pid: -1 },
    { pid: 0 },
    { pid: 1.5 },
    { pid: 2 ** 53 },
  ]) {
    const client = await sharedClient();
    t.after(() => client.stop());
    const closed = sessions.closed;
    launchHelperSession.mock.mockImplementationOnce(async (...args) => {
      const session = await launchFixture(...args);
      session.input.push(
        `${JSON.stringify({ hello: true, pid: 123, buildTag: "fixture", ...fields })}\n`,
      );
      return { ...session, transport: "socket", sharedDaemon: true };
    });
    await assert.rejects(client.call("list"), {
      details: { outcome: "not_dispatched", dispatched: false },
    });
    assert.equal(sessions.closed, closed + 1);
    assert.equal(client.status().pid, undefined);
    assert.match(client.status().launchError ?? "", /did not identify itself/u);
  }
  assert.equal(methods.length, start);
});

nodeTest("ping never replaces a valid helper PID with invalid data", async (t) => {
  const client = await sharedClient();
  t.after(() => client.stop());
  await client.call("list");
  const session = await launchHelperSession.mock.calls.at(-1)?.result;
  assert.ok(session);
  for (const pid of [-1, 0, 1.5, 2 ** 53]) {
    const patch = t.mock.method(session.output, "write", (/** @type {string} */ line) => {
      const request = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(request));
      session.input.push(`${JSON.stringify({ id: request["id"], ok: true, result: { pid } })}\n`);
      return true;
    });
    await client.call("ping");
    patch.mock.restore();
    assert.equal(client.status().pid, 123);
  }
});

nodeTest("a broken idle transport and async disposal each close exactly once", async (t) => {
  const closed = sessions.closed;
  {
    const client = await sharedClient();
    t.after(() => client.stop());
    await client.call("list");
    const session = await launchHelperSession.mock.calls.at(-1)?.result;
    assert.ok(session);
    session.input.push("invalid\n");
    await nextTurn();
    assert.equal(sessions.closed, closed + 1);
  }
  {
    await using client = new NativeClient();
    await client.call("list");
  }
  assert.equal(sessions.closed, closed + 2);
});

nodeTest(
  "an oversized incoming frame closes transport and rejects every pending read",
  async (t) => {
    hold(t, "wait");
    hold(t, "list");
    await using client = await sharedClient();
    const reads = ["wait", "list"].map((method) =>
      assert.rejects(client.call(method), {
        code: "unknown_outcome",
        message: /maximum size/u,
      }),
    );
    await nextTurn();
    const session = await launchHelperSession.mock.calls.at(-1)?.result;
    assert.ok(session);
    const closed = sessions.closed;
    const block = Buffer.alloc(1024 * 1024, 97);
    for (let total = 0; total < MAX_RPC_FRAME_BYTES; total += block.length) {
      session.input.emit("data", block);
    }
    assert.equal(client.status().running, true);
    session.input.emit("data", Buffer.from("x"));
    await Promise.all(reads);
    assert.equal(sessions.closed, closed + 1);
  },
);

nodeTest("cancel write and close failures do not hide a lost reply", async (t) => {
  hold(t, "wait");
  const client = await sharedClient();
  t.after(() => client.stop());
  const controller = new AbortController();
  const failure = new Error("cancel failed");
  const request = assert.rejects(client.call("wait", {}, { signal: controller.signal }), {
    code: "unknown_outcome",
    cause: failure,
    details: { outcome: "unknown", dispatched: true },
  });
  await nextTurn();
  const session = await launchHelperSession.mock.calls.at(-1)?.result;
  assert.ok(session);
  const close = session.close;
  t.mock.method(session, "close", async () => {
    await close();
    throw new Error("close failed");
  });
  t.mock.method(session.output, "write", () => {
    throw failure;
  });
  controller.abort();
  await request;
  assert.equal(client.status().running, false);
});

/** @param {string} appPath */
async function openDaemon(appPath) {
  const path = daemonSocketPath(appPath);
  assert.ok(path !== undefined);
  const socket = await connectDaemon(path, new AbortController().signal);
  assert.ok(socket);
  return { ...socket, transport: "socket", sharedDaemon: true };
}

nodeTest(
  "a queued action snapshots nested parameters and capture settings at call time",
  async (t) => {
    await listeningDaemon(t);
    launchHelperSession.mock.mockImplementationOnce(openDaemon);
    await using client = await sharedClient();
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

nodeTest(
  "tool sessions opt into first-use prompts; diagnostics and unattended runs do not",
  async (t) => {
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
    const release = hold(t, "wait");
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

nodeTest("parallel cold reads share startup even when the first caller aborts", async (t) => {
  const client = new NativeClient();
  const opened = sessions.opened;
  const start = methods.length;
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  sessions.bundleGate = gate.promise;
  t.after(() => {
    gate.resolve();
    delete sessions.bundleGate;
    return client.stop();
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(client.call("list", {}, { signal: controller.signal }), {
    details: { outcome: "not_dispatched", dispatched: false },
  });
  const list = client.call("list", { includeWindows: false });
  const observe = client.call("observe", { windowId: 7 });
  assert.equal(client.status().activeRequests, 3);
  controller.abort();
  await cancelled;
  gate.resolve();
  assert.deepEqual(await list, { includeWindows: false });
  assert.deepEqual(await observe, { windowId: 7 });
  assert.equal(sessions.opened, opened + 1);
  assert.deepEqual(methods.slice(start), ["list", "observe"]);
});

nodeTest("non-abort helper startup errors keep their original code and message", async (t) => {
  const client = new NativeClient();
  const failure = Object.assign(new Error("Fixture unavailable"), { code: "ENOENT" });
  sessions.bundleGate = Promise.reject(failure);
  t.after(() => {
    delete sessions.bundleGate;
    return client.stop();
  });
  await assert.rejects(client.call("act"), (error) => {
    assert.ok(error instanceof NativeRpcError);
    assert.equal(error.cause, failure);
    assert.equal(error.code, failure.code);
    assert.equal(error.message, failure.message);
    assert.deepEqual(error.details, { outcome: "not_dispatched", dispatched: false });
    return true;
  });
  assert.equal(client.status().launchError, failure.message);
  delete sessions.bundleGate;
  await client.call("list");
  assert.equal(client.status().launchError, undefined);
});

nodeTest(
  "helper startup failures stop native and Apple Events actions before dispatch",
  async (t) => {
    const session = new MacuseSession();
    const start = methods.length;
    const opened = sessions.opened;
    const failure = Object.assign(new Error("Fixture unavailable"), { code: "ENOENT" });
    sessions.bundleGate = Promise.reject(failure);
    t.after(() => {
      delete sessions.bundleGate;
      return session.stop();
    });
    for (const input of [
      { windowId: 7, action: { type: "press", ref: { role: "AXButton", text: "Fixture" } } },
      { windowId: 7, tabIndex: 1, action: { type: "page_click", target: { css: "#fixture" } } },
    ]) {
      const { structuredContent: result } = await session.callTool("macuse_act", input);
      assert.equal(result.isError, true);
      assert.equal(result.outcome, "not_dispatched");
      assert.equal(result.dispatched, false);
      assert.equal(result.completedCount, 0);
      assert.deepEqual(result.error, { code: failure.code, message: failure.message });
    }
    assert.equal(sessions.opened, opened);
    assert.deepEqual(methods.slice(start), []);
  },
);

nodeTest("aborting before the write leaves concurrent reads on the same helper", async (t) => {
  const client = new NativeClient();
  t.after(() => client.stop());
  await client.call("list");
  const opened = sessions.opened;
  const controller = new AbortController();
  const cancelled = assert.rejects(client.call("list", {}, { signal: controller.signal }), {
    details: { outcome: "not_dispatched", dispatched: false },
  });
  const other = client.call("observe", { windowId: 7 });
  controller.abort();
  await cancelled;
  assert.deepEqual(await other, { windowId: 7 });
  assert.equal(sessions.opened, opened);
});

nodeTest("a stream write failure cannot rule out a partially dispatched mutation", async (t) => {
  const client = await sharedClient();
  sessions.helloPid = 4242;
  t.after(() => {
    delete sessions.helloPid;
    return client.stop();
  });
  await client.call("list");
  const socket = await launchHelperSession.mock.calls.at(-1)?.result;
  assert.ok(socket);
  t.mock.method(socket.output, "write", () => {
    throw new Error("Fixture stream write failed");
  });
  await assert.rejects(client.call("act"), {
    code: "unknown_outcome",
    message: /Fixture stream write failed/u,
    details: { dispatched: true, outcome: "unknown" },
  });
  assert.equal(client.status().launchError, undefined);
});

nodeTest("stop disconnects a shared socket; only restart requests daemon shutdown", async (t) => {
  const client = await sharedClient();
  sessions.helloPid = 4242;
  t.after(() => {
    delete sessions.helloPid;
    return client.stop();
  });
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
    await listeningDaemon(t);
    await using client = await sharedClient();
    const start = methods.length;
    const launches = launchHelperSession.mock.callCount();
    /** @type {PromiseWithResolvers<number>} */
    const terminating = Promise.withResolvers();
    const exited = Promise.withResolvers();
    terminateHelperPid.mock.mockImplementationOnce(async (pid) => {
      terminating.resolve(pid);
      await exited.promise;
    });
    const restart = client.reset({ restart: true });
    const pid = await Promise.race([terminating.promise, restart]);
    exited.resolve(undefined);
    assert.equal(pid, 4242);
    assert.deepEqual(methods.slice(start), ["shutdown"]);
    assert.equal(launchHelperSession.mock.callCount(), launches);
    assert.deepEqual(await restart, { restarted: true });
    assert.deepEqual(methods.slice(start), ["shutdown", "ping"]);
    assert.equal(client.status().pid, 123);
  },
);

nodeTest(
  "restart fails without relaunching if the original daemon cannot be terminated",
  async (t) => {
    await listeningDaemon(t);
    await using client = await sharedClient();
    const launches = launchHelperSession.mock.callCount();
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const kill = t.mock.method(process, "kill", () => {
      now += 3_000;
      return true;
    });
    terminateHelperPid.mock.mockImplementationOnce(terminatePid);
    await assert.rejects(client.reset({ restart: true }), /4242.*still running/u);
    assert.deepEqual(kill.mock.calls.map(({ arguments: [, signal] }) => signal).filter(Boolean), [
      "SIGTERM",
      "SIGKILL",
    ]);
    assert.equal(launchHelperSession.mock.callCount(), launches);
  },
);

nodeTest(
  "permission prompts are scoped to each client's requests on the same daemon",
  async (t) => {
    await listeningDaemon(t);
    launchHelperSession.mock.mockImplementation(openDaemon);
    t.after(() => launchHelperSession.mock.restore());
    await using interactive = await sharedClient({ promptOnFirstUse: true });
    await using unattended = await sharedClient({ promptOnFirstUse: false });
    for (const method of ["list", "observe", "act", "wait", "record_start"]) {
      assert.deepEqual(await interactive.call(method), { promptOnFirstUse: true });
      assert.deepEqual(await unattended.call(method), { promptOnFirstUse: false });
    }
    assert.deepEqual(await interactive.call("permissions"), {});
  },
);

nodeTest(
  "shared daemon accepts a canonical hello path for a symlinked helper directory",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mu-helper-"));
    t.after(async () => {
      ensureHelperBundle.mock.restore();
      launchHelperSession.mock.restore();
      await rm(dir, { recursive: true, force: true });
    });
    await mkdir(join(dir, "MacuseHelper.app"));
    await symlink(dir, join(dir, "alias"), "dir");
    const appPath = join(dir, "alias", "MacuseHelper.app");
    const canonical = await realpath(appPath);
    const bundle = { ...(await fixtureBundle()), appPath };
    ensureHelperBundle.mock.mockImplementation(async () => bundle);
    launchHelperSession.mock.mockImplementation(async () => {
      const session = await launchFixture(appPath, { promptOnFirstUse: false });
      session.input.push(
        `${JSON.stringify({ hello: true, pid: 4242, appPath: canonical, buildTag: bundle.buildTag })}\n`,
      );
      return { ...session, transport: "socket", sharedDaemon: true };
    });
    await using client = await sharedClient();
    const before = methods.length;
    await client.call("list");
    assert.deepEqual(methods.slice(before), ["list"]);
  },
);

nodeTest(
  "shared daemon rejects missing hello identity and stale replacement before dispatch",
  async (t) => {
    const bundle = { ...(await fixtureBundle()), buildTag: "expected-tag" };
    ensureHelperBundle.mock.mockImplementation(async () => bundle);
    t.after(() => {
      ensureHelperBundle.mock.restore();
      launchHelperSession.mock.restore();
    });

    // Missing hello frame (socket closes without sending hello) fails before dispatch.
    launchHelperSession.mock.mockImplementationOnce(async () => {
      const session = await launchFixture(bundle.appPath, { promptOnFirstUse: false });
      session.input.push(null);
      return { ...session, transport: "socket", sharedDaemon: true };
    });
    const missingClient = await sharedClient();
    t.after(() => missingClient.stop());
    const beforeMissing = methods.length;
    await assert.rejects(missingClient.call("list"), /did not identify itself before dispatch/u);
    assert.deepEqual(methods.slice(beforeMissing), []);

    // Stale initial daemon is shut down, and a still-stale replacement fails before dispatch.
    const makeStale = async (/** @type {number} */ pid, /** @type {string} */ tag) => {
      const session = await launchFixture(bundle.appPath, { promptOnFirstUse: false });
      session.input.push(
        `${JSON.stringify({ hello: true, pid, buildTag: tag, appPath: bundle.appPath })}\n`,
      );
      return { ...session, transport: "socket", sharedDaemon: true };
    };
    let staleAttempts = 0;
    launchHelperSession.mock.mockImplementation(() => {
      staleAttempts += 1;
      return staleAttempts === 1 ? makeStale(4242, "old-tag") : makeStale(4243, "still-old-tag");
    });
    const staleClient = await sharedClient();
    t.after(() => staleClient.stop());
    const beforeStale = methods.length;
    await assert.rejects(
      staleClient.call("list"),
      /Replacement Macuse Helper did not match the expected bundle identity/u,
    );
    assert.deepEqual(methods.slice(beforeStale), ["shutdown", "terminate:4242"]);

    // Aborting via stop() while hello probe is still pending closes the uncached socket.
    let closedPending = 0;
    launchHelperSession.mock.mockImplementationOnce(async () => {
      const session = await launchFixture(bundle.appPath, { promptOnFirstUse: false });
      const origClose = session.close;
      return {
        ...session,
        transport: "socket",
        sharedDaemon: true,
        close: async () => {
          closedPending += 1;
          await origClose();
        },
      };
    });
    const abortClient = await sharedClient();
    const pendingCall = assert.rejects(abortClient.call("list"));
    await Promise.resolve();
    await abortClient.stop();
    await pendingCall;
    assert.equal(closedPending, 1);
  },
);

nodeTest("cancelling an inspection drains its late reply without cancelling a wait", async (t) => {
  const releaseWait = hold(t, "wait");
  const releaseList = hold(t, "list");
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

nodeTest("cancelling a wait keeps the helper that owns the inspection snapshot", async (t) => {
  const release = hold(t, "wait");
  const client = new NativeClient();
  t.after(() => client.stop());
  const start = methods.length;
  const opened = sessions.opened;
  const controller = new AbortController();
  const wait = assert.rejects(client.call("wait", waitInput, { signal: controller.signal }), {
    code: "unknown_outcome",
  });
  await client.call("observe", { windowId: 7 });
  controller.abort();
  await wait;
  release();
  assert.deepEqual(await client.reset(), { restarted: false, cleared: 1 });
  assert.deepEqual(methods.slice(start), ["wait", "observe", "cancel", "reset_snapshots"]);
  assert.equal(sessions.opened, opened + 1);
});

nodeTest("pure action reads overlap and cancellation preserves snapshots", async (t) => {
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
  const release = hold(t, "wait");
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
    { actions: [read], action: null },
    { actions: null, action: read },
    { actions: [{ type: "future_action" }] },
    { actions: [{ type: "wait", condition: waitInput.condition }] },
    { actions: [{ type: "sleep", ms: 1 }] },
    { actions: [read, press] },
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

nodeTest("reset aborts both active calls and clears queued work", async (t) => {
  hold(t, "wait");
  hold(t, "observe");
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
nodeTest("a long request deadline spans Node timers without repeating the action", async (t) => {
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
  const controller = new AbortController();
  /** @type {Record<string, unknown>[]} */
  const frames = [];
  const ended = Promise.withResolvers();
  await listeningDaemon(t, (socket) => {
    createInterface({ input: socket }).on("line", (line) => {
      const frame = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(frame));
      frames.push(frame);
      controller.abort();
    });
    socket.once("end", () => ended.resolve(undefined));
  });
  launchHelperSession.mock.mockImplementationOnce(openDaemon);
  await using client = await sharedClient();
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
    await listeningDaemon(t, (socket) => socket.pause());
    launchHelperSession.mock.mockImplementationOnce(openDaemon);
    await using client = await sharedClient();
    const controller = new AbortController();
    const action = assert.rejects(
      client.call(
        "act",
        { action: { type: "paste", text: "x".repeat(4 * 1024 * 1024) } },
        { signal: controller.signal },
      ),
      { code: "unknown_outcome", details: { dispatched: true, outcome: "unknown" } },
    );
    await t.waitFor(async () => {
      const session = await launchHelperSession.mock.calls.at(-1)?.result;
      assert.equal(session?.output.writableNeedDrain, true);
    });
    const read = client.call("list");
    controller.abort();
    await action;
    await read;
    assert.equal(client.status().activeRequests, 0);
  },
);

nodeTest("a timed-out recording expiry check retries on the same live helper", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const advance = async (/** @type {number} */ ms) => {
    now += ms;
    t.mock.timers.tick(ms);
    await nextTurn();
  };
  await using client = new NativeClient({ idleTimeoutMs: 60 });
  const release = hold(t, "record_status");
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
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await using client = await sharedClient({ idleTimeoutMs: 60 });
  await client.call("record_start", { active: true, maxDurationSec: 1 });
  const session = await launchHelperSession.mock.calls.at(-1)?.result;
  assert.ok(session);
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
  "queued abort is not dispatched; active timeout reports unknown mutation and closes the transport",
  async (t) => {
    const c = new NativeClient();
    t.after(() => c.stop());
    const keepAlive = setInterval(() => {
      /* In-memory streams do not keep the unreferenced deadline timer alive. */
    }, 1000);
    t.after(() => clearInterval(keepAlive));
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

nodeTest(
  "resumes idle auto-shutdown after native recording reaches maxDurationSec without caller polling",
  async (t) => {
    let statusChecks = 0;
    sessions.recordStatusReply = () => {
      statusChecks += 1;
      return { active: false, stopReason: "duration_limit", elapsedMs: 50, maxDurationSec: 0.05 };
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const c = new NativeClient({ idleTimeoutMs: 60 });
    t.after(async () => {
      delete sessions.recordStatusReply;
      await c.stop();
    });
    const before = { ...sessions };
    await c.call("record_start", { active: true, elapsedMs: 0, maxDurationSec: 0.05 });
    assert.equal(c.status().running, true);

    // Deliver the expiry probe, then let its stream response arm the idle timer.
    t.mock.timers.tick(75);
    await nextTurn();
    t.mock.timers.tick(60);
    await nextTurn();
    assert.ok(statusChecks >= 1, "client must probe record_status when maxDurationSec elapses");
    assert.equal(
      c.status().running,
      false,
      "helper must auto-close once native recording has expired",
    );
    assert.equal(sessions.closed - before.closed, 1);
  },
);

nodeTest(
  "surfaces unassociated id:'' framing errors and reconnects on the next request",
  async (t) => {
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
    const release = hold(t, "list");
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

nodeTest("duplicate hello frames are rejected without overwriting the recorded PID", async (t) => {
  const client = await sharedClient();
  t.after(() => client.stop());
  await client.call("list");
  assert.equal(client.status().pid, 123);
  const session = await launchHelperSession.mock.calls.at(-1)?.result;
  assert.ok(session);
  const closed = sessions.closed;
  session.input.push(`${JSON.stringify({ hello: true, pid: 9999, buildTag: "fixture" })}\n`);
  await nextTurn();
  assert.equal(sessions.closed, closed + 1);
  assert.equal(client.status().running, false);
  assert.equal(client.status().pid, undefined);
  assert.notEqual(sessions.recordedPid, 9999);
});

nodeTest("closing a connection detaches data, end, and close listeners from input", async (t) => {
  const client = await sharedClient();
  t.after(() => client.stop());
  await client.call("list");
  const session = await launchHelperSession.mock.calls.at(-1)?.result;
  assert.ok(session);
  assert.ok(session.input.listenerCount("data") >= 1);
  assert.ok(session.input.listenerCount("end") >= 1);
  assert.ok(session.input.listenerCount("close") >= 1);
  const origClose = session.close;
  t.mock.method(session, "close", async () => {
    // Verify listeners are detached even before the underlying stream emits close.
    assert.equal(session.input.listenerCount("data"), 0);
    assert.equal(session.input.listenerCount("end"), 0);
    assert.equal(session.input.listenerCount("close"), 0);
    await origClose();
  });
  await client.stop();
});

nodeTest(
  "canonicalPath normalizes ENOENT paths and wraps non-ENOENT resolution errors with path context",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mu-canon-"));
    t.after(async () => {
      ensureHelperBundle.mock.restore();
      launchHelperSession.mock.restore();
      await rm(dir, { recursive: true, force: true });
    });
    const missingCanonical = join(dir, "missing", "MacuseHelper.app");
    const missingUnnormalized = join(dir, "missing", "sub", "..", "MacuseHelper.app");
    const bundle = { ...(await fixtureBundle()), appPath: missingUnnormalized };
    ensureHelperBundle.mock.mockImplementation(async () => bundle);
    launchHelperSession.mock.mockImplementationOnce(async () => {
      const session = await launchFixture(missingUnnormalized, { promptOnFirstUse: false });
      session.input.push(
        `${JSON.stringify({ hello: true, pid: 4242, appPath: missingCanonical, buildTag: bundle.buildTag })}\n`,
      );
      return { ...session, transport: "socket", sharedDaemon: true };
    });
    await using okClient = await sharedClient();
    const before = methods.length;
    await okClient.call("list");
    assert.deepEqual(methods.slice(before), ["list"]);

    // Non-ENOENT error (ENOTDIR when traversing through a regular file) includes the offending path.
    const regularFile = join(dir, "not-a-dir");
    await writeFile(regularFile, "x");
    const invalidAppPath = join(regularFile, "MacuseHelper.app");
    const invalidBundle = { ...(await fixtureBundle()), appPath: invalidAppPath };
    ensureHelperBundle.mock.mockImplementation(async () => invalidBundle);
    launchHelperSession.mock.mockImplementationOnce(async () => {
      const session = await launchFixture(invalidAppPath, { promptOnFirstUse: false });
      session.input.push(
        `${JSON.stringify({ hello: true, pid: 4242, appPath: invalidAppPath, buildTag: invalidBundle.buildTag })}\n`,
      );
      return { ...session, transport: "socket", sharedDaemon: true };
    });
    await using failClient = await sharedClient();
    await assert.rejects(failClient.call("list"), (error) => {
      assert.ok(error instanceof Error && error.name === "NativeRpcError");
      assert.ok(error.message.includes(invalidAppPath));
      assert.match(error.message, /Could not resolve helper path/u);
      return true;
    });
  },
);

nodeTest(
  "reset({ restart: false }) returns cleared: 0 if the connection disconnects before dispatch",
  async (t) => {
    const release = hold(t, "list");
    const client = await sharedClient();
    t.after(() => client.stop());
    const pendingList = assert.rejects(client.call("list"), { code: "unknown_outcome" });
    await nextTurn();
    const session = await launchHelperSession.mock.calls.at(-1)?.result;
    assert.ok(session);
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

nodeTest("non-aborted reconnect failure clears stale bundle metadata from status", async (t) => {
  const client = new NativeClient();
  t.after(() => {
    delete sessions.bundleGate;
    return client.stop();
  });
  await client.call("list");
  assert.equal(client.status().bundlePath, "/fixture.app");
  assert.equal(client.status().signingMode, "configured");
  await client.stop();
  const failure = new Error("Bundle missing on reconnect");
  sessions.bundleGate = Promise.reject(failure);
  await assert.rejects(client.call("list"), /Bundle missing on reconnect/u);
  assert.equal(client.status().launchError, "Bundle missing on reconnect");
  assert.equal(client.status().bundlePath, undefined);
  assert.equal(client.status().signingMode, undefined);
});
