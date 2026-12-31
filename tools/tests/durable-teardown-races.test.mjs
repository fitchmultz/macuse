import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  MACUSE_DISPATCH_MEMO_KEY,
  createMacuseDurableHostWithPrimitives,
} from "../../lib/durable/core.mjs";
import { createConversationRegistry } from "../../lib/durable/session-registry.mjs";
import {
  assertNotDispatched,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  requireTool,
  makeSessionResult,
} from "./durable-compat.test-support.mjs";
/** @import { DurableDocumentReader, MacuseSessionLike } from "../../lib/durable/types.d.mts" */

nodeTest("detaching a slot before its factory runs never starts a native session", async (t) => {
  const createSession = t.mock.fn(() => createFakeSession().session);
  const registry = createConversationRegistry(createSession);
  t.after(() => registry.stopAll());
  const acquired = await registry.acquireSlot("1", Promise.resolve("store:1"), undefined);
  assert.ok(acquired);
  const { slot } = acquired;
  const creating = registry.getOrCreateSession("/tmp", undefined, slot, slot.sessionId);
  const stopping = registry.stopKey(slot.conversationKey);
  await assert.rejects(creating);
  await stopping;
  assert.equal(createSession.mock.callCount(), 0);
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
    hostId: "teardown-fixture",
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
        hostId: "teardown-fixture",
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
    hostId: "teardown-fixture",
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
    hostId: "teardown-fixture",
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
    hostId: "teardown-fixture",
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
