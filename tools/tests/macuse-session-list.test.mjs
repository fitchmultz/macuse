import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeClient } from "../../lib/native-client.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import {
  assertStructured,
  fixture,
  isolatedHome,
  trackServerSockets,
  writeBrowserFrame,
} from "./macuse-session.test-support.mjs";

const sampleTab = {
  tabId: "7",
  title: "Jobs",
  url: "https://example.org/jobs",
  selected: false,
  index: 1,
  browserWindowId: 2,
};
const sampleTabs = [
  sampleTab,
  { ...sampleTab, tabId: "8", title: "Home", url: "https://example.org/" },
];

/**
 * @param {import("node:test").TestContext} t
 * @param {Array<{ browserId: string, browser: string, tabs: typeof sampleTabs, extensionVersion: null, versionSkew: null, installation: string, supportedActions: readonly string[], pageEvalAvailable: boolean }>} profiles
 * @param {{ isPaused?: (profile: { browserId: string, browser: string }) => boolean }} [options]
 */
async function startLinkedProfiles(t, profiles, options = {}) {
  const { trackCleanup } = await isolatedHome(t, "macuse-list-");
  const directory = await linkDirectory(true);
  let requests = 0;
  for (const profile of profiles) {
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
        /** @type {Record<string, unknown>} */
        let payload = {
          id,
          browser: profile.browser,
          tabs: profile.tabs,
          supportedActions: profile.supportedActions,
          pageEvalAvailable: profile.pageEvalAvailable,
        };
        if (options.isPaused?.(profile) === true) {
          payload =
            requested !== undefined && requested !== profile.browser
              ? { id, browser: profile.browser, skipped: true }
              : {
                  id,
                  dispatched: false,
                  error: {
                    code: "permission_denied",
                    message: "Macuse is paused in this profile.",
                  },
                };
        }
        writeBrowserFrame(socket, payload);
      });
    });
    const closeServer = trackServerSockets(server);
    server.listen(join(directory, `${profile.browserId}.sock`));
    await once(server, "listening");
    trackCleanup(closeServer);
  }
  return { getRequests: () => requests };
}

function makeProfiles() {
  const brave = {
    browserId: "aaaaaaaaaaaaaaaa",
    browser: "Brave",
    tabs: sampleTabs,
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: pageActionNames,
    pageEvalAvailable: true,
  };
  const chrome = {
    browserId: "bbbbbbbbbbbbbbbb",
    browser: "Chrome",
    tabs: sampleTabs,
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: pageActionNames.filter((name) => name !== "page_eval"),
    pageEvalAvailable: false,
  };
  const otherBrave = { ...brave, browserId: "cccccccccccccccc" };
  return { brave, chrome, otherBrave };
}

nodeTest("list forwards omitted and explicit flags and rejects non-boolean flags", async (t) => {
  await isolatedHome(t, "macuse-list-");
  const { session, calls } = fixture({ windows: [] });
  for (const key of [
    "includeOffSpace",
    "includeBrowserTabs",
    "promptAccessibility",
    "promptScreenCapture",
    "promptAutomation",
  ]) {
    const invalid = await session.callTool("macuse_list", { [key]: "true" });
    assert.equal(invalid.structuredContent.outcome, "not_dispatched", key);
  }
  assert.equal(calls.length, 0);
  for (const params of [
    {},
    { includeOffSpace: true },
    { includeOffSpace: false },
    { includeBrowserTabs: true, promptAutomation: true, pid: 42 },
    { includeBrowserTabs: true, promptAccessibility: false, promptAutomation: false },
    { includeWindows: false, promptScreenCapture: true },
  ]) {
    assert.equal((await session.callTool("macuse_list", params)).isError, false);
    assert.deepEqual(calls.at(-1), { method: "list", params });
  }
});

