import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import manifest from "../../browser/manifest.json" with { type: "json" };
import { storeVersion } from "../../lib/browser-install.mjs";
import { fromBrowser, linkDirectory, readFrames } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { trackServerSockets } from "./macuse-session.test-support.mjs";

const target = { css: "input" };
const press = { type: "page_press", key: "Enter" };
const scroll = { type: "page_scroll", dy: 1.25 };
const upload = { type: "page_upload", target };
const tabId = "17";
const probe = { type: "page_tabs", capabilitiesOnly: true };
const open = { type: "page_open", url: "https://example.org/" };
const evaluate = { type: "page_eval", expression: "42" };

/** @param {import("node:test").TestContext} t @param {Record<string,unknown>} [capabilities] */
async function linkedSession(t, capabilities = { pageEvalAvailable: false }) {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { path: cwd } = cleanup.use(await mkdtempDisposable("/tmp/macuse-page-"));
  const home = process.env["HOME"];
  process.env["HOME"] = cwd;
  cleanup.defer(() => {
    if (home === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = home;
    }
  });
  /** @type {Record<string, unknown>[]} */
  const steps = [];
  const server = createServer((socket) => {
    readFrames(socket, fromBrowser, (id, { step, tabId: requested }) => {
      assert.ok(isObject(step));
      steps.push(step);
      if (step["type"] === "page_tabs") {
        assert.equal(requested, undefined);
      }
      const body = Buffer.from(
        JSON.stringify({
          id,
          ...(step["type"] === "page_tabs"
            ? { browser: "Chrome", tabs: [], ...capabilities }
            : {
                tabId,
                dispatched: true,
                verified: true,
                ...(step["type"] === "page_wait" ? { matched: true } : {}),
                ...(step["type"] === "page_eval" ? { result: 42 } : {}),
              }),
        }),
      );
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      socket.end(Buffer.concat([header, body]));
    });
  });
  cleanup.defer(trackServerSockets(server));
  server.listen(join(await linkDirectory(true), "aaaaaaaaaaaaaaaa.sock"));
  await once(server, "listening");
  const session = new MacuseSession({ cwd });
  cleanup.defer(() => session.stop());
  return {
    session,
    steps,
    cwd,
    cleanup,
  };
}

nodeTest(
  "macuse_list returns healthy profiles before a stalled link exhausts the session deadline",
  async (t) => {
    const { session, cleanup } = await linkedSession(t);
    const stalled = createServer((socket) => socket.resume());
    cleanup.defer(trackServerSockets(stalled));
    stalled.listen(join(await linkDirectory(true), "bbbbbbbbbbbbbbbb.sock"));
    await once(stalled, "listening");
    const result = await session.callTool(
      "macuse_list",
      {
        includeBrowserTabs: true,
        includeApps: false,
        includeWindows: false,
      },
      { timeoutMs: 1_200 },
    );
    assert.partialDeepStrictEqual(result.structuredContent, {
      isError: false,
      browsers: [{ browserId: "aaaaaaaaaaaaaaaa", browser: "Chrome" }],
      unavailable: [{ browserId: "bbbbbbbbbbbbbbbb", error: { code: "timeout" } }],
    });
  },
);

nodeTest(
  "page_upload encodes local files in order without leaking paths or rejecting large socket frames",
  async (t) => {
    const { session, steps, cwd } = await linkedSession(t);
    const bytes = Buffer.alloc(1024 * 1024, 42);
    await writeFile(join(cwd, "Report.PDF"), bytes);
    await writeFile(join(cwd, "notes.txt"), "Hello");
    await writeFile(join(cwd, "raw"), Buffer.from([255]));
    const result = await session.callTool("macuse_act", {
      tabId,
      actions: [
        { ...upload, path: "./Report.PDF" },
        { ...upload, paths: ["~/notes.txt", "raw"] },
      ],
    });
    assert.equal(result.isError, false, result.structuredContent.error?.message);
    assert.deepEqual(
      steps.map(({ timeoutMs: _timeout, ...step }) => step),
      [
        probe,
        {
          ...upload,
          files: [
            { name: "Report.PDF", mimeType: "application/pdf", base64: bytes.toString("base64") },
          ],
        },
        {
          ...upload,
          files: [
            { name: "notes.txt", mimeType: "text/plain", base64: "SGVsbG8=" },
            { name: "raw", mimeType: "application/octet-stream", base64: "/w==" },
          ],
        },
      ],
    );
  },
);

