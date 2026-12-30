import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  MACUSE_DISPATCH_MEMO_KEY,
  createMacuseDurableHostWithPrimitives,
} from "../../lib/durable/core.mjs";
import { createMacuseDurableHost } from "../../lib/durable/index.mjs";
import { createConversationRegistry } from "../../lib/durable/session-registry.mjs";
import { MACOS_REMOTE_UNAVAILABLE_GUIDANCE } from "../../lib/guidance.mjs";
import { listRequestsPrompt } from "../../lib/host-locality.mjs";
import {
  assertNotDispatched,
  assertUnknownOutcome,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  makeSessionResult,
  repoRoot,
  requireTool,
} from "./durable-compat.test-support.mjs";

/**
 * @import { SessionCallOptions } from "../../lib/macuse-session.mjs"
 * @import {
 *   DurableContext,
 *   DurableDocumentReader,
 *   DurableDocDefinition,
 *   DurableToolExecutionApi,
 *   MacuseStoreState,
 *   MacuseSessionLike,
 * } from "../../lib/durable/types.d.mts"
 */
/**
 * @typedef {{
 *   session: MacuseSessionLike;
 *   getCallCount: () => number;
 *   getStopCount: () => number;
 *   getLastOptions: () => SessionCallOptions | undefined;
 *   getLastDispatched: () => { tool: string; input: unknown } | undefined;
 * }} FakeSessionRecord
 */

nodeTest(
  "replay policy and api.memo fence prevent double dispatch and double prompting",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    const fake = createFakeSession((tool, input) => {
      if (tool === "macuse_act") {
        // Prove the pre-dispatch memo fence commits BEFORE side effects execute.
        assert.equal(store.hasMemo("task-act-1", MACUSE_DISPATCH_MEMO_KEY), true);
      } else if (tool === "macuse_list" && listRequestsPrompt(input)) {
        assert.equal(store.hasMemo("task-list-prompt", MACUSE_DISPATCH_MEMO_KEY), true);
      }
      return makeSessionResult(tool);
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-replay",
      createSession: () => fake.session,
    });

    const safeReplay = new Set(["macuse_list", "macuse_record_status"]);
    for (const tool of extension.tools) {
      assert.equal(tool.replay, safeReplay.has(tool.name) ? "safe" : "unsafe", tool.name);
    }
    assert.equal(MACUSE_DISPATCH_MEMO_KEY, "macuseDispatch");
    assert.equal(listRequestsPrompt({ promptAccessibility: true }), true);
    assert.equal(listRequestsPrompt({}), false);

    const act = requireTool(extension, "macuse_act");
    const list = requireTool(extension, "macuse_list");
    /** @type {DurableContext} */
    const ctx = {};
    const localEnv = { id: "node:local", cwd: "/tmp" };

    const { memo: _memo, ...withoutMemo } = store.createApi({
      conversationId: "conv-r",
      env: localEnv,
    });
    const unsafe = await act.execute(
      { windowId: 7, action: { type: "click", x: 3, y: 4 } },
      withoutMemo,
      ctx,
    );
    assertNotDispatched(unsafe, "replay_unavailable");
    assertNotDispatched(
      await list.execute({ promptAccessibility: true }, withoutMemo, ctx),
      "replay_unavailable",
    );
    assert.equal(fake.getCallCount(), 0);

    // First macuse_act executes; forced replay with same taskId is fenced by api.memo.
    const actApi = store.createApi({
      conversationId: "conv-r",
      taskId: "task-act-1",
      env: localEnv,
    });
    const firstAct = await act.execute(
      { windowId: 7, action: { type: "press", ref: "e1" } },
      actApi,
      ctx,
    );
    assert.equal(firstAct.isError, false);
    assert.equal(fake.getCallCount(), 1);

    const replayedAct = await act.execute(
      { windowId: 7, action: { type: "press", ref: "e1" } },
      actApi,
      ctx,
    );
    assertUnknownOutcome(replayedAct);
    assert.equal(fake.getCallCount(), 1);

    // Prompting macuse_list is memo-fenced against duplicate OS permission prompts.
    const promptApi = store.createApi({
      conversationId: "conv-r",
      taskId: "task-list-prompt",
      env: localEnv,
    });
    const firstPrompt = await list.execute({ promptAccessibility: true }, promptApi, ctx);
    assert.equal(firstPrompt.isError, false);
    assert.equal(fake.getCallCount(), 2);

    const replayedPrompt = await list.execute({ promptAccessibility: true }, promptApi, ctx);
    assertUnknownOutcome(replayedPrompt);
    assert.equal(fake.getCallCount(), 2);

    // Normal macuse_list without prompt flags replays safely under the same taskId.
    const safeApi = store.createApi({
      conversationId: "conv-r",
      taskId: "task-list-safe",
      env: localEnv,
    });
    const listOne = await list.execute({}, safeApi, ctx);
    const listTwo = await list.execute({}, safeApi, ctx);
    assert.equal(listOne.isError, false);
    assert.equal(listTwo.isError, false);
    assert.equal(fake.getCallCount(), 4);

    const memo = actApi.memo;
    assert.ok(memo);
    const readingMemo = Promise.withResolvers();
    const releaseMemo = Promise.withResolvers();
    const replayDuringStop = act.execute(
      { windowId: 7, action: { type: "press", ref: "e1" } },
      {
        ...actApi,
        memo: async (key, value, context) => {
          readingMemo.resolve(undefined);
          await releaseMemo.promise;
          return memo(key, value, context);
        },
      },
      ctx,
    );
    await readingMemo.promise;
    try {
      await controller.stopConversation(actApi.conversationId);
      assert.equal(fake.getStopCount(), 1);
    } finally {
      releaseMemo.resolve(undefined);
    }
    assertUnknownOutcome(await replayDuringStop);
    assert.equal(fake.getCallCount(), 4);
  },
);

