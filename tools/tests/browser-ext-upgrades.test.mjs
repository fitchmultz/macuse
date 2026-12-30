import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import nodeTest from "node:test";
import { toBrowser } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { encodeFrame, spawnHost } from "./browser-native-messaging.test-support.mjs";
import { loadWorkerFixture } from "./browser-worker.test-support.mjs";

nodeTest(
  "browser host chunks large ASCII and heavily escaped payloads under Chrome's 1 MiB cap",
  { timeout: 10_000 },
  async (t) => {
    const { child, sock, next } = await spawnHost(t);

    /** @param {Record<string, unknown>} payload */
    const sendSocket = async (payload) => {
      const client = connect(sock);
      client.resume();
      await once(client, "connect");
      client.write(encodeFrame(payload));
      return client;
    };

    // A 1.1 worker only understands complete messages, including at Chrome's exact limit.
    const single = {
      id: "single",
      tabId: "7",
      step: { type: "page_fill", value: "" },
    };
    single.step.value = "x".repeat(toBrowser - Buffer.byteLength(JSON.stringify(single)));
    const singleClient = await sendSocket(single);
    const whole = await next();
    assert.equal(whole.bytes, toBrowser);
    assert.deepEqual(whole.message, single);
    child.stdin.write(encodeFrame({ id: single.id, dispatched: true, verified: true }));
    await once(singleClient, "close");

    for (const [id, value] of /** @type {const} */ ([
      ["large-b64", "A".repeat(1_300_000)],
      ["large-escaped", '"\\'.repeat(400_000)],
    ])) {
      const payload = {
        id,
        tabId: "7",
        step: {
          type: "page_upload",
          target: { css: "input[type=file]" },
          files: [{ name: "doc.pdf", mimeType: "application/pdf", base64: value }],
        },
      };
      const client = await sendSocket(payload);
      const first = await next();
      assert.ok(isObject(first.message) && typeof first.message["__macuseChunk"] === "string");
      assert.ok(isObject(first.message) && typeof first.message["total"] === "number");
      const total = first.message["total"];
      const chunkId = first.message["__macuseChunk"];
      assert.ok(total >= 2, `expected chunking for ${id}`);
      /** @type {string[]} */
      const parts = Array.from({ length: total }, () => "");
      const collect = (/** @type {{bytes: number, message: unknown}} */ frame) => {
        assert.ok(frame.bytes < toBrowser, `frame ${frame.bytes} exceeded 1 MiB`);
        assert.ok(isObject(frame.message));
        assert.equal(frame.message["__macuseChunk"], chunkId);
        assert.equal(frame.message["total"], total);
        assert.ok(
          typeof frame.message["index"] === "number" && typeof frame.message["slice"] === "string",
        );
        parts[frame.message["index"]] = frame.message["slice"];
      };
      collect(first);
      for (let i = 1; i < total; i += 1) {
        collect(await next());
      }
      assert.deepEqual(JSON.parse(parts.join("")), payload);
      child.stdin.write(encodeFrame({ id, dispatched: true, verified: true, count: 1 }));
      await once(client, "close");
    }
  },
);

nodeTest(
  "worker reassembles out-of-order chunks, ignores duplicates, and cleans up on disconnect",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("chunk-reassemble");
    const full = JSON.stringify({
      id: "chunked-1",
      tabId: "8",
      step: {
        type: "page_upload",
        target: { css: "input" },
        files: [{ name: "a.txt", mimeType: "text/plain", base64: "YQ==" }],
      },
    });
    const mid = Math.floor(full.length / 2);
    const port = fx.ports[0];
    assert.ok(port !== undefined);
    // Out of order + duplicate + invalid chunk.
    port.onMessage.fire({ __macuseChunk: "bad", index: 0, total: 999, slice: "x" });
    port.onMessage.fire({ __macuseChunk: "c1", index: 1, total: 2, slice: full.slice(mid) });
    port.onMessage.fire({ __macuseChunk: "c1", index: 1, total: 2, slice: "ignored" });
    assert.equal(fx.posted.length, 0);
    port.onMessage.fire({ __macuseChunk: "c1", index: 0, total: 2, slice: full.slice(0, mid) });
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.at(-1), {
      id: "chunked-1",
      dispatched: true,
      verified: true,
    });
    // Partial chunk dropped across disconnect must not leak into next port.
    port.onMessage.fire({ id: "" });
    port.onMessage.fire({ __macuseChunk: "c2", index: 0, total: 2, slice: full.slice(0, mid) });
    port.onDisconnect.fire();
    assert.equal(fx.ports.length, 2);
    fx.ports[1]?.onMessage.fire({
      __macuseChunk: "c2",
      index: 1,
      total: 2,
      slice: full.slice(mid),
    });
    await fx.flush();
    assert.equal(fx.posted.length, 1);
  },
);

