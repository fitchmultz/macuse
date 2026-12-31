import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids, within } from "@earendil-works/pi-roam/v1/testing";
import { isObject } from "../../lib/guards.mjs";
import { MACUSE_TOOLS } from "../../roam/settings-contract.ts";
import { waitForStops } from "./roam-worker-fixture.test-support.mjs";
import { probeGate, routingFixture } from "./roam-settings-routing.test-support.mjs";

const localMac = { skip: process.platform !== "darwin" || process.arch !== "arm64" };

nodeTest(
  "assigning a remote target stops the default local session before probing completes",
  localMac,
  async (t) => {
    const route = await routingFixture(t, "local");
    await route.settings()();
    await route.move({ 1: route.localLocation });
    route.state.failLocalEnvLookup = true;
    await route.move({ 1: { ...route.localLocation, folder: ids.folder("/another-folder") } });
    assert.equal(route.offeredCount(), MACUSE_TOOLS.length);
    await route.move({});
    assert.equal((await route.call("macuse_list", route.localEnv))["isError"], false);
    const gate = probeGate();
    route.state.mac = gate;
    try {
      route.changeLocations({ 1: route.remoteMacLocation });
      await awaitWithContext(gate.started.promise, within("remote lookup started", context));
      await waitForStops(route.spy, 1, "local session stops before the lookup settles");
    } finally {
      delete route.state.mac;
      gate.release.resolve();
    }
  },
);

nodeTest(
  "successful settings teardown clears a failed stop from a previous location",
  localMac,
  async (t) => {
    const route = await routingFixture(t, "local");
    await route.settings()();
    assert.equal((await route.call("macuse_list", route.localEnv))["isError"], false);
    const attempted = Promise.withResolvers();
    route.spy.onStopStarted = () => attempted.resolve(undefined);
    route.spy.stopError = new Error("scoped helper teardown failed");
    try {
      await route.move({ 1: route.remoteMacLocation });
      await awaitWithContext(attempted.promise, within("scoped stop attempted", context));
    } finally {
      delete route.spy.onStopStarted;
      delete route.spy.stopError;
    }
    await route.settings(false)();
    await route.settings()();
    await route.move({});
    assert.equal((await route.call("macuse_list", route.localEnv))["isError"], false);
  },
);

nodeTest(
  "disabling all tools cancels SSH probing and re-enabling checks the current target",
  localMac,
  async (t) => {
    const route = await routingFixture(t, "mac");
    await route.settings()();
    const gate = probeGate();
    route.state.legacy = gate;
    try {
      route.changeLocations({ 1: route.legacyMacLocation, 2: route.remoteMacLocation });
      await awaitWithContext(gate.started.promise, within("legacy Mac lookup started", context));
      await (
        await route.setDisabled([...MACUSE_TOOLS])
      )();
      assert.equal(gate.signal?.aborted, true);
      assert.equal(route.offeredCount(), 0);
      const probes = route.state.unameProbes;
      route.changeLocations({ 1: route.movedMacLocation });
      await nextTick();
      assert.equal(route.state.unameProbes, probes, "no SSH probe while all tools are disabled");
      route.changeLocations({ 1: route.intelMacLocation });
      await (
        await route.setDisabled([])
      )();
      assert.equal(route.offeredCount(), 0);
    } finally {
      delete route.state.legacy;
      gate.release.resolve();
    }
  },
);

nodeTest(
  "bridge loss expires snapshots and recording before relaunching in the new folder",
  async (t) => {
    const route = await routingFixture(t, "legacy");
    await route.settings()();
    assert.equal((await route.call("macuse_list", route.legacyMac))["isError"], false);
    const bridge = route.starts[0];
    assert.ok(bridge);
    await route.move({ 1: route.movedMacLocation });
    route.state.oldFolderRemoved = true;
    const recording = (await route.call("macuse_record_start", route.movedMac))["structuredOutput"];
    assert.ok(isObject(recording));
    assert.equal(recording["active"], true);
    const observation = (await route.call("macuse_observe", route.movedMac, "1", { windowId: 42 }))[
      "structuredOutput"
    ];
    assert.ok(isObject(observation));
    assert.equal(observation["snapshotId"], "old-snapshot");
    assert.equal(route.starts.length, 1, "a folder move alone does not reconnect");
    bridge.disconnect();
    await nextTick();
    const stopped = (await route.call("macuse_record_status", route.movedMac))["structuredOutput"];
    assert.ok(isObject(stopped));
    assert.equal(stopped["stopReason"], "disconnect");
    assert.equal(stopped["dispatched"], false);
    const stale = (
      await route.call("macuse_act", route.movedMac, "1", {
        windowId: 42,
        snapshotId: "old-snapshot",
        action: { type: "press", ref: "e1" },
      })
    )["structuredOutput"];
    assert.ok(isObject(stale) && isObject(stale["error"]));
    assert.equal(stale["error"]["code"], "stale_snapshot");
    assert.equal(route.starts.length, 1, "status and stale actions must not open a bridge");
    assert.equal((await route.call("macuse_list", route.movedMac))["isError"], false);
    assert.equal(route.starts.length, 2);
    const replacement = route.starts[1];
    assert.ok(replacement);
    assert.equal(replacement.cwd, route.movedMacLocation.folder);
    await route.replaceHarness({ 1: route.remoteMacLocation });
    await awaitWithContext(
      replacement.exited,
      within("prior bridge closes when harness is replaced", context),
    );
    assert.equal(route.offeredCount(), MACUSE_TOOLS.length);
  },
);
