import { spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { rmSync } from "node:fs";
import { chmod, mkdtempDisposable } from "node:fs/promises";
import { Socket, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HELPER_BUNDLE_ID, installReleasedHelper } from "./helper-release.mjs";

/** @typedef {import('./helper-bundle.mjs').HelperSession} HelperSession */
const executable = "MacuseHelper";
const GRACEFUL_EXIT_MS = 2_000;
const SIGTERM_GRACE_MS = 500;

/** @param {number} pid @returns {boolean} */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

/** @param {number} pid @param {NodeJS.Signals} signal */
function sendSignalSafely(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return;
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited or inaccessible.
  }
}

/** @param {number} pid @param {number} timeoutMs @returns {Promise<boolean>} */
async function waitForPidExit(pid, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  let backoff = 5;
  while (isPidAlive(pid)) {
    if (performance.now() >= deadline) {
      return false;
    }
    await delay(backoff);
    backoff = Math.min(40, backoff * 2);
  }
  return true;
}

/** @param {number | undefined} pid @param {AbortSignal} [signal] @returns {Promise<void>} */
export async function terminateHelperPid(pid, signal) {
  signal?.throwIfAborted();
  if (pid === undefined || !isPidAlive(pid)) {
    return;
  }
  if (!(await waitForPidExit(pid, GRACEFUL_EXIT_MS))) {
    sendSignalSafely(pid, "SIGTERM");
    if (!(await waitForPidExit(pid, SIGTERM_GRACE_MS))) {
      sendSignalSafely(pid, "SIGKILL");
      if (!(await waitForPidExit(pid, SIGTERM_GRACE_MS))) {
        throw new Error(`Macuse Helper (PID ${pid}) is still running after SIGKILL.`);
      }
    }
  }
  signal?.throwIfAborted();
}
/** @param {AbortSignal} [signal] @returns {Promise<{appPath:string, bundleId:string, signingMode:"configured" | "release", buildTag:string}>} */
export async function ensureHelperBundle(signal) {
  if (process.platform !== "darwin") {
    throw new Error("Native macuse requires macOS.");
  }
  if (process.arch !== "arm64") {
    throw new Error("Native macuse requires Apple Silicon (arm64 Node.js).");
  }
  const helperDir = process.env["MACUSE_HELPER_DIR"]?.trim();
  const baseDir = resolvePath(
    helperDir !== undefined && helperDir !== ""
      ? helperDir
      : join(homedir(), "Library", "Application Support", "macuse"),
  );
  const identity = process.env["MACUSE_HELPER_SIGN_IDENTITY"]?.trim();
  if (identity === undefined || identity === "") {
    return installReleasedHelper(baseDir, signal);
  }
  const { buildFromSource } = await import("./helper-build.mjs");
  const { appPath, buildHash } = await buildFromSource(baseDir, identity, signal);
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: "configured", buildTag: buildHash };
}

/** @param {import('node:child_process').ChildProcess} child @returns {Promise<{code: number | null, signal: NodeJS.Signals | null}>} */
function exited(child) {
  return new Promise((resolve, reject) => {
    /** @type {Error | undefined} */
    let failure;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code, signal) => {
      if (failure) {
        reject(failure);
      } else {
        resolve({ code, signal });
      }
    });
  });
}

/** @param {ReturnType<typeof exited>} ended @param {number} ms */
async function waitForChild(ended, ms) {
  const timeout = Promise.withResolvers();
  using _timer = setTimeout(() => timeout.resolve(undefined), ms);
  await Promise.race([ended.catch(() => undefined), timeout.promise]);
}

/** @param {import("node:child_process").ChildProcess} child @param {ReturnType<typeof exited>} ended */
async function stopChild(child, ended) {
  const live = () => child.exitCode === null && child.signalCode === null;
  if (live()) {
    child.kill("SIGTERM");
    await waitForChild(ended, SIGTERM_GRACE_MS);
  }
  if (live()) {
    child.kill("SIGKILL");
  }
  await ended;
}

