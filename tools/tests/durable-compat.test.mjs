import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compile } from "@earendil-works/pi-schema";
import * as esbuild from "esbuild";
import {
  MACUSE_DISPATCH_MEMO_KEY,
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHostWithPrimitives,
  isDurableHost,
} from "../../lib/durable/core.mjs";
import {
  createMacuseDurableExtension,
  createMacuseDurableHost,
  loadMacuseDurableExtension,
} from "../../lib/durable/index.mjs";
import {
  MACOS_DEFERRED_GUIDANCE,
  MACOS_GUIDANCE,
  MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
  promptSnippets,
} from "../../lib/guidance.mjs";
import {
  inspectHostHandleRefs,
  isLocalExecutionEnv,
  isNativeMacosArm64,
  listRequestsPrompt,
  resolveHostId,
  validateLocalCwd,
} from "../../lib/host-locality.mjs";
import { tools as toolSpecs } from "../../lib/tools.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";

/**
 * @import { JsonValue } from "@earendil-works/pi-ai"
 * @import { MacuseResult } from "../../lib/macuse-session.mjs"
 * @import {
 *   DurableContext,
 *   DurableDoc,
 *   DurableDocDefinition,
 *   DurableExecutionEnv,
 *   DurableToolExecutionApi,
 *   DurableToolExecutionResult,
 *   DurableTx,
 *   MacuseDurableExtension,
 *   MacuseDurablePrimitives,
 *   MacuseDurableTool,
 *   MacuseLocalityState,
 *   MacuseStoreState,
 *   MacuseSessionLike,
 * } from "../../lib/durable/types.d.mts"
 */

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Strip single-line and block comments so static import checks inspect only runtime code.
 *
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
}

/** @returns {MacuseDurablePrimitives} */
function createMockPrimitives() {
  return {
    defineExtension: (definition) => definition,
    defineTool: (definition) => definition,
    section: (key, render) => ({ key, render }),
    /** @template {MacuseStoreState | MacuseLocalityState} T @param {DurableDocDefinition<T>} definition */
    defineDoc: (definition) => {
      if (definition.scope === "conversation") {
        assert.equal(definition.fork, "current");
      }
      return { definition, kind: definition.kind };
    },
  };
}

/**
 * @param {MacuseDurableExtension} extension
 * @param {string} name
 * @returns {MacuseDurableTool}
 */
function requireTool(extension, name) {
  const found = extension.tools.find((tool) => tool.name === name);
  if (found === undefined) {
    assert.fail(`Missing durable tool: ${name}`);
  }
  return found;
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} [extra]
 * @param {MacuseResult["content"]} [content]
 * @returns {MacuseResult}
 */
function makeSessionResult(tool, extra = {}, content = [{ type: "text", text: `${tool} ok` }]) {
  return {
    content,
    isError: false,
    details: { macuse: { tool, isError: false, ...extra } },
    structuredContent: {
      tool,
      isError: false,
      error: null,
      dispatched: tool === "macuse_act",
      outcome: null,
      steps: [],
      completedCount: tool === "macuse_act" ? 1 : null,
      totalCount: tool === "macuse_act" ? 1 : null,
      savedImage: null,
      ...extra,
    },
  };
}

/**
 * @typedef {MacuseLocalityState | MacuseStoreState} StoredDoc
 * @typedef {{
 *   snapshot: NonNullable<DurableToolExecutionApi["snapshot"]>;
 *   commit: <T>(change: (tx: DurableTx) => T | Promise<T>) => Promise<T>;
 *   fork: (parent: unknown, child: unknown) => void;
 *   read: (conversationId: unknown) => MacuseLocalityState | undefined;
 *   hasMemo: (taskId: string, key: string) => boolean;
 *   createApi: (options: { conversationId: string | number; taskId?: string; env?: DurableExecutionEnv | undefined }) => DurableToolExecutionApi;
 * }} MockDurableStore
 */

/** @returns {MockDurableStore} */
function createMockDurableStore() {
  /** @type {Map<string, StoredDoc>} */
  const docs = new Map();
  /** @type {Map<string, JsonValue>} */
  const memos = new Map();

  /** @param {DurableDoc<StoredDoc>} token */
  const createInitial = (token) => {
    const initial = token.definition?.initial;
    if (typeof initial === "function") {
      return structuredClone(initial());
    }
    throw new Error("Expected defineDoc token with initial()");
  };

  /** @param {DurableDoc<StoredDoc>} token @param {unknown} id */
  const docKey = (token, id) => {
    const kind = token.definition?.kind ?? token.kind ?? MACUSE_LOCALITY_DOC_KIND;
    return token.definition?.scope === "session" ? kind : `${kind}:${String(id)}`;
  };

  /** @overload @param {DurableDoc<MacuseStoreState>} token @param {DurableContext} context @returns {Promise<MacuseStoreState | undefined>} */
  /** @overload @param {DurableDoc<MacuseLocalityState>} token @param {unknown} id @param {DurableContext} context @returns {Promise<MacuseLocalityState | undefined>} */
  /** @param {DurableDoc<StoredDoc>} token @param {unknown} id */
  async function snapshot(token, id) {
    const stored = docs.get(docKey(token, id));
    return stored === undefined ? undefined : structuredClone(stored);
  }

  /**
   * @template T
   * @param {(tx: DurableTx) => T | Promise<T>} change
   * @returns {Promise<T>}
   */
  const commit = async (change) => {
    /** @type {Map<string, StoredDoc>} */
    const staged = new Map();
    /** @overload @param {DurableDoc<MacuseStoreState>} token @returns {Promise<MacuseStoreState>} */
    /** @overload @param {DurableDoc<MacuseLocalityState>} token @param {unknown} id @returns {Promise<MacuseLocalityState>} */
    /** @param {DurableDoc<StoredDoc>} token @param {unknown} [id] */
    async function doc(token, id) {
      const key = docKey(token, id);
      let draft = staged.get(key);
      if (draft === undefined) {
        const existing = docs.get(key);
        draft = existing === undefined ? createInitial(token) : structuredClone(existing);
        staged.set(key, draft);
      }
      return draft;
    }
    const result = await change({ doc });
    for (const [key, draft] of staged.entries()) {
      docs.set(key, structuredClone(draft));
    }
    return result;
  };

  /** @param {unknown} conversationId */
  const read = (conversationId) => {
    const doc = docs.get(`${MACUSE_LOCALITY_DOC_KIND}:${String(conversationId)}`);
    return doc !== undefined && "hostId" in doc ? doc : undefined;
  };

  /** @param {unknown} parent @param {unknown} child */
  const fork = (parent, child) => {
    const source = read(parent);
    assert.ok(source);
    docs.set(`${MACUSE_LOCALITY_DOC_KIND}:${String(child)}`, structuredClone(source));
  };

  /**
   * @param {{ conversationId: string | number; taskId?: string; env?: DurableExecutionEnv | undefined }} options
   * @returns {DurableToolExecutionApi}
   */
  const createApi = ({ conversationId, taskId = "task-default", env }) => ({
    conversationId,
    taskId,
    ...(env === undefined ? {} : { env }),
    snapshot,
    commit: (change) => commit(change),
    memo: async (key, value) => {
      const memoKey = `${taskId}:${key}`;
      const existing = memos.get(memoKey);
      if (existing !== undefined) {
        if (isRecord(value) && isRecord(existing)) {
          const clone = structuredClone(value);
          for (const prop of Object.keys(clone)) {
            delete clone[prop];
          }
          return Object.assign(clone, structuredClone(existing));
        }
        throw new Error(`Memo key "${memoKey}" collided with a non-object value.`);
      }
      memos.set(memoKey, structuredClone(value));
      return value;
    },
  });

  /** @param {string} taskId @param {string} key */
  const hasMemo = (taskId, key) => memos.has(`${taskId}:${key}`);

  return { snapshot, commit, read, fork, hasMemo, createApi };
}

