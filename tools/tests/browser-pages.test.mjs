import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import { requestAccess } from "../../lib/request-queue.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";

const act = toolByName.get("macuse_act");
assert.ok(act);
const validator = new AjvJsonSchemaValidator();
const validateInput = validator.getValidator(act.inputSchema);
const validateOutput = validator.getValidator(act.outputSchema);

const url = "https://example.test/ready";
const open = { type: "page_open", url };
const navigate = { type: "page_navigate", url };
const close = { type: "page_close" };
const show = { type: "page_show" };
const returnTab = { type: "page_return" };
const enterCode = { type: "page_enter_code", target: { ref: "field-1" } };
const read = { type: "page_read" };
const wait = { type: "page_wait", url: "/ready" };
const click = { type: "page_click", target: { ref: "button-1" } };
const mark = {
  type: "page_eval",
  expression: "({ title: document.title, marks: [++document.marks, null] })",
};
const windowId = 42;
const tabId = "175";
const pinned = { windowId, tabId };

// Replace only the Apple Events boundary. Run the exact serialized script on
// each call, with the same document but no access to the driver's module scope.
/** @param {Record<string, unknown>} [transport] */
function fixture(transport = {}) {
  const location = { href: url };
  const document = { URL: url, location, title: "Fixture", marks: 0 };
  const page = createContext({ document, location }, { codeGeneration: { strings: false } });
  runInContext("window = globalThis; document.defaultView = window", page);
  /** @type {Record<string, unknown>[]} */
  const calls = [];
  /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
  const nativeClient = {
    async call(method, params) {
      calls.push({ method, ...params });
      assert.equal(method, "browser_page");
      assert.ok(typeof params.script === "string");
      const reply = /** @type {unknown} */ (runInContext(params.script, page));
      assert.ok(typeof reply === "string");
      return {
        ...transport,
        reply,
        tabId,
        tabIndex: 2,
        browserTabChanged: false,
        focusChanged: false,
        userFocusChanged: false,
      };
    },
    async reset() {
      return {};
    },
    async stop() {
      calls.push({ method: "stop" });
    },
    status: () => ({ running: false, activeRequests: 0 }),
  };
  return { session: new MacuseSession({ nativeClient }), nativeClient, document, calls };
}

nodeTest("published page actions validate for linked profiles and pinned native tabs", () => {
  const target = { css: "input", role: "textbox", name: "Filter" };
  const frame = ["iframe#outer", "iframe#inner"];
  const actions = [
    ...["controls", "text", "links", "rows", "frames"].map((format) => ({
      type: "page_read",
      format,
      css: "main",
      query: "Active",
      start: 0,
      count: 3,
      frame,
    })),
    { type: "page_fill", target, value: "", frame },
    { type: "page_select", target: { css: "select" }, value: "Active" },
    { type: "page_check", target: { role: "checkbox", name: "Show all" }, checked: false },
    click,
    { type: "page_wait", target: { text: "Loading" }, state: "absent", timeoutMs: 500 },
    { type: "page_wait", text: "Ready" },
    wait,
    mark,
  ];
  for (const input of [
    { actions: [open, read, close] },
    { actions: [open, show, read, returnTab, close] },
    { browserId: "profile", tabId, actions: [enterCode] },
    { browserId: "profile", actions: [open, navigate, ...actions, close] },
    { browserId: "profile", tabId, actions: [navigate, read] },
    { tabId, actions },
    { ...pinned, actions, allowFocus: false, allowMutating: true, safetyNote: "Fixture" },
    { windowId, tabIndex: 1, actions },
  ]) {
    const { valid, errorMessage } = validateInput(input);
    assert.ok(valid, errorMessage);
    assert.deepEqual(validatedInput("macuse_act", input).actions, input.actions);
  }
});

