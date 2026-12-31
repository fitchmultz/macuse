import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import nodeTest from "node:test";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  assertStructured,
  fixture,
  isolatedHome,
  pressRequest,
  trackServerSockets,
  writeBrowserFrame,
} from "./macuse-session.test-support.mjs";

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {string} message
 * @returns {Promise<T>}
 */
async function withDeadline(promise, message) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
    }, 5_000);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

nodeTest("MacuseSession stop is terminal, idempotent, and supports await using", async () => {
  let stops = 0;
  let calls = 0;
  const stopGate = Promise.withResolvers();
  /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
  const nativeClient = {
    async call() {
      calls++;
      return {};
    },
    async reset() {
      calls++;
      return { cleared: 0 };
    },
    async stop() {
      stops++;
      await stopGate.promise;
    },
    status: () => ({ running: true, activeRequests: 0 }),
  };
  const session = new MacuseSession({ nativeClient });
  const firstStop = session.stop();
  const secondStop = session.stop();
  const afterStop = assertStructured(await session.callTool("macuse_list", {}));
  const resetAfterStop = assertStructured(await session.reset());
  assert.equal(afterStop.outcome, "not_dispatched");
  assert.equal(afterStop.dispatched, false);
  assert.equal(resetAfterStop.outcome, "not_dispatched");
  stopGate.resolve(undefined);
  await Promise.all([firstStop, secondStop]);
  await session.stop();
  assert.equal(stops, 1);
  assert.equal(calls, 0);

  let normalStops = 0;
  {
    await using _normal = new MacuseSession({
      nativeClient: {
        ...nativeClient,
        async stop() {
          normalStops++;
        },
      },
    });
    assert.equal(normalStops, 0);
  }
  assert.equal(normalStops, 1);

  let throwingStops = 0;
  await assert.rejects(async () => {
    await using _throwing = new MacuseSession({
      nativeClient: {
        ...nativeClient,
        async stop() {
          throwingStops++;
        },
      },
    });
    throw new Error("boom");
  }, /boom/u);
  assert.equal(throwingStops, 1);
});

nodeTest(
  "MacuseSession stop does not deadlock on in-flight requestCode and rejects concurrent code entry",
  async (t) => {
    const { trackCleanup } = await isolatedHome(t, "macuse-stop-code-");
    const server = createServer((socket) => {
      readFrames(socket, toBrowser, (id) => {
        writeBrowserFrame(socket, {
          id,
          browser: "Chrome",
          tabs: [
            {
              tabId: "7",
              title: "T",
              url: "https://example.org/",
              selected: false,
              index: 1,
              browserWindowId: 1,
            },
          ],
          supportedActions: ["page_enter_code"],
        });
      });
    });
    const closeServer = trackServerSockets(server);
    server.listen(join(await linkDirectory(true), "aaaaaaaaaaaaaaaa.sock"));
    await once(server, "listening");
    trackCleanup(closeServer);

    /** @type {PromiseWithResolvers<AbortSignal>} */
    const entered = Promise.withResolvers();
    const finishCode = Promise.withResolvers();
    trackCleanup(() => {
      finishCode.resolve(undefined);
    });

    let codeStops = 0;
    const codeSession = new MacuseSession({
      nativeClient: {
        call: async () => ({}),
        reset: async () => ({ cleared: 0 }),
        async stop() {
          codeStops++;
        },
        status: () => ({ running: true, activeRequests: 0 }),
      },
    });
    const codeInput = {
      browserId: "aaaaaaaaaaaaaaaa",
      tabId: "7",
      action: { type: "page_enter_code", target: { ref: "otp" } },
    };
    const pendingCall = codeSession.callTool("macuse_act", codeInput, {
      async requestCode(_host, signal) {
        entered.resolve(signal);
        await finishCode.promise;
        await codeSession.stop();
        return;
      },
    });
    const promptSignal = await withDeadline(
      Promise.race([
        entered.promise,
        pendingCall.then(() => {
          throw new Error("requestCode was not invoked");
        }),
      ]),
      "Timed out waiting for requestCode",
    );

    /** @type {Promise<void> | undefined} */
    let reentrantStop;
    promptSignal.addEventListener(
      "abort",
      () => {
        reentrantStop = codeSession.stop();
      },
      { once: true },
    );
    const rejectedConcurrent = assertStructured(
      await codeSession.callTool("macuse_act", codeInput, {
        requestCode: async () => "123456",
      }),
    );
    assert.equal(rejectedConcurrent.outcome, "not_dispatched");
    assert.match(rejectedConcurrent.error?.message ?? "", /already in progress/u);

    const stopPromise = codeSession.stop();
    assert.equal(reentrantStop, stopPromise);
    assert.equal(promptSignal.aborted, true);
    try {
      await withDeadline(stopPromise, "MacuseSession.stop() deadlocked on requestCode.");
    } finally {
      finishCode.resolve(undefined);
    }
    assert.equal(codeStops, 1);
    assert.equal(assertStructured(await pendingCall).outcome, "not_dispatched");
  },
);

