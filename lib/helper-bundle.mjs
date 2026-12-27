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
          new Error(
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
    signal.throwIfAborted();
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

/** @param {string} path @param {AbortSignal} signal @param {boolean} [ref] */
async function waitForDaemon(path, signal, ref = true) {
  let backoff = 5;
  for (;;) {
    const session = await connectDaemon(path, signal);
    if (session !== undefined) {
      return session;
    }
    await delay(backoff, undefined, { signal, ref });
    backoff = Math.min(40, backoff * 2);
  }
}

/** @param {string} app @param {string} path @param {AbortSignal} signal */
async function launchDaemon(app, path, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
  const launch = openHelper(app, ["--daemon-socket", path], deadline);
  try {
    return await waitForDaemon(path, launch.startup);
  } catch (error) {
    launch.cancel();
    if (deadline.aborted) {
      // LaunchServices may already have dispatched the app. Disconnect a late
      // socket so idle exit runs; shutdown would also kill unrelated clients.
      void waitForDaemon(path, AbortSignal.timeout(SIGTERM_GRACE_MS), false)
        .then((session) => session.close())
        .catch(() => undefined);
    }
    throw error;
  }
}

/** @type {Map<string, {controller:AbortController, ready:Promise<HelperSession>, waiters:number, claimed:boolean}>} */
const daemonLaunches = new Map();

/** @param {string} app @param {AbortSignal} signal @returns {Promise<HelperSession>} */
async function connectDaemonOrLaunch(app, signal) {
  const path = daemonSocketPath(app);
  const existing = await connectDaemon(path, signal);
  if (existing !== undefined) {
    return existing;
  }
  signal.throwIfAborted();
  let launch = daemonLaunches.get(path);
  if (launch === undefined) {
    const controller = new AbortController();
    launch = {
      controller,
      ready: launchDaemon(app, path, controller.signal),
      waiters: 0,
      claimed: false,
    };
    daemonLaunches.set(path, launch);
  }
  launch.waiters++;
  try {
    const first = await waitForStartup(launch.ready, signal);
    if (!launch.claimed) {
      launch.claimed = true;
      return first;
    }
    const session = await connectDaemon(path, signal);
    if (session === undefined) {
      throw new Error("Macuse Helper daemon stopped before accepting the connection.");
    }
    return session;
  } finally {
    launch.waiters--;
    if (launch.waiters === 0) {
      daemonLaunches.delete(path);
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
      server.close();
      await clean();
      await waitForStartup(launch.ended, launch.startup);
      /** @type {number | undefined} */
      let helperPid;
      const disposeHelper = () => {
        candidate.destroy();
        if (helperPid !== undefined) {
          sendSignalSafely(helperPid, "SIGTERM");
        }
      };
      process.once("exit", disposeHelper);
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
      pending?.destroy();
      launch.cancel();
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
