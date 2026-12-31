import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text as streamText } from "node:stream/consumers";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { listBrowsers, sendBrowserStep } from "../../lib/browser-link.mjs";
import {
  chunkMaxTotal,
  extensionIdsByInstallation,
  fromBrowser,
  linkDirectory,
  readFrames,
} from "../../lib/browser-wire.mjs";
import { click, fixture, frame, host, signal, tab } from "./browser-link.test-support.mjs";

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
        frame({ id: req["id"], tabId: tab.tabId, text: "x".repeat(8 * 1024 * 1024) }),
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
      assert.equal((await hostProc.next())["id"], id);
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
      frame({ id: (await hostProc.next())["id"], browser: "Chrome", tabs: [] }),
    );
    const result = await list;
    assert.equal(result.browsers.length, 1);
  },
);

nodeTest(
  "browser host exits promptly on SIGTERM when stdout is paused with queued outbound writes",
  { timeout: 10_000 },
  async (t) => {
    const previous = process.env["HOME"];
    /** @type {{home?: string, child?: import('node:child_process').ChildProcessWithoutNullStreams, exited?: Promise<unknown[]>}} */
    const state = {};
    t.after(async () => {
      if (previous === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previous;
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
    process.env["HOME"] = home;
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
    const replyBody = JSON.stringify({ id: req["id"], tabId: tab.tabId, value });
    const expectedFrame = frame({ id: req["id"], tabId: tab.tabId, value });
    hostProc.child.stdin.end(expectedFrame);
    // Pause long enough for EOF handling to run before the client drains the socket buffer.
    await delay(150);
    /** @type {Buffer[]} */
    const chunks = [];
    client.on("data", (chunk) => {
      assert.ok(Buffer.isBuffer(chunk));
      chunks.push(chunk);
    });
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
      id: req["id"],
      tabId: tab.tabId,
      value,
    });
    client.destroy();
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
  assert.partialDeepStrictEqual(forwarded["step"], { type: "page_tabs" });
  child.stdin.write(frame({ id: forwarded["id"], browser: "Chrome", tabs: [tab] }));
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
        id: (await next())["id"],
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
    assert.deepEqual(oversized["error"], {
      code: "invalid_argument",
      message: "Encoded browser request exceeds maximum chunk count.",
    });
    assert.equal(oversized["dispatched"], false);
  },
);