nodeTest(
  "reset handles reentrant stop without restarting and cancels reentrant calls during ordinary reset",
  async () => {
    /** @param {(session: MacuseSession) => void} onAbort */
    const startAbortableObserve = async (onAbort) => {
      let resetCalls = 0;
      let stopCalls = 0;
      let listCalls = 0;
      const entered = Promise.withResolvers();
      /** @type {MacuseSession} */
      const session = new MacuseSession({
        nativeClient: {
          async call(method, _params, options) {
            if (method === "list") {
              listCalls++;
              return { windows: [] };
            }
            const abortDone = Promise.withResolvers();
            assert.ok(options?.signal);
            options.signal.addEventListener(
              "abort",
              () => {
                onAbort(session);
                abortDone.resolve(undefined);
              },
              { once: true },
            );
            entered.resolve(undefined);
            await abortDone.promise;
            throw new Error("aborted");
          },
          async reset() {
            resetCalls++;
            return { cleared: 0 };
          },
          async stop() {
            stopCalls++;
          },
          status: () => ({ running: true, activeRequests: 0 }),
        },
      });
      const pendingObserve = session.callTool("macuse_observe", { windowId: 7 });
      await entered.promise;
      return {
        session,
        pendingObserve,
        counts: () => ({ resetCalls, stopCalls, listCalls }),
      };
    };

    /** @type {Promise<void> | undefined} */
    let stopPromise;
    const stopping = await startAbortableObserve((session) => {
      stopPromise = session.stop();
    });
    const resetResult = assertStructured(await stopping.session.reset({ restart: true }));
    assert.ok(stopPromise);
    await stopPromise;
    await stopping.pendingObserve;
    const afterStop = assertStructured(await stopping.session.callTool("macuse_list", {}));
    assert.deepEqual(stopping.counts(), { resetCalls: 0, stopCalls: 1, listCalls: 0 });
    assert.equal(resetResult.isError, true);
    assert.equal(resetResult.outcome, "not_dispatched");
    assert.equal(resetResult.error?.message, "Macuse session is stopped.");
    assert.equal(afterStop.outcome, "not_dispatched");

    /** @type {Promise<ReturnType<typeof assertStructured>> | undefined} */
    let reentrantList;
    const ordinary = await startAbortableObserve((session) => {
      reentrantList = session.callTool("macuse_list", {}).then((res) => assertStructured(res));
    });
    const ordinaryReset = assertStructured(await ordinary.session.reset());
    assert.ok(reentrantList);
    const reentrantResult = await reentrantList;
    await ordinary.pendingObserve;
    assert.equal(ordinaryReset.isError, false);
    assert.equal(ordinary.counts().listCalls, 0);
    assert.equal(reentrantResult.outcome, "not_dispatched");
    assert.equal(reentrantResult.error?.message, "Cancelled before dispatch.");
  },
);

nodeTest("invalid programmatic timeouts do not dispatch or cancel sibling calls", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { nativeClient, calls } = fixture({});
  /** @type {AbortSignal | undefined} */
  let activeSignal;
  const session = new MacuseSession({
    nativeClient: {
      ...nativeClient,
      async call(method, params, options) {
        if (method === "act") {
          activeSignal = options?.signal;
          entered.resolve(undefined);
          await release.promise;
        }
        return nativeClient.call(method, params, options);
      },
    },
  });
  const active = session.callTool("macuse_act", pressRequest);
  await entered.promise;
  const queued = session.callTool("macuse_list");
  const resets = [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1].map((timeoutMs) =>
    session.callTool("macuse_reset", {}, { timeoutMs }),
  );
  const wasAborted = activeSignal?.aborted;
  release.resolve(undefined);
  for (const reset of resets) {
    const result = assertStructured(await reset);
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.error?.["code"], "invalid_argument");
  }
  assert.equal(wasAborted, false);
  assert.equal((await active).isError, false);
  assert.equal((await queued).isError, false);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["act", "list"],
  );
});

nodeTest("validation snapshots nested input before a queued call can be changed", async () => {
  const { session, calls } = fixture({});
  const input = { condition: { kind: "window_title", text: "Original" } };
  const barrier = session.reset();
  const pending = session.callTool("macuse_wait", input);
  assert.equal(calls.length, 1);
  input.condition.text = "";
  await barrier;
  assert.equal((await pending).isError, false);
  assert.deepEqual(calls[1]?.params["condition"], { kind: "window_title", text: "Original" });
});
