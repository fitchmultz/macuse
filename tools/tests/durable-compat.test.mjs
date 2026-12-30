import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import * as durable from "@earendil-works/pi-durable";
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
import { applyPostDispatchLocality, initialLocalityState } from "../../lib/durable/locality.mjs";
import { createConversationRegistry } from "../../lib/durable/session-registry.mjs";
import {
  MACOS_GUIDANCE,
  MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
  promptSnippets,
} from "../../lib/guidance.mjs";
import {
  createRuntimeTargets,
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
 * @import { MacuseResult, SessionCallOptions } from "../../lib/macuse-session.mjs"
 * @import {
 *   DurableContext,
 *   DurableDocumentReader,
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
    /**
     * @template {DurableDocDefinition<MacuseStoreState | MacuseLocalityState>} T
     * @param {T} definition
     * @returns {{ definition: T; kind: string }}
     */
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

/** @param {() => Promise<void>} [beforeLocalitySnapshot] @returns {MockDurableStore} */
function createMockDurableStore(beforeLocalitySnapshot) {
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
    if (beforeLocalitySnapshot !== undefined && token.definition?.scope === "conversation") {
      await beforeLocalitySnapshot();
    }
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
 *   getLastOptions: () => SessionCallOptions | undefined;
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
  /** @type {SessionCallOptions | undefined} */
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
      "roam/own.ts",
      "roam/server.ts",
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
  "Durable defers only recording tools while Roam puts all Macuse tools behind code mode",
  async () => {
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
    assert.ok(!Object.hasOwn(durableExt, "namespace"));
    assert.equal(await durableExt.sections[0]?.render({}, {}), MACOS_GUIDANCE);
    for (const tool of durableExt.tools) {
      assert.ok(!Object.hasOwn(tool, "direct"), `durable ${tool.name} must not set direct`);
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
    assert.deepEqual(roamExt.namespace, {
      name: "fitchmultz__macuse",
      description:
        "Operate macOS apps, windows, screenshots, and signed-in Chrome, Brave, or Safari tabs.",
    });
    for (const tool of roamExt.tools) {
      assert.ok(!Object.hasOwn(tool, "direct"), `roam ${tool.name} must omit direct`);
      assert.ok(!Object.hasOwn(tool, "deferred"), `roam ${tool.name} must omit deferred`);
    }
  },
);

nodeTest("only screenshot tools list confirmed paths within Durable’s subject limit", () => {
  const extension = createMacuseDurableExtensionWithPrimitives(durable, {
    platform: "darwin",
    arch: "arm64",
    hostId: "subject",
  });
  const args = { saveImagePath: "requested.png" };
  const path = "/tmp/confirmed.png";
  const details = { macuse: { savedImage: { path: "/tmp/fallback.png" } } };
  const atLimit = "a".repeat(1024 - JSON.stringify({ savedImagePath: "" }).length);
  assert.ok(extension.tools);
  for (const tool of extension.tools) {
    if (!["macuse_observe", "macuse_act", "macuse_wait"].includes(tool.name)) {
      assert.equal("subject" in tool, false, tool.name);
      continue;
    }
    assert.ok(typeof tool.subject === "function", tool.name);
    assert.deepEqual(tool.subject(args), {});
    assert.deepEqual(tool.subject(args, { structuredOutput: {}, details: undefined }), {});
    assert.deepEqual(tool.subject(args, { structuredOutput: undefined, details }), {
      savedImagePath: details.macuse.savedImage.path,
    });
    assert.deepEqual(tool.subject(args, { structuredOutput: { savedImage: { path } }, details }), {
      savedImagePath: path,
    });
    /** @param {string | number} value */
    const subjectFor = (value) =>
      tool.subject?.(args, {
        structuredOutput: { savedImage: { path: value } },
        details: undefined,
      });
    assert.deepEqual(subjectFor(atLimit), { savedImagePath: atLimit });
    for (const invalid of [42, "", "a\0b", `${atLimit}a`, "\\".repeat(512)]) {
      assert.deepEqual(subjectFor(invalid), {});
    }
  }
});

nodeTest(
  "Durable retains the saved path on a nested observation without diagnostics",
  async (t) => {
    const savedImage = {
      path: "/tmp/confirmed.png",
      bytes: 123,
      sha256: "a".repeat(64),
      mimeType: "image/png",
      width: 1,
      height: 1,
    };
    const host = createMacuseDurableHostWithPrimitives(durable, {
      platform: "darwin",
      arch: "arm64",
      hostId: "nested",
      createSession: () =>
        createFakeSession((tool) => makeSessionResult(tool, { savedImage })).session,
    });
    t.after(() => host.controller.stopAll());
    /** @type {durable.NestedToolExecutionResult | undefined} */
    let nested;
    const registry = durable.createRegistry();
    registry.install(host.extension);
    registry.install({
      name: "fixture",
      tools: [
        durable.defineTool({
          name: "capture",
          description: "Observe Notes",
          parameters: { type: "object", properties: {} },
          async execute(_args, api, context) {
            nested = await api.executeTool(
              "macuse_observe",
              { app: "Notes", saveImagePath: "requested.png" },
              context,
            );
            return {};
          },
        }),
      ],
    });
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("capture", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    const context = BACKGROUND_CONTEXT;
    const harness = await durable.Harness.open(
      new durable.MemoryStorage(),
      { models, registry },
      context,
    );
    t.after(() => harness.close(context));
    const { provider, id: modelId } = faux.getModel();
    const root = await harness.root(context, { agent: { model: { provider, modelId } } });
    const submission = await root.submit({ type: "input", content: "Capture Notes" }, context);
    assert.equal((await submission.wait(context)).status, "done");
    assert.ok(nested);
    assert.deepEqual(nested.diagnostics, []);
    assert.equal(nested.isError, false);
    assert.deepEqual(nested.subject, { savedImagePath: savedImage.path });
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
    const { extension, controller } = createMacuseDurableHostWithPrimitives(primitives, {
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

nodeTest(
  "per-conversation MacuseSession stops and late disconnects leave replacement sessions alone",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    /** @type {FakeSessionRecord[]} */
    const created = [];
    /** @type {(() => void)[]} */
    const disconnects = [];
    const { extension, controller } = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-isolation",
      createSession: (_options, onDisconnect) => {
        const record = createFakeSession();
        created.push(record);
        disconnects.push(onDisconnect);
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

    await list.execute({}, store.createApi({ conversationId: "conv-a", env: localEnv }), {});
    const [disconnectOld] = disconnects;
    const replacement = created[2];
    assert.ok(disconnectOld !== undefined && replacement !== undefined);
    disconnectOld();
    assert.deepEqual(controller.activeConversationIds().sort(), [firstId, secondId]);
    assert.equal(replacement.getStopCount(), 0);

    await controller.stopAll();
    assert.equal(secondSession.getStopCount(), 1);
    assert.equal(replacement.getStopCount(), 1);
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
    const remote = await section.render(
      { conversationId: 1, env: { id: "pi.ssh:box", cwd: "/home/dev" }, read: first },
      {},
    );
    assert.equal(remote, MACOS_REMOTE_UNAVAILABLE_GUIDANCE);
    assert.deepEqual(
      sessions.map((fake) => fake.getStopCount()),
      [1, 0],
    );
    assert.equal(host.controller.activeConversationIds().length, 1);
  },
);

nodeTest("Durable teardown disambiguates conversation IDs shared across stores", async (t) => {
  const first = createMockDurableStore();
  const second = createMockDurableStore();
  const firstApi = first.createApi({ conversationId: 1 });
  const secondApi = second.createApi({ conversationId: 1 });
  const sessions = [createFakeSession(), createFakeSession(), createFakeSession()];
  const pending = [...sessions];
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => {
      const fake = pending.shift();
      assert.ok(fake);
      return fake.session;
    },
  });
  t.after(() => controller.stopAll());
  const list = requireTool(extension, "macuse_list");
  const stops = () => sessions.map((session) => session.getStopCount());
  await list.execute({}, firstApi, {});
  await list.execute({}, secondApi, {});
  await assert.rejects(
    controller.stopConversation(firstApi.conversationId),
    /ambiguous.*\{ read, context \}.*stopSession\(key\).*activeSessionKeys\(\)/iu,
  );
  assert.deepEqual(stops(), [0, 0, 0]);
  const [firstKey, secondKey] = controller.activeSessionKeys();
  assert.ok(firstKey && secondKey && firstKey !== secondKey);
  await controller.stopConversation(firstApi.conversationId, { read: first, context: {} });
  assert.deepEqual(stops(), [1, 0, 0]);
  assert.deepEqual(controller.activeSessionKeys(), [secondKey]);

  await list.execute({}, firstApi, {});
  await controller.stopSession(secondKey);
  assert.deepEqual(stops(), [1, 1, 0]);
  assert.deepEqual(controller.activeSessionKeys(), [firstKey]);
  await controller.stopConversation(firstApi.conversationId);
  assert.deepEqual(stops(), [1, 1, 1]);
  assert.deepEqual(controller.activeSessionKeys(), []);
  await controller.stopConversation(firstApi.conversationId);
});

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
      assert.equal(result.details?.macuse.hostId, "ssh:mac");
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
          if (input.includeWindows === false) {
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
            input.displayId === undefined
              ? { window: live, snapshotId: "new" }
              : { screenshot: { width: 100 } },
          );
        }
        if (tool === "macuse_wait") {
          return makeSessionResult(tool, { observation: { window: live, snapshotId: "wait" } });
        }
        if (input.observeAfter === true) {
          return makeSessionResult(tool, {
            observationAfter: { window: live, snapshotId: "after" },
          });
        }
        if (isRecord(input.action) && String(input.action.type).startsWith("page_")) {
          return makeSessionResult(tool, {
            ...(input.windowId === undefined ? tab : safari),
            steps: [{ type: input.action.type, status: "ok" }],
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
      assert.equal(status.structuredOutput?.stopReason, "disconnect");
      assert.equal(status.details?.macuse.recordingHostId, "mac-a");
      assert.equal(status.details.macuse.hostId, hostId);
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

nodeTest("stopConversation awaits an in-flight teardown without store context", async (t) => {
  const store = createMockDurableStore();
  const stopStarted = Promise.withResolvers();
  const stopRelease = Promise.withResolvers();
  let stops = 0;
  /** @type {MacuseSessionLike} */
  const session = {
    async callTool(tool) {
      return makeSessionResult(tool);
    },
    async stop() {
      stops += 1;
      stopStarted.resolve(undefined);
      await stopRelease.promise;
    },
  };
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => session,
  });
  t.after(async () => {
    stopRelease.resolve(undefined);
    await controller.stopAll();
  });
  await requireTool(extension, "macuse_list").execute(
    {},
    store.createApi({ conversationId: 1 }),
    {},
  );
  const first = controller.stopConversation(1);
  await stopStarted.promise;
  let settled = false;
  const second = (async () => {
    await controller.stopConversation(1);
    settled = true;
  })();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, "stopConversation must await an in-flight teardown");
  stopRelease.resolve(undefined);
  await Promise.all([first, second]);
  assert.equal(settled, true);
  assert.equal(stops, 1);
});

nodeTest(
  "a same-target call waits for teardown and a detached call leaves recording and memo alone",
  async (t) => {
    const fake = createFakeSession((tool) => makeSessionResult(tool, { active: true }));
    const reading = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const stopStarted = Promise.withResolvers();
    const releaseStop = Promise.withResolvers();
    let gateRead = false;
    const store = createMockDurableStore(async () => {
      if (gateRead) {
        gateRead = false;
        reading.resolve(undefined);
        await releaseRead.promise;
      }
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        createSession: () => ({
          ...fake.session,
          async stop() {
            stopStarted.resolve(undefined);
            await releaseStop.promise;
          },
        }),
      },
    );
    t.after(async () => {
      releaseRead.resolve(undefined);
      releaseStop.resolve(undefined);
      await controller.stopAll();
    });
    const start = requireTool(extension, "macuse_record_start");
    const api = (/** @type {string} */ taskId) => store.createApi({ conversationId: 1, taskId });
    assert.equal((await start.execute({}, api("warm"), {})).isError, false);
    const recording = store.read(1)?.activeRecordingSessionId;
    assert.equal(typeof recording, "string");

    gateRead = true;
    const stale = requireTool(extension, "macuse_record_stop").execute({}, api("stale"), {});
    await reading.promise;
    const stopping = controller.stopConversation(1);
    await stopStarted.promise;
    const pending = start.execute({}, api("next"), {});
    await setImmediate();
    assert.equal(store.hasMemo("next", MACUSE_DISPATCH_MEMO_KEY), false);

    releaseRead.resolve(undefined);
    assertNotDispatched(await stale, "session_detached");
    assert.equal(store.hasMemo("stale", MACUSE_DISPATCH_MEMO_KEY), false);
    assert.equal(store.read(1)?.activeRecordingSessionId, recording);
    assert.equal(fake.getCallCount(), 1);

    releaseStop.resolve(undefined);
    await stopping;
    assert.equal((await pending).isError, false);
    assert.notEqual(store.read(1)?.activeRecordingSessionId, recording);
    assert.equal(fake.getCallCount(), 2);
  },
);

nodeTest("stopConversation fences a request gated on its first store snapshot", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const snapshotStarted = Promise.withResolvers();
  const snapshotRelease = Promise.withResolvers();
  const api = store.createApi({ conversationId: 1 });
  let gated = false;
  /**
   * @param {unknown} _token
   * @param {unknown} _idOrContext
   * @param {unknown} [_context]
   * @returns {Promise<undefined>}
   */
  const gatedSnapshot = async (_token, _idOrContext, _context) => {
    if (!gated) {
      gated = true;
      snapshotStarted.resolve(undefined);
      await snapshotRelease.promise;
    }
    return;
  };
  const pending = requireTool(extension, "macuse_list").execute(
    {},
    {
      ...api,
      snapshot: gatedSnapshot,
    },
    {},
  );
  await snapshotStarted.promise;
  const stopping = controller.stopConversation(1);
  snapshotRelease.resolve(undefined);
  await stopping;
  const result = await pending;
  assertNotDispatched(result, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

nodeTest("scoped stop joins first-use store creation before fencing dispatch", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const beforeCommit = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const api = store.createApi({ conversationId: 1 });
  const pending = requireTool(extension, "macuse_list").execute(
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
  const stopping = controller.stopConversation(1, { read: store, context: {} });
  resume.resolve(undefined);
  await stopping;
  const result = await pending;
  assertNotDispatched(result, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

/** @param {import("node:test").TestContext} t */
function delayedScopedStop(t) {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());
  const api = store.createApi({ conversationId: 1 });
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  /** @type {DurableDocumentReader} */
  const read = {
    async snapshot(token, context) {
      reading.resolve(undefined);
      await release.promise;
      return store.snapshot(token, context);
    },
  };
  const act = requireTool(extension, "macuse_act");
  const args = { action: { type: "app_activate", app: "Fixture" } };
  return {
    fake,
    controller,
    warm: () => requireTool(extension, "macuse_list").execute({}, api, {}),
    act: (taskId = "first") => act.execute(args, { ...api, taskId }, {}),
    stop: () => controller.stopConversation(1, { read, context: {} }),
    reading: reading.promise,
    release: () => release.resolve(undefined),
  };
}

nodeTest("a delayed scoped stop fences actions before and during its store read", async (t) => {
  const { fake, warm, act, stop, reading, release } = delayedScopedStop(t);
  await warm();
  const first = act();
  const stopping = stop();
  await reading;
  const second = act("second");
  await setImmediate();
  release();
  await stopping;
  assertNotDispatched(await first, "session_detached");
  assertNotDispatched(await second, "session_detached");
  assert.equal(fake.getCallCount(), 1);
  assert.equal(fake.getStopCount(), 1);
});

nodeTest("an unrelated scoped stop cannot release another store's pending review", async (t) => {
  const { fake, controller, act, stop, release } = delayedScopedStop(t);
  const pending = act();
  const matching = stop();
  await controller.stopConversation(1, { read: createMockDurableStore(), context: {} });
  await setImmediate();
  release();
  await matching;
  assertNotDispatched(await pending, "session_detached");
  assert.equal(fake.getCallCount(), 0);
});

nodeTest("local session detach and restart report session_detached", async (t) => {
  const store = createMockDurableStore();
  const createGate = Promise.withResolvers();
  let created = 0;
  const host = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    createSession: async () => {
      created += 1;
      await createGate.promise;
      return createFakeSession().session;
    },
  });
  t.after(async () => {
    createGate.resolve(undefined);
    await host.controller.stopAll();
  });
  const pending = requireTool(host.extension, "macuse_list").execute(
    {},
    store.createApi({ conversationId: 1, env: { id: "node:local", cwd: "/tmp" } }),
    {},
  );
  await setImmediate();
  const stopping = host.controller.stopConversation(1);
  createGate.resolve(undefined);
  const result = await pending;
  await stopping;
  assert.equal(created, 1);
  assertNotDispatched(result, "session_detached");
});

nodeTest("a session detached before dispatch reports session_detached", async (t) => {
  const store = createMockDurableStore();
  const fake = createFakeSession();
  const localEnv = { id: "node:local", cwd: "/tmp" };
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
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

nodeTest("process cleanup respects signal handlers present at delivery", () => {
  const script = `
    const { createMacuseDurableHostWithPrimitives } = await import(process.argv[1]);
    const primitives = {
      defineExtension: (definition) => definition,
      defineTool: (definition) => definition,
      section: (key, render) => ({ key, render }),
      defineDoc: (definition) => ({ definition, kind: definition.kind }),
    };
    let stops = 0;
    const session = {
      async callTool(tool) {
        return {
          content: [],
          isError: false,
          details: { macuse: { tool } },
          structuredContent: {
            tool,
            isError: false,
            error: null,
            dispatched: false,
            outcome: null,
            steps: [],
            completedCount: null,
            totalCount: null,
            savedImage: null,
          },
        };
      },
      async reset() {
        return this.callTool("macuse_reset");
      },
      status() {
        return { native: { running: false, activeRequests: 0 } };
      },
      async stop() {
        stops += 1;
      },
    };
    const host = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      createSession: () => session,
    });
    let handled = 0;
    const handle = () => { handled += 1; };
    const mode = process.argv[2];
    if (mode !== "added") process.once("SIGTERM", handle);
    const list = host.extension.tools.find((tool) => tool.name === "macuse_list");
    const api = {
      conversationId: 1,
      snapshot: async (token) =>
        token.definition?.scope === "session" ? { storeId: "store" } : undefined,
    };
    await list.execute({}, api, {});
    if (mode === "added") process.once("SIGTERM", handle);
    if (mode === "removed") process.off("SIGTERM", handle);
    setTimeout(() => process.stdout.write(JSON.stringify({ handled, stops })), 50);
    process.kill(process.pid, "SIGTERM");
  `;
  const core = pathToFileURL(resolve(repoRoot, "lib/durable/core.mjs")).href;
  for (const mode of ["existing", "added", "removed"]) {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script, core, mode],
      {
        encoding: "utf8",
      },
    );
    if (mode === "removed") {
      assert.equal(result.signal, "SIGTERM", result.stderr);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { handled: 1, stops: 1 });
    }
  }
});

nodeTest(
  "prompt section, requestCode pass-through, and strict outputSchema validation hold across all result shapes",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    assert.equal(promptSnippets.size, 8);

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
    const guidance = await macosSection.render({ env: { id: "node:local", cwd: "/tmp" } }, {});
    assert.ok(guidance !== undefined);
    assert.match(guidance, /api\("fitchmultz__macuse"\)/u);
    assert.match(guidance, /Never replay dispatched/u);
    assert.match(guidance, /No TCC edits or profile copies\./u);
    assert.doesNotMatch(guidance, /tool_search|\/macuse-setup|Read the macuse skill/u);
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

    // The worker needs the original Durable context, not just its signal.
    const codeContext = { abortSignal: new AbortController().signal };
    const sessionSignal = new AbortController().signal;
    const fakeCodeSession = createFakeSession();
    const requestCodeHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-request-code",
      requestCode: async (host, signal, context) => {
        assert.equal(host, "login.example");
        assert.equal(signal, sessionSignal);
        assert.equal(context, codeContext);
        return "123456";
      },
      createSession: () => fakeCodeSession.session,
    });
    const codeActResult = await requireTool(requestCodeHost.extension, "macuse_act").execute(
      validInputs.macuse_act,
      store.createApi({ conversationId: "conv-code", taskId: "code-act", env: localEnv }),
      codeContext,
    );
    assert.equal(codeActResult.isError, false);
    const lastCodeOptions = fakeCodeSession.getLastOptions();
    assert.ok(lastCodeOptions?.requestCode);
    assert.equal(await lastCodeOptions.requestCode("login.example", sessionSignal), "123456");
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
          definition: /** @satisfies {DurableDocDefinition<MacuseLocalityState>} */ ({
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
  assert.ok(isRecord(macuse.nested));
  assert.equal(Object.getPrototypeOf(macuse.nested), Object.prototype);
  assert.equal(Reflect.get(macuse.nested, "deep"), undefined);
  assert.equal(Object.hasOwn(macuse.nested, "__proto__"), true);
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
      assert.ok(isRecord(input) && isRecord(input.action));
      if (input.action.type === "page_close") {
        // Deliberately omit browserId from the result so only checked.args supplies it.
        return makeSessionResult(tool, { steps: [{ type: "page_close", status: "ok" }] });
      }
      return makeSessionResult(tool, {
        browserId: "chrome-only",
        tabId: "t1",
        steps: [{ type: input.action.type, status: "ok" }],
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
  "active scoped stop fences dispatch before getOrCreateSession spawns a session",
  async (t) => {
    const reading = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    const localityStarted = Promise.withResolvers();
    const releaseLocality = Promise.withResolvers();
    let gateLocality = true;
    const store = createMockDurableStore(async () => {
      if (gateLocality) {
        gateLocality = false;
        localityStarted.resolve(undefined);
        await releaseLocality.promise;
      }
    });
    let createCalls = 0;
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-review",
        createSession: () => {
          createCalls += 1;
          return fake.session;
        },
      },
    );
    t.after(async () => {
      releaseRead.resolve(undefined);
      releaseLocality.resolve(undefined);
      await controller.stopAll();
    });

    /** @type {DurableDocumentReader} */
    const read = {
      async snapshot(token, context) {
        reading.resolve(undefined);
        await releaseRead.promise;
        return store.snapshot(token, context);
      },
    };
    const api = store.createApi({ conversationId: 1, taskId: "fenced-before-create" });

    const pending = requireTool(extension, "macuse_act").execute(
      { action: { type: "app_activate", app: "Fixture" } },
      api,
      {},
    );
    await localityStarted.promise;
    const stopping = controller.stopConversation(1, { read, context: {} });
    await reading.promise;
    releaseLocality.resolve(undefined);
    await setImmediate();
    assert.equal(createCalls, 0);
    releaseRead.resolve(undefined);
    await stopping;
    assertNotDispatched(await pending, "session_detached");
    assert.equal(createCalls, 0);
    assert.equal(store.hasMemo("fenced-before-create", MACUSE_DISPATCH_MEMO_KEY), false);
  },
);

nodeTest(
  "failed current.stop() is tracked, retried by stopKey and stopAll, and not reused by new calls",
  async (t) => {
    const store = createMockDurableStore();
    let firstStopAttempts = 0;
    let firstStopShouldFail = true;
    const first = createFakeSession();
    const second = createFakeSession();
    let created = 0;
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-failed-stop",
        createSession: () => {
          created += 1;
          if (created === 1) {
            return {
              callTool: first.session.callTool,
              async stop() {
                firstStopAttempts += 1;
                if (firstStopShouldFail) {
                  throw new Error("stop boom");
                }
                await first.session.stop();
              },
            };
          }
          return second.session;
        },
      },
    );
    t.after(async () => {
      firstStopShouldFail = false;
      await controller.stopAll();
    });

    const list = requireTool(extension, "macuse_list");
    const api = store.createApi({ conversationId: 1 });
    assert.equal((await list.execute({}, api, {})).isError, false);
    const [key] = controller.activeSessionKeys();
    assert.ok(key !== undefined);

    await assert.rejects(controller.stopSession(key), /stop boom/u);
    assert.equal(firstStopAttempts, 1);
    assert.deepEqual(controller.activeSessionKeys(), []);

    // A new call creates a fresh replacement session rather than reusing the half-stopped one.
    assert.equal((await list.execute({}, api, {})).isError, false);
    assert.equal(created, 2);
    assert.equal(second.getCallCount(), 1);

    // stopSession retries the failed stop alongside stopping the replacement session.
    await assert.rejects(controller.stopSession(key), /stop boom/u);
    assert.equal(firstStopAttempts, 2);
    assert.equal(second.getStopCount(), 1);

    // Once the transient failure clears, stopAll retries and removes the failed stop.
    firstStopShouldFail = false;
    await controller.stopAll();
    assert.equal(firstStopAttempts, 3);
    assert.equal(first.getStopCount(), 1);

    // Subsequent stopAll does not call stop() again on the already-stopped session.
    await controller.stopAll();
    assert.equal(firstStopAttempts, 3);
  },
);

nodeTest("process cleanup stays attached while failedStops is non-empty", () => {
  const script = `
    const { createMacuseDurableHostWithPrimitives } = await import(process.argv[1]);
    const primitives = {
      defineExtension: (definition) => definition,
      defineTool: (definition) => definition,
      section: (key, render) => ({ key, render }),
      defineDoc: (definition) => ({ definition, kind: definition.kind }),
    };
    let stopCalls = 0;
    let shouldFail = true;
    const session = {
      async callTool(tool) {
        return {
          content: [],
          isError: false,
          details: { macuse: { tool } },
          structuredContent: {
            tool,
            isError: false,
            error: null,
            dispatched: false,
            outcome: null,
            steps: [],
            completedCount: null,
            totalCount: null,
            savedImage: null,
          },
        };
      },
      async stop() {
        stopCalls += 1;
        if (shouldFail) {
          throw new Error("transient stop failure");
        }
      },
    };
    const host = createMacuseDurableHostWithPrimitives(primitives, {
      platform: "darwin",
      arch: "arm64",
      createSession: () => session,
    });
    process.once("SIGTERM", () => {});
    const list = host.extension.tools.find((tool) => tool.name === "macuse_list");
    await list.execute(
      {},
      {
        conversationId: 1,
        snapshot: async (token) =>
          token.definition?.scope === "session" ? { storeId: "store" } : undefined,
      },
      {},
    );
    await host.controller.stopAll().catch(() => undefined);
    shouldFail = false;
    setTimeout(() => process.stdout.write(JSON.stringify({ stopCalls })), 50);
    process.kill(process.pid, "SIGTERM");
  `;
  const core = pathToFileURL(resolve(repoRoot, "lib/durable/core.mjs")).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script, core], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { stopCalls: 2 });
});

nodeTest("isDurableHost checks defineDoc and host binds defineDoc safely once", () => {
  const base = {
    defineExtension: (/** @type {unknown} */ definition) => definition,
    defineTool: (/** @type {unknown} */ definition) => definition,
    section: (/** @type {string} */ key, /** @type {unknown} */ render) => ({ key, render }),
  };
  assert.equal(isDurableHost(base), true);
  assert.equal(isDurableHost({ ...base, defineDoc: undefined }), true);
  assert.equal(isDurableHost({ ...base, defineDoc: null }), false);
  assert.equal(isDurableHost({ ...base, defineDoc: "not-a-function" }), false);

  let getterReads = 0;
  let boundCalls = 0;
  const mock = createMockPrimitives();
  const hostWithGetter = {
    defineExtension: mock.defineExtension,
    defineTool: mock.defineTool,
    section: mock.section,
    get defineDoc() {
      getterReads += 1;
      /**
       * @template {DurableDocDefinition<MacuseStoreState | MacuseLocalityState>} T
       * @this {unknown}
       * @param {T} definition
       */
      return function defineDoc(definition) {
        assert.equal(this, hostWithGetter);
        boundCalls += 1;
        return { definition, kind: definition.kind };
      };
    },
  };
  assert.ok(isDurableHost(hostWithGetter));
  getterReads = 0;
  createMacuseDurableHostWithPrimitives(hostWithGetter, {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-bind",
  });
  assert.equal(getterReads, 1);
  assert.equal(boundCalls, 2);

  // Minimal host without defineDoc constructs cleanly.
  const minimal = createMacuseDurableHostWithPrimitives(
    {
      defineExtension: mock.defineExtension,
      defineTool: mock.defineTool,
      section: mock.section,
    },
    { platform: "darwin", arch: "arm64", hostId: "mac-minimal" },
  );
  assert.equal(minimal.extension.tools.length, toolSpecs.length);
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
    assert.equal(cancelled.structuredOutput.error.code, undefined);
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
  "acquireSlot rejection returns structured session_init_failed instead of throwing",
  async (t) => {
    const fake = createFakeSession();
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-init-err",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());

    const result = await requireTool(extension, "macuse_list").execute(
      {},
      { conversationId: 1 },
      {},
    );
    assertNotDispatched(result, "session_init_failed");
    assert.match(
      result.structuredOutput?.error?.message ?? "",
      /Macuse needs Durable document storage/u,
    );
    assert.equal(fake.getCallCount(), 0);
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
    assert.equal(status.structuredOutput.active, true);
    assert.equal(status.structuredOutput.stopReason, undefined);
    assert.equal(fake.getLastDispatched()?.tool, "macuse_record_status");
  },
);

nodeTest(
  "stopLocal ignores empty storeId and handles non-string conversationId values",
  async (t) => {
    const store = createMockDurableStore();
    const fake = createFakeSession();
    const mock = createMockPrimitives();
    const withDoc = createMacuseDurableHostWithPrimitives(mock, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-stoplocal",
      createSession: () => fake.session,
    });
    t.after(() => withDoc.controller.stopAll());

    // Seed empty storeId and verify scoped stopConversation ignores it cleanly.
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
    await withDoc.controller.stopConversation(1, { read: store, context: {} });

    // Without defineDoc, a bigint conversationId is stopped by stopLocal on remote switch.
    const noDocFake = createFakeSession();
    const noDoc = createMacuseDurableHostWithPrimitives(
      {
        defineExtension: mock.defineExtension,
        defineTool: mock.defineTool,
        section: mock.section,
      },
      {
        host: "roam",
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-bigint",
        createSession: () => noDocFake.session,
      },
    );
    t.after(() => noDoc.controller.stopAll());
    const list = requireTool(noDoc.extension, "macuse_list");
    const convId = 42n;
    assert.equal(
      (
        await list.execute(
          {},
          { conversationId: convId, env: { id: "node:local", cwd: "/tmp" } },
          {},
        )
      ).isError,
      false,
    );
    assert.equal(noDocFake.getStopCount(), 0);
    const refused = await list.execute(
      {},
      { conversationId: convId, env: { id: "pi.ssh:linux", cwd: "/tmp" } },
      {},
    );
    assertNotDispatched(refused, "wrong_host");
    assert.equal(noDocFake.getStopCount(), 1);
  },
);

nodeTest(
  "getOrCreateSession skips createSession if slot is detached before creation microtask runs",
  async () => {
    let createCalls = 0;
    const registry = createConversationRegistry(() => {
      createCalls += 1;
      return createFakeSession().session;
    });
    const acquired = await registry.acquireSlot("1", Promise.resolve("store:1"), undefined);
    assert.ok(acquired !== undefined);
    const creating = registry.getOrCreateSession(
      "/tmp",
      undefined,
      acquired.slot,
      acquired.slot.sessionId,
    );
    const stopping = registry.stopKey(acquired.slot.conversationKey);
    await assert.rejects(creating, /detached or restarted before dispatch/u);
    await stopping;
    assert.equal(createCalls, 0);
  },
);

nodeTest(
  "concurrent non-restarting macuse_reset during api.memo invalidates snapshot before callTool",
  async (t) => {
    const store = createMockDurableStore();
    /** @type {string[]} */
    const dispatched = [];
    const fake = createFakeSession((tool) => {
      dispatched.push(tool);
      if (tool === "macuse_observe") {
        return makeSessionResult(tool, { snapshotId: "snap-live", window: { windowId: 7 } });
      }
      if (tool === "macuse_reset") {
        return makeSessionResult(tool, { cleared: 1, restarted: false });
      }
      return makeSessionResult(tool);
    });
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-post-memo-check",
        createSession: () => fake.session,
      },
    );
    t.after(() => controller.stopAll());

    const observe = requireTool(extension, "macuse_observe");
    const reset = requireTool(extension, "macuse_reset");
    const act = requireTool(extension, "macuse_act");
    assert.equal(
      (
        await observe.execute(
          { windowId: 7 },
          store.createApi({ conversationId: 1, taskId: "obs" }),
          {},
        )
      ).isError,
      false,
    );

    const inMemo = Promise.withResolvers();
    const releaseMemo = Promise.withResolvers();
    const baseActApi = store.createApi({ conversationId: 1, taskId: "act-race" });
    const baseMemo = baseActApi.memo;
    assert.ok(baseMemo !== undefined);

    const pendingAct = act.execute(
      { snapshotId: "snap-live", action: { type: "click", ref: "e1" } },
      {
        ...baseActApi,
        memo: async (key, value, context) => {
          inMemo.resolve(undefined);
          await releaseMemo.promise;
          return baseMemo(key, value, context);
        },
      },
      {},
    );
    await inMemo.promise;
    // Complete a non-restarting reset while api.memo is pending.
    assert.equal(
      (await reset.execute({}, store.createApi({ conversationId: 1, taskId: "reset-non" }), {}))
        .isError,
      false,
    );
    releaseMemo.resolve(undefined);

    assertNotDispatched(await pendingAct, "stale_snapshot");
    assert.deepEqual(dispatched, ["macuse_observe", "macuse_reset"]);
  },
);

