import assert from "node:assert/strict";
import nodeTest from "node:test";
import { createMacuseDurableHostWithPrimitives } from "../../lib/durable/core.mjs";
import {
  assertNotDispatched,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  requireTool,
  assertUnknownOutcome,
  makeSessionResult,
} from "./durable-compat.test-support.mjs";

nodeTest("Durable retains only the latest 64 AX snapshots and clears them on reset", async (t) => {
  const store = createMockDurableStore();
  let minted = 0;
  const fake = createFakeSession((tool) =>
    makeSessionResult(tool, tool === "macuse_observe" ? { snapshotId: `s${++minted}` } : {}),
  );
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "snapshot-fixture",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  let task = 0;
  const api = () => store.createApi({ conversationId: 1, taskId: String(++task) });
  const observe = requireTool(extension, "macuse_observe");
  const act = requireTool(extension, "macuse_act");
  /** @param {string} snapshotId */
  const click = (snapshotId) =>
    act.execute({ snapshotId, action: { type: "click", ref: "e1" } }, api(), {});
  for (let i = 0; i < 65; i += 1) {
    assert.equal((await observe.execute({}, api(), {})).isError, false);
  }
  assertNotDispatched(await click("s1"), "stale_snapshot");
  assert.equal(fake.getCallCount(), 65);
  assert.equal((await click("s2")).isError, false);
  assert.equal((await click("s65")).isError, false);
  const reset = requireTool(extension, "macuse_reset");
  assert.equal((await reset.execute({}, api(), {})).isError, false);
  assertNotDispatched(await click("s65"), "stale_snapshot");
});

nodeTest(
  "macuse_reset invalidates snapshots and restarts slot on unknown outcome and respects restarted: false",
  async (t) => {
    const store = createMockDurableStore();
    let minted = 0;
    let resetMode = /** @type {"throw" | "not_restarted"} */ ("throw");
    const fake = createFakeSession((tool) => {
      if (tool === "macuse_observe") {
        return makeSessionResult(tool, { snapshotId: `snap-${++minted}`, window: { windowId: 7 } });
      }
      if (tool === "macuse_reset") {
        if (resetMode === "throw") {
          throw new Error("helper pipe closed during reset");
        }
        return makeSessionResult(tool, { cleared: 1, restarted: false });
      }
      return makeSessionResult(tool);
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-reset",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());

    let task = 0;
    const api = (/** @type {number} */ conversationId) =>
      store.createApi({ conversationId, taskId: `reset-${++task}` });
    const observe = requireTool(extension, "macuse_observe");
    const act = requireTool(extension, "macuse_act");
    const reset = requireTool(extension, "macuse_reset");

    // Conversation 1: unknown outcome on macuse_reset({ restart: true }) clears snapshots and restarts slot.
    assert.equal((await observe.execute({ windowId: 7 }, api(1), {})).isError, false);
    assertUnknownOutcome(await reset.execute({ restart: true }, api(1), {}));
    assertNotDispatched(
      await act.execute({ snapshotId: "snap-1", action: { type: "click", ref: "e1" } }, api(1), {}),
      "stale_snapshot",
    );
    assertNotDispatched(
      await act.execute({ windowId: 7, action: { type: "click", x: 1, y: 1 } }, api(1), {}),
      "stale_snapshot",
    );

    // Conversation 2: non-error reset with restarted: false clears snapshots without creating a restarted tracker.
    resetMode = "not_restarted";
    assert.equal((await observe.execute({ windowId: 7 }, api(2), {})).isError, false);
    assert.equal((await reset.execute({ restart: true }, api(2), {})).isError, false);
    assertNotDispatched(
      await act.execute({ snapshotId: "snap-2", action: { type: "click", ref: "e1" } }, api(2), {}),
      "stale_snapshot",
    );
    assert.equal(
      (await act.execute({ windowId: 7, action: { type: "click", x: 1, y: 1 } }, api(2), {}))
        .isError,
      false,
    );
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
