import assert from "node:assert/strict";
import nodeTest from "node:test";
import {
  MACUSE_LOCALITY_DOC_KIND,
  createMacuseDurableHostWithPrimitives,
} from "../../lib/durable/core.mjs";
import { createMacuseDurableHost } from "../../lib/durable/index.mjs";
import { applyPostDispatchLocality, initialLocalityState } from "../../lib/durable/locality.mjs";
import { MACOS_REMOTE_UNAVAILABLE_GUIDANCE } from "../../lib/guidance.mjs";
import {
  createRuntimeTargets,
  isLocalExecutionEnv,
  resolveHostId,
  validateLocalCwd,
} from "../../lib/host-locality.mjs";
import { tools as toolSpecs } from "../../lib/tools.mjs";
import {
  assertNotDispatched,
  assertUnknownOutcome,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  isRecord,
  makeSessionResult,
  requireTool,
} from "./durable-compat.test-support.mjs";

/**
 * @import {
 *   DurableDocDefinition,
 *   DurableExecutionEnv,
 *   DurableToolExecutionApi,
 *   MacuseLocalityState,
 *   MacuseStoreState,
 * } from "../../lib/durable/types.d.mts"
 */

nodeTest("Roam checks the target machine before dispatch and when rendering macos", async (t) => {
  const local = { id: "node:local", cwd: "/tmp" };
  const mac = { ...local, os: "darwin", arch: "arm64" };
  const remote = { ...mac, id: "pi.ssh:box" };
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    host: "roam",
    roamSkillAvailable: true,
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-target",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const list = requireTool(extension, "macuse_list");
  const section = extension.sections.find(({ key }) => key === "macos");
  assert.ok(section);
  const conversationId = "target";
  /** @param {DurableExecutionEnv} env */
  const run = (env) => list.execute({}, store.createApi({ conversationId, env }), {});
  /** @param {DurableExecutionEnv} env */
  const render = (env) => section.render({ conversationId, env, read: store }, {});

  for (const env of [local, mac]) {
    assert.equal(isLocalExecutionEnv(env), true);
    assert.equal((await run(env)).isError, false);
    const guidance = await render(env);
    assert.ok(guidance !== undefined);
    assert.match(guidance, /Read the macuse skill/u);
    assert.match(guidance, /api\("fitchmultz__macuse"\)/u);
    assert.doesNotMatch(guidance, /tool_search|Never replay dispatched/u);
  }
  assert.equal(fake.getStopCount(), 0);
  for (const env of [
    { ...mac, arch: "x64" },
    { ...mac, os: "linux" },
    remote,
    { ...remote, os: "linux", arch: "x64" },
  ]) {
    assert.equal(isLocalExecutionEnv(env), false);
    const calls = fake.getCallCount();
    const stopped = fake.getStopCount();
    const refusal = await run(env);
    assertNotDispatched(refusal, "wrong_host");
    const message = refusal.structuredOutput?.error?.message ?? "";
    assert.ok(message.includes(`(${env.os}/${env.arch})`));
    assert.match(message, /Apple Silicon.*darwin\/arm64/u);
    assert.ok(message.includes(env.id === local.id ? "local machine" : "remote environment"));
    assert.equal(fake.getCallCount(), calls);
    assert.equal(fake.getStopCount(), stopped + 1);

    assert.equal((await run(mac)).isError, false);
    assert.equal(
      await render(env),
      env.id === local.id ? message : MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
    );
    assert.equal(fake.getStopCount(), stopped + 2);
    assert.equal((await run(mac)).isError, false);
  }
});

