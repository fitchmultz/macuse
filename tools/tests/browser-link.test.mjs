import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import fs, { lstat, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer, Socket } from "node:net";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { storeVersion } from "../../lib/browser-install.mjs";
import { listBrowsers, preflightBrowser, sendBrowserStep } from "../../lib/browser-link.mjs";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import {
  extensionIdsByInstallation,
  fromBrowser,
  linkDirectory,
  readFrames,
} from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { click, fixture, frame, legacy, signal, tab } from "./browser-link.test-support.mjs";

/** @param {Record<string, unknown>} request @param {string} tabId @param {string} text */
function pageReply(request, tabId, text) {
  const page = { title: tab.title, url: tab.url, text };
  const reply = frame({
    ...page,
    tabId,
    browserTabChanged: false,
    browserFocusChanged: false,
    id: request["id"],
  });
  const envelopeBytes = reply.length - frame(page).length;
  assert.deepEqual(request["step"], { type: "page_read", replyBytes: fromBrowser - envelopeBytes });
  return reply;
}

nodeTest(
  "only failed navigations on the linked Brave with a missing renderer get restart guidance",
  { skip: process.platform !== "darwin", timeout: 60_000 },
  async (t) => {
    const { launch, home } = await fixture(t);
    /** @param {string} suffix */
    const profile = async (suffix) => {
      const contents = join(home, `${suffix}.app/Contents`);
      const name = `Brave Browser Helper (${suffix})`;
      const renderer = join(
        contents,
        "Frameworks/Brave Browser Framework.framework/Versions/159.1.101.66/Helpers",
        `${name}.app/Contents/MacOS/${name}`,
      );
      await mkdir(dirname(renderer), { recursive: true });
      await writeFile(renderer, "", { mode: 0o755 });
      const link = await launch(undefined, {
        browser: join(contents, "MacOS/Brave Browser"),
        renderer,
      });
      return { ...link, renderer };
    };
    const brave = await profile("Aperitif Renderer");
    const other = await profile("Renderer");
    const failure = {
      tabId: tab.tabId,
      dispatched: true,
      browserTabChanged: false,
      browserFocusChanged: true,
      error: { code: "unknown_outcome", message: "Navigation timed out." },
    };
    /** @param {typeof brave} profile @param {string} type @param {Record<string,unknown>} reply */
    const send = async ({ child, browserId, next }, type, reply) => {
      const result = sendBrowserStep(
        { browserId, tabId: type === "page_open" ? undefined : tab.tabId },
        { type },
        t.signal,
      );
      child.stdin.write(frame({ id: (await next())["id"], ...reply }));
      return await result;
    };
    assert.deepEqual(await send(brave, "page_open", failure), {
      ...failure,
      browserId: brave.browserId,
    });
    await rm(brave.renderer);
    assert.deepEqual(await send(other, "page_open", failure), {
      ...failure,
      browserId: other.browserId,
    });
    const success = { tabId: tab.tabId, dispatched: true, verified: true };
    assert.deepEqual(await send(brave, "page_open", success), {
      ...success,
      browserId: brave.browserId,
    });
    const read = { tabId: tab.tabId, text: "Already loaded" };
    assert.deepEqual(await send(brave, "page_read", read), { ...read, browserId: brave.browserId });
    await rm(other.renderer);
    for (const [type, link] of /** @type {const} */ ([
      ["page_open", brave],
      ["page_navigate", other],
    ])) {
      const result = await send(link, type, failure);
      assert.ok(isObject(result["error"]) && typeof result["error"]["message"] === "string");
      assert.match(
        result["error"]["message"],
        /Brave.*renderer helper.*missing.*fully quit and reopen Brave.*list tabs.*inspect/iu,
      );
      assert.ok(!result["error"]["message"].includes(home));
      assert.deepEqual(result, {
        ...failure,
        error: { ...failure.error, message: result["error"]["message"] },
        browserId: link.browserId,
      });
    }
  },
);