/**
 * @param {DurableToolExecutionResult} result
 * @param {string} expectedCode
 */
function assertNotDispatched(result, expectedCode) {
  assert.equal(result.isError, true);
  const output = result.structuredOutput;
  assert.ok(output !== undefined);
  assert.equal(output.outcome, "not_dispatched");
  assert.equal(output.dispatched, false);
  assert.equal(output.error?.code, expectedCode);
}

/** @param {DurableToolExecutionResult} result */
function assertUnknownOutcome(result) {
  assert.equal(result.isError, true);
  const output = result.structuredOutput;
  assert.ok(output !== undefined);
  assert.equal(output.outcome, "unknown");
  assert.equal(output.dispatched, true);
  assert.equal(output.error?.code, "unknown_outcome");
}

/**
 * @typedef {{
 *   session: MacuseSessionLike;
 *   getCallCount: () => number;
 *   getStopCount: () => number;
 *   getLastOptions: () => unknown;
 *   getLastDispatched: () => { tool: string; input: unknown } | undefined;
 * }} FakeSessionRecord
 */

/**
 * @param {(tool: string, input: unknown, options: unknown) => MacuseResult | Promise<MacuseResult>} [handler]
 * @returns {FakeSessionRecord}
 */
function createFakeSession(handler) {
  let calls = 0;
  let stops = 0;
  /** @type {unknown} */
  let lastOptions;
  /** @type {{ tool: string; input: unknown } | undefined} */
  let lastDispatched;
  /** @type {MacuseSessionLike} */
  const session = {
    async callTool(tool, input, options) {
      calls += 1;
      lastOptions = options;
      lastDispatched = { tool, input: structuredClone(input) };
      if (handler !== undefined) {
        return handler(tool, input, options);
      }
      return makeSessionResult(tool);
    },
    async reset() {
      return makeSessionResult("macuse_reset", { cleared: 0, restarted: false });
    },
    status() {
      return { native: { running: false, activeRequests: 0 } };
    },
    async stop() {
      stops += 1;
    },
  };
  return {
    session,
    getCallCount: () => calls,
    getStopCount: () => stops,
    getLastOptions: () => lastOptions,
    getLastDispatched: () => lastDispatched,
  };
}

nodeTest(
  "Chord and Durable modules keep pure bundle hygiene and bundle to CJS cleanly",
  async () => {
    const allBundledFiles = [
      "lib/durable/core.mjs",
      "lib/host-locality.mjs",
      "lib/guidance.mjs",
      "roam/worker.ts",
      "roam/plugin.ts",
    ];
    for (const relativePath of allBundledFiles) {
      const source = readFileSync(resolve(repoRoot, relativePath), "utf8");
      const runtimeCode = stripComments(source);
      assert.doesNotMatch(runtimeCode, /\bimport\.meta\b/u, `${relativePath} uses import.meta`);
      assert.doesNotMatch(runtimeCode, /\b__dirname\b/u, `${relativePath} uses __dirname`);
      assert.doesNotMatch(runtimeCode, /\b__filename\b/u, `${relativePath} uses __filename`);
      assert.doesNotMatch(
        runtimeCode,
        /(?<!\w)import\s*\(/u,
        `${relativePath} uses dynamic import(`,
      );
    }

    for (const relativePath of [
      "lib/durable/core.mjs",
      "lib/host-locality.mjs",
      "lib/guidance.mjs",
    ]) {
      const source = readFileSync(resolve(repoRoot, relativePath), "utf8");
      const runtimeCode = stripComments(source);
      assert.doesNotMatch(
        runtimeCode,
        /@earendil-works\//u,
        `${relativePath} must not contain runtime @earendil-works/* imports`,
      );
    }

    const built = await esbuild.build({
      absWorkingDir: repoRoot,
      entryPoints: ["roam/worker.ts"],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
      external: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/worker",
        "@earendil-works/pi-roam/v1/worker/harness",
        "@earendil-works/chord/plugins",
      ],
    });
    assert.deepEqual(built.errors, []);
    assert.equal(built.outputFiles.length, 1);
    assert.ok((built.outputFiles[0]?.text.length ?? 0) > 0);
  },
);

