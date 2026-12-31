import assert from "node:assert/strict";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT as context,
  contribute,
  defineFacet,
  idOf,
  sessionOf,
  sleep,
  until,
  withAbortSignal,
  withTicks,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  builtInPlugin,
  ids,
  owner,
  person,
  pluginFacet,
  PolicySnapshots,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  thingsStore,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { createRegistry, Harness, NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses } from "@earendil-works/pi-roam/v1/worker/environments";
import {
  HarnessPlugins,
  HeldThings,
  SessionHarness,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { MAX_TIMEOUT_MS } from "../../lib/request-budget.mjs";
import { tools as macuseTools } from "../../lib/tools.mjs";
import {
  applySettingsChange,
  DEFAULT_MACUSE_SETTINGS,
  editIdleTimeoutDraft,
  effectiveDisabledTools,
  formatIdleTimeoutInput,
  MACUSE_DIRECT_TOOLS,
  MACUSE_RECORDING_TOOLS,
  MACUSE_TOOLS,
  MacuseSettingsKind,
  MAX_IDLE_TIMEOUT_MS,
  modeToPermissionPrompts,
  normalizeDisabled,
  parseIdleTimeoutInput,
  permissionPromptsToMode,
  settleIdleTimeoutDraft,
  switched,
} from "../../roam/settings-contract.ts";

const REPO_ROOT = realpathSync(join(import.meta.dirname, "../.."));
const ENVIRONMENTS = builtInPlugin("environments");
const ROAM_TEST_TIMEOUT_MS = 60_000;

/**
 * @typedef {{
 *   readonly options: Array<Record<string, unknown>>;
 *   dispatched: number;
 *   stopped: number;
 *   readonly stopWaiters: Set<() => void>;
 *   stopGate?: Promise<void> | undefined;
 *   stopError?: Error | undefined;
 *   onStopStarted?: (() => void) | undefined;
 * }} SessionSpy
 */

/**
 * Stage a self-contained copy of the Roam plugin with a spy MacuseSession module so worker tests
 * observe exact runtime options and lifecycle teardown without touching live macOS apps.
 * @param {string} spyKeyName
 * @param {string} [root]
 */
function stagePluginWithSpy(spyKeyName, root = tmpdir()) {
  const dir = mkdtempSync(join(root, "macuse-roam-settings-"));
  for (const part of ["package.json", "roam", "lib", "skills"]) {
    cpSync(join(REPO_ROOT, part), join(dir, part), { recursive: true });
  }
  writeFileSync(
    join(dir, "lib", "macuse-session.mjs"),
    `const spy = globalThis[Symbol.for(${JSON.stringify(spyKeyName)})];
export class MacuseSession {
  constructor(options = {}) {
    spy.options.push({ ...options });
  }
  async callTool(tool) {
    spy.dispatched += 1;
    return {
      content: [{ type: "text", text: "ok" }],
      details: { macuse: { tool, apps: [], windows: [] } },
      structuredContent: {
        tool, isError: false, dispatched: true, outcome: null, error: null,
        steps: [], completedCount: null, totalCount: null, savedImage: null,
      },
      isError: false,
    };
  }
  async reset() {
    return {
      content: [{ type: "text", text: "ok" }],
      details: { macuse: { tool: "macuse_reset" } },
      structuredContent: {
        tool: "macuse_reset", isError: false, dispatched: true, outcome: null, error: null,
        steps: [], completedCount: null, totalCount: null, savedImage: null,
      },
      isError: false,
    };
  }
  async status() { return { native: { running: false, activeRequests: 0 } }; }
  async stop() {
    spy.onStopStarted?.();
    if (spy.stopGate !== undefined) {
      await spy.stopGate;
    }
    if (spy.stopError !== undefined) {
      throw spy.stopError;
    }
    spy.stopped += 1;
    for (const notify of spy.stopWaiters) {
      notify();
    }
  }
}
`,
  );
  return dir;
}

/** @param {import("@earendil-works/pi-roam/v1/testing").TestServer} server */
async function seededSettings(server) {
  return server.host.root(async (ctx) => {
    const seed = await ctx.get(OneThing, { kind: MacuseSettingsKind.name });
    const id = await until(seed.thing, (value) => value !== "", within("Macuse seed", ctx));
    const workspace = await (await ctx.get(Things, {})).pi({}, ctx);
    return { workspace, thing: ids.thing(id, MacuseSettingsKind) };
  }, context);
}

/**
 * @param {import("@earendil-works/pi-roam/v1/testing").TestHarness} harness
 * @param {(tools: readonly string[]) => boolean} predicate
 * @param {string} label
 */
async function waitForOfferedTools(harness, predicate, label) {
  const plugins = await harness.host.registry(HarnessPlugins, context);
  /** @param {typeof plugins.value} map */
  const toolNames = (map) => {
    const entry = map.get("fitchmultz.macuse.agent")?.value;
    if (entry === undefined || !isUnknownArray(entry.tools)) {
      return [];
    }
    return entry.tools.map((tool) => tool.name);
  };
  const finalMap = await until(plugins, (map) => predicate(toolNames(map)), within(label, context));
  return {
    tools: toolNames(finalMap),
    extension: finalMap.get("fitchmultz.macuse.agent")?.value,
  };
}

/** @returns {SessionSpy} */
function createSessionSpy() {
  return { options: [], dispatched: 0, stopped: 0, stopWaiters: new Set() };
}

/**
 * Wait directly on spy.stop() completions instead of polling an unrelated watchable.
 * @param {SessionSpy} spy
 * @param {number} expected
 * @param {string} label
 */
async function waitForStops(spy, expected, label) {
  if (spy.stopped >= expected) {
    return;
  }
  /** @type {PromiseWithResolvers<void>} */
  const done = Promise.withResolvers();
  const check = () => {
    if (spy.stopped >= expected) {
      done.resolve();
    }
  };
  spy.stopWaiters.add(check);
  try {
    await awaitWithContext(done.promise, within(label, context));
  } finally {
    spy.stopWaiters.delete(check);
  }
}

/** @param {unknown} fn @returns {fn is (...args: unknown[]) => unknown} */
function isCallable(fn) {
  return typeof fn === "function";
}

/**
 * @param {import("@earendil-works/pi-roam/v1/testing").TestHarness} harness
 * @param {string} toolName
 */
async function getOfferedTool(harness, toolName) {
  const plugins = await harness.host.registry(HarnessPlugins, context);
  const ext = plugins.value.get("fitchmultz.macuse.agent")?.value;
  assert.ok(ext !== undefined && isUnknownArray(ext.tools));
  const tool = ext.tools.find((candidate) => candidate.name === toolName);
  assert.ok(tool !== undefined);
  return tool;
}

/**
 * @param {object} tool
 * @param {string} cwd
 * @param {import("../../lib/durable/types.d.mts").DurableExecutionEnv} [env]
 * @param {{ conversationId?: string; docs?: Map<string, Record<string, unknown>> }} [identity]
 * @param {Record<string, unknown>} [args]
 */
async function invokeTool(
  tool,
  cwd,
  env = { id: "node:local", os: process.platform, arch: process.arch, cwd },
  { conversationId = "conv-settings", docs = new Map() } = {},
  args = {},
) {
  /** @type {unknown} */
  const execute = Reflect.get(tool, "execute");
  assert.ok(isCallable(execute));
  /** @param {unknown} token @param {unknown} id */
  const stateFor = (token, id) => {
    assert.ok(isObject(token) && isObject(token["definition"]));
    const { kind, initial } = token["definition"];
    const key = `${String(kind)}:${String(id)}`;
    let current = docs.get(key);
    if (current === undefined) {
      assert.ok(isCallable(initial));
      const value = initial();
      assert.ok(isObject(value));
      current = value;
      docs.set(key, current);
    }
    return current;
  };
  const raw = await execute(
    args,
    {
      conversationId,
      env,
      /** @param {unknown} _key @param {unknown} value */
      memo: async (_key, value) => value,
      /** @param {unknown} doc @param {unknown} id */
      snapshot: async (doc, id) => ({ ...stateFor(doc, id) }),
      /** @param {(tx: { doc: (doc: unknown, id: unknown) => Promise<Record<string, unknown>> }) => Promise<void>} fn */
      commit: async (fn) => {
        await fn({ doc: async (doc, id) => stateFor(doc, id) });
      },
    },
    context,
  );
  assert.ok(isObject(raw));
  return raw;
}

/**
 * @param {import("@earendil-works/pi-roam/v1/testing").TestHarness} harness
 * @param {string} toolName
 * @param {string} cwd
 */
async function executeOfferedTool(harness, toolName, cwd) {
  return invokeTool(await getOfferedTool(harness, toolName), cwd);
}

nodeTest(
  "Macuse Roam settings contract helpers stay aligned with tool inventory and UI state",
  { timeout: ROAM_TEST_TIMEOUT_MS },
  () => {
    assert.deepEqual(
      [...MACUSE_DIRECT_TOOLS, ...MACUSE_RECORDING_TOOLS],
      macuseTools.map((tool) => tool.name),
    );
    assert.equal(MacuseSettingsKind.name, "fitchmultz.macuse.settings");
    assert.equal(MacuseSettingsKind.info.interface?.name, AgentTools.name);
    assert.equal(MacuseSettingsKind.info.override, true);
    assert.equal(MacuseSettingsKind.info.seed?.name, "Macuse");

    assert.deepEqual(normalizeDisabled(["macuse_record_stop", "macuse_list", "macuse_list"]), [
      "macuse_list",
      "macuse_record_stop",
    ]);
    assert.deepEqual(effectiveDisabledTools(["macuse_record_stop"]), [
      "macuse_record_start",
      "macuse_record_stop",
    ]);
    assert.deepEqual(effectiveDisabledTools(["macuse_record_start"]), ["macuse_record_start"]);
    assert.deepEqual(switched([], "macuse_act", false), ["macuse_act"]);
    assert.deepEqual(switched(["macuse_act", "macuse_wait"], "macuse_act", true), ["macuse_wait"]);

    assert.deepEqual(parseIdleTimeoutInput(""), { ok: true, value: null });
    assert.deepEqual(parseIdleTimeoutInput("   "), { ok: true, value: null });
    assert.deepEqual(parseIdleTimeoutInput("0"), { ok: true, value: 0 });
    assert.deepEqual(parseIdleTimeoutInput("300000"), { ok: true, value: 300_000 });
    assert.equal(MAX_IDLE_TIMEOUT_MS, MAX_TIMEOUT_MS);
    assert.deepEqual(parseIdleTimeoutInput(String(MAX_IDLE_TIMEOUT_MS)), {
      ok: true,
      value: MAX_IDLE_TIMEOUT_MS,
    });
    for (const invalid of ["-1", "1.5", "abc", "100ms", String(MAX_IDLE_TIMEOUT_MS + 1)]) {
      assert.deepEqual(parseIdleTimeoutInput(invalid), { ok: false }, invalid);
    }
    assert.equal(formatIdleTimeoutInput(null), "");
    assert.equal(formatIdleTimeoutInput(0), "0");
    assert.equal(formatIdleTimeoutInput(45_000), "45000");

    assert.equal(permissionPromptsToMode(null), "default");
    assert.equal(permissionPromptsToMode(true), "on");
    assert.equal(permissionPromptsToMode(false), "off");
    assert.equal(modeToPermissionPrompts("default"), null);
    assert.equal(modeToPermissionPrompts("on"), true);
    assert.equal(modeToPermissionPrompts("off"), false);

    const toggled = applySettingsChange(DEFAULT_MACUSE_SETTINGS, {
      tool: "macuse_record_start",
      on: false,
    });
    assert.deepEqual(toggled.disabled, ["macuse_record_start"]);
    const updated = applySettingsChange(toggled, {
      idleTimeoutMs: 60_000,
      permissionPrompts: false,
    });
    assert.deepEqual(updated, {
      disabled: ["macuse_record_start"],
      idleTimeoutMs: 60_000,
      permissionPrompts: false,
    });
    /** @type {import("../../roam/settings-contract.ts").MacuseSettingsChange} */
    const explicitUndefined = { permissionPrompts: true };
    Reflect.set(explicitUndefined, "idleTimeoutMs", undefined);
    const preserved = applySettingsChange(updated, explicitUndefined);
    assert.deepEqual(preserved, {
      disabled: ["macuse_record_start"],
      idleTimeoutMs: 60_000,
      permissionPrompts: true,
    });
    const restored = applySettingsChange(updated, {
      idleTimeoutMs: null,
      permissionPrompts: null,
    });
    assert.deepEqual(restored, {
      disabled: ["macuse_record_start"],
      idleTimeoutMs: null,
      permissionPrompts: null,
    });

    // Clearing the idle timeout draft after save must not discard newer edits typed while in flight,
    // including typing the previous committed value back while a save is pending.
    assert.equal(editIdleTimeoutDraft("60000", "60000", false), undefined);
    assert.equal(editIdleTimeoutDraft("90000", "60000", false), "90000");
    assert.equal(editIdleTimeoutDraft("60000", "60000", true), "60000");
    assert.equal(settleIdleTimeoutDraft("60000", "60000"), undefined);
    assert.equal(settleIdleTimeoutDraft("90000", "60000"), "90000");
    assert.equal(settleIdleTimeoutDraft("60000", "90000"), "60000");
    assert.equal(settleIdleTimeoutDraft("", ""), undefined);
    assert.equal(settleIdleTimeoutDraft("15000", ""), "15000");
    assert.equal(settleIdleTimeoutDraft(undefined, "60000"), undefined);
  },
);

nodeTest("Roam worker exits cleanly on idle with Macuse location tracking active", async (t) => {
  const ctx = withAbortSignal(AbortSignal.timeout(25_000), context);
  const pluginRoot = stagePluginWithSpy("macuse.roam.worker.idle");
  t.after(() => rmSync(pluginRoot, { recursive: true, force: true }));
  const server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, ctx);
  t.after(() => server.close(context));
  const machine = await server.host.root(async (root) => {
    const device = await root.get(OneThing, { kind: ThisDevice.name });
    return ids.thing(await until(device.thing, (id) => id !== "", root), ThisDevice);
  }, ctx);
  const by = await owner(server, ctx);
  const store = await thingsStore(server.host, ctx);
  const session = sessionOf(
    await store.makeWorkspace(
      {
        kind: SessionWorkspace.name,
        workspace: store.pi,
        name: "Macuse idle worker",
        input: {
          model: null,
          location: { kind: "folder", location: { machine, folder: ids.folder(server.home) } },
        },
        by: { kind: "person", person: by.person },
      },
      ctx,
    ),
  );

  const control = await server.host.get(SessionControl, { session }, ctx);
  try {
    assert.equal((await control.answer({}, ctx)).state, "idle");
    assert.equal((await server.workers(ctx))[session]?.status, "running");
  } finally {
    control.release();
  }

  // The real runner removes a cleanly exited worker but retains a failed exit.
  for (;;) {
    const worker = (await server.workers(ctx))[session];
    if (worker === undefined) {
      break;
    }
    assert.notEqual(worker.status, "failed", JSON.stringify(worker));
    await sleep(50, ctx);
  }
  assert.deepEqual(server.errors, []);
});

