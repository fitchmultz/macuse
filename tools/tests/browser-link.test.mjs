import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import fs, {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  rmdir,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { connect, createServer, Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { text as streamText } from "node:stream/consumers";
import nodeTest from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { installBrowserHost, storeVersion } from "../../lib/browser-install.mjs";
import { listBrowsers, preflightBrowser, sendBrowserStep } from "../../lib/browser-link.mjs";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import {
  chunkMaxTotal,
  extensionIdsByInstallation,
  fromBrowser,
  linkDirectory,
  readFrames,
} from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";

const host = fileURLToPath(new URL("../macuse-browser-host.mjs", import.meta.url));
// Give ps real parent/child relationships and synthetic launch paths without starting a browser.
const fakeBrowser = `
  import { spawn } from "node:child_process";
  const renderer = spawn(process.execPath, ["-e", "process.stdin.resume()"], { argv0: process.argv[2] });
  const host = spawn(process.execPath, [process.argv[1]], { stdio: "inherit" });
  process.once("SIGTERM", () => host.kill());
  host.once("exit", () => renderer.kill());
`;
const tab = {
  tabId: "7",
  title: "Ångström",
  url: "https://example.org/",
  selected: false,
  index: 1,
  browserWindowId: 2,
};
const click = { type: "page_click", target: { name: "☀️" } };
const signal = () => AbortSignal.timeout(5_000);
const legacy = {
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
    "page_wait",
  ],
};

/** @param {unknown} message */
function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** @param {Record<string, unknown>} request @param {string} tabId @param {string} text */
function pageReply(request, tabId, text) {
  const page = { title: tab.title, url: tab.url, text };
  const reply = frame({
    ...page,
    tabId,
    browserTabChanged: false,
    browserFocusChanged: false,
    id: request.id,
  });
  const envelopeBytes = reply.length - frame(page).length;
  assert.deepEqual(request.step, { type: "page_read", replyBytes: fromBrowser - envelopeBytes });
  return reply;
}

/** @param {import('node:stream').Readable} output */
async function* requests(output) {
  let bytes = Buffer.alloc(0);
  for await (const block of output) {
    assert.ok(Buffer.isBuffer(block));
    bytes = Buffer.concat([bytes, block]);
    while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE()) {
      const end = 4 + bytes.readUInt32LE();
      const message = /** @type {unknown} */ (JSON.parse(bytes.toString("utf8", 4, end)));
      assert.ok(isObject(message) && typeof message.id === "string");
      yield message;
      bytes = bytes.subarray(end);
    }
  }
}

/** @param {import('node:test').TestContext} t @param {boolean} [longHome] */
async function fixture(t, longHome = false) {
  const previous = process.env.HOME;
  /** @type {{home?: string, dir?: string}} */
  const dirs = {};
  /** @type {{child: import('node:child_process').ChildProcessWithoutNullStreams, exited: Promise<unknown[]>}[]} */
  const children = [];
  t.after(async () => {
    if (previous === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previous;
    }
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      await exited;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    if (dirs.home !== undefined) {
      await rm(dirs.home, { recursive: true, force: true });
    }
    if (
      longHome &&
      dirs.dir !== undefined &&
      dirs.home !== undefined &&
      !dirs.dir.startsWith(`${dirs.home}/`)
    ) {
      await rmdir(dirs.dir);
    }
  });
  const home = await mkdtemp(longHome ? `/tmp/macuse-link-${"界".repeat(8)}` : "/tmp/macuse-link-");
  dirs.home = home;
  process.env.HOME = home;
  const dir = longHome
    ? await linkDirectory(true)
    : join(home, "Library", "Application Support", "macuse", "links");
  dirs.dir = dir;
  /** @param {string} [origin] @param {{browser:string,renderer:string}} [paths] @param {string} [preload] */
  const launch = async (origin, paths, preload) => {
    const names = new Set(await readdir(dir).catch(() => []));
    const args = origin === undefined ? [host] : [host, origin];
    if (preload !== undefined) {
      args.unshift("--import", preload);
    }
    const child = spawn(
      process.execPath,
      paths === undefined
        ? args
        : ["--input-type=module", "--eval", fakeBrowser, host, paths.renderer],
      {
        argv0: paths?.browser ?? process.execPath,
        cwd: home,
        env: { ...process.env, TMPDIR: home },
      },
    );
    const exited = once(child, "exit");
    children.push({ child, exited });
    const messages = requests(child.stdout);
    const next = async () => {
      const result = await messages.next();
      assert.ok(result.done !== true);
      return result.value;
    };
    assert.deepEqual(await next(), { id: "" });
    const socket = (await readdir(dir)).find((name) => name.endsWith(".sock") && !names.has(name));
    assert.ok(socket !== undefined, "the ready host must have bound a new socket");
    return { child, exited, browserId: socket.slice(0, -5), next, socket: join(dir, socket) };
  };
  return { launch, dir, home };
}

