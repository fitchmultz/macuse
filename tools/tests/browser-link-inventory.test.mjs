import assert from "node:assert/strict";
import { once } from "node:events";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import { listBrowsers } from "../../lib/browser-link.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import { fixture, frame, legacy, nativeClient, signal, tab } from "./browser-link.test-support.mjs";

nodeTest(
  "mixed discovery keeps matching links when native window access is denied",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const good = await launch();
    const paused = await launch();
    const denied = new NativeRpcError("permission_denied", "Enable Accessibility.");
    const call = t.mock.fn(async () => {
      throw denied;
    });
    const session = new MacuseSession({ nativeClient: { ...nativeClient, call } });
    const pausedError = { code: "permission_denied", message: "Paused in this profile." };
    /** @param {string} query */
    const list = async (query) => {
      const pending = session.callTool("macuse_list", {
        includeBrowserTabs: true,
        app: "Chrome",
        query,
      });
      const request = await good.next();
      assert.deepEqual(request["step"], { type: "page_tabs", browser: "Chrome" });
      good.child.stdin.write(
        frame({ id: request["id"], browser: "Chrome", browserId: "wrong", tabs: [tab] }),
      );
      paused.child.stdin.write(
        frame({ id: (await paused.next())["id"], error: pausedError, dispatched: false }),
      );
      return pending;
    };
    const result = await list("example.org");
    assert.equal(result.isError, false);
    const listed = result.structuredContent;
    assert.equal(listed.error, null);
    assert.equal(listed["windows"], undefined);
    assert.equal(listed["permissions"], undefined);
    assert.deepEqual(listed["browsers"], [
      { browserId: good.browserId, browser: "Chrome", tabs: [tab], ...legacy },
    ]);
    assert.partialDeepStrictEqual(listed["unavailable"], [
      { source: "native", error: { code: denied.code, message: denied.message } },
      { browserId: paused.browserId, error: pausedError },
    ]);
    assert.match(JSON.stringify(result.content), /Native inventory unavailable/u);
    const missed = await list("missing");
    assert.equal(missed.isError, true);
    assert.deepEqual(missed.structuredContent.error, {
      code: denied.code,
      message: denied.message,
    });
    assert.equal(call.mock.callCount(), 2);
  },
);

nodeTest(
  "a mixed list preserves a lost native reply whether the browser replied or was cancelled",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, next } = await launch();
    const session = new MacuseSession({
      nativeClient: {
        ...nativeClient,
        async call(_method, _params, options) {
          assert.ok(options?.signal);
          await once(options.signal, "abort");
          await setImmediate();
          throw new NativeRpcError("unknown_outcome", "Lost list reply.", { dispatched: true });
        },
      },
    });
    const params = { includeBrowserTabs: true, promptAutomation: true };
    const pending = session.callTool("macuse_list", params, { timeoutMs: 500 });
    child.stdin.write(frame({ id: (await next())["id"], browser: "Chrome", tabs: [tab] }));
    const expected = {
      isError: true,
      outcome: "unknown",
      dispatched: true,
      error: { code: "unknown_outcome", message: "Lost list reply." },
    };
    assert.partialDeepStrictEqual((await pending).structuredContent, expected);
    const controller = new AbortController();
    const cancelled = session.callTool("macuse_list", params, { signal: controller.signal });
    await next();
    controller.abort();
    assert.partialDeepStrictEqual((await cancelled).structuredContent, expected);
  },
);

nodeTest(
  "linked browser list cancellation after a probe does not claim it never started",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    for (const [reason, expectedCode, expectedMessage] of /** @type {const} */ ([
      [new DOMException("stop", "AbortError"), undefined, "Browser list request cancelled."],
      [new DOMException("deadline", "TimeoutError"), "timeout", "Browser list request timed out."],
    ])) {
      const { child, next } = await launch();
      const session = new MacuseSession({ nativeClient });
      const controller = new AbortController();
      const pending = session.callTool(
        "macuse_list",
        { includeBrowserTabs: true, includeWindows: false, includeApps: false },
        { signal: controller.signal },
      );
      assert.deepEqual((await next())["step"], { type: "page_tabs" });
      controller.abort(reason);
      const result = await pending;
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.outcome, null);
      assert.equal(result.structuredContent.dispatched, null);
      assert.equal(result.structuredContent.error?.["code"], expectedCode);
      assert.equal(result.structuredContent.error?.message, expectedMessage);
      assert.doesNotMatch(JSON.stringify(result), /This operation was aborted|deadline|stop/u);
      child.stdin.end();
      await once(child, "exit");
    }
  },
);

nodeTest(
  "one failed profile cannot hide matching tabs or the other inventory failures",
  { timeout: 15_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const good = await launch();
    const refused = await launch();
    const malformed = await launch();
    const lost = await launch();
    const stalled = await launch();
    const listing = listBrowsers({ query: "example.org", timeoutMs: 500 }, signal());
    const error = { code: "permission_denied", message: "Cannot read tabs." };
    refused.child.stdin.write(
      frame({ id: (await refused.next())["id"], error, dispatched: false }),
    );
    malformed.child.stdin.write(
      frame({
        id: (await malformed.next())["id"],
        browser: "Brave",
        tabs: [{ ...tab, index: 0 }],
      }),
    );
    await lost.next();
    lost.child.stdin.end();
    await stalled.next();
    good.child.stdin.write(
      frame({
        id: (await good.next())["id"],
        browser: "Chrome",
        tabs: [tab, { ...tab, tabId: "8", url: "" }],
      }),
    );
    const { browsers, unavailable } = await listing;
    assert.deepEqual(browsers, [
      { browserId: good.browserId, browser: "Chrome", tabs: [tab], ...legacy },
    ]);
    assert.equal(unavailable.length, 4);
    const failures = new Map(unavailable.map((entry) => [entry.browserId, entry.error]));
    assert.deepEqual(failures.get(refused.browserId), error);
    assert.equal(failures.get(malformed.browserId)?.code, "action_failed");
    assert.equal(failures.get(lost.browserId)?.code, "action_failed");
    assert.equal(failures.get(stalled.browserId)?.code, "timeout");

    const caller = new AbortController();
    const cancelled = listBrowsers({}, caller.signal);
    await stalled.next();
    caller.abort(new DOMException("Caller deadline", "TimeoutError"));
    await assert.rejects(cancelled, { name: "TimeoutError", message: "Caller deadline" });
  },
);