nodeTest(
  "Roam server persists Macuse settings across restarts, enforces roles, and supports pi.json policy locks",
  { timeout: ROAM_TEST_TIMEOUT_MS },
  async (t) => {
    const spyKeyName = `macuse.roam.settings.server.${process.pid}.${Date.now()}`;
    const spy = createSessionSpy();
    Reflect.set(globalThis, Symbol.for(spyKeyName), spy);
    const pluginRoot = stagePluginWithSpy(spyKeyName);
    t.after(() => {
      Reflect.deleteProperty(globalThis, Symbol.for(spyKeyName));
      rmSync(pluginRoot, { recursive: true, force: true });
    });

    let server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
    t.after(async () => {
      await server.close(context);
    });

    const by = await owner(server, context);
    const seed = await seededSettings(server);

    // Owner (admin) reads defaults and mutates switches + behavioral knobs.
    await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(MacuseSettingsKind.contract, seed);
        assert.equal(ref.name.value, "Macuse");
        const edit = withTicks(ref, "edit");
        assert.ok(edit !== undefined);
        assert.deepEqual(edit.disabled.value, []);
        assert.equal(edit.idleTimeoutMs.value, null);
        assert.equal(edit.permissionPrompts.value, null);

        const afterOff = await edit.switchTool({ tool: "macuse_record_start", on: false }, ctx);
        assert.deepEqual(afterOff, ["macuse_record_start"]);
        await edit.configure({ idleTimeoutMs: 60_000, permissionPrompts: false }, ctx);
      },
      withAbortSignal(AbortSignal.timeout(15_000), context),
      { principal: by },
    );

    // Viewer can read but does not receive edit ticks.
    const viewerPrincipal = await person(server, { name: "Viewer" }, context);
    await server.host.root(
      async (ctx) => {
        const share = withTicks(await ctx.get(Workspace, { workspace: seed.workspace }), "share");
        assert.ok(share !== undefined);
        await share.setRole(
          {
            thing: seed.thing,
            party: { kind: "person", person: viewerPrincipal.person },
            role: "viewer",
          },
          ctx,
        );
      },
      context,
      { principal: by },
    );
    await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(MacuseSettingsKind.contract, seed);
        assert.equal(withTicks(ref, "edit"), undefined);
        const read = withTicks(ref, "read");
        assert.ok(read !== undefined);
        assert.deepEqual(read.disabled.value, ["macuse_record_start"]);
        assert.equal(read.idleTimeoutMs.value, 60_000);
        assert.equal(read.permissionPrompts.value, false);
      },
      context,
      { principal: viewerPrincipal },
    );

    // Persisted settings survive a full server restart, and resetting back to null works.
    server = await server.restart(context);
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        assert.deepEqual(edit.disabled.value, ["macuse_record_start"]);
        assert.equal(edit.idleTimeoutMs.value, 60_000);
        assert.equal(edit.permissionPrompts.value, false);
        await edit.configure({ idleTimeoutMs: null, permissionPrompts: null }, ctx);
      },
      context,
      { principal: by },
    );

    // pi.json policy pushes normalized disabled list + values and locks edits at commit.
    const policyValue = {
      disabled: ["macuse_record_stop", "macuse_list", "macuse_list"],
      idleTimeoutMs: 45_000,
      permissionPrompts: false,
    };
    const writePolicy = (/** @type {boolean} */ lock) => {
      const kinds = { [MacuseSettingsKind.name]: { value: policyValue, lock } };
      writeFileSync(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), { mode: 0o600 });
    };

    writePolicy(false);
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        await until(
          edit.idleTimeoutMs,
          (value) => value === 45_000,
          within("unlocked Macuse policy", ctx),
        );
        assert.deepEqual(edit.disabled.value, ["macuse_list", "macuse_record_stop"]);
        assert.equal(edit.permissionPrompts.value, false);
      },
      context,
      { principal: by },
    );

    writePolicy(true);
    await until(
      await server.host.registry(PolicySnapshots, context),
      (now) => now?.locked.has(MacuseSettingsKind.name) === true,
      within("locked Macuse policy", context),
    );
    await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(MacuseSettingsKind.contract, seed);
        assert.equal(withTicks(ref, "edit"), undefined);
        const read = withTicks(ref, "read");
        assert.ok(read !== undefined);
        assert.deepEqual(read.disabled.value, ["macuse_list", "macuse_record_stop"]);
        assert.equal(read.idleTimeoutMs.value, 45_000);
        assert.equal(read.permissionPrompts.value, false);
      },
      context,
      { principal: by },
    );
    await server.host.root(async (ctx) => {
      const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
      assert.ok(edit !== undefined);
      await assert.rejects(edit.configure({ idleTimeoutMs: 1000 }, ctx), { code: "forbidden" });
      await assert.rejects(edit.switchTool({ tool: "macuse_list", on: true }, ctx), {
        code: "forbidden",
      });
    }, context);
    assert.deepEqual(server.errors, []);
  },
);