nodeTest("one file input can receive multiple files totaling more than 25 MiB", async (t) => {
  const { session, steps, cwd } = await linkedSession(t);
  const paths = ["a", "b"];
  const size = 13 * 1024 * 1024;
  for (const name of paths) {
    await writeFile(join(cwd, name), name);
    await truncate(join(cwd, name), size);
  }
  const result = await session.callTool("macuse_act", { tabId, action: { ...upload, paths } });
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  assert.equal(steps.length, 2);
  const files = steps[1]?.["files"];
  assert.ok(Array.isArray(files));
  assert.equal(files.length, paths.length);
  for (const [index, file] of files.entries()) {
    assert.ok(isObject(file) && typeof file["base64"] === "string");
    assert.equal(file["name"], paths[index]);
    assert.equal(file["base64"].length, 4 * Math.ceil(size / 3));
    assert.equal(file["base64"].slice(0, 4), index === 0 ? "YQAA" : "YgAA");
  }
});

nodeTest("missing and collectively oversized uploads fail before dispatch", async (t) => {
  const { session, steps, cwd } = await linkedSession(t);
  const file = join(cwd, "big");
  await writeFile(file, "");
  // The data alone fits; names, selectors, JSON and per-file base64 padding must fit too.
  await truncate(file, (fromBrowser / 4) * 3 - 4);
  await writeFile(join(cwd, "small"), "1");
  for (const [paths, reason] of /** @type {const} */ ([
    [["missing"], /missing/u],
    [["small", "big"], /64 MiB/u],
  ])) {
    const { structuredContent: result } = await session.callTool("macuse_act", {
      tabId,
      actions: [{ ...upload, paths }, press],
    });
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.dispatched, false);
    assert.match(result.error?.message ?? "", reason);
  }
  assert.deepEqual(steps, [probe, probe]);
});

nodeTest(
  "older links refuse oversized text before dispatch, even with a new version label",
  async (t) => {
    const { session, steps } = await linkedSession(t, {
      extensionVersion: manifest.version,
      supportedActions: ["page_open", "page_fill"],
    });
    const { structuredContent: result } = await session.callTool("macuse_act", {
      actions: [open, { type: "page_fill", target, value: "é".repeat(524_288) }],
    });
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.error?.["code"], "unsupported_action");
    assert.match(result.error.message, /1 MiB/u);
    assert.deepEqual(steps, [probe]);
  },
);

nodeTest(
  "all linked steps reserve time for the worker to reply before socket expiry",
  async (t) => {
    const { session, steps } = await linkedSession(t);
    const url = "https://example.org/";
    const result = await session.callTool("macuse_act", {
      actions: [
        { type: "page_open", url },
        { type: "page_navigate", url },
        press,
        scroll,
        { type: "page_wait", url, timeoutMs: 1_000 },
      ],
    });
    assert.equal(result.isError, false, result.structuredContent.error?.message);
    assert.deepEqual(steps[0], probe);
    assert.equal(steps.length, 6);
    for (const step of steps.slice(1)) {
      assert.ok(
        typeof step["timeoutMs"] === "number" &&
          step["timeoutMs"] > 0 &&
          step["timeoutMs"] < 30_000,
      );
    }
    const wait = steps.at(-1);
    assert.ok(typeof wait?.["timeoutMs"] === "number" && wait["timeoutMs"] < 1_000);
  },
);

