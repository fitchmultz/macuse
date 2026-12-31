import assert from "node:assert/strict";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isObject } from "../../lib/guards.mjs";
import { hold, nativeFixture, sharedFixture } from "./native-stream-fixture.mjs";

const notDispatched = { details: { outcome: "not_dispatched", dispatched: false } };
const unknownOutcome = {
  code: "unknown_outcome",
  details: { outcome: "unknown", dispatched: true },
};

nodeTest("missing or malformed daemon identities close without dispatch", async (t) => {
  const { NativeClient, methods, sessions, controls, socket } = await sharedFixture(t);
  const cases = [
    null,
    { appPath: "bad\0path" },
    { appPath: 1 },
    { pid: 0 },
    { pid: 1.5 },
    { pid: 2 ** 53 },
  ];
  for (const identity of cases) {
    await using client = new NativeClient();
    const transport = await socket(identity);
    if (identity === null) {
      transport.input.push(null);
    }
    controls.launch = async () => transport;
    await assert.rejects(client.call("list"), {
      ...notDispatched,
      message: /did not identify itself/u,
    });
    assert.equal(client.status().pid, undefined);
  }
  assert.equal(sessions.closed, cases.length);
  assert.deepEqual(methods, []);
});

nodeTest("invalid ping and duplicate hello cannot replace the daemon PID", async (t) => {
  const { NativeClient, controls, socket, sessions } = await sharedFixture(t);
  const transport = await socket();
  controls.launch = async () => transport;
  await using client = new NativeClient();
  await client.call("list");
  const write = t.mock.method(transport.output, "write", (/** @type {string} */ line) => {
    const frame = /** @type {unknown} */ (JSON.parse(line));
    assert.ok(isObject(frame) && typeof frame["id"] === "string");
    const { id } = frame;
    transport.input.write(JSON.stringify({ id, ok: true, result: { pid: 2 ** 53 } }) + "\n");
    return true;
  });
  await client.call("ping");
  write.mock.restore();
  assert.equal(client.status().pid, 123);
  transport.input.write(JSON.stringify({ hello: true, pid: 9999, buildTag: "fixture" }) + "\n");
  await nextTurn();
  assert.equal(client.status().running, false);
  assert.equal(sessions.closed, 1);
  assert.equal(sessions.recordedPid, 123);
});

nodeTest("stale daemon and stale replacement never receive the action", async (t) => {
  const { NativeClient, controls, methods, sessions, socket } = await sharedFixture(t);
  const initial = await socket({ pid: 4242, appPath: "/old-helper.app" });
  const replacement = await socket({ pid: 4243, buildTag: "old-tag" });
  controls.launch = async () => (sessions.closed === 0 ? initial : replacement);
  await using client = new NativeClient();
  await assert.rejects(client.call("act"), {
    ...notDispatched,
    message: /Replacement Macuse Helper did not match the expected bundle identity/u,
  });
  assert.deepEqual(methods, ["shutdown", "terminate:4242"]);
  assert.equal(sessions.closed, 2);
});

nodeTest("daemon identity resolves helper symlinks and reports invalid paths", async (t) => {
  const { NativeClient, methods, controls, ensureHelperBundle, socket } = await sharedFixture(t);
  await using dir = await mkdtempDisposable(join(tmpdir(), "mu-helper-"));
  const canonical = join(dir.path, "MacuseHelper.app");
  await mkdir(canonical);
  const alias = join(dir.path, "alias");
  await symlink(dir.path, alias, "dir");
  const bundle = { ...(await ensureHelperBundle()), appPath: join(alias, "MacuseHelper.app") };
  controls.bundle = async () => bundle;
  controls.launch = async () => socket({ appPath: canonical });
  await using client = new NativeClient();
  await client.call("list");
  await client.stop();
  const file = join(dir.path, "regular-file");
  await writeFile(file, "");
  const badPath = join(file, "MacuseHelper.app");
  controls.launch = async () => socket({ appPath: badPath });
  await assert.rejects(client.call("list"), (error) => {
    assert.ok(error instanceof Error && error.message.includes(badPath));
    return true;
  });
  assert.deepEqual(methods, ["list"]);
});

