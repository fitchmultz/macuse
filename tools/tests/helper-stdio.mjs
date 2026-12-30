import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";
import { swiftTestArgs } from "../../lib/helper-build.mjs";
import { MAX_RPC_FRAME_BYTES } from "../../lib/native-client.mjs";

const exec = promisify(execFile);
const ONE_MIB_CHUNK = Buffer.alloc(1024 * 1024, 0x61);
const SIXTY_FOUR_KIB_CHUNK = Buffer.alloc(64 * 1024, 0x61);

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
 * @param {import("node:child_process").ChildProcess} child
 * @param {Promise<unknown[]>} exited
 */
async function terminateChild(child, exited) {
  const settled = exited.catch(() => null);
  if (child.exitCode !== null || child.signalCode !== null) {
    await settled;
    return;
  }
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, 2_000);
  try {
    await settled;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} binary
 * @param {Array<{ method: string, params: Record<string, unknown> }>} requests
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function runStdioRpc(binary, requests) {
  const child = spawn(binary, ["--stdio"], { timeout: 10_000, killSignal: "SIGKILL" });
  /** @type {Array<Record<string, unknown>>} */
  const responses = [];
  const lines = createInterface({ input: child.stdout });
  const read = reader(lines);
  const exited = once(child, "exit");
  let completed = false;
  try {
    for (const [index, request] of requests.entries()) {
      child.stdin.write(`${JSON.stringify({ id: String(index + 1), ...request })}\n`);
      responses.push(await read());
    }
    completed = true;
  } finally {
    lines.close();
    child.stdin.end();
    if (!completed) {
      await terminateChild(child, exited);
    }
  }
  assert.deepEqual(await exited, [0, null]);
  return responses;
}

/** @param {unknown} window @param {boolean} includeOffSpace */
function checkListedWindow(window, includeOffSpace) {
  assert.ok(isObject(window));
  assert.equal(typeof window["visibility"], "string");
  assert.equal(typeof window["isLikelyCapturable"], "boolean");
  assert.equal(typeof window["axAccessible"], "boolean");
  if (!includeOffSpace) {
    assert.notEqual(window["visibility"], "off_space");
  }
  if (window["axAccessible"] === true) {
    return;
  }
  assert.equal(window["layer"], 0);
  assert.ok(typeof window["alpha"] === "number" && window["alpha"] > 0);
  if (window["isOnScreen"] === true) {
    assert.equal(typeof window["windowId"], "number");
    return;
  }
  assert.equal(includeOffSpace, true);
  assert.ok(typeof window["title"] === "string" && window["title"].trim().length > 0);
  assert.ok(window["visibility"] === "off_space" || window["visibility"] === "app_hidden");
  assert.equal(window["isLikelyCapturable"], false);
  assert.equal(window["captureBlockReason"], window["visibility"]);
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
  const report = status?.["result"];
  assert.ok(isObject(report) && isObject(report["permissions"]));
  for (const [index, { ok, result, error }] of responses.entries()) {
    if (report["permissions"]["accessibility"] === false) {
      assert.equal(ok, false);
      assert.ok(isObject(error) && error["code"] === "permission_denied");
      continue;
    }
    assert.equal(ok, true);
    assert.ok(isObject(result) && Array.isArray(result["windows"]));
    for (const window of /** @type {unknown[]} */ (result["windows"])) {
      checkListedWindow(window, options[index]?.includeOffSpace === true);
    }
  }
}

/** @param {AbortSignal} signal */
const isAborted = (signal) => signal.aborted;

/**
 * @param {string} path
 * @param {import("node:child_process").ChildProcess} child
 * @param {AbortSignal} signal
 */
async function waitForDaemonReady(path, child, signal) {
  const deadline = Date.now() + 5_000;
  while (
    !isAborted(signal) &&
    child.exitCode === null &&
    child.signalCode === null &&
    Date.now() < deadline
  ) {
    /** @type {import("node:net").Socket | undefined} */
    const socket = await new Promise((resolve, reject) => {
      const candidate = createConnection(path);
      const cleanup = () => {
        candidate.off("connect", onConnect);
        candidate.off("error", onError);
      };
      const onConnect = () => {
        cleanup();
        resolve(candidate);
      };
      /** @param {Error} error */
      const onError = (error) => {
        cleanup();
        candidate.destroy();
        if ("code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
          resolve(undefined);
          return;
        }
        reject(error);
      };
      candidate.once("connect", onConnect);
      candidate.once("error", onError);
    });
    if (socket !== undefined) {
      if (isAborted(signal)) {
        socket.destroy();
        return;
      }
      return socket;
    }
    try {
      await delay(10, undefined, { signal });
    } catch {
      return;
    }
  }
  if (isAborted(signal)) {
    return;
  }
  throw new Error(`Daemon socket ${path} did not accept connections before exiting or timing out.`);
}

