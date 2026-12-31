import assert from "node:assert/strict";
import { once } from "node:events";
import nodeTest from "node:test";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { fixture, frame, nativeClient, signal, tab } from "./browser-link.test-support.mjs";

nodeTest(
  "private entry prompts only for a supported secure tab and reset discards late input",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const action = { type: "page_enter_code", target: { ref: "field" } };
    const input = { browserId, tabId: tab.tabId, action };
    const url = "https://login.example:8443/verify?step=2";
    /** @param {string} address @param {readonly string[]} [supportedActions] */
    const inventory = async (address, supportedActions = pageActionNames) => {
      const probe = await next();
      assert.deepEqual(probe["step"], { type: "page_tabs" });
      child.stdin.write(
        frame({
          id: probe["id"],
          browser: "Chrome",
          supportedActions,
          tabs: [
            { ...tab, tabId: "9", selected: true },
            { ...tab, url: address },
          ],
        }),
      );
    };
    /** @param {import("../../lib/macuse-session.mjs").MacuseResult} result @param {RegExp} reason */
    const refused = ({ structuredContent }, reason) => {
      assert.equal(structuredContent.outcome, "not_dispatched");
      assert.equal(structuredContent.dispatched, false);
      assert.match(structuredContent.error?.message ?? "", reason);
    };
    refused(
      await session.callTool("macuse_act", input),
      /^Private code entry requires interactive Pi or Roam with private prompts\. Have the user enter the code directly on the verified site, never in chat\.$/u,
    );
    const cancel = t.mock.fn(async () => undefined);
    const ask = () => session.callTool("macuse_act", input, { requestCode: cancel });
    const unsupported = ask();
    await inventory(url, ["page_fill"]);
    refused(await unsupported, /did not confirm support for page_enter_code/u);
    const insecure = ask();
    await inventory("http://login.example/");
    refused(await insecure, /HTTPS/u);
    assert.equal(cancel.mock.callCount(), 0);
    const cancelled = ask();
    await inventory(url);
    refused(await cancelled, /cancelled/u);
    assert.equal(cancel.mock.callCount(), 1);

    /** @type {PromiseWithResolvers<AbortSignal>} */
    const opened = Promise.withResolvers();
    /** @type {PromiseWithResolvers<string>} */
    const answer = Promise.withResolvers();
    const pending = session.callTool("macuse_act", input, {
      requestCode(_host, cancelSignal) {
        opened.resolve(cancelSignal);
        return answer.promise;
      },
    });
    await inventory(url);
    const promptSignal = await opened.promise;
    assert.equal(promptSignal.aborted, false);
    const overlapping = await Promise.race([ask(), once(child.stdout, "readable")]);
    assert.ok("structuredContent" in overlapping, "a second prompt must not probe the browser");
    refused(overlapping, /already|busy/iu);
    assert.equal(cancel.mock.callCount(), 1);
    await session.reset();
    assert.equal(promptSignal.aborted, true);
    answer.resolve("01234");
    refused(await pending, /cancelled/u);

    const requestCode = t.mock.fn(async (/** @type {string} */ _host) => "01234");
    const confirmed = session.callTool("macuse_act", input, { requestCode });
    await inventory(url);
    const probe = await next();
    assert.equal(requestCode.mock.calls[0]?.arguments[0], "login.example:8443");
    assert.deepEqual(probe["step"], { type: "page_tabs", capabilitiesOnly: true });
    child.stdin.write(
      frame({ id: probe["id"], browser: "Chrome", tabs: [], supportedActions: pageActionNames }),
    );
    const request = await next();
    assert.equal(request["tabId"], tab.tabId);
    assert.partialDeepStrictEqual(request["step"], {
      ...action,
      origin: "https://login.example:8443",
      value: "01234",
    });
    child.stdin.write(
      frame({ id: request["id"], tabId: tab.tabId, dispatched: true, verified: true }),
    );
    const result = await confirmed;
    assert.equal(result.isError, false);
    assert.equal(JSON.stringify([input, result]).includes("01234"), false);
  },
);

