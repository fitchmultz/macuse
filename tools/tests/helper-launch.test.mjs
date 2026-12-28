import assert from "node:assert/strict";
import { spawn as start } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { Socket, createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

// Replace only /usr/bin/open. Exercise real child cancellation and Unix sockets offline.
const platform = {
  /** @param {string} file @param {string[]} args @param {import("node:child_process").SpawnOptions} _options @returns {import("node:child_process").ChildProcess} */
  launch(file, args, _options) {
    assert.fail(`Unexpected launch ${file} ${args.join(" ")}`);
  },
};
/** @type {typeof platform.launch} */
export const spawn = (...args) => platform.launch(...args);

async function loadBundle() {
  const url = new URL("../../lib/helper-bundle.mjs?offline-launch", import.meta.url).href;
  let redirected = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url && specifier === "node:child_process") {
        redirected = true;
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    /** @returns {Promise<typeof import("../../lib/helper-bundle.mjs")>} */
    const load = () => import(url);
    const bundle = await load();
    assert.ok(redirected, "Refusing to launch real apps");
    return bundle;
  } finally {
    hooks.deregister();
  }
}
/** @type {ReturnType<typeof loadBundle> | undefined} */
let bundlePromise;

/** @param {import("node:test").TestContext} t @param {boolean} isolated */
async function fixture(t, isolated) {
  bundlePromise ??= loadBundle();
  const { launchHelperSession } = await bundlePromise;
  const dir = await mkdtemp(join(tmpdir(), "mu-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, "Offline.app");
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (/** @type {number} */ ms) =>
    ms === (isolated ? 10_000 : 2_000) ? deadline.signal : timeout(ms),
  );
  /** @type {PromiseWithResolvers<{path:string, child:import("node:child_process").ChildProcess}>} */
  const opened = Promise.withResolvers();
  const wrapper = t.mock.method(
    platform,
    "launch",
    (/** @type {Parameters<typeof spawn>} */ ...[file, args, options]) => {
      if (file !== "/usr/bin/open") {
        throw new Error("No stdio helper in fixture");
      }
      assert.ok(!args.includes("-W"), "open must return without waiting for the helper to exit");
      const path = args.at(-1);
      assert.ok(path !== undefined);
      const expected = args.includes(isolated ? "--socket" : "--daemon-socket");
      const child = start(
        process.execPath,
        ["-e", expected ? "setInterval(() => {}, 1000)" : "process.exit(1)"],
        options,
      );
      const closed = new Promise((resolve) => {
        child.once("close", resolve);
      });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await closed;
      });
      if (expected) {
        opened.resolve({ path, child });
      }
      return child;
    },
  );
  const launch = (/** @type {AbortSignal} */ signal) =>
    launchHelperSession(app, { signal, isolated });
  return { launch, opened: opened.promise, deadline, wrapper };
}

nodeTest("direct launches pass the first-use flag and dispose the child", async (t) => {
  bundlePromise ??= loadBundle();
  const { launchHelperSession } = await bundlePromise;
  const wrapper = t.mock.method(platform, "launch", () =>
    start(process.execPath, ["-e", "process.stdin.resume()"]),
  );
  for (const promptOnFirstUse of [false, true]) {
    const session = await launchHelperSession("offline", { stdio: true, promptOnFirstUse });
    try {
      assert.deepEqual(
        wrapper.mock.calls.at(-1)?.arguments[1],
        promptOnFirstUse ? ["--stdio", "--prompt-on-first-use"] : ["--stdio"],
      );
    } finally {
      await session.close();
    }
    assert.equal(session[Symbol.asyncDispose], session.close);
  }
});

nodeTest(
  "stdio disposal signals only its owned child and waits for a stubborn process to exit",
  async (t) => {
    bundlePromise ??= loadBundle();
    const { launchHelperSession } = await bundlePromise;
    const child = start(process.execPath, [
      "-e",
      'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 60000);',
    ]);
    const exit = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await exit;
    });
    t.mock.method(platform, "launch", () => child);
    const raw = t.mock.method(process, "kill", () => {
      throw new Error("unexpected raw PID signal");
    });
    const ready = once(child.stdout, "data");
    const session = await launchHelperSession("offline", { stdio: true });
    await ready;
    await session.close();
    assert.equal(raw.mock.callCount(), 0);
    assert.equal(child.signalCode, "SIGKILL");
    await session.close();
    assert.equal(raw.mock.callCount(), 0);
  },
);

nodeTest("nonzero LaunchServices exits fall back from daemon to stdio", async (t) => {
  const { launch, wrapper } = await fixture(t, false);
  wrapper.mock.mockImplementation((file, args, options) => {
    if (file === "/usr/bin/open") {
      return start(process.execPath, ["-e", "process.exit(1)"], options);
    }
    assert.deepEqual(args, ["--stdio"]);
    return start(process.execPath, ["-e", "process.stdin.resume()"], options);
  });
  await using session = await launch(new AbortController().signal);
  assert.equal(session.transport, "stdio");
  assert.equal(wrapper.mock.calls[0]?.arguments[1].includes("--daemon-socket"), true);
});

nodeTest("launch failures explain both LaunchServices and stdio errors", async (t) => {
  const { launch, wrapper } = await fixture(t, true);
  wrapper.mock.mockImplementation((file, args, options) => {
    if (file === "/usr/bin/open") {
      return start(process.execPath, ["-e", "process.exit(1)"], options);
    }
    return start(file, args, options);
  });
  await assert.rejects(launch(new AbortController().signal), {
    name: "AggregateError",
    message: /LaunchServices failed to launch helper \(exit 1\).*stdio fallback: .*ENOENT/u,
  });
});