/** @param {string} binary @param {string} path @param {NodeJS.ProcessEnv} [env] */
async function startDaemon(binary, path, env) {
  const child = spawn(binary, ["--daemon-socket", path], {
    timeout: 15_000,
    killSignal: "SIGKILL",
    ...(env === undefined ? {} : { env }),
  });
  const exited = once(child, "exit");
  const readyAbort = new AbortController();
  let settled = false;
  const earlyExit = exited.then(
    (result) => {
      if (settled) {
        return;
      }
      readyAbort.abort();
      throw new Error(`Daemon exited before becoming ready (${JSON.stringify(result)}).`);
    },
    (/** @type {unknown} */ error) => {
      if (settled) {
        return;
      }
      readyAbort.abort();
      throw error;
    },
  );
  try {
    const socket = await Promise.race([
      waitForDaemonReady(path, child, readyAbort.signal),
      earlyExit,
    ]);
    if (socket === undefined) {
      throw new Error(`Daemon socket ${path} did not accept connections before exiting.`);
    }
    return { child, exited, socket };
  } catch (error) {
    settled = true;
    readyAbort.abort();
    child.kill();
    await exited.catch(() => null);
    throw error;
  } finally {
    settled = true;
    readyAbort.abort();
  }
}

/** @param {string} path */
async function bindReplacementServer(path) {
  await unlink(path);
  const server = createServer((socket) => {
    socket.end("replacement-ok\n");
  });
  server.listen(path);
  await once(server, "listening");
  const info = await stat(path);
  return { server, ino: info.ino };
}

/** @param {string} path @param {number} expectedIno */
async function assertReplacementReachable(path, expectedIno) {
  const info = await stat(path);
  assert.equal(info.ino, expectedIno, "daemon teardown unlinked or replaced another socket");
  const probe = createConnection(path);
  const line = createInterface({ input: probe });
  try {
    const next = await line[Symbol.asyncIterator]().next();
    assert.equal(next.done, false);
    assert.equal(next.value, "replacement-ok");
  } finally {
    line.close();
    probe.destroy();
  }
}

/** @param {import("node:stream").Writable} stream @param {Buffer} chunk */
async function writeChunk(stream, chunk) {
  if (stream.destroyed) {
    return false;
  }
  if (!stream.write(chunk)) {
    await new Promise((resolve) => {
      const done = () => {
        stream.off("drain", done);
        stream.off("error", done);
        stream.off("close", done);
        resolve(undefined);
      };
      stream.once("drain", done);
      stream.once("error", done);
      stream.once("close", done);
    });
  }
  return !stream.destroyed;
}

/**
 * @param {import("node:stream").Writable} stream
 * @param {number} totalBytes
 * @param {Buffer} chunk
 * @param {Buffer} [tail]
 */
async function writeOversized(stream, totalBytes, chunk, tail) {
  stream.on("error", () => {
    /* Peer may close as soon as the frame limit is exceeded. */
  });
  let remaining = totalBytes;
  while (remaining > 0) {
    const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
    if (!(await writeChunk(stream, slice))) {
      return;
    }
    remaining -= slice.length;
  }
  if (tail !== undefined) {
    await writeChunk(stream, tail);
  }
}