nodeTest("platform and arch locality gate registers tools only on darwin/arm64", () => {
  const primitives = createMockPrimitives();
  assert.equal(isDurableHost(primitives), true);
  assert.equal(isDurableHost({}), false);

  for (const [platform, arch] of /** @type {const} */ ([
    ["linux", "x64"],
    ["linux", "arm64"],
    ["darwin", "x64"],
  ])) {
    assert.equal(isNativeMacosArm64(platform, arch), false);
    const ext = createMacuseDurableExtensionWithPrimitives(primitives, {
      platform,
      arch,
      hostId: `fixture-${platform}-${arch}`,
    });
    assert.equal(ext.name, MACUSE_DURABLE_EXTENSION_NAME);
    assert.equal(ext.tools.length, 0);
    assert.equal(ext.sections.length, 0);
  }

  assert.equal(isNativeMacosArm64("darwin", "arm64"), true);
  const darwinArm = createMacuseDurableExtensionWithPrimitives(primitives, {
    platform: "darwin",
    arch: "arm64",
    hostId: "fixture-darwin-arm64",
  });
  assert.equal(darwinArm.tools.length, 8);
  assert.equal(darwinArm.sections.length, 1);
  assert.deepEqual(
    darwinArm.tools.map((tool) => tool.name),
    toolSpecs.map((spec) => spec.name),
  );
  for (const spec of toolSpecs) {
    const tool = requireTool(darwinArm, spec.name);
    assert.deepEqual(tool.parameters, spec.inputSchema);
    assert.deepEqual(tool.structuredOutputSchema, spec.outputSchema);
    assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
    const expectedMode = ["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"].includes(
      spec.name,
    )
      ? "parallel"
      : "sequential";
    assert.equal(tool.executionMode, expectedMode, spec.name);
  }
});

nodeTest(
  "exposure split marks durable deferred recording tools and roam direct primary tools",
  () => {
    const primitives = createMockPrimitives();
    const primaryNames = new Set([
      "macuse_list",
      "macuse_observe",
      "macuse_act",
      "macuse_wait",
      "macuse_reset",
    ]);
    const recordingNames = new Set([
      "macuse_record_start",
      "macuse_record_status",
      "macuse_record_stop",
    ]);

    const expectedToolNames = [...primaryNames, ...recordingNames].sort((a, b) =>
      a.localeCompare(b),
    );

    const durableExt = createMacuseDurableExtensionWithPrimitives(primitives, {
      host: "durable",
      platform: "darwin",
      arch: "arm64",
      hostId: "fixture-exposure-durable",
    });
    assert.deepEqual(
      durableExt.tools.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
      expectedToolNames,
    );
    for (const tool of durableExt.tools) {
      assert.equal(tool.direct, undefined, `durable ${tool.name} must not set direct`);
      if (primaryNames.has(tool.name)) {
        assert.equal(tool.deferred, undefined, `durable ${tool.name} must be direct`);
      } else {
        assert.ok(recordingNames.has(tool.name));
        assert.equal(tool.deferred, true, `durable ${tool.name} must be deferred`);
      }
    }

    const roamExt = createMacuseDurableExtensionWithPrimitives(primitives, {
      host: "roam",
      platform: "darwin",
      arch: "arm64",
      hostId: "fixture-exposure-roam",
    });
    assert.deepEqual(
      roamExt.tools.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
      expectedToolNames,
    );
    for (const tool of roamExt.tools) {
      assert.equal(tool.deferred, undefined, `roam ${tool.name} must leave deferred undefined`);
      if (primaryNames.has(tool.name)) {
        assert.equal(tool.direct, true, `roam ${tool.name} must set direct: true`);
      } else {
        assert.ok(recordingNames.has(tool.name));
        assert.equal(tool.direct, undefined, `roam ${tool.name} must stay behind codemode`);
      }
    }
  },
);

nodeTest(
  "replay policy and api.memo fence prevent double dispatch and double prompting",
  async () => {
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
    const { extension } = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-replay",
      createSession: () => fake.session,
    });

    const safeReplay = new Set(["macuse_list", "macuse_record_status"]);
    for (const tool of extension.tools) {
      assert.equal(tool.replay, safeReplay.has(tool.name) ? "safe" : "unsafe", tool.name);
    }
    assert.equal(MACUSE_DISPATCH_MEMO_KEY, "macuseDispatch");
    assert.equal(listRequestsPrompt({ promptAccessibility: true }), true);
    assert.equal(listRequestsPrompt({}), false);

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
  },
);

nodeTest(
  "per-conversation MacuseSession isolation and stop cleanup operate independently",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    /** @type {FakeSessionRecord[]} */
    const created = [];
    const { extension, controller } = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-isolation",
      createSession: () => {
        const record = createFakeSession();
        created.push(record);
        return record.session;
      },
    });

    const list = requireTool(extension, "macuse_list");
    const localEnv = { id: "node:local", cwd: "/tmp" };
    await list.execute({}, store.createApi({ conversationId: "conv-a", env: localEnv }), {});
    await list.execute({}, store.createApi({ conversationId: "conv-b", env: localEnv }), {});

    assert.equal(created.length, 2);
    const [firstSession, secondSession] = created;
    assert.ok(firstSession !== undefined && secondSession !== undefined);
    const [firstId, secondId] = controller.activeConversationIds().sort();
    assert.ok(firstId?.endsWith(":conv-a") === true);
    assert.ok(secondId?.endsWith(":conv-b") === true);

    await controller.stopConversation(firstId);
    assert.equal(firstSession.getStopCount(), 1);
    assert.equal(secondSession.getStopCount(), 0);
    assert.deepEqual(controller.activeConversationIds(), [secondId]);

    await controller.stopAll();
    assert.equal(secondSession.getStopCount(), 1);
    assert.deepEqual(controller.activeConversationIds(), []);
  },
);

