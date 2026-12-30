import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { once } from "node:events";
import { open, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import nodeTest from "node:test";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { installBrowserHost } from "../../lib/browser-install.mjs";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { fromBrowser } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { fixture, frame, legacy, nativeClient, signal, tab } from "./browser-link.test-support.mjs";

nodeTest(
  "page_wait keeps polling a frame not yet mounted on a legacy link",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const action = { type: "page_wait", frame: ["#editor"], text: "Ready", timeoutMs: 2_000 };
    const pending = session.callTool("macuse_act", { browserId, tabId: tab.tabId, action });
    child.stdin.write(frame({ id: (await next())["id"], browser: "Chrome", tabs: [], ...legacy }));
    const missing = { error: { code: "target_not_found", message: "No matching frame." } };
    for (const body of [missing, { matched: true }]) {
      const request = await Promise.race([next(), pending]);
      assert.ok(!("isError" in request), "Wait ended before frame mounted");
      assert.equal(request["tabId"], tab.tabId);
      assert.partialDeepStrictEqual(request["step"], { type: "page_wait", frame: action.frame });
      child.stdin.write(frame({ id: request["id"], tabId: tab.tabId, dispatched: false, ...body }));
    }
    assert.equal((await pending).isError, false);
  },
);

nodeTest(
  "page_wait returns discarded or frozen tab guidance without polling again",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const pending = session.callTool("macuse_act", {
      browserId,
      tabId: tab.tabId,
      action: { type: "page_wait", text: "Ready", timeoutMs: 1_000 },
    });
    child.stdin.write(frame({ id: (await next())["id"], browser: "Chrome", tabs: [tab] }));
    const request = await next();
    assert.partialDeepStrictEqual(request["step"], { type: "page_wait" });
    const error = {
      code: "target_changed",
      message:
        "This tab is discarded or frozen and cannot run page actions. Select or reload the tab in the browser, then re-run macuse_list.",
    };
    child.stdin.write(frame({ id: request["id"], tabId: tab.tabId, error, dispatched: false }));
    const result = await Promise.race([pending, next()]);
    assert.ok("structuredContent" in result && isObject(result.structuredContent));
    assert.partialDeepStrictEqual(result.structuredContent, {
      error,
      steps: [{ timedOut: false, dispatched: false }],
    });
  },
);