nodeTest(
  "long UTF-8 homes link a real host across different working and temporary directories",
  { timeout: 10_000 },
  async (t) => {
    const { launch, dir } = await fixture(t, true);
    const { child, browserId, next } = await launch();
    const info = await lstat(dir);
    assert.equal(info.uid, process.getuid?.());
    assert.equal(info.mode & 0o777, 0o700);
    const listing = listBrowsers({}, signal());
    child.stdin.write(
      frame({ id: (await next())["id"], browser: "Chrome", pageEvalAvailable: false, tabs: [tab] }),
    );
    assert.deepEqual(await listing, {
      browsers: [
        {
          browserId,
          browser: "Chrome",
          pageEvalAvailable: false,
          tabs: [tab],
          extensionVersion: null,
          versionSkew: null,
          installation: "unknown",
          supportedActions: [
            "page_open",
            "page_navigate",
            "page_close",
            "page_read",
            "page_click",
            "page_fill",
            "page_select",
            "page_check",
            "page_press",
            "page_scroll",
            "page_upload",
            "page_wait",
          ],
        },
      ],
      connected: new Set(["Chrome"]),
      unavailable: [],
    });
  },
);

nodeTest(
  "only explicitly advertised linked actions pass preflight",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    for (const type of ["page_show", "page_return", "page_enter_code"]) {
      const request = preflightBrowser(browserId, [{ type }], signal());
      const probe = await next();
      assert.deepEqual(probe["step"], { type: "page_tabs", capabilitiesOnly: true });
      child.stdin.write(
        frame({
          id: probe["id"],
          browser: "Chrome",
          tabs: [],
          extensionVersion: storeVersion,
          pageEvalAvailable: true,
          supportedActions: ["page_open", "page_fill"],
        }),
      );
      const result = await request;
      assert.equal(result.error?.code, "unsupported_action");
      assert.ok(result.error.message.includes(type));
    }
    const pending = preflightBrowser(browserId, [{ type: "page_enter_code" }], signal(), tab.tabId);
    const probe = await next();
    assert.deepEqual(probe["step"], { type: "page_tabs" });
    child.stdin.write(
      frame({
        id: probe["id"],
        browser: "Chrome",
        supportedActions: pageActionNames,
        tabs: [{ ...tab, tabId: "9", selected: true, url: "https://other.test" }, tab],
      }),
    );
    assert.deepEqual(await pending, { browserId, url: tab.url, supportsChunks: true });
    const failed = preflightBrowser(browserId, [{ type: "page_enter_code" }], signal(), tab.tabId);
    const failedProbe = await next();
    const error = { code: "browser_unavailable", message: "The profile is offline." };
    child.stdin.write(
      frame({
        id: failedProbe["id"],
        error,
        dispatched: false,
      }),
    );
    assert.deepEqual(await failed, { browserId, error });
  },
);

nodeTest(
  "page_eval refusal distinguishes Store, unpacked, and unknown editions",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    for (const installation of ["store", "unpacked", undefined]) {
      const pending = preflightBrowser(browserId, [{ type: "page_eval" }], signal());
      child.stdin.write(
        frame({ id: (await next())["id"], browser: "Chrome", tabs: [], installation }),
      );
      const { error } = await pending;
      assert.equal(error?.code, "unsupported_action");
      assert.match(error.message, /For the unpacked extension.*Allow User Scripts/u);
      assert.equal(
        error.message.includes("The Chrome Web Store edition cannot run custom JavaScript."),
        installation === "store",
      );
      assert.equal(
        error.message.includes("The extension edition is unknown."),
        installation === undefined,
      );
      if (installation === undefined) {
        assert.match(
          error.message,
          /If it came from the Chrome Web Store, switch to the unpacked extension/u,
        );
      }
    }
  },
);