nodeTest(
  "only failed navigations on the linked Brave with a missing renderer get restart guidance",
  { skip: process.platform !== "darwin", timeout: 15_000 },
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
        signal(),
      );
      child.stdin.write(frame({ id: (await next()).id, ...reply }));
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
      assert.ok(isObject(result.error) && typeof result.error.message === "string");
      assert.match(
        result.error.message,
        /Brave.*renderer helper.*missing.*fully quit and reopen Brave.*list tabs.*inspect/iu,
      );
      assert.ok(!result.error.message.includes(home));
      assert.deepEqual(result, {
        ...failure,
        error: { ...failure.error, message: result.error.message },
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
      frame({ id: (await next()).id, browser: "Chrome", pageEvalAvailable: false, tabs: [tab] }),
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
      assert.deepEqual(probe.step, { type: "page_tabs", capabilitiesOnly: true });
      child.stdin.write(
        frame({
          id: probe.id,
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
    assert.deepEqual(probe.step, { type: "page_tabs" });
    child.stdin.write(
      frame({
        id: probe.id,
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
        id: failedProbe.id,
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
        frame({ id: (await next()).id, browser: "Chrome", tabs: [], installation }),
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

/** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
const nativeClient = {
  async call(method) {
    assert.equal(method, "list");
    return { displays: [{ visibleFrame: { x: 0, y: 24, width: 1440, height: 800 } }], windows: [] };
  },
  async reset() {
    return {};
  },
  async stop() {
    return;
  },
  status: () => ({ running: false, activeRequests: 0 }),
};

nodeTest(
  "page_wait keeps polling a frame not yet mounted on a legacy link",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const { child, browserId, next } = await launch();
    const session = new MacuseSession({ nativeClient });
    const action = { type: "page_wait", frame: ["#editor"], text: "Ready", timeoutMs: 2_000 };
    const pending = session.callTool("macuse_act", { browserId, tabId: tab.tabId, action });
    child.stdin.write(frame({ id: (await next()).id, browser: "Chrome", tabs: [], ...legacy }));
    const missing = { error: { code: "target_not_found", message: "No matching frame." } };
    for (const body of [missing, { matched: true }]) {
      const request = await Promise.race([next(), pending]);
      assert.ok(!("isError" in request), "Wait ended before frame mounted");
      assert.equal(request.tabId, tab.tabId);
      assert.partialDeepStrictEqual(request.step, { type: "page_wait", frame: action.frame });
      child.stdin.write(frame({ id: request.id, tabId: tab.tabId, dispatched: false, ...body }));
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
    child.stdin.write(frame({ id: (await next()).id, browser: "Chrome", tabs: [tab] }));
    const request = await next();
    assert.partialDeepStrictEqual(request.step, { type: "page_wait" });
    const error = {
      code: "target_changed",
      message:
        "This tab is discarded or frozen and cannot run page actions. Select or reload the tab in the browser, then re-run macuse_list.",
    };
    child.stdin.write(frame({ id: request.id, tabId: tab.tabId, error, dispatched: false }));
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
      assert.partialDeepStrictEqual(probe.step, { type: "page_tabs" });
      assert.equal(await readFile(launcher, "utf8"), original);
      child.stdin.write(frame({ id: probe.id, browser: "Chrome", tabs: [tab] }));
    };
    const first = wait();
    await preflight();
    const poll = await next();
    await writeFile(launcher, sentinel);
    child.stdin.write(frame({ id: poll.id, tabId: tab.tabId, matched: false }));
    const secondPoll = await next();
    assert.partialDeepStrictEqual(secondPoll.step, { type: "page_wait" });
    assert.equal(await readFile(launcher, "utf8"), sentinel);
    child.stdin.write(frame({ id: secondPoll.id, tabId: tab.tabId, matched: true }));
    assert.equal((await first).isError, false);
    const second = wait();
    await preflight();
    child.stdin.write(frame({ id: (await next()).id, tabId: tab.tabId, matched: true }));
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
    assert.ok(isObject(prototype) && typeof prototype.createReadStream === "function");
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
        id: (await next()).id,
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
          assert.ok(typeof params.script === "string" && params.script.length > fromBrowser);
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
        id: (await next()).id,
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
      assert.equal(request.tabId, i === 0 ? undefined : tab.tabId);
      assert.ok(isObject(request.step));
      assert.equal(request.step.type, actions[i]?.type);
      if (request.step.type === "page_show") {
        assert.partialDeepStrictEqual(request.step.bounds, { left: 0, top: 24 });
      } else {
        assert.equal(request.step.bounds, undefined);
      }
      child.stdin.write(
        frame({
          id: request.id,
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
        id: (await next()).id,
        browser: "Chrome",
        tabs: [tab],
        supportedActions: pageActionNames,
      }),
    );
    child.stdin.write(
      frame({
        id: (await next()).id,
        tabId: tab.tabId,
        ...shown,
        browserWindowId: Number.MAX_SAFE_INTEGER + 1,
      }),
    );
    assert.equal((await unsafe).structuredContent.error?.code, "unknown_outcome");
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
      assert.deepEqual(probe.step, { type: "page_tabs" });
      child.stdin.write(
        frame({
          id: probe.id,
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
    assert.deepEqual(probe.step, { type: "page_tabs", capabilitiesOnly: true });
    child.stdin.write(
      frame({ id: probe.id, browser: "Chrome", tabs: [], supportedActions: pageActionNames }),
    );
    const request = await next();
    assert.equal(request.tabId, tab.tabId);
    assert.partialDeepStrictEqual(request.step, {
      ...action,
      origin: "https://login.example:8443",
      value: "01234",
    });
    child.stdin.write(
      frame({ id: request.id, tabId: tab.tabId, dispatched: true, verified: true }),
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
    assert.deepEqual(pausedProbe.step, { type: "page_tabs" });
    child.stdin.write(
      frame({
        id: pausedProbe.id,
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
    assert.deepEqual(timeoutProbe.step, { type: "page_tabs" });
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
      assert.deepEqual(probe.step, { type: "page_tabs" });
      child.stdin.write(
        frame({
          id: probe.id,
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
      child.stdin.write(frame({ id: (await next()).id, error: { code, message: value } }));
      const failure = await refused;
      assert.partialDeepStrictEqual(failure, { isError: true, dispatched: false });
      assert.equal(JSON.stringify(failure).includes(value), false);
    }
    for (const code of [undefined, "stale_snapshot", value]) {
      const pending = send();
      const probe = await next();
      assert.deepEqual(probe.step, { type: "page_tabs", capabilitiesOnly: true });
      child.stdin.write(
        frame({ id: probe.id, browser: "Chrome", tabs: [], supportedActions: pageActionNames }),
      );
      const request = await next();
      assert.equal(request.tabId, tab.tabId);
      assert.partialDeepStrictEqual(request.step, step);
      child.stdin.write(
        frame({
          id: request.id,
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
      child.stdin.write(frame({ id: (await next()).id, browser: "Chrome", tabs: [tab] }));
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
      assert.deepEqual(request.step, { type: "page_tabs", capabilitiesOnly: true });
      child.stdin.write(frame({ id: request.id, browser: "Chrome", tabs: [tab] }));
      const { structuredContent: result } = await pending;
      assert.equal(result.error?.code, "unsupported_action");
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
    assert.deepEqual(listed.step, { type: "page_tabs", capabilitiesOnly: true });
    const other = await launch();
    const inventory = {
      browser: "Chrome",
      tabs: [],
      browserId: other.browserId,
      tabId: "wrong",
      supportedActions: ["page_click"],
    };
    child.stdin.write(frame({ id: listed.id, ...inventory }));
    const request = await next();
    assert.equal(request.tabId, tab.tabId);
    assert.partialDeepStrictEqual(request.step, click);
    child.stdin.write(
      frame({ id: request.id, tabId: tab.tabId, dispatched: true, verified: true }),
    );
    assert.partialDeepStrictEqual((await pending).structuredContent, {
      browserId,
      tabId: tab.tabId,
      completedCount: 1,
    });
    assert.equal(
      (await session.callTool("macuse_act", input)).structuredContent.error?.code,
      "ambiguous_target",
    );
    const pinned = session.callTool("macuse_act", { ...input, browserId });
    const probe = await next();
    await rm(socket);
    child.stdin.write(frame({ id: probe.id, ...inventory }));
    const failure = (await pinned).structuredContent;
    assert.equal(failure.browserId, browserId);
    assert.equal(failure.dispatched, false);
    assert.equal(failure.outcome, "not_dispatched");
    assert.equal(failure.error?.code, "target_not_found");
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
      assert.deepEqual((await next()).step, { type: "page_tabs", capabilitiesOnly: true });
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
    assert.deepEqual(first, { id: first.id, tabId: tab.tabId, step: click });
    const listing = listBrowsers({ query: "ång", matchMode: "prefix" }, signal());
    const second = await next();
    assert.notEqual(first.id, second.id);
    assert.deepEqual(second.step, { type: "page_tabs" });
    const tabs = [tab, { ...tab, tabId: "9", title: "Other", url: "https://example.net/" }];
    const replies = Buffer.concat([
      frame({ id: second.id, browser: "Brave", tabs }),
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
      child.stdin.write(frame({ id: (await next()).id, browser: "Brave", tabs }));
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
  "mixed discovery keeps matching links when native window access is denied",
  { timeout: 5_000 },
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
      assert.deepEqual(request.step, { type: "page_tabs", browser: "Chrome" });
      good.child.stdin.write(
        frame({ id: request.id, browser: "Chrome", browserId: "wrong", tabs: [tab] }),
      );
      paused.child.stdin.write(
        frame({ id: (await paused.next()).id, error: pausedError, dispatched: false }),
      );
      return pending;
    };
    const result = await list("example.org");
    assert.equal(result.isError, false);
    const listed = result.structuredContent;
    assert.equal(listed.error, null);
    assert.equal(listed.windows, undefined);
    assert.equal(listed.permissions, undefined);
    assert.deepEqual(listed.browsers, [
      { browserId: good.browserId, browser: "Chrome", tabs: [tab], ...legacy },
    ]);
    assert.partialDeepStrictEqual(listed.unavailable, [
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
  { timeout: 5_000 },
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
    child.stdin.write(frame({ id: (await next()).id, browser: "Chrome", tabs: [tab] }));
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
  { timeout: 5_000 },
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
      assert.deepEqual((await next()).step, { type: "page_tabs" });
      controller.abort(reason);
      const result = await pending;
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.outcome, null);
      assert.equal(result.structuredContent.dispatched, null);
      assert.equal(result.structuredContent.error?.code, expectedCode);
      assert.equal(result.structuredContent.error?.message, expectedMessage);
      assert.doesNotMatch(JSON.stringify(result), /This operation was aborted|deadline|stop/u);
      child.stdin.end();
      await once(child, "exit");
    }
  },
);

nodeTest(
  "one failed profile cannot hide matching tabs or the other inventory failures",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const good = await launch();
    const refused = await launch();
    const malformed = await launch();
    const lost = await launch();
    const stalled = await launch();
    const listing = listBrowsers({ query: "example.org", timeoutMs: 500 }, signal());
    const error = { code: "permission_denied", message: "Cannot read tabs." };
    refused.child.stdin.write(frame({ id: (await refused.next()).id, error, dispatched: false }));
    malformed.child.stdin.write(
      frame({
        id: (await malformed.next()).id,
        browser: "Brave",
        tabs: [{ ...tab, index: 0 }],
      }),
    );
    await lost.next();
    lost.child.stdin.end();
    await stalled.next();
    good.child.stdin.write(
      frame({
        id: (await good.next()).id,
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
      assert.equal(result.dispatched, false);
      assert.ok(isObject(result.error));
      assert.equal(result.error.code, id === undefined ? "ambiguous_target" : "target_not_found");
    }
    const large = await sendBrowserStep(
      { browserId: first.browserId, tabId: tab.tabId },
      { type: "page_fill", value: "é".repeat(524_288) },
      signal(),
    );
    assert.equal(large.dispatched, false);
    assert.ok(isObject(large.error) && large.error.code === "unsupported_action");
    const pinned = sendBrowserStep(
      { browserId: first.browserId, tabId: tab.tabId },
      click,
      signal(),
    );
    const refused = {
      error: { code: "target_not_found", message: "Tab no longer exists." },
      dispatched: false,
    };
    first.child.stdin.write(frame({ id: (await first.next()).id, ...refused }));
    assert.deepEqual(await pinned, { browserId: first.browserId, ...refused });
    other.child.kill("SIGKILL");
    await other.exited;
    const stale = await sendBrowserStep(
      { browserId: other.browserId, tabId: tab.tabId },
      click,
      signal(),
    );
    assert.ok(isObject(stale.error) && stale.error.code === "target_not_found");
    assert.ok((await lstat(other.socket)).isSocket());
    const tabId = "137123456";
    const result = sendBrowserStep({ tabId }, { type: "page_read" }, signal());
    const text = "x".repeat(1_048_577);
    first.child.stdin.write(pageReply(await first.next(), tabId, text));
    assert.equal((await result).text, text);
    const list = listBrowsers({}, signal());
    first.child.stdin.write(frame({ id: (await first.next()).id, browser: "Chrome", tabs: [] }));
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
      (await sendBrowserStep({ browserId, tabId: tab.tabId }, click, abort.signal)).dispatched,
      false,
    );
    const invalid = sendBrowserStep({ browserId, tabId: tab.tabId }, click, signal());
    const request = await next();
    child.stdin.write(frame({ id: late.id, tabId: tab.tabId, dispatched: true }));
    child.stdin.write(frame({ id: request.id, tabId: "wrong", dispatched: false }));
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
    assert.deepEqual((await next()).step, {
      type: "page_upload",
      files: [{ name: "文.txt", base64: "eA==", type: "page_read" }],
    });
    assert.equal(reads, 1);
    const lost = sendBrowserStep(
      { browserId, tabId: tab.tabId },
      { type: "page_read", toJSON: () => ({ type: "page_eval", expression: "1" }) },
      signal(),
    );
    assert.deepEqual((await next()).step, { type: "page_eval", expression: "1" });
    const header = Buffer.alloc(4);
    header.writeUInt32LE(fromBrowser + 1);
    child.stdin.end(header);
    assert.equal((await read).dispatched, false);
    for (const result of [await cancelled, await invalid, await upload, await lost]) {
      assert.equal(result.browserId, browserId);
      assert.equal(result.dispatched, true);
      assert.ok(isObject(result.error) && result.error.code === "unknown_outcome");
    }
  },
);

nodeTest(
  "readFrames rejects empty ids and truncated frames, and preserves parse causes",
  async () => {
    assert.equal(chunkMaxTotal, 256);
    const cases = [
      { data: Buffer.alloc(4), match: /Invalid browser message length/u },
      { data: Buffer.from([8, 0]), match: /Invalid browser message length/u },
      { data: frame({ id: "" }), match: /Invalid browser message/u },
      {
        data: (() => {
          const header = Buffer.alloc(4);
          header.writeUInt32LE(20);
          return Buffer.concat([header, Buffer.from("{bad")]);
        })(),
        match: /Invalid browser message/u,
      },
      {
        data: (() => {
          const body = Buffer.from("{not json");
          const header = Buffer.alloc(4);
          header.writeUInt32LE(body.length);
          return Buffer.concat([header, body]);
        })(),
        checkCause: true,
      },
    ];
    for (const item of cases) {
      const stream = Readable.from([item.data], { objectMode: false });
      const errPromise = once(stream, "error");
      readFrames(stream, fromBrowser, () => {
        assert.fail("should not emit invalid frame");
      });
      const [err] = /** @type {unknown[]} */ (await errPromise);
      assert.ok(err instanceof Error);
      if (item.checkCause === true) {
        assert.ok(err.cause instanceof SyntaxError);
      } else if (item.match !== undefined) {
        assert.match(err.cause instanceof Error ? err.cause.message : "", item.match);
      }
    }
  },
);

nodeTest(
  "browser host shuts down half-open clients on SIGTERM/SIGINT, sets 0600 socket, and bounds clients",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    for (const sig of /** @type {const} */ (["SIGTERM", "SIGINT"])) {
      const hostProc = await launch();
      assert.equal((await stat(hostProc.socket)).mode & 0o777, 0o600);
      const client = connect(hostProc.socket);
      client.on("error", () => undefined);
      t.after(() => {
        client.destroy();
      });
      await once(client, "connect");
      // Pause reading and back up the server's write side with a large reply before signaling.
      client.pause();
      client.write(frame({ id: `drain-${sig}`, tabId: tab.tabId, step: { type: "page_read" } }));
      const req = await hostProc.next();
      const replyStarted = once(client, "readable");
      hostProc.child.stdin.write(
        frame({ id: req.id, tabId: tab.tabId, text: "x".repeat(8 * 1024 * 1024) }),
      );
      // Seeing the header proves the host has consumed stdin and started the large reply.
      await replyStarted;
      const halfClosed = once(client, "finish");
      client.end();
      await halfClosed;
      hostProc.child.kill(sig);
      const [code, signalCode] = /** @type {unknown[]} */ (await hostProc.exited);
      assert.equal(code, 128 + osConstants.signals[sig]);
      assert.equal(signalCode, null);
      await assert.rejects(lstat(hostProc.socket), { code: "ENOENT" });
      client.destroy();
    }

    // Keep maxClients (64) sockets open, verify the 65th is closed by the host, then recover.
    const hostProc = await launch();
    const sockets = Array.from({ length: 64 }, () => {
      const s = connect(hostProc.socket);
      s.on("error", () => undefined);
      return s;
    });
    t.after(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
    });
    await Promise.all(sockets.map((s) => once(s, "connect")));
    for (const [index, socket] of sockets.entries()) {
      const id = `pending-${index}`;
      socket.write(frame({ id, tabId: tab.tabId, step: click }));
      assert.equal((await hostProc.next()).id, id);
    }
    const extra = connect(hostProc.socket);
    extra.on("error", () => undefined);
    await once(extra, "close");
    const closes = sockets.map((s) => once(s, "close"));
    for (const s of sockets) {
      s.destroy();
    }
    await Promise.all(closes);
    const list = listBrowsers({}, signal());
    hostProc.child.stdin.write(
      frame({ id: (await hostProc.next()).id, browser: "Chrome", tabs: [] }),
    );
    const result = await list;
    assert.equal(result.browsers.length, 1);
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
        id: req.id,
        tabId: "",
        dispatched: false,
        error: { code: "action_failed", message: "bad" },
      }),
    );
    const errRes = await emptyErrTab;
    assert.equal(errRes.dispatched, true);
    assert.ok(isObject(errRes.error) && errRes.error.code === "unknown_outcome");
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);

    // Unsafe integer index/browserWindowId rejected in inventory.
    const unsafeList = listBrowsers({}, signal());
    child.stdin.write(
      frame({
        id: (await next()).id,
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
        id: (await next()).id,
        browser: "Chrome",
        extensionVersion: storeVersion,
        installation: "store",
        pageEvalAvailable: false,
        supportedActions: pageActionNames.filter((name) => name !== "page_eval"),
        tabs: [],
      }),
    );
    child.stdin.write(frame({ id: (await next()).id, tabId: "7" }));
    const openRes = await unconfirmedOpen;
    assert.equal(openRes.isError, true);
    assert.ok(openRes.isError);
    assert.ok("outcome" in openRes && openRes.outcome === "unknown");
  },
);

