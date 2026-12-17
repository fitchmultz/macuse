import { spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { Socket, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HELPER_BUNDLE_ID, installReleasedHelper } from "./helper-release.mjs";
export { HELPER_BUNDLE_ID };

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

/** @param {number} pid @param {number} timeoutMs @param {AbortSignal} [signal] @returns {Promise<boolean>} */
async function waitForPidExit(pid, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  let backoff = 5;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(backoff, undefined, { signal });
    backoff = Math.min(40, backoff * 2);
  }
  return true;
}

/** @param {number | undefined} pid @param {AbortSignal} [signal] @returns {Promise<void>} */
export async function terminateHelperPid(pid, signal) {
  if (pid === undefined || !isPidAlive(pid)) {
    return;
  }
  if (await waitForPidExit(pid, GRACEFUL_EXIT_MS, signal)) {
    return;
  }
  sendSignalSafely(pid, "SIGTERM");
  if (await waitForPidExit(pid, SIGTERM_GRACE_MS, signal)) {
    return;
  }
  sendSignalSafely(pid, "SIGKILL");
  if (!(await waitForPidExit(pid, SIGTERM_GRACE_MS, signal))) {
    throw new Error(`Macuse Helper (PID ${pid}) is still running after SIGKILL.`);
  }
}
/** @param {AbortSignal} [signal] @returns {Promise<{appPath:string, bundleId:string, signingMode:string, buildTag:string}>} */
export async function ensureHelperBundle(signal) {
  if (process.platform !== "darwin") {
    throw new Error("Native macuse requires macOS.");
  }
  if (process.arch !== "arm64") {
    throw new Error("Native macuse requires Apple Silicon (arm64 Node.js).");
  }
  const baseDir = resolvePath(
    process.env.MACUSE_HELPER_DIR ?? join(homedir(), "Library", "Application Support", "macuse"),
  );
  const identity = process.env.MACUSE_HELPER_SIGN_IDENTITY?.trim();
  if (identity === undefined || identity === "") {
    return installReleasedHelper(baseDir, signal);
  }
  const { buildFromSource } = await import("./helper-build.mjs");
  const { appPath, buildHash } = await buildFromSource(baseDir, identity);
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: "configured", buildTag: buildHash };
}

/** @param {import('node:child_process').ChildProcess} child @returns {Promise<{code: number | null, signal: NodeJS.Signals | null}>} */
function exited(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

/** @param {string} app @param {AbortSignal} signal @returns {Promise<HelperSession>} */
async function direct(app, signal) {
  signal.throwIfAborted();
  const child = spawn(join(app, "Contents", "MacOS", executable), ["--stdio"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const ended = exited(child);
  try {
    await once(child, "spawn", { signal });
  } catch (error) {
    child.kill();
    await ended.catch(() => null);
    throw error;
  }
  const dispose = () => {
    child.stdin.destroy();
    child.kill();
  };
  process.once("exit", dispose);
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
  return {
    input: child.stdout,
    output: child.stdin,
    transport: "stdio",
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    setReferenced,
    close: async () => {
      process.off("exit", dispose);
      child.stdin.end();
      const controller = new AbortController();
      try {
        await Promise.race([ended, terminateHelperPid(child.pid, controller.signal)]);
      } finally {
        controller.abort();
      }
      await ended.catch(() => null);
    },
  };
}

/** @param {string} app @param {string[]} args @param {AbortController} controller */
function openHelper(app, args, controller) {
  const child = spawn("/usr/bin/open", ["-n", "-g", "-j", "-a", app, "--args", ...args], {
    stdio: "ignore",
  });
  const ended = exited(child);
  void ended.then(
    ({ code, signal }) => {
      if (code !== 0 || signal !== null) {
        controller.abort(
          new Error(
            `LaunchServices failed to launch helper (${signal ?? `exit ${String(code)}`}).`,
          ),
        );
      }
    },
    (/** @type {unknown} */ error) => controller.abort(error),
  );
  return { child, ended };
}

/** @param {Socket} socket @returns {HelperSession} */
function socketSession(socket) {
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
    async close() {
      socket.destroy();
    },
  };
}

/** @param {string} appPath @returns {string} */
export function daemonSocketPath(appPath) {
  return join(dirname(appPath), "helper.sock");
}

/** @param {string} path @param {AbortSignal} signal */
export async function connectDaemon(path, signal) {
  signal.throwIfAborted();
  const socket = new Socket();
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(150)]);
    await once(socket.connect(path), "connect", { signal: timeout });
    return { ...socketSession(socket), sharedDaemon: true };
  } catch (error) {
    socket.destroy();
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ECONNREFUSED")
    ) {
      return;
    }
    throw error;
  }
}

/** @type {Map<string, Promise<void>>} */
const daemonLaunches = new Map();