nodeTest(
  "the host identifies legacy installations only from registered launch origins",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const unpacked = await launch(`chrome-extension://${extensionIdsByInstallation.unpacked}/`);
    const store = await launch(`chrome-extension://${extensionIdsByInstallation.store}/`);
    const other = await launch(`chrome-extension://${extensionIdsByInstallation.store}/other`);
    const listing = listBrowsers({}, signal());
    for (const { child, next } of [unpacked, store, other]) {
      child.stdin.write(frame({ id: (await next())["id"], browser: "Chrome", tabs: [tab] }));
    }
    const { browsers } = await listing;
    assert.deepEqual(
      new Set(browsers),
      new Set([
        {
          browserId: unpacked.browserId,
          browser: "Chrome",
          tabs: [tab],
          ...legacy,
          installation: "unpacked",
        },
        {
          browserId: store.browserId,
          browser: "Chrome",
          tabs: [tab],
          ...legacy,
          installation: "store",
        },
        { browserId: other.browserId, browser: "Chrome", tabs: [tab], ...legacy },
      ]),
    );
    const session = new MacuseSession();
    for (const { child, browserId, next } of [store, unpacked]) {
      const pending = session.callTool("macuse_act", {
        browserId,
        tabId: tab.tabId,
        action: { type: "page_scroll", dy: 100 },
      });
      const request = await next();
      assert.deepEqual(request["step"], { type: "page_tabs", capabilitiesOnly: true });
      child.stdin.write(frame({ id: request["id"], browser: "Chrome", tabs: [tab] }));
      const { structuredContent: result } = await pending;
      assert.equal(result.error?.["code"], "unsupported_action");
      assert.match(
        result.error.message,
        browserId === store.browserId ? /update.*Store/iu : /reload.*unpacked/iu,
      );
    }
  },
);

nodeTest(
  "a probe pins the sole port before another connects; losing it cannot redirect a mutation",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next, socket } = await launch();
    const session = new MacuseSession();
    const input = { tabId: tab.tabId, action: click };
    const pending = session.callTool("macuse_act", input);
    const listed = await next();
    assert.deepEqual(listed["step"], { type: "page_tabs", capabilitiesOnly: true });
    const other = await launch();
    const inventory = {
      browser: "Chrome",
      tabs: [],
      browserId: other.browserId,
      tabId: "wrong",
      supportedActions: ["page_click"],
    };
    child.stdin.write(frame({ id: listed["id"], ...inventory }));
    const request = await next();
    assert.equal(request["tabId"], tab.tabId);
    assert.partialDeepStrictEqual(request["step"], click);
    child.stdin.write(
      frame({ id: request["id"], tabId: tab.tabId, dispatched: true, verified: true }),
    );
    assert.partialDeepStrictEqual((await pending).structuredContent, {
      browserId,
      tabId: tab.tabId,
      completedCount: 1,
    });
    assert.equal(
      (await session.callTool("macuse_act", input)).structuredContent.error?.["code"],
      "ambiguous_target",
    );
    const pinned = session.callTool("macuse_act", { ...input, browserId });
    const probe = await next();
    await rm(socket);
    child.stdin.write(frame({ id: probe["id"], ...inventory }));
    const failure = (await pinned).structuredContent;
    assert.equal(failure["browserId"], browserId);
    assert.equal(failure.dispatched, false);
    assert.equal(failure.outcome, "not_dispatched");
    assert.equal(failure.error?.["code"], "target_not_found");
  },
);

nodeTest(
  "preflight shares the caller's deadline and cancellation without dispatch",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { next } = await launch();
    const session = new MacuseSession();
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const pending = session.callTool(
        "macuse_act",
        { tabId: tab.tabId, action: click },
        { timeoutMs: cancel ? 2_000 : 300, signal: controller.signal },
      );
      assert.deepEqual((await next())["step"], { type: "page_tabs", capabilitiesOnly: true });
      if (cancel) {
        controller.abort();
      }
      assert.partialDeepStrictEqual((await pending).structuredContent, {
        outcome: "not_dispatched",
        dispatched: false,
        completedCount: 0,
        error: { code: cancel ? "action_failed" : "timeout" },
      });
    }
  },
);

