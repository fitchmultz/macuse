import assert from "node:assert/strict";
import nodeTest from "node:test";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeClient } from "../../lib/native-client.mjs";
import { toolByName } from "../../lib/tools.mjs";
import { assertStructured, fixture, trackServerSockets } from "./macuse-session.test-support.mjs";

nodeTest("list forwards includeOffSpace and leaves the default to the helper", async () => {
  const { session, calls } = fixture({ windows: [] });
  for (const params of [{}, { includeOffSpace: true }, { includeOffSpace: false }]) {
    const result = await session.callTool("macuse_list", params);
    assert.equal(result.isError, false);
    assert.deepEqual(calls.at(-1), { method: "list", params });
  }
  const invalid = await session.callTool("macuse_list", { includeOffSpace: "false" });
  assert.equal(invalid.structuredContent.outcome, "not_dispatched");
  assert.equal(calls.length, 3);
});

/** @param {import("node:test").TestContext} t */
async function isolatedListHome(t) {
  const previous = process.env["HOME"];
  const home = await mkdtemp("/tmp/macuse-list-");
  /** @type {Array<() => unknown>} */
  const cleanups = [];
  process.env["HOME"] = home;
  t.after(async () => {
    /** @type {unknown[]} */
    const errors = [];
    try {
      for (const cleanup of [...cleanups].reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      if (previous === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previous;
      }
      await rm(home, { recursive: true, force: true });
    }
    if (errors.length === 1) {
      const [only] = errors;
      throw only instanceof Error ? only : new Error(String(only));
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Test cleanup failed.");
    }
  });
  return {
    home,
    /** @type {(cleanup: () => unknown) => void} */
    trackCleanup: (cleanup) => {
      cleanups.push(cleanup);
    },
  };
}

nodeTest("list scopes linked profiles by browser family independently of tab search", async (t) => {
  const { trackCleanup } = await isolatedListHome(t);
  const directory = await linkDirectory(true);
  const tab = {
    tabId: "7",
    title: "Jobs",
    url: "https://example.org/jobs",
    selected: false,
    index: 1,
    browserWindowId: 2,
  };
  const tabs = [tab, { ...tab, tabId: "8", title: "Home", url: "https://example.org/" }];
  const brave = {
    browserId: "aaaaaaaaaaaaaaaa",
    browser: "Brave",
    tabs,
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: pageActionNames,
    pageEvalAvailable: true,
  };
  const chrome = {
    browserId: "bbbbbbbbbbbbbbbb",
    browser: "Chrome",
    tabs,
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: pageActionNames.filter((name) => name !== "page_eval"),
    pageEvalAvailable: false,
  };
  const otherBrave = { ...brave, browserId: "cccccccccccccccc" };
  let pausedBrave = false;
  let requests = 0;
  for (const profile of [brave, chrome, otherBrave]) {
    const server = createServer((socket) => {
      readFrames(socket, toBrowser, (id, request) => {
        const requested = isObject(request["step"]) ? request["step"]["browser"] : undefined;
        assert.deepEqual(
          request["step"],
          requested === undefined
            ? { type: "page_tabs" }
            : { type: "page_tabs", browser: requested },
        );
        requests++;
        // Exercise both new worker family skipping (on otherBrave) and legacy unfiltered replies (on brave).
        /** @type {Record<string, unknown>} */
        let payload = {
          id,
          browser: profile.browser,
          tabs,
          supportedActions: profile.supportedActions,
          pageEvalAvailable: profile.pageEvalAvailable,
        };
        if (profile === otherBrave && pausedBrave) {
          if (requested !== undefined && requested !== profile.browser) {
            payload = { id, browser: profile.browser, skipped: true };
          } else {
            payload = {
              id,
              dispatched: false,
              error: {
                code: "permission_denied",
                message: "Macuse is paused in this profile.",
              },
            };
          }
        }
        const body = Buffer.from(JSON.stringify(payload));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.end(Buffer.concat([header, body]));
      });
    });
    const closeProfileServer = trackServerSockets(server);
    server.listen(join(directory, `${profile.browserId}.sock`));
    await once(server, "listening");
    trackCleanup(closeProfileServer);
  }
  const windows = [
    { windowId: 42, minimized: true, browser: { tabs: [{ title: "Unlinked profile" }] } },
  ];
  const { session, calls, nativeClient } = fixture({ windows });
  const linked = assertStructured(
    await session.callTool("macuse_list", {
      includeBrowserTabs: true,
      includeApps: false,
      includeWindows: false,
      app: "Chrome",
    }),
  );
  assert.deepEqual(linked["browsers"], [chrome]);
  assert.equal(calls.length, 0);
  const nativeList = nativeClient.call;
  let requestsAtNativeList = -1;
  nativeClient.call = (...args) => {
    requestsAtNativeList = requests;
    return nativeList(...args);
  };
  /** @param {Record<string, unknown>} params */
  const profiles = async (params) => {
    const result = assertStructured(await session.callTool("macuse_list", params));
    assert.deepEqual(result["windows"], windows);
    assert.ok(Array.isArray(result["browsers"]));
    // The link directory has no guaranteed enumeration order.
    return new Set(result["browsers"]);
  };
  for (const [app, expected, nativeApp] of /** @type {const} */ ([
    ["Brave", [brave, otherBrave], "Brave Browser"],
    ["bRAVE bROWSER", [brave, otherBrave], "bRAVE bROWSER"],
    ["com.brave.Browser", [brave, otherBrave], "com.brave.Browser"],
    ["CHROME", [chrome], "Google Chrome"],
    ["Google Chrome", [chrome], "Google Chrome"],
    ["com.google.chrome", [chrome], "com.google.chrome"],
  ])) {
    const params = { includeBrowserTabs: true, includeWindows: true, app };
    const beforeList = requests;
    assert.deepEqual(await profiles(params), new Set(expected), app);
    assert.equal(
      requestsAtNativeList,
      beforeList,
      "native discovery must not wait for linked replies",
    );
    assert.deepEqual(calls.at(-1)?.params, { ...params, app: nativeApp });
  }
  const search = { includeBrowserTabs: true, app: "Brave Browser", matchMode: "exact" };
  assert.deepEqual(
    await profiles({ ...search, query: "JOBS" }),
    new Set([
      { ...brave, tabs: [tab] },
      { ...otherBrave, tabs: [tab] },
    ]),
  );
  assert.deepEqual(await profiles({ ...search, query: "Job" }), new Set());
  assert.equal(calls.at(-1)?.params["skipBrowserBundleIds"], undefined);
  assert.deepEqual(
    await profiles({ includeBrowserTabs: true }),
    new Set([brave, chrome, otherBrave]),
  );
  pausedBrave = true;
  const chromeOnly = assertStructured(
    await session.callTool("macuse_list", { includeBrowserTabs: true, app: "Chrome" }),
  );
  assert.deepEqual(chromeOnly["browsers"], [chrome]);
  assert.equal(chromeOnly["unavailable"], undefined);
  for (const params of [{ includeBrowserTabs: true, app: "Brave" }, { includeBrowserTabs: true }]) {
    const mixed = assertStructured(await session.callTool("macuse_list", params));
    assert.ok(Array.isArray(mixed["browsers"]));
    assert.deepEqual(
      new Set(mixed["browsers"]),
      new Set(params.app === "Brave" ? [brave] : [brave, chrome]),
    );
    assert.deepEqual(mixed["unavailable"], [
      {
        browserId: otherBrave.browserId,
        error: { code: "permission_denied", message: "Macuse is paused in this profile." },
      },
    ]);
  }
  const nativeFailure = {
    isError: true,
    error: { code: "permission_denied", message: "Native inventory requires accessibility." },
    unavailable: [{ pid: 42, error: { code: "timeout", message: "Window listing timed out." } }],
  };
  const failedNative = fixture(nativeFailure).session;
  const recovered = assertStructured(
    await failedNative.callTool("macuse_list", { includeBrowserTabs: true, app: "Chrome" }),
  );
  assert.equal(recovered.isError, false);
  assert.deepEqual(recovered["browsers"], [chrome]);
  assert.deepEqual(recovered["unavailable"], [
    { source: "native", error: nativeFailure.error },
    ...nativeFailure.unavailable,
  ]);
  const noMatchingLinks = assertStructured(
    await failedNative.callTool("macuse_list", {
      includeBrowserTabs: true,
      app: "Brave",
      query: "no matching tabs",
    }),
  );
  assert.equal(noMatchingLinks.isError, true);
  assert.deepEqual(noMatchingLinks.error, nativeFailure.error);
  assert.deepEqual(noMatchingLinks["unavailable"], [
    ...nativeFailure.unavailable,
    {
      browserId: otherBrave.browserId,
      error: { code: "permission_denied", message: "Macuse is paused in this profile." },
    },
  ]);
  pausedBrave = false;
  const before = requests;
  for (const app of ["Safari", "Brave Browser Helper"]) {
    assert.deepEqual(await profiles({ includeBrowserTabs: true, app }), new Set());
  }
  for (const params of [
    { includeBrowserTabs: true, pid: 42 },
    { includeBrowserTabs: true, pid: 42, app: "Brave Browser" },
    { app: "Google Chrome" },
  ]) {
    const result = await session.callTool("macuse_list", params);
    assert.equal(result.structuredContent["browsers"], undefined);
    assert.deepEqual(calls.at(-1)?.params, params);
  }
  assert.equal(requests, before);
});

nodeTest(
  "links-only list bypasses native work except for explicit permission requests",
  async (t) => {
    await isolatedListHome(t);
    const { session, calls } = fixture({});
    const params = { includeBrowserTabs: true, includeApps: false, includeWindows: false };
    const listed = assertStructured(await session.callTool("macuse_list", params));
    assert.deepEqual(listed["apps"], []);
    assert.deepEqual(listed["windows"], []);
    assert.deepEqual(listed["browsers"], []);
    assert.equal(calls.length, 0);
    const nativeStatus = t.mock.method(NativeClient.prototype, "status");
    const noNativeClient = new MacuseSession();
    assert.equal((await noNativeClient.callTool("macuse_list", params)).isError, false);
    assert.deepEqual(noNativeClient.status().native, { running: false, activeRequests: 0 });
    assert.equal(nativeStatus.mock.callCount(), 0);
    for (const key of [
      "promptAccessibility",
      "promptScreenCapture",
      "promptAutomation",
      "includeDisplays",
    ]) {
      const input = { ...params, [key]: true };
      await session.callTool("macuse_list", input);
      assert.deepEqual(calls.at(-1)?.params, input);
    }
  },
);

nodeTest("list offers browser setup only when it sees unlinked Chrome or Brave", async (t) => {
  await isolatedListHome(t);
  for (const [inventory, hint] of /** @type {const} */ ([
    [{ apps: [{ name: "Google Chrome" }] }, true],
    [{ windows: [{ bundleId: "com.brave.Browser" }] }, true],
    [{ windows: [{ appName: "Safari" }] }, false],
  ])) {
    const { session } = fixture(inventory);
    const listed = assertStructured(
      await session.callTool("macuse_list", { includeBrowserTabs: true }),
    );
    assert.equal(typeof listed["browserSetupHint"] === "string", hint);
    if (hint) {
      assert.ok(typeof listed["browserSetupHint"] === "string");
      assert.match(listed["browserSetupHint"], /\/macuse-setup.*browser install/u);
    }
  }
});

nodeTest("list preserves omitted, explicit and suppressed permission requests", async (t) => {
  await isolatedListHome(t);
  const { session, calls } = fixture({});
  const list = toolByName.get("macuse_list");
  for (const key of [
    "includeBrowserTabs",
    "promptAccessibility",
    "promptScreenCapture",
    "promptAutomation",
  ]) {
    const implicit = key === "promptAccessibility" || key === "promptAutomation";
    assert.deepEqual(
      list?.inputSchema.properties[key],
      implicit ? { type: "boolean" } : { type: "boolean", default: false },
    );
    const result = await session.callTool("macuse_list", { [key]: "true" });
    assert.equal(result.isError, true);
  }
  assert.equal(calls.length, 0);
  for (const params of [
    {},
    { includeBrowserTabs: true, promptAutomation: true, pid: 42 },
    { includeBrowserTabs: true, promptAccessibility: false, promptAutomation: false },
    { includeWindows: false, promptScreenCapture: true },
  ]) {
    assert.equal((await session.callTool("macuse_list", params)).isError, false);
    assert.deepEqual(calls.at(-1)?.params, params);
  }
});

nodeTest(
  "a rejected profile probe reports an action failure with or without native inventory",
  async (t) => {
    await isolatedListHome(t);
    await chmod(await linkDirectory(true), 0o755);
    for (const includeNative of [true, false]) {
      const { session, calls } = fixture({ apps: [] });
      const result = assertStructured(
        await session.callTool("macuse_list", {
          includeBrowserTabs: true,
          ...(includeNative ? {} : { includeApps: false, includeWindows: false }),
        }),
      );
      assert.equal(calls.length, includeNative ? 1 : 0);
      assert.equal(result.isError, true);
      assert.deepEqual(result.error, {
        code: "action_failed",
        message: "Macuse browser links require a private directory owned by this user.",
      });
    }
  },
);

nodeTest("combined list forwards the programmatic timeout to native inventory", async (t) => {
  await isolatedListHome(t);
  const { session, calls } = fixture({});
  const params = { includeBrowserTabs: true };
  for (const input of [params, { ...params, timeoutMs: 9_000 }, { ...params, pid: 42 }]) {
    assert.equal(
      (await session.callTool("macuse_list", input, { timeoutMs: 8_000 })).isError,
      false,
    );
    assert.deepEqual(calls.at(-1)?.params, { ...input, timeoutMs: 8_000 });
  }
  const expired = assertStructured(await session.callTool("macuse_list", params, { timeoutMs: 0 }));
  assert.equal(expired.error?.["code"], "timeout");
  assert.equal(calls.length, 3);
});