nodeTest(
  "linked page wait polls reuse the batch refresh and a later batch refreshes again",
  { skip: process.platform !== "darwin", timeout: 5_000 },
  async (t) => {
    const { home, launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    await installBrowserHost();
    const launcher = join(home, "Library/Application Support/macuse/macuse-browser-host");
    const original = await readFile(launcher, "utf8");
    const sentinel = "# changed after preflight";
    const session = new MacuseSession({ nativeClient });
    const wait = () =>
      session.callTool("macuse_act", {
        browserId,
        tabId: tab.tabId,
        action: { type: "page_wait", text: "Ready", timeoutMs: 2_000 },
      });
    const preflight = async () => {
      const probe = await next();
      assert.partialDeepStrictEqual(probe["step"], { type: "page_tabs" });
      assert.equal(await readFile(launcher, "utf8"), original);
      child.stdin.write(frame({ id: probe["id"], browser: "Chrome", tabs: [tab] }));
    };
    const first = wait();
    await preflight();
    const poll = await next();
    await writeFile(launcher, sentinel);
    child.stdin.write(frame({ id: poll["id"], tabId: tab.tabId, matched: false }));
    const secondPoll = await next();
    assert.partialDeepStrictEqual(secondPoll["step"], { type: "page_wait" });
    assert.equal(await readFile(launcher, "utf8"), sentinel);
    child.stdin.write(frame({ id: secondPoll["id"], tabId: tab.tabId, matched: true }));
    assert.equal((await first).isError, false);
    const second = wait();
    await preflight();
    child.stdin.write(frame({ id: (await next())["id"], tabId: tab.tabId, matched: true }));
    assert.equal((await second).isError, false);
  },
);

nodeTest(
  "linked upload rejects a boundary size before opening a read stream",
  { timeout: 5_000 },
  async (t) => {
    const { home, launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const path = join(home, "boundary.bin");
    const step = { type: "page_upload", target: { css: "#file" } };
    const envelope =
      frame({
        id: "00000000-0000-0000-0000-000000000000",
        tabId: tab.tabId,
        step: {
          ...step,
          files: [{ name: "boundary.bin", mimeType: "application/octet-stream", base64: "" }],
          timeoutMs: 0,
        },
      }).length - 4;
    await writeFile(path, "");
    await truncate(path, Math.floor((fromBrowser - envelope) / 4) * 3);
    await using file = await open(path);
    const prototype = /** @type {unknown} */ (Object.getPrototypeOf(file));
    assert.ok(isObject(prototype) && typeof prototype["createReadStream"] === "function");
    const stream = t.mock.method(
      prototype,
      "createReadStream",
      () => {
        throw new Error("Boundary upload should not open a read stream.");
      },
      {},
    );
    const result = runBrowserPages(
      { browserId, tabId: tab.tabId, actions: [{ ...step, path }] },
      nativeClient,
      { signal: signal() },
    );
    child.stdin.write(
      frame({
        id: (await next())["id"],
        browser: "Chrome",
        tabs: [tab],
        supportedActions: ["page_upload"],
      }),
    );
    const reply = await result;
    assert.partialDeepStrictEqual(reply, { isError: true, dispatched: false });
    assert.ok("error" in reply);
    assert.match(reply.error.message, /64 MiB socket limit/u);
    assert.equal(stream.mock.callCount(), 0);
  },
);

nodeTest(
  "Apple Events uploads use the native RPC string budget, not the link socket",
  async (t) => {
    const { home } = await fixture(t);
    const path = join(home, "file.bin");
    await writeFile(path, "");
    const action = { type: "page_upload", path, target: { css: "#file" } };
    const input = { windowId: 1, tabId: tab.tabId, action };
    let calls = 0;
    const session = new MacuseSession({
      nativeClient: {
        ...nativeClient,
        async call(method, params) {
          calls += 1;
          assert.equal(method, "browser_page");
          assert.ok(typeof params["script"] === "string" && params["script"].length > fromBrowser);
          return { tabId: tab.tabId, reply: JSON.stringify({ dispatched: true, verified: true }) };
        },
      },
    });
    // Base64 alone fits, but the script wrapping it cannot be serialized.
    await truncate(path, Math.floor(constants.MAX_STRING_LENGTH / 4) * 3);
    const refused = await session.callTool("macuse_act", input);
    assert.equal(refused.structuredContent.outcome, "not_dispatched");
    assert.match(refused.structuredContent.error?.message ?? "", /string limit/u);
    assert.equal(calls, 0);
    await truncate(path, (fromBrowser / 4) * 3);
    const allowed = await session.callTool("macuse_act", input);
    assert.equal(allowed.isError, false, allowed.structuredContent.error?.message);
    assert.equal(calls, 1);

    // Measure the exact envelope with a 0-byte upload, then pick a size that fits without
    // promptOnFirstUse: false (+25 bytes) but exceeds MAX_STRING_LENGTH once NativeClient adds it.
    /** @type {Record<string, unknown> | undefined} */
    let emptyParams;
    const probe = new MacuseSession({
      nativeClient: {
        ...nativeClient,
        async call(method, params) {
          assert.equal(method, "browser_page");
          emptyParams = params;
          return { tabId: tab.tabId, reply: JSON.stringify({ dispatched: true, verified: true }) };
        },
      },
    });
    await truncate(path, 0);
    const empty = await probe.callTool("macuse_act", input);
    assert.equal(empty.isError, false, empty.structuredContent.error?.message);
    assert.ok(emptyParams !== undefined);
    const baseLine = JSON.stringify({
      id: "00000000-0000-0000-0000-000000000000",
      method: "browser_page",
      params: { ...emptyParams, timeoutMs: Number.MAX_SAFE_INTEGER },
    });
    const maxEncodedWithoutPrompt =
      Math.floor((constants.MAX_STRING_LENGTH - baseLine.length - 1) / 4) * 4;
    await truncate(path, (maxEncodedWithoutPrompt / 4) * 3);
    const boundary = await session.callTool("macuse_act", input);
    assert.equal(boundary.structuredContent.outcome, "not_dispatched");
    assert.match(boundary.structuredContent.error?.message ?? "", /string limit/u);
    assert.equal(calls, 1);
  },
);

nodeTest(
  "presentation keeps the opened tab pinned and reports visibility separately from focus",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const actions = [
      { type: "page_open", url: tab.url },
      { type: "page_show" },
      { type: "page_read" },
      { type: "page_return" },
    ];
    const pending = session.callTool("macuse_act", { browserId, actions });
    child.stdin.write(
      frame({
        id: (await next())["id"],
        browser: "Chrome",
        tabs: [],
        supportedActions: pageActionNames,
      }),
    );
    const shown = { browserWindowId: 3, verified: true, dispatched: true };
    const read = { items: [], visibilityState: "visible", documentHasFocus: false };
    const returned = { ...shown, browserWindowId: tab.browserWindowId };
    for (const [i, fields] of [{ dispatched: true }, shown, read, returned].entries()) {
      const request = await next();
      assert.equal(request["tabId"], i === 0 ? undefined : tab.tabId);
      assert.ok(isObject(request["step"]));
      assert.equal(request["step"]["type"], actions[i]?.type);
      if (request["step"]["type"] === "page_show") {
        assert.partialDeepStrictEqual(request["step"]["bounds"], { left: 0, top: 24 });
      } else {
        assert.equal(request["step"]["bounds"], undefined);
      }
      child.stdin.write(
        frame({
          id: request["id"],
          tabId: tab.tabId,
          browserTabChanged: i === 1,
          browserFocusChanged: false,
          ...fields,
        }),
      );
    }
    const { structuredContent: result } = await pending;
    assert.partialDeepStrictEqual(result, {
      browserId,
      tabId: tab.tabId,
      completedCount: 4,
      browserTabChanged: true,
      browserFocusChanged: false,
      steps: [{ type: "page_open" }, shown, read, returned],
    });

    const unsafe = session.callTool("macuse_act", {
      browserId,
      tabId: tab.tabId,
      action: actions[1],
    });
    child.stdin.write(
      frame({
        id: (await next())["id"],
        browser: "Chrome",
        tabs: [tab],
        supportedActions: pageActionNames,
      }),
    );
    child.stdin.write(
      frame({
        id: (await next())["id"],
        tabId: tab.tabId,
        ...shown,
        browserWindowId: Number.MAX_SAFE_INTEGER + 1,
      }),
    );
    assert.equal((await unsafe).structuredContent.error?.["code"], "unknown_outcome");
  },
);

nodeTest(
  "private entry prompts only for a supported secure tab and reset discards late input",
  { timeout: 5_000 },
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
  { timeout: 5_000 },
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
    const timeoutProbe = await next();
    assert.deepEqual(timeoutProbe["step"], { type: "page_tabs" });
    controller.abort(new DOMException("Timed out", "TimeoutError"));
    const timeoutResult = await timedOut;
    assert.equal(timeoutResult.structuredContent.outcome, "not_dispatched");
    assert.equal(timeoutResult.structuredContent.dispatched, false);
    assert.match(
      timeoutResult.structuredContent.error?.message ?? "",
      /Browser request cancelled or timed out/u,
    );
    assert.equal(requestCode.mock.callCount(), 0);
    const unavailable = async (/** @type {() => Promise<string>} */ requestCodeError) => {
      const pending = session.callTool("macuse_act", input, {
        requestCode: requestCodeError,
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
      return pending;
    };
    const message = "Private code entry is unavailable in this host.";
    const trusted = await unavailable(async () => {
      throw Object.assign(new Error(message), { code: "code_entry_unavailable" });
    });
    assert.equal(trusted.structuredContent.outcome, "not_dispatched");
    assert.equal(trusted.structuredContent.error?.message, message);
    for (const error of [
      Object.assign(new Error("   "), { code: "code_entry_unavailable" }),
      new Error(message),
    ]) {
      const result = await unavailable(async () => {
        throw error;
      });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
      assert.equal(
        result.structuredContent.error?.message,
        "Private code entry unavailable. Nothing was filled.",
      );
    }
  },
);

nodeTest(
  "private entry keeps field data and arbitrary errors off the result",
  { timeout: 5_000 },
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
