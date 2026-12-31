import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable, readdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net, { createConnection, createServer } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { listenFocusActions } from "../../lib/focus-actions.mjs";
import { isObject } from "../../lib/guards.mjs";
import { fixture, trackServerSockets } from "./macuse-session.test-support.mjs";

/** @param {import("node:test").TestContext} t */
async function isolate(t) {
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const { path: home } = cleanup.use(await mkdtempDisposable("/tmp/macuse-focus-"));
  const previous = process.env["HOME"];
  process.env["HOME"] = home;
  cleanup.defer(() => {
    if (previous === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previous;
    }
  });
  return { home, cleanup };
}

/** @param {AsyncDisposableStack} cleanup */
async function watch(cleanup) {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const ended = Promise.withResolvers();
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  const stop = await listenFocusActions((row) => {
    rows.push(row);
    (row["event"] === "start" ? started : ended).resolve(row);
  }, controller.signal);
  cleanup.defer(stop);
  return { controller, stop, rows, started: started.promise, ended: ended.promise };
}

/** @param {Record<string, unknown>[]} rows @param {Record<string, unknown>} batch @param {boolean|null} changed */
function assertBatch(rows, batch, changed) {
  const batchId = rows[0]?.["batchId"];
  assert.ok(Number.isSafeInteger(batchId));
  for (const row of rows) {
    assert.ok(typeof row["at"] === "string");
    assert.ok(Number.isFinite(Date.parse(row["at"])));
  }
  const base = { source: "macuse", batchId, ...batch };
  assert.deepEqual(rows, [
    { ...base, at: rows[0]?.["at"], event: "start" },
    { ...base, at: rows[1]?.["at"], event: "end", dispatched: true, userFocusChanged: changed },
  ]);
}

nodeTest(
  "focus brackets native dispatch without exporting inputs or replies",
  { timeout: 5000 },
  async (t) => {
    const { home, cleanup } = await isolate(t);
    const gate = Promise.withResolvers();
    const reply = { dispatched: true, userFocusChanged: false, summary: "private" };
    const { session, nativeClient } = fixture(reply);
    const input = {
      windowId: 42,
      allowFocus: true,
      action: {
        type: "set_value",
        ref: { role: "AXTextField", text: "private" },
        value: "private",
      },
    };
    assert.equal((await session.callTool("macuse_act", input)).isError, false);
    assert.deepEqual(await readdir(home), []);
    const watcher = await watch(cleanup);
    await session.callTool("macuse_act", { action: { type: "private" } });
    await session.callTool("macuse_list");
    t.mock.method(nativeClient, "call", async () => {
      await gate.promise;
      return reply;
    });
    // The action names alone exceed the old 8 KiB focus frame.
    const actions = Array.from({ length: 750 }, () => input.action);
    const pending = session.callTool("macuse_act", { windowId: 42, allowFocus: true, actions });
    await watcher.started;
    gate.resolve(undefined);
    assert.equal((await pending).isError, false);
    await watcher.ended;
    assertBatch(
      watcher.rows,
      {
        clientPid: process.pid,
        windowId: 42,
        actions: actions.map((a) => a.type),
        allowFocus: true,
      },
      false,
    );
    watcher.controller.abort();
    await watcher.stop();
    assert.deepEqual(await readdir(await linkDirectory(false)), []);
  },
);

