import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { Socket, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { HELPER_BUNDLE_ID, installReleasedHelper } from "./helper-release.mjs";
export { HELPER_BUNDLE_ID };

/** @typedef {import('./helper-bundle.mjs').HelperSession} HelperSession */
const executable = "MacuseHelper";
const GRACEFUL_EXIT_MS = 2_000;
const SIGTERM_GRACE_MS = 500;
const EXIT_POLL_MS = 50;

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
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(EXIT_POLL_MS);
  }
  return true;
}

/** @param {number | undefined} pid @returns {Promise<void>} */
export async function terminateHelperPid(pid) {
  if (pid === undefined || !isPidAlive(pid)) {
    return;
  }
  if (await waitForPidExit(pid, GRACEFUL_EXIT_MS)) {
    return;
  }
  sendSignalSafely(pid, "SIGTERM");
  if (await waitForPidExit(pid, SIGTERM_GRACE_MS)) {
    return;
  }
  sendSignalSafely(pid, "SIGKILL");
  await waitForPidExit(pid, SIGTERM_GRACE_MS);
}
/** @param {AbortSignal} [signal] @returns {Promise<{appPath:string, bundleId:string, signingMode:string}>} */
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
  const { appPath } = await buildFromSource(baseDir, identity);
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: "configured" };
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
      await Promise.race([ended, terminateHelperPid(child.pid)]);
      await ended.catch(() => null);
    },
  };
}

/** @param {string} app @param {AbortSignal} signal @param {boolean} promptOnFirstUse @returns {Promise<HelperSession>} */
async function launchServices(app, signal, promptOnFirstUse) {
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
    const child = spawn(
      "/usr/bin/open",
      [
        "-n",
        "-g",
        "-j",
        "-a",
        app,
        "--args",
        "--socket",
        path,
        ...(promptOnFirstUse ? ["--prompt-on-first-use"] : []),
      ],
      { stdio: "ignore" },
    );
    const ended = exited(child);
    void ended.then(
      ({ code, signal: exitSignal }) => {
        if (code !== 0 || exitSignal !== null) {
          controller.abort(
            new Error(
              `LaunchServices failed to launch helper (${exitSignal ?? `exit ${String(code)}`}).`,
            ),
          );
        }
      },
      (/** @type {unknown} */ e) => controller.abort(e),
    );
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
      const setReferenced = (/** @type {boolean} */ active) => {
        if (active) {
          candidate.ref();
        } else {
          candidate.unref();
        }
      };
      server.close();
      await clean();
      await ended.catch(() => null);
      return {
        input: candidate,
        output: candidate,
        transport: "socket",
        setPid: (/** @type {number} */ pid) => {
          helperPid = pid;
        },
        setReferenced,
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

/** @param {string} appPath @param {{stdio?:boolean,signal?:AbortSignal,promptOnFirstUse?:boolean}} [options] @returns {Promise<HelperSession>} */
export async function launchHelperSession(appPath, options = {}) {
  const signal = options.signal ?? new AbortController().signal;
  if (options.stdio !== true) {
    try {
      return await launchServices(appPath, signal, options.promptOnFirstUse === true);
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
  return direct(appPath, signal);
}