nodeTest(
  "native messaging multiplexes clients and matches tab inventory without trusting routing fields",
  { timeout: 10_000 },
  async (t) => {
    const { launch, dir } = await fixture(t);
    assert.deepEqual(await listBrowsers({}, signal()), {
      browsers: [],
      unavailable: [],
      connected: new Set(),
    });
    const { child, browserId, next, socket } = await launch();
    assert.equal((await lstat(dir)).mode & 0o777, 0o700);
    assert.equal((await lstat(socket)).mode & 0o077, 0);
    const action = sendBrowserStep({ tabId: tab.tabId }, click, signal());
    const first = await next();
    assert.deepEqual(first, { id: first["id"], tabId: tab.tabId, step: click });
    const listing = listBrowsers({ query: "ång", matchMode: "prefix" }, signal());
    const second = await next();
    assert.notEqual(first.id, second["id"]);
    assert.deepEqual(second["step"], { type: "page_tabs" });
    const tabs = [tab, { ...tab, tabId: "9", title: "Other", url: "https://example.net/" }];
    const replies = Buffer.concat([
      frame({ id: second["id"], browser: "Brave", tabs }),
      frame({ id: first.id, tabId: tab.tabId, browserId: "wrong", dispatched: true }),
    ]);
    child.stdin.write(replies.subarray(0, 2));
    child.stdin.write(replies.subarray(2, 20));
    child.stdin.write(replies.subarray(20));
    assert.deepEqual(await listing, {
      browsers: [{ browserId, browser: "Brave", tabs: [tab], ...legacy }],
      connected: new Set(["Brave"]),
      unavailable: [],
    });
    assert.deepEqual(await action, { browserId, tabId: tab.tabId, dispatched: true });
    for (const [query, expected] of /** @type {const} */ ([
      ["BRAVE", tabs],
      ["HTTPS://EXAMPLE.ORG/", [tab]],
      ["ång", []],
    ])) {
      const list = listBrowsers({ query, matchMode: "exact" }, signal());
      child.stdin.write(frame({ id: (await next())["id"], browser: "Brave", tabs }));
      assert.deepEqual(await list, {
        browsers:
          expected.length > 0 ? [{ browserId, browser: "Brave", tabs: expected, ...legacy }] : [],
        connected: new Set(["Brave"]),
        unavailable: [],
      });
    }
    child.stdin.end();
    await once(child, "exit");
    assert.deepEqual(await readdir(dir), []);
  },
);

nodeTest(
  "tab inventory allows a cold worker to wake beyond 1.5 seconds",
  { timeout: 6_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const listing = listBrowsers({}, signal());
    const { id } = await next();
    await delay(1_650);
    child.stdin.write(frame({ id, browser: "Chrome", tabs: [tab] }));
    assert.deepEqual((await listing).browsers, [
      { browserId, browser: "Chrome", tabs: [tab], ...legacy },
    ]);
  },
);

nodeTest(
  "missing, ambiguous and oversized requests never dispatch; stale sockets do not shadow live profiles",
  { timeout: 10_000 },
  async (t) => {
    const { dir, launch } = await fixture(t);
    const first = await launch();
    const other = await launch();
    const alias = "0123456789abcdef";
    await symlink(first.socket, join(dir, `${alias}.sock`));
    for (const id of [undefined, "../nope", alias, "ffffffffffffffff"]) {
      const result = await sendBrowserStep({ browserId: id, tabId: tab.tabId }, click, signal());
      assert.equal(result["dispatched"], false);
      assert.ok(isObject(result["error"]));
      assert.equal(
        result["error"]["code"],
        id === undefined ? "ambiguous_target" : "target_not_found",
      );
    }
    const large = await sendBrowserStep(
      { browserId: first.browserId, tabId: tab.tabId },
      { type: "page_fill", value: "é".repeat(524_288) },
      signal(),
    );
    assert.equal(large["dispatched"], false);
    assert.ok(isObject(large["error"]) && large["error"]["code"] === "unsupported_action");
    const pinned = sendBrowserStep(
      { browserId: first.browserId, tabId: tab.tabId },
      click,
      signal(),
    );
    const refused = {
      error: { code: "target_not_found", message: "Tab no longer exists." },
      dispatched: false,
    };
    first.child.stdin.write(frame({ id: (await first.next())["id"], ...refused }));
    assert.deepEqual(await pinned, { browserId: first.browserId, ...refused });
    other.child.kill("SIGKILL");
    await other.exited;
    const stale = await sendBrowserStep(
      { browserId: other.browserId, tabId: tab.tabId },
      click,
      signal(),
    );
    assert.ok(isObject(stale["error"]) && stale["error"]["code"] === "target_not_found");
    assert.ok((await lstat(other.socket)).isSocket());
    const tabId = "137123456";
    const result = sendBrowserStep({ tabId }, { type: "page_read" }, signal());
    const text = "x".repeat(1_048_577);
    first.child.stdin.write(pageReply(await first.next(), tabId, text));
    assert.equal((await result)["text"], text);
    const list = listBrowsers({}, signal());
    first.child.stdin.write(frame({ id: (await first.next())["id"], browser: "Chrome", tabs: [] }));
    assert.deepEqual(await list, {
      browsers: [{ browserId: first.browserId, browser: "Chrome", tabs: [], ...legacy }],
      connected: new Set(["Chrome"]),
      unavailable: [],
    });
    assert.ok((await lstat(other.socket)).isSocket());
  },
);