nodeTest(
  "Roam ExecutionEnv locality stops old local sessions on remote switch and validates cwd",
  async () => {
    assert.equal(isLocalExecutionEnv({ id: "node:local" }), true);
    assert.equal(isLocalExecutionEnv({ id: "pi.ssh:linux-box" }), false);
    assert.equal(isLocalExecutionEnv(undefined), false);
    assert.equal(validateLocalCwd("/tmp").ok, true);
    assert.equal(validateLocalCwd("relative/dir").ok, false);
    assert.equal(validateLocalCwd("/tmp/bad\0dir").ok, false);

    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-roam",
      createSession: () => fake.session,
    });

    const list = requireTool(extension, "macuse_list");

    // Unbound env fails closed with wrong_host and 0 session calls.
    const unbound = await list.execute({}, store.createApi({ conversationId: "conv-unbound" }), {});
    assertNotDispatched(unbound, "wrong_host");
    assert.equal(fake.getCallCount(), 0);

    // Local env creates and uses a session; moving to remote stops the old session and refuses.
    const localOk = await list.execute(
      {},
      store.createApi({ conversationId: "conv-move", env: { id: "node:local", cwd: "/tmp" } }),
      {},
    );
    assert.equal(localOk.isError, false);
    assert.equal(fake.getCallCount(), 1);
    assert.ok(controller.activeConversationIds()[0]?.endsWith(":conv-move") === true);

    const movedRemote = await list.execute(
      {},
      store.createApi({
        conversationId: "conv-move",
        env: { id: "pi.ssh:linux-box", cwd: "/home/dev" },
      }),
      {},
    );
    assertNotDispatched(movedRemote, "wrong_host");
    assert.equal(fake.getCallCount(), 1);
    assert.equal(fake.getStopCount(), 1);
    assert.deepEqual(controller.activeConversationIds(), []);

    // Invalid relative or NUL cwd fails pre-dispatch without touching the session.
    for (const badCwd of ["relative/path", "/tmp/bad\0path"]) {
      const badResult = await list.execute(
        {},
        store.createApi({ conversationId: "conv-cwd", env: { id: "node:local", cwd: badCwd } }),
        {},
      );
      assertNotDispatched(badResult, "invalid_argument");
    }
    assert.equal(fake.getCallCount(), 1);
  },
);

nodeTest(
  "Roam retargets concurrent discovery and refuses stale Mac handles during the move",
  async (t) => {
    const store = createMockDurableStore();
    const first = createFakeSession((tool) =>
      makeSessionResult(tool, { windows: [{ windowId: 42 }] }),
    );
    const second = createFakeSession();
    const stopStarted = Promise.withResolvers();
    const releaseStop = Promise.withResolvers();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        host: "roam",
        platform: "darwin",
        arch: "arm64",
        hostId: "hub",
        supportsEnvironment: (env) => env.id === "node:local" || env.id === "ssh:mac",
        createSession: ({ env }) =>
          env?.id === "ssh:mac"
            ? second.session
            : {
                callTool: first.session.callTool,
                async stop() {
                  stopStarted.resolve(undefined);
                  await releaseStop.promise;
                  await first.session.stop();
                },
              },
      },
    );
    t.after(async () => {
      releaseStop.resolve(undefined);
      await controller.stopAll();
    });
    const list = requireTool(extension, "macuse_list");
    const act = requireTool(extension, "macuse_act");
    const local = store.createApi({ conversationId: 1, env: { id: "node:local", cwd: "/tmp" } });
    const remote = store.createApi({
      conversationId: 1,
      env: { id: "ssh:mac", cwd: "/Users/remote/work" },
    });
    assert.equal((await list.execute({}, local, {})).isError, false);

    // Register both fresh calls before the handoff starts. They must both outlive the old Mac's stop.
    const listA = list.execute({}, remote, {});
    const listB = list.execute({}, remote, {});
    const stale = act.execute({ windowId: 42, action: { type: "press" } }, remote, {});
    await stopStarted.promise;
    assert.equal(second.getCallCount(), 0);
    releaseStop.resolve(undefined);
    for (const pending of [listA, listB]) {
      const result = await pending;
      assert.equal(result.isError, false);
      assert.equal(result.details?.macuse["hostId"], "ssh:mac");
    }
    assertNotDispatched(await stale, "wrong_host");
    assert.equal(first.getStopCount(), 1);
    assert.equal(first.getCallCount(), 1);
    assert.equal(second.getCallCount(), 2);
  },
);

