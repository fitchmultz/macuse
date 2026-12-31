import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import {
  click,
  createAppleEventsFixture,
  mark,
  pinned,
  read,
  stubNativeClient,
  tabId,
  url,
  wait,
} from "./browser-pages.test-support.mjs";

nodeTest("page_wait tolerates navigation but stops on permanent tab errors", async () => {
  const { session, nativeClient } = createAppleEventsFixture();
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

nodeTest("page_wait honors matched and definitive error replies at the deadline", async () => {
  const { session, nativeClient } = createAppleEventsFixture();
  const execute = nativeClient.call;
  nativeClient.call = async (...args) => {
    const reply = await execute(...args);
    await delay(40);
    return reply;
  };
  const matched = await session.callTool("macuse_act", {
    ...pinned,
    action: { ...wait, timeoutMs: 20 },
  });
  assert.equal(matched.isError, false, matched.structuredContent.error?.message);

  const lateFailure = await runBrowserPages(
    { ...pinned, actions: [{ ...wait, timeoutMs: 20 }] },
    stubNativeClient(async () => {
      await delay(40);
      return {
        tabId,
        reply: JSON.stringify({
          error: { code: "action_failed", message: "Invalid CSS selector." },
          dispatched: false,
        }),
      };
    }),
    { signal: new AbortController().signal },
  );
  assert.partialDeepStrictEqual(lateFailure, {
    isError: true,
    error: { code: "action_failed", message: "Invalid CSS selector." },
  });
});

nodeTest("a page wait repeats only its predicate on the same pinned tab", async () => {
  const { session, document, nativeClient, calls } = createAppleEventsFixture();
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
  const { session, document, calls } = createAppleEventsFixture(transport);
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
  "transport location metadata takes precedence and never leaks script locations or stale titles",
  async () => {
    // Timeouts never present script-supplied locations as tab metadata.
    const { session: noTransport } = createAppleEventsFixture();
    const { structuredContent: missing } = await noTransport.callTool("macuse_act", {
      ...pinned,
      action: { ...wait, url: "/missing", timeoutMs: 50 },
    });
    assert.equal(missing.error?.["code"], "verification_failed");
    assert.doesNotMatch(missing.error.message, /example\.test|Fixture/u);
    assert.equal(missing.steps[0]?.["url"], undefined);
    assert.equal(missing.steps[0]?.["title"], undefined);

    // Transport location takes precedence over the script result of a matched wait.
    const tab = { url: "https://transport.example.test/", title: "Transport tab" };
    const { session: withTransport } = createAppleEventsFixture({ tab });
    const { structuredContent: matched } = await withTransport.callTool("macuse_act", {
      ...pinned,
      action: wait,
    });
    assert.partialDeepStrictEqual(matched.steps, [{ matched: true, ...tab }]);

    // A wait poll with only a new URL never keeps the previous poll's title.
    const { session: changing, nativeClient } = createAppleEventsFixture();
    const locations = [{ url: "https://example.test/old", title: "Old" }, { url }];
    nativeClient.call = async () => ({
      tabId,
      reply: '{"matched":false}',
      ...locations.shift(),
    });
    const { structuredContent: stale } = await changing.callTool("macuse_act", {
      ...pinned,
      action: { ...wait, timeoutMs: 300 },
    });
    assert.partialDeepStrictEqual(stale, {
      error: {
        code: "verification_failed",
        message: `Page wait condition not met. Last page: ${JSON.stringify({ url })}.`,
      },
      steps: [{ url, timedOut: true }],
    });
    assert.equal(stale.steps[0]?.["title"], undefined);
  },
);

for (const cause of ["caller cancellation", "batch deadline"]) {
  nodeTest(`${cause} interrupts an in-flight page wait without losing prior edits`, async () => {
    const { session, document, nativeClient, calls } = createAppleEventsFixture();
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
        await delay(2_000, undefined, { signal: waiting });
      }
      return response;
    };
    const input = {
      ...pinned,
      actions: [mark, wait, mark],
      ...(cause === "batch deadline" ? { timeoutMs: 60 } : {}),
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

nodeTest(
  "native wait deadlines report timedOut, mutating deadlines preserve unknown_outcome, and pre-dispatch aborts classify cleanly",
  async () => {
    for (const { code, message } of [
      {
        code: "unknown_outcome",
        message: "Lost browser_page reply after dispatch: Native request aborted.",
      },
      { code: "action_failed", message: "Native request aborted." },
    ]) {
      const { session, nativeClient } = createAppleEventsFixture();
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

    const { session, nativeClient } = createAppleEventsFixture();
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
    const { structuredContent: mutating } = await session.callTool("macuse_act", {
      ...pinned,
      timeoutMs: 30,
      action: click,
    });
    assert.partialDeepStrictEqual(mutating, {
      isError: true,
      dispatched: true,
      outcome: "unknown",
      error: { code: "unknown_outcome" },
      steps: [{ type: "page_click", status: "unknown", dispatched: true }],
    });

    const neverCall = stubNativeClient(async () => {
      throw new Error("should not call");
    });
    for (const [reason, expectedCode] of /** @type {const} */ ([
      [new DOMException("late", "TimeoutError"), "timeout"],
      [new DOMException("stop", "AbortError"), "action_failed"],
    ])) {
      const res = await runBrowserPages({ ...pinned, actions: [read] }, neverCall, {
        signal: AbortSignal.abort(reason),
      });
      assert.equal(res.isError, true);
      assert.ok("error" in res);
      assert.equal(res.error.code, expectedCode);
    }
  },
);
