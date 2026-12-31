import assert from "node:assert/strict";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT as context,
  contribute,
  defineFacet,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
  ids,
  owner,
  pluginFacet,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses } from "@earendil-works/pi-roam/v1/worker/environments";
import {
  HarnessPlugins,
  HeldThings,
  SessionHarness,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { isObject } from "../../lib/guards.mjs";
import { MACUSE_TOOLS, MacuseSettingsKind } from "../../roam/settings-contract.ts";
import {
  ENVIRONMENTS,
  getOfferedTool,
  invokeTool,
  seededSettings,
  stagePlugin,
  waitForOfferedTools,
} from "./roam-worker-fixture.test-support.mjs";

/** @typedef {import("@earendil-works/pi-roam/v1/harness").Location} Location */
/** @typedef {{ started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; signal?: AbortSignal | undefined }} ProbeGate */

/** @returns {ProbeGate} */
export function probeGate() {
  return { started: Promise.withResolvers(), release: Promise.withResolvers() };
}

/** @param {import("node:test").TestContext} t @param {"linux" | "mac" | "legacy" | "local"} initial */
export async function routingFixture(t, initial) {
  /** @type {Location} */
  const remoteLocation = {
    machine: ids.thing("linux-box", Machine),
    folder: ids.folder("/workspace"),
  };
  /** @type {Location} */
  const unverifiedLocation = {
    machine: ids.thing("unverified-remote", Machine),
    folder: ids.folder("/workspace"),
  };
  /** @type {Location} */
  const localLocation = {
    machine: ids.thing("local-mac", Machine),
    folder: ids.folder("/workspace"),
  };
  /** @type {Location} */
  const remoteMacLocation = {
    machine: ids.thing("remote-mac", Machine),
    folder: ids.folder("/workspace"),
  };
  /** @type {Location} */
  const legacyMacLocation = {
    machine: ids.thing("legacy-remote-mac", Machine),
    folder: ids.folder("/workspace"),
  };
  const otherMacLocation = {
    ...legacyMacLocation,
    machine: ids.thing("another-remote-mac", Machine),
  };
  const movedMacLocation = { ...legacyMacLocation, folder: ids.folder("/new-folder") };
  /** @type {Location} */
  const intelMacLocation = {
    machine: ids.thing("intel-remote-mac", Machine),
    folder: ids.folder("/workspace"),
  };
  /** @type {{
      failLocalEnvLookup: boolean; unameProbes: number; otherProbes: number; metadataProbes: number; oldFolderRemoved: boolean;
      linux?: ProbeGate | undefined; mac?: ProbeGate | undefined; legacy?: ProbeGate | undefined;
      retry?: ProbeGate | undefined; inherited?: ProbeGate | undefined;
    }} */
  const state = {
    failLocalEnvLookup: false,
    unameProbes: 0,
    otherProbes: 0,
    metadataProbes: 0,
    oldFolderRemoved: false,
  };
  /** @param {ProbeGate | undefined} gate @param {import("@earendil-works/pi-roam/v1").Context} ctx */
  const waitOnProbe = async (gate, ctx) => {
    if (gate !== undefined) {
      gate.signal = ctx.abortSignal;
      gate.started.resolve();
      await awaitWithContext(gate.release.promise, ctx);
    }
  };
  const localEnv = new NodeExecutionEnv({ cwd: "/workspace" });
  const remoteEnv = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
    id: "ssh:linux-box",
    os: "linux",
    arch: "x64",
  });
  const remoteMac = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
    id: "ssh:mac",
    os: "darwin",
    arch: "arm64",
    async exec() {
      state.metadataProbes += 1;
      assert.fail("known architecture must not be probed");
    },
  });
  const intelMac = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
    id: "ssh:intel",
    os: "darwin",
    arch: "x64",
    exec: remoteMac.exec,
  });
  const legacyMac = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
    id: "ssh:legacy-mac",
    /** @type {import("@earendil-works/pi-roam/v1/worker").ExecutionEnv["exec"]} */
    async exec(command, options, ctx) {
      state.unameProbes += 1;
      assert.deepEqual(command, ["/usr/bin/uname", "-sm"]);
      await waitOnProbe(state.legacy, ctx);
      options?.onOutput?.("Darwin ", ctx, { stream: "stdout" });
      options?.onOutput?.("arm64\n", ctx, { stream: "stdout" });
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  const otherMac = Object.assign(new NodeExecutionEnv({ cwd: otherMacLocation.folder }), {
    id: legacyMac.id,
    /** @type {import("@earendil-works/pi-roam/v1/worker").ExecutionEnv["exec"]} */
    async exec(command, options, ctx) {
      state.otherProbes += 1;
      if (state.otherProbes === 1) {
        return { ok: false, error: new ExecutionError("timeout", "cold pi-env startup") };
      }
      await waitOnProbe(state.retry, ctx);
      return legacyMac.exec(command, options, ctx);
    },
  });
  const movedMac = Object.assign(new NodeExecutionEnv({ cwd: movedMacLocation.folder }), {
    id: legacyMac.id,
    exec: legacyMac.exec,
  });
  const { pluginRoot, root, spy } = await stagePlugin(t);

  const server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
  t.after(() => server.close(context));
  const seed = await seededSettings(server);
  const by = await owner(server, context);
  await server.host.root(
    async (ctx) => {
      const ref = await ctx.get(MacuseSettingsKind.contract, seed);
      const edit = withTicks(ref, "edit");
      assert.ok(edit);
      await edit.configure({ idleTimeoutMs: 42_000, permissionPrompts: false }, ctx);
    },
    context,
    { principal: by },
  );
  const heldHarness = await testHarness(
    server,
    { plugins: [pluginRoot, TEST_MODEL_PROVIDER, ENVIRONMENTS] },
    context,
  );
  t.after(() => heldHarness.close(context));
  await heldHarness.held(
    seed.thing,
    (held) => held.granted.has("read"),
    within("initial Macuse seed held", context),
  );
  const holding = await heldHarness.host.registry(HeldThings, context);
  const heldMacuse = holding.value?.things.get(MacuseSettingsKind.name);
  assert.ok(heldMacuse !== undefined && heldMacuse.length > 0);
  const sessionHarnessReg = await heldHarness.host.registry(SessionHarness, context);
  const openBeforeReload = await until(
    sessionHarnessReg,
    (open) => open?.objects !== undefined,
    within("initial harness objects", context),
  );
  assert.ok(openBeforeReload !== undefined);
  const originalHarness = openBeforeReload;
  const sessionObjects = openBeforeReload.objects;
  assert.ok(sessionObjects !== undefined);
  const worker = await pluginFacet(join(pluginRoot, "roam"), "worker", context, { root });
  const harness = await testHarness(server, { plugins: [TEST_MODEL_PROVIDER] }, context);
  t.after(() => harness.close(context));

  /** @type {((next: Record<string, import("@earendil-works/pi-roam/v1/harness").Location>) => void) | undefined} */
  let setLocations;

  const stubHarness = defineFacet((h) => {
    h.serve(ThingHarnessParts, {
      compose: (table) => {
        const map = new Map();
        for (const entry of table) {
          for (const item of entry.value) {
            map.set(item.kind, { ...entry, value: item });
          }
        }
        return map;
      },
    });
    h.serve(HarnessPlugins, {
      compose: (table) =>
        new Map(
          table.flatMap((entry) => entry.value.map((value) => [value.name, { ...entry, value }])),
        ),
    });
    h.serve(SessionHarness, { compose: (table) => table[0]?.value });
    h.serve(MachineProcesses, {
      compose: (table) => table[0]?.value ?? { start: async () => assert.fail("no machine") },
    });
  });

  /** @type {{ id: string; cwd: string; argv: readonly string[]; exited: Promise<number>; disconnect: () => void }[]} */
  const starts = [];
  /** @type {string[]} */
  const remoteCloses = [];
  const openSessionFacet = defineFacet((h) => {
    contribute(h, "test.harness", (self) => {
      /** @type {Record<string, import("@earendil-works/pi-roam/v1/harness").Location>} */
      const initialLocations =
        initial === "local"
          ? {}
          : {
              1: { linux: remoteLocation, mac: remoteMacLocation, legacy: legacyMacLocation }[
                initial
              ],
            };
      const rawLocations = self.writable(initialLocations);
      const locations = self.derive([rawLocations], ([current]) => current);
      setLocations = (next) => {
        rawLocations.set(next);
      };
      /** @type {import("@earendil-works/pi-roam/v1/worker/harness").Deadline} */
      const initialDeadline = { wakeAt: undefined };
      const deadline = self.writable(initialDeadline);
      const active = self.writable(false);
      /** @type {import("@earendil-works/pi-roam/v1/worker/harness").OpenHarness} */
      const fakeOpen = {
        ...openBeforeReload,
        closing: false,
        deadline,
        active,
        objects: undefined,
        location: async (key, ctx) => {
          if (key === "2") {
            await waitOnProbe(state.inherited, ctx);
          }
          return (
            locations.value[key] ?? (key === "2" || key === "3" ? locations.value["1"] : undefined)
          );
        },
        locations,
        env: async (location, ctx) => {
          if (location.machine === localLocation.machine) {
            if (state.failLocalEnvLookup) {
              return;
            }
            return localEnv;
          }
          if (location.machine === unverifiedLocation.machine) {
            return;
          }
          if (location.machine === remoteMacLocation.machine) {
            await waitOnProbe(state.mac, ctx);
            return remoteMac;
          }
          if (location.machine === legacyMacLocation.machine) {
            return location.folder === movedMacLocation.folder ? movedMac : legacyMac;
          }
          if (location.machine === otherMacLocation.machine) {
            return otherMac;
          }
          if (location.machine === intelMacLocation.machine) {
            return intelMac;
          }
          if (state.linux !== undefined) {
            state.linux.started.resolve();
            // A stale environment lookup may ignore cancellation.
            await state.linux.release.promise;
          }
          return remoteEnv;
        },
        ready: async () => undefined,
        submit: async () => {
          throw new Error("unused in test");
        },
      };
      self.contribute(SessionHarness, fakeOpen);
      self.contribute(MachineProcesses, {
        async start(env, options) {
          if (env === legacyMac && state.oldFolderRemoved) {
            throw new Error("The old SSH working folder no longer exists.");
          }
          /** @type {PromiseWithResolvers<number>} */
          const exited = Promise.withResolvers();
          starts.push({
            id: env.id,
            cwd: env.cwd,
            argv: options.argv,
            exited: exited.promise,
            disconnect: () => exited.resolve(1),
          });
          const close = () => {
            remoteCloses.push(env.id);
            exited.resolve(0);
          };
          /** @param {unknown} frame */
          const emit = (frame) => options.onStdout(Buffer.from(`${JSON.stringify(frame)}\n`));
          emit({ jsonrpc: "2.0", method: "ready" });
          let recording = false;
          return {
            exited: exited.promise,
            closeStdin: close,
            close,
            write(data) {
              const request = /** @type {unknown} */ (JSON.parse(Buffer.from(data).toString()));
              assert.ok(isObject(request) && isObject(request["params"]));
              const expectedCwd = state.oldFolderRemoved ? movedMac.cwd : legacyMac.cwd;
              assert.equal(request["params"]["cwd"], expectedCwd);
              const tool = request["params"]["tool"];
              if (tool === "macuse_record_start") {
                recording = true;
              }
              emit({
                jsonrpc: "2.0",
                id: request["id"],
                result: {
                  content: [{ type: "text", text: `on ${env.id}` }],
                  isError: false,
                  details: { macuse: { tool } },
                  structuredContent: {
                    tool,
                    isError: false,
                    dispatched: true,
                    outcome: null,
                    error: null,
                    steps: [],
                    completedCount: null,
                    totalCount: null,
                    savedImage: null,
                    ...(tool === "macuse_list" ? { windows: [{ windowId: 42 }] } : {}),
                    ...(tool === "macuse_record_start" || tool === "macuse_record_status"
                      ? { active: recording }
                      : {}),
                    ...(tool === "macuse_observe"
                      ? { window: { windowId: 42 }, snapshotId: "old-snapshot" }
                      : {}),
                  },
                },
              });
            },
          };
        },
      });
    });
  });

  const base = [{ name: "pi.harness", facet: stubHarness }, worker];
  await harness.host.reload(base, context);
  const plugins = await harness.host.registry(HarnessPlugins, context);
  const offeredCount = () => plugins.value.get("fitchmultz.macuse.agent")?.value.tools?.length ?? 0;
  assert.equal(offeredCount(), 0, "no session harness can offer Macuse");
  await harness.host.reload([...base, { name: "test.session", facet: openSessionFacet }], context);
  assert.ok(setLocations);
  const changeLocations = setLocations;
  const part = (await harness.host.registry(ThingHarnessParts, context)).value.get(
    MacuseSettingsKind.name,
  )?.value.part;
  assert.ok(part);
  let settle = () => Promise.resolve();
  const settings = (enabled = true) => {
    const { ready } = part(enabled ? heldMacuse : [], sessionObjects);
    assert.ok(ready);
    settle = () => ready(context);
    return settle;
  };
  /** @param {Record<string, Location>} next */
  async function move(next) {
    changeLocations(next);
    await nextTick();
    await settle();
  }
  /** @type {Map<string, Record<string, unknown>>} */
  const docs = new Map();
  /** @param {string} tool @param {NodeExecutionEnv} env @param {string} [conversationId] @param {Record<string, unknown>} [args] */
  async function call(tool, env, conversationId = "1", args = {}) {
    return invokeTool(
      await getOfferedTool(harness, tool),
      env.cwd,
      env,
      { conversationId, docs },
      args,
    );
  }
  /** @param {import("../../roam/settings-contract.ts").MacuseToolName[]} disabled */
  async function setDisabled(disabled) {
    if (disabled.length > 0) {
      await waitForOfferedTools(
        heldHarness,
        (names) => names.length === MACUSE_TOOLS.length,
        "all settings enabled before hiding tools",
      );
    }
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit);
        await edit.configure({ disabled }, ctx);
      },
      context,
      { principal: by },
    );
    await waitForOfferedTools(
      heldHarness,
      (names) => names.length === MACUSE_TOOLS.length - disabled.length,
      "Macuse setting change received",
    );
    return settings();
  }
  /** @param {Record<string, Location>} next */
  async function replaceHarness(next) {
    const replacement = defineFacet((h) => {
      contribute(h, "test.harness.replacement", (self) => {
        const raw = self.writable(next);
        const locations = self.derive([raw], ([current]) => current);
        self.contribute(SessionHarness, {
          ...originalHarness,
          locations,
          location: async (key) => locations.value[key],
          env: async () => remoteMac,
        });
      });
    });
    await harness.host.reload([...base, { name: "test.session", facet: replacement }], context);
    await settle();
  }
  return {
    server,
    harness,
    state,
    spy,
    offeredCount,
    starts,
    remoteCloses,
    settings,
    setDisabled,
    changeLocations,
    move,
    replaceHarness,
    call,
    localEnv,
    localLocation,
    remoteEnv,
    remoteLocation,
    remoteMac,
    remoteMacLocation,
    legacyMac,
    legacyMacLocation,
    otherMac,
    otherMacLocation,
    movedMac,
    movedMacLocation,
    intelMac,
    intelMacLocation,
    unverifiedLocation,
  };
}
