import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT as context,
  until,
  withTicks,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { HarnessPlugins, HeldThings } from "@earendil-works/pi-roam/v1/worker/harness";
import { MACUSE_TOOLS, MacuseSettingsKind } from "../../roam/settings-contract.ts";
import {
  executeOfferedTool,
  getOfferedTool,
  invokeTool,
  waitForOfferedTools,
  waitForStops,
  workerFixture,
} from "./roam-worker-fixture.test-support.mjs";

const ROAM_TEST_TIMEOUT_MS = 60_000;

nodeTest(
  "Roam worker filters tools, applies idleTimeoutMs and permissionPrompts, honors overrides, and hides cleanly",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const { server, harness, by, seed, spy } = await workerFixture(t);

    // 1. Default seed offers all 8 tools and leaves idleTimeoutMs/promptOnFirstUse unset (env fallback).
    const initial = await waitForOfferedTools(
      harness,
      (names) => names.length === MACUSE_TOOLS.length,
      "all Macuse tools",
    );
    assert.deepEqual(initial.tools, [...MACUSE_TOOLS]);
    const firstResult = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(firstResult["isError"], false);
    assert.equal(spy.options.length, 1);
    assert.equal("idleTimeoutMs" in (spy.options[0] ?? {}), false);
    assert.equal("promptOnFirstUse" in (spy.options[0] ?? {}), false);

    // 2. Switching off two tools updates HarnessPlugins without tearing down the live session.
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        await edit.switchTool({ tool: "macuse_act", on: false }, ctx);
        await edit.switchTool({ tool: "macuse_record_start", on: false }, ctx);
      },
      context,
      { principal: by },
    );
    const filtered = await waitForOfferedTools(
      harness,
      (names) =>
        names.length === MACUSE_TOOLS.length - 2 &&
        !names.includes("macuse_act") &&
        !names.includes("macuse_record_start"),
      "filtered Macuse tools",
    );
    assert.equal(filtered.tools.includes("macuse_list"), true);
    assert.equal(spy.stopped, 0);

    // 3. Updating runtime knobs stops active sessions; a captured tool call arriving mid-stop
    //    waits for teardown before dispatching or constructing a fresh MacuseSession.
    const capturedListTool = await getOfferedTool(harness, "macuse_list");
    /** @type {PromiseWithResolvers<void>} */
    const stopGate = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const stopStarted = Promise.withResolvers();
    spy.stopGate = stopGate.promise;
    spy.onStopStarted = () => {
      spy.onStopStarted = undefined;
      stopStarted.resolve();
    };
    /** @type {Promise<Record<string, unknown>>} */
    let midStopCall;
    try {
      await server.host.root(
        async (ctx) => {
          const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
          assert.ok(edit !== undefined);
          await edit.configure({ idleTimeoutMs: 120_000, permissionPrompts: false }, ctx);
        },
        context,
        { principal: by },
      );
      await awaitWithContext(stopStarted.promise, within("stopAll start", context));
      assert.equal(spy.dispatched, 1);
      midStopCall = invokeTool(capturedListTool, server.home);
      await nextTick();
      // While stopAll() is still running, neither a new dispatch nor a new session has occurred.
      assert.equal(spy.dispatched, 1);
      assert.equal(spy.options.length, 1);
    } finally {
      spy.onStopStarted = undefined;
      spy.stopGate = undefined;
      stopGate.resolve();
    }
    const secondResult = await midStopCall;
    assert.equal(secondResult["isError"], false);
    assert.equal(spy.stopped, 1);
    assert.equal(spy.dispatched, 2);
    assert.equal(spy.options.length, 2);
    const secondOptions = spy.options[1];
    assert.ok(secondOptions !== undefined);
    assert.equal(secondOptions["idleTimeoutMs"], 120_000);
    assert.equal(secondOptions["promptOnFirstUse"], false);

    // 4. Restoring runtime knobs back to null omits both options again (env fallback).
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        await edit.configure({ idleTimeoutMs: null, permissionPrompts: null }, ctx);
      },
      context,
      { principal: by },
    );
    await waitForStops(spy, 2, "stopped session after null reset");
    const thirdResult = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(thirdResult["isError"], false);
    assert.equal(spy.options.length, 3);
    assert.equal("idleTimeoutMs" in (spy.options[2] ?? {}), false);
    assert.equal("promptOnFirstUse" in (spy.options[2] ?? {}), false);

    // 5. Workspace override takes precedence over Pi's seed.
    const { thing: overrideThing } = await server.host.root(
      async (ctx) =>
        makeThing(
          await ctx.get(Things, {}),
          MacuseSettingsKind,
          {
            workspace: harness.workspace,
            name: "Macuse",
            input: {
              disabled: ["macuse_wait"],
              idleTimeoutMs: 0,
              permissionPrompts: true,
            },
            by: { kind: "person", person: by.person },
          },
          ctx,
        ),
      context,
    );
    await harness.held(
      overrideThing,
      (held) => held.granted.has("read"),
      within("workspace Macuse override", context),
    );
    const overridden = await waitForOfferedTools(
      harness,
      (names) =>
        names.length === MACUSE_TOOLS.length - 1 &&
        !names.includes("macuse_wait") &&
        names.includes("macuse_act"),
      "overridden Macuse tools",
    );
    assert.equal(overridden.tools.includes("macuse_record_start"), true);
    const fourthResult = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(fourthResult["isError"], false);
    const lastOptions = spy.options.at(-1);
    assert.ok(lastOptions !== undefined);
    assert.equal(lastOptions["idleTimeoutMs"], 0);
    assert.equal(lastOptions["promptOnFirstUse"], true);

    // 6. Hiding Macuse in the workspace withdraws all Macuse tools and sections and stops sessions.
    const holding = await harness.host.registry(HeldThings, context);
    await server.host.root(
      async (ctx) => {
        const share = withTicks(
          await ctx.get(Workspace, { workspace: harness.workspace }),
          "share",
        );
        const hide = withTicks(await ctx.get(Workspace, { workspace: harness.workspace }), "hide");
        assert.ok(share !== undefined && hide !== undefined);
        const party = /** @type {const} */ ({ kind: "agent", session: harness.session });
        await share.setRole({ thing: overrideThing, party, role: "none" }, ctx);
        await hide.hideThing({ thing: seed.thing, shown: false }, ctx);
      },
      context,
      { principal: by },
    );
    await until(
      holding,
      (value) => (value?.things.get(MacuseSettingsKind.name)?.length ?? 0) === 0,
      within("hidden Macuse settings", context),
    );
    const hidden = await waitForOfferedTools(
      harness,
      (names) => names.length === 0,
      "no Macuse tools when hidden",
    );
    assert.deepEqual(hidden.extension?.sections ?? [], []);
    await waitForStops(spy, 3, "stopped session after hide");
  },
);
nodeTest(
  "Roam worker unloading mid-stop rejects queued tool calls without resurrecting a session",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const { server, harness, by, seed, spy } = await workerFixture(t);
    const capturedListTool = await getOfferedTool(harness, "macuse_list");
    const firstResult = await invokeTool(capturedListTool, server.home);
    assert.equal(firstResult["isError"], false);
    assert.equal(spy.dispatched, 1);
    assert.equal(spy.options.length, 1);

    /** @type {PromiseWithResolvers<void>} */
    const stopGate = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const stopStarted = Promise.withResolvers();
    spy.stopGate = stopGate.promise;
    spy.onStopStarted = () => {
      spy.onStopStarted = undefined;
      stopStarted.resolve();
    };

    /** @type {Promise<Record<string, unknown>>} */
    let blockedCall;
    /** @type {Promise<unknown>} */
    let reloadDone;
    try {
      await server.host.root(
        async (ctx) => {
          const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
          assert.ok(edit !== undefined);
          await edit.configure({ idleTimeoutMs: 60_000 }, ctx);
        },
        context,
        { principal: by },
      );
      await awaitWithContext(stopStarted.promise, within("stopAll start", context));

      blockedCall = invokeTool(capturedListTool, server.home);
      await nextTick();
      assert.equal(spy.dispatched, 1);
      assert.equal(spy.options.length, 1);

      // Unload the Macuse facet while stopAll() is still blocked.
      reloadDone = harness.host.reload([], context);
      await nextTick();
    } finally {
      spy.onStopStarted = undefined;
      spy.stopGate = undefined;
      stopGate.resolve();
    }

    await assert.rejects(blockedCall, /Macuse is no longer active in this session\./u);
    await reloadDone;
    assert.equal(spy.dispatched, 1);
    assert.equal(spy.options.length, 1);
    assert.equal(spy.stopped, 1);
  },
);
nodeTest(
  "Roam worker disables macuse_record_start with macuse_record_stop, tears down active sessions, and surfaces failed stopAll",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const { server, harness, by, seed, spy } = await workerFixture(t);

    // 1. Start a session, capture macuse_record_start, then disable ONLY macuse_record_stop.
    const capturedRecordStart = await getOfferedTool(harness, "macuse_record_start");
    const initialList = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(initialList["isError"], false);
    assert.equal(spy.dispatched, 1);
    assert.equal(spy.stopped, 0);

    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        await edit.switchTool({ tool: "macuse_record_stop", on: false }, ctx);
      },
      context,
      { principal: by },
    );

    // Both macuse_record_stop AND macuse_record_start are removed from offered tools,
    // captured macuse_record_start is refused, and the active session is torn down.
    await waitForOfferedTools(
      harness,
      (names) =>
        names.length === MACUSE_TOOLS.length - 2 &&
        !names.includes("macuse_record_stop") &&
        !names.includes("macuse_record_start"),
      "record_start removed alongside record_stop",
    );
    await waitForStops(spy, 1, "active session torn down when record_stop disabled");
    await assert.rejects(invokeTool(capturedRecordStart, server.home), /disabled in settings/i);
    assert.equal(spy.dispatched, 1);

    // 2. Start a fresh session, hold the first stopAll() open with a failure, and queue a second
    //    runtime change while the first teardown is still pending. The second empty stopAll() must
    //    not swallow the first teardown's rejection.
    const secondList = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(secondList["isError"], false);
    assert.equal(spy.dispatched, 2);

    /** @type {PromiseWithResolvers<void>} */
    const failStopGate = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const failStopStarted = Promise.withResolvers();
    spy.stopGate = failStopGate.promise;
    spy.stopError = new Error("helper stop failed");
    spy.onStopStarted = () => {
      spy.onStopStarted = undefined;
      failStopStarted.resolve();
    };
    try {
      await server.host.root(
        async (ctx) => {
          const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
          assert.ok(edit !== undefined);
          await edit.configure({ idleTimeoutMs: 45_000 }, ctx);
        },
        context,
        { principal: by },
      );
      await awaitWithContext(failStopStarted.promise, within("failed stopAll start", context));

      const afterFirstChange = (await harness.host.registry(HarnessPlugins, context)).value.get(
        "fitchmultz.macuse.agent",
      )?.value;
      await server.host.root(
        async (ctx) => {
          const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
          assert.ok(edit !== undefined);
          await edit.configure({ idleTimeoutMs: 60_000 }, ctx);
        },
        context,
        { principal: by },
      );
      // Wait for the second runtime change to reach the worker and chain its queueStop() while
      // the first stopAll() is still pending on failStopGate.
      await until(
        await harness.host.registry(HarnessPlugins, context),
        (map) => {
          const current = map.get("fitchmultz.macuse.agent")?.value;
          return current !== undefined && current !== afterFirstChange;
        },
        within("second runtime change queued during pending stopAll", context),
      );
    } finally {
      spy.onStopStarted = undefined;
      spy.stopGate = undefined;
      failStopGate.resolve();
    }
    await nextTick();

    // Dispatch guard still surfaces the first teardown error instead of swallowing it.
    await assert.rejects(
      executeOfferedTool(harness, "macuse_list", server.home),
      /helper stop failed/u,
    );
    assert.equal(spy.dispatched, 2);

    // 3. Once the failure clears, re-enabling a tool (without a new runtime knob change) retries
    //    teardown and recovers cleanly so dispatch succeeds again.
    spy.stopError = undefined;
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        await edit.switchTool({ tool: "macuse_record_stop", on: true }, ctx);
      },
      context,
      { principal: by },
    );
    await waitForOfferedTools(
      harness,
      (names) => names.length === MACUSE_TOOLS.length,
      "all Macuse tools restored after re-enabling record_stop",
    );
    const recovered = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(recovered["isError"], false);
    assert.equal(spy.dispatched, 3);
    assert.equal(spy.options.at(-1)?.["idleTimeoutMs"], 60_000);
  },
);