nodeTest(
  "browser host exits promptly on SIGTERM when stdout is paused with queued outbound writes",
  { timeout: 10_000 },
  async (t) => {
    const previous = process.env.HOME;
    /** @type {{home?: string, child?: import('node:child_process').ChildProcessWithoutNullStreams, exited?: Promise<unknown[]>}} */
    const state = {};
    t.after(async () => {
      if (previous === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previous;
      }
      if (
        state.child !== undefined &&
        state.child.exitCode === null &&
        state.child.signalCode === null
      ) {
        state.child.kill("SIGKILL");
      }
      if (state.exited !== undefined) {
        await state.exited;
      }
      if (state.home !== undefined) {
        await rm(state.home, { recursive: true, force: true });
      }
    });
    const home = await mkdtemp("/tmp/macuse-stdout-");
    state.home = home;
    process.env.HOME = home;
    const dir = join(home, "Library", "Application Support", "macuse", "links");
    const child = spawn(process.execPath, [host], {
      cwd: home,
      env: { ...process.env, TMPDIR: home },
    });
    const exited = once(child, "exit");
    state.child = child;
    state.exited = exited;
    const socket = await t.waitFor(async () => {
      const entry = (await readdir(dir)).find((name) => name.endsWith(".sock"));
      assert.ok(entry !== undefined);
      return join(dir, entry);
    });
    // Consume the initial readiness frame, then pause stdout so outbound chunks back up.
    await once(child.stdout, "data");
    child.stdout.pause();
    const client = connect(socket);
    client.on("error", () => undefined);
    await once(client, "connect");
    client.write(
      frame({
        id: "blocked-stdout",
        tabId: tab.tabId,
        step: { type: "page_fill", value: "x".repeat(8 * 1024 * 1024) },
      }),
    );
    await delay(100);
    child.kill("SIGTERM");
    const [code, signalCode] = /** @type {unknown[]} */ (await exited);
    assert.equal(code, 128 + osConstants.signals.SIGTERM);
    assert.equal(signalCode, null);
    await assert.rejects(lstat(socket), { code: "ENOENT" });
    client.destroy();
  },
);

