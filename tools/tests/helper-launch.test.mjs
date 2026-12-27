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
      const path = args.at(-1);
      assert.ok(path !== undefined);
      const expected = args.includes(isolated ? "--socket" : "--daemon-socket");
      const child = start(
        process.execPath,
        ["-e", expected ? "setInterval(() => {}, 1000)" : "process.exit(1)"],
        options,
      );
      t.after(() => {
        child.kill("SIGKILL");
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
    await t.waitFor(() => assert.notEqual(child.signalCode, null));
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
    const server = createServer();
    t.after(() => {
      server.close();
    });
    server.listen(path);
    const session = await waiting;
    t.after(() => session.close());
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
      await t.waitFor(() => assert.equal(existsSync(dirname(path)), false));
      const closed = once(peer, "close");
      (reason === "abort" ? caller : deadline).abort();
      await Promise.all([failed, closed]);
      await t.waitFor(() => assert.notEqual(child.signalCode, null));
      assert.equal(process.listenerCount("exit"), listeners);
    },
  );

  nodeTest(`daemon ${reason} kills open and closes a late socket`, { timeout: 4000 }, async (t) => {
    const { launch, opened, deadline } = await fixture(t, false);
    const caller = new AbortController();
    const failed = assert.rejects(
      launch(caller.signal),
      reason === "abort" ? { name: "AbortError" } : AggregateError,
    );
    const { child, path } = await opened;
    (reason === "abort" ? caller : deadline).abort();
    await t.waitFor(() => assert.notEqual(child.signalCode, null));
    const server = createServer();
    t.after(() => {
      server.close();
    });
    server.listen(path);
    const [peer] = /** @type {unknown[]} */ (await once(server, "connection"));
    assert.ok(peer instanceof Socket);
    await once(peer, "close");
    await failed;
  });
}