nodeTest(
  "Roam worker filters tools, applies idleTimeoutMs and permissionPrompts, honors overrides, and hides cleanly",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const spyKeyName = `macuse.roam.settings.worker.${process.pid}.${Date.now()}`;
    const spy = createSessionSpy();
    const stopCount = () => spy.stopped;
    const dispatchCount = () => spy.dispatched;
    Reflect.set(globalThis, Symbol.for(spyKeyName), spy);
    const pluginRoot = stagePluginWithSpy(spyKeyName);
    t.after(() => {
      Reflect.deleteProperty(globalThis, Symbol.for(spyKeyName));
      rmSync(pluginRoot, { recursive: true, force: true });
    });

    const server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
    t.after(() => server.close(context));
    const harness = await testHarness(
      server,
      { plugins: [pluginRoot, TEST_MODEL_PROVIDER, ENVIRONMENTS] },
      context,
    );
    t.after(() => harness.close(context));

    const by = await owner(server, context);
    const seed = await seededSettings(server);
    await harness.held(
      seed.thing,
      (held) => held.granted.has("read"),
      within("seeded Macuse settings", context),
    );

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
    assert.equal(stopCount(), 0);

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
      assert.equal(dispatchCount(), 1);
      midStopCall = invokeTool(capturedListTool, server.home);
      await nextTick();
      // While stopAll() is still running, neither a new dispatch nor a new session has occurred.
      assert.equal(dispatchCount(), 1);
      assert.equal(spy.options.length, 1);
    } finally {
      spy.onStopStarted = undefined;
      spy.stopGate = undefined;
      stopGate.resolve();
    }
    const secondResult = await midStopCall;
    assert.equal(secondResult["isError"], false);
    assert.equal(stopCount(), 1);
    assert.equal(dispatchCount(), 2);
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
    const stopsBeforeHide = stopCount();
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
    await waitForStops(spy, stopsBeforeHide + 1, "stopped session after hide");
    assert.ok(stopCount() > stopsBeforeHide);

    // Sanity check: idOf narrows MacuseSettingsKind cleanly.
    assert.equal(
      idOf(MacuseSettingsKind, {
        thing: seed.thing,
        kind: MacuseSettingsKind.name,
        implements: AgentTools.name,
      }),
      seed.thing,
    );
  },
);