/** @param {string} app @param {AbortSignal} signal @param {string[]} flags @returns {Promise<HelperSession>} */
async function direct(app, signal, flags) {
  signal.throwIfAborted();
  const child = spawn(join(app, "Contents", "MacOS", executable), ["--stdio", ...flags], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const ended = exited(child);
  try {
    await once(child, "spawn", { signal });
  } catch (error) {
    await stopChild(child, ended).catch(() => undefined);
    throw error;
  }
  const dispose = () => {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  };
  const detachDispose = () => {
    process.off("exit", dispose);
  };
  process.once("exit", dispose);
  void ended.then(detachDispose, detachDispose);
  const setReferenced = (/** @type {boolean} */ active) => {
    if (active) {
      child.ref();
    } else {
      child.unref();
    }
    for (const pipe of [child.stdin, child.stdout]) {
      if (pipe instanceof Socket) {
        if (active) {
          pipe.ref();
        } else {
          pipe.unref();
        }
      }
    }
  };
  /** @type {Promise<void> | undefined} */
  let closing;
  const close = () => {
    closing ??= (async () => {
      detachDispose();
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
      await waitForChild(ended, GRACEFUL_EXIT_MS);
      await stopChild(child, ended);
    })();
    return closing;
  };
  return {
    input: child.stdout,
    output: child.stdin,
    transport: "stdio",
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    setReferenced,
    close,
    [Symbol.asyncDispose]: close,
  };
}

/** @template T @param {Promise<T>} pending @param {AbortSignal} signal */
async function waitForStartup(pending, signal) {
  /** @type {PromiseWithResolvers<never>} */
  const cancelled = Promise.withResolvers();
  using _listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
  const result = await Promise.race([pending, cancelled.promise]);
  signal.throwIfAborted();
  return result;
}

/** @param {string} app @param {string[]} args @param {AbortSignal} signal */
function openHelper(app, args, signal) {
  signal.throwIfAborted();
  const controller = new AbortController();
  const startup = AbortSignal.any([signal, controller.signal]);
  const child = spawn("/usr/bin/open", ["-n", "-g", "-j", "-a", app, "--args", ...args], {
    stdio: "ignore",
    signal: startup,
    killSignal: "SIGKILL",
  });
  const ended = exited(child).then(
    ({ code, signal: exitSignal }) => {
      if (code !== 0 || exitSignal !== null) {
        controller.abort(
          new DaemonUnavailable(
            `LaunchServices failed to launch helper (${exitSignal ?? `exit ${String(code)}`}).`,
          ),
        );
      }
      return;
    },
    (/** @type {unknown} */ error) => controller.abort(error),
  );
  return { startup, ended, cancel: () => controller.abort() };
}

/** @param {Socket} socket */
async function closeSocket(socket) {
  if (!socket.closed) {
    const closed = new Promise((resolve) => {
      socket.once("close", resolve);
    });
    socket.destroy();
    await closed;
  }
}

/** @param {Socket} socket @param {() => Promise<void>} [close] @returns {HelperSession} */
function socketSession(socket, close = () => closeSocket(socket)) {
  return {
    input: socket,
    output: socket,
    transport: "socket",
    setReferenced(active) {
      if (active) {
        socket.ref();
      } else {
        socket.unref();
      }
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}

/** @param {string} appPath @returns {string | undefined} */
export function daemonSocketPath(appPath) {
  if (appPath.includes("\0")) {
    return;
  }
  const path = join(dirname(appPath), "helper.sock");
  // Darwin's sockaddr_un.sun_path is 104 bytes including the NUL (native/Daemon.swift).
  return Buffer.byteLength(path) < 104 ? path : undefined;
}

/** @param {string} path @param {AbortSignal} signal */
export async function connectDaemon(path, signal) {
  signal.throwIfAborted();
  const socket = new Socket();
  const deadline = AbortSignal.timeout(150);
  try {
    const timeout = AbortSignal.any([signal, deadline]);
    await once(socket.connect(path), "connect", { signal: timeout });
    signal.throwIfAborted();
    return { ...socketSession(socket), sharedDaemon: true };
  } catch (error) {
    const timedOut = deadline.aborted;
    await closeSocket(socket);
    signal.throwIfAborted();
    if (timedOut || daemonUnavailable(error)) {
      return;
    }
    throw error;
  }
}

class DaemonUnavailable extends Error {}

/** @param {unknown} error */
function daemonUnavailable(error) {
  return (
    error instanceof DaemonUnavailable ||
    (error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ECONNREFUSED" || error.code === "ETIMEDOUT"))
  );
}

/** @param {string} app @param {string} path @param {AbortSignal} signal */
async function launchDaemon(app, path, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
  const launch = openHelper(app, ["--daemon-socket", path], deadline);
  try {
    let backoff = 5;
    for (;;) {
      const session = await connectDaemon(path, launch.startup);
      if (session !== undefined) {
        return session;
      }
      await delay(backoff, undefined, { signal: launch.startup });
      backoff = Math.min(10, backoff * 2);
    }
  } catch (error) {
    // A late daemon starts its own idle timer. Connecting again would reset it.
    const wasAborted = signal.aborted;
    const wasTimedOut = deadline.aborted;
    const failed = launch.startup.aborted;
    launch.cancel();
    await launch.ended.catch(() => undefined);
    if (wasAborted) {
      signal.throwIfAborted();
    }
    if (wasTimedOut) {
      throw new DaemonUnavailable("Macuse Helper daemon did not accept connections.", {
        cause: error,
      });
    }
    if (failed) {
      launch.startup.throwIfAborted();
    }
    throw error;
  }
}

/** @typedef {{controller:AbortController, ready:Promise<HelperSession>, waiters:number, claimed:boolean}} DaemonLaunch */
/** @type {Map<string, DaemonLaunch>} */
const daemonLaunches = new Map();

/** @param {string} path @param {DaemonLaunch} launch */
function evictDaemonLaunch(path, launch) {
  if (daemonLaunches.get(path) === launch) {
    daemonLaunches.delete(path);
  }
}

/** @param {string} app @param {string} path @param {AbortSignal} signal @returns {Promise<HelperSession>} */
async function connectDaemonOrLaunch(app, path, signal) {
  const existing = await connectDaemon(path, signal);
  if (existing !== undefined) {
    return existing;
  }
  signal.throwIfAborted();
  let launch = daemonLaunches.get(path);
  if (launch === undefined) {
    const controller = new AbortController();
    const created = {
      controller,
      ready: launchDaemon(app, path, controller.signal),
      waiters: 0,
      claimed: false,
    };
    daemonLaunches.set(path, created);
    void created.ready.then(
      () => evictDaemonLaunch(path, created),
      () => evictDaemonLaunch(path, created),
    );
    launch = created;
  }
  launch.waiters++;
  try {
    const first = await waitForStartup(launch.ready, signal);
    if (!launch.claimed) {
      launch.claimed = true;
      evictDaemonLaunch(path, launch);
      return first;
    }
    const session = await connectDaemon(path, signal);
    if (session === undefined) {
      throw new DaemonUnavailable("Macuse Helper daemon stopped before accepting the connection.");
    }
    return session;
  } finally {
    launch.waiters--;
    if (launch.waiters === 0) {
      evictDaemonLaunch(path, launch);
      if (!launch.claimed) {
        launch.controller.abort();
        await launch.ready.then(
          (session) => session.close(),
          () => undefined,
        );
      }
    }
  }
}

/** @param {Socket} socket @param {() => Promise<void>} cleanup @returns {HelperSession} */
function isolatedSession(socket, cleanup) {
  /** @type {number | undefined} */
  let helperPid;
  const dispose = () => {
    socket.destroy();
    if (helperPid !== undefined) {
      sendSignalSafely(helperPid, "SIGTERM");
    }
  };
  process.once("exit", dispose);
  /** @type {Promise<void> | undefined} */
  let closing;
  const close = () => {
    closing ??= (async () => {
      process.off("exit", dispose);
      await closeSocket(socket);
      try {
        await terminateHelperPid(helperPid);
      } finally {
        await cleanup();
      }
    })();
    return closing;
  };
  return {
    ...socketSession(socket, close),
    setPid: (pid) => {
      helperPid = pid;
    },
  };
}

/** @param {string} app @param {AbortSignal} signal @param {string[]} flags @returns {Promise<HelperSession>} */
async function launchServices(app, signal, flags) {
  const tmp = tmpdir();
  const dir = await mkdtempDisposable(join(Buffer.byteLength(tmp) < 70 ? tmp : "/tmp", "mu-"));
  const path = join(dir.path, "s.sock");
  const server = createServer();
  server.maxConnections = 1;
  const dispose = () => rmSync(dir.path, { recursive: true, force: true });
  process.once("exit", dispose);
  // Node drains accepted sockets before server.close completes. A successful
  // connection therefore owns the directory until it disconnects.
  /** @type {Promise<void> | undefined} */
  let drained;
  const stopListening = () => {
    drained ??= server[Symbol.asyncDispose]();
    return drained;
  };
  const cleanup = async () => {
    try {
      await stopListening();
    } finally {
      process.off("exit", dispose);
      await dir.remove();
    }
  };
  try {
    const listening = once(server, "listening", { signal });
    server.listen(path);
    await listening;
    await chmod(path, 0o600);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const launch = openHelper(app, ["--socket", path, ...flags], deadline);
    /** @type {Socket | undefined} */
    let pending;
    try {
      const [candidate] = /** @type {unknown[]} */ (
        await once(server, "connection", { signal: launch.startup })
      );
      if (!(candidate instanceof Socket)) {
        throw new Error("Expected Unix socket connection.");
      }
      pending = candidate;
      void stopListening().catch(() => undefined);
      await waitForStartup(launch.ended, launch.startup);
      return isolatedSession(candidate, cleanup);
    } catch (error) {
      server.on("connection", (socket) => socket.destroy());
      pending?.destroy();
      launch.cancel();
      await launch.ended.catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

/** @param {boolean | undefined} isolated */
function isolatedLaunch(isolated) {
  return isolated === true || process.env["MACUSE_ISOLATED_HELPER"] === "1";
}

/** @param {unknown} error */
function launchMessage(error) {
  if (error instanceof Error && error.name === "AbortError" && error.cause instanceof Error) {
    return error.cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** @param {string} appPath @param {{stdio?:boolean,isolated?:boolean,signal?:AbortSignal,promptOnFirstUse?:boolean}} [options] @returns {Promise<HelperSession>} */
export async function launchHelperSession(appPath, options = {}) {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const flags = options.promptOnFirstUse === true ? ["--prompt-on-first-use"] : [];
  if (options.stdio === true) {
    return direct(appPath, signal, flags);
  }
  const path = isolatedLaunch(options.isolated) ? undefined : daemonSocketPath(appPath);
  if (path !== undefined) {
    try {
      return await connectDaemonOrLaunch(appPath, path, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!daemonUnavailable(error)) {
        throw error;
      }
    }
  }
  try {
    return await launchServices(appPath, signal, flags);
  } catch (error) {
    signal.throwIfAborted();
    try {
      return await direct(appPath, signal, flags);
    } catch (directError) {
      throw new AggregateError(
        [error, directError],
        `Could not launch Macuse Helper: LaunchServices: ${launchMessage(error)}; stdio fallback: ${launchMessage(directError)}`,
        { cause: directError },
      );
    }
  }
}