nodeTest(
  "stores sharing a Durable extension isolate conversation 1 and stop it on a remote prompt",
  async (t) => {
    const first = createMockDurableStore();
    const second = createMockDurableStore();
    const sessions = [createFakeSession(), createFakeSession()];
    const pending = [...sessions];
    const host = createMacuseDurableHost(createMockPrimitives(), {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-local",
      createSession: () => {
        const fake = pending.shift();
        assert.ok(fake);
        return fake.session;
      },
    });
    t.after(() => host.controller.stopAll());
    const list = requireTool(host.extension, "macuse_list");
    for (const store of [first, second, first]) {
      const result = await list.execute({}, store.createApi({ conversationId: 1 }), {});
      assert.equal(result.isError, false);
    }
    assert.deepEqual(
      sessions.map((fake) => fake.getCallCount()),
      [2, 1],
    );
    const ids = host.controller.activeConversationIds();
    assert.equal(new Set(ids).size, 2);
    assert.ok(ids.every((id) => id.endsWith(":1")));

    const section = host.extension.sections.find(({ key }) => key === "macos");
    assert.ok(section);
    const remote = section.render(
      { conversationId: 1, env: { id: "pi.ssh:box", cwd: "/home/dev" }, read: first },
      {},
    );
    assert.equal(remote, MACOS_REMOTE_UNAVAILABLE_GUIDANCE);
    await setImmediate();
    assert.deepEqual(
      sessions.map((fake) => fake.getStopCount()),
      [1, 0],
    );
    assert.equal(host.controller.activeConversationIds().length, 1);
  },
);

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
  assert.equal(status.structuredOutput?.active, false);
  assert.equal(status.structuredOutput.stopReason, undefined);
  assert.equal(child.getLastDispatched()?.tool, "macuse_record_status");
  assert.equal(store.read(1)?.activeRecordingRuntimeId, a.controller.runtimeId);
  assert.equal(store.read(2)?.activeRecordingRuntimeId, null);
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
  "cross-host migration and same-host restart enforce bound target provenance, recycled-ID safety, and recording disconnect",
  async (t) => {
    const primitives = createMockPrimitives();
    const localEnv = { id: "node:local", cwd: "/tmp" };
    const click = { type: "click", ref: "e1" };
    const pageClick = { type: "page_click", target: { ref: "p1" } };

    assert.equal(resolveHostId({ hostId: "mac-host-a" }), "mac-host-a");
    assert.equal(
      inspectHostHandleRefs("macuse_act", { tabId: "7", action: pageClick })
        .omitsBrowserIdOnPageAct,
      true,
    );

    await t.test(
      "Host 1 -> Host 2 enforces bound tuples and zero-deadlock recycled-ID observation",
      async () => {
        const store = createMockDurableStore();
        const fakeHost1 = createFakeSession((tool) => {
          if (tool === "macuse_observe") {
            return makeSessionResult("macuse_observe", {
              snapshotId: "snap-a",
              window: { windowId: 42, pid: 400, appName: "Notes" },
              tabId: "7",
              browserId: "host1-browser",
            });
          }
          return makeSessionResult(tool);
        });
        const host1 = createMacuseDurableHostWithPrimitives(primitives, {
          platform: "darwin",
          arch: "arm64",
          hostId: "mac-host-a",
          createSession: () => fakeHost1.session,
        });

        const host1Observe = requireTool(host1.extension, "macuse_observe");
        const observed1 = await host1Observe.execute(
          { windowId: 42 },
          store.createApi({ conversationId: "conv-migrate", taskId: "h1-obs", env: localEnv }),
          {},
        );
        assert.equal(observed1.isError, false);

        const persisted = store.read("conv-migrate");
        assert.ok(persisted !== undefined);
        assert.equal(persisted.hostId, "mac-host-a");
        assert.equal(persisted.runtimeId, host1.controller.runtimeId);
        assert.ok(persisted.currentHostWindowIds.includes(42));
        assert.ok(persisted.currentHostTabIds.includes("7"));

        let singleBrowserList = false;
        const fakeHost2 = createFakeSession((tool, input) => {
          if (tool === "macuse_list") {
            return makeSessionResult("macuse_list", {
              windows: [
                { windowId: 42, pid: 400, appName: "OtherApp" },
                { windowId: 99, pid: 500, appName: "Safari", browser: { tabs: [{ tabIndex: 1 }] } },
                {
                  windowId: 100,
                  pid: 500,
                  appName: "Safari",
                  browser: { tabs: [{ tabIndex: 1 }, { tabIndex: 2 }] },
                },
                {
                  windowId: 101,
                  pid: 501,
                  appName: "Brave Browser",
                  bundleId: "com.brave.Browser",
                  browser: { tabs: [{ index: 1, tabId: "23" }] },
                },
              ],
              displays: [{ displayId: 1 }],
              browsers: singleBrowserList
                ? [{ browserId: "b1", tabs: [{ tabId: "7" }, { tabId: "12" }] }]
                : [
                    { browserId: "b1", tabs: [{ tabId: "7" }, { tabId: "12" }] },
                    { browserId: "b2", tabs: [{ tabId: "20" }] },
                  ],
            });
          }
          if (tool === "macuse_observe") {
            if (isRecord(input) && input.displayId !== undefined) {
              return makeSessionResult("macuse_observe", {
                displayId: input.displayId,
                snapshotId: "snap-host2-display",
              });
            }
            return makeSessionResult("macuse_observe", {
              snapshotId: "snap-host2",
              window: { windowId: 42, pid: 400, appName: "OtherApp" },
            });
          }
          return makeSessionResult(tool);
        });
        const host2 = createMacuseDurableHostWithPrimitives(primitives, {
          platform: "darwin",
          arch: "arm64",
          hostId: "mac-host-b",
          createSession: () => fakeHost2.session,
        });

        const host2List = requireTool(host2.extension, "macuse_list");
        const host2Observe = requireTool(host2.extension, "macuse_observe");
        const host2Act = requireTool(host2.extension, "macuse_act");
        let taskCounter = 0;
        const nextApi = () => {
          taskCounter += 1;
          return store.createApi({
            conversationId: "conv-migrate",
            taskId: `h2-task-${taskCounter}`,
            env: localEnv,
          });
        };

        // Pre-discovery: all Host 1 handles fail closed pre-dispatch with 0 Host 2 calls.
        for (const input of [
          { windowId: 42, action: click },
          { snapshotId: "snap-a", action: click },
          { tabId: "7", action: pageClick },
        ]) {
          const refused = await host2Act.execute(input, nextApi(), {});
          assertNotDispatched(refused, "wrong_host");
        }
        assert.equal(fakeHost2.getCallCount(), 0);

        // Host 2 lists its own targets, including colliding windowId 42 and tabId "7".
        const listed = await host2List.execute({}, nextApi(), {});
        assert.equal(listed.isError, false);
        assert.equal(fakeHost2.getCallCount(), 1);
        assert.equal(store.read("conv-migrate")?.hostId, "mac-host-b");
        assert.equal(store.read("conv-migrate")?.migratedFromHostId, "mac-host-a");

        // Post-list (2 linked browsers): recycled windowId 42, stale IDs, omitted browserId (even for fresh tabId "12"),
        // mismatched (b1, 20), and mismatched Safari (99, 2) ALL remain rejected with 0 extra calls.
        const callsAfterList = fakeHost2.getCallCount();
        for (const input of [
          { windowId: 42, action: click },
          { windowId: 777, action: click },
          { snapshotId: "snap-a", action: click },
          { browserId: "b1", tabId: "20", action: pageClick },
          { tabId: "999", action: pageClick },
          { tabId: "7", action: pageClick },
          { windowId: 99, tabIndex: 2, action: pageClick },
        ]) {
          const refused = await host2Act.execute(input, nextApi(), {});
          assertNotDispatched(refused, "wrong_host");
        }
        const multiBrowserOmitted = await host2Act.execute(
          { tabId: "12", action: pageClick },
          nextApi(),
          {},
        );
        assertNotDispatched(multiBrowserOmitted, "wrong_host");
        assert.match(multiBrowserOmitted.structuredOutput?.error?.message ?? "", /browserId/u);
        for (const type of ["close_tab", "switch_tab", "reload_tab"]) {
          for (const input of [
            { windowId: 99, action: { type, tabIndex: 2 } },
            { windowId: 101, action: { type, tabId: "7" } },
            { app: "com.brave.Browser", action: { type, tabId: "7" } },
            { app: "Safari", action: { type, tabIndex: 1 } },
          ]) {
            const refused = await host2Act.execute(input, nextApi(), {});
            assertNotDispatched(refused, "wrong_host");
            if (input.app !== undefined) {
              assert.match(
                refused.structuredOutput?.error?.message ?? "",
                input.app === "Safari"
                  ? /Multiple windows.*windowId/u
                  : /No matching.*macuse_list/u,
              );
            }
          }
        }
        assert.equal(fakeHost2.getCallCount(), callsAfterList);

        // List-only destination targets (fresh windowId 99, explicit (b1, 7), explicit (b1, 12),
        // and matching Safari (99, 1)) succeed immediately before any macuse_observe.
        for (const input of [
          { windowId: 99, action: click },
          { browserId: "b1", tabId: "7", action: pageClick },
          { browserId: "b1", tabId: "12", action: pageClick },
          { windowId: 99, tabIndex: 1, action: pageClick },
          { windowId: 99, action: { type: "switch_tab", tabIndex: 1 } },
          { windowId: 101, app: "com.brave.Browser", action: { type: "reload_tab", tabId: "23" } },
        ]) {
          const expected = structuredClone(input);
          const beforeAllowed = fakeHost2.getCallCount();
          const allowed = await host2Act.execute(input, nextApi(), {});
          assert.equal(allowed.isError, false);
          assert.equal(fakeHost2.getCallCount(), beforeAllowed + 1);
          assert.deepEqual(fakeHost2.getLastDispatched(), { tool: "macuse_act", input: expected });
        }

        for (const { windowId, ...native } of [
          { windowId: 101, app: "com.brave.Browser", action: { type: "switch_tab", tabId: "23" } },
          { windowId: 100, app: "Safari", action: { type: "reload_tab", tabIndex: 2 } },
        ]) {
          const expectedNative = structuredClone(native);
          const switched = await host2Act.execute(native, nextApi(), {});
          assert.equal(switched.isError, false);
          assert.deepEqual(native, expectedNative);
          assert.deepEqual(fakeHost2.getLastDispatched(), {
            tool: "macuse_act",
            input: { ...expectedNative, windowId },
          });
        }

        // When only 1 browser is linked on Host 2, omitted browserId succeeds for fresh tabId "12"
        // while colliding source-host tabId "7" remains rejected.
        singleBrowserList = true;
        const singleListed = await host2List.execute({}, nextApi(), {});
        assert.equal(singleListed.isError, false);
        const beforeCollidingOmitted = fakeHost2.getCallCount();
        const collidingOmitted = await host2Act.execute(
          { tabId: "7", action: pageClick },
          nextApi(),
          {},
        );
        assertNotDispatched(collidingOmitted, "wrong_host");
        assert.equal(fakeHost2.getCallCount(), beforeCollidingOmitted);
        const beforeFreshOmitted = fakeHost2.getCallCount();
        const freshOmittedInput = { tabId: "12", action: pageClick };
        const expectedFreshOmitted = structuredClone(freshOmittedInput);
        const freshOmitted = await host2Act.execute(freshOmittedInput, nextApi(), {});
        assert.equal(freshOmitted.isError, false);
        assert.equal(fakeHost2.getCallCount(), beforeFreshOmitted + 1);
        assert.deepEqual(freshOmittedInput, expectedFreshOmitted);
        assert.deepEqual(fakeHost2.getLastDispatched(), {
          tool: "macuse_act",
          input: { ...expectedFreshOmitted, browserId: "b1" },
        });

        const openAndRead = {
          actions: [{ type: "page_open", url: "https://example.org/" }, { type: "page_read" }],
        };
        const expectedOpenAndRead = structuredClone(openAndRead);
        const opened = await host2Act.execute(openAndRead, nextApi(), {});
        assert.equal(opened.isError, false);
        assert.deepEqual(openAndRead, expectedOpenAndRead);
        assert.deepEqual(fakeHost2.getLastDispatched(), {
          tool: "macuse_act",
          input: { ...expectedOpenAndRead, browserId: "b1" },
        });

        // Zero deadlock: read-only observe of recycled windowId 42 recovers window-42 actions before any display observe.
        const beforeObserveWindow = fakeHost2.getCallCount();
        const observeWindowInput = { windowId: 42 };
        const expectedObserveWindow = structuredClone(observeWindowInput);
        const observedWindow = await host2Observe.execute(observeWindowInput, nextApi(), {});
        assert.equal(observedWindow.isError, false);
        assert.equal(fakeHost2.getCallCount(), beforeObserveWindow + 1);
        assert.deepEqual(fakeHost2.getLastDispatched(), {
          tool: "macuse_observe",
          input: expectedObserveWindow,
        });

        for (const input of [
          { snapshotId: "snap-host2", windowId: 42, action: click },
          { windowId: 42, action: click },
        ]) {
          const expected = structuredClone(input);
          const beforeWindowAct = fakeHost2.getCallCount();
          const allowedWindowAct = await host2Act.execute(input, nextApi(), {});
          assert.equal(allowedWindowAct.isError, false);
          assert.equal(fakeHost2.getCallCount(), beforeWindowAct + 1);
          assert.deepEqual(fakeHost2.getLastDispatched(), { tool: "macuse_act", input: expected });
        }

        // Observing destination displayId 1 succeeds independently and unlocks display actions.
        const beforeObserveDisplay = fakeHost2.getCallCount();
        const observeDisplayInput = { displayId: 1 };
        const expectedObserveDisplay = structuredClone(observeDisplayInput);
        const observedDisplay = await host2Observe.execute(observeDisplayInput, nextApi(), {});
        assert.equal(observedDisplay.isError, false);
        assert.equal(fakeHost2.getCallCount(), beforeObserveDisplay + 1);
        assert.deepEqual(fakeHost2.getLastDispatched(), {
          tool: "macuse_observe",
          input: expectedObserveDisplay,
        });

        const beforeDisplayAct = fakeHost2.getCallCount();
        const displayActInput = { displayId: 1, action: { type: "click", x: 10, y: 20 } };
        const expectedDisplayAct = structuredClone(displayActInput);
        const allowedDisplayAct = await host2Act.execute(displayActInput, nextApi(), {});
        assert.equal(allowedDisplayAct.isError, false);
        assert.equal(fakeHost2.getCallCount(), beforeDisplayAct + 1);
        assert.deepEqual(fakeHost2.getLastDispatched(), {
          tool: "macuse_act",
          input: expectedDisplayAct,
        });

        await host1.controller.stopAll();
        await host2.controller.stopAll();
      },
    );

    await t.test(
      "same-host restart refuses stale snapshotId and reports disconnected recording",
      async () => {
        const store = createMockDurableStore();
        const fakeR1 = createFakeSession((tool) => {
          if (tool === "macuse_record_start") {
            return makeSessionResult("macuse_record_start", { active: true, state: "active" });
          }
          return makeSessionResult(tool, { snapshotId: "snap-r1" });
        });
        const hostR1 = createMacuseDurableHostWithPrimitives(primitives, {
          platform: "darwin",
          arch: "arm64",
          hostId: "mac-same-restart",
          createSession: () => fakeR1.session,
        });

        const r1Observe = requireTool(hostR1.extension, "macuse_observe");
        const r1Start = requireTool(hostR1.extension, "macuse_record_start");
        await r1Observe.execute(
          { windowId: 10 },
          store.createApi({ conversationId: "conv-restart", taskId: "r1-obs", env: localEnv }),
          {},
        );
        await r1Start.execute(
          {},
          store.createApi({ conversationId: "conv-restart", taskId: "r1-rec", env: localEnv }),
          {},
        );
        assert.equal(
          store.read("conv-restart")?.activeRecordingRuntimeId,
          hostR1.controller.runtimeId,
        );

        // New runtime instance on the SAME hostId.
        const window = { windowId: 10 };
        const fakeR2 = createFakeSession((tool, input) => {
          if (tool === "macuse_list") {
            return makeSessionResult(tool, { windows: [window] });
          }
          if (tool === "macuse_wait") {
            return makeSessionResult(tool, {
              matched: true,
              observation: { window, snapshotId: "r2-wait" },
            });
          }
          if (isRecord(input) && input.observeAfter === true) {
            return makeSessionResult(tool, {
              observationAfter: { window, snapshotId: "r2-after" },
            });
          }
          return makeSessionResult(tool);
        });
        const hostR2 = createMacuseDurableHostWithPrimitives(primitives, {
          platform: "darwin",
          arch: "arm64",
          hostId: "mac-same-restart",
          createSession: () => fakeR2.session,
        });
        assert.notEqual(hostR2.controller.runtimeId, hostR1.controller.runtimeId);

        const r2Act = requireTool(hostR2.extension, "macuse_act");
        const r2Status = requireTool(hostR2.extension, "macuse_record_status");

        const staleSnap = await r2Act.execute(
          { snapshotId: "snap-r1", action: click },
          store.createApi({ conversationId: "conv-restart", taskId: "r2-act", env: localEnv }),
          {},
        );
        assertNotDispatched(staleSnap, "stale_snapshot");
        assert.equal(fakeR2.getCallCount(), 0);

        const disconnected = await r2Status.execute(
          {},
          store.createApi({ conversationId: "conv-restart", taskId: "r2-status", env: localEnv }),
          {},
        );
        const disconnectedOutput = disconnected.structuredOutput;
        assert.ok(disconnectedOutput !== undefined);
        assert.equal(disconnected.isError, false);
        assert.equal(disconnectedOutput.active, false);
        assert.equal(disconnectedOutput.stopReason, "disconnect");
        assert.equal(fakeR2.getCallCount(), 0);

        /** @param {string} taskId */
        const api = (taskId) =>
          store.createApi({ conversationId: "conv-restart", taskId, env: localEnv });
        const list = requireTool(hostR2.extension, "macuse_list");
        const wait = requireTool(hostR2.extension, "macuse_wait");
        assert.equal((await list.execute({}, api("r2-list"), {})).isError, false);
        const waited = await wait.execute(
          { ...window, condition: { kind: "window_present" } },
          api("r2-wait"),
          {},
        );
        assert.equal(waited.isError, false);
        const acted = await r2Act.execute(
          { ...window, snapshotId: "r2-wait", action: click, observeAfter: true },
          api("r2-observe-after"),
          {},
        );
        assert.equal(acted.isError, false);
        const next = await r2Act.execute(
          { ...window, snapshotId: "r2-after", action: click },
          api("r2-next"),
          {},
        );
        assert.equal(next.isError, false);
        assert.equal(fakeR2.getCallCount(), 4);

        await hostR1.controller.stopAll();
        await hostR2.controller.stopAll();
      },
    );
  },
);