nodeTest(
  "per-conversation MacuseSession stops and late disconnects leave replacement sessions alone",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    /** @type {FakeSessionRecord[]} */
    const created = [];
    /** @type {(() => void)[]} */
    const disconnects = [];
    const { extension, controller } = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-isolation",
      createSession: (_options, onDisconnect) => {
        const record = createFakeSession();
        created.push(record);
        disconnects.push(onDisconnect);
        return record.session;
      },
    });

    const list = requireTool(extension, "macuse_list");
    const localEnv = { id: "node:local", cwd: "/tmp" };
    await list.execute({}, store.createApi({ conversationId: "conv-a", env: localEnv }), {});
    await list.execute({}, store.createApi({ conversationId: "conv-b", env: localEnv }), {});

    assert.equal(created.length, 2);
    const [firstSession, secondSession] = created;
    assert.ok(firstSession !== undefined && secondSession !== undefined);
    const [firstId, secondId] = controller.activeConversationIds().sort();
    assert.ok(firstId?.endsWith(":conv-a") === true);
    assert.ok(secondId?.endsWith(":conv-b") === true);

    await controller.stopConversation(firstId);
    assert.equal(firstSession.getStopCount(), 1);
    assert.equal(secondSession.getStopCount(), 0);
    assert.deepEqual(controller.activeConversationIds(), [secondId]);

    await list.execute({}, store.createApi({ conversationId: "conv-a", env: localEnv }), {});
    const [disconnectOld] = disconnects;
    const replacement = created[2];
    assert.ok(disconnectOld !== undefined && replacement !== undefined);
    disconnectOld();
    assert.deepEqual(controller.activeConversationIds().sort(), [firstId, secondId]);
    assert.equal(replacement.getStopCount(), 0);

    await controller.stopAll();
    assert.equal(secondSession.getStopCount(), 1);
    assert.equal(replacement.getStopCount(), 1);
    assert.deepEqual(controller.activeConversationIds(), []);
  },
);

nodeTest(
  "stores sharing a Durable extension isolate conversation 1 and stop it on a remote prompt",
  async (t) => {
    const first = createMockDurableStore();
    const second = createMockDurableStore();
    const sessions = [createFakeSession(), createFakeSession()];
    const pending = [...sessions];
    const host = createMacuseDurableHost(createMockPrimitives(), {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-local",
      createSession: () => {
        const fake = pending.shift();
        assert.ok(fake);
        return fake.session;
      },
    });
    t.after(() => host.controller.stopAll());
    const list = requireTool(host.extension, "macuse_list");
    for (const store of [first, second, first]) {
      const result = await list.execute({}, store.createApi({ conversationId: 1 }), {});
      assert.equal(result.isError, false);
    }
    assert.deepEqual(
      sessions.map((fake) => fake.getCallCount()),
      [2, 1],
    );
    const ids = host.controller.activeConversationIds();
    assert.equal(new Set(ids).size, 2);
    assert.ok(ids.every((id) => id.endsWith(":1")));

    const section = host.extension.sections.find(({ key }) => key === "macos");
    assert.ok(section);
    const remote = await section.render(
      { conversationId: 1, env: { id: "pi.ssh:box", cwd: "/home/dev" }, read: first },
      {},
    );
    assert.equal(remote, MACOS_REMOTE_UNAVAILABLE_GUIDANCE);
    assert.deepEqual(
      sessions.map((fake) => fake.getStopCount()),
      [1, 0],
    );
    assert.equal(host.controller.activeConversationIds().length, 1);
  },
);