nodeTest(
  "cancellation, malformed replies and port loss never replay or report a sent mutation as safe to retry",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { next, child, browserId } = await launch();
    const abort = new AbortController();
    const cancelled = sendBrowserStep({ browserId, tabId: tab.tabId }, click, abort.signal);
    const late = await next();
    abort.abort();
    assert.equal(
      (await sendBrowserStep({ browserId, tabId: tab.tabId }, click, abort.signal))["dispatched"],
      false,
    );
    const invalid = sendBrowserStep({ browserId, tabId: tab.tabId }, click, signal());
    const request = await next();
    child.stdin.write(frame({ id: late["id"], tabId: tab.tabId, dispatched: true }));
    child.stdin.write(frame({ id: request["id"], tabId: "wrong", dispatched: false }));
    const read = sendBrowserStep({ browserId, tabId: tab.tabId }, { type: "page_read" }, signal());
    pageReply(await next(), tab.tabId, "not delivered");
    let reads = 0;
    const upload = sendBrowserStep(
      { browserId, tabId: tab.tabId },
      {
        get type() {
          return ++reads === 1 ? "page_upload" : "page_read";
        },
        files: [{ name: "文.txt", base64: "eA==", type: "page_read" }],
      },
      signal(),
    );
    assert.deepEqual((await next())["step"], {
      type: "page_upload",
      files: [{ name: "文.txt", base64: "eA==", type: "page_read" }],
    });
    assert.equal(reads, 1);
    const lost = sendBrowserStep(
      { browserId, tabId: tab.tabId },
      { type: "page_read", toJSON: () => ({ type: "page_eval", expression: "1" }) },
      signal(),
    );
    assert.deepEqual((await next())["step"], { type: "page_eval", expression: "1" });
    const header = Buffer.alloc(4);
    header.writeUInt32LE(fromBrowser + 1);
    child.stdin.end(header);
    assert.equal((await read)["dispatched"], false);
    for (const result of [await cancelled, await invalid, await upload, await lost]) {
      assert.equal(result["browserId"], browserId);
      assert.equal(result["dispatched"], true);
      assert.ok(isObject(result["error"]) && result["error"]["code"] === "unknown_outcome");
    }
  },
);

nodeTest(
  "link layer rejects empty error tabId, unsafe tab ints, unverified page_open, and releases abort listener",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const abort = new AbortController();
    const emptyErrTab = sendBrowserStep({ browserId, tabId: tab.tabId }, click, abort.signal);
    const req = await next();
    child.stdin.write(
      frame({
        id: req["id"],
        tabId: "",
        dispatched: false,
        error: { code: "action_failed", message: "bad" },
      }),
    );
    const errRes = await emptyErrTab;
    assert.equal(errRes["dispatched"], true);
    assert.ok(isObject(errRes["error"]) && errRes["error"]["code"] === "unknown_outcome");
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);

    // Unsafe integer index/browserWindowId rejected in inventory.
    const unsafeList = listBrowsers({}, signal());
    child.stdin.write(
      frame({
        id: (await next())["id"],
        browser: "Chrome",
        tabs: [{ ...tab, browserWindowId: Number.MAX_SAFE_INTEGER + 1 }],
      }),
    );
    const unsafeRes = await unsafeList;
    assert.equal(unsafeRes.browsers.length, 0);
    assert.equal(unsafeRes.unavailable.length, 1);

    // page_open without dispatched: true is rejected instead of synthesizing dispatched: true.
    const unconfirmedOpen = runBrowserPages(
      { browserId, actions: [{ type: "page_open", url: "https://example.org/" }] },
      {
        call: async () => {
          throw new Error("unused");
        },
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      },
      { signal: signal() },
    );
    child.stdin.write(
      frame({
        id: (await next())["id"],
        browser: "Chrome",
        extensionVersion: storeVersion,
        installation: "store",
        pageEvalAvailable: false,
        supportedActions: pageActionNames.filter((name) => name !== "page_eval"),
        tabs: [],
      }),
    );
    child.stdin.write(frame({ id: (await next())["id"], tabId: "7" }));
    const openRes = await unconfirmedOpen;
    assert.equal(openRes.isError, true);
    assert.ok(openRes.isError);
    assert.ok("outcome" in openRes && openRes.outcome === "unknown");
  },
);

