import assert from "node:assert/strict";
import nodeTest from "node:test";
import { createMacuseDurableHostWithPrimitives } from "../../lib/durable/core.mjs";
import { createMacuseDurableHost } from "../../lib/durable/index.mjs";
import { MACOS_REMOTE_UNAVAILABLE_GUIDANCE } from "../../lib/guidance.mjs";
import {
  assertNotDispatched,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  requireTool,
} from "./durable-compat.test-support.mjs";
/** @import { DurableDocDefinition, MacuseStoreState } from "../../lib/durable/types.d.mts" */

nodeTest(
  "per-conversation MacuseSession stops and late disconnects leave replacement sessions alone",
  async (t) => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    /** @type {ReturnType<typeof createFakeSession>[]} */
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
    t.after(() => controller.stopAll());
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
    hostId: "lifecycle-fixture",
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

nodeTest(
  "failed session stops can be retried after a rejected promise or synchronous throw",
  async (t) => {
    const store = createMockDurableStore();
    let firstStopAttempts = 0;
    let cleaningUp = false;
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
              stop() {
                firstStopAttempts += 1;
                if (!cleaningUp && firstStopAttempts === 1) {
                  return Promise.reject(new Error("first stop rejected"));
                }
                if (!cleaningUp && firstStopAttempts === 2) {
                  throw new Error("stop retry threw synchronously");
                }
                return first.session.stop();
              },
            };
          }
          return second.session;
        },
      },
    );
    t.after(async () => {
      cleaningUp = true;
      await controller.stopAll();
    });

    const list = requireTool(extension, "macuse_list");
    const api = store.createApi({ conversationId: 1 });
    assert.equal((await list.execute({}, api, {})).isError, false);
    const [key] = controller.activeSessionKeys();
    assert.ok(key !== undefined);

    await assert.rejects(controller.stopSession(key), /first stop rejected/u);
    assert.equal(firstStopAttempts, 1);
    assert.deepEqual(controller.activeSessionKeys(), []);

    // A new call creates a fresh replacement session rather than reusing the half-stopped one.
    assert.equal((await list.execute({}, api, {})).isError, false);
    assert.equal(created, 2);
    assert.equal(second.getCallCount(), 1);

    // stopSession retries the failed stop alongside stopping the replacement session.
    await assert.rejects(controller.stopSession(key), /stop retry threw synchronously/u);
    assert.equal(firstStopAttempts, 2);
    assert.equal(second.getStopCount(), 1);

    // Once the transient failure clears, stopAll retries and removes the failed stop.
    await controller.stopAll();
    assert.equal(firstStopAttempts, 3);
    assert.equal(first.getStopCount(), 1);

    // Subsequent stopAll does not call stop() again on the already-stopped session.
    await controller.stopAll();
    assert.equal(firstStopAttempts, 3);
  },
);

nodeTest(
  "a remote switch stops the prior bigint conversation without document storage",
  async (t) => {
    const { defineDoc: _defineDoc, ...primitives } = createMockPrimitives();
    const noDocFake = createFakeSession();
    const noDoc = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-bigint",
      createSession: () => noDocFake.session,
    });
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

nodeTest("an empty stored ID is repaired and remains scoped to its own conversation", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-empty-store",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());

  // Seed store doc with an empty storeId.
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

  const api = store.createApi({ conversationId: 1 });
  const list = requireTool(extension, "macuse_list");
  assert.equal((await list.execute({}, api, {})).isError, false);
  const [repairedKey] = controller.activeSessionKeys();
  assert.ok(repairedKey !== undefined);
  // The repaired key is reused and can be resolved by a scoped stop.
  assert.equal((await list.execute({}, api, {})).isError, false);
  assert.deepEqual(controller.activeSessionKeys(), [repairedKey]);
  await controller.stopConversation(api.conversationId, { read: store, context: {} });
  assert.equal(fake.getStopCount(), 1);
});