nodeTest("Durable teardown disambiguates conversation IDs shared across stores", async (t) => {
  const first = createMockDurableStore();
  const second = createMockDurableStore();
  const firstApi = first.createApi({ conversationId: 1 });
  const secondApi = second.createApi({ conversationId: 1 });
  const sessions = [createFakeSession(), createFakeSession(), createFakeSession()];
  const pending = [...sessions];
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => {
      const fake = pending.shift();
      assert.ok(fake);
      return fake.session;
    },
  });
  t.after(() => controller.stopAll());
  const list = requireTool(extension, "macuse_list");
  const stops = () => sessions.map((session) => session.getStopCount());
  await list.execute({}, firstApi, {});
  await list.execute({}, secondApi, {});
  await assert.rejects(
    controller.stopConversation(firstApi.conversationId),
    /ambiguous.*\{ read, context \}.*stopSession\(key\).*activeSessionKeys\(\)/iu,
  );
  assert.deepEqual(stops(), [0, 0, 0]);
  const [firstKey, secondKey] = controller.activeSessionKeys();
  assert.ok(firstKey && secondKey && firstKey !== secondKey);
  await controller.stopConversation(firstApi.conversationId, { read: first, context: {} });
  assert.deepEqual(stops(), [1, 0, 0]);
  assert.deepEqual(controller.activeSessionKeys(), [secondKey]);

  await list.execute({}, firstApi, {});
  await controller.stopSession(secondKey);
  assert.deepEqual(stops(), [1, 1, 0]);
  assert.deepEqual(controller.activeSessionKeys(), [firstKey]);
  await controller.stopConversation(firstApi.conversationId);
  assert.deepEqual(stops(), [1, 1, 1]);
  assert.deepEqual(controller.activeSessionKeys(), []);
  await controller.stopConversation(firstApi.conversationId);
});

nodeTest("a Durable fork inherits target provenance but not the parent’s recording", async (t) => {
  const store = createMockDurableStore();
  const parent = createFakeSession((tool) =>
    makeSessionResult(
      tool,
      tool === "macuse_list" ? { windows: [{ windowId: 42 }] } : { active: true },
    ),
  );
  const child = createFakeSession((tool) =>
    makeSessionResult(
      tool,
      tool === "macuse_list" ? { windows: [{ windowId: 42 }] } : { active: false },
    ),
  );
  const options = { platform: "darwin", arch: "arm64" };
  const primitives = createMockPrimitives();
  const a = createMacuseDurableHost(primitives, {
    ...options,
    hostId: "a",
    createSession: () => parent.session,
  });
  const b = createMacuseDurableHost(primitives, {
    ...options,
    hostId: "b",
    createSession: () => child.session,
  });
  t.after(() => a.controller.stopAll());
  t.after(() => b.controller.stopAll());
  const parentApi = store.createApi({ conversationId: 1, taskId: "parent" });
  await requireTool(a.extension, "macuse_list").execute({}, parentApi, {});
  await requireTool(a.extension, "macuse_record_start").execute({}, parentApi, {});
  assert.equal(store.read(1)?.activeRecordingRuntimeId, a.controller.runtimeId);
  store.fork(1, 2);

  const api = store.createApi({ conversationId: 2, taskId: "child" });
  const act = requireTool(b.extension, "macuse_act");
  const click = { windowId: 42, action: { type: "click", x: 1, y: 1 } };
  assertNotDispatched(await act.execute(click, api, {}), "wrong_host");
  await requireTool(b.extension, "macuse_list").execute({}, api, {});
  assertNotDispatched(await act.execute(click, api, {}), "wrong_host");
  const status = await requireTool(b.extension, "macuse_record_status").execute({}, api, {});
  assert.equal(status.structuredOutput?.["active"], false);
  assert.equal(status.structuredOutput["stopReason"], undefined);
  assert.equal(child.getLastDispatched()?.tool, "macuse_record_status");
  assert.equal(store.read(1)?.activeRecordingRuntimeId, a.controller.runtimeId);
  assert.equal(store.read(2)?.activeRecordingRuntimeId, null);
});

nodeTest("stopConversation awaits an in-flight teardown without store context", async (t) => {
  const store = createMockDurableStore();
  const stopStarted = Promise.withResolvers();
  const stopRelease = Promise.withResolvers();
  let stops = 0;
  /** @type {MacuseSessionLike} */
  const session = {
    async callTool(tool) {
      return makeSessionResult(tool);
    },
    async stop() {
      stops += 1;
      stopStarted.resolve(undefined);
      await stopRelease.promise;
    },
  };
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => session,
  });
  t.after(async () => {
    stopRelease.resolve(undefined);
    await controller.stopAll();
  });
  await requireTool(extension, "macuse_list").execute(
    {},
    store.createApi({ conversationId: 1 }),
    {},
  );
  const first = controller.stopConversation(1);
  await stopStarted.promise;
  let settled = false;
  const second = (async () => {
    await controller.stopConversation(1);
    settled = true;
  })();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, "stopConversation must await an in-flight teardown");
  stopRelease.resolve(undefined);
  await Promise.all([first, second]);
  assert.equal(settled, true);
  assert.equal(stops, 1);
});