for (const hostId of ["mac-a", "mac-b"]) {
  const code = hostId === "mac-a" ? "stale_snapshot" : "wrong_host";
  nodeTest(
    `Durable mac-a to ${hostId}: list permits reads, then verify recycled targets before mutation`,
    async (t) => {
      const store = createMockDurableStore();
      const primitives = createMockPrimitives();
      const options = { platform: "darwin", arch: "arm64" };
      const window = { windowId: 42, pid: 400 };
      const tab = { browserId: "profile", tabId: "7" };
      const safari = { windowId: 90, tabIndex: 1 };
      const display = { displayId: 10 };
      const browsers = [{ browserId: tab.browserId, tabs: [{ tabId: tab.tabId }] }];
      const first = createFakeSession((tool) => {
        if (tool === "macuse_record_start") {
          return makeSessionResult(tool, { active: true });
        }
        if (tool === "macuse_record_stop") {
          const failure = makeSessionResult(tool);
          failure.isError = true;
          return failure;
        }
        return makeSessionResult(tool, {
          window: { ...window, appName: "Notes" },
          snapshotId: "old",
          browsers,
          windows: [{ windowId: 777, pid: 888 }],
          displays: [display],
        });
      });
      const source = createMacuseDurableHost(primitives, {
        ...options,
        hostId: "mac-a",
        createSession: () => first.session,
      });
      t.after(() => source.controller.stopAll());
      let task = 0;
      const api = () => store.createApi({ conversationId: 1, taskId: String(++task) });
      assert.equal(resolveHostId({ hostId: "mac-a" }), "mac-a");
      await requireTool(source.extension, "macuse_observe").execute(window, api(), {});
      await requireTool(source.extension, "macuse_record_start").execute({}, api(), {});
      const failed = await requireTool(source.extension, "macuse_record_stop").execute(
        {},
        api(),
        {},
      );
      assert.equal(failed.isError, true);
      assert.equal(store.read(1)?.activeRecordingRuntimeId, source.controller.runtimeId);

      const live = { ...window, appName: "Calculator" };
      const destination = createFakeSession((tool, input) => {
        assert.ok(isRecord(input));
        if (tool === "macuse_list") {
          if (input["includeWindows"] === false) {
            return makeSessionResult(tool, { browsers, apps: [{ pid: 400 }] });
          }
          return makeSessionResult(tool, {
            browsers,
            apps: [{ pid: 400 }],
            displays: [display],
            windows: [live, { windowId: 90, browser: { tabs: [{ index: 1 }] } }],
          });
        }
        if (tool === "macuse_observe") {
          return makeSessionResult(
            tool,
            input["displayId"] === undefined
              ? { window: live, snapshotId: "new" }
              : { screenshot: { width: 100 } },
          );
        }
        if (tool === "macuse_wait") {
          return makeSessionResult(tool, { observation: { window: live, snapshotId: "wait" } });
        }
        if (input["observeAfter"] === true) {
          return makeSessionResult(tool, {
            observationAfter: { window: live, snapshotId: "after" },
          });
        }
        if (isRecord(input["action"]) && String(input["action"]["type"]).startsWith("page_")) {
          return makeSessionResult(tool, {
            ...(input["windowId"] === undefined ? tab : safari),
            steps: [{ type: input["action"]["type"], status: "ok" }],
          });
        }
        return makeSessionResult(tool);
      });
      const { extension, controller } = createMacuseDurableHost(primitives, {
        ...options,
        hostId,
        createSession: () => destination.session,
      });
      t.after(() => controller.stopAll());
      assert.notEqual(controller.runtimeId, source.controller.runtimeId);
      const status = await requireTool(extension, "macuse_record_status").execute({}, api(), {});
      assert.equal(status.structuredOutput?.["stopReason"], "disconnect");
      assert.equal(status.details?.macuse["recordingHostId"], "mac-a");
      assert.equal(status.details.macuse["hostId"], hostId);
      assert.equal(destination.getCallCount(), 0);

      /** @param {string} tool @param {Record<string,unknown>} args @param {string} [error] */
      const call = async (tool, args, error) => {
        const count = destination.getCallCount();
        const result = await requireTool(extension, tool).execute(args, api(), {});
        if (error === undefined) {
          assert.equal(
            result.isError,
            false,
            JSON.stringify({ tool, args, error: result.structuredOutput?.error }),
          );
          assert.equal(destination.getCallCount(), count + 1);
        } else {
          assertNotDispatched(result, error);
          assert.equal(destination.getCallCount(), count);
        }
      };
      /** @param {Record<string,unknown>} args @param {string} [error] */
      const act = (args, error) => call("macuse_act", args, error);
      const action = { type: "click", x: 1, y: 2 };
      const pageClick = { type: "page_click", target: { ref: "p1" } };
      const read = { type: "page_read" };
      const open = { type: "page_open", url: "https://example.org/" };
      const wait = { condition: { kind: "window_present" } };
      const windowTarget = { windowId: 42 };
      const pid = { pid: 400 };
      const targets = [windowTarget, pid, display];
      for (const target of targets) {
        await call("macuse_observe", target, code);
        await act({ ...target, action }, code);
      }
      for (const target of [tab, safari]) {
        await act({ ...target, action: read }, code);
      }
      await act({ browserId: "profile", action: open }, code);
      await act({ windowId: 42, snapshotId: "old", action }, "stale_snapshot");
      await call("macuse_list", { includeWindows: false, includeBrowserTabs: true });
      for (const target of targets) {
        await call("macuse_observe", target, code);
      }
      await act({ ...tab, action: { type: "page_wait", text: "ready" } });
      await act({ ...tab, action: pageClick }, code);
      await call("macuse_list", { includeBrowserTabs: true, includeDisplays: true });
      assert.deepEqual(store.read(1), {
        hostId,
        runtimeId: controller.runtimeId,
        activeRecordingHostId: null,
        activeRecordingRuntimeId: null,
        activeRecordingSessionId: null,
        activeRecordingConversationId: null,
      });
      await call("macuse_wait", { ...windowTarget, ...wait });
      for (const target of targets) {
        await act({ ...target, action }, code);
      }
      await act({ ...windowTarget, action: { type: "read_value", ref: "e1" } });
      await act({ ...windowTarget, action }, code);
      await act({ snapshotId: "old", action }, "stale_snapshot");
      await call("macuse_observe", pid);
      await act({ ...pid, action });
      await call("macuse_observe", windowTarget);
      await act({ ...windowTarget, action });
      await call("macuse_observe", display);
      await act({ ...display, action });
      await act({ snapshotId: "wait", action, observeAfter: true });
      for (const snapshotId of ["after", "new"]) {
        await act({ snapshotId, action });
      }
      await act({ snapshotId: "old", action }, "stale_snapshot");
      for (const target of [tab, safari]) {
        await act({ ...target, action: pageClick }, code);
        await act({ ...target, action: read });
        await act({ ...target, action: pageClick });
      }
      await act({ ...tab, action: { type: "page_close" } });
      await act({ ...tab, action: read }, code);
      await act({ browserId: "profile", action: open });
      await act({ ...tab, action: pageClick });
      await act({ browserId: "other", action: open }, code);
      await act({ ...safari, tabIndex: 2, action: read }, code);
      await act({ windowId: 777, action }, code);
      await call("macuse_wait", { pid: 888, ...wait }, code);
      await act({ windowId: 42, action: { type: "drag", toWindowId: 777 } }, code);
      await act({ windowId: 42, action: { type: "drag", toSnapshotId: "old" } }, "stale_snapshot");
      await call(
        "macuse_wait",
        { condition: { kind: "anyOf", conditions: [{ snapshotId: "old" }] } },
        "stale_snapshot",
      );
    },
  );
}

