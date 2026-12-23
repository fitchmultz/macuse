import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { listenFocusActions } from "../../lib/focus-actions.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";

/** @param {import("node:test").TestContext} t */
async function isolate(t) {
  const previous = process.env.HOME;
  const home = await mkdtemp("/tmp/macuse-focus-");
  process.env.HOME = home;
  t.after(async () => {
    if (previous === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previous;
    }
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

/** @param {import("node:test").TestContext} t */
async function watch(t) {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const ended = Promise.withResolvers();
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  const stop = await listenFocusActions((row) => {
    rows.push(row);
    (row.event === "start" ? started : ended).resolve(row);
  }, controller.signal);
  t.after(stop);
  return { controller, stop, rows, started: started.promise, ended: ended.promise };
}

/** @param {Record<string, unknown>[]} rows @param {Record<string, unknown>} batch @param {boolean|null} changed */
function assertBatch(rows, batch, changed) {
  const batchId = rows[0]?.batchId;
  assert.ok(Number.isSafeInteger(batchId));
  for (const row of rows) {
    assert.ok(typeof row.at === "string");
    assert.equal(new Date(row.at).toISOString(), row.at);
  }
  const base = { source: "macuse", batchId, ...batch };
  assert.deepEqual(rows, [
    { ...base, at: rows[0]?.at, event: "start" },
    { ...base, at: rows[1]?.at, event: "end", dispatched: true, userFocusChanged: changed },
  ]);
}

nodeTest(
  "focus brackets native dispatch without exporting inputs or replies",
  { timeout: 5000 },
  async (t) => {
    const home = await isolate(t);
    const gate = Promise.withResolvers();
    const reply = { dispatched: true, userFocusChanged: false, summary: "private" };
    let hold = false;
    const session = new MacuseSession({
      nativeClient: {
        call: async () => {
          if (hold) {
            await gate.promise;
          }
          return reply;
        },
        reset: async () => ({}),
        stop: async () => undefined,
        status: () => ({ running: false, activeRequests: 0 }),
      },
    });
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
    const watcher = await watch(t);
    await session.callTool("macuse_act", { action: { type: "private" } });
    await session.callTool("macuse_list");
    hold = true;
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
    const home = await isolate(t);
    const watcher = await watch(t);
    const browserId = "aaaaaaaaaaaaaaaa";
    const server = createServer((socket) => {
      readFrames(socket, toBrowser, (id, { step }) => {
        const reply =
          isObject(step) && step.type === "page_tabs"
            ? { browser: "Chrome", tabs: [], supportedActions: ["page_click"] }
            : { tabId: "7", verified: true, dispatched: true, title: "private" };
        const body = Buffer.from(JSON.stringify({ id, ...reply }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.end(Buffer.concat([header, body]));
      });
    });
    server.listen(join(await linkDirectory(false), `${browserId}.sock`));
    await once(server, "listening");
    t.after(() => server.close());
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