nodeTest(
  "a same-target call waits for teardown and a detached call leaves recording and memo alone",
  async (t) => {
    const fake = createFakeSession((tool) => makeSessionResult(tool, { active: true }));
    const reading = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const stopStarted = Promise.withResolvers();
    const releaseStop = Promise.withResolvers();
    let gateRead = false;
    const store = createMockDurableStore(async () => {
      if (gateRead) {
        gateRead = false;
        reading.resolve(undefined);
        await releaseRead.promise;
      }
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        createSession: () => ({
          ...fake.session,
          async stop() {
            stopStarted.resolve(undefined);
            await releaseStop.promise;
          },
        }),
      },
    );
    t.after(async () => {
      releaseRead.resolve(undefined);
      releaseStop.resolve(undefined);
      await controller.stopAll();
    });
    const start = requireTool(extension, "macuse_record_start");
    const api = (/** @type {string} */ taskId) => store.createApi({ conversationId: 1, taskId });
    assert.equal((await start.execute({}, api("warm"), {})).isError, false);
    const recording = store.read(1)?.activeRecordingSessionId;
    assert.equal(typeof recording, "string");

    gateRead = true;
    const stale = requireTool(extension, "macuse_record_stop").execute({}, api("stale"), {});
    await reading.promise;
    const stopping = controller.stopConversation(1);
    await stopStarted.promise;
    const pending = start.execute({}, api("next"), {});
    await setImmediate();
    assert.equal(store.hasMemo("next", MACUSE_DISPATCH_MEMO_KEY), false);

    releaseRead.resolve(undefined);
    assertNotDispatched(await stale, "session_detached");
    assert.equal(store.hasMemo("stale", MACUSE_DISPATCH_MEMO_KEY), false);
    assert.equal(store.read(1)?.activeRecordingSessionId, recording);
    assert.equal(fake.getCallCount(), 1);

    releaseStop.resolve(undefined);
    await stopping;
    assert.equal((await pending).isError, false);
    assert.notEqual(store.read(1)?.activeRecordingSessionId, recording);
    assert.equal(fake.getCallCount(), 2);
  },
);

