import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { MACUSE_LOCALITY_DOC_KIND } from "../../lib/durable/core.mjs";

/**
 * @import { JsonValue } from "@earendil-works/pi-ai"
 * @import { MacuseResult, SessionCallOptions } from "../../lib/macuse-session.mjs"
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
/**
 * @typedef {{
 *   session: MacuseSessionLike;
 *   getCallCount: () => number;
 *   getStopCount: () => number;
 *   getLastOptions: () => SessionCallOptions | undefined;
 *   getLastDispatched: () => { tool: string; input: unknown } | undefined;
 * }} FakeSessionRecord
 */

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** @returns {MacuseDurablePrimitives} */
export function createMockPrimitives() {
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
export function requireTool(extension, name) {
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
export function makeSessionResult(
  tool,
  extra = {},
  content = [{ type: "text", text: `${tool} ok` }],
) {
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

/** @param {() => Promise<void>} [beforeLocalitySnapshot] @returns {MockDurableStore} */
export function createMockDurableStore(beforeLocalitySnapshot) {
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
export function assertNotDispatched(result, expectedCode) {
  assert.equal(result.isError, true);
  const output = result.structuredOutput;
  assert.ok(output !== undefined);
  assert.equal(output.outcome, "not_dispatched");
  assert.equal(output.dispatched, false);
  assert.equal(output.error?.["code"], expectedCode);
}

/** @param {DurableToolExecutionResult} result */
export function assertUnknownOutcome(result) {
  assert.equal(result.isError, true);
  const output = result.structuredOutput;
  assert.ok(output !== undefined);
  assert.equal(output.outcome, "unknown");
  assert.equal(output.dispatched, true);
  assert.equal(output.error?.["code"], "unknown_outcome");
}

/**
 * @param {(tool: string, input: unknown, options: unknown) => MacuseResult | Promise<MacuseResult>} [handler]
 * @returns {FakeSessionRecord}
 */
export function createFakeSession(handler) {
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