nodeTest(
  "browser host drains a 4 MiB reply completely on graceful stdin EOF while the client pauses briefly",
  { timeout: 10_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const hostProc = await launch();
    const client = connect(hostProc.socket);
    client.on("error", () => undefined);
    await once(client, "connect");
    client.pause();
    client.write(
      frame({
        id: "eval-4m",
        tabId: tab.tabId,
        step: { type: "page_eval", expression: "big" },
      }),
    );
    const req = await hostProc.next();
    const value = "a".repeat(4 * 1024 * 1024);
    const replyBody = JSON.stringify({ id: req.id, tabId: tab.tabId, value });
    const expectedFrame = frame({ id: req.id, tabId: tab.tabId, value });
    hostProc.child.stdin.end(expectedFrame);
    // Pause long enough for EOF handling to run before the client drains the socket buffer.
    await delay(150);
    /** @type {Buffer[]} */
    const chunks = [];
    client.on("data", (chunk) => chunks.push(chunk));
    const closed = once(client, "end");
    client.resume();
    await closed;
    const [code, signalCode] = /** @type {unknown[]} */ (await hostProc.exited);
    assert.equal(code, 0);
    assert.equal(signalCode, null);
    await assert.rejects(lstat(hostProc.socket), { code: "ENOENT" });
    const received = Buffer.concat(chunks);
    assert.equal(received.length, 4 + Buffer.byteLength(replyBody));
    assert.equal(received.readUInt32LE(0), Buffer.byteLength(replyBody));
    assert.deepEqual(JSON.parse(received.subarray(4).toString("utf8")), {
      id: req.id,
      tabId: tab.tabId,
      value,
    });
    client.destroy();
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
    assert.ok(isObject(refused.error) && typeof refused.error.message === "string");
    assert.match(refused.error.message, /\bEACCES\b/u);
  },
);

