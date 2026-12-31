import assert from "node:assert/strict";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { awaitWithContext, BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
  builtInPlugin,
  ids,
  owner,
  TEST_MODEL_PROVIDER,
  testHarness,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { MACUSE_TOOLS, MacuseSettingsKind } from "../../roam/settings-contract.ts";

export const REPO_ROOT = realpathSync(join(import.meta.dirname, "../.."));
export const ENVIRONMENTS = builtInPlugin("environments");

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
 * @param {import("node:test").TestContext} t
 */
export async function stagePlugin(t) {
  const root = mkdtempSync(join(tmpdir(), "macuse-roam-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "macuse");
  const spyFile = join(dir, "lib", "session-spy.mjs");
  for (const part of ["package.json", "roam", "lib", "skills"]) {
    cpSync(join(REPO_ROOT, part), join(dir, part), { recursive: true });
  }
  writeFileSync(
    spyFile,
    "export const spy = { options: [], dispatched: 0, stopped: 0, stopWaiters: new Set() };",
  );
  writeFileSync(
    join(dir, "lib", "macuse-session.mjs"),
    `import { spy } from "./session-spy.mjs";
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
  const loaded = /** @type {unknown} */ (await import(pathToFileURL(spyFile).href));
  assert.ok(isObject(loaded) && isSessionSpy(loaded["spy"]));
  const spy = loaded["spy"];
  return { pluginRoot: dir, root, spy };
}

/** @param {unknown} value @returns {value is SessionSpy} */
function isSessionSpy(value) {
  return (
    isObject(value) &&
    isUnknownArray(value["options"]) &&
    value["options"].every(isObject) &&
    typeof value["dispatched"] === "number" &&
    typeof value["stopped"] === "number" &&
    value["stopWaiters"] instanceof Set &&
    value["stopWaiters"].size === 0
  );
}

/** @param {import("@earendil-works/pi-roam/v1/testing").TestServer} server */
export async function seededSettings(server) {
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
export async function waitForOfferedTools(harness, predicate, label) {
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

/**
 * Wait directly on spy.stop() completions instead of polling an unrelated watchable.
 * @param {SessionSpy} spy
 * @param {number} expected
 * @param {string} label
 */
export async function waitForStops(spy, expected, label) {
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
export async function getOfferedTool(harness, toolName) {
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
export async function invokeTool(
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
export async function executeOfferedTool(harness, toolName, cwd) {
  return invokeTool(await getOfferedTool(harness, toolName), cwd);
}

/** @param {import("node:test").TestContext} t */
export async function workerFixture(t) {
  const { pluginRoot, spy } = await stagePlugin(t);
  const plugins = [pluginRoot, TEST_MODEL_PROVIDER];
  const server = await testServer({ plugins }, context);
  t.after(() => server.close(context));
  const harness = await testHarness(server, { plugins: [...plugins, ENVIRONMENTS] }, context);
  t.after(() => harness.close(context));
  const by = await owner(server, context);
  const seed = await seededSettings(server);
  await harness.held(
    seed.thing,
    (held) => held.granted.has("read"),
    within("Macuse settings", context),
  );
  await waitForOfferedTools(
    harness,
    (names) => names.length === MACUSE_TOOLS.length,
    "all Macuse tools",
  );
  return { server, harness, by, seed, spy };
}
