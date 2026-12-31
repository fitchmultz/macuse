import assert from "node:assert/strict";
import nodeTest from "node:test";
import {
  MACUSE_LOCALITY_DOC_KIND,
  createMacuseDurableHostWithPrimitives,
} from "../../lib/durable/core.mjs";
import { createMacuseDurableHost } from "../../lib/durable/index.mjs";
import { applyPostDispatchLocality, initialLocalityState } from "../../lib/durable/locality.mjs";
import { tools as toolSpecs } from "../../lib/tools.mjs";
import {
  assertNotDispatched,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  requireTool,
  makeSessionResult,
} from "./durable-compat.test-support.mjs";
/** @import { DurableDocDefinition, MacuseLocalityState } from "../../lib/durable/types.d.mts" */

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

nodeTest("applyPostDispatchLocality blocks stale same-runtime hostId overwrites", () => {
  const listSpec = toolSpecs.find((spec) => spec.name === "macuse_list");
  assert.ok(listSpec !== undefined);
  const okResult = {
    output: [],
    isError: false,
    structuredOutput: makeSessionResult("macuse_list").structuredContent,
  };
  const draft = {
    ...initialLocalityState(),
    hostId: "ssh:mac",
    runtimeId: "rt-1",
  };
  const prior = {
    ...initialLocalityState(),
    hostId: "hub",
    runtimeId: "rt-1",
  };
  // Late completion from hub on the same runtime must not overwrite ssh:mac.
  applyPostDispatchLocality(draft, listSpec, {}, okResult, {
    config: { hostId: "hub", runtimeId: "rt-1" },
    prior,
    sessionId: "s1",
    conversationKey: "store:1",
  });
  assert.equal(draft.hostId, "ssh:mac");

  // Forward migration from ssh:mac to ssh:mac-2 with matching prior still commits.
  applyPostDispatchLocality(draft, listSpec, {}, okResult, {
    config: { hostId: "ssh:mac-2", runtimeId: "rt-1" },
    prior: { ...initialLocalityState(), hostId: "ssh:mac", runtimeId: "rt-1" },
    sessionId: "s2",
    conversationKey: "store:1",
  });
  assert.equal(draft.hostId, "ssh:mac-2");
});

nodeTest(
  "updateRecordingLocality preserves an active recording owned by another session on the same conversation and runtime",
  () => {
    const stopSpec = toolSpecs.find((spec) => spec.name === "macuse_record_stop");
    const statusSpec = toolSpecs.find((spec) => spec.name === "macuse_record_status");
    const resetSpec = toolSpecs.find((spec) => spec.name === "macuse_reset");
    assert.ok(stopSpec && statusSpec && resetSpec);
    const config = { hostId: "mac-a", runtimeId: "rt-1" };
    const prior = {
      ...initialLocalityState(),
      hostId: "mac-a",
      runtimeId: "rt-1",
      activeRecordingRuntimeId: "rt-1",
      activeRecordingSessionId: "session-new",
      activeRecordingConversationId: "store:1",
      activeRecordingHostId: "mac-a",
    };

    for (const [spec, args] of /** @type {const} */ ([
      [stopSpec, {}],
      [statusSpec, {}],
      [resetSpec, { restart: true }],
    ])) {
      const draft = structuredClone(prior);
      applyPostDispatchLocality(
        draft,
        spec,
        args,
        {
          output: [],
          isError: false,
          structuredOutput: makeSessionResult(spec.name, { active: false }).structuredContent,
        },
        { config, prior, sessionId: "session-old", conversationKey: "store:1" },
      );
      assert.equal(draft.activeRecordingSessionId, "session-new", spec.name);
      assert.equal(draft.activeRecordingRuntimeId, "rt-1", spec.name);
    }

    const ownedDraft = structuredClone(prior);
    applyPostDispatchLocality(
      ownedDraft,
      stopSpec,
      {},
      {
        output: [],
        isError: false,
        structuredOutput: makeSessionResult("macuse_record_stop", { active: false })
          .structuredContent,
      },
      { config, prior, sessionId: "session-new", conversationKey: "store:1" },
    );
    assert.equal(ownedDraft.activeRecordingSessionId, null);
    assert.equal(ownedDraft.activeRecordingRuntimeId, null);
  },
);