nodeTest("long list, batch and nested page deadlines survive linked dispatch", async (t) => {
  const { session, steps } = await linkedSession(t, {
    supportedActions: ["page_open", "page_wait", "page_eval"],
    pageEvalAvailable: true,
  });
  const timeoutMs = Number.MAX_SAFE_INTEGER;
  const listing = await session.callTool(
    "macuse_list",
    { includeBrowserTabs: true, includeApps: false, includeWindows: false },
    { timeoutMs },
  );
  assert.partialDeepStrictEqual(listing.structuredContent, {
    isError: false,
    browsers: [{ browserId: "aaaaaaaaaaaaaaaa", browser: "Chrome" }],
  });
  const wait = { type: "page_wait", url: open.url, timeoutMs: 2 ** 32 };
  const result = await session.callTool("macuse_act", {
    timeoutMs,
    actions: [open, wait, evaluate],
  });
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  assert.deepEqual(
    steps.map(({ type }) => type),
    ["page_tabs", "page_tabs", "page_open", "page_wait", "page_eval"],
  );
  for (const step of steps.slice(2)) {
    const budget = step["type"] === "page_wait" ? wait.timeoutMs : timeoutMs;
    assert.ok(
      typeof step["timeoutMs"] === "number" &&
        step["timeoutMs"] > budget / 2 &&
        step["timeoutMs"] < budget,
    );
  }
});

nodeTest("more navigation time never shortens the linked worker's deadline", async (t) => {
  const { session, steps } = await linkedSession(t);
  // Freeze elapsed preflight time so adjacent request budgets are comparable.
  t.mock.method(performance, "now", () => 100);
  let previous = 0;
  for (const timeoutMs of [500, 1_499, 1_500, 1_501, 30_000]) {
    const result = await session.callTool("macuse_act", { action: open, timeoutMs });
    assert.equal(result.isError, false, result.structuredContent.error?.message);
    const step = steps.at(-1);
    assert.ok(step?.["type"] === "page_open" && typeof step["timeoutMs"] === "number");
    assert.ok(
      step["timeoutMs"] >= previous,
      `${timeoutMs} ms reduced ${previous} to ${step["timeoutMs"]}`,
    );
    assert.ok(step["timeoutMs"] > timeoutMs / 2 && step["timeoutMs"] < timeoutMs);
    previous = step["timeoutMs"];
  }
});

nodeTest(
  "a legacy profile refuses the entire batch before opening a tab or reading files",
  async (t) => {
    const { session, steps } = await linkedSession(t, {});
    for (const action of [press, scroll, evaluate, { ...upload, path: "missing" }]) {
      const input =
        action.type === "page_upload"
          ? { tabId, actions: [action, press] }
          : { actions: [open, action] };
      const before = steps.length;
      const { structuredContent: result } = await session.callTool("macuse_act", input);
      assert.partialDeepStrictEqual(result, {
        isError: true,
        browserId: "aaaaaaaaaaaaaaaa",
        dispatched: false,
        outcome: "not_dispatched",
        completedCount: 0,
        totalCount: 2,
        error: { code: "unsupported_action" },
        browserFocusChanged: null,
      });
      assert.deepEqual(result.steps, []);
      assert.ok(result.error);
      assert.ok(result.error.message.includes(action.type));
      assert.match(result.error.message, /Store.*unpacked/u);
      assert.doesNotMatch(result.error.message, /outdated|out of date|stale/iu);
      assert.deepEqual(steps.slice(before), [probe]);
    }
    const before = steps.length;
    const supported = await session.callTool("macuse_act", {
      actions: [open, { type: "page_click", target }],
    });
    assert.equal(supported.isError, false, supported.structuredContent.error?.message);
    assert.deepEqual(
      steps.slice(before).map(({ type }) => type),
      ["page_tabs", "page_open", "page_click"],
    );
  },
);