nodeTest(
  "synchronously-throwing stop() on retry does not permanently cache the rejection",
  async (t) => {
    const store = createMockDurableStore();
    const fake = createFakeSession();
    let stopCalls = 0;
    const { extension, controller } = createMacuseDurableHostWithPrimitives(
      createMockPrimitives(),
      {
        platform: "darwin",
        arch: "arm64",
        hostId: "mac-sync-throw-stop",
        createSession: () => ({
          callTool: fake.session.callTool,
          stop() {
            stopCalls += 1;
            if (stopCalls <= 2) {
              throw new Error(`sync stop failure #${stopCalls}`);
            }
            return fake.session.stop();
          },
        }),
      },
    );
    t.after(async () => {
      stopCalls = 99;
      await controller.stopAll();
    });

    const list = requireTool(extension, "macuse_list");
    assert.equal(
      (await list.execute({}, store.createApi({ conversationId: 1 }), {})).isError,
      false,
    );
    const [key] = controller.activeSessionKeys();
    assert.ok(key !== undefined);

    // Attempt 1 (initial stop): synchronous throw adds to failedStops.
    await assert.rejects(controller.stopSession(key), /sync stop failure #1/u);
    assert.equal(stopCalls, 1);

    // Attempt 2 (first retry): synchronous throw must still clear entry.retrying.
    await assert.rejects(controller.stopSession(key), /sync stop failure #2/u);
    assert.equal(stopCalls, 2);

    // Attempt 3 (next retry): succeeds and removes the entry from failedStops.
    await controller.stopAll();
    assert.equal(stopCalls, 3);
    assert.equal(fake.getStopCount(), 1);

    // Subsequent stopAll does not invoke stop() again.
    await controller.stopAll();
    assert.equal(stopCalls, 3);
  },
);
