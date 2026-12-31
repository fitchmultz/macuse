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
  isRecord,
  makeSessionResult,
} from "./durable-compat.test-support.mjs";
/** @import { DurableExecutionEnv } from "../../lib/durable/types.d.mts" */

nodeTest(
  "Roam refuses unsupported targets before dispatch and releases the old local session",
  async (t) => {
    const local = { id: "node:local", cwd: "/tmp" };
    const mac = { ...local, os: "darwin", arch: "arm64" };
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        host: "roam",
        roamSkillAvailable: true,
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-target",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());
    const list = requireTool(extension, "macuse_list");
    const section = extension.sections.find(({ key }) => key === "macos");
    assert.ok(section);

    for (const [conversationId, env, expected] of /** @type {const} */ ([
      ["x64", { ...mac, arch: "x64" }, "wrong_host"],
      ["linux", { ...mac, os: "linux" }, "wrong_host"],
      ["ssh", { ...mac, id: "pi.ssh:box" }, "wrong_host"],
      ["unbound", undefined, "wrong_host"],
      ["relative cwd", { ...local, cwd: "relative/path" }, "invalid_argument"],
      ["NUL cwd", { ...local, cwd: "/tmp/bad\0path" }, "invalid_argument"],
    ])) {
      const store = createMockDurableStore();
      const localEnv = conversationId === "ssh" ? local : mac;
      /** @param {DurableExecutionEnv | undefined} target */
      const run = (target = env) =>
        list.execute({}, store.createApi({ conversationId, env: target }), {});
      assert.equal((await run(localEnv)).isError, false);
      const calls = fake.getCallCount();
      const stops = fake.getStopCount();
      assertNotDispatched(await run(), expected);
      assert.equal(fake.getCallCount(), calls);
      assert.equal(fake.getStopCount(), stops + (expected === "wrong_host" ? 1 : 0));
      if (expected !== "wrong_host") {
        continue;
      }

      // The prompt path must also stop a live session, independently of dispatch.
      assert.equal((await run(localEnv)).isError, false);
      const guidance = await section.render({ conversationId, env, read: store }, {});
      if (env !== undefined && env.id === local.id) {
        assert.match(guidance ?? "", /Apple Silicon.*darwin\/arm64/u);
        assert.ok(guidance?.includes(`${env.os}/${env.arch}`) === true);
      } else {
        assert.equal(guidance, MACOS_REMOTE_UNAVAILABLE_GUIDANCE);
      }
      assert.equal(fake.getStopCount(), stops + 2);
    }

    const localGuidance = await section.render({ env: local }, {});
    assert.match(localGuidance ?? "", /Read the macuse skill/u);
    assert.match(localGuidance ?? "", /api\("fitchmultz__macuse"\)/u);
    assert.doesNotMatch(localGuidance ?? "", /tool_search|Never replay dispatched/u);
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