nodeTest(
  "prompt section, requestCode pass-through, and strict outputSchema validation hold across all result shapes",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    assert.ok(MACOS_DEFERRED_GUIDANCE.length > 0);
    assert.equal(promptSnippets.size, 8);

    /** @param {string} _host @param {AbortSignal} _signal */
    const requestCode = async (_host, _signal) => "123456";
    const image = /** @type {const} */ ({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    });
    /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
    const stubNativeClient = {
      async call(method) {
        if (method === "list") {
          return {
            permissions: { accessibility: true, screenCapture: false },
            apps: [],
            windows: [],
            displays: [],
          };
        }
        if (method === "observe") {
          return {
            snapshotId: "snap-1",
            screenshot: { mimeType: image.mimeType, base64: image.data, width: 1, height: 1 },
          };
        }
        if (method === "act") {
          return {
            steps: [{ type: "sleep", status: "ok", dispatched: false }],
            completedCount: 1,
            totalCount: 1,
            dispatched: false,
          };
        }
        if (method === "wait") {
          return { matched: true, elapsedMs: 5, timedOut: false };
        }
        if (method === "record_start") {
          return {
            active: true,
            state: "active",
            sessionId: "rec-1",
            maxDurationSec: 1800,
            eventCount: 0,
            stepCount: 0,
            redactedCount: 0,
          };
        }
        if (method === "record_status") {
          return {
            active: true,
            state: "active",
            sessionId: "rec-1",
            eventCount: 1,
            stepCount: 1,
            redactedCount: 0,
          };
        }
        if (method === "record_stop") {
          return {
            active: false,
            state: "stopped",
            sessionId: "rec-1",
            stopReason: "stopped",
            eventCount: 1,
            stepCount: 1,
            redactedCount: 0,
            stepsPreview: [],
            previewTruncated: false,
          };
        }
        throw new Error(`Unexpected native method: ${method}`);
      },
      reset: async () => ({ cleared: 1, restarted: false }),
      stop: async () => {},
      status: () => ({ running: false, activeRequests: 0 }),
    };

    const roamHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-schema",
      createSession: ({ cwd }) => new MacuseSession({ cwd, nativeClient: stubNativeClient }),
    });

    const macosSection = roamHost.extension.sections.find((item) => item.key === "macos");
    assert.ok(macosSection);
    assert.equal(
      await macosSection.render({ env: { id: "node:local", cwd: "/tmp" } }, {}),
      MACOS_GUIDANCE,
    );
    assert.equal(
      await macosSection.render({ env: { id: "pi.ssh:box", cwd: "/home/dev" } }, {}),
      MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
    );
    assert.equal(
      await macosSection.render({ env: undefined }, {}),
      MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
    );

    // Compile every tool's outputSchema with @earendil-works/pi-schema draft 7.
    const validators = new Map(
      toolSpecs.map((spec) => [spec.name, compile(spec.outputSchema, { draft: "7" })]),
    );
    /** @param {import("../../lib/tools.mjs").ToolSpec["name"]} toolName @param {DurableToolExecutionResult} result */
    const assertValidOutput = (toolName, result) => {
      const validator = validators.get(toolName);
      assert.ok(validator, `Missing validator for ${toolName}`);
      assert.equal(
        validator.check(result.structuredOutput),
        true,
        `${toolName} structuredOutput failed outputSchema: ${JSON.stringify(validator.errors(result.structuredOutput))}`,
      );
    };

    const localEnv = { id: "node:local", cwd: "/tmp" };
    /** @type {Readonly<Record<import("../../lib/tools.mjs").ToolSpec["name"], Record<string, unknown>>>} */
    const validInputs = {
      macuse_list: {},
      macuse_observe: { windowId: 1, screenshot: true },
      macuse_act: { windowId: 1, action: { type: "sleep", ms: 1 } },
      macuse_wait: { windowId: 1, condition: { kind: "window_present" } },
      macuse_reset: {},
      macuse_record_start: {},
      macuse_record_status: {},
      macuse_record_stop: {},
    };
    // Normal results across all 8 tools through a real MacuseSession (input validation + result shaping).
    for (const spec of toolSpecs) {
      const tool = requireTool(roamHost.extension, spec.name);
      const api = store.createApi({
        conversationId: "conv-schema",
        taskId: `schema-${spec.name}`,
        env: localEnv,
      });
      const result = await tool.execute(validInputs[spec.name], api, {});
      assert.equal(result.isError, false, spec.name);
      assertValidOutput(spec.name, result);
      if (spec.name === "macuse_observe") {
        assert.deepEqual(result.structuredOutput?.image, image);
      }
    }

    // Verify requestCode callback passes through to session.callTool on macuse_act.
    const fakeCodeSession = createFakeSession();
    const requestCodeHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-request-code",
      requestCode,
      createSession: () => fakeCodeSession.session,
    });
    const codeActResult = await requireTool(requestCodeHost.extension, "macuse_act").execute(
      validInputs.macuse_act,
      store.createApi({ conversationId: "conv-code", taskId: "code-act", env: localEnv }),
      {},
    );
    assert.equal(codeActResult.isError, false);
    const lastCodeOptions = fakeCodeSession.getLastOptions();
    assert.ok(isRecord(lastCodeOptions));
    assert.equal(lastCodeOptions.requestCode, requestCode);
    await requestCodeHost.controller.stopAll();

    // Validate wrong_host refusal against outputSchema.
    const act = requireTool(roamHost.extension, "macuse_act");
    const wrongHost = await act.execute(
      { windowId: 1, action: { type: "press", ref: "e1" } },
      store.createApi({ conversationId: "conv-wrong-host", env: { id: "pi.ssh:x", cwd: "/tmp" } }),
      {},
    );
    assertNotDispatched(wrongHost, "wrong_host");
    assertValidOutput("macuse_act", wrongHost);

    // Validate unknown_outcome replay refusal against outputSchema.
    const replayApi = store.createApi({
      conversationId: "conv-schema",
      taskId: "schema-macuse_act",
      env: localEnv,
    });
    const unknownOutcome = await act.execute(validInputs.macuse_act, replayApi, {});
    assertUnknownOutcome(unknownOutcome);
    assertValidOutput("macuse_act", unknownOutcome);

    // Validate stale_snapshot refusal and disconnected recording result against outputSchema.
    const restartedHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-schema",
      createSession: ({ cwd }) => new MacuseSession({ cwd, nativeClient: stubNativeClient }),
    });
    const staleSnap = await requireTool(restartedHost.extension, "macuse_act").execute(
      { snapshotId: "snap-1", action: { type: "press", ref: "e1" } },
      store.createApi({ conversationId: "conv-schema", taskId: "schema-stale", env: localEnv }),
      {},
    );
    assertNotDispatched(staleSnap, "stale_snapshot");
    assertValidOutput("macuse_act", staleSnap);

    // Seed activeRecordingRuntimeId on prior runtime to validate disconnected recording schema.
    await store.commit(async (tx) => {
      const draft = await tx.doc(
        {
          kind: MACUSE_LOCALITY_DOC_KIND,
          definition: /** @type {DurableDocDefinition<MacuseLocalityState>} */ ({
            kind: MACUSE_LOCALITY_DOC_KIND,
            version: 1,
            scope: "conversation",
            history: "latest",
            fork: "current",
            initial: () => {
              throw new Error("unexpected initial");
            },
            checkpointWhen: () => true,
          }),
        },
        "conv-schema",
      );
      draft.activeRecordingRuntimeId = roamHost.controller.runtimeId;
      draft.runtimeId = roamHost.controller.runtimeId;
    });
    const disconnected = await requireTool(restartedHost.extension, "macuse_record_status").execute(
      {},
      store.createApi({ conversationId: "conv-schema", taskId: "schema-disc", env: localEnv }),
      {},
    );
    assert.equal(disconnected.isError, false);
    assert.equal(disconnected.structuredOutput?.stopReason, "disconnect");
    assertValidOutput("macuse_record_status", disconnected);

    await roamHost.controller.stopAll();
    await restartedHost.controller.stopAll();
  },
);