nodeTest(
  "linked page_eval preserves dispatch evidence through the native host and session",
  { timeout: 10_000 },
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const { child, next } = await spawnHost(t);
    const fx = await loadWorkerFixture("eval-session");
    const session = new MacuseSession();
    t.after(() => session.stop());
    async function relay() {
      const { message } = await next();
      fx.ports[0]?.onMessage.fire(message);
      await fx.flush();
      child.stdin.write(encodeFrame(fx.posted.at(-1)));
      assert.ok(isObject(message) && isObject(message["step"]));
      return message["step"];
    }
    /** @param {string} expression */
    async function evaluate(expression) {
      const pending = session.callTool("macuse_act", {
        tabId: "8",
        action: { type: "page_eval", expression },
      });
      const first = await relay();
      if (first["type"] === "page_tabs") {
        assert.equal(first["capabilitiesOnly"], true);
        await relay();
      }
      return (await pending).structuredContent;
    }
    const runtime = await evaluate(
      '(() => { globalThis.changed = true; throw new SyntaxError("runtime"); })()',
    );
    assert.partialDeepStrictEqual(runtime, {
      dispatched: true,
      steps: [{ dispatched: true, status: "failed", error: { code: "action_failed" } }],
    });
    assert.notEqual(runtime.outcome, "not_dispatched");
    assert.partialDeepStrictEqual(await evaluate("1+"), {
      dispatched: false,
      outcome: "not_dispatched",
      error: { code: "action_failed" },
    });
    fx.setEvalImpl(async () => [{ error: "Frame with ID 0 was removed." }]);
    assert.partialDeepStrictEqual(await evaluate("location.reload()"), {
      dispatched: true,
      outcome: "unknown",
      error: { code: "unknown_outcome" },
    });
    const execute = t.mock.fn(async () => {
      throw new Error("Cannot find context after navigation");
    });
    fx.setEvalImpl(execute);
    assert.partialDeepStrictEqual(await evaluate("location.reload()"), {
      dispatched: true,
      outcome: "unknown",
      error: { code: "unknown_outcome" },
    });
    fx.tabMap.set(8, { ...fx.tabMap.get(8), url: "https://chromewebstore.google.com/detail/test" });
    assert.partialDeepStrictEqual(await evaluate("42"), {
      dispatched: false,
      outcome: "not_dispatched",
      error: { code: "permission_denied" },
    });
    assert.equal(execute.mock.callCount(), 1);
  },
);

nodeTest(
  "worker registers onInstalled and backs off rapid crash loops while keeping idle exits alive",
  async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("reconnect-backoff", {
      lastError: { message: "Native host has exited." },
    });
    assert.equal(fx.onStartup.listeners.size, 1);
    assert.equal(fx.onInstalled.listeners.size, 1);

    // Two idle handshake-only host exits spaced >= 5s apart keep reconnecting immediately.
    fx.ports[0]?.onMessage.fire({ id: "" });
    t.mock.timers.tick(6_000);
    fx.ports[0]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 2);
    fx.ports[1]?.onMessage.fire({ id: "" });
    t.mock.timers.tick(6_000);
    fx.ports[1]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 3);

    // A request replied to just before each crash must not reset the backoff.
    const request = { id: "list", step: { type: "page_tabs" } };
    fx.ports[2]?.onMessage.fire(request);
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.pop(), {
      id: request.id,
      tabs: [{ tabId: "5" }, { tabId: "8" }],
    });
    t.mock.timers.tick(5);
    fx.ports[2]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 3);
    t.mock.timers.tick(249);
    assert.equal(fx.ports.length, 3);
    t.mock.timers.tick(1);
    assert.equal(fx.ports.length, 4);
    fx.ports[3]?.onMessage.fire(request);
    await fx.flush();
    assert.partialDeepStrictEqual(fx.posted.pop(), { id: request.id });
    t.mock.timers.tick(5);
    fx.ports[3]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 4);
    t.mock.timers.tick(999);
    assert.equal(fx.ports.length, 4);
    t.mock.timers.tick(1);
    assert.equal(fx.ports.length, 5);
    fx.ports[4]?.onMessage.fire({ id: "" });
    t.mock.timers.tick(5_000);
    fx.ports[4]?.onDisconnect.fire();
    assert.equal(fx.ports.length, 6);
    fx.onInstalled.fire();
    assert.equal(fx.ports.length, 6);
  },
);
