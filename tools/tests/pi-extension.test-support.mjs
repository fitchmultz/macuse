import assert from "node:assert/strict";
import { isRecord, pick } from "./pi-test-values.test-support.mjs";

/** @typedef {import("@earendil-works/pi-coding-agent").ToolRenderers} ToolRenderers */
/** @typedef {Record<string, unknown> & { properties?: Record<string, Record<string, unknown>> }} SchemaMock */
/**
 * The tool surfaces the fixture reads. `execute` models the trailing-optional
 * runtime signature the tests call.
 *
 * @typedef {{ name: string, exposure?: string, parameters: SchemaMock, outputSchema: SchemaMock, executionMode?: string, constrainedSampling?: unknown, discovery?: boolean | undefined, promptGuidelines?: string[] | undefined, renderCall?: ToolRenderers["renderCall"], renderResult?: ToolRenderers["renderResult"], execute: (id: string, input: Record<string, unknown>, signal: undefined, update: undefined, ctx: {cwd: string, executionCwd?: string, sessionManager?: unknown}) => Promise<import("../../lib/macuse-session.mjs").MacuseResult> }} RegisteredToolMock
 */
/** @typedef {(event?: unknown, ctx?: unknown) => unknown} ExtensionHandlerMock */
/**
 * Minimal host API surface exercised by the extension fixture.
 *
 * @typedef {{
 *   registerTool: (tool: RegisteredToolMock) => void,
 *   appendEntry: (customType: string, data: unknown) => void,
 *   registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => void,
 *   on: (name: string, handler: ExtensionHandlerMock, options?: unknown) => void,
 *   events: {
 *     on: (channel: string, listener: (data: unknown) => void) => () => void,
 *     emit: (channel: string, data: unknown) => void,
 *   },
 *   getActiveTools: () => string[],
 *   getAllTools: () => { name: string, reachesTools?: unknown, deactivated?: true }[],
 *   getSettings?: () => unknown,
 *   setActiveTools: (names: string[]) => void,
 * }} PiApiMock
 */

/**
 * The extension fixture supplies only the Pi API methods Macuse uses.
 *
 * @param {unknown} value
 * @returns {value is (pi: Record<string, unknown>) => void}
 */
const isExtensionFactory = (value) => typeof value === "function";

// Use Node directly: Pi's Jiti fallback would mask broken native imports.
/** @type {unknown} */
const extensionModule = await import("../../extensions/macuse.ts");

if (!isRecord(extensionModule) || !isExtensionFactory(extensionModule["default"])) {
  assert.fail("macuse extension default export missing");
}

const extension = extensionModule["default"];

/** macuse registers its Pi surface only on macOS; the macOS CI job runs these. */
export const mac = { skip: process.platform !== "darwin" };

/**
 * @param {ReturnType<PiApiMock["getAllTools"]>} [availableTools]
 * @param {unknown} [settings]
 * @param {string} [hostId]
 */
export function extensionFixture(availableTools = [], settings, hostId = "macuse-test") {
  /** @type {{ type: "custom"; customType: string; data: unknown }[]} */
  const entries = [];
  /** @type {string[]} */
  let active = [];
  /** @type {Map<string, RegisteredToolMock>} */
  const tools = new Map();
  /** @type {Map<string, ExtensionHandlerMock>} The last handler registered for each event. */
  const handlers = new Map();
  /** @type {Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>} */
  const commands = new Map();
  /** @type {Map<string, Set<(data: unknown) => void>>} */
  const channels = new Map();
  const events = {
    /** @param {string} channel @param {(data: unknown) => void} listener */
    on(channel, listener) {
      let listeners = channels.get(channel);
      if (listeners === undefined) {
        listeners = new Set();
        channels.set(channel, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** @param {string} channel @param {unknown} data */
    emit(channel, data) {
      for (const listener of channels.get(channel) ?? []) {
        listener(data);
      }
    },
  };
  /** @type {PiApiMock} */
  const pi = {
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(name, handler, options) {
      if (name === "context_with_system") {
        assert.deepEqual(options, { readOnly: true });
      }
      handlers.set(name, handler);
    },
    events,
    getActiveTools: () => active,
    getAllTools: () => availableTools,
    ...(settings === undefined ? {} : { getSettings: () => settings }),
    setActiveTools(names) {
      active = names;
    },
  };
  const previousHost = process.env["MACUSE_HOST_ID"];
  process.env["MACUSE_HOST_ID"] = hostId;
  try {
    extension(pi);
  } finally {
    if (previousHost === undefined) {
      delete process.env["MACUSE_HOST_ID"];
    } else {
      process.env["MACUSE_HOST_ID"] = previousHost;
    }
  }
  return { tools, handlers, commands, events, entries, getActiveTools: pi.getActiveTools };
}

/** @param {import("node:test").TestContext} t @param {string} [hostId] */
export function runtimeFixture(t, hostId) {
  const fixture = extensionFixture([], undefined, hostId);
  t.after(async () => {
    await fixture.handlers.get("session_shutdown")?.();
  });
  return fixture;
}

/**
 * @param {string} tool
 * @param {Record<string, unknown>} [extra]
 * @returns {import("../../lib/macuse-session.mjs").MacuseResult}
 */
export function mockSessionResult(tool, extra = {}) {
  return {
    content: [{ type: "text", text: `${tool} ok` }],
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
 * @param {import("../../lib/macuse-session.mjs").MacuseResult} result
 * @param {"wrong_host" | "stale_snapshot"} expectedCode
 */
export function assertNotDispatchedRefusal(result, expectedCode) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.outcome, "not_dispatched");
  assert.equal(result.structuredContent.dispatched, false);
  assert.equal(pick(result, "structuredContent", "error", "code"), expectedCode);
}