nodeTest(
  "callback exceptions retain their identity without leaving the previous frame header",
  () => {
    const input = new Readable({ read() {} });
    input.push(Buffer.concat([frame({ id: "first" }), frame({ id: "second-longer" })]));
    const callbackError = new Error("Browser receive callback failed");
    /** @type {string[]} */
    const ids = [];
    readFrames(input, fromBrowser, (id) => {
      ids.push(id);
      if (id === "first") {
        throw callbackError;
      }
    });
    try {
      assert.throws(
        () => input.emit("readable"),
        (error) => error === callbackError,
      );
      assert.equal(input.destroyed, false);
      input.emit("readable");
      assert.deepEqual(ids, ["first", "second-longer"]);
    } finally {
      input.destroy();
    }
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

nodeTest("the host drops frames after rejecting a local request", { timeout: 5_000 }, async (t) => {
  const { launch } = await fixture(t);
  const { browserId, child, next, socket } = await launch();
  const client = connect(socket);
  await once(client, "connect");
  const closed = once(client, "close");
  client.write(
    Buffer.concat([
      frame({ id: "invalid" }),
      frame({ id: "must-not-forward", tabId: tab.tabId, step: click }),
    ]),
  );
  await closed;
  const pending = listBrowsers({}, signal());
  const forwarded = await next();
  assert.partialDeepStrictEqual(forwarded.step, { type: "page_tabs" });
  child.stdin.write(frame({ id: forwarded.id, browser: "Chrome", tabs: [tab] }));
  assert.equal((await pending).browsers[0]?.browserId, browserId);
});

nodeTest(
  "malformed native stdin exits with a diagnostic while normal EOF exits cleanly",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    for (const [bytes, diagnostic] of /** @type {const} */ ([
      [Buffer.alloc(4), "Invalid browser message."],
      [Buffer.from([8, 0, 0, 0]), "Truncated browser message."],
    ])) {
      const { child, exited, socket } = await launch();
      const stderr = streamText(child.stderr);
      child.stdin.end(bytes);
      assert.deepEqual(await exited, [1, null], diagnostic);
      assert.equal(await stderr, `Macuse browser host stdin: ${diagnostic}\n`);
      await assert.rejects(lstat(socket), { code: "ENOENT" });
    }
    const clean = await launch();
    const cleanStderr = streamText(clean.child.stderr);
    clean.child.stdin.end();
    assert.deepEqual(await clean.exited, [0, null]);
    assert.equal(await cleanStderr, "");
  },
);

nodeTest(
  "host cleanup covers the synchronous bind window without removing a live collision",
  { timeout: 5_000 },
  async (t) => {
    const { home } = await fixture(t);
    const dir = await linkDirectory(true);
    const browserId = "0a1b2c3d4e5f6071";
    const socket = join(dir, `${browserId}.sock`);
    const early = (/** @type {string} */ action) => `
    import { lstatSync } from "node:fs";
    import { Server } from "node:net";
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (path, callback) {
      process.nextTick(() => {
        if (!lstatSync(path).isSocket()) process.exit(2);
        ${action};
      });
      return listen.call(this, path, callback);
    };
  `;
    /** @param {string} extra */
    async function run(extra) {
      const preload =
        "data:text/javascript," +
        encodeURIComponent(`
      import crypto from "node:crypto";
      import { syncBuiltinESMExports } from "node:module";
      crypto.randomBytes = () => Buffer.from(${JSON.stringify(browserId)}, "hex");
      syncBuiltinESMExports();
      ${extra}
    `);
      using child = spawn(process.execPath, ["--import", preload, host], {
        env: { ...process.env, HOME: home },
      });
      const stdout = streamText(child.stdout);
      const result = /** @type {unknown[]} */ (await once(child, "exit"));
      assert.equal(await stdout, "", "the listening callback must not have run");
      return result;
    }
    assert.deepEqual(await run(early("process.exit(0)")), [0, null]);
    await assert.rejects(lstat(socket), { code: "ENOENT" });
    assert.deepEqual(await run(early('process.emit("SIGTERM")')), [
      128 + osConstants.signals.SIGTERM,
      null,
    ]);
    await assert.rejects(lstat(socket), { code: "ENOENT" });

    await using incumbent = createServer((client) => client.end("incumbent"));
    incumbent.listen(socket);
    await once(incumbent, "listening");
    const before = await lstat(socket, { bigint: true });
    assert.deepEqual(await run(""), [1, null]);
    assert.equal((await lstat(socket, { bigint: true })).ino, before.ino);
    assert.equal(await streamText(connect(socket)), "incumbent");
  },
);

nodeTest(
  "native origin corrects inventory and the host refuses oversized rewrites and chunk counts",
  { timeout: 5_000 },
  async (t) => {
    const { launch } = await fixture(t);
    const limit = 2 * 1024 * 1024;
    // Exercise the real host and framing paths with smaller limits.
    const wire = new URL("../../lib/browser-wire.mjs", import.meta.url).href;
    const stub =
      "data:text/javascript," +
      encodeURIComponent(`
    export * from ${JSON.stringify(wire)};
    export const fromBrowser = ${limit};
    export const chunkMaxTotal = 1;
  `);
    const preload =
      "data:text/javascript," +
      encodeURIComponent(`
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, next) {
        return specifier === "../lib/browser-wire.mjs" && context.parentURL === ${JSON.stringify(pathToFileURL(host).href)}
          ? { url: ${JSON.stringify(stub)}, shortCircuit: true }
          : next(specifier, context);
      },
    });
  `);
    const { browserId, child, next } = await launch(
      `chrome-extension://${extensionIdsByInstallation.unpacked}/`,
      undefined,
      preload,
    );
    for (const oversized of [false, true]) {
      const pending = listBrowsers({}, signal());
      const reply = {
        id: (await next()).id,
        browser: "Chrome",
        installation: "store",
        tabs: [tab],
        padding: "",
      };
      if (oversized) {
        reply.padding = "x".repeat(limit - (frame(reply).length - 4));
      }
      child.stdin.write(frame(reply));
      const listed = await pending;
      if (oversized) {
        assert.deepEqual(listed.unavailable, [
          {
            browserId,
            error: {
              code: "action_failed",
              message: "Browser tab inventory exceeds maximum length.",
            },
          },
        ]);
      } else {
        assert.equal(listed.browsers[0]?.installation, "unpacked");
      }
    }
    const oversized = await sendBrowserStep(
      { browserId, tabId: tab.tabId, supportsChunks: true },
      { type: "page_fill", value: "x".repeat(1024 * 1024) },
      signal(),
    );
    assert.deepEqual(oversized.error, {
      code: "invalid_argument",
      message: "Encoded browser request exceeds maximum chunk count.",
    });
    assert.equal(oversized.dispatched, false);
  },
);
