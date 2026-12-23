import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";

/** @param {import("node:readline").Interface} lines */
function reader(lines) {
  const iterator = lines[Symbol.asyncIterator]();
  return async () => {
    const next = await iterator.next();
    assert.equal(next.done, false, "helper closed before response");
    const parsed = /** @type {unknown} */ (JSON.parse(next.value));
    assert.ok(isObject(parsed), "expected RPC object");
    return parsed;
  };
}

/**
 * @param {string} binary
 * @param {Array<{ method: string, params: Record<string, unknown> }>} requests
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function runStdioRpc(binary, requests) {
  const child = spawn(binary, ["--stdio"], { timeout: 10_000 });
  /** @type {Array<Record<string, unknown>>} */
  const responses = [];
  const lines = createInterface({ input: child.stdout });
  const read = reader(lines);
  const exited = once(child, "exit");
  try {
    for (const [index, request] of requests.entries()) {
      child.stdin.write(`${JSON.stringify({ id: String(index + 1), ...request })}\n`);
      responses.push(await read());
    }
  } finally {
    lines.close();
    child.stdin.end();
  }
  assert.deepEqual(await exited, [0, null]);
  return responses;
}

/** @param {unknown} window @param {boolean} includeOffSpace @param {unknown} unavailable */
function checkListedWindow(window, includeOffSpace, unavailable) {
  assert.ok(isObject(window));
  assert.equal(typeof window.visibility, "string");
  assert.equal(typeof window.isLikelyCapturable, "boolean");
  assert.equal(typeof window.axAccessible, "boolean");
  if (!includeOffSpace) {
    assert.notEqual(window.visibility, "off_space");
  }
  if (window.axAccessible === true) {
    return;
  }
  assert.equal(window.layer, 0);
  assert.ok(typeof window.alpha === "number" && window.alpha > 0);
  if (window.isOnScreen === true) {
    assert.ok(isUnknownArray(unavailable));
    assert.ok(unavailable.some((item) => isObject(item) && item.pid === window.pid));
    return;
  }
  assert.equal(includeOffSpace, true);
  assert.ok(typeof window.title === "string" && window.title.trim().length > 0);
  assert.ok(window.visibility === "off_space" || window.visibility === "app_hidden");
  assert.equal(window.isLikelyCapturable, false);
  assert.equal(window.captureBlockReason, window.visibility);
}

/** @param {string} binary */
async function checkWindowInventory(binary) {
  const options = [{}, { includeOffSpace: true }];
  const [status, ...responses] = await runStdioRpc(binary, [
    { method: "list", params: { includeApps: false, includeWindows: false } },
    ...options.map((option) => ({
      method: "list",
      params: { kind: "windows", promptOnFirstUse: false, ...option },
    })),
  ]);
  const report = status?.result;
  assert.ok(isObject(report) && isObject(report.permissions));
  for (const [index, { ok, result, error }] of responses.entries()) {
    if (report.permissions.accessibility === false) {
      assert.equal(ok, false);
      assert.ok(isObject(error) && error.code === "permission_denied");
      continue;
    }
    assert.equal(ok, true);
    assert.ok(isObject(result) && Array.isArray(result.windows));
    for (const window of /** @type {unknown[]} */ (result.windows)) {
      checkListedWindow(window, options[index]?.includeOffSpace === true, result.unavailable);
    }
  }
}

