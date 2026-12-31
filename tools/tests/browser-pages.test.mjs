import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import nodeTest from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import { toolByName } from "../../lib/tools.mjs";
import {
  click,
  createAppleEventsFixture,
  mark,
  pinned,
  read,
  returnTab,
  show,
  stubNativeClient,
  tabId,
  wait,
  windowId,
} from "./browser-pages.test-support.mjs";

const act = toolByName.get("macuse_act");
assert.ok(act);
const validateOutput = new AjvJsonSchemaValidator().getValidator(act.outputSchema);

nodeTest(
  "Apple Events pins the resolved tab across scripts and preserves JSON results",
  async () => {
    const { session, calls, document } = createAppleEventsFixture();
    const { structuredContent: result } = await session.callTool("macuse_act", {
      windowId,
      tabIndex: 2,
      allowFocus: false,
      actions: [wait, mark],
    });
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(calls.length, 2);
    assert.partialDeepStrictEqual(calls, [
      { method: "browser_page", windowId, tabIndex: 2, mutating: false },
      { method: "browser_page", ...pinned, mutating: true },
    ]);
    assert.equal(calls[0]?.["tabId"], undefined);
    assert.equal(calls[1]?.["tabIndex"], undefined);
    assert.equal(document.marks, 1);
    const evaluation = { title: "Fixture", marks: [1, null] };
    assert.partialDeepStrictEqual(result, {
      ...pinned,
      browserTabChanged: false,
      focusChanged: false,
      userFocusChanged: false,
      dispatched: true,
      completedCount: 2,
      totalCount: 2,
      steps: [
        { type: "page_wait", status: "ok", matched: true, dispatched: false },
        { type: "page_eval", status: "ok", result: evaluation, dispatched: true },
      ],
    });
    const { valid, errorMessage } = validateOutput(result);
    assert.ok(valid, errorMessage);
    assert.equal(result.steps[1]?.["value"], undefined);
  },
);

nodeTest(
  "page_eval normalizes undefined to null, serializes once, and handles deeply nested JSON",
  async () => {
    const { session: undefSession, document: undefDoc } = createAppleEventsFixture();
    const { structuredContent: undefResult } = await undefSession.callTool("macuse_act", {
      ...pinned,
      action: { type: "page_eval", expression: "void ++document.marks" },
    });
    assert.equal(undefResult.isError, false, undefResult.error?.message);
    assert.equal(undefDoc.marks, 1);
    assert.equal(undefResult.steps[0]?.["result"], null);

    const { session, document } = createAppleEventsFixture();
    const { structuredContent: onceResult } = await session.callTool("macuse_act", {
      ...pinned,
      action: {
        type: "page_eval",
        expression: "({ toJSON() { document.marks += 1; return { marks: document.marks }; } })",
      },
    });
    assert.equal(onceResult.isError, false, onceResult.error?.message);
    assert.equal(document.marks, 1);
    assert.deepEqual(onceResult.steps[0]?.["result"], { marks: 1 });
    const { valid, errorMessage } = validateOutput(onceResult);
    assert.ok(valid, errorMessage);

    let deep = '"ok"';
    for (let i = 0; i < 15_000; i += 1) {
      deep = `[${deep}]`;
    }
    const deepEval = await runBrowserPages(
      { ...pinned, actions: [mark] },
      stubNativeClient(async () => ({ tabId, reply: `{"result":${deep}}` })),
      { signal: new AbortController().signal },
    );
    assert.equal(deepEval.isError, false);
  },
);

nodeTest("Apple Events reports page_eval syntax, execution and serialization errors", async () => {
  const { session } = createAppleEventsFixture();
  for (const [expression, reason] of /** @type {const} */ ([
    ["1 +", /unexpected token/iu],
    ["(() => {throw new Error('missing field')})()", /missing field/u],
    ["(() => {const a = {}; a.self = a; return a})()", /circular/iu],
    ["(() => {})", /JSON-serializable/u],
    ["Symbol('x')", /JSON-serializable/u],
    ["Promise.resolve(1)", /page_eval is synchronous/u],
  ])) {
    const { structuredContent: result } = await session.callTool("macuse_act", {
      windowId,
      tabIndex: 2,
      action: { type: "page_eval", expression },
    });
    assert.equal(result.error?.["code"], "action_failed");
    assert.match(result.error.message, reason);
    assert.notEqual(result.outcome, "unknown");
  }
});