nodeTest("a parallel pre-commit read cannot discard fresh destination handles", async (t) => {
  const store = createMockDurableStore();
  const options = { platform: "darwin", arch: "arm64" };
  const api = store.createApi({ conversationId: 1 });
  const source = createMacuseDurableHost(createMockPrimitives(), {
    ...options,
    hostId: "mac-a",
    createSession: () => createFakeSession().session,
  });
  t.after(() => source.controller.stopAll());
  await requireTool(source.extension, "macuse_list").execute({}, api, {});
  const destination = createMacuseDurableHost(createMockPrimitives(), {
    ...options,
    hostId: "mac-b",
    createSession: () =>
      createFakeSession((tool) => makeSessionResult(tool, { windows: [{ windowId: 42 }] })).session,
  });
  t.after(() => destination.controller.stopAll());
  const beforeCommit = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const list = requireTool(destination.extension, "macuse_list");
  const listing = list.execute(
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
  const observe = requireTool(destination.extension, "macuse_observe");
  const result = await observe.execute({ windowId: 42 }, api, {});
  resume.resolve(undefined);
  await listing;
  assert.equal(result.isError, false);
});

nodeTest("Durable retains only the latest 64 AX snapshots and clears them on reset", async (t) => {
  const store = createMockDurableStore();
  let minted = 0;
  const fake = createFakeSession((tool) =>
    makeSessionResult(tool, tool === "macuse_observe" ? { snapshotId: `s${++minted}` } : {}),
  );
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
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

nodeTest("inventory reporting a new window owner revokes window and tab verification", () => {
  const tracker = createRuntimeTargets("restarted");
  const click = { type: "click", x: 10, y: 20 };
  const pageRead = { type: "page_read", status: "ok" };
  const pageClick = { type: "page_click", target: { ref: "p1" } };
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 42, pid: 100, browser: { tabs: [{ index: 1 }, { tabId: "t9" }] } }],
  });
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 42, pid: 100 } });
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabIndex: 1, steps: [pageRead] });
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabId: "t9", steps: [pageRead] });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 42, action: click }));
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageClick }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageClick }),
  );
  // A later list sees window 42 now owned by PID 200 (another app).
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 42, pid: 200, browser: { tabs: [{ index: 1 }, { tabId: "t9" }] } }],
  });
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 42, action: click }));
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageClick }),
  );
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageClick }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageRead }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageRead }),
  );
  // Re-observing window 42 and re-reading tabs under PID 200 restores mutations.
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 42, pid: 200 } });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 42, action: click }));
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabIndex: 1, steps: [pageRead] });
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabId: "t9", steps: [pageRead] });
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageClick }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageClick }),
  );
});

