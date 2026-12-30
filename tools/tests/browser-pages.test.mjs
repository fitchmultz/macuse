import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createContext, runInContext } from "node:vm";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { validatePageBatch } from "../../lib/browser-actions.mjs";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import { requestAccess, sessionRequestAccess } from "../../lib/request-queue.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";

const exec = promisify(execFile);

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
      assert.ok(typeof params["script"] === "string");
      const reply = /** @type {unknown} */ (runInContext(params["script"], page));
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
    assert.deepEqual(validatedInput("macuse_act", input)["actions"], input.actions);
  }
});

nodeTest("linked presentation and private entry expose no internal wire fields", () => {
  const route = { browserId: "profile", tabId };
  const input = { ...route, action: enterCode };
  assert.deepEqual(validatedInput("macuse_act", input)["actions"], [enterCode]);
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
  assert.equal(requestAccess("act", { actions: [read, wait] }), "exclusive");
  assert.equal(sessionRequestAccess("act", { actions: [read, wait] }), "shared");
  for (const action of [open, navigate, close, click, mark, show, returnTab, enterCode]) {
    assert.equal(requestAccess("act", { actions: [read, action] }), "exclusive");
    assert.equal(sessionRequestAccess("act", { actions: [read, action] }), "exclusive");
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

nodeTest("page_eval returns JSON null for an expression that evaluates to undefined", async () => {
  const { session, document } = fixture();
  const { structuredContent: result } = await session.callTool("macuse_act", {
    ...pinned,
    action: { type: "page_eval", expression: "void ++document.marks" },
  });
  assert.equal(result.isError, false, result.error?.message);
  assert.equal(document.marks, 1);
  assert.equal(result.steps[0]?.["result"], null);
});

nodeTest("page_eval serializes once and returns normalized JSON", async () => {
  const { session, document } = fixture();
  const { structuredContent: result } = await session.callTool("macuse_act", {
    ...pinned,
    action: {
      type: "page_eval",
      expression: "({ toJSON() { document.marks += 1; return { marks: document.marks }; } })",
    },
  });
  assert.equal(result.isError, false, result.error?.message);
  assert.equal(document.marks, 1);
  assert.deepEqual(result.steps[0]?.["result"], { marks: 1 });
  const { valid, errorMessage } = validateOutput(result);
  assert.ok(valid, errorMessage);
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
    const cases = [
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
    ];
    for (const { action, reply, expected } of cases) {
      const session = new MacuseSession({
        nativeClient: {
          async call(method) {
            assert.equal(method, "browser_page");
            return {
              tabId,
              tabIndex: 2,
              browserTabChanged: false,
              browserFocusChanged: false,
              reply: JSON.stringify(reply),
            };
          },
          reset: async () => ({}),
          stop: async () => undefined,
          status: () => ({ running: false, activeRequests: 0 }),
        },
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

nodeTest("Apple Events reports page_eval syntax, execution and serialization errors", async () => {
  const { session } = fixture();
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
    assert.equal(failed.structuredContent.error?.["code"], code);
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
  assert.equal(calls.filter((call) => call["mutating"] === true).length, 1);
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
    assert.equal(result.error?.["code"], "verification_failed");
    assert.doesNotMatch(result.error.message, /example\.test|Fixture/u);
    assert.equal(result.steps[0]?.["url"], undefined);
    assert.equal(result.steps[0]?.["title"], undefined);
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
      if (args[1]["mutating"] === false) {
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

nodeTest("page wait does not pair a previous title with a new URL", async () => {
  const { session, nativeClient } = fixture();
  const locations = [{ url: "https://example.test/old", title: "Old" }, { url }];
  nativeClient.call = async () => ({
    tabId,
    reply: '{"matched":false}',
    ...locations.shift(),
  });
  const { structuredContent: result } = await session.callTool("macuse_act", {
    ...pinned,
    action: { ...wait, timeoutMs: 650 },
  });
  assert.partialDeepStrictEqual(result, {
    error: {
      code: "verification_failed",
      message: `Page wait condition not met. Last page: ${JSON.stringify({ url })}.`,
    },
    steps: [{ url, timedOut: true }],
  });
  assert.equal(result.steps[0]?.["title"], undefined);
});

nodeTest("a malformed Apple Events result or error cannot pin a new tab ID", async () => {
  const { session, nativeClient } = fixture();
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

nodeTest("validatePageBatch rejects unknown page_* actions and empty-host URLs", () => {
  assert.throws(() => validatePageBatch([{ type: "page_bogus" }], { tabId }), /Unsupported/u);
  assert.throws(
    () => validatePageBatch([{ type: "page_open", url: "https://" }], {}),
    /absolute HTTP or HTTPS/u,
  );
});

nodeTest("page batches require an action and private code entry requires a linked profile", () => {
  assert.throws(() => validatePageBatch([], pinned), /at least one page action/u);
  assert.throws(
    () => validatePageBatch([enterCode], pinned),
    /page_enter_code requires a linked profile, not windowId/u,
  );
});

nodeTest(
  "native reply pinning, field validation, error normalization, and wait errors are strict",
  async () => {
    /** @param {Record<string, unknown>} response */
    const runNative = (response, action = read) =>
      runBrowserPages(
        { ...pinned, actions: [action] },
        {
          call: async () => response,
          reset: async () => ({}),
          stop: async () => undefined,
          status: () => ({ running: false, activeRequests: 0 }),
        },
        { signal: new AbortController().signal },
      );

    // #pinTab rejects empty tabId, missing identity, and invalid tabIndex.
    for (const bad of [
      { reply: JSON.stringify({ items: [] }) },
      { tabId: "", reply: JSON.stringify({ items: [] }) },
      { tabIndex: 0, reply: JSON.stringify({ items: [] }) },
    ]) {
      const res = await runNative(bad);
      assert.equal(res.isError, true);
      assert.ok("error" in res);
      assert.equal(res.error.code, "action_failed");
    }

    // Reply field type checks and nonempty error code/message.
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
    // page_show / page_return reject unexpected result fields on a linked route.
    const linkKey = Symbol.for("macuse.test.windowResultReply");
    /** @type {Record<string, unknown>} */
    let nextWindowReply = {
      browserId: "profile",
      tabId: "7",
      browserWindowId: 4,
      dispatched: true,
      verified: true,
    };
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
    try {
      /** @returns {Promise<typeof import("../../lib/browser-pages.mjs")>} */
      const loadLinked = () => import(linkedPagesUrl);
      const linkedPages = await loadLinked();
      const stubClient = {
        call: async () => ({ displays: [], windows: [] }),
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      };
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
          stubClient,
          { signal: new AbortController().signal },
        );
        assert.equal(okRes.isError, false);
        nextWindowReply = { ...nextWindowReply, result: 1 };
        const badRes = await linkedPages.runBrowserPages(
          { browserId: "profile", tabId: "7", actions: [winStep] },
          stubClient,
          { signal: new AbortController().signal },
        );
        assert.equal(badRes.isError, true);
        assert.ok("error" in badRes);
        assert.equal(badRes.error.code, "unknown_outcome");
        assert.match(badRes.error.message, /Missing or invalid page reply/u);
      }
    } finally {
      linkHooks.deregister();
      Reflect.deleteProperty(globalThis, linkKey);
    }
    // Deeply nested page_eval JSON does not overflow the call stack.
    let deep = '"ok"';
    for (let i = 0; i < 15_000; i += 1) {
      deep = `[${deep}]`;
    }
    const deepEval = await runNative({ tabId, reply: `{"result":${deep}}` }, mark);
    assert.equal(deepEval.isError, false);

    // unknown_outcome + dispatched: false precedence.
    const readUnknown = await runNative(
      {
        tabId,
        reply: JSON.stringify({
          error: { code: "unknown_outcome", message: "bad" },
          dispatched: false,
        }),
      },
      read,
    );
    assert.partialDeepStrictEqual(readUnknown, {
      error: { code: "action_failed" },
      dispatched: false,
      outcome: "not_dispatched",
    });
    const clickUnknown = await runNative(
      {
        tabId,
        reply: JSON.stringify({
          error: { code: "unknown_outcome", message: "lost" },
          dispatched: false,
        }),
      },
      click,
    );
    assert.partialDeepStrictEqual(clickUnknown, {
      error: { code: "unknown_outcome" },
      dispatched: true,
      outcome: "unknown",
    });

    // Definitive non-transport action_failed error wins even when the wait deadline elapses.
    const lateFailure = await runBrowserPages(
      { ...pinned, actions: [{ ...wait, timeoutMs: 20 }] },
      {
        call: async () => {
          await delay(40);
          return {
            tabId,
            reply: JSON.stringify({
              error: { code: "action_failed", message: "Invalid CSS selector." },
              dispatched: false,
            }),
          };
        },
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      },
      { signal: new AbortController().signal },
    );
    assert.partialDeepStrictEqual(lateFailure, {
      isError: true,
      error: { code: "action_failed", message: "Invalid CSS selector." },
    });

    // TimeoutError vs cancellation classification before dispatch.
    const timedOut = await runBrowserPages(
      { ...pinned, actions: [read] },
      {
        call: async () => {
          throw new Error("should not call");
        },
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      },
      { signal: AbortSignal.abort(new DOMException("late", "TimeoutError")) },
    );
    assert.equal(timedOut.isError, true);
    assert.ok("error" in timedOut);
    assert.equal(timedOut.error.code, "timeout");
    const cancelled = await runBrowserPages(
      { ...pinned, actions: [read] },
      {
        call: async () => {
          throw new Error("should not call");
        },
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      },
      { signal: AbortSignal.abort(new DOMException("stop", "AbortError")) },
    );
    assert.equal(cancelled.isError, true);
    assert.ok("error" in cancelled);
    assert.equal(cancelled.error.code, "action_failed");
  },
);

nodeTest(
  "page_upload rejects directories and FIFOs immediately via file handle stat",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-upload-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fifo = join(dir, "pipe");
    await exec("mkfifo", [fifo]);
    for (const path of [dir, fifo]) {
      const res = await runBrowserPages(
        { ...pinned, actions: [{ type: "page_upload", target: { css: "input" }, path }] },
        {
          call: async () => {
            throw new Error("should not dispatch");
          },
          reset: async () => ({}),
          stop: async () => undefined,
          status: () => ({ running: false, activeRequests: 0 }),
        },
        { signal: AbortSignal.timeout(2_000) },
      );
      assert.equal(res.isError, true);
      assert.ok("error" in res);
      assert.equal(res.dispatched, false);
      assert.match(res.error.message, /not a regular file/u);
    }
  },
);

nodeTest(
  "page_upload reads from the opened file handle inode even if the path is swapped after open",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-toctou-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = join(dir, "upload.txt");
    const replacement = join(dir, "replacement.txt");
    await writeFile(target, "original-content");
    await writeFile(replacement, "swapped-much-longer-content");

    const hookKey = Symbol.for("macuse.test.uploadToctou");
    let swapped = false;
    let closed = false;
    Object.defineProperty(globalThis, hookKey, {
      configurable: true,
      value: {
        target,
        replacement,
        onOpen(/** @type {import("node:fs/promises").FileHandle} */ handle) {
          swapped = true;
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            closed = true;
            return origClose();
          };
        },
      },
    });
    const wrapper =
      "data:text/javascript," +
      encodeURIComponent(`
      import { open as realOpen, rename } from "node:fs/promises";
      export async function open(file, flags) {
        const handle = await realOpen(file, flags);
        const cfg = globalThis[Symbol.for("macuse.test.uploadToctou")];
        if (cfg && file === cfg.target) {
          await rename(cfg.replacement, cfg.target);
          cfg.onOpen(handle);
        }
        return handle;
      }
    `);
    const modUrl = new URL("../../lib/browser-pages.mjs?toctou=1", import.meta.url).href;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return context.parentURL === modUrl && specifier === "node:fs/promises"
          ? { url: wrapper, shortCircuit: true }
          : next(specifier, context);
      },
    });
    t.after(() => {
      hooks.deregister();
      Reflect.deleteProperty(globalThis, hookKey);
    });
    /** @returns {Promise<typeof import("../../lib/browser-pages.mjs")>} */
    const load = () => import(modUrl);
    const isolated = await load();
    /** @type {unknown[]} */
    const sent = [];
    const res = await isolated.runBrowserPages(
      { ...pinned, actions: [{ type: "page_upload", target: { css: "input" }, path: target }] },
      {
        call: async (_method, params) => {
          sent.push(params["script"]);
          return {
            tabId,
            reply: JSON.stringify({
              dispatched: true,
              verified: true,
              count: 1,
              names: ["upload.txt"],
            }),
          };
        },
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      },
      { signal: new AbortController().signal },
    );
    assert.equal(swapped, true);
    assert.equal(closed, true);
    assert.equal(res.isError, false);
    assert.equal(await readFile(target, "utf8"), "swapped-much-longer-content");
    const script = String(sent[0]);
    assert.ok(script.includes(Buffer.from("original-content").toString("base64")));
    assert.ok(!script.includes(Buffer.from("swapped-much-longer-content").toString("base64")));
  },
);

nodeTest(
  "native page_wait reports timedOut true when wait deadline aborts with any NativeRpcError",
  async () => {
    for (const { code, message } of [
      {
        code: "unknown_outcome",
        message: "Lost browser_page reply after dispatch: Native request aborted.",
      },
      { code: "action_failed", message: "Native request aborted." },
    ]) {
      const { session, nativeClient } = fixture();
      nativeClient.call = async (_method, _params, options) => {
        const waitSignal = options?.signal;
        assert.ok(waitSignal);
        await delay(2_000, undefined, { signal: waitSignal }).catch(() => undefined);
        throw new NativeRpcError(
          code,
          message,
          { outcome: "unknown", dispatched: true },
          { cause: new Error("Native request aborted.") },
        );
      };
      const { structuredContent: result } = await session.callTool("macuse_act", {
        ...pinned,
        action: { ...wait, url: "/never", timeoutMs: 30 },
      });
      assert.partialDeepStrictEqual(result, {
        isError: true,
        outcome: "not_dispatched",
        error: { code: "verification_failed" },
        steps: [{ type: "page_wait", matched: false, timedOut: true, status: "failed" }],
      });
    }
  },
);

nodeTest(
  "batch deadline during a dispatched mutating page action preserves unknown_outcome",
  async () => {
    const { session, nativeClient } = fixture();
    nativeClient.call = async (_method, _params, options) => {
      const waitSignal = options?.signal;
      assert.ok(waitSignal);
      await delay(2_000, undefined, { signal: waitSignal }).catch(() => undefined);
      throw new NativeRpcError(
        "unknown_outcome",
        "Lost browser_page reply after dispatch: Native request aborted.",
        { outcome: "unknown", dispatched: true },
        { cause: new Error("Native request aborted.") },
      );
    };
    const { structuredContent: result } = await session.callTool("macuse_act", {
      ...pinned,
      timeoutMs: 30,
      action: click,
    });
    assert.partialDeepStrictEqual(result, {
      isError: true,
      dispatched: true,
      outcome: "unknown",
      error: { code: "unknown_outcome" },
      steps: [{ type: "page_click", status: "unknown", dispatched: true }],
    });
  },
);

nodeTest("page_upload opens and closes 120 files sequentially one handle at a time", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "macuse-upload-seq-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = await Promise.all(
    Array.from({ length: 120 }, async (_value, index) => {
      const file = join(dir, `file-${String(index).padStart(3, "0")}.txt`);
      await writeFile(file, `payload-${index}`);
      return file;
    }),
  );
  const hookKey = Symbol.for("macuse.test.uploadSequential");
  const stats = { active: 0, maxActive: 0, opened: 0, closed: 0 };
  Object.defineProperty(globalThis, hookKey, {
    configurable: true,
    value: {
      onOpen(/** @type {import("node:fs/promises").FileHandle} */ handle) {
        stats.opened++;
        stats.active++;
        if (stats.active > stats.maxActive) {
          stats.maxActive = stats.active;
        }
        const origClose = handle.close.bind(handle);
        let didClose = false;
        handle.close = async () => {
          if (!didClose) {
            didClose = true;
            stats.active--;
            stats.closed++;
          }
          return origClose();
        };
      },
    },
  });
  const wrapper =
    "data:text/javascript," +
    encodeURIComponent(`
    import { open as realOpen } from "node:fs/promises";
    export async function open(file, flags) {
      const handle = await realOpen(file, flags);
      const cfg = globalThis[Symbol.for("macuse.test.uploadSequential")];
      if (cfg) {
        cfg.onOpen(handle);
      }
      return handle;
    }
  `);
  const modUrl = new URL("../../lib/browser-pages.mjs?seq=1", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === modUrl && specifier === "node:fs/promises"
        ? { url: wrapper, shortCircuit: true }
        : next(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, hookKey);
  });
  /** @returns {Promise<typeof import("../../lib/browser-pages.mjs")>} */
  const load = () => import(modUrl);
  const isolated = await load();
  /** @type {string[]} */
  const sent = [];
  const res = await isolated.runBrowserPages(
    { ...pinned, actions: [{ type: "page_upload", target: { css: "input" }, paths }] },
    {
      call: async (_method, params) => {
        sent.push(String(params["script"]));
        return {
          tabId,
          reply: JSON.stringify({
            dispatched: true,
            verified: true,
            count: paths.length,
            names: paths.map((_, index) => `file-${String(index).padStart(3, "0")}.txt`),
          }),
        };
      },
      reset: async () => ({}),
      stop: async () => undefined,
      status: () => ({ running: false, activeRequests: 0 }),
    },
    { signal: new AbortController().signal },
  );
  assert.equal(res.isError, false);
  assert.equal(stats.opened, 120);
  assert.equal(stats.closed, 120);
  assert.equal(stats.active, 0);
  assert.equal(stats.maxActive, 1);
  assert.equal(sent.length, 1);
  const [script] = sent;
  assert.ok(script !== undefined);
  for (const index of [0, 59, 119]) {
    assert.ok(script.includes(Buffer.from(`payload-${index}`).toString("base64")));
  }
});