nodeTest("stopConversation fences a request gated on its first store snapshot", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const snapshotStarted = Promise.withResolvers();
  const snapshotRelease = Promise.withResolvers();
  const api = store.createApi({ conversationId: 1 });
  let gated = false;
  /**
   * @param {unknown} _token
   * @param {unknown} _idOrContext
   * @param {unknown} [_context]
   * @returns {Promise<undefined>}
   */
  const gatedSnapshot = async (_token, _idOrContext, _context) => {
    if (!gated) {
      gated = true;
      snapshotStarted.resolve(undefined);
      await snapshotRelease.promise;
    }
    return;
  };
  const pending = requireTool(extension, "macuse_list").execute(
    {},
    {
      ...api,
      snapshot: gatedSnapshot,
    },
    {},
  );
  await snapshotStarted.promise;
  const stopping = controller.stopConversation(1);
  snapshotRelease.resolve(undefined);
  await stopping;
  const result = await pending;
  assertNotDispatched(result, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

nodeTest("scoped stop joins first-use store creation before fencing dispatch", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const beforeCommit = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const api = store.createApi({ conversationId: 1 });
  const pending = requireTool(extension, "macuse_list").execute(
    {},
    {
      ...api,
      commit: async (change) => {
        beforeCommit.resolve(undefined);
        await resume.promise;
        return store.commit(change);
      },
    },
    {},
  );
  await beforeCommit.promise;
  const stopping = controller.stopConversation(1, { read: store, context: {} });
  resume.resolve(undefined);
  await stopping;
  const result = await pending;
  assertNotDispatched(result, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

/** @param {import("node:test").TestContext} t */
function delayedScopedStop(t) {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const api = store.createApi({ conversationId: 1 });
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  /** @type {DurableDocumentReader} */
  const read = {
    async snapshot(token, context) {
      reading.resolve(undefined);
      await release.promise;
      return store.snapshot(token, context);
    },
  };
  const act = requireTool(extension, "macuse_act");
  const args = { action: { type: "app_activate", app: "Fixture" } };
  return {
    fake,
    controller,
    warm: () => requireTool(extension, "macuse_list").execute({}, api, {}),
    act: (taskId = "first") => act.execute(args, { ...api, taskId }, {}),
    stop: () => controller.stopConversation(1, { read, context: {} }),
    reading: reading.promise,
    release: () => release.resolve(undefined),
  };
}

nodeTest("a delayed scoped stop fences actions before and during its store read", async (t) => {
  const { fake, warm, act, stop, reading, release } = delayedScopedStop(t);
  await warm();
  const first = act();
  const stopping = stop();
  await reading;
  const second = act("second");
  await setImmediate();
  release();
  await stopping;
  assertNotDispatched(await first, "session_detached");
  assertNotDispatched(await second, "session_detached");
  assert.equal(fake.getCallCount(), 1);
  assert.equal(fake.getStopCount(), 1);
});

nodeTest("an unrelated scoped stop cannot release another store's pending review", async (t) => {
  const { fake, controller, act, stop, release } = delayedScopedStop(t);
  const pending = act();
  const matching = stop();
  await controller.stopConversation(1, { read: createMockDurableStore(), context: {} });
  await setImmediate();
  release();
  await matching;
  assertNotDispatched(await pending, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

nodeTest("local session detach and restart report session_detached", async (t) => {
  const store = createMockDurableStore();
  const createGate = Promise.withResolvers();
  let created = 0;
  const host = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: async () => {
      created += 1;
      await createGate.promise;
      return createFakeSession().session;
    },
  });
  t.after(async () => {
    createGate.resolve(undefined);
    await host.controller.stopAll();
  });
  const pending = requireTool(host.extension, "macuse_list").execute(
    {},
    store.createApi({ conversationId: 1, env: { id: "node:local", cwd: "/tmp" } }),
    {},
  );
  await setImmediate();
  const stopping = host.controller.stopConversation(1);
  createGate.resolve(undefined);
  const result = await pending;
  await stopping;
  assert.equal(created, 1);
  assertNotDispatched(result, "session_detached");
});

nodeTest("a session detached before dispatch reports session_detached", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const localEnv = { id: "node:local", cwd: "/tmp" };
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const act = requireTool(extension, "macuse_act");
  const api = store.createApi({ conversationId: 1, env: localEnv });
  const memo = api.memo;
  assert.ok(memo !== undefined);
  const detached = await act.execute(
    { windowId: 7, action: { type: "click", x: 1, y: 1 } },
    {
      ...api,
      memo: async (key, value, context) => {
        await controller.stopConversation(1);
        return memo(key, value, context);
      },
    },
    {},
  );
  assertNotDispatched(detached, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

nodeTest("process cleanup respects signal handlers present at delivery", () => {
  const script = `
    const { createMacuseDurableHostWithPrimitives } = await import(process.argv[1]);
    const primitives = {
      defineExtension: (definition) => definition,
      defineTool: (definition) => definition,
      section: (key, render) => ({ key, render }),
      defineDoc: (definition) => ({ definition, kind: definition.kind }),
    };
    let stops = 0;
    const session = {
      async callTool(tool) {
        return {
          content: [],
          isError: false,
          details: { macuse: { tool } },
          structuredContent: {
            tool,
            isError: false,
            error: null,
            dispatched: false,
            outcome: null,
            steps: [],
            completedCount: null,
            totalCount: null,
            savedImage: null,
          },
        };
      },
      async reset() {
        return this.callTool("macuse_reset");
      },
      status() {
        return { native: { running: false, activeRequests: 0 } };
      },
      async stop() {
        stops += 1;
      },
    };
    const host = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      createSession: () => session,
    });
    let handled = 0;
    const handle = () => { handled += 1; };
    const mode = process.argv[2];
    if (mode !== "added") process.once("SIGTERM", handle);
    const list = host.extension.tools.find((tool) => tool.name === "macuse_list");
    const api = {
      conversationId: 1,
      snapshot: async (token) =>
        token.definition?.scope === "session" ? { storeId: "store" } : undefined,
    };
    await list.execute({}, api, {});
    if (mode === "added") process.once("SIGTERM", handle);
    if (mode === "removed") process.off("SIGTERM", handle);
    setTimeout(() => process.stdout.write(JSON.stringify({ handled, stops })), 50);
    process.kill(process.pid, "SIGTERM");
  `;
  const core = pathToFileURL(resolve(repoRoot, "lib/durable/core.mjs")).href;
  for (const mode of ["existing", "added", "removed"]) {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script, core, mode],
      {
        encoding: "utf8",
      },
    );
    if (mode === "removed") {
      assert.equal(result.signal, "SIGTERM", result.stderr);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { handled: 1, stops: 1 });
    }
  }
});

nodeTest("pre-dispatch session init failure and detach do not burn api.memo", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  let attempts = 0;
  const createGate = Promise.withResolvers();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-memo",
    createSession: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("helper launch failed");
      }
      if (attempts === 2) {
        await createGate.promise;
        return createFakeSession().session;
      }
      return fake.session;
    },
  });
  t.after(async () => {
    createGate.resolve(undefined);
    await controller.stopAll();
  });

  const act = requireTool(extension, "macuse_act");
  const args = { windowId: 7, action: { type: "click", x: 1, y: 1 } };
  const retryApi = store.createApi({ conversationId: 1, taskId: "retry-after-init-fail" });

  // Attempt 1: createSession throws -> session_init_failed and memo NOT burned.
  assertNotDispatched(await act.execute(args, retryApi, {}), "session_init_failed");
  assert.equal(store.hasMemo("retry-after-init-fail", MACUSE_DISPATCH_MEMO_KEY), false);

  // Attempt 2: detached during createSession -> session_detached and memo still NOT burned.
  const detaching = act.execute(args, retryApi, {});
  await setImmediate();
  const stopping = controller.stopConversation(1);
  createGate.resolve(undefined);
  assertNotDispatched(await detaching, "session_detached");
  await stopping;
  assert.equal(store.hasMemo("retry-after-init-fail", MACUSE_DISPATCH_MEMO_KEY), false);

  // Attempt 3: succeeds with the same taskId and now claims the memo.
  const succeeded = await act.execute(args, retryApi, {});
  assert.equal(succeeded.isError, false);
  assert.equal(fake.getCallCount(), 1);
  assert.equal(store.hasMemo("retry-after-init-fail", MACUSE_DISPATCH_MEMO_KEY), true);
});