nodeTest(
  "private entry preserves paused-profile, timeout and host-unavailable preflight errors",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const input = {
      browserId,
      tabId: tab.tabId,
      action: { type: "page_enter_code", target: { ref: "field" } },
    };
    const requestCode = t.mock.fn(async () => "123456");
    const paused = session.callTool("macuse_act", input, { requestCode });
    const pausedProbe = await next();
    assert.deepEqual(pausedProbe["step"], { type: "page_tabs" });
    child.stdin.write(
      frame({
        id: pausedProbe["id"],
        error: { code: "permission_denied", message: "Macuse is paused in this profile." },
        dispatched: false,
      }),
    );
    const pausedResult = await paused;
    assert.equal(pausedResult.structuredContent.outcome, "not_dispatched");
    assert.equal(pausedResult.structuredContent.dispatched, false);
    assert.equal(
      pausedResult.structuredContent.error?.message,
      "Macuse is paused in this profile.",
    );
    assert.equal(requestCode.mock.callCount(), 0);

    const controller = new AbortController();
    const timedOut = session.callTool("macuse_act", input, {
      requestCode,
      signal: controller.signal,
    });
    assert.deepEqual((await next())["step"], { type: "page_tabs" });
    controller.abort(new DOMException("Timed out", "TimeoutError"));
    const timeoutResult = await timedOut;
    assert.equal(timeoutResult.structuredContent.outcome, "not_dispatched");
    assert.equal(timeoutResult.structuredContent.dispatched, false);
    assert.match(
      timeoutResult.structuredContent.error?.message ?? "",
      /Browser request cancelled or timed out/u,
    );
    assert.equal(requestCode.mock.callCount(), 0);

    const message = "Private code entry is unavailable in this host.";
    const fallback = "Private code entry unavailable. Nothing was filled.";
    for (const [error, expected] of /** @type {const} */ ([
      [Object.assign(new Error(message), { code: "code_entry_unavailable" }), message],
      [Object.assign(new Error("   "), { code: "code_entry_unavailable" }), fallback],
      [new Error(message), fallback],
    ])) {
      const pending = session.callTool("macuse_act", input, {
        requestCode: async () => {
          throw error;
        },
      });
      const probe = await next();
      assert.deepEqual(probe["step"], { type: "page_tabs" });
      child.stdin.write(
        frame({
          id: probe["id"],
          browser: "Chrome",
          supportedActions: pageActionNames,
          tabs: [tab],
        }),
      );
      const result = await pending;
      assert.equal(result.structuredContent.outcome, "not_dispatched");
      assert.equal(result.structuredContent.error?.message, expected);
    }
  },
);

nodeTest(
  "private entry keeps field data and arbitrary errors off the result",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const value = "01234567";
    const step = {
      type: "page_enter_code",
      target: { ref: "field" },
      origin: "https://example.org",
      value,
    };
    const send = () =>
      runBrowserPages({ browserId, tabId: tab.tabId, actions: [step] }, nativeClient, {
        signal: signal(),
      });
    for (const code of ["permission_denied", value]) {
      const refused = send();
      child.stdin.write(frame({ id: (await next())["id"], error: { code, message: value } }));
      const failure = await refused;
      assert.partialDeepStrictEqual(failure, { isError: true, dispatched: false });
      assert.equal(JSON.stringify(failure).includes(value), false);
    }
    for (const code of [undefined, "stale_snapshot", value]) {
      const pending = send();
      const probe = await next();
      assert.deepEqual(probe["step"], { type: "page_tabs", capabilitiesOnly: true });
      child.stdin.write(
        frame({ id: probe["id"], browser: "Chrome", tabs: [], supportedActions: pageActionNames }),
      );
      const request = await next();
      assert.equal(request["tabId"], tab.tabId);
      assert.partialDeepStrictEqual(request["step"], step);
      child.stdin.write(
        frame({
          id: request["id"],
          tabId: tab.tabId,
          verified: code === undefined,
          dispatched: code !== "stale_snapshot",
          browserFocusChanged: false,
          value,
          items: [{ value }],
          result: value,
          text: value,
          tab: { url: value, title: value },
          ...(code === undefined ? {} : { error: { code, message: value } }),
        }),
      );
      const result = await pending;
      assert.equal(JSON.stringify(result).includes(value), false);
      assert.equal(result.isError, code !== undefined);
      assert.equal(result.browserFocusChanged, false);
      if (code === undefined) {
        assert.partialDeepStrictEqual(result.steps, [{ verified: true, dispatched: true }]);
      } else {
        assert.partialDeepStrictEqual(result, {
          error: { code: code === value ? "unknown_outcome" : code },
        });
      }
    }
  },
);