nodeTest("a long helper directory falls back to an isolated socket", async (t) => {
  bundlePromise ??= loadBundle();
  const { launchHelperSession } = await bundlePromise;
  const app = join(tmpdir(), "長".repeat(40), "Offline.app");
  const wrapper = t.mock.method(
    platform,
    "launch",
    (/** @type {Parameters<typeof spawn>} */ ...[file, args, options]) => {
      assert.equal(file, "/usr/bin/open");
      assert.ok(args.includes("--socket"));
      const path = args.at(-1);
      assert.ok(path !== undefined);
      const peer = createConnection(path);
      t.after(() => {
        peer.destroy();
      });
      return start(process.execPath, ["-e", "process.exit(0)"], options);
    },
  );
  await using session = await launchHelperSession(app);
  assert.equal(wrapper.mock.callCount(), 1);
  assert.equal(session.transport, "socket");
  assert.equal(session.sharedDaemon, undefined);
});

nodeTest(
  "permission errors from a daemon probe are not a reason to launch a new helper",
  async (t) => {
    const { launch, wrapper } = await fixture(t, false);
    const failure = Object.assign(new Error("denied"), { code: "EACCES" });
    t.mock.method(Socket.prototype, "connect", () => {
      throw failure;
    });
    wrapper.mock.mockImplementation(() => {
      throw new Error("unexpected launch");
    });
    await assert.rejects(launch(new AbortController().signal), failure);
    assert.equal(wrapper.mock.callCount(), 0);
  },
);

nodeTest(
  "isolated session disposal drains the accepted socket before removing its directory",
  { timeout: 4000 },
  async (t) => {
    const { launch, wrapper } = await fixture(t, true);
    /** @type {PromiseWithResolvers<string>} */
    const launched = Promise.withResolvers();
    wrapper.mock.mockImplementation((file, args, options) => {
      assert.equal(file, "/usr/bin/open");
      const path = args.at(-1);
      assert.ok(path !== undefined);
      launched.resolve(path);
      return start(process.execPath, ["-e", "process.exit(0)"], options);
    });
    const pending = launch(new AbortController().signal);
    const path = await launched.promise;
    const peer = createConnection(path);
    t.after(() => {
      peer.destroy();
    });
    const session = await pending;
    let closed = false;
    session.input.once("close", () => {
      closed = true;
    });
    await session[Symbol.asyncDispose]();
    assert.equal(closed, true);
    assert.equal(existsSync(dirname(path)), false);
  },
);

nodeTest(
  "an isolated abort before connection removes the listening directory",
  { timeout: 4000 },
  async (t) => {
    const { launch, opened } = await fixture(t, true);
    const caller = new AbortController();
    const failed = assert.rejects(launch(caller.signal), { name: "AbortError" });
    const { child, path } = await opened;
    caller.abort();
    await failed;
    assert.equal(existsSync(dirname(path)), false);
    assert.notEqual(child.signalCode, null);
  },
);

nodeTest(
  "aborting the launcher keeps startup alive for another daemon client",
  { timeout: 4000 },
  async (t) => {
    const { launch, opened, wrapper } = await fixture(t, false);
    const caller = new AbortController();
    const follower = new AbortController();
    const failed = assert.rejects(launch(caller.signal), { name: "AbortError" });
    const { child, path } = await opened;
    const connect = t.mock.method(Socket.prototype, "connect");
    const waiting = launch(follower.signal);
    const probe = connect.mock.calls[0]?.result;
    connect.mock.restore();
    assert.ok(probe instanceof Socket);
    // The follower must finish its direct probe and join the existing launch first.
    await once(probe, "error");
    await nextTurn();
    assert.equal(getEventListeners(follower.signal, "abort").length, 1);
    caller.abort();
    await failed;
    assert.equal(child.killed, false);
    await using server = createServer();
    server.listen(path);
    await using session = await waiting;
    assert.equal(session.sharedDaemon, true);
    assert.equal(wrapper.mock.callCount(), 1);
    assert.equal(getEventListeners(follower.signal, "abort").length, 0);
  },
);

for (const reason of ["abort", "timeout"]) {
  nodeTest(
    `isolated ${reason} after connection releases the socket and stalled open`,
    { timeout: 4000 },
    async (t) => {
      const { launch, opened, deadline } = await fixture(t, true);
      const caller = new AbortController();
      const listeners = process.listenerCount("exit");
      const failed = assert.rejects(
        launch(caller.signal),
        reason === "abort" ? { name: "AbortError" } : AggregateError,
      );
      const { child, path } = await opened;
      const peer = createConnection(path);
      t.after(() => {
        peer.destroy();
      });
      await once(peer, "connect");
      await t.waitFor(() => assert.equal(existsSync(path), false));
      const closed = once(peer, "close");
      (reason === "abort" ? caller : deadline).abort();
      await Promise.all([failed, closed]);
      assert.equal(existsSync(dirname(path)), false);
      assert.notEqual(child.signalCode, null);
      assert.equal(process.listenerCount("exit"), listeners);
    },
  );

  nodeTest(
    `daemon ${reason} kills open and stops probing the socket`,
    { timeout: 4000 },
    async (t) => {
      const { launch, opened, deadline } = await fixture(t, false);
      const caller = new AbortController();
      const failed = assert.rejects(
        launch(caller.signal),
        reason === "abort" ? { name: "AbortError" } : AggregateError,
      );
      const { child } = await opened;
      const connect = t.mock.method(Socket.prototype, "connect");
      (reason === "abort" ? caller : deadline).abort();
      await failed;
      assert.notEqual(child.signalCode, null);
      assert.equal(connect.mock.callCount(), 0);
    },
  );
}