nodeTest("linked presentation and private entry expose no internal wire fields", () => {
  const route = { browserId: "profile", tabId };
  const input = { ...route, action: enterCode };
  assert.deepEqual(validatedInput("macuse_act", input).actions, [enterCode]);
  for (const action of [
    { ...show, bounds: { left: 0, top: 0, width: 800, height: 600 } },
    { ...returnTab, browserWindowId: 4 },
    { ...enterCode, label: "Code" },
    { ...enterCode, origin: url },
    { ...enterCode, value: "123456" },
    { ...enterCode, frame: ["iframe"] },
    { ...enterCode, target: { ref: "" } },
    { ...enterCode, target: { css: "input" } },
    { ...enterCode, target: { ref: "field-1", role: "textbox" } },
  ]) {
    const invalid = { ...route, action };
    assert.equal(validateInput(invalid).valid, false);
    assert.throws(() => validatedInput("macuse_act", invalid));
  }
  for (const invalid of [
    { tabId, action: enterCode },
    { browserId: route.browserId, action: enterCode },
    { ...route, actions: [enterCode, read] },
    { ...route, actions: [read, enterCode] },
    { actions: [open, enterCode] },
  ]) {
    assert.throws(() => validatedInput("macuse_act", invalid));
  }
});

nodeTest("validation never infers a foreground tab or combines native and linked routes", () => {
  const browserId = "profile";
  for (const input of [
    { action: read },
    { windowId, action: read },
    { browserId, action: read },
    { tabIndex: 1, action: read },
    { windowId, tabIndex: 0, action: read },
    { windowId, tabIndex: 1.5, action: read },
    { ...pinned, tabIndex: 1, action: read },
    { ...pinned, browserId, action: read },
    { browserId, tabId, tabIndex: 1, action: read },
    { tabId, action: open },
    { actions: [open, read, open] },
    { tabId, actions: [close, read] },
    { ...pinned, action: open },
    { ...pinned, action: navigate },
    { ...pinned, action: close },
    { ...pinned, action: show },
    { ...pinned, action: returnTab },
    { ...pinned, action: enterCode },
    { action: { ...open, url: "file:///fixture" } },
    { tabId, action: { ...navigate, url: "about:blank" } },
    { ...pinned, action: { type: "click", x: 1, y: 2 } },
    { ...pinned, action: click, delivery: "session" },
    { ...pinned, action: click, snapshotId: "native" },
    { ...pinned, action: click, screenshotAfter: true },
  ]) {
    assert.throws(() => validatedInput("macuse_act", input), Error, JSON.stringify(input));
  }
});

