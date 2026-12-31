import assert from "node:assert/strict";
import { once } from "node:events";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { isObject } from "../../lib/guards.mjs";
import { RemoteMacuseSession } from "../../roam/remote-session.ts";

nodeTest("aborting one of two cold calls does not stop the remote bridge", async (t) => {
  const starting = Promise.withResolvers();
  const allowStart = Promise.withResolvers();
  /** @type {PromiseWithResolvers<number>} */
  const exited = Promise.withResolvers();
  let launches = 0;
  let closes = 0;
  let calls = 0;
  const remote = new RemoteMacuseSession(async (handlers, ctx) => {
    launches += 1;
    starting.resolve(undefined);
    await allowStart.promise;
    ctx.abortSignal?.throwIfAborted();
    handlers.onStdout(Buffer.from('{"jsonrpc":"2.0","method":"ready"}\n'));
    const close = () => {
      closes += 1;
      exited.resolve(0);
    };
    return {
      exited: exited.promise,
      closeStdin: close,
      close,
      write(data) {
        calls += 1;
        const request = /** @type {unknown} */ (JSON.parse(Buffer.from(data).toString()));
        assert.ok(isObject(request));
        const result = {
          content: [{ type: "text", text: "remote" }],
          isError: false,
          details: { macuse: {} },
          structuredContent: {
            tool: "macuse_list",
            isError: false,
            error: null,
            dispatched: true,
            outcome: null,
            steps: [],
            completedCount: null,
            totalCount: null,
            savedImage: null,
          },
        };
        handlers.onStdout(
          Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: request["id"], result })}\n`),
        );
      },
    };
  });
  t.after(async () => {
    allowStart.resolve(undefined);
    await remote.stop();
  });
  const abort = new AbortController();
  const first = remote.callTool("macuse_list", {}, { signal: abort.signal });
  await starting.promise;
  const second = remote.callTool("macuse_list", {});
  abort.abort();
  assert.equal((await first).structuredContent.outcome, "not_dispatched");
  allowStart.resolve(undefined);
  assert.equal((await second).isError, false);
  assert.equal(calls, 1);
  assert.equal(launches, 1);
  assert.equal(closes, 0);
  await remote.stop();
  assert.equal(closes, 1);
});

nodeTest(
  "cold launch cancellation and timeout finish before SSH returns and reap late processes",
  async (t) => {
    for (const [reason, message] of Object.entries({
      "caller aborts": "Cancelled before dispatch.",
      "startup times out": "SSH startup timed out",
      "session stops": "Macuse session is stopped.",
    })) {
      await t.test(reason, async (subtest) => {
        /** @type {PromiseWithResolvers<AbortSignal | undefined>} */
        const starting = Promise.withResolvers();
        const release = Promise.withResolvers();
        /** @type {PromiseWithResolvers<number>} */
        const exited = Promise.withResolvers();
        let stops = 0;
        const remote = new RemoteMacuseSession(async (_, ctx) => {
          starting.resolve(ctx.abortSignal);
          await release.promise;
          const close = () => {
            stops += 1;
            exited.resolve(0);
          };
          return {
            exited: exited.promise,
            closeStdin: close,
            close,
            write: () => assert.fail("must not dispatch a cancelled call"),
          };
        });
        const caller = new AbortController();
        const timeout = new AbortController();
        subtest.mock.method(AbortSignal, "timeout", () => timeout.signal);
        let returned = false;
        const call = remote
          .callTool("macuse_list", {}, { signal: caller.signal })
          .then((result) => {
            returned = true;
            return result;
          });
        const launchSignal = await starting.promise;
        assert.ok(launchSignal);
        const cancelled = once(launchSignal, "abort");
        const stopping = reason === "session stops" ? remote.stop() : undefined;
        try {
          if (reason === "caller aborts") {
            caller.abort();
          } else if (reason === "startup times out") {
            timeout.abort(new DOMException("SSH startup timed out", "TimeoutError"));
          }
          await cancelled;
          await nextTick();
          assert.equal(returned, true, "the caller must finish before uncooperative SSH startup");
          const result = await call;
          assert.equal(result.structuredContent.outcome, "not_dispatched");
          assert.equal(result.structuredContent.error?.message, message);
          await (stopping ?? remote.stop());
          assert.equal(stops, 0, "there is no process to stop yet");
        } finally {
          release.resolve(undefined);
          await remote.stop();
        }
        await exited.promise;
        assert.equal(stops, 1);
      });
    }
  },
);

nodeTest("a live bridge reports the SSH disconnect and its stderr", async (t) => {
  /** @type {PromiseWithResolvers<number>} */
  const exited = Promise.withResolvers();
  const remote = new RemoteMacuseSession(
    async (handlers) => {
      handlers.onStdout(Buffer.from('{"jsonrpc":"2.0","method":"ready"}\n'));
      return {
        exited: exited.promise,
        closeStdin: () => undefined,
        close: () => undefined,
        write() {
          handlers.onStderr?.(Buffer.from("Connection closed by remote host\n"));
          exited.reject(new Error("pi-env transport disconnected"));
        },
      };
    },
    () => {
      throw new Error("disconnect notification failed");
    },
  );
  t.after(() => remote.stop());
  await assert.rejects(remote.callTool("macuse_list", {}), {
    message: "pi-env transport disconnected: Connection closed by remote host",
  });
});

nodeTest("a failed cold launch is not dispatched and the next call reconnects", async (t) => {
  let launches = 0;
  let disconnects = 0;
  /** @type {PromiseWithResolvers<number>} */
  const exited = Promise.withResolvers();
  const remote = new RemoteMacuseSession(
    async (handlers) => {
      if (++launches === 1) {
        throw new Error("SSH unavailable");
      }
      handlers.onStdout(Buffer.from('{"jsonrpc":"2.0","method":"ready"}\n'));
      return {
        exited: exited.promise,
        closeStdin: () => exited.resolve(0),
        close: () => exited.resolve(0),
        write(data) {
          const frame = /** @type {unknown} */ (JSON.parse(Buffer.from(data).toString()));
          assert.ok(isObject(frame));
          handlers.onStdout(
            Buffer.from(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: frame["id"],
                result: {
                  content: [{ type: "text", text: "reconnected" }],
                  isError: false,
                  details: { macuse: {} },
                  structuredContent: {
                    tool: "macuse_list",
                    isError: false,
                    error: null,
                    dispatched: true,
                    outcome: null,
                    steps: [],
                    completedCount: null,
                    totalCount: null,
                    savedImage: null,
                  },
                },
              })}\n`,
            ),
          );
        },
      };
    },
    () => {
      disconnects += 1;
      throw new Error("disconnect hook failed");
    },
  );
  t.after(() => remote.stop());
  const input = {
    windowId: 42,
    actions: [
      { type: "read_value", ref: "a1" },
      { type: "read_text", ref: "a2" },
    ],
  };
  const failed = await remote.callTool("macuse_act", input);
  assert.deepEqual(failed.structuredContent.error, { message: "SSH unavailable" });
  assert.equal(failed.structuredContent.outcome, "not_dispatched");
  assert.equal(failed.structuredContent.completedCount, 0);
  assert.equal(failed.structuredContent.totalCount, 2);
  assert.equal(disconnects, 1);

  const abort = AbortSignal.abort();
  const cancelled = await remote.callTool("macuse_act", input, { signal: abort });
  assert.deepEqual(cancelled.structuredContent.error, { message: "Cancelled before dispatch." });
  assert.equal(cancelled.structuredContent.completedCount, 0);
  assert.equal(cancelled.structuredContent.totalCount, 2);
  const single = await remote.callTool(
    "macuse_act",
    { windowId: 42, action: { type: "read_value", ref: "a1" } },
    { signal: abort },
  );
  assert.equal(single.structuredContent.completedCount, 0);
  assert.equal(single.structuredContent.totalCount, 1);
  assert.equal(launches, 1);
  const listed = await remote.callTool("macuse_list", {});
  assert.deepEqual(listed.content, [{ type: "text", text: "reconnected" }]);
  assert.equal(launches, 2);

  await remote.stop();
  const stopped = await remote.callTool("macuse_act", input, { signal: abort });
  assert.deepEqual(stopped.structuredContent.error, { message: "Macuse session is stopped." });
  assert.equal(stopped.structuredContent.completedCount, 0);
  assert.equal(stopped.structuredContent.totalCount, 2);
  assert.equal(launches, 2);
  assert.equal(disconnects, 1);
});