nodeTest(
  "Roam worker unloading mid-stop rejects queued tool calls without resurrecting a session",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const spyKeyName = `macuse.roam.settings.unload.${process.pid}.${Date.now()}`;
    const spy = createSessionSpy();
    const stopCount = () => spy.stopped;
    const dispatchCount = () => spy.dispatched;
    Reflect.set(globalThis, Symbol.for(spyKeyName), spy);
    const pluginRoot = stagePluginWithSpy(spyKeyName);
    t.after(() => {
      Reflect.deleteProperty(globalThis, Symbol.for(spyKeyName));
      rmSync(pluginRoot, { recursive: true, force: true });
    });

    const server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
    t.after(() => server.close(context));
    const harness = await testHarness(
      server,
      { plugins: [pluginRoot, TEST_MODEL_PROVIDER, ENVIRONMENTS] },
      context,
    );
    t.after(() => harness.close(context));

    const by = await owner(server, context);
    const seed = await seededSettings(server);
    await harness.held(
      seed.thing,
      (held) => held.granted.has("read"),
      within("initial Macuse seed held", context),
    );
    await waitForOfferedTools(
      harness,
      (names) => names.length === MACUSE_TOOLS.length,
      "all Macuse tools",
    );

    const capturedListTool = await getOfferedTool(harness, "macuse_list");
    const firstResult = await invokeTool(capturedListTool, server.home);
    assert.equal(firstResult["isError"], false);
    assert.equal(dispatchCount(), 1);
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
      assert.equal(dispatchCount(), 1);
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
    assert.equal(dispatchCount(), 1);
    assert.equal(spy.options.length, 1);
    assert.equal(stopCount(), 1);
  },
);

nodeTest(
  "Roam worker disables macuse_record_start with macuse_record_stop, tears down active sessions, and surfaces failed stopAll",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    const spyKeyName = `macuse.roam.settings.stopfail.${process.pid}.${Date.now()}`;
    const spy = createSessionSpy();
    const stopCount = () => spy.stopped;
    const dispatchCount = () => spy.dispatched;
    Reflect.set(globalThis, Symbol.for(spyKeyName), spy);
    const pluginRoot = stagePluginWithSpy(spyKeyName);
    t.after(() => {
      Reflect.deleteProperty(globalThis, Symbol.for(spyKeyName));
      rmSync(pluginRoot, { recursive: true, force: true });
    });

    const server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
    t.after(() => server.close(context));
    const harness = await testHarness(
      server,
      { plugins: [pluginRoot, TEST_MODEL_PROVIDER, ENVIRONMENTS] },
      context,
    );
    t.after(() => harness.close(context));

    const by = await owner(server, context);
    const seed = await seededSettings(server);
    await harness.held(
      seed.thing,
      (held) => held.granted.has("read"),
      within("initial Macuse seed held", context),
    );
    await waitForOfferedTools(
      harness,
      (names) => names.length === MACUSE_TOOLS.length,
      "all Macuse tools",
    );

    // 1. Start a session, capture macuse_record_start, then disable ONLY macuse_record_stop.
    const capturedRecordStart = await getOfferedTool(harness, "macuse_record_start");
    const initialList = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(initialList["isError"], false);
    assert.equal(dispatchCount(), 1);
    assert.equal(stopCount(), 0);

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
    assert.equal(dispatchCount(), 1);

    // 2. Start a fresh session, hold the first stopAll() open with a failure, and queue a second
    //    runtime change while the first teardown is still pending. The second empty stopAll() must
    //    not swallow the first teardown's rejection.
    const secondList = await executeOfferedTool(harness, "macuse_list", server.home);
    assert.equal(secondList["isError"], false);
    assert.equal(dispatchCount(), 2);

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
    assert.equal(dispatchCount(), 2);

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
    assert.equal(dispatchCount(), 3);
    assert.equal(spy.options.at(-1)?.["idleTimeoutMs"], 60_000);
  },
);