nodeTest("closing a Safari tab invalidates shifted indices only in its window", () => {
  const tracker = createRuntimeTargets("restarted");
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  assert.ok("code" in tracker.checkCall("macuse_act", { action: click }));
  for (const windowId of [7, 8]) {
    for (const tabIndex of [1, 2, 3]) {
      tracker.recordResult({ tool: "macuse_act", windowId, tabIndex, steps: [read] });
    }
  }
  tracker.recordResult({
    tool: "macuse_act",
    windowId: 7,
    tabIndex: 2,
    steps: [{ type: "page_close", status: "ok" }],
  });
  for (const action of [read, click]) {
    for (const windowId of [7, 8]) {
      for (const tabIndex of [1, 2, 3]) {
        const checked = tracker.checkCall("macuse_act", { windowId, tabIndex, action });
        assert.equal("args" in checked, windowId === 8 || tabIndex < 2);
      }
    }
  }
  assert.ok("code" in tracker.checkCall("macuse_observe", { windowId: 7 }));
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 7, action: { ...read, tabIndex: 1 } }),
  );
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { windowId: 7, action: { ...read, tabIndex: 2 } }),
  );
  tracker.recordResult({ tool: "macuse_list", windows: [{ windowId: 7 }, { windowId: 8 }] });
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, action: click }));
  const open = { type: "page_open", url: "https://example.org/" };
  assert.ok("args" in tracker.checkCall("macuse_act", { actions: [open, click] }));
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { actions: [open, { ...click, windowId: 7 }] }),
  );
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 8 } });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 8, action: click }));
  const actions = [
    { type: "read_text", windowId: 7 },
    { type: "click", windowId: 8 },
  ];
  assert.ok("args" in tracker.checkCall("macuse_act", { actions }));
  assert.ok(
    "code" in
      tracker.checkCall("macuse_act", { actions: [...actions, { type: "click", windowId: 7 }] }),
  );
});

nodeTest("fresh window tab inventory drops unstable Safari indices and closed tabs", () => {
  const tracker = createRuntimeTargets("restarted");
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  const tabs = [{ index: 1 }, { index: 2 }, { tabId: "t1" }, { tabId: "t2" }];
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 7, pid: 100, browser: { tabs, truncated: false } }],
  });
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
  for (const target of [{ tabIndex: 1 }, { tabIndex: 2 }, { tabId: "t1" }, { tabId: "t2" }]) {
    tracker.recordResult({ tool: "macuse_act", windowId: 7, ...target, steps: [read] });
    assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, ...target, action: click }));
  }
  tracker.recordResult({
    tool: "macuse_list",
    windows: [
      {
        windowId: 7,
        pid: 100,
        browser: { tabs: [{ index: 1 }, { tabId: "t1" }], truncated: false },
      },
    ],
  });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: read }));
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t1", action: click }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t2", action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t2", action: click }));
});

