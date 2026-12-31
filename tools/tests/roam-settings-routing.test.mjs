import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { MACUSE_TOOLS } from "../../roam/settings-contract.ts";
import { getOfferedTool, invokeTool } from "./roam-worker-fixture.test-support.mjs";
import { probeGate, routingFixture } from "./roam-settings-routing.test-support.mjs";

const unavailable = /available only when the session runs on an Apple Silicon Mac/u;

nodeTest(
  "only verified Apple Silicon conversations dispatch, even when a stale probe completes",
  async (t) => {
    const route = await routingFixture(t, "linux");
    const gate = probeGate();
    route.state.linux = gate;
    try {
      await route.settings(false)();
      assert.equal(
        await Promise.race([gate.started.promise.then(() => true), nextTick(false)]),
        false,
      );
      const ready = route.settings();
      await awaitWithContext(gate.started.promise, within("Linux lookup started", context));
      assert.equal(route.offeredCount(), 0);
      assert.equal(await Promise.race([ready().then(() => true), nextTick(false)]), false);
      await route.move({ 1: route.remoteMacLocation });
      assert.equal(route.offeredCount(), MACUSE_TOOLS.length);
    } finally {
      delete route.state.linux;
      gate.release.resolve();
    }
    await nextTick();
    const listed = await route.call("macuse_list", route.remoteMac);
    assert.deepEqual(listed["output"], [{ type: "text", text: "on ssh:mac" }]);
    const bridge = route.starts[0];
    assert.ok(bridge);
    assert.deepEqual(JSON.parse(bridge.argv.at(-1) ?? "null"), {
      idleTimeoutMs: 42_000,
      promptOnFirstUse: false,
    });
    const list = await getOfferedTool(route.harness, "macuse_list");
    await route.move({
      1: route.remoteMacLocation,
      2: route.remoteLocation,
      3: route.intelMacLocation,
    });
    for (const [conversationId, env] of /** @type {const} */ ([
      ["2", route.remoteEnv],
      ["3", route.intelMac],
    ])) {
      await assert.rejects(invokeTool(list, env.cwd, env, { conversationId }), unavailable);
    }
    assert.equal(route.starts.length, 1);
    await route.move({ 1: route.unverifiedLocation });
    await awaitWithContext(bridge.exited, within("last supported bridge closed", context));
    assert.equal(route.offeredCount(), 0);
    assert.equal(route.state.metadataProbes, 0, "explicit platform metadata never needs uname");
    await assert.rejects(
      invokeTool(list, route.remoteMac.cwd, route.remoteMac, { conversationId: "1" }),
      unavailable,
    );
  },
);

nodeTest("a second conversation's lookup and removal leave the first bridge running", async (t) => {
  const route = await routingFixture(t, "mac");
  const ready = route.settings();
  await ready();
  assert.equal((await route.call("macuse_list", route.remoteMac))["isError"], false);
  const gate = probeGate();
  route.state.legacy = gate;
  try {
    route.changeLocations({ 1: route.remoteMacLocation, 2: route.legacyMacLocation });
    await awaitWithContext(gate.started.promise, within("legacy Mac lookup started", context));
    await awaitWithContext(ready(), within("first Mac remains ready", context));
    assert.equal((await route.call("macuse_list", route.remoteMac))["isError"], false);
    assert.equal(route.starts.length, 1);
    assert.deepEqual(route.remoteCloses, []);
  } finally {
    delete route.state.legacy;
    gate.release.resolve();
  }
  await nextTick();
  const second = await route.call("macuse_list", route.legacyMac, "2");
  assert.deepEqual(second["output"], [{ type: "text", text: "on ssh:legacy-mac" }]);
  const bridge = route.starts[1];
  assert.ok(bridge);
  await route.move({ 1: route.remoteMacLocation });
  await awaitWithContext(bridge.exited, within("removed conversation bridge closed", context));
  assert.deepEqual(route.remoteCloses, [route.legacyMac.id]);
  assert.equal((await route.call("macuse_list", route.remoteMac))["isError"], false);
  assert.equal(route.starts.length, 2);
});

nodeTest(
  "an unknown machine cannot borrow another machine's verified environment ID",
  async (t) => {
    const route = await routingFixture(t, "legacy");
    await route.settings()();
    const gate = probeGate();
    route.state.retry = gate;
    try {
      await route.move({ 1: route.legacyMacLocation, 2: route.otherMacLocation });
      await assert.rejects(route.call("macuse_list", route.otherMac, "2"), unavailable);
      assert.equal(route.starts.length, 0);
      await awaitWithContext(gate.started.promise, within("inconclusive lookup retries", context));
    } finally {
      delete route.state.retry;
      gate.release.resolve();
    }
    await nextTick();
    assert.equal((await route.call("macuse_list", route.otherMac, "2"))["isError"], false);
    assert.equal(route.state.otherProbes, 2);
  },
);

nodeTest("inherited targets bound during a location lookup keep their bridges", async (t) => {
  const route = await routingFixture(t, "legacy");
  const ready = route.settings();
  await ready();
  assert.equal((await route.call("macuse_list", route.legacyMac, "2"))["isError"], false);
  const gate = probeGate();
  route.state.inherited = gate;
  try {
    route.changeLocations({ 1: route.legacyMacLocation, 4: route.remoteLocation });
    await awaitWithContext(
      gate.started.promise,
      within("inherited location lookup started", context),
    );
    assert.equal(await Promise.race([ready().then(() => true), nextTick(false)]), false);
    assert.equal((await route.call("macuse_list", route.legacyMac, "3"))["isError"], false);
  } finally {
    delete route.state.inherited;
    gate.release.resolve();
    await ready();
  }
  assert.deepEqual(route.remoteCloses, []);
  assert.equal((await route.call("macuse_list", route.legacyMac, "3"))["isError"], false);
  assert.equal(route.starts.length, 2);
  await route.move({
    1: route.legacyMacLocation,
    2: route.remoteLocation,
    3: route.intelMacLocation,
  });
  await awaitWithContext(
    Promise.all(route.starts.map(({ exited }) => exited)),
    within("moved inherited bridges close", context),
  );
});
