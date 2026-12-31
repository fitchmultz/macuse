import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import nodeTest from "node:test";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { storeVersion } from "../../lib/browser-install.mjs";
import { listBrowsers, preflightBrowser } from "../../lib/browser-link.mjs";
import { extensionIdsByInstallation } from "../../lib/browser-wire.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  click,
  fixture,
  frame,
  legacy,
  nativeClient,
  signal,
  tab,
} from "./browser-link.test-support.mjs";

nodeTest(
  "only explicitly advertised linked actions pass preflight",
  { timeout: 10_000 },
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
    child.stdin.write(frame({ id: failedProbe["id"], error, dispatched: false }));
    assert.deepEqual(await failed, { browserId, error });
  },
);

nodeTest(
  "page_eval refusal distinguishes Store, unpacked, and unknown editions",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    for (const [installation, expected, forbidden] of /** @type {const} */ ([
      [
        "store",
        /The Chrome Web Store edition cannot run custom JavaScript\./u,
        /The extension edition is unknown\./u,
      ],
      [
        "unpacked",
        /For the unpacked extension.*Allow User Scripts/u,
        /Chrome Web Store edition cannot run|The extension edition is unknown\./u,
      ],
      [
        undefined,
        /The extension edition is unknown\. If it came from the Chrome Web Store, switch to the unpacked extension/u,
        /The Chrome Web Store edition cannot run custom JavaScript\./u,
      ],
    ])) {
      const pending = preflightBrowser(browserId, [{ type: "page_eval" }], signal());
      child.stdin.write(
        frame({ id: (await next())["id"], browser: "Chrome", tabs: [], installation }),
      );
      const { error } = await pending;
      assert.equal(error?.code, "unsupported_action");
      assert.match(error.message, /For the unpacked extension.*Allow User Scripts/u);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, forbidden);
    }
  },
);

nodeTest(
  "the host identifies legacy installations only from registered launch origins",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const unpacked = await launch({
      origin: `chrome-extension://${extensionIdsByInstallation.unpacked}/`,
    });
    const store = await launch({
      origin: `chrome-extension://${extensionIdsByInstallation.store}/`,
    });
    const other = await launch({
      origin: `chrome-extension://${extensionIdsByInstallation.store}/other`,
    });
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
    const session = new MacuseSession({ nativeClient });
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
    const session = new MacuseSession({ nativeClient });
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
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { next } = await launch();
    const session = new MacuseSession({ nativeClient });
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
