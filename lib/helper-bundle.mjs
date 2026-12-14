import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { Socket, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { HELPER_BUNDLE_ID, installReleasedHelper } from "./helper-release.mjs";
export { HELPER_BUNDLE_ID };

/** @typedef {import('./helper-bundle.mjs').HelperSession} HelperSession */
const executable = "MacuseHelper";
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

/** @param {import('node:child_process').ChildProcess} child @returns {Promise<void>} */
function exited(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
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
    setReferenced,
    close: async () => {
      process.off("exit", dispose);
      child.stdin.end();
      await ended;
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
        "-W",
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
      () => controller.abort(new Error("LaunchServices exited before connection.")),
      (/** @type {unknown} */ e) => controller.abort(e),
    );
    try {
      const [candidate] = /** @type {unknown[]} */ (await connected);
      if (!(candidate instanceof Socket)) {
        throw new Error("Expected Unix socket connection.");
      }
      const setReferenced = (/** @type {boolean} */ active) => {
        if (active) {
          child.ref();
          candidate.ref();
        } else {
          child.unref();
          candidate.unref();
        }
      };
      server.close();
      await clean();
      return {
        input: candidate,
        output: candidate,
        transport: "socket",
        setReferenced,
        close: async () => {
          candidate.destroy();
          await ended;
        },
      };
    } catch (e) {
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