nodeTest(
  "each batch uses the live action list even across version skew and eval permission changes",
  async (t) => {
    const capabilities = {
      installation: "unpacked",
      extensionVersion: "1.1.0",
      supportedActions: ["page_open", "page_press", "page_eval"],
      pageEvalAvailable: false,
    };
    const { session, steps } = await linkedSession(t, capabilities);
    const browserId = "aaaaaaaaaaaaaaaa";
    const inventory = await session.callTool("macuse_list", {
      includeBrowserTabs: true,
      includeWindows: false,
      includeApps: false,
    });
    assert.deepEqual(inventory.structuredContent["browsers"], [
      {
        ...capabilities,
        versionSkew: true,
        browserId,
        browser: "Chrome",
        tabs: [],
        supportedActions: ["page_open", "page_press"],
      },
    ]);
    assert.deepEqual(steps[0], { type: "page_tabs" });
    const pressKey = async () =>
      (await session.callTool("macuse_act", { browserId, tabId, action: press })).structuredContent;
    assert.equal((await pressKey()).isError, false);
    const missing = await session.callTool("macuse_act", { browserId, actions: [open, scroll] });
    assert.match(missing.structuredContent.error?.message ?? "", /1\.1\.0.*page_scroll.*reload/iu);
    assert.ok(
      missing.structuredContent.error?.message.includes(`expected ${manifest.version}`) === true,
    );
    capabilities.extensionVersion = "9.0";
    const denied = await session.callTool("macuse_act", { browserId, tabId, action: evaluate });
    assert.match(denied.structuredContent.error?.message ?? "", /Allow User Scripts/u);
    capabilities.pageEvalAvailable = true;
    const allowed = await session.callTool("macuse_act", { browserId, tabId, action: evaluate });
    assert.equal(allowed.isError, false, allowed.structuredContent.error?.message);
    capabilities.installation = "store";
    const store = await session.callTool("macuse_act", { browserId, tabId, action: evaluate });
    assert.match(store.structuredContent.error?.message ?? "", /Store.*unpacked/u);
    capabilities.supportedActions = [];
    assert.equal((await pressKey()).error?.["code"], "unsupported_action");
    assert.deepEqual(
      steps.slice(1).map(({ type }) => type),
      [
        "page_tabs",
        "page_press",
        "page_tabs",
        "page_tabs",
        "page_tabs",
        "page_eval",
        "page_tabs",
        "page_tabs",
      ],
    );
  },
);

nodeTest("only a valid live version and a known channel establish skew", async (t) => {
  /** @type {Record<string, unknown>} */
  const capabilities = { supportedActions: ["page_press"], pageEvalAvailable: false };
  const { session } = await linkedSession(t, capabilities);
  const parts = [...storeVersion.split("."), "0", "0", "0"].slice(0, 4);
  const padded = parts.join(".");
  const different = parts.with(3, parts[3] === "1" ? "0" : "1").join(".");
  while (parts.at(-1) === "0") {
    parts.pop();
  }
  const compact = parts.join(".");
  for (const [installation, version, extensionVersion, versionSkew] of /** @type {const} */ ([
    ["store", storeVersion, storeVersion, false],
    ["store", compact, compact, false],
    ["store", padded, padded, false],
    ["store", different, different, true],
    ["unpacked", manifest.version, manifest.version, false],
    ["unpacked", "2.0", "2.0", true],
    [undefined, "2.0", "2.0", null],
    ["store", undefined, null, null],
    ["unpacked", 1.2, null, null],
    ["store", "01.2.0", null, null],
    ["store", "1.65536", null, null],
    ["store", "0.0", null, null],
    ["store", "1.2.3.4.5", null, null],
    ["store", "1..0", null, null],
    ["store", "1.2-untrusted", null, null],
  ])) {
    Object.assign(capabilities, { installation, extensionVersion: version });
    const reply = await session.callTool("macuse_list", {
      includeBrowserTabs: true,
      includeWindows: false,
      includeApps: false,
    });
    assert.partialDeepStrictEqual(reply.structuredContent, {
      browsers: [
        {
          extensionVersion,
          versionSkew,
          installation: installation ?? "unknown",
          supportedActions: ["page_press"],
        },
      ],
    });
  }
  capabilities["extensionVersion"] = storeVersion;
  const missing = await session.callTool("macuse_act", { tabId, action: scroll });
  assert.equal(missing.structuredContent.error?.["code"], "unsupported_action");
  assert.doesNotMatch(
    missing.structuredContent.error.message,
    /mismatch|outdated|expected|older/iu,
  );
});
