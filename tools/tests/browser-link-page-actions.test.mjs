import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { mkdtemp, open, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const action = { type: "page_wait", frame: ["#editor"], text: "Ready", timeoutMs: 5_000 };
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
  { timeout: 10_000 },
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
  { skip: process.platform !== "darwin", timeout: 15_000 },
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
        action: { type: "page_wait", text: "Ready", timeoutMs: 10_000 },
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
  { timeout: 10_000 },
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
    const dir = await mkdtemp(join(tmpdir(), "macuse-ae-upload-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "file.bin");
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
  { timeout: 10_000 },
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