nodeTest(
  "Roam worker routes Macuse to local and remote Apple Silicon and hides it on incompatible hosts",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
    timeout: ROAM_TEST_TIMEOUT_MS,
  },
  async (t) => {
    /** @type {import("@earendil-works/pi-roam/v1/harness").Location} */
    const remoteLocation = {
      machine: ids.thing("linux-box", Machine),
      folder: ids.folder("/workspace"),
    };
    /** @type {import("@earendil-works/pi-roam/v1/harness").Location} */
    const unverifiedLocation = {
      machine: ids.thing("unverified-remote", Machine),
      folder: ids.folder("/workspace"),
    };
    /** @type {import("@earendil-works/pi-roam/v1/harness").Location} */
    const localLocation = {
      machine: ids.thing("local-mac", Machine),
      folder: ids.folder("/workspace"),
    };
    /** @type {import("@earendil-works/pi-roam/v1/harness").Location} */
    const remoteMacLocation = {
      machine: ids.thing("remote-mac", Machine),
      folder: ids.folder("/workspace"),
    };
    /** @type {import("@earendil-works/pi-roam/v1/harness").Location} */
    const legacyMacLocation = {
      machine: ids.thing("legacy-remote-mac", Machine),
      folder: ids.folder("/workspace"),
    };
    const otherMacLocation = {
      ...legacyMacLocation,
      machine: ids.thing("another-remote-mac", Machine),
    };
    const movedMacLocation = { ...legacyMacLocation, folder: ids.folder("/new-folder") };
    /** @type {import("@earendil-works/pi-roam/v1/harness").Location} */
    const intelMacLocation = {
      machine: ids.thing("intel-remote-mac", Machine),
      folder: ids.folder("/workspace"),
    };
    let failLocalEnvLookup = false;
    let metadataProbes = 0;
    let unameProbes = 0;
    let otherProbes = 0;
    let oldFolderRemoved = false;
    /** @typedef {{ started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; signal?: AbortSignal | undefined }} ProbeGate */
    /** @type {ProbeGate | undefined} */
    let remoteMacProbe;
    /** @type {ProbeGate | undefined} */
    let legacyMacProbe;
    /** @type {ProbeGate | undefined} */
    let otherMacRetry;
    /** @type {ProbeGate | undefined} */
    let inheritedLocationLookup;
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
        metadataProbes += 1;
        throw new Error("known architecture must not be probed");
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
        unameProbes += 1;
        assert.deepEqual(command, ["/usr/bin/uname", "-sm"]);
        await waitOnProbe(legacyMacProbe, ctx);
        options?.onOutput?.("Darwin ", ctx, { stream: "stdout" });
        options?.onOutput?.("arm64\n", ctx, { stream: "stdout" });
        return { ok: true, value: { exitCode: 0 } };
      },
    });
    const otherMac = Object.assign(new NodeExecutionEnv({ cwd: otherMacLocation.folder }), {
      id: legacyMac.id,
      /** @type {import("@earendil-works/pi-roam/v1/worker").ExecutionEnv["exec"]} */
      async exec(command, options, ctx) {
        otherProbes += 1;
        if (otherProbes === 1) {
          return { ok: false, error: new ExecutionError("timeout", "cold pi-env startup") };
        }
        await waitOnProbe(otherMacRetry, ctx);
        return legacyMac.exec(command, options, ctx);
      },
    });
    const movedMac = Object.assign(new NodeExecutionEnv({ cwd: movedMacLocation.folder }), {
      id: legacyMac.id,
      exec: legacyMac.exec,
    });
    const durable = await Harness.open(
      new MemoryStorage(),
      {
        registry: createRegistry(),
        models: () => {
          throw new Error("unused in test");
        },
      },
      context,
    );
    t.after(() => durable.close(context));

    const spyKeyName = `macuse.roam.settings.host.${process.pid}.${Date.now()}`;
    const spy = createSessionSpy();
    Reflect.set(globalThis, Symbol.for(spyKeyName), spy);
    const root = mkdtempSync(join(tmpdir(), "macuse-roam-worker-"));
    t.after(() => {
      Reflect.deleteProperty(globalThis, Symbol.for(spyKeyName));
      rmSync(root, { recursive: true, force: true });
    });
    const pluginRoot = stagePluginWithSpy(spyKeyName, root);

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
    const sessionObjects = openBeforeReload.objects;
    assert.ok(sessionObjects !== undefined);
    const worker = await pluginFacet(join(pluginRoot, "roam"), "worker", context, { root });
    const harness = await testHarness(server, { plugins: [TEST_MODEL_PROVIDER] }, context);
    t.after(() => harness.close(context));

    /** @type {((next: Record<string, import("@earendil-works/pi-roam/v1/harness").Location>) => void) | undefined} */
    let setLocations;

    /** @type {PromiseWithResolvers<void> | undefined} */
    let remoteProbeGate = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const remoteProbeStarted = Promise.withResolvers();
    t.after(() => {
      remoteProbeGate?.resolve();
    });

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
        const initialLocations = { 1: remoteLocation };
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
          durable,
          closing: false,
          deadline,
          active,
          objects: undefined,
          location: async (key, ctx) => {
            if (key === "2") {
              await waitOnProbe(inheritedLocationLookup, ctx);
            }
            return (
              locations.value[key] ??
              (key === "2" || key === "3" ? locations.value["1"] : undefined)
            );
          },
          locations,
          env: async (location, ctx) => {
            if (location.machine === localLocation.machine) {
              if (failLocalEnvLookup) {
                return;
              }
              return localEnv;
            }
            if (location.machine === unverifiedLocation.machine) {
              return;
            }
            if (location.machine === remoteMacLocation.machine) {
              await waitOnProbe(remoteMacProbe, ctx);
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
            remoteProbeStarted.resolve();
            if (remoteProbeGate !== undefined) {
              await remoteProbeGate.promise;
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
            if (env === legacyMac && oldFolderRemoved) {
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
                const expectedCwd = oldFolderRemoved ? movedMac.cwd : legacyMac.cwd;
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

    await harness.host.reload([{ name: "pi.harness", facet: stubHarness }, worker], context);
    const plugins = await harness.host.registry(HarnessPlugins, context);
    const offeredCount = () =>
      plugins.value.get("fitchmultz.macuse.agent")?.value.tools?.length ?? 0;

    // 0. Before SessionHarness arrives, initial contribution is empty (0 tools, 0 sections).
    assert.equal(offeredCount(), 0);
    assert.deepEqual(plugins.value.get("fitchmultz.macuse.agent")?.value.sections ?? [], []);

    // 1. Once SessionHarness opens on remote Linux, tools remain withheld while probing and
    //    thingHarness.ready() stays pending until the active location's probe settles.
    await harness.host.reload(
      [
        { name: "pi.harness", facet: stubHarness },
        { name: "test.session", facet: openSessionFacet },
        worker,
      ],
      context,
    );
    const partsReg = await harness.host.registry(ThingHarnessParts, context);
    const macusePart = partsReg.value.get(MacuseSettingsKind.name)?.value.part;
    assert.ok(macusePart !== undefined);
    await t.test("unreadable settings settle empty without starting a remote probe", async () => {
      assert.equal(
        await Promise.race([remoteProbeStarted.promise.then(() => true), nextTick(false)]),
        false,
        "no host lookup should run without enabled tools",
      );
      const ready = macusePart([], sessionObjects).ready;
      assert.ok(ready);
      await ready(context);
      assert.equal(offeredCount(), 0);
    });
    const partResult = macusePart(heldMacuse, sessionObjects);
    await awaitWithContext(remoteProbeStarted.promise, within("enabled remote probe", context));
    await until(
      plugins,
      (map) => (map.get("fitchmultz.macuse.agent")?.value.tools?.length ?? -1) === 0,
      within("Macuse withheld while probing remote host", context),
    );
    assert.equal(offeredCount(), 0);
    assert.deepEqual(plugins.value.get("fitchmultz.macuse.agent")?.value.sections ?? [], []);
    let readySettled = false;
    const readyFn = partResult.ready;
    assert.ok(readyFn !== undefined);
    const readyPromise = (async () => {
      await readyFn(context);
      readySettled = true;
    })();
    await nextTick();
    assert.equal(readySettled, false);

    // 2. Switching to local Apple Silicon WHILE the remote Linux probe is still pending settles
    //    ready() and restores all Macuse tools; when the stale remote probe later settles, it must
    //    NOT hide them again.
    assert.ok(setLocations !== undefined);
    setLocations({ 1: localLocation });
    await awaitWithContext(readyPromise, within("ready settles after local probe", context));
    assert.equal(readySettled, true);
    assert.equal(offeredCount(), MACUSE_TOOLS.length);

    const staleGate = remoteProbeGate;
    remoteProbeGate = undefined;
    staleGate.resolve();
    await nextTick();
    assert.equal(offeredCount(), MACUSE_TOOLS.length);
    const capturedLocalTool = await getOfferedTool(harness, "macuse_list");

    // 3. Transient env failure on the SAME verified local Mac preserves compatibility,
    //    while switching to an unverified remote machine whose env returns undefined hides tools.
    failLocalEnvLookup = true;
    setLocations({ 1: { ...localLocation, folder: ids.folder("/workspace/sub") } });
    await nextTick();
    assert.equal(offeredCount(), MACUSE_TOOLS.length);
    failLocalEnvLookup = false;

    setLocations({ 1: unverifiedLocation });
    await until(
      plugins,
      (map) => (map.get("fitchmultz.macuse.agent")?.value.tools?.length ?? -1) === 0,
      within("Macuse hidden on unverified machine with transient env failure", context),
    );
    assert.equal(offeredCount(), 0);

    // 4. Switching back to remote Linux withdraws all Macuse tools and refuses a captured tool
    //    handle with the host-incompatibility error (never claiming "disabled in settings").
    setLocations({ 1: remoteLocation });
    await until(
      plugins,
      (map) => (map.get("fitchmultz.macuse.agent")?.value.tools?.length ?? -1) === 0,
      within("Macuse withdrawn again on remote Linux host", context),
    );
    assert.equal(offeredCount(), 0);
    await assert.rejects(
      invokeTool(capturedLocalTool, server.home),
      /available only when the session runs on an Apple Silicon Mac/u,
    );

    /** @type {Map<string, Record<string, unknown>>} */
    const docs = new Map();
    const primary = { conversationId: "1", docs };
    const changeLocations = setLocations;
    const published = () => plugins.value.get("fitchmultz.macuse.agent")?.value;
    /**
     * @param {Record<string, import("@earendil-works/pi-roam/v1/harness").Location>} next
     * @param {string} label
     */
    const move = async (next, label) => {
      const prior = published();
      changeLocations(next);
      await until(
        plugins,
        (map) => map.get("fitchmultz.macuse.agent")?.value !== prior,
        within(label, context),
      );
      await readyFn(context);
    };
    await t.test(
      "assigning a remote Mac stops the default local session before the remote probe settles",
      async () => {
        changeLocations({});
        await waitForOfferedTools(
          harness,
          (names) => names.length === MACUSE_TOOLS.length,
          "default local Mac",
        );
        const localList = await getOfferedTool(harness, "macuse_list");
        const localResult = await invokeTool(localList, localEnv.cwd, localEnv, primary);
        assert.equal(localResult["isError"], false);
        assert.equal(spy.dispatched, 1);
        assert.equal(spy.stopped, 0);

        const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
        remoteMacProbe = gate;
        try {
          changeLocations({ 1: remoteMacLocation });
          await awaitWithContext(
            gate.started.promise,
            within("first remote probe started", context),
          );
          await nextTick();
          assert.equal(spy.stopped, 1, "the default session must stop without another tool call");
        } finally {
          remoteMacProbe = undefined;
          gate.release.resolve(undefined);
        }
      },
    );
    await readyFn(context);

    await t.test("successful settings teardown clears a failed scoped stop", async () => {
      await move({}, "back on the default local Mac");
      const localList = await getOfferedTool(harness, "macuse_list");
      assert.equal(
        (await invokeTool(localList, localEnv.cwd, localEnv, primary))["isError"],
        false,
      );
      const stopStarted = Promise.withResolvers();
      spy.onStopStarted = () => stopStarted.resolve(undefined);
      spy.stopError = new Error("scoped helper teardown failed");
      try {
        await move({ 1: remoteMacLocation }, "assigned to remote Mac");
        await awaitWithContext(stopStarted.promise, within("scoped stop attempted", context));
      } finally {
        delete spy.onStopStarted;
        delete spy.stopError;
      }
      await macusePart([], sessionObjects).ready?.(context);
      await macusePart(heldMacuse, sessionObjects).ready?.(context);
      await move({}, "local Mac after successful settings teardown");
      assert.equal(
        (
          await invokeTool(
            await getOfferedTool(harness, "macuse_list"),
            localEnv.cwd,
            localEnv,
            primary,
          )
        )["isError"],
        false,
      );
      await move({ 1: remoteMacLocation }, "remote Mac after settings restore");
    });

    // A remote Mac gets all tools and the settings from the real Macuse thing.
    await waitForOfferedTools(
      harness,
      (names) => names.length === MACUSE_TOOLS.length,
      "remote Mac",
    );
    const remoteList = await getOfferedTool(harness, "macuse_list");
    const remoteResult = await invokeTool(remoteList, remoteMac.cwd, remoteMac, primary);
    assert.equal(remoteResult["isError"], false, JSON.stringify(remoteResult["structuredOutput"]));
    assert.deepEqual(remoteResult["output"], [{ type: "text", text: "on ssh:mac" }]);
    const started = starts[0];
    assert.ok(started);
    assert.equal(started.id, remoteMac.id);
    assert.equal(started.argv[0], "node");
    assert.equal(started.argv.at(-1), '{"idleTimeoutMs":42000,"promptOnFirstUse":false}');
    assert.equal(metadataProbes, 0);

    await t.test(
      "adding and removing another conversation leaves the first bridge running",
      async () => {
        const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
        legacyMacProbe = gate;
        try {
          changeLocations({ 1: remoteMacLocation, 2: legacyMacLocation });
          await awaitWithContext(
            gate.started.promise,
            within("second remote probe started", context),
          );
          assert.equal(
            await Promise.race([readyFn(context).then(() => true), nextTick(false)]),
            true,
            "the first verified Mac must not wait for the second probe",
          );
          const duringProbe = await awaitWithContext(
            invokeTool(remoteList, remoteMac.cwd, remoteMac, primary),
            within("first Mac answers while the second Mac is still being verified", context),
          );
          assert.deepEqual(duringProbe["output"], remoteResult["output"]);
          assert.deepEqual(remoteCloses, []);
          assert.equal(starts.length, 1);
        } finally {
          legacyMacProbe = undefined;
          gate.release.resolve(undefined);
        }
        await until(
          plugins,
          (map) =>
            map
              .get("fitchmultz.macuse.agent")
              ?.value.tools?.some((tool) => tool.name === "macuse_list" && tool !== remoteList) ===
            true,
          within("second Mac verified", context),
        );
        const secondList = await getOfferedTool(harness, "macuse_list");
        const legacyResult = await invokeTool(secondList, legacyMac.cwd, legacyMac, {
          conversationId: "2",
          docs,
        });
        assert.deepEqual(legacyResult["output"], [{ type: "text", text: "on ssh:legacy-mac" }]);
        assert.deepEqual(remoteCloses, [], "adding a location must not disconnect the first Mac");
        const second = starts[1];
        assert.ok(second);

        changeLocations({ 1: remoteMacLocation });
        await awaitWithContext(
          second.exited,
          within("removed conversation bridge closed", context),
        );
        await readyFn(context);
        assert.deepEqual(remoteCloses, [legacyMac.id]);
        const again = await invokeTool(remoteList, remoteMac.cwd, remoteMac, primary);
        assert.deepEqual(again["output"], remoteResult["output"]);
        assert.deepEqual(
          starts.map(({ id }) => id),
          [remoteMac.id, legacyMac.id],
        );
      },
    );

    await t.test(
      "Macuse only dispatches to the supported Mac in a mixed-host session",
      async () => {
        changeLocations({ 1: remoteMacLocation, 2: remoteLocation, 3: intelMacLocation });
        await readyFn(context);
        const list = await getOfferedTool(harness, "macuse_list");
        const unavailable = /available only when the session runs on an Apple Silicon Mac/u;
        await assert.rejects(
          invokeTool(list, remoteEnv.cwd, remoteEnv, { conversationId: "2", docs }),
          unavailable,
        );
        await assert.rejects(
          invokeTool(list, intelMac.cwd, intelMac, { conversationId: "3", docs }),
          unavailable,
        );
        const again = await invokeTool(list, remoteMac.cwd, remoteMac, primary);
        assert.deepEqual(again["output"], remoteResult["output"]);
        assert.deepEqual(remoteCloses, [legacyMac.id]);
        assert.deepEqual(
          starts.map(({ id }) => id),
          [remoteMac.id, legacyMac.id],
        );
      },
    );

    // Switching the last supported conversation away disconnects its bridge and hides the tools.
    setLocations({ 1: intelMacLocation });
    await waitForOfferedTools(harness, (names) => names.length === 0, "Intel Mac is incompatible");
    await awaitWithContext(started.exited, within("remote bridge closed on switch", context));
    assert.deepEqual(remoteCloses, [legacyMac.id, remoteMac.id]);
    assert.equal(metadataProbes, 0);

    // Official Roam 1.12 environments omit os/arch; uname still recognizes a remote Mac.
    setLocations({ 1: legacyMacLocation });
    await waitForOfferedTools(
      harness,
      (names) => names.length === MACUSE_TOOLS.length,
      "legacy remote Mac",
    );
    assert.equal(unameProbes, 2);

    await t.test("disabling all tools cancels SSH probing until re-enabled", async () => {
      /** @param {import("../../roam/settings-contract.ts").MacuseToolName[]} disabled */
      const applyDisabled = async (disabled) => {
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
          "Macuse disabled-tool settings received",
        );
        const ready = macusePart(heldMacuse, sessionObjects).ready;
        assert.ok(ready);
        return ready;
      };
      /** @type {ProbeGate} */
      const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      legacyMacProbe = gate;
      try {
        await waitForOfferedTools(
          heldHarness,
          (names) => names.length === MACUSE_TOOLS.length,
          "initial Macuse tools before disabling",
        );
        changeLocations({ 1: legacyMacLocation, 2: remoteMacLocation });
        await awaitWithContext(gate.started.promise, within("SSH uname started", context));
        const disabledReady = await applyDisabled([...MACUSE_TOOLS]);
        assert.equal(gate.signal?.aborted, true, "disabling tools must cancel in-flight uname");
        await disabledReady(context);
        assert.equal(offeredCount(), 0);

        const before = unameProbes;
        changeLocations({ 1: movedMacLocation });
        await nextTick();
        assert.equal(unameProbes, before, "location changes must not probe while disabled");
        changeLocations({ 1: intelMacLocation });
        const enabledReady = await applyDisabled([]);
        await enabledReady(context);
        assert.equal(unameProbes, before, "re-enable must probe the current Intel location");
        assert.equal(offeredCount(), 0);
      } finally {
        legacyMacProbe = undefined;
        gate.release.resolve();
        await applyDisabled([]);
        changeLocations({ 1: legacyMacLocation });
        await waitForOfferedTools(
          harness,
          (names) => names.length === MACUSE_TOOLS.length,
          "legacy Mac after settings restore",
        );
      }
    });

    const legacyResult = await invokeTool(remoteList, legacyMac.cwd, legacyMac, primary);
    assert.equal(legacyResult["isError"], false);
    assert.deepEqual(legacyResult["output"], [{ type: "text", text: "on ssh:legacy-mac" }]);
    const legacyBridge = starts.at(-1);
    assert.ok(legacyBridge);

    await t.test(
      "an unknown machine cannot borrow verification even with the same env ID",
      async () => {
        const second = { conversationId: "2", docs };
        const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
        otherMacRetry = gate;
        const before = starts.length;
        try {
          await move(
            { 1: legacyMacLocation, 2: otherMacLocation },
            "initial probe was inconclusive",
          );
          await assert.rejects(
            invokeTool(remoteList, otherMac.cwd, otherMac, second),
            /available only when the session runs on an Apple Silicon Mac/u,
          );
          assert.equal(starts.length, before);
          await awaitWithContext(
            gate.started.promise,
            within("automatic retry of the cold SSH probe", context),
          );
        } finally {
          otherMacRetry = undefined;
          gate.release.resolve(undefined);
        }
        await nextTick();
        assert.equal(
          (await invokeTool(remoteList, otherMac.cwd, otherMac, second))["isError"],
          false,
        );
        assert.equal(otherProbes, 2);
        const opened = starts.at(-1);
        assert.ok(opened);
        await move({ 1: legacyMacLocation }, "remove the newly verified machine");
        await awaitWithContext(opened.exited, within("second machine closes on removal", context));
      },
    );

    await t.test("an inherited target bound during location lookup keeps its bridge", async () => {
      const second = { conversationId: "2", docs };
      const third = { conversationId: "3", docs };
      assert.equal(
        (await invokeTool(remoteList, legacyMac.cwd, legacyMac, second))["isError"],
        false,
      );
      const existing = starts.at(-1);
      assert.ok(existing);
      const before = remoteCloses.length;
      const gate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
      inheritedLocationLookup = gate;
      const changing = move(
        { 1: legacyMacLocation, 4: remoteLocation },
        "inherited locations reconciled",
      );
      const ready = gate.started.promise.then(() => readyFn(context));
      try {
        await awaitWithContext(
          gate.started.promise,
          within("existing inherited lookup started", context),
        );
        assert.equal(
          await Promise.race([ready.then(() => true), nextTick(false)]),
          false,
          "readiness must wait for the inherited location lookup",
        );
        assert.equal(
          (await invokeTool(remoteList, legacyMac.cwd, legacyMac, third))["isError"],
          false,
        );
      } finally {
        inheritedLocationLookup = undefined;
        gate.release.resolve(undefined);
        await changing;
        await ready;
      }
      const fresh = starts.at(-1);
      assert.ok(fresh !== undefined && fresh !== existing);
      assert.equal(remoteCloses.length, before);
      assert.equal(
        (await invokeTool(remoteList, legacyMac.cwd, legacyMac, third))["isError"],
        false,
      );
      assert.equal(starts.at(-1), fresh);
      await move(
        { 1: legacyMacLocation, 2: remoteLocation, 3: intelMacLocation },
        "move both inherited conversations away",
      );
      await awaitWithContext(
        Promise.all([existing.exited, fresh.exited]),
        within("moved bridges closed", context),
      );
    });

    await t.test("bridge loss ends recording and expires snapshots before relaunch", async () => {
      const before = starts.length;
      await move({ 1: movedMacLocation }, "same Mac with a new working folder");
      oldFolderRemoved = true;
      assert.equal(
        (await invokeTool(remoteList, movedMac.cwd, movedMac, primary))["isError"],
        false,
      );
      assert.equal(starts.length, before, "a folder move alone must keep the bridge alive");
      const recordStart = await getOfferedTool(harness, "macuse_record_start");
      const recordStatus = await getOfferedTool(harness, "macuse_record_status");
      const recording = await invokeTool(recordStart, movedMac.cwd, movedMac, primary);
      assert.ok(isObject(recording["structuredOutput"]));
      assert.equal(recording["structuredOutput"]["active"], true);
      const observe = await getOfferedTool(harness, "macuse_observe");
      const observation = await invokeTool(observe, movedMac.cwd, movedMac, primary, {
        windowId: 42,
      });
      assert.ok(isObject(observation["structuredOutput"]));
      assert.equal(observation["structuredOutput"]["snapshotId"], "old-snapshot");
      legacyBridge.disconnect();
      await nextTick();
      const stopped = await invokeTool(recordStatus, movedMac.cwd, movedMac, primary);
      assert.ok(isObject(stopped["structuredOutput"]));
      assert.equal(stopped["structuredOutput"]["stopReason"], "disconnect");
      assert.equal(stopped["structuredOutput"]["dispatched"], false);
      const act = await getOfferedTool(harness, "macuse_act");
      const stale = await invokeTool(act, movedMac.cwd, movedMac, primary, {
        windowId: 42,
        snapshotId: "old-snapshot",
        action: { type: "press", ref: "e1" },
      });
      assert.ok(
        isObject(stale["structuredOutput"]) && isObject(stale["structuredOutput"]["error"]),
      );
      assert.equal(stale["structuredOutput"]["error"]["code"], "stale_snapshot");
      assert.equal(starts.length, before, "status and stale actions must not launch a new bridge");
      const result = await invokeTool(remoteList, movedMac.cwd, movedMac, primary);
      assert.equal(result["isError"], false, JSON.stringify(result["structuredOutput"]));
      assert.equal(starts.length, before + 1);
      assert.equal(starts.at(-1)?.cwd, movedMacLocation.folder);
    });

    const replacementTarget = starts.at(-1);
    assert.ok(replacementTarget);
    const beforeReplacement = remoteCloses.length;

    // Replacing SessionHarness with a new OpenHarness is observed cleanly without blocking.
    const replacementSessionFacet = defineFacet((h) => {
      contribute(h, "test.harness.replacement", (self) => {
        /** @type {Record<string, import("@earendil-works/pi-roam/v1/harness").Location>} */
        const replacementInitial = { 1: localLocation };
        const rawLocations = self.writable(replacementInitial);
        const locations = self.derive([rawLocations], ([current]) => current);
        /** @type {import("@earendil-works/pi-roam/v1/worker/harness").Deadline} */
        const initialDeadline = { wakeAt: undefined };
        const deadline = self.writable(initialDeadline);
        const active = self.writable(false);
        /** @type {import("@earendil-works/pi-roam/v1/worker/harness").OpenHarness} */
        const replacementOpen = {
          ...openBeforeReload,
          durable,
          closing: false,
          deadline,
          active,
          objects: undefined,
          location: async () => undefined,
          locations,
          env: async () => localEnv,
          ready: async () => undefined,
          submit: async () => {
            throw new Error("unused in test");
          },
        };
        self.contribute(SessionHarness, replacementOpen);
      });
    });
    await harness.host.reload(
      [
        { name: "pi.harness", facet: stubHarness },
        { name: "test.session", facet: replacementSessionFacet },
        worker,
      ],
      context,
    );
    await until(
      plugins,
      (map) =>
        (map.get("fitchmultz.macuse.agent")?.value.tools?.length ?? 0) === MACUSE_TOOLS.length,
      within("Macuse restored on replacement SessionHarness", context),
    );
    await awaitWithContext(
      replacementTarget.exited,
      within("remote bridge closed on harness replacement", context),
    );
    assert.deepEqual(remoteCloses.slice(beforeReplacement), [legacyMac.id]);
    assert.equal(offeredCount(), MACUSE_TOOLS.length);
  },
);