nodeTest(
  "invalid inventory timeouts reject even when there are no endpoints",
  { timeout: 5_000 },
  async (t) => {
    await fixture(t);
    for (const input of [1.5, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(listBrowsers({ timeoutMs: input }, signal()), {
        name: "RangeError",
        message: "timeoutMs must be a nonnegative safe integer.",
      });
    }
    const dir = await linkDirectory(true);
    await using server = createServer((socket) => socket.destroy());
    server.listen(join(dir, "0123456789abcdef.sock"));
    await once(server, "listening");
    await assert.rejects(listBrowsers({ timeoutMs: 1.5 }, signal()), RangeError);
  },
);

nodeTest(
  "cancelled sockets never connect, and connection errors preserve the OS code",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { browserId, socket } = await launch();
    const target = { browserId, tabId: tab.tabId };
    const connectMock = t.mock.method(
      Socket.prototype,
      "connect",
      /** @this {Socket} */ function () {
        this.destroy(Object.assign(new Error("permission denied"), { code: "EACCES" }));
        return this;
      },
    );
    const controller = new AbortController();
    const nativeLstat = fs.lstat;
    const lstatMock = t.mock.method(
      fs,
      "lstat",
      async (/** @type {import("node:fs").PathLike} */ path) => {
        const info = await nativeLstat(path);
        if (path === socket) {
          controller.abort();
        }
        return info;
      },
    );
    syncBuiltinESMExports();
    const cancelled = {
      dispatched: false,
      error: { code: "action_failed", message: "Browser request cancelled or timed out." },
    };
    try {
      assert.deepEqual(await sendBrowserStep(target, click, controller.signal), cancelled);
      assert.equal(controller.signal.aborted, true, "the endpoint lookup must have finished");
    } finally {
      lstatMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await sendBrowserStep(target, click, controller.signal), cancelled);
    assert.equal(connectMock.mock.callCount(), 0);
    const refused = await sendBrowserStep(target, click, signal());
    assert.partialDeepStrictEqual(refused, {
      dispatched: false,
      error: { code: "action_failed" },
    });
    assert.ok(isObject(refused["error"]) && typeof refused["error"]["message"] === "string");
    assert.match(refused["error"]["message"], /\bEACCES\b/u);
  },
);

nodeTest(
  "a mismatched reply destroys the socket before a matching reply in the same write",
  { timeout: 5_000 },
  async (t) => {
    await fixture(t);
    const dir = await linkDirectory(true);
    const browserId = "1234567890abcdef";
    await using server = createServer((socket) => {
      readFrames(socket, fromBrowser, (id) => {
        const reply = { tabId: tab.tabId, dispatched: true, verified: true };
        socket.end(
          Buffer.concat([frame({ ...reply, id: `wrong-${id}` }), frame({ ...reply, id })]),
        );
      });
    });
    server.listen(join(dir, `${browserId}.sock`));
    await once(server, "listening");
    assert.partialDeepStrictEqual(
      await sendBrowserStep({ browserId, tabId: tab.tabId }, click, signal()),
      { dispatched: true, error: { code: "unknown_outcome" } },
    );
  },
);
