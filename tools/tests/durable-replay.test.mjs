import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  MACUSE_DISPATCH_MEMO_KEY,
  createMacuseDurableHostWithPrimitives,
} from "../../lib/durable/core.mjs";
import { listRequestsPrompt } from "../../lib/host-locality.mjs";
import {
  assertNotDispatched,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  requireTool,
  assertUnknownOutcome,
  makeSessionResult,
} from "./durable-compat.test-support.mjs";
/** @import { DurableContext, DurableToolExecutionApi } from "../../lib/durable/types.d.mts" */

nodeTest(
  "replay policy and api.memo fence prevent double dispatch and double prompting",
  async (t) => {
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

    t.after(() => controller.stopAll());
    const safeReplay = new Set(["macuse_list", "macuse_record_status"]);
    for (const tool of extension.tools) {
      assert.equal(tool.replay, safeReplay.has(tool.name) ? "safe" : "unsafe", tool.name);
    }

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

nodeTest("a session detached before dispatch reports session_detached", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const localEnv = { id: "node:local", cwd: "/tmp" };
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "replay-fixture",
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

nodeTest("missing Durable document storage is reported before dispatch", async (t) => {
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-init-err",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());

  const result = await requireTool(extension, "macuse_list").execute({}, { conversationId: 1 }, {});
  assertNotDispatched(result, "session_init_failed");
  assert.match(
    result.structuredOutput?.error?.message ?? "",
    /Macuse needs Durable document storage/u,
  );
  assert.equal(fake.getCallCount(), 0);
});