/** @param {string} dir */
async function compileFlockHelper(dir) {
  const source = join(dir, "flock-holder.swift");
  const binary = join(dir, "flock-holder");
  await writeFile(
    source,
    [
      "import Darwin",
      "import Foundation",
      "@main struct FlockHolder {",
      "  static func main() {",
      "    guard CommandLine.arguments.count == 2 else { exit(2) }",
      "    let fd = open(CommandLine.arguments[1], O_RDONLY | O_DIRECTORY | O_CLOEXEC)",
      "    guard fd >= 0, flock(fd, LOCK_EX) == 0 else { exit(3) }",
      "    defer { close(fd) }",
      '    FileHandle.standardOutput.write(Data("LOCKED\\n".utf8))',
      "    _ = FileHandle.standardInput.readDataToEndOfFile()",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await exec("xcrun", [...swiftTestArgs({ optimize: true }), source, "-o", binary], {
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  return binary;
}

/** @param {string} binary */
async function checkDaemonShutdownUnderFlock(binary) {
  const dir = await mkdtemp("/tmp/macuse-flock-");
  const path = join(dir, "helper.sock");
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  /** @type {Promise<unknown[]> | undefined} */
  let exited;
  /** @type {import("node:child_process").ChildProcessWithoutNullStreams | undefined} */
  let locker;
  /** @type {Promise<unknown[]> | undefined} */
  let lockerExited;
  /** @type {import("node:net").Server | undefined} */
  let replacement;
  /** @type {import("node:net").Socket | undefined} */
  let client;
  try {
    const lockerBin = await compileFlockHelper(dir);
    ({ child, exited, socket: client } = await startDaemon(binary, path));
    locker = spawn(lockerBin, [dir], { stdio: ["pipe", "pipe", "pipe"] });
    const waitLocker = once(locker, "exit");
    lockerExited = waitLocker;
    const lockerExit = waitLocker.catch((/** @type {unknown} */ error) => error);
    const initialIno = (await stat(path)).ino;
    const read = reader(createInterface({ input: client }));
    await read();
    const lockerLines = createInterface({ input: locker.stdout });
    const lockNext = await lockerLines[Symbol.asyncIterator]().next();
    lockerLines.close();
    assert.equal(lockNext.done, false);
    assert.equal(lockNext.value, "LOCKED");
    client.write('{"id":"shut","method":"shutdown","params":{}}\n');
    const reply = await read();
    assert.equal(reply["id"], "shut");
    assert.equal(reply["ok"], true);
    client.destroy();
    await delay(100);
    assert.equal(child.exitCode, null, "daemon exited while parent directory flock was held");
    assert.equal((await stat(path)).ino, initialIno, "daemon unlinked socket without flock");
    const replaced = await bindReplacementServer(path);
    replacement = replaced.server;
    assert.notEqual(replaced.ino, initialIno);
    locker.stdin.end();
    assert.deepEqual(await lockerExit, [0, null]);
    assert.deepEqual(await exited, [0, null]);
    await assertReplacementReachable(path, replaced.ino);
  } finally {
    client?.destroy();
    locker?.stdin.end();
    locker?.kill();
    await lockerExited?.catch(() => null);
    replacement?.close();
    child?.kill();
    await exited?.catch(() => null);
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} binary */
async function checkDaemonSignalsAndIdleReplacement(binary) {
  for (const mode of ["sigterm", "idle"]) {
    const dir = await mkdtemp(`/tmp/macuse-${mode}-`);
    const path = join(dir, "helper.sock");
    const env = mode === "idle" ? { ...process.env, MACUSE_DAEMON_IDLE_MS: "150" } : process.env;
    /** @type {import("node:child_process").ChildProcess | undefined} */
    let child;
    /** @type {Promise<unknown[]> | undefined} */
    let exited;
    /** @type {import("node:net").Server | undefined} */
    let replacement;
    /** @type {import("node:net").Socket | undefined} */
    let client;
    try {
      ({ child, exited, socket: client } = await startDaemon(binary, path, env));
      const initialIno = (await stat(path)).ino;
      const read = reader(createInterface({ input: client }));
      await read();
      const replaced = await bindReplacementServer(path);
      replacement = replaced.server;
      assert.notEqual(replaced.ino, initialIno);
      if (mode === "sigterm") {
        child.kill("SIGTERM");
      } else {
        client.destroy();
      }
      assert.deepEqual(await exited, [0, null]);
      await assertReplacementReachable(path, replaced.ino);
    } finally {
      client?.destroy();
      replacement?.close();
      child?.kill();
      await exited?.catch(() => null);
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** @param {string} binary @param {boolean} delimited */
async function checkOversizedStdioFrame(binary, delimited) {
  const child = spawn(binary, ["--stdio"], { timeout: 10_000, killSignal: "SIGKILL" });
  const lines = createInterface({ input: child.stdout });
  const read = reader(lines);
  const exited = once(child, "exit");
  try {
    const writer = delimited
      ? writeOversized(child.stdin, MAX_RPC_FRAME_BYTES, SIXTY_FOUR_KIB_CHUNK, Buffer.from("a\n"))
      : writeOversized(child.stdin, MAX_RPC_FRAME_BYTES + 1, ONE_MIB_CHUNK);
    const [response] = await Promise.all([read(), writer]);
    assert.equal(response["ok"], false);
    assert.ok(isObject(response["error"]));
    assert.equal(response["error"]["code"], "invalid_argument");
    assert.match(String(response["error"]["message"]), /maximum size/u);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await exited.catch(() => null);
  }
}

/** @param {import("node:net").Socket} socket @param {number} timeoutMs */
function waitForClose(socket, timeoutMs) {
  if (socket.closed) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onClose = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
    const timer = setTimeout(() => {
      socket.off("close", onClose);
      reject(new Error(`Socket did not close within ${timeoutMs}ms.`));
    }, timeoutMs);
    socket.once("close", onClose);
  });
}

/** @param {string} binary */
async function checkOversizedDaemonFrame(binary) {
  const dir = await mkdtemp("/tmp/macuse-frame-");
  const path = join(dir, "helper.sock");
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  /** @type {Promise<unknown[]> | undefined} */
  let exited;
  /** @type {import("node:net").Socket | undefined} */
  let abuser;
  /** @type {import("node:net").Socket | undefined} */
  let peer;
  /** @type {import("node:readline").Interface | undefined} */
  let abuserLines;
  /** @type {import("node:readline").Interface | undefined} */
  let peerLines;
  try {
    ({ child, exited, socket: abuser } = await startDaemon(binary, path));
    peer = createConnection(path);
    abuserLines = createInterface({ input: abuser });
    peerLines = createInterface({ input: peer });
    const readPeer = reader(peerLines);
    const helloNext = await abuserLines[Symbol.asyncIterator]().next();
    assert.equal(helloNext.done, false);
    assert.equal(isObject(JSON.parse(helloNext.value)), true);
    await readPeer();
    /** @type {string[]} */
    const replies = [];
    abuserLines.on("line", (line) => replies.push(line));
    abuser.on("error", () => {
      /* Expected reset or close when the daemon rejects the frame. */
    });
    await Promise.all([
      writeOversized(abuser, MAX_RPC_FRAME_BYTES + 1, ONE_MIB_CHUNK),
      waitForClose(abuser, 5_000),
    ]);
    assert.ok(replies.length > 0, "expected oversized-frame error reply before close");
    for (const line of replies) {
      const parsed = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(parsed) && parsed["ok"] === false && isObject(parsed["error"]));
      assert.equal(parsed["error"]["code"], "invalid_argument");
      assert.match(String(parsed["error"]["message"]), /maximum size/u);
    }
    peer.write('{"id":"ok","method":"ping","params":{}}\n');
    const pong = await readPeer();
    assert.equal(pong["id"], "ok");
    assert.equal(pong["ok"], true);
    peer.write('{"id":"shut","method":"shutdown","params":{}}\n');
    assert.equal((await readPeer())["ok"], true);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    abuserLines?.close();
    peerLines?.close();
    abuser?.destroy();
    peer?.destroy();
    child?.kill();
    await exited?.catch(() => null);
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} binary */
async function checkDaemon(binary) {
  // Keep the path within Darwin's sockaddr_un even under a long TMPDIR.
  const dir = await mkdtemp("/tmp/macuse-rpc-");
  const path = join(dir, "helper.sock");
  const child = spawn(binary, ["--daemon-socket", path], {
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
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
    assert.equal(hello["hello"], true);
    assert.equal(hello["daemon"], true);
    assert.equal(hello["transport"], "socket");
    assert.equal(hello["pid"], child.pid);
    assert.equal(typeof hello["buildTag"], "string");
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
        assert.equal(result["pid"], child.pid);
        assert.equal(result["daemon"], true);
        assert.equal(result["buildTag"], hello["buildTag"]);
      }
    }
    assert.equal((await readSecond())["id"], "3");
    first.resume();
    assert.ok((await readFirst())["id"] === largeId);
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
    assert.equal(duringWait["id"], "mut-during-wait");
    assert.equal(duringWait["ok"], true);
    assert.ok(
      Date.now() - mutationStart < 2000,
      "mutation blocked on another client's sleeping wait",
    );
    first.write('{"cancel":"wait-sleep"}\n');
    const cancelledWait = await readFirst();
    assert.equal(cancelledWait["id"], "wait-sleep");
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
    assert.equal(peerPing["id"], "peer-ping");
    assert.equal(peerPing["ok"], true);
    const pipeWait = await readFirst();
    assert.equal(pipeWait["id"], "pipe-wait");
    const pipeAct = await readFirst();
    assert.equal(pipeAct["id"], "pipe-act");
    assert.equal(pipeAct["ok"], true);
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
    assert.equal(cancelledRead["id"], "cancelled-read");
    assert.equal(cancelledRead["ok"], false);
    assert.ok(
      isObject(cancelledRead["error"]) && cancelledRead["error"]["code"] === "action_failed",
    );
    assert.equal((await readFirst())["id"], "hold-write");
    first.destroy();
    // A cancellation frame can interrupt an exclusive step without waiting for it.
    second.write(
      '{"id":"sleep","method":"act","params":{"action":{"type":"sleep","ms":60000}}}\n' +
        '{"cancel":"sleep"}\n',
    );
    const cancelled = await readSecond();
    assert.equal(cancelled["id"], "sleep");
    assert.ok(
      cancelled["ok"] === false ||
        (isObject(cancelled["result"]) && cancelled["result"]["isError"] === true),
    );
    second.write('{"id":"4","method":"shutdown","params":{}}\n');
    const shutdown = await readSecond();
    assert.equal(shutdown["id"], "4");
    assert.equal(shutdown["ok"], true);
    assert.deepEqual(await exited, [0, null]);
    await assert.rejects(stat(path), { code: "ENOENT" });
  } finally {
    await terminateChild(child, exited);
    await rm(dir, { recursive: true, force: true });
  }
}

/** @param {string} binary */
export async function checkStdio(binary) {
  const sleep = { type: "sleep", ms: 1 };
  /** @type {Array<{ params: Record<string, unknown>, code: string }>} */
  const expectedFailures = [
    {
      params: { action: sleep, settleMs: -1 },
      code: "invalid_argument",
    },
    {
      params: { actions: [] },
      code: "invalid_argument",
    },
    {
      params: { action: { type: "sleep", ms: -1 }, snapshotId: "missing" },
      code: "invalid_argument",
    },
    {
      params: {
        actions: Array.from({ length: 201 }, () => ({ type: "sleep", ms: 60_001 })),
        snapshotId: "missing",
        settleMs: 30_001,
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
    assert.equal(response["ok"], false, `case ${index}`);
    const { error } = response;
    assert.ok(isObject(error));
    assert.equal(error["code"], code, `case ${index}: ${JSON.stringify(error)}`);
  }
  const ping = responses.at(-4)?.["result"];
  assert.ok(isObject(ping));
  assert.equal(ping["transport"], "stdio");
  assert.equal(ping["daemon"], false);
  assert.equal(typeof ping["buildTag"], "string");
  const script = responses.at(-3)?.["result"];
  assert.ok(isObject(script) && Array.isArray(script["steps"]));
  const [step] = /** @type {unknown[]} */ (script["steps"]);
  assert.ok(isObject(step));
  assert.equal(step["output"], "42");
  const hover = responses.at(-2)?.["result"];
  assert.ok(isObject(hover) && isObject(hover["error"]));
  assert.equal(hover["error"]["code"], "focus_required");
  assert.equal(hover["dispatched"], false);
  const okSleep = responses.at(-1);
  assert.ok(okSleep !== undefined);
  assert.equal(okSleep["ok"], true, JSON.stringify(okSleep));
  const { result } = okSleep;
  assert.ok(isObject(result));
  assert.equal(result["completedCount"], 1);
  assert.equal(result["settle"], undefined);
  const outOfBounds = await runStdioRpc(binary, [
    ...[0, Number.MAX_SAFE_INTEGER + 1].map((maxImageDimension) => ({
      method: "observe",
      params: { maxImageDimension, diffFromSnapshotId: "missing" },
    })),
    ...[0, Number.MAX_SAFE_INTEGER + 1].map((timeoutMs) => ({
      method: "wait",
      params: { timeoutMs, condition: { kind: "window_present" }, snapshotId: "missing" },
    })),
    { method: "record_start", params: { maxDurationSec: 0 } },
  ]);
  for (const response of outOfBounds) {
    assert.ok(response["ok"] === false && isObject(response["error"]));
    assert.equal(response["error"]["code"], "invalid_argument");
  }
  await checkWindowInventory(binary);
  await checkDaemon(binary);
  await checkDaemonShutdownUnderFlock(binary);
  await checkDaemonSignalsAndIdleReplacement(binary);
  await checkOversizedStdioFrame(binary, false);
  await checkOversizedStdioFrame(binary, true);
  await checkOversizedDaemonFrame(binary);
}
