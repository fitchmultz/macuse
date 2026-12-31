import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import fs, { lstat, readdir, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { storeVersion } from "../../lib/browser-install.mjs";
import { listBrowsers, sendBrowserStep } from "../../lib/browser-link.mjs";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { fromBrowser, linkDirectory, readFrames } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import {
  click,
  fixture,
  frame,
  legacy,
  nativeClient,
  signal,
  tab,
} from "./browser-link.test-support.mjs";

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
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
    t.mock.method(performance, "now", () => Date.now());
    const listing = listBrowsers({}, new AbortController().signal);
    const { id } = await next();
    t.mock.timers.tick(1_650);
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

    // Unsafe integer browserWindowId rejected in inventory.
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
      nativeClient,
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
    assert.ok("outcome" in openRes && openRes.outcome === "unknown");
  },
);

nodeTest(
  "cancelled sockets never connect, and connection errors preserve the OS code",
  { timeout: 5_000 },
  async (t) => {
    await fixture(t);
    const dir = await linkDirectory(true);
    const browserId = "0123456789abcdef";
    const socket = join(dir, `${browserId}.sock`);
    await using server = createServer((client) => client.destroy());
    server.listen(socket);
    await once(server, "listening");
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