/** @param {string} binary */
async function checkDaemon(binary) {
  // Keep the path within Darwin's sockaddr_un even under a long TMPDIR.
  const dir = await mkdtemp("/tmp/macuse-rpc-");
  const path = join(dir, "helper.sock");
  const child = spawn(binary, ["--daemon-socket", path], { timeout: 10_000 });
  const exited = once(child, "exit");
  try {
    while (
      child.exitCode === null &&
      child.signalCode === null &&
      !(await stat(path).catch(() => null))
    ) {
      await delay(10);
    }
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const first = createConnection(path);
    const second = createConnection(path);
    const readFirst = reader(createInterface({ input: first }));
    const readSecond = reader(createInterface({ input: second }));
    const hello = await readFirst();
    assert.equal(hello.hello, true);
    assert.equal(hello.daemon, true);
    assert.equal(hello.transport, "socket");
    assert.equal(hello.pid, child.pid);
    assert.equal(typeof hello.buildTag, "string");
    assert.deepEqual(await readSecond(), hello);
    // Force a multi-read input frame and backpressure the first reply. A second
    // connection must still be able to read and cross a mutation barrier.
    first.pause();
    const largeId = "x".repeat(2 * 1024 * 1024);
    const readable = once(first, "readable");
    first.write(`${JSON.stringify({ id: largeId, method: "ping", params: {} })}\n`);
    await readable;
    // Pipeline independent reads; each response must precede the exclusive reset.
    const methods = ["ping", "record_status", "ping", "reset_snapshots"];
    second.write(
      methods
        .map((method, i) => `${JSON.stringify({ id: String(i), method, params: {} })}\n`)
        .join(""),
    );
    const reads = [await readSecond(), await readSecond(), await readSecond()];
    assert.deepEqual(new Set(reads.map(({ id }) => id)), new Set(["0", "1", "2"]));
    for (const { id, ok, result } of reads) {
      assert.equal(ok, true);
      assert.ok(isObject(result));
      if (id !== "1") {
        assert.equal(result.pid, child.pid);
        assert.equal(result.daemon, true);
        assert.equal(result.buildTag, hello.buildTag);
      }
    }
    assert.equal((await readSecond()).id, "3");
    first.resume();
    assert.ok((await readFirst()).id === largeId);
    // A sleeping wait on one connection must not block an exclusive mutation on another.
    first.write(
      `${JSON.stringify({
        id: "wait-sleep",
        method: "wait",
        params: {
          app: "NonexistentMacuseWaitFixtureApp",
          timeoutMs: 5000,
          intervalMs: 100,
          condition: { kind: "window_present" },
          includeAx: false,
        },
      })}\n`,
    );
    const mutationStart = Date.now();
    second.write(
      '{"id":"mut-during-wait","method":"act","params":{"action":{"type":"sleep","ms":1}}}\n',
    );
    const duringWait = await readSecond();
    assert.equal(duringWait.id, "mut-during-wait");
    assert.equal(duringWait.ok, true);
    assert.ok(
      Date.now() - mutationStart < 2000,
      "mutation blocked on another client's sleeping wait",
    );
    first.write('{"cancel":"wait-sleep"}\n');
    const cancelledWait = await readFirst();
    assert.equal(cancelledWait.id, "wait-sleep");
    // Pipelining wait + act on one socket must not deadlock wait's next probe or block another socket.
    first.write(
      `${JSON.stringify({
        id: "pipe-wait",
        method: "wait",
        params: {
          app: "NonexistentMacuseWaitFixtureApp",
          timeoutMs: 250,
          intervalMs: 50,
          condition: { kind: "window_present" },
          includeAx: false,
        },
      })}\n{"id":"pipe-act","method":"act","params":{"action":{"type":"sleep","ms":1}}}\n`,
    );
    second.write('{"id":"peer-ping","method":"ping","params":{}}\n');
    const peerPing = await readSecond();
    assert.equal(peerPing.id, "peer-ping");
    assert.equal(peerPing.ok, true);
    const pipeWait = await readFirst();
    assert.equal(pipeWait.id, "pipe-wait");
    const pipeAct = await readFirst();
    assert.equal(pipeAct.id, "pipe-act");
    assert.equal(pipeAct.ok, true);
    // Cancelling a read on another socket while a writer holds the barrier still returns an error frame.
    first.write(
      '{"id":"hold-write","method":"act","params":{"action":{"type":"sleep","ms":200}}}\n',
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
    second.write(
      '{"id":"cancelled-read","method":"ping","params":{}}\n{"cancel":"cancelled-read"}\n',
    );
    const cancelledRead = await readSecond();
    assert.equal(cancelledRead.id, "cancelled-read");
    assert.equal(cancelledRead.ok, false);
    assert.ok(isObject(cancelledRead.error) && cancelledRead.error.code === "action_failed");
    assert.equal((await readFirst()).id, "hold-write");
    first.destroy();
    // A cancellation frame can interrupt an exclusive step without waiting for it.
    second.write(
      '{"id":"sleep","method":"act","params":{"action":{"type":"sleep","ms":60000}}}\n' +
        '{"cancel":"sleep"}\n',
    );
    const cancelled = await readSecond();
    assert.equal(cancelled.id, "sleep");
    assert.ok(
      cancelled.ok === false || (isObject(cancelled.result) && cancelled.result.isError === true),
    );
    second.write('{"id":"4","method":"shutdown","params":{}}\n');
    const shutdown = await readSecond();
    assert.equal(shutdown.id, "4");
    assert.equal(shutdown.ok, true);
    assert.deepEqual(await exited, [0, null]);
    await assert.rejects(stat(path), { code: "ENOENT" });
  } finally {
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} binary */
export async function checkStdio(binary) {
  const sleep = { type: "sleep", ms: 1 };
  /** @type {Array<{ params: Record<string, unknown>, code: string }>} */
  const expectedFailures = [
    {
      params: { action: sleep, settleMs: 30_001 },
      code: "invalid_argument",
    },
    {
      params: { actions: Array.from({ length: 201 }, () => sleep) },
      code: "invalid_argument",
    },
    {
      params: { action: { type: "sleep", ms: 60_001 }, snapshotId: "missing" },
      code: "invalid_argument",
    },
    {
      params: {
        actions: Array.from({ length: 200 }, () => ({ type: "sleep", ms: 60_000 })),
        snapshotId: "missing",
        settleMs: 30_000,
        observeOptions: { maxDepth: 120, maxElements: 10_000 },
        maxImageDimension: 8192,
      },
      code: "stale_snapshot",
    },
    ...[{ maxDepth: 0 }, { maxDepth: 121 }, { maxElements: 0 }, { maxElements: 10_001 }].map(
      (observeOptions) => ({
        params: { action: sleep, snapshotId: "missing", observeOptions },
        code: "invalid_argument",
      }),
    ),
    {
      params: { windowId: 7, action: sleep, observeOptions: { scope: "display" } },
      code: "invalid_argument",
    },
    {
      params: { windowId: 7, action: sleep, observeOptions: { windowId: 9 } },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeAfter: false,
        observeOptions: { interactiveOnly: true },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeAfter: false,
        observeOptions: { annotate: true },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeAfter: false,
        observeOptions: { role: "AXButton" },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeAfter: false,
        observeOptions: { matchMode: "exact" },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeOptions: { role: "" },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeOptions: { matchMode: "regex" },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeOptions: {
          cropRef: "e1",
          cropRect: { x: 0, y: 0, width: 10, height: 10 },
          snapshotId: "snap-1",
        },
      },
      code: "invalid_argument",
    },
    {
      params: { windowId: 7, action: sleep, observeOptions: { cropRef: "e1" } },
      code: "invalid_argument",
    },
    {
      params: { windowId: 7, action: sleep, observeOptions: { rootRef: "e1" } },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeOptions: { textRange: { location: 0, length: 5 } },
      },
      code: "invalid_argument",
    },
    {
      params: {
        windowId: 7,
        action: sleep,
        observeOptions: { diffFromSnapshotId: "missing" },
      },
      code: "stale_snapshot",
    },
    {
      params: { action: sleep, settleMs: 50 },
      code: "invalid_argument",
    },
    {
      params: {
        action: { type: "clipboard_write", items: [{ text: "never" }] },
        settleMs: 50,
      },
      code: "invalid_argument",
    },
  ];
  const responses = await runStdioRpc(binary, [
    ...expectedFailures.map(({ params }) => ({ method: "act", params })),
    { method: "ping", params: {} },
    { method: "act", params: { action: { type: "run_applescript", script: "return 6 * 7" } } },
    // Exercise global pointer routing without sending a real pointer event.
    { method: "act", params: { allowFocus: false, action: { type: "hover", x: 0, y: 0 } } },
    { method: "act", params: { action: sleep, settleMs: 0 } },
  ]);
  assert.equal(responses.length, expectedFailures.length + 4);
  for (const [index, { code }] of expectedFailures.entries()) {
    const response = responses[index];
    assert.ok(response !== undefined, `missing response ${index}`);
    assert.equal(response.ok, false, `case ${index}`);
    const { error } = response;
    assert.ok(isObject(error));
    assert.equal(error.code, code, `case ${index}: ${JSON.stringify(error)}`);
  }
  const ping = responses.at(-4)?.result;
  assert.ok(isObject(ping));
  assert.equal(ping.transport, "stdio");
  assert.equal(ping.daemon, false);
  assert.equal(typeof ping.buildTag, "string");
  const script = responses.at(-3)?.result;
  assert.ok(isObject(script) && Array.isArray(script.steps));
  const [step] = /** @type {unknown[]} */ (script.steps);
  assert.ok(isObject(step));
  assert.equal(step.output, "42");
  const hover = responses.at(-2)?.result;
  assert.ok(isObject(hover) && isObject(hover.error));
  assert.equal(hover.error.code, "focus_required");
  assert.equal(hover.dispatched, false);
  const okSleep = responses.at(-1);
  assert.ok(okSleep !== undefined);
  assert.equal(okSleep.ok, true, JSON.stringify(okSleep));
  const { result } = okSleep;
  assert.ok(isObject(result));
  assert.equal(result.completedCount, 1);
  assert.equal(result.settle, undefined);
  const outOfBounds = await runStdioRpc(binary, [
    ...[0, Number.MAX_SAFE_INTEGER + 1].map((maxImageDimension) => ({
      method: "observe",
      params: { maxImageDimension, diffFromSnapshotId: "missing" },
    })),
    ...[0, 600_001].map((timeoutMs) => ({
      method: "wait",
      params: { timeoutMs, condition: { kind: "window_present" }, snapshotId: "missing" },
    })),
    { method: "record_start", params: { maxDurationSec: 0 } },
  ]);
  for (const response of outOfBounds) {
    assert.ok(response.ok === false && isObject(response.error));
    assert.equal(response.error.code, "invalid_argument");
  }
  await checkWindowInventory(binary);
  await checkDaemon(binary);
}