nodeTest("stop closes a connected daemon that has not sent hello", async (t) => {
  const { NativeClient, controls, sessions, methods, socket } = await sharedFixture(t);
  const pendingSocket = await socket(null);
  controls.launch = async () => pendingSocket;
  await using client = new NativeClient();
  const request = assert.rejects(client.call("list"), notDispatched);
  await nextTurn();
  await client.stop();
  await request;
  assert.equal(sessions.closed, 1);
  assert.deepEqual(methods, []);
});

nodeTest("aborting a cold or warm read does not retire the helper of other reads", async (t) => {
  const { NativeClient, methods, sessions } = await nativeFixture(t);
  await using client = new NativeClient();
  for (const id of [7, 8]) {
    const controller = new AbortController();
    const cancelled = assert.rejects(
      client.call("list", {}, { signal: controller.signal }),
      notDispatched,
    );
    const other = client.call("observe", { windowId: id });
    const list = client.call("list", { includeApps: false });
    controller.abort();
    await cancelled;
    assert.deepEqual(await other, { windowId: id });
    assert.deepEqual(await list, { includeApps: false });
  }
  assert.equal(sessions.opened, 1);
  assert.deepEqual(methods, ["observe", "list", "observe", "list"]);
});

nodeTest(
  "a startup failure preserves its cause, clears stale status, and lets the next call retry",
  async (t) => {
    const { NativeClient, controls, ensureHelperBundle } = await nativeFixture(t);
    const bundle = await ensureHelperBundle();
    await using client = new NativeClient();
    await client.call("list");
    assert.equal(client.status().bundlePath, bundle.appPath);
    await client.stop();
    const cause = Object.assign(new Error("Fixture unavailable"), { code: "ENOENT" });
    controls.bundle = async () => {
      throw cause;
    };
    await assert.rejects(client.call("act"), {
      name: "NativeRpcError",
      ...notDispatched,
      code: cause.code,
      message: cause.message,
      cause,
    });
    assert.equal(client.status().launchError, cause.message);
    assert.equal(client.status().bundlePath, undefined);
    assert.equal(client.status().signingMode, undefined);
    controls.bundle = async () => bundle;
    await client.call("list");
    assert.equal(client.status().launchError, undefined);
  },
);

nodeTest("startup failures stop native and Apple Events actions before dispatch", async (t) => {
  const { methods, sessions, loadSession, controls } = await nativeFixture(t);
  const { MacuseSession } = await loadSession();
  const session = new MacuseSession();
  t.after(() => session.stop());
  const cause = Object.assign(new Error("Fixture unavailable"), { code: "ENOENT" });
  controls.bundle = async () => {
    throw cause;
  };
  for (const input of [
    { windowId: 7, action: { type: "press", ref: { role: "AXButton", text: "Fixture" } } },
    { windowId: 7, tabIndex: 1, action: { type: "page_click", target: { css: "#fixture" } } },
  ]) {
    const { structuredContent: result } = await session.callTool("macuse_act", input);
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.dispatched, false);
    assert.equal(result.completedCount, 0);
    assert.deepEqual(result.error, { code: cause.code, message: cause.message });
  }
  assert.equal(sessions.opened, 0);
  assert.deepEqual(methods, []);
});

nodeTest(
  "an action write failure reports unknown outcome rather than inviting a retry",
  async (t) => {
    const { NativeClient, socket, controls, sessions } = await sharedFixture(t);
    const transport = await socket();
    controls.launch = async () => transport;
    await using client = new NativeClient();
    await client.call("list");
    const failure = new Error("Fixture stream write failed");
    t.mock.method(transport.output, "write", () => {
      throw failure;
    });
    await assert.rejects(client.call("act"), { ...unknownOutcome, cause: failure });
    assert.equal(sessions.opened, 1);
    assert.equal(client.status().launchError, undefined);
  },
);

nodeTest("cancel write and close failures do not hide a lost reply", async (t) => {
  const { NativeClient, gates, controls, socket } = await sharedFixture(t);
  hold(t, gates, "wait");
  const transport = await socket();
  controls.launch = async () => transport;
  await using client = new NativeClient();
  const controller = new AbortController();
  const failure = new Error("cancel failed");
  const request = assert.rejects(client.call("wait", {}, { signal: controller.signal }), {
    ...unknownOutcome,
    cause: failure,
  });
  await nextTurn();
  const close = transport.close;
  t.mock.method(transport, "close", async () => {
    await close();
    throw new Error("close failed");
  });
  t.mock.method(transport.output, "write", () => {
    throw failure;
  });
  controller.abort();
  await request;
  assert.equal(client.status().running, false);
});