nodeTest("filtered or truncated browser inventory preserves valid tab targets", () => {
  const tracker = createRuntimeTargets("restarted");
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  const targets = [{ tabIndex: 1 }, { tabIndex: 2 }, { tabId: "t1" }];
  const assertTargetsValid = () => {
    for (const target of targets) {
      assert.ok(
        "args" in tracker.checkCall("macuse_act", { windowId: 7, ...target, action: click }),
        JSON.stringify(target),
      );
    }
  };
  tracker.recordResult({
    tool: "macuse_list",
    windows: [
      {
        windowId: 7,
        pid: 100,
        browser: { tabs: [{ index: 1 }, { index: 2 }, { tabId: "t1" }], truncated: false },
      },
    ],
  });
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
  for (const target of targets) {
    tracker.recordResult({ tool: "macuse_act", windowId: 7, ...target, steps: [read] });
  }
  tracker.recordResult({ tool: "macuse_list", windows: [{ windowId: 7, pid: 100 }] });
  assertTargetsValid();
  tracker.recordResult(
    {
      tool: "macuse_list",
      windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } }],
    },
    { query: "example" },
  );
  assertTargetsValid();
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: true } }],
  });
  assertTargetsValid();
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } }],
  });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t1", action: click }));
});

nodeTest(
  "ambiguous page closes invalidate shifted Safari indices only after possible dispatch",
  () => {
    const read = { type: "page_read", status: "ok" };
    const click = { type: "page_click", target: { ref: "p1" } };
    /** @returns {ReturnType<typeof createRuntimeTargets>} */
    const verifiedWindow = () => {
      const tracker = createRuntimeTargets("restarted");
      tracker.recordResult({ tool: "macuse_list", windows: [{ windowId: 7, pid: 100 }] });
      tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
      for (const tabIndex of [1, 2, 3]) {
        tracker.recordResult({
          tool: "macuse_act",
          windowId: 7,
          tabIndex,
          steps: [{ type: "page_read", status: "ok" }],
        });
      }
      return tracker;
    };
    const invalidating = [
      {
        result: { windowId: 7, tabIndex: 2 },
        step: {
          type: "page_close",
          status: "unknown",
          dispatched: true,
          error: { code: "unknown_outcome", message: "lost" },
        },
      },
      {
        result: { windowId: 7, tabIndex: 2 },
        step: { type: "page_close", status: "failed", dispatched: true },
      },
      {
        result: { windowId: 7, tabIndex: 2 },
        step: { type: "page_close", status: "ok", dispatched: true },
      },
      {
        result: {},
        request: { windowId: 7, action: { type: "close_tab", tabIndex: 2 } },
        step: {
          type: "close_tab",
          status: "failed",
          dispatched: true,
          error: { code: "action_failed", message: "lost" },
        },
      },
      {
        result: {},
        request: { windowId: 7, action: { type: "close_tab", tabIndex: 2 } },
        step: {
          type: "close_tab",
          status: "unknown",
          dispatched: true,
          error: { code: "unknown_outcome", message: "lost" },
        },
      },
    ];
    for (const { result, request, step } of invalidating) {
      const tracker = verifiedWindow();
      tracker.recordResult(
        { tool: "macuse_act", isError: step.status !== "ok", ...result, steps: [step] },
        request,
      );
      assert.ok(
        "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
        JSON.stringify(step),
      );
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: read }),
        JSON.stringify(step),
      );
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 3, action: click }),
        JSON.stringify(step),
      );
    }
    const preserving = [
      {
        result: { windowId: 7, tabIndex: 2 },
        step: { type: "page_close", status: "refused", dispatched: false },
      },
      {
        result: { windowId: 7, tabIndex: 2 },
        step: { type: "page_close", status: "failed", dispatched: false },
      },
      {
        result: {},
        request: { windowId: 7, action: { type: "close_tab", tabIndex: 2 } },
        step: { type: "close_tab", status: "refused", dispatched: false },
      },
    ];
    for (const { result, request, step } of preserving) {
      const tracker = verifiedWindow();
      tracker.recordResult(
        { tool: "macuse_act", isError: step.status !== "ok", ...result, steps: [step] },
        request,
      );
      for (const tabIndex of [1, 2, 3]) {
        assert.ok(
          "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex, action: click }),
          JSON.stringify(step),
        );
      }
    }
  },
);