nodeTest("list search accepts nonempty queries and requires one for matchMode", () => {
  const search = { query: "Notes", pid: 7, includeBrowserTabs: true };
  assert.deepEqual(validatedInput("macuse_list", search), search);
  for (const matchMode of ["contains", "exact", "prefix"]) {
    const input = { ...search, matchMode };
    assert.deepEqual(validatedInput("macuse_list", input), input);
  }
  assert.throws(() => validatedInput("macuse_list", { query: "" }), /query/u);
  assert.throws(
    () => validatedInput("macuse_list", { ...search, matchMode: "regex" }),
    /matchMode/u,
  );
  assert.throws(() => validatedInput("macuse_list", { matchMode: "exact" }), /requires query/u);
});

nodeTest(
  "list scopes linked profiles by browser family, tab search, and bypass rules",
  async (t) => {
    const { brave, chrome, otherBrave } = makeProfiles();
    const { getRequests } = await startLinkedProfiles(t, [brave, chrome, otherBrave]);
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
      requestsAtNativeList = getRequests();
      return nativeList(...args);
    };
    /** @param {Record<string, unknown>} params */
    const profiles = async (params) => {
      const result = assertStructured(await session.callTool("macuse_list", params));
      assert.deepEqual(result["windows"], windows);
      assert.ok(Array.isArray(result["browsers"]));
      return new Set(result["browsers"]);
    };

    for (const [app, expected, nativeApp] of /** @type {const} */ ([
      ["Brave", [brave, otherBrave], "Brave Browser"],
      ["bRAVE bROWSER", [brave, otherBrave], "bRAVE bROWSER"],
      ["com.brave.Browser", [brave, otherBrave], "com.brave.Browser"],
      ["CHROME", [chrome], "Google Chrome"],
      ["com.google.chrome", [chrome], "com.google.chrome"],
    ])) {
      const params = { includeBrowserTabs: true, includeWindows: true, app };
      const beforeList = getRequests();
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
        { ...brave, tabs: [sampleTab] },
        { ...otherBrave, tabs: [sampleTab] },
      ]),
    );
    assert.deepEqual(await profiles({ ...search, query: "Job" }), new Set());
    assert.equal(calls.at(-1)?.params["skipBrowserBundleIds"], undefined);
    assert.deepEqual(
      await profiles({ includeBrowserTabs: true }),
      new Set([brave, chrome, otherBrave]),
    );

    const before = getRequests();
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
    assert.equal(getRequests(), before);
  },
);

nodeTest(
  "list isolates paused profiles and recovers partial results on native failure",
  async (t) => {
    const { brave, chrome, otherBrave } = makeProfiles();
    await startLinkedProfiles(t, [brave, chrome, otherBrave], {
      isPaused: (profile) => profile.browserId === otherBrave.browserId,
    });
    const { session } = fixture({ windows: [] });
    const pausedError = {
      browserId: otherBrave.browserId,
      error: { code: "permission_denied", message: "Macuse is paused in this profile." },
    };

    const chromeOnly = assertStructured(
      await session.callTool("macuse_list", { includeBrowserTabs: true, app: "Chrome" }),
    );
    assert.deepEqual(chromeOnly["browsers"], [chrome]);
    assert.equal(chromeOnly["unavailable"], undefined);

    for (const params of [
      { includeBrowserTabs: true, app: "Brave" },
      { includeBrowserTabs: true },
    ]) {
      const mixed = assertStructured(await session.callTool("macuse_list", params));
      assert.ok(Array.isArray(mixed["browsers"]));
      assert.deepEqual(
        new Set(mixed["browsers"]),
        new Set(params.app === "Brave" ? [brave] : [brave, chrome]),
      );
      assert.deepEqual(mixed["unavailable"], [pausedError]);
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
    assert.deepEqual(noMatchingLinks["unavailable"], [...nativeFailure.unavailable, pausedError]);
  },
);

nodeTest(
  "links-only list bypasses native work except for explicit permission requests",
  async (t) => {
    await isolatedHome(t, "macuse-list-");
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
  await isolatedHome(t, "macuse-list-");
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

nodeTest(
  "a rejected profile probe reports an action failure with or without native inventory",
  async (t) => {
    await isolatedHome(t, "macuse-list-");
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
  await isolatedHome(t, "macuse-list-");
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