nodeTest(
  "active scoped stop fences dispatch before getOrCreateSession spawns a session",
  async (t) => {
    const reading = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const localityStarted = Promise.withResolvers();
    const releaseLocality = Promise.withResolvers();
    let gateLocality = true;
    const store = createMockDurableStore(async () => {
      if (gateLocality) {
        gateLocality = false;
        localityStarted.resolve(undefined);
        await releaseLocality.promise;
      }
    });
    let createCalls = 0;
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-review",
        createSession: () => {
          createCalls += 1;
          return fake.session;
        },
      },
    );
    t.after(async () => {
      releaseRead.resolve(undefined);
      releaseLocality.resolve(undefined);
      await controller.stopAll();
    });

    /** @type {DurableDocumentReader} */
    const read = {
      async snapshot(token, context) {
        reading.resolve(undefined);
        await releaseRead.promise;
        return store.snapshot(token, context);
      },
    };
    const api = store.createApi({ conversationId: 1, taskId: "fenced-before-create" });

    const pending = requireTool(extension, "macuse_act").execute(
      { action: { type: "app_activate", app: "Fixture" } },
      api,
      {},
    );
    await localityStarted.promise;
    const stopping = controller.stopConversation(1, { read, context: {} });
    await reading.promise;
    releaseLocality.resolve(undefined);
    await setImmediate();
    assert.equal(createCalls, 0);
    releaseRead.resolve(undefined);
    await stopping;
    assertNotDispatched(await pending, "session_detached");
    assert.equal(createCalls, 0);
    assert.equal(store.hasMemo("fenced-before-create", MACUSE_DISPATCH_MEMO_KEY), false);
  },
);

nodeTest(
  "failed current.stop() is tracked, retried by stopKey and stopAll, and not reused by new calls",
  async (t) => {
    const store = createMockDurableStore();
    let firstStopAttempts = 0;
    let firstStopShouldFail = true;
    const first = createFakeSession();
    const second = createFakeSession();
    let created = 0;
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-failed-stop",
        createSession: () => {
          created += 1;
          if (created === 1) {
            return {
              callTool: first.session.callTool,
              async stop() {
                firstStopAttempts += 1;
                if (firstStopShouldFail) {
                  throw new Error("stop boom");
                }
                await first.session.stop();
              },
            };
          }
          return second.session;
        },
      },
    );
    t.after(async () => {
      firstStopShouldFail = false;
      await controller.stopAll();
    });

    const list = requireTool(extension, "macuse_list");
    const api = store.createApi({ conversationId: 1 });
    assert.equal((await list.execute({}, api, {})).isError, false);
    const [key] = controller.activeSessionKeys();
    assert.ok(key !== undefined);

    await assert.rejects(controller.stopSession(key), /stop boom/u);
    assert.equal(firstStopAttempts, 1);
    assert.deepEqual(controller.activeSessionKeys(), []);

    // A new call creates a fresh replacement session rather than reusing the half-stopped one.
    assert.equal((await list.execute({}, api, {})).isError, false);
    assert.equal(created, 2);
    assert.equal(second.getCallCount(), 1);

    // stopSession retries the failed stop alongside stopping the replacement session.
    await assert.rejects(controller.stopSession(key), /stop boom/u);
    assert.equal(firstStopAttempts, 2);
    assert.equal(second.getStopCount(), 1);

    // Once the transient failure clears, stopAll retries and removes the failed stop.
    firstStopShouldFail = false;
    await controller.stopAll();
    assert.equal(firstStopAttempts, 3);
    assert.equal(first.getStopCount(), 1);

    // Subsequent stopAll does not call stop() again on the already-stopped session.
    await controller.stopAll();
    assert.equal(firstStopAttempts, 3);
  },
);

nodeTest("process cleanup stays attached while failedStops is non-empty", () => {
  const script = `
    const { createMacuseDurableHostWithPrimitives } = await import(process.argv[1]);
    const primitives = {
      defineExtension: (definition) => definition,
      defineTool: (definition) => definition,
      section: (key, render) => ({ key, render }),
      defineDoc: (definition) => ({ definition, kind: definition.kind }),
    };
    let stopCalls = 0;
    let shouldFail = true;
    const session = {
      async callTool(tool) {
        return {
          content: [],
          isError: false,
          details: { macuse: { tool } },
          structuredContent: {
            tool,
            isError: false,
            error: null,
            dispatched: false,
            outcome: null,
            steps: [],
            completedCount: null,
            totalCount: null,
            savedImage: null,
          },
        };
      },
      async stop() {
        stopCalls += 1;
        if (shouldFail) {
          throw new Error("transient stop failure");
        }
      },
    };
    const host = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      createSession: () => session,
    });
    process.once("SIGTERM", () => {});
    const list = host.extension.tools.find((tool) => tool.name === "macuse_list");
    await list.execute(
      {},
      {
        conversationId: 1,
        snapshot: async (token) =>
          token.definition?.scope === "session" ? { storeId: "store" } : undefined,
      },
      {},
    );
    await host.controller.stopAll().catch(() => undefined);
    shouldFail = false;
    setTimeout(() => process.stdout.write(JSON.stringify({ stopCalls })), 50);
    process.kill(process.pid, "SIGTERM");
  `;
  const core = pathToFileURL(resolve(repoRoot, "lib/durable/core.mjs")).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script, core], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { stopCalls: 2 });
});