nodeTest(
  "post-dispatch commitLocality skips detached or rotated slots while macuse_reset restart clears recording",
  async (t) => {
    const store = createMockDurableStore();
    const callStarted = Promise.withResolvers();
    const callRelease = Promise.withResolvers();
    let holdStart = true;
    const fake = createFakeSession(async (tool) => {
      if (tool === "macuse_record_start" && holdStart) {
        holdStart = false;
        callStarted.resolve(undefined);
        await callRelease.promise;
        return makeSessionResult(tool, { active: true });
      }
      if (tool === "macuse_record_start") {
        return makeSessionResult(tool, { active: true });
      }
      if (tool === "macuse_reset") {
        return makeSessionResult(tool, { cleared: 0, restarted: true });
      }
      return makeSessionResult(tool);
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-guard",
        createSession: () => fake.session,
      },
    );
    t.after(async () => {
      callRelease.resolve(undefined);
      await controller.stopAll();
    });

    const recordStart = requireTool(extension, "macuse_record_start");
    const reset = requireTool(extension, "macuse_reset");
    const pendingDetached = recordStart.execute(
      {},
      store.createApi({ conversationId: 1, taskId: "detached-start" }),
      {},
    );
    await callStarted.promise;
    await controller.stopConversation(1);
    callRelease.resolve(undefined);
    assert.equal((await pendingDetached).isError, false);
    assert.equal(store.read(1), undefined);

    // Detached while awaiting post-dispatch commit must also avoid writing stale locality.
    const commitStarted = Promise.withResolvers();
    const commitRelease = Promise.withResolvers();
    let holdCommit = true;
    const apiBase = store.createApi({ conversationId: 1, taskId: "commit-detached" });
    await requireTool(extension, "macuse_list").execute(
      {},
      store.createApi({ conversationId: 1, taskId: "warm-store" }),
      {},
    );
    const beforeDetachedCommit = structuredClone(store.read(1));
    const pendingCommit = recordStart.execute(
      {},
      {
        ...apiBase,
        commit: async (change) => {
          if (holdCommit) {
            holdCommit = false;
            commitStarted.resolve(undefined);
            await commitRelease.promise;
          }
          return store.commit(change);
        },
      },
      {},
    );
    await commitStarted.promise;
    await controller.stopConversation(1);
    commitRelease.resolve(undefined);
    assert.equal((await pendingCommit).isError, false);
    assert.deepEqual(store.read(1), beforeDetachedCommit);

    // macuse_reset({ restart: true }) rotates slot.sessionId and still commits its own clearing.
    const started = await recordStart.execute(
      {},
      store.createApi({ conversationId: 1, taskId: "live-start" }),
      {},
    );
    assert.equal(started.isError, false);
    assert.equal(store.read(1)?.activeRecordingRuntimeId, controller.runtimeId);

    const restarted = await reset.execute(
      { restart: true },
      store.createApi({ conversationId: 1, taskId: "live-reset" }),
      {},
    );
    assert.equal(restarted.isError, false);
    assert.equal(store.read(1)?.activeRecordingRuntimeId, null);
    assert.equal(store.read(1)?.activeRecordingSessionId, null);
  },
);

nodeTest(
  "checkDisconnectedRecording falls through to live dispatch when replaced by a live recording on the current session",
  async (t) => {
    const store = createMockDurableStore();
    const fake = createFakeSession((tool) => makeSessionResult(tool, { active: true }));
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-live-rec",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());

    // Seed locality doc with an old runtime's recording.
    await store.commit(async (tx) => {
      const draft = await tx.doc(
        {
          kind: MACUSE_LOCALITY_DOC_KIND,
          definition: /** @satisfies {DurableDocDefinition<MacuseLocalityState>} */ ({
            kind: MACUSE_LOCALITY_DOC_KIND,
            version: 1,
            scope: "conversation",
            history: "latest",
            fork: "current",
            initial: initialLocalityState,
            checkpointWhen: () => true,
          }),
        },
        1,
      );
      draft.hostId = "mac-old";
      draft.runtimeId = "old-runtime";
      draft.activeRecordingRuntimeId = "old-runtime";
      draft.activeRecordingSessionId = "old-session";
      draft.activeRecordingHostId = "mac-old";
    });

    const beforeStatusCommit = Promise.withResolvers();
    const releaseStatusCommit = Promise.withResolvers();
    let holdCommit = true;
    const statusApi = store.createApi({ conversationId: 1, taskId: "status-race" });
    const statusCall = requireTool(extension, "macuse_record_status").execute(
      {},
      {
        ...statusApi,
        commit: async (change) => {
          if (holdCommit) {
            holdCommit = false;
            beforeStatusCommit.resolve(undefined);
            await releaseStatusCommit.promise;
          }
          return store.commit(change);
        },
      },
      {},
    );
    await beforeStatusCommit.promise;
    // Start a live recording on the current runtime & session while statusCall is paused before commit.
    const started = await requireTool(extension, "macuse_record_start").execute(
      {},
      store.createApi({ conversationId: 1, taskId: "start-live" }),
      {},
    );
    assert.equal(started.isError, false);
    assert.equal(store.read(1)?.activeRecordingRuntimeId, controller.runtimeId);

    releaseStatusCommit.resolve(undefined);
    const status = await statusCall;
    assert.equal(status.isError, false);
    assert.ok(status.structuredOutput !== undefined);
    assert.equal(status.structuredOutput["active"], true);
    assert.equal(status.structuredOutput["stopReason"], undefined);
    assert.equal(fake.getLastDispatched()?.tool, "macuse_record_status");
  },
);