nodeTest(
  "page_select values and frame metadata pass through reply validation and output schema",
  async () => {
    const frameItem = {
      title: "Frame",
      name: "frame",
      src: "https://example.test/frame",
      sameOrigin: true,
      selector: "iframe#frame",
      id: "frame",
    };
    for (const { action, reply, expected } of [
      {
        action: { type: "page_select", target: { css: "#multi" }, value: "Beta" },
        reply: { dispatched: true, verified: true, value: "a", values: ["a", "b"] },
        expected: { dispatched: true, verified: true, value: "a", values: ["a", "b"] },
      },
      {
        action: { type: "page_read", format: "frames" },
        reply: { items: [frameItem], total: 1, hasMore: false },
        expected: { items: [frameItem], total: 1, hasMore: false },
      },
    ]) {
      const session = new MacuseSession({
        nativeClient: stubNativeClient(async (method) => {
          assert.equal(method, "browser_page");
          return {
            tabId,
            tabIndex: 2,
            browserTabChanged: false,
            browserFocusChanged: false,
            reply: JSON.stringify(reply),
          };
        }),
      });
      const { structuredContent: result } = await session.callTool("macuse_act", {
        ...pinned,
        action,
      });
      assert.equal(result.isError, false, result.error?.message);
      assert.partialDeepStrictEqual(result.steps[0], expected);
      const { valid, errorMessage } = validateOutput(result);
      assert.ok(valid, errorMessage);
    }
  },
);

nodeTest("only Chromium's off-screen refusal points to linked background tabs", async () => {
  const { session, nativeClient } = createAppleEventsFixture();
  const reason = "Chromium scripting requires an on-screen standard window.";
  for (const message of [reason, "The tab's document changed. Read the tab again."]) {
    nativeClient.call = async () => {
      throw new NativeRpcError("target_changed", message);
    };
    const { content, structuredContent: result } = await session.callTool("macuse_act", {
      ...pinned,
      action: read,
      allowFocus: false,
    });
    assert.partialDeepStrictEqual(result, {
      isError: true,
      outcome: "not_dispatched",
      error: { code: "target_changed" },
      steps: [{ type: "page_read", status: "refused", dispatched: false }],
    });
    if (message !== reason) {
      assert.equal(result.error?.message, message);
      continue;
    }
    assert.ok(result.error);
    const hint = result.error.message;
    assert.ok(hint.startsWith(reason));
    assert.match(hint, /macuse_list.*browsers\[\].*browserId.*tabId/u);
    assert.match(hint, /\/macuse-setup/u);
    assert.match(hint, /activate.*unminimize.*AppleScript.*navigate_url/u);
    assert.deepEqual(content[0], { type: "text", text: hint });

    let polls = 0;
    nativeClient.call = async () => {
      polls++;
      throw new NativeRpcError("target_changed", reason);
    };
    const waited = await session.callTool("macuse_act", {
      ...pinned,
      action: { ...wait, timeoutMs: 1_000 },
    });
    assert.equal(polls, 1);
    assert.deepEqual(waited.structuredContent.error, result.error);
    assert.partialDeepStrictEqual(waited.structuredContent.steps, [
      { type: "page_wait", status: "refused", timedOut: false },
    ]);
  }
});

nodeTest("malformed native tab identity and reply fields fail strict validation", async () => {
  const { session, nativeClient } = createAppleEventsFixture();
  for (const transportError of [false, true]) {
    nativeClient.call = async () => {
      const identity = { tabId, tabIndex: 0 };
      if (transportError) {
        throw new NativeRpcError("target_changed", "The tab moved.", identity);
      }
      return { ...identity, reply: '{"items":[]}' };
    };
    const { structuredContent: result } = await session.callTool("macuse_act", {
      windowId,
      tabIndex: 2,
      action: read,
    });
    assert.equal(result.error?.["code"], transportError ? "target_changed" : "action_failed");
    assert.equal(result["tabId"], undefined);
    assert.equal(result["tabIndex"], 2);
  }

  /** @param {Record<string, unknown>} response */
  const runNative = (response, action = read) =>
    runBrowserPages(
      { ...pinned, actions: [action] },
      stubNativeClient(async () => response),
      {
        signal: new AbortController().signal,
      },
    );

  for (const bad of [
    { reply: JSON.stringify({ items: [] }) },
    { tabId: "", reply: JSON.stringify({ items: [] }) },
  ]) {
    const res = await runNative(bad);
    assert.equal(res.isError, true);
    assert.ok("error" in res);
    assert.equal(res.error.code, "action_failed");
  }

  for (const body of [
    { items: ["bad"] },
    { items: [], total: -1 },
    { items: [], total: 1.5 },
    { items: [], hasMore: "yes" },
    { items: [], result: 1 },
    { items: [], values: ["a", 1] },
    { items: [], selector: 1 },
    { items: [], id: false },
    { dispatched: true, verified: true, count: "1" },
    { dispatched: true, verified: true, names: [123] },
    { dispatched: true, verified: true, scrollX: Infinity },
    { error: { code: "", message: "x" }, dispatched: false },
    { error: { code: "action_failed", message: "" }, dispatched: false },
  ]) {
    const action = "dispatched" in body && !("error" in body) ? click : read;
    const res = await runNative({ tabId, reply: JSON.stringify(body) }, action);
    assert.equal(res.isError, true, JSON.stringify(body));
  }
});