nodeTest(
  "aborted context.abortSignal returns Cancelled before dispatch without store commit, memo, or session creation",
  async (t) => {
    const midAbort = new AbortController();
    let abortOnLocality = false;
    const store = createMockDurableStore(async () => {
      if (abortOnLocality) {
        abortOnLocality = false;
        midAbort.abort();
      }
    });
    let commits = 0;
    let memos = 0;
    let sessions = 0;
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-abort",
        createSession: () => {
          sessions += 1;
          return fake.session;
        },
      },
    );
    t.after(() => controller.stopAll());

    const act = requireTool(extension, "macuse_act");
    const baseApi = store.createApi({ conversationId: 1, taskId: "aborted-task" });
    const trackedApi = {
      ...baseApi,
      commit: /** @type {NonNullable<DurableToolExecutionApi["commit"]>} */ (
        async (change, context) => {
          commits += 1;
          assert.ok(baseApi.commit);
          return baseApi.commit(change, context);
        }
      ),
      memo: /** @type {NonNullable<DurableToolExecutionApi["memo"]>} */ (
        async (key, value, context) => {
          memos += 1;
          assert.ok(baseApi.memo);
          return baseApi.memo(key, value, context);
        }
      ),
    };

    const preAborted = new AbortController();
    preAborted.abort();
    const cancelled = await act.execute(
      { windowId: 1, action: { type: "click", x: 1, y: 1 } },
      trackedApi,
      { abortSignal: preAborted.signal },
    );
    assert.equal(cancelled.isError, true);
    assert.ok(cancelled.structuredOutput !== undefined);
    assert.equal(cancelled.structuredOutput.outcome, "not_dispatched");
    assert.equal(cancelled.structuredOutput.dispatched, false);
    assert.equal(cancelled.structuredOutput.error?.message, "Cancelled before dispatch.");
    assert.equal(cancelled.structuredOutput.error["code"], undefined);
    assert.equal(commits, 0);
    assert.equal(memos, 0);
    assert.equal(sessions, 0);
    assert.equal(fake.getCallCount(), 0);

    // Abort mid-flight during locality snapshot: no session creation or memo claim.
    abortOnLocality = true;
    const midCancelled = await act.execute(
      { windowId: 1, action: { type: "click", x: 1, y: 1 } },
      trackedApi,
      { abortSignal: midAbort.signal },
    );
    assert.ok(midCancelled.structuredOutput !== undefined);
    assert.equal(midCancelled.structuredOutput.outcome, "not_dispatched");
    assert.equal(midCancelled.structuredOutput.error?.message, "Cancelled before dispatch.");
    assert.equal(memos, 0);
    assert.equal(sessions, 0);
    assert.equal(fake.getCallCount(), 0);
  },
);

nodeTest(
  "acquireSlot rejection returns structured session_init_failed instead of throwing",
  async (t) => {
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-init-err",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());

    const result = await requireTool(extension, "macuse_list").execute(
      {},
      { conversationId: 1 },
      {},
    );
    assertNotDispatched(result, "session_init_failed");
    assert.match(
      result.structuredOutput?.error?.message ?? "",
      /Macuse needs Durable document storage/u,
    );
    assert.equal(fake.getCallCount(), 0);
  },
);

nodeTest(
  "stopLocal ignores empty storeId and handles non-string conversationId values",
  async (t) => {
    const store = createMockDurableStore();
    const fake = createFakeSession();
    const mock = createMockPrimitives();
    const withDoc = createMacuseDurableHostWithPrimitives(mock, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-stoplocal",
      createSession: () => fake.session,
    });
    t.after(() => withDoc.controller.stopAll());

    // Seed empty storeId and verify scoped stopConversation ignores it cleanly.
    await store.commit(async (tx) => {
      const draft = await tx.doc({
        kind: "fitchmultz.macuse.store",
        definition: /** @satisfies {DurableDocDefinition<MacuseStoreState>} */ ({
          kind: "fitchmultz.macuse.store",
          version: 1,
          scope: "session",
          initial: () => ({ storeId: null }),
          checkpointWhen: () => true,
        }),
      });
      draft.storeId = "";
    });
    await withDoc.controller.stopConversation(1, { read: store, context: {} });

    // Without defineDoc, a bigint conversationId is stopped by stopLocal on remote switch.
    const noDocFake = createFakeSession();
    const noDoc = createMacuseDurableHostWithPrimitives(
      {
        defineExtension: mock.defineExtension,
        defineTool: mock.defineTool,
        section: mock.section,
      },
      {
        host: "roam",
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-bigint",
        createSession: () => noDocFake.session,
      },
    );
    t.after(() => noDoc.controller.stopAll());
    const list = requireTool(noDoc.extension, "macuse_list");
    const convId = 42n;
    assert.equal(
      (
        await list.execute(
          {},
          { conversationId: convId, env: { id: "node:local", cwd: "/tmp" } },
          {},
        )
      ).isError,
      false,
    );
    assert.equal(noDocFake.getStopCount(), 0);
    const refused = await list.execute(
      {},
      { conversationId: convId, env: { id: "pi.ssh:linux", cwd: "/tmp" } },
      {},
    );
    assertNotDispatched(refused, "wrong_host");
    assert.equal(noDocFake.getStopCount(), 1);
  },
);