nodeTest(
  "public Durable factories use MacuseSession validation without a session override",
  async (t) => {
    const options = { platform: "darwin", arch: "arm64", hostId: "factory" };
    const primitives = createMockPrimitives();
    const host = createMacuseDurableHost(primitives, options);
    t.after(() => host.controller.stopAll());
    for (const extension of [host.extension, createMacuseDurableExtension(primitives, options)]) {
      const store = createMockDurableStore();
      const act = requireTool(extension, "macuse_act");
      // This passes the wire schema but is rejected by MacuseSession before any native call.
      const result = await act.execute({}, store.createApi({ conversationId: 1 }), {});
      assert.equal(result.isError, true);
      assert.equal(result.structuredOutput?.dispatched, false);
      assert.match(
        result.structuredOutput.error?.message ?? "",
        /requires exactly one of action or actions/u,
      );
      await act.execute(
        {},
        store.createApi({ conversationId: 1, env: { id: "pi.ssh:box", cwd: "/tmp" } }),
        {},
      );
    }
    assert.deepEqual(host.controller.activeConversationIds(), []);
  },
);

const hostsDir = process.env.MACUSE_MATRIX_HOSTS_DIR ?? "/Volumes/Scratch/pi-subagents-6cell-hosts";
const durableEntry = resolve(
  hostsDir,
  "official/node_modules/@earendil-works/pi-durable/dist/index.js",
);
nodeTest(
  "loadMacuseDurableExtension resolves the official Durable runtime",
  {
    skip: process.env.MACUSE_MATRIX_HOSTS_DIR === undefined && !existsSync(durableEntry),
  },
  async (t) => {
    const url = pathToFileURL(durableEntry).href;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return specifier === "@earendil-works/pi-durable"
          ? { url, shortCircuit: true }
          : next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    const runtime = /** @type {unknown} */ (await import(url));
    assert.ok(isDurableHost(runtime));
    const extension = await loadMacuseDurableExtension({
      platform: "darwin",
      arch: "arm64",
      hostId: "official",
    });
    assert.equal(extension.name, MACUSE_DURABLE_EXTENSION_NAME);
    assert.deepEqual(
      extension.tools.map(({ name }) => name),
      toolSpecs.map(({ name }) => name),
    );
    assert.equal(extension.sections[0]?.key, "macos");
  },
);

nodeTest("loadMacuseDurableExtension rejects host roam cleanly", async () => {
  await assert.rejects(
    loadMacuseDurableExtension({ host: "roam" }),
    /Roam plugins must inject their worker primitives via createMacuseDurableExtensionWithPrimitives/u,
  );
});