nodeTest(
  "focus sees another CLI's linked click, never browser or page data",
  { timeout: 10000 },
  async (t) => {
    const { home, cleanup } = await isolate(t);
    const watcher = await watch(cleanup);
    const browserId = "aaaaaaaaaaaaaaaa";
    const server = createServer((socket) => {
      readFrames(socket, toBrowser, (id, { step }) => {
        const reply =
          isObject(step) && step["type"] === "page_tabs"
            ? { browser: "Chrome", tabs: [], supportedActions: ["page_click"] }
            : { tabId: "7", verified: true, dispatched: true, title: "private" };
        const body = Buffer.from(JSON.stringify({ id, ...reply }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.end(Buffer.concat([header, body]));
      });
    });
    const closeFocusServer = trackServerSockets(server);
    server.listen(join(await linkDirectory(false), `${browserId}.sock`));
    await once(server, "listening");
    cleanup.defer(closeFocusServer);
    const request = {
      browserId,
      tabId: "7",
      action: { type: "page_click", target: { name: "private" } },
    };
    const client = spawn(
      process.execPath,
      ["tools/macuse.mjs", "call", "macuse_act", JSON.stringify(request)],
      {
        env: { HOME: home, MACUSE_NO_PERMISSION_PROMPT: "1" },
        stdio: "ignore",
        signal: t.signal,
      },
    );
    assert.deepEqual(await once(client, "close"), [0, null]);
    await watcher.ended;
    assertBatch(
      watcher.rows,
      { clientPid: client.pid, actions: ["page_click"], allowFocus: false },
      null,
    );
  },
);

nodeTest(
  "listenFocusActions checks abort before creating the link directory",
  { timeout: 5000 },
  async (t) => {
    const { home } = await isolate(t);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await assert.rejects(
      () => listenFocusActions(() => undefined, controller.signal),
      /cancelled/u,
    );
    assert.deepEqual(await readdir(home), []);
  },
);

/** @param {string} path @param {string} raw */
async function sendFocusFrame(path, raw) {
  const body = Buffer.from(raw);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  const socket = createConnection(path);
  const closed = new Promise((resolve) => {
    socket.once("close", () => resolve(undefined));
  });
  await once(socket, "connect");
  // Rejecting an oversized frame can reset the socket while the payload is in flight.
  socket.on("error", () => undefined);
  socket.write(Buffer.concat([header, body]));
  await closed;
}

nodeTest(
  "listenFocusActions rejects malformed, untargetable, and oversized frames",
  { timeout: 5000 },
  async (t) => {
    const { cleanup } = await isolate(t);
    const watcher = await watch(cleanup);
    const directory = await linkDirectory(false);
    const [filename] = await readdir(directory);
    assert.ok(filename !== undefined);
    const path = join(directory, filename);
    const valid = {
      id: "start",
      at: 0,
      clientPid: 1,
      batchId: 1,
      actions: ["click"],
      allowFocus: false,
    };
    /** @type {Array<[string, Record<string, unknown>]>} */
    const invalid = [
      ["unknown event", { id: "other" }],
      ["unknown action", { actions: ["click", "other"] }],
      ["empty actions", { actions: [] }],
      ["nonnumeric timestamp", { at: "0" }],
      ["negative timestamp", { at: -1 }],
      ["timestamp outside Date range", { at: 8_640_000_000_000_001 }],
      ["zero client PID", { clientPid: 0 }],
      ["zero batch ID", { batchId: 0 }],
      ["noninteger batch ID", { batchId: 1.5 }],
      ["nonboolean allowFocus", { allowFocus: "false" }],
      ["string window ID", { windowId: "42" }],
      ["noninteger window ID", { windowId: 1.5 }],
      ["unsafe window ID", { windowId: Number.MAX_SAFE_INTEGER + 1 }],
    ];
    const frames = [
      { label: "malformed JSON", raw: '{"id":' },
      { label: "nonobject JSON", raw: "[]" },
      ...Object.keys(valid).map((key) => ({
        label: `missing ${key}`,
        raw: JSON.stringify({ ...valid, [key]: undefined }),
      })),
      ...invalid.map(([label, fields]) => ({
        label,
        raw: JSON.stringify({ ...valid, ...fields }),
      })),
      { label: "oversized frame", raw: JSON.stringify(valid).padEnd(1024 * 1024 + 1) },
    ];
    for (const { label, raw } of frames) {
      await sendFocusFrame(path, raw);
      assert.equal(watcher.rows.length, 0, label);
    }
    await sendFocusFrame(path, JSON.stringify(valid));
    const { id: event, at, ...fields } = valid;
    assert.deepEqual(watcher.rows, [
      { event, at: new Date(at).toISOString(), source: "macuse", ...fields },
    ]);
  },
);

nodeTest(
  "aborting a pending focus bind waits for the socket to settle and cleans it up",
  { timeout: 5000 },
  async (t) => {
    const { cleanup } = await isolate(t);
    const directory = await linkDirectory(true);
    const realCreateServer = net.createServer;
    const occupied = realCreateServer();
    cleanup.defer(trackServerSockets(occupied));
    const occupiedPath = join(directory, "occupied.sock");
    occupied.listen(occupiedPath);
    await once(occupied, "listening");
    for (const fails of [false, true]) {
      await t.test(fails ? "occupied socket" : "fresh socket", async (tt) => {
        const controller = new AbortController();
        const reason = new Error("aborted during bind");
        let settled = false;
        const mock = tt.mock.method(
          net,
          "createServer",
          (/** @type {(socket: import("node:net").Socket) => void} */ connection) => {
            const server = realCreateServer(connection);
            const listen = server.listen.bind(server);
            const bound = Promise.withResolvers();
            const close = trackServerSockets(server);
            server.once(fails ? "error" : "listening", () => {
              settled = true;
              bound.resolve(undefined);
            });
            cleanup.defer(async () => {
              await bound.promise;
              await close();
            });
            tt.mock.method(server, "listen", (/** @type {string} */ path) => {
              setImmediate(() => listen(fails ? occupiedPath : path));
              controller.abort(reason);
              return server;
            });
            return server;
          },
        );
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            listenFocusActions(() => assert.fail("unexpected focus frame"), controller.signal),
            (error) => error === reason,
          );
          assert.equal(settled, true);
          assert.deepEqual(await readdir(directory), ["occupied.sock"]);
        } finally {
          mock.mock.restore();
          syncBuiltinESMExports();
        }
      });
    }
  },
);

nodeTest(
  "focus uses distinct batch IDs and pairs each start with its own end",
  { timeout: 5000 },
  async (t) => {
    const { cleanup } = await isolate(t);
    const controller = new AbortController();
    const complete = Promise.withResolvers();
    /** @type {Record<string, unknown>[]} */
    const rows = [];
    cleanup.defer(
      await listenFocusActions((row) => {
        rows.push(row);
        if (rows.filter(({ event }) => event === "end").length === 2) {
          complete.resolve(undefined);
        }
      }, controller.signal),
    );
    const { session } = fixture({ dispatched: true, userFocusChanged: false });
    const action = { type: "click", x: 1, y: 2 };
    for (const windowId of [1, 2]) {
      assert.equal((await session.callTool("macuse_act", { windowId, action })).isError, false);
    }
    await complete.promise;
    for (const windowId of [1, 2]) {
      assertBatch(
        rows.filter((row) => row["windowId"] === windowId),
        { clientPid: process.pid, windowId, actions: ["click"], allowFocus: false },
        false,
      );
    }
    assert.equal(new Set(rows.map((row) => row["batchId"])).size, 2);
  },
);