/** @param {string} app @param {string} path */
async function launchDaemon(app, path) {
  const controller = new AbortController();
  const startup = AbortSignal.any([AbortSignal.timeout(2_000), controller.signal]);
  const { child } = openHelper(app, ["--daemon-socket", path], controller);
  try {
    let backoff = 5;
    for (;;) {
      const session = await connectDaemon(path, startup);
      if (session !== undefined) {
        return session;
      }
      await delay(backoff, undefined, { signal: startup });
      backoff = Math.min(40, backoff * 2);
    }
  } catch (error) {
    child.kill();
    throw error;
  }
}

/** @param {string} app @param {AbortSignal} signal @returns {Promise<HelperSession>} */
async function connectDaemonOrLaunch(app, signal) {
  const path = daemonSocketPath(app);
  const existing = await connectDaemon(path, signal);
  if (existing !== undefined) {
    return existing;
  }
  signal.throwIfAborted();
  // Only the launcher takes the first socket. Every follower gets its own session.
  /** @type {HelperSession | undefined} */
  let first;
  let ready = daemonLaunches.get(path);
  if (ready === undefined) {
    ready = launchDaemon(app, path)
      .then((session) => {
        if (signal.aborted) {
          return session.close();
        }
        first = session;
        return;
      })
      .finally(() => daemonLaunches.delete(path));
    daemonLaunches.set(path, ready);
  }
  // Cancelling one caller must not cancel startup for other clients.
  const cancelled = Promise.withResolvers();
  const listener = addAbortListener(signal, cancelled.resolve);
  try {
    await Promise.race([ready, cancelled.promise]);
    signal.throwIfAborted();
    const session = first ?? (await connectDaemon(path, signal));
    if (session === undefined) {
      throw new Error("Macuse Helper daemon stopped before accepting the connection.");
    }
    return session;
  } finally {
    listener[Symbol.dispose]();
  }
}

/** @param {string} app @param {AbortSignal} signal @param {string[]} flags @returns {Promise<HelperSession>} */
async function launchServices(app, signal, flags) {
  const tmp = tmpdir();
  const dir = await mkdtemp(join(Buffer.byteLength(tmp) < 70 ? tmp : "/tmp", "mu-"));
  const path = join(dir, "s.sock"),
    server = createServer();
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  process.once("exit", dispose);
  const clean = async () => {
    process.off("exit", dispose);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const listening = once(server, "listening", { signal });
    server.listen(path);
    await listening;
    await chmod(path, 0o600);
    const controller = new AbortController();
    const startup = AbortSignal.any([signal, AbortSignal.timeout(10_000), controller.signal]);
    const connected = once(server, "connection", { signal: startup });
    const { child, ended } = openHelper(app, ["--socket", path, ...flags], controller);
    try {
      const [candidate] = /** @type {unknown[]} */ (await connected);
      if (!(candidate instanceof Socket)) {
        throw new Error("Expected Unix socket connection.");
      }
      /** @type {number | undefined} */
      let helperPid;
      const disposeHelper = () => {
        candidate.destroy();
        if (helperPid !== undefined) {
          sendSignalSafely(helperPid, "SIGTERM");
        }
      };
      process.once("exit", disposeHelper);
      server.close();
      await clean();
      await ended.catch(() => null);
      return {
        ...socketSession(candidate),
        setPid: (/** @type {number} */ pid) => {
          helperPid = pid;
        },
        close: async () => {
          process.off("exit", disposeHelper);
          candidate.destroy();
          await terminateHelperPid(helperPid);
        },
      };
    } catch (e) {
      server.on("connection", (socket) => socket.destroy());
      child.kill();
      await ended.catch(() => null);
      throw e;
    }
  } catch (e) {
    server.close();
    await clean();
    throw e;
  }
}

/** @param {string} appPath @param {{stdio?:boolean,isolated?:boolean,signal?:AbortSignal,promptOnFirstUse?:boolean}} [options] @returns {Promise<HelperSession>} */
export async function launchHelperSession(appPath, options = {}) {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  if (options.stdio === true) {
    return direct(appPath, signal);
  }
  if (options.isolated !== true && process.env.MACUSE_ISOLATED_HELPER !== "1") {
    try {
      return await connectDaemonOrLaunch(appPath, signal);
    } catch {
      // Older helpers accept only an ephemeral --socket or --stdio.
      signal.throwIfAborted();
    }
  }
  try {
    const flags = options.promptOnFirstUse === true ? ["--prompt-on-first-use"] : [];
    return await launchServices(appPath, signal, flags);
  } catch (error) {
    signal.throwIfAborted();
    try {
      return await direct(appPath, signal);
    } catch (directError) {
      throw new AggregateError([error, directError], "Could not launch Macuse Helper.", {
        cause: directError,
      });
    }
  }
}