nodeTest("successful page_open and page_read steps verify targets despite batch errors", () => {
  const tracker = createRuntimeTargets("restarted");
  tracker.recordResult({
    tool: "macuse_act",
    browserId: "profile",
    tabId: "new",
    isError: true,
    steps: [
      { type: "page_open", status: "ok" },
      { type: "page_click", status: "failed", dispatched: true },
    ],
  });
  assert.ok(
    "args" in
      tracker.checkCall("macuse_act", {
        browserId: "profile",
        tabId: "new",
        action: { type: "page_click", target: { ref: "p1" } },
      }),
  );
  tracker.recordResult({
    tool: "macuse_act",
    windowId: 7,
    tabIndex: 2,
    isError: true,
    steps: [
      { type: "page_read", status: "ok" },
      { type: "page_click", status: "failed", dispatched: true },
    ],
  });
  assert.ok(
    "args" in
      tracker.checkCall("macuse_act", {
        windowId: 7,
        tabIndex: 2,
        action: { type: "page_click", target: { ref: "p1" } },
      }),
  );
  const failed = createRuntimeTargets("restarted");
  failed.recordResult({
    tool: "macuse_act",
    windowId: 7,
    tabIndex: 2,
    isError: true,
    steps: [
      {
        type: "page_read",
        status: "failed",
        dispatched: true,
        error: { code: "action_failed", message: "boom" },
      },
      { type: "page_click", status: "failed", dispatched: true },
    ],
  });
  assert.ok(
    "code" in
      failed.checkCall("macuse_act", {
        windowId: 7,
        tabIndex: 2,
        action: { type: "page_click", target: { ref: "p1" } },
      }),
  );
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

nodeTest("toJsonObject preserves __proto__ keys without mutating prototypes", async (t) => {
  const store = createMockDurableStore();
  /** @type {unknown} */
  const untrusted = JSON.parse('{"__proto__":{"polluted":true},"nested":{"__proto__":{"deep":1}}}');
  assert.ok(isRecord(untrusted));
  const fake = createFakeSession((tool) => ({
    ...makeSessionResult(tool),
    details: { macuse: { tool, ...untrusted } },
  }));
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-proto",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());

  const result = await requireTool(extension, "macuse_list").execute(
    {},
    store.createApi({ conversationId: 1 }),
    {},
  );
  assert.equal(result.isError, false);
  const macuse = result.details?.macuse;
  assert.ok(macuse !== undefined);
  assert.equal(Object.getPrototypeOf(macuse), Object.prototype);
  assert.equal(Reflect.get(macuse, "polluted"), undefined);
  assert.equal(Object.hasOwn(macuse, "__proto__"), true);
  assert.ok(isRecord(macuse["nested"]));
  assert.equal(Object.getPrototypeOf(macuse["nested"]), Object.prototype);
  assert.equal(Reflect.get(macuse["nested"], "deep"), undefined);
  assert.equal(Object.hasOwn(macuse["nested"], "__proto__"), true);
});

nodeTest(
  "single-browser page_close preserves injected browserId for target invalidation",
  async (t) => {
    const store = createMockDurableStore();
    const options = { platform: "darwin", arch: "arm64", hostId: "mac-single" };
    const first = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
      ...options,
      createSession: () => createFakeSession().session,
    });
    t.after(() => first.controller.stopAll());
    await requireTool(first.extension, "macuse_list").execute(
      {},
      store.createApi({ conversationId: 1, taskId: "seed" }),
      {},
    );

    const browsers = [{ browserId: "chrome-only", tabs: [{ tabId: "t1" }] }];
    const fake = createFakeSession((tool, input) => {
      if (tool === "macuse_list") {
        return makeSessionResult(tool, { browsers });
      }
      assert.ok(isRecord(input) && isRecord(input["action"]));
      if (input["action"]["type"] === "page_close") {
        // Deliberately omit browserId from the result so only checked.args supplies it.
        return makeSessionResult(tool, { steps: [{ type: "page_close", status: "ok" }] });
      }
      return makeSessionResult(tool, {
        browserId: "chrome-only",
        tabId: "t1",
        steps: [{ type: input["action"]["type"], status: "ok" }],
      });
    });
    const second = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
      ...options,
      createSession: () => fake.session,
    });
    t.after(() => second.controller.stopAll());

    let task = 0;
    const api = () => store.createApi({ conversationId: 1, taskId: `t-${++task}` });
    const list = requireTool(second.extension, "macuse_list");
    const act = requireTool(second.extension, "macuse_act");
    assert.equal(
      (await list.execute({ includeWindows: false, includeBrowserTabs: true }, api(), {})).isError,
      false,
    );
    assert.equal(
      (await act.execute({ tabId: "t1", action: { type: "page_read" } }, api(), {})).isError,
      false,
    );
    assert.equal(
      (await act.execute({ tabId: "t1", action: { type: "page_close" } }, api(), {})).isError,
      false,
    );
    const afterClose = await act.execute({ tabId: "t1", action: { type: "page_read" } }, api(), {});
    assertNotDispatched(afterClose, "stale_snapshot");
  },
);