nodeTest(
  "page_show and page_return reject unexpected result fields on a linked route",
  async (t) => {
    const linkKey = Symbol.for("macuse.test.windowResultReply");
    /** @type {Record<string, unknown>} */
    let nextWindowReply = {};
    Object.defineProperty(globalThis, linkKey, {
      configurable: true,
      value: {
        preflight: async () => ({ browserId: "profile", supportsChunks: true }),
        send: async () => nextWindowReply,
      },
    });
    const linkStub =
      "data:text/javascript," +
      encodeURIComponent(`
      export const oversizedRequest = "oversized";
      export const isTransportDeadlineError = () => false;
      export const preflightBrowser = (...args) => globalThis[Symbol.for("macuse.test.windowResultReply")].preflight(...args);
      export const sendBrowserStep = (...args) => globalThis[Symbol.for("macuse.test.windowResultReply")].send(...args);
    `);
    const linkedPagesUrl = new URL("../../lib/browser-pages.mjs?window-result=1", import.meta.url)
      .href;
    const linkHooks = registerHooks({
      resolve(specifier, context, next) {
        return context.parentURL === linkedPagesUrl && specifier === "./browser-link.mjs"
          ? { url: linkStub, shortCircuit: true }
          : next(specifier, context);
      },
    });
    t.after(() => {
      linkHooks.deregister();
      Reflect.deleteProperty(globalThis, linkKey);
    });
    /** @returns {Promise<typeof import("../../lib/browser-pages.mjs")>} */
    const loadLinked = () => import(linkedPagesUrl);
    const linkedPages = await loadLinked();
    const client = stubNativeClient(async () => ({ displays: [], windows: [] }));
    for (const winStep of [show, returnTab]) {
      nextWindowReply = {
        browserId: "profile",
        tabId: "7",
        browserWindowId: 4,
        dispatched: true,
        verified: true,
      };
      const okRes = await linkedPages.runBrowserPages(
        { browserId: "profile", tabId: "7", actions: [winStep] },
        client,
        { signal: new AbortController().signal },
      );
      assert.equal(okRes.isError, false);
      nextWindowReply = { ...nextWindowReply, result: 1 };
      const badRes = await linkedPages.runBrowserPages(
        { browserId: "profile", tabId: "7", actions: [winStep] },
        client,
        { signal: new AbortController().signal },
      );
      assert.equal(badRes.isError, true);
      assert.ok("error" in badRes);
      assert.equal(badRes.error.code, "unknown_outcome");
      assert.match(badRes.error.message, /Missing or invalid page reply/u);
    }
  },
);

nodeTest(
  "lost replies never replay and unknown_outcome precedence distinguishes reads from mutations",
  async () => {
    for (const lost of [false, true]) {
      const { session, document, nativeClient, calls } = createAppleEventsFixture();
      const execute = nativeClient.call;
      nativeClient.call = async (...args) => {
        await execute(...args);
        if (lost) {
          throw new NativeRpcError("unknown_outcome", "Lost reply", { dispatched: true });
        }
        return { tabId, reply: "{" };
      };
      const { structuredContent: result } = await session.callTool("macuse_act", {
        ...pinned,
        actions: [mark, mark],
      });
      assert.equal(document.marks, 1);
      assert.equal(calls.length, 1);
      assert.partialDeepStrictEqual(result, {
        isError: true,
        outcome: "unknown",
        error: { code: "unknown_outcome" },
        dispatched: true,
        completedCount: 0,
        steps: [{ type: "page_eval", status: "unknown", dispatched: true }],
      });
    }

    for (const [action, expected] of /** @type {const} */ ([
      [read, { error: { code: "action_failed" }, dispatched: false, outcome: "not_dispatched" }],
      [click, { error: { code: "unknown_outcome" }, dispatched: true, outcome: "unknown" }],
    ])) {
      const reply = JSON.stringify({
        error: { code: "unknown_outcome", message: "lost" },
        dispatched: false,
      });
      const res = await runBrowserPages(
        { ...pinned, actions: [action] },
        stubNativeClient(async () => ({ tabId, reply })),
        { signal: new AbortController().signal },
      );
      assert.partialDeepStrictEqual(res, expected);
    }
  },
);