nodeTest(
  "a mixed batch or malformed later page step refuses the entire batch before I/O",
  async () => {
    const { session, calls } = fixture();
    const native = { type: "click", x: 1, y: 2 };
    for (const actions of [
      [native, click],
      [mark, native],
      [mark, { ...click, target: "button" }],
      [mark, { ...click, target: {} }],
      [mark, { ...click, target: { ref: "button-1", css: "button" } }],
      [mark, { ...click, tabId: "other" }],
      [mark, { ...read, start: -1 }],
      [mark, { ...read, count: 0 }],
      [mark, { ...read, frame: "iframe" }],
      [mark, { type: "page_wait" }],
      [mark, { ...wait, text: "Ready" }],
      [mark, { ...wait, timeoutMs: 0 }],
      [mark, { ...wait, timeoutMs: Number.MAX_SAFE_INTEGER + 1 }],
      [mark, { ...mark, expression: "" }],
    ]) {
      const result = await session.callTool("macuse_act", { ...pinned, actions });
      assert.partialDeepStrictEqual(
        result.structuredContent,
        { isError: true, outcome: "not_dispatched", dispatched: false, completedCount: 0 },
        JSON.stringify(actions),
      );
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("only page reads and waits share the queue, including the native transport", () => {
  assert.equal(requestAccess("act", { actions: [read, wait] }), "shared");
  for (const action of [open, navigate, close, click, mark, show, returnTab, enterCode]) {
    assert.equal(requestAccess("act", { actions: [read, action] }), "exclusive");
  }
  assert.equal(requestAccess("browser_page", { mutating: false }), "shared");
  assert.equal(requestAccess("browser_page", { mutating: true }), "exclusive");
});

nodeTest(
  "Apple Events pins the resolved tab across scripts and preserves JSON results",
  async () => {
    const { session, calls, document } = fixture();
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
    assert.equal(calls[0]?.tabId, undefined);
    assert.equal(calls[1]?.tabIndex, undefined);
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
    assert.equal(result.steps[1]?.value, undefined);
  },
);

nodeTest("page_eval returns JSON null for an expression that evaluates to undefined", async () => {
  const { session, document } = fixture();
  const { structuredContent: result } = await session.callTool("macuse_act", {
    ...pinned,
    action: { type: "page_eval", expression: "void ++document.marks" },
  });
  assert.equal(result.isError, false, result.error?.message);
  assert.equal(document.marks, 1);
  assert.equal(result.steps[0]?.result, null);
});

nodeTest("Apple Events reports page_eval syntax, execution and serialization errors", async () => {
  const { session } = fixture();
  for (const [expression, reason] of /** @type {const} */ ([
    ["1 +", /unexpected token/iu],
    ["(() => {throw new Error('missing field')})()", /missing field/u],
    ["(() => {const a = {}; a.self = a; return a})()", /circular/iu],
    ["Promise.resolve(1)", /page_eval is synchronous/u],
  ])) {
    const { structuredContent: result } = await session.callTool("macuse_act", {
      windowId,
      tabIndex: 2,
      action: { type: "page_eval", expression },
    });
    assert.equal(result.error?.code, "action_failed");
    assert.match(result.error.message, reason);
    assert.notEqual(result.outcome, "unknown");
  }
});

nodeTest("page_wait tolerates navigation but stops on permanent tab errors", async () => {
  const { session, nativeClient } = fixture();
  const execute = nativeClient.call;
  const transient = [
    new NativeRpcError("target_changed", "The tab is navigating."),
    new NativeRpcError("action_failed", "Frame detached."),
    new NativeRpcError("action_failed", "The browser returned no page result."),
  ];
  nativeClient.call = async (...args) => {
    const error = transient.shift();
    if (error !== undefined) {
      throw error;
    }
    return execute(...args);
  };
  const input = { ...pinned, action: { ...wait, timeoutMs: 2_000 } };
  const result = await session.callTool("macuse_act", input);
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  for (const code of ["permission_denied", "target_not_found"]) {
    let calls = 0;
    nativeClient.call = async () => {
      calls++;
      throw new NativeRpcError(code, "Cannot access a navigating tab.");
    };
    const failed = await session.callTool("macuse_act", input);
    assert.equal(failed.structuredContent.error?.code, code);
    assert.equal(calls, 1);
  }
});

nodeTest("page_wait accepts a matched reply at the deadline", async () => {
  const { session, nativeClient } = fixture();
  const execute = nativeClient.call;
  nativeClient.call = async (...args) => {
    const reply = await execute(...args);
    await delay(40);
    return reply;
  };
  const result = await session.callTool("macuse_act", {
    ...pinned,
    action: { ...wait, timeoutMs: 20 },
  });
  assert.equal(result.isError, false, result.structuredContent.error?.message);
});

nodeTest("a page wait repeats only its predicate on the same pinned tab", async () => {
  const { session, document, nativeClient, calls } = fixture();
  const execute = nativeClient.call;
  nativeClient.call = async (...args) => {
    const reply = await execute(...args);
    if (calls.length === 2) {
      document.URL = "https://example.test/next";
      document.location.href = document.URL;
    }
    return reply;
  };
  const { structuredContent: result } = await session.callTool("macuse_act", {
    ...pinned,
    actions: [mark, { ...wait, url: "/next", timeoutMs: 2_000 }],
  });
  assert.equal(result.isError, false, result.error?.message);
  assert.equal(result.completedCount, 2);
  assert.equal(document.marks, 1);
  assert.equal(calls.length, 3);
  assert.partialDeepStrictEqual(calls, [
    { ...pinned, mutating: true },
    { ...pinned, mutating: false },
    { ...pinned, mutating: false },
  ]);
});

nodeTest("an expired page wait preserves an earlier edit and skips later mutations", async () => {
  const transport = { url: "https://login.example.test/", title: "Sign in" };
  const { session, document, calls } = fixture(transport);
  const { structuredContent: result } = await session.callTool("macuse_act", {
    ...pinned,
    actions: [mark, { ...wait, url: "/missing", timeoutMs: 50 }, mark],
  });
  assert.equal(document.marks, 1);
  assert.equal(calls.filter((call) => call.mutating === true).length, 1);
  assert.partialDeepStrictEqual(result, {
    isError: true,
    dispatched: true,
    completedCount: 1,
    totalCount: 3,
    error: { code: "verification_failed" },
    steps: [
      { type: "page_eval", status: "ok" },
      {
        type: "page_wait",
        timedOut: true,
        matched: false,
        dispatched: false,
        ...transport,
      },
    ],
  });
  assert.ok(result.error);
  assert.ok(result.error.message.includes(transport.url));
  assert.ok(result.error.message.includes(transport.title));
  assert.ok(!result.error.message.includes(url));
});

nodeTest(
  "Apple Events timeouts never present script-supplied locations as tab metadata",
  async () => {
    const { session } = fixture();
    const { structuredContent: result } = await session.callTool("macuse_act", {
      ...pinned,
      action: { ...wait, url: "/missing", timeoutMs: 50 },
    });
    assert.equal(result.error?.code, "verification_failed");
    assert.doesNotMatch(result.error.message, /example\.test|Fixture/u);
    assert.equal(result.steps[0]?.url, undefined);
    assert.equal(result.steps[0]?.title, undefined);
  },
);

nodeTest(
  "transport location takes precedence over the script result of a matched wait",
  async () => {
    const tab = { url: "https://transport.example.test/", title: "Transport tab" };
    const { session } = fixture({ tab });
    const { structuredContent: result } = await session.callTool("macuse_act", {
      ...pinned,
      action: wait,
    });
    assert.partialDeepStrictEqual(result.steps, [{ matched: true, ...tab }]);
  },
);

for (const cause of ["caller cancellation", "batch deadline"]) {
  nodeTest(`${cause} interrupts an in-flight page wait without losing prior edits`, async () => {
    const { session, document, nativeClient, calls } = fixture();
    const controller = new AbortController();
    const execute = nativeClient.call;
    /** @type {AbortSignal | undefined} */
    let waiting;
    nativeClient.call = async (...args) => {
      const response = await execute(...args);
      if (args[1].mutating === false) {
        waiting = args[2]?.signal;
        if (cause === "caller cancellation") {
          controller.abort();
        }
        // The page matched, but the native response has not reached the host.
        await delay(2_000, undefined, { signal: waiting });
      }
      return response;
    };
    const input = {
      ...pinned,
      actions: [mark, wait, mark],
      ...(cause === "batch deadline" ? { timeoutMs: 200 } : {}),
    };
    const { structuredContent: result } = await session.callTool("macuse_act", input, {
      signal: controller.signal,
    });
    assert.equal(waiting?.aborted, true);
    assert.equal(calls.length, 2);
    assert.equal(document.marks, 1);
    assert.partialDeepStrictEqual(result, {
      isError: true,
      dispatched: true,
      completedCount: 1,
      totalCount: 3,
    });
  });
}

nodeTest("only Chromium's off-screen refusal points to linked background tabs", async () => {
  const { session, nativeClient } = fixture();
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
  }
});

nodeTest("lost and malformed replies after a mutation never replay or continue", async () => {
  for (const lost of [false, true]) {
    const { session, document, nativeClient, calls } = fixture();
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
});
