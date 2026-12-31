import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import nodeTest from "node:test";
import sourceMacuse from "../../extensions/macuse.ts";
import { isObject } from "../../lib/guards.mjs";
import {
  fauxToolCall,
  fixture,
  mac,
  recordLoadout,
  runCommand,
  scriptedFixture,
} from "./pi-lifecycle.test-support.mjs";

/** @typedef {Awaited<ReturnType<typeof fixture>>} Fixture */

/** @param {Fixture} f @param {string} id */
function list(f, id) {
  const tool = f.session.getToolDefinition("macuse_list");
  assert.ok(tool);
  return tool.execute(
    id,
    { includeWindows: false, includeApps: false },
    undefined,
    undefined,
    f.session.extensionRunner.createToolContext(id, undefined),
  );
}

nodeTest(
  "stop, tree navigation, reload, and shutdown disconnect an open helper transport",
  mac,
  async (t) => {
    const f = await fixture(t);
    await recordLoadout(f, "Save a branch before opening a native connection");
    const branch = f.sessionManager.getLeafId();
    assert.ok(branch !== null);
    f.sessionManager.appendMessage({ role: "user", content: "Another branch", timestamp: 1 });
    const baseline = process.listenerCount("beforeExit");
    const boundaries = [
      () => runCommand(f, "macuse-stop"),
      () => f.session.navigateTree(branch),
      () => f.session.reload(),
      () => f.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
    ];
    for (const [index, disconnect] of boundaries.entries()) {
      if (index === 0) {
        await Promise.all([list(f, "connect-first"), list(f, "connect-second")]);
      } else {
        await list(f, `connect-${index}`);
      }
      assert.equal(f.native.sessions.opened, index + 1);
      assert.match(
        (await runCommand(f, "macuse-status"))[0]?.text ?? "",
        /Macuse Helper: connected/u,
      );
      if (index === 0) {
        assert.equal(process.listenerCount("beforeExit"), baseline + 1);
        assert.match((await runCommand(f, "macuse-reset"))[0]?.text ?? "", /Snapshots cleared: 1/u);
        assert.equal(f.native.sessions.closed, 0);
      }
      await disconnect();
      assert.equal(f.native.sessions.closed, index + 1);
      assert.equal(process.listenerCount("beforeExit"), baseline);
      assert.match((await runCommand(f, "macuse-status"))[0]?.text ?? "", /Macuse is idle/u);
    }
  },
);

/** @param {string} source @param {string} tag */
const moduleUrl = (source, tag) =>
  `data:text/javascript,${encodeURIComponent(source)}#${encodeURIComponent(tag)}`;

/** @param {import("node:test").TestContext} t @param {Fixture} f */
async function pauseFirstLoad(t, f) {
  const stateUrl = moduleUrl(
    `
    export const entered = Promise.withResolvers();
    export const release = Promise.withResolvers();
    export const state = { fail: false };
  `,
    f.dir,
  );
  const realSession = new URL("../../lib/macuse-session.mjs", import.meta.url).href;
  const wrapped = moduleUrl(
    `
    import { entered, release, state } from ${JSON.stringify(stateUrl)};
    import { MacuseSession as RealSession } from ${JSON.stringify(realSession)};
    export { failureResult } from ${JSON.stringify(realSession)};
    entered.resolve();
    await release.promise;
    export class MacuseSession extends RealSession {
      constructor() {
        if (state.fail) {
          state.fail = false;
          throw new Error("\u001b[31mWorking directory unavailable\u001b[0m");
        }
        super();
      }
    }
  `,
    f.dir,
  );
  const source = new URL("../../extensions/macuse.ts", import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "../lib/macuse-session.mjs" && context.parentURL === source
        ? { url: wrapped, shortCircuit: true }
        : next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  /** @returns {Promise<{ entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>, state: { fail: boolean } }>} */
  const loadState = () => import(stateUrl);
  return loadState();
}

nodeTest(
  "stopping a pending SDK session cancels both calls before any native dispatch",
  mac,
  async (t) => {
    const f = await fixture(t, { installed: false, extensionFactories: [sourceMacuse] });
    const { entered, release } = await pauseFirstLoad(t, f);
    const baseline = process.listenerCount("beforeExit");
    const pending = Promise.allSettled([list(f, "first"), list(f, "second")]);
    try {
      await entered.promise;
      assert.match((await runCommand(f, "macuse-status"))[0]?.text ?? "", /Macuse is idle/u);
      assert.equal(f.native.sessions.opened, 0);
      assert.equal(process.listenerCount("beforeExit"), baseline + 1);
      const stopping = runCommand(f, "macuse-stop");
      release.resolve();
      assert.match((await stopping)[0]?.text ?? "", /disconnected/u);
      for (const result of await pending) {
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /macuse session stopped before dispatch/u);
      }
      assert.deepEqual(f.native.methods, []);
      assert.equal(process.listenerCount("beforeExit"), baseline);
    } finally {
      release.resolve();
      await pending;
    }
  },
);

nodeTest(
  "reset reports and sanitizes failed initialization, detaches cleanup, and allows retry",
  mac,
  async (t) => {
    const f = await fixture(t, { installed: false, extensionFactories: [sourceMacuse] });
    const { entered, release, state } = await pauseFirstLoad(t, f);
    const baseline = process.listenerCount("beforeExit");
    state.fail = true;
    const failing = assert.rejects(
      list(f, "fail-initialization"),
      /Working directory unavailable/u,
    );
    try {
      await entered.promise;
      const resetting = runCommand(f, "macuse-reset");
      release.resolve();
      assert.deepEqual(await resetting, [
        { level: "error", text: "Working directory unavailable" },
      ]);
      await failing;
      assert.equal(f.native.sessions.opened, 0);
      assert.equal(process.listenerCount("beforeExit"), baseline);
      await list(f, "retry after failure");
      assert.equal(f.native.sessions.opened, 1);
      assert.match((await runCommand(f, "macuse-reset"))[0]?.text ?? "", /Snapshots cleared: 1/u);
    } finally {
      release.resolve();
      await failing;
    }
  },
);

nodeTest(
  "Pi forwards an invalid working directory as a refused mutation without launching the helper",
  mac,
  async (t) => {
    const dirError = "Live working directory '/deleted' is no longer accessible.";
    /** @type {import("@earendil-works/pi-coding-agent").ExtensionFactory} */
    const owner = (pi) => {
      pi.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
        if (isObject(request) && "sessionManager" in request) {
          request["result"] = { cwd: "/deleted", error: dirError };
        }
      });
    };
    const f = await scriptedFixture(
      t,
      [
        fauxToolCall("macuse_act", {
          windowId: 7,
          snapshotId: "s",
          action: { type: "press", ref: "e1" },
        }),
        undefined,
      ],
      [owner],
    );
    await f.session.prompt("Attempt Macuse Act while the selected directory is missing");
    const result = f.session.messages.find((message) => message.role === "toolResult");
    assert.ok(result?.isError === true);
    assert.ok(result.content.some((part) => part.type === "text" && part.text.includes(dirError)));
    const details = result.details;
    assert.ok(isObject(details) && isObject(details["macuse"]));
    assert.equal(details["macuse"]["dispatched"], false);
    assert.equal(details["macuse"]["outcome"], "not_dispatched");
    assert.equal(f.native.sessions.opened, 0);
  },
);