nodeTest(
  "getOrCreateSession skips createSession if slot is detached before creation microtask runs",
  async () => {
    let createCalls = 0;
    const registry = createConversationRegistry(() => {
      createCalls += 1;
      return createFakeSession().session;
    });
    const acquired = await registry.acquireSlot("1", Promise.resolve("store:1"), undefined);
    assert.ok(acquired !== undefined);
    const creating = registry.getOrCreateSession(
      "/tmp",
      undefined,
      acquired.slot,
      acquired.slot.sessionId,
    );
    const stopping = registry.stopKey(acquired.slot.conversationKey);
    await assert.rejects(creating, /detached or restarted before dispatch/u);
    await stopping;
    assert.equal(createCalls, 0);
  },
);

nodeTest(
  "concurrent non-restarting macuse_reset during api.memo invalidates snapshot before callTool",
  async (t) => {
    const store = createMockDurableStore();
    /** @type {string[]} */
    const dispatched = [];
    const fake = createFakeSession((tool) => {
      dispatched.push(tool);
      if (tool === "macuse_observe") {
        return makeSessionResult(tool, { snapshotId: "snap-live", window: { windowId: 7 } });
      }
      if (tool === "macuse_reset") {
        return makeSessionResult(tool, { cleared: 1, restarted: false });
      }
      return makeSessionResult(tool);
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-post-memo-check",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());

    const observe = requireTool(extension, "macuse_observe");
    const reset = requireTool(extension, "macuse_reset");
    const act = requireTool(extension, "macuse_act");
    assert.equal(
      (
        await observe.execute(
          { windowId: 7 },
          store.createApi({ conversationId: 1, taskId: "obs" }),
          {},
        )
      ).isError,
      false,
    );

    const inMemo = Promise.withResolvers();
    const releaseMemo = Promise.withResolvers();
    const baseActApi = store.createApi({ conversationId: 1, taskId: "act-race" });
    const baseMemo = baseActApi.memo;
    assert.ok(baseMemo !== undefined);

    const pendingAct = act.execute(
      { snapshotId: "snap-live", action: { type: "click", ref: "e1" } },
      {
        ...baseActApi,
        memo: async (key, value, context) => {
          inMemo.resolve(undefined);
          await releaseMemo.promise;
          return baseMemo(key, value, context);
        },
      },
      {},
    );
    await inMemo.promise;
    // Complete a non-restarting reset while api.memo is pending.
    assert.equal(
      (await reset.execute({}, store.createApi({ conversationId: 1, taskId: "reset-non" }), {}))
        .isError,
      false,
    );
    releaseMemo.resolve(undefined);

    assertNotDispatched(await pendingAct, "stale_snapshot");
    assert.deepEqual(dispatched, ["macuse_observe", "macuse_reset"]);
  },
);

nodeTest(
  "synchronously-throwing stop() on retry does not permanently cache the rejection",
  async (t) => {
    const store = createMockDurableStore();
    const fake = createFakeSession();
    let stopCalls = 0;
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-sync-throw-stop",
        createSession: () => ({
          callTool: fake.session.callTool,
          stop() {
            stopCalls += 1;
            if (stopCalls <= 2) {
              throw new Error(`sync stop failure #${stopCalls}`);
            }
            return fake.session.stop();
          },
        }),
      },
    );
    t.after(async () => {
      stopCalls = 99;
      await controller.stopAll();
    });

    const list = requireTool(extension, "macuse_list");
    assert.equal(
      (await list.execute({}, store.createApi({ conversationId: 1 }), {})).isError,
      false,
    );
    const [key] = controller.activeSessionKeys();
    assert.ok(key !== undefined);

    // Attempt 1 (initial stop): synchronous throw adds to failedStops.
    await assert.rejects(controller.stopSession(key), /sync stop failure #1/u);
    assert.equal(stopCalls, 1);

    // Attempt 2 (first retry): synchronous throw must still clear entry.retrying.
    await assert.rejects(controller.stopSession(key), /sync stop failure #2/u);
    assert.equal(stopCalls, 2);

    // Attempt 3 (next retry): succeeds and removes the entry from failedStops.
    await controller.stopAll();
    assert.equal(stopCalls, 3);
    assert.equal(fake.getStopCount(), 1);

    // Subsequent stopAll does not invoke stop() again.
    await controller.stopAll();
    assert.equal(stopCalls, 3);
  },
);