nodeTest("localConversationKey repairs empty-string storeId", async (t) => {
  const store = createMockDurableStore();
  let commitCount = 0;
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

  const baseApi = store.createApi({ conversationId: 1 });
  const api = {
    ...baseApi,
    commit: /** @type {NonNullable<DurableToolExecutionApi["commit"]>} */ (
      async (change, context) => {
        commitCount += 1;
        assert.ok(baseApi.commit);
        return baseApi.commit(change, context);
      }
    ),
  };
  const list = requireTool(extension, "macuse_list");
  assert.equal((await list.execute({}, api, {})).isError, false);
  const [repairedKey] = controller.activeSessionKeys();
  assert.ok(repairedKey !== undefined);
  assert.ok(!repairedKey.startsWith(":"), `Expected repaired storeId, got ${repairedKey}`);
  assert.ok(repairedKey.endsWith(":1"));
  const commitsAfterFirst = commitCount;

  // Second call reuses the repaired storeId (only commits locality, not storeId).
  assert.equal((await list.execute({}, api, {})).isError, false);
  assert.deepEqual(controller.activeSessionKeys(), [repairedKey]);
  assert.equal(commitCount, commitsAfterFirst + 1);
});

nodeTest(
  "omitted api.env and node:local share targetId when supportsEnvironment is set and requireLocalEnv is false",
  async (t) => {
    const store = createMockDurableStore();
    const localSession = createFakeSession();
    const remoteSession = createFakeSession();
    let localCreates = 0;
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "hub",
        requireLocalEnv: false,
        supportsEnvironment: (env) => env.id === "node:local" || env.id === "ssh:mac",
        createSession: ({ env }) => {
          if (env?.id === "ssh:mac") {
            return remoteSession.session;
          }
          localCreates += 1;
          return localSession.session;
        },
      },
    );
    t.after(() => controller.stopAll());

    const list = requireTool(extension, "macuse_list");
    const act = requireTool(extension, "macuse_act");
    assert.equal(
      (await list.execute({}, store.createApi({ conversationId: 1, taskId: "t1" }), {})).isError,
      false,
    );
    assert.equal(
      (
        await act.execute(
          { windowId: 42, action: { type: "click", x: 1, y: 1 } },
          store.createApi({
            conversationId: 1,
            taskId: "t2",
            env: { id: "node:local", cwd: "/tmp" },
          }),
          {},
        )
      ).isError,
      false,
    );
    assert.equal(localCreates, 1);
    assert.equal(localSession.getStopCount(), 0);

    // Moving from local (omitted env) to ssh:mac still triggers migration and stops local session.
    const moved = await act.execute(
      { windowId: 42, action: { type: "click", x: 1, y: 1 } },
      store.createApi({
        conversationId: 1,
        taskId: "t3",
        env: { id: "ssh:mac", cwd: "/tmp" },
      }),
      {},
    );
    assertNotDispatched(moved, "wrong_host");
    assert.equal(localSession.getStopCount(), 1);
  },
);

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
