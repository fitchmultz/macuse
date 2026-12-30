import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";
import { objcBridgeFlags, swiftTestArgs } from "../../lib/helper-build.mjs";
import { MODES, repoTestPath, runSwiftCommand, swiftSuiteTimeoutMs } from "./swift-test-runner.mjs";

const exec = promisify(execFile);
const FRAMEWORKS = [
  "AppKit",
  "ApplicationServices",
  "Carbon",
  "CoreGraphics",
  "ScreenCaptureKit",
  "Vision",
  "CoreImage",
  "OSAKit",
  "UniformTypeIdentifiers",
];

/** @param {import("node:readline").Interface} lines */
function jsonLineReader(lines) {
  const iterator = lines[Symbol.asyncIterator]();
  return async () => {
    const next = await iterator.next();
    assert.equal(next.done, false, "helper closed before sending response");
    const parsed = /** @type {unknown} */ (JSON.parse(next.value));
    assert.ok(isObject(parsed), "expected JSON object response");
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
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function runStdioRpc(binary, requests, env) {
  const child = spawn(binary, ["--stdio"], {
    env,
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  /** @type {Array<Record<string, unknown>>} */
  const responses = [];
  const lines = createInterface({ input: child.stdout });
  const read = jsonLineReader(lines);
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

/**
 * @param {string} socketPath
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<import("node:net").Socket>}
 */
async function waitForSocket(socketPath, child) {
  const deadline = Date.now() + 8_000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    /** @type {import("node:net").Socket | undefined} */
    const socket = await new Promise((resolve, reject) => {
      const candidate = createConnection(socketPath);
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
      return socket;
    }
    await delay(15);
  }
  throw new Error(`Daemon socket ${socketPath} did not accept connections before timeout.`);
}

/**
 * @param {string} binary
 * @param {NodeJS.ProcessEnv} env
 */
async function exerciseDaemonOffline(binary, env) {
  const stdioResponses = await runStdioRpc(
    binary,
    [
      { method: "ping", params: {} },
      { method: "reset_snapshots", params: {} },
      { method: "record_status", params: {} },
      { method: "record_stop", params: {} },
      { method: "act", params: { action: { type: "sleep", ms: 1 } } },
      { method: "act", params: { actions: [] } },
      { method: "observe", params: { maxImageDimension: 0, diffFromSnapshotId: "missing" } },
      { method: "record_start", params: { maxDurationSec: 0 } },
      { method: "no_such_method", params: {} },
    ],
    env,
  );
  assert.equal(stdioResponses.length, 9);

  const ping = stdioResponses[0]?.["result"];
  assert.ok(isObject(ping));
  assert.equal(ping["pong"], true);
  assert.equal(ping["transport"], "stdio");
  assert.equal(ping["daemon"], false);

  const reset = stdioResponses[1]?.["result"];
  assert.ok(isObject(reset));
  assert.equal(reset["reset"], true);
  assert.equal(reset["cleared"], 0);

  const recStatus = stdioResponses[2]?.["result"];
  assert.ok(isObject(recStatus));
  assert.equal(recStatus["active"], false);

  const recStop = stdioResponses[3]?.["result"];
  assert.ok(isObject(recStop));
  assert.equal(recStop["active"], false);

  const actSleep = stdioResponses[4]?.["result"];
  assert.ok(isObject(actSleep));
  assert.equal(actSleep["completedCount"], 1);

  for (const index of [5, 6, 7, 8]) {
    const failed = stdioResponses[index];
    assert.ok(failed !== undefined && failed["ok"] === false);
    const error = failed["error"];
    assert.ok(isObject(error));
    assert.equal(error["code"], "invalid_argument");
  }

  const socketDir = await mkdtemp("/tmp/macuse-daemon-");
  const socketPath = join(socketDir, "helper.sock");
  const daemon = spawn(binary, ["--daemon-socket", socketPath], {
    env,
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const exited = once(daemon, "exit");
  /** @type {import("node:net").Socket | undefined} */
  let first;
  /** @type {import("node:net").Socket | undefined} */
  let second;
  try {
    first = await waitForSocket(socketPath, daemon);
    second = await waitForSocket(socketPath, daemon);
    const firstLines = createInterface({ input: first });
    const secondLines = createInterface({ input: second });
    const readFirst = jsonLineReader(firstLines);
    const readSecond = jsonLineReader(secondLines);
    try {
      const firstHello = await readFirst();
      const secondHello = await readSecond();
      assert.equal(firstHello["hello"], true);
      assert.equal(firstHello["daemon"], true);
      assert.equal(firstHello["transport"], "socket");
      assert.equal(secondHello["hello"], true);

      first.write('{"id":"1","method":"ping","params":{}}\n');
      first.write('{"id":"2","method":"record_status","params":{}}\n');
      const pong = await readFirst();
      const status = await readFirst();
      assert.equal(pong["id"], "1");
      assert.equal(pong["ok"], true);
      assert.ok(isObject(pong["result"]) && pong["result"]["daemon"] === true);
      assert.equal(status["id"], "2");
      assert.equal(status["ok"], true);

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

      second.write('{"id":"3","method":"shutdown","params":{}}\n');
      const shut = await readSecond();
      assert.equal(shut["id"], "3");
      assert.equal(shut["ok"], true);
    } finally {
      firstLines.close();
      secondLines.close();
    }
    assert.deepEqual(await exited, [0, null]);
    await assert.rejects(stat(socketPath), { code: "ENOENT" });
  } finally {
    first?.destroy();
    second?.destroy();
    await terminateChild(daemon, exited);
    await rm(socketDir, { recursive: true, force: true });
  }
}

/**
 * @param {string} bundleDir
 * @param {string} executableSource
 * @param {string} version
 */
async function createSignedDummyApp(bundleDir, executableSource, version) {
  const macosDir = join(bundleDir, "Contents", "MacOS");
  await mkdir(macosDir, { recursive: true });
  await writeFile(
    join(bundleDir, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.fitchmultz.macuse.helper.test</string>
<key>CFBundleName</key><string>Macuse Helper Test</string>
<key>CFBundleExecutable</key><string>MacuseHelper</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${version}</string>
</dict></plist>`,
  );
  await copyFile(executableSource, join(macosDir, "MacuseHelper"));
  await exec("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", bundleDir], {
    timeout: 30_000,
  });
}

/**
 * @param {string} binary
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} env
 * @param {AbortSignal} signal
 */
async function exerciseInstallerOffline(binary, dir, env, signal) {
  // Invalid arguments must exit cleanly with status 2 and usage output.
  /** @type {{ code: number | null, stderr: string }} */
  const usageExit = await new Promise((resolve, reject) => {
    const child = spawn(binary, ["bad-arg"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr }));
  });
  assert.equal(usageExit.code, 2);
  assert.match(usageExit.stderr, /Usage: helper-install/u);

  const cacheV1 = join(dir, "cache-v1", "MacuseHelper.app");
  const cacheV2 = join(dir, "cache-v2", "MacuseHelper.app");
  await createSignedDummyApp(cacheV1, binary, "1.0");
  await createSignedDummyApp(cacheV2, binary, "2.0");

  const installRoot = join(dir, "installed");
  const installedApp = join(installRoot, "MacuseHelper.app");
  const staleStage = join(installRoot, ".install-00000000-0000-4000-8000-000000000001");
  await mkdir(staleStage, { recursive: true });
  await writeFile(join(staleStage, "leftover.txt"), "stale");

  const hashV1 = "a".repeat(64);
  const hashV2 = "b".repeat(64);

  // Fresh install + stale stage cleanup + xattr stamp.
  await runSwiftCommand(binary, [cacheV1, installedApp, hashV1], {
    timeoutMs: 30_000,
    env,
    signal,
  });
  await assert.rejects(stat(staleStage), { code: "ENOENT" });
  const firstInode = (await lstat(installedApp)).ino;
  const { stdout: firstStamp } = await exec("/usr/bin/xattr", [
    "-p",
    "com.fitchmultz.macuse.build-hash",
    installedApp,
  ]);
  assert.equal(firstStamp.trim(), hashV1);
  assert.match(await readFile(join(installedApp, "Contents", "Info.plist"), "utf8"), />1\.0</u);

  // Idempotent install with matching hash keeps the exact inode without swapping.
  await runSwiftCommand(binary, [cacheV1, installedApp, hashV1], {
    timeoutMs: 30_000,
    env,
    signal,
  });
  assert.equal((await lstat(installedApp)).ino, firstInode);

  // --replace exercises atomic RENAME_SWAP with a new signed bundle and hash.
  await runSwiftCommand(binary, [cacheV2, installedApp, hashV2, "--replace"], {
    timeoutMs: 30_000,
    env,
    signal,
  });
  const { stdout: secondStamp } = await exec("/usr/bin/xattr", [
    "-p",
    "com.fitchmultz.macuse.build-hash",
    installedApp,
  ]);
  assert.equal(secondStamp.trim(), hashV2);
  assert.match(await readFile(join(installedApp, "Contents", "Info.plist"), "utf8"), />2\.0</u);
}

const daemonCompileTimeoutMs = 600_000;
const daemonRunTimeoutMs = 30_000;

nodeTest(
  "native daemon, main dispatch, and recorder pass offline under -O, ASan, and TSan",
  {
    skip: process.platform !== "darwin",
    timeout: swiftSuiteTimeoutMs(daemonCompileTimeoutMs, daemonRunTimeoutMs),
  },
  async (t) => {
    const nativeDir = repoTestPath("../../native");
    const nativeSources = (await readdir(nativeDir))
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .map((name) => repoTestPath(`../../native/${name}`));
    const compileArgs = [
      ...objcBridgeFlags,
      "-j",
      "8",
      "-import-objc-header",
      repoTestPath("../../native/ApplicationName.h"),
      ...FRAMEWORKS.flatMap((framework) => ["-framework", framework]),
      ...nativeSources,
    ];
    for (const mode of MODES) {
      await t.test(mode.name, async (subtest) => {
        const dir = await mkdtemp(join(tmpdir(), "macuse-daemon-sanitizer-"));
        subtest.after(() => rm(dir, { recursive: true, force: true }));
        const binary = join(dir, "MacuseHelper");
        await runSwiftCommand(
          "xcrun",
          [...swiftTestArgs(mode.options), ...compileArgs, "-o", binary],
          { timeoutMs: daemonCompileTimeoutMs, signal: subtest.signal },
        );
        const env = { ...process.env, TMPDIR: dir, ...mode.env };
        await exerciseDaemonOffline(binary, env);
      });
    }
  },
);

const installerCompileTimeoutMs = 120_000;
const installerRunTimeoutMs = 60_000;

nodeTest(
  "helper-install.swift installs, skips idempotently, and swaps atomically offline under -O, ASan, and TSan",
  {
    skip: process.platform !== "darwin",
    timeout: swiftSuiteTimeoutMs(installerCompileTimeoutMs, installerRunTimeoutMs),
  },
  async (t) => {
    const installerSource = repoTestPath("../../lib/helper-install.swift");
    for (const mode of MODES) {
      await t.test(mode.name, async (subtest) => {
        const dir = await mkdtemp(join(tmpdir(), "macuse-installer-sanitizer-"));
        subtest.after(() => rm(dir, { recursive: true, force: true }));
        const binary = join(dir, "helper-install");
        const compilerArgs = swiftTestArgs(mode.options).filter(
          (arg) => arg !== "-parse-as-library",
        );
        await runSwiftCommand("xcrun", [...compilerArgs, installerSource, "-o", binary], {
          timeoutMs: installerCompileTimeoutMs,
          signal: subtest.signal,
        });
        const env = { ...process.env, TMPDIR: dir, ...mode.env };
        await exerciseInstallerOffline(binary, dir, env, subtest.signal);
      });
    }
  },
);
