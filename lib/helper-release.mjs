import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, createReadStream } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  realpath,
} from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { isObject } from "./guards.mjs";

export const HELPER_BUNDLE_ID = "com.fitchmultz.macuse.helper";
export const HELPER_TEAM_ID = "GM4Q87JJ47";
export const HELPER_ASSET = "MacuseHelper-arm64.zip";
const execute = promisify(execFile);
const appName = "MacuseHelper.app";
// Apple's Developer ID intermediate and Developer ID Application leaf extensions.
const developerID = [
  "anchor apple generic",
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
  "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
  `certificate leaf[subject.OU] = "${HELPER_TEAM_ID}"`,
].join(" and ");

/** @param {unknown} error @returns {string} */
function errorDetail(error) {
  if (isObject(error) && typeof error.stderr === "string") {
    const stderr = error.stderr.trim();
    if (stderr !== "") {
      return stderr;
    }
  }
  if (!(error instanceof Error)) {
    return String(error);
  }
  const message = error.message.trim();
  if (message !== "" && !message.startsWith("Command failed:")) {
    return message;
  }
  if (isObject(error)) {
    if (typeof error.code === "string" && error.code !== "") {
      return error.code;
    }
    if (typeof error.code === "number") {
      return `exit code ${error.code}`;
    }
    if (typeof error.signal === "string" && error.signal !== "") {
      return `signal ${error.signal}`;
    }
  }
  return "command failed";
}

/**
 * @param {string} operation
 * @param {unknown} error
 * @param {AbortSignal | undefined} signal
 * @param {string | undefined} stageDir
 * @returns {Promise<Error>}
 */
async function operationError(operation, error, signal, stageDir) {
  if (signal?.aborted === true) {
    signal.throwIfAborted();
  }
  if (error instanceof Error && error.name === "AbortError") {
    return error;
  }
  let detail = errorDetail(error);
  if (stageDir !== undefined && stageDir !== "") {
    const resolved = await realpath(stageDir).catch(() => undefined);
    const prefixes =
      resolved !== undefined && resolved !== "" && resolved !== stageDir
        ? [stageDir, resolved].sort((a, b) => b.length - a.length)
        : [stageDir];
    for (const prefix of prefixes) {
      detail = detail.replaceAll(prefix, "<stage>");
    }
  }
  return new Error(`${operation}: ${detail}`, { cause: error });
}

/** @param {unknown} value @param {string} message */
function parseCDHash(value, message) {
  if (typeof value !== "string" || !/^[a-f0-9]{40}$/u.test(value)) {
    throw new Error(message);
  }
  return value;
}

/** @returns {Promise<{tag:string, sha256:string, cdhash:string}>} */
export async function releaseManifest() {
  const file = new URL("./helper-release.json", import.meta.url);
  const source = await readFile(file, "utf8");
  const invalid = "Invalid Macuse Helper release manifest.";
  /** @type {unknown} */
  let release;
  try {
    release = JSON.parse(source);
  } catch (cause) {
    throw new Error(invalid, { cause });
  }
  if (
    !isObject(release) ||
    typeof release.tag !== "string" ||
    !/^helper-[a-f0-9]{64}$/u.test(release.tag) ||
    typeof release.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(release.sha256)
  ) {
    throw new Error(invalid);
  }
  return { tag: release.tag, sha256: release.sha256, cdhash: parseCDHash(release.cdhash, invalid) };
}

// Replacing the app changes its inode, but editing a sealed file in place does
// not change the enclosing directory. Include the tiny bundle's contents too.
const MAX_VERIFIED_BUNDLES = 16;
/** @type {Map<string, string>} */
const verifiedBundles = new Map();

/** @param {string} app @param {string} key */
function rememberVerifiedBundle(app, key) {
  verifiedBundles.delete(app);
  verifiedBundles.set(app, key);
  if (verifiedBundles.size > MAX_VERIFIED_BUNDLES) {
    const oldest = verifiedBundles.keys().next();
    if (oldest.done !== true) {
      verifiedBundles.delete(oldest.value);
    }
  }
}

/** @param {string} a @param {string} b */
function compareCodeUnits(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** @param {import("node:fs").BigIntStats} stat */
function statStamp(stat) {
  return [
    stat.dev.toString(),
    stat.ino.toString(),
    stat.size.toString(),
    stat.mode.toString(),
    stat.uid.toString(),
    stat.gid.toString(),
    stat.mtimeNs.toString(),
    stat.ctimeNs.toString(),
  ];
}

/** @param {string} app @param {string} cdhash */
async function verificationKey(app, cdhash) {
  const root = await lstat(app, { bigint: true });
  if (!root.isDirectory()) {
    throw new Error(`Expected an app directory at ${app}.`);
  }
  const paths = await readdir(app, { recursive: true });
  const stamps = await Promise.all(
    paths.sort(compareCodeUnits).map(async (path) => {
      const stat = await lstat(join(app, path), { bigint: true });
      return [path, statStamp(stat)];
    }),
  );
  const rootAfter = await lstat(app, { bigint: true });
  if (!rootAfter.isDirectory() || rootAfter.ino !== root.ino || rootAfter.dev !== root.dev) {
    throw new Error(`App directory changed during verification at ${app}.`);
  }
  return JSON.stringify([app, cdhash, statStamp(root), stamps]);
}

/** @param {string} file @param {string[]} args @param {AbortSignal} [signal] */
async function execFileJoined(file, args, signal) {
  const command = execute(file, args, { signal });
  // execFile rejects on abort while the child can still be using the stage.
  const closed =
    command.child.pid === undefined
      ? undefined
      : new Promise((resolve) => {
          command.child.once("close", resolve);
        });
  try {
    await command;
  } finally {
    await closed;
  }
}

/** @param {string} app @param {string} pin @param {AbortSignal} [signal] @param {string} [stageDir] @returns {Promise<string>} Path to the verified installer. */
export async function verify(app, pin, signal, stageDir) {
  try {
    signal?.throwIfAborted();
    const cdhash = parseCDHash(pin, "Invalid Macuse Helper CDHash.");
    const binary = join(app, "Contents", "MacOS", "MacuseHelper");
    const installer = join(app, "Contents", "Helpers", "helper-install");
    const key = await verificationKey(app, cdhash);
    signal?.throwIfAborted();
    if (stageDir === undefined && verifiedBundles.get(app) === key) {
      return installer;
    }
    await Promise.all([access(binary, constants.X_OK), access(installer, constants.X_OK)]);
    // Have Security.framework match the pin and identity during signature verification.
    const controller = new AbortController();
    const siblingSignal =
      signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const checks = [
      execFileJoined(
        "/usr/bin/codesign",
        [
          "--verify",
          "--strict",
          "--deep",
          `-R=${developerID} and identifier "${HELPER_BUNDLE_ID}" and info[CFBundleIdentifier] = "${HELPER_BUNDLE_ID}" and cdhash H"${cdhash}"`,
          app,
        ],
        siblingSignal,
      ),
      execFileJoined(
        "/usr/bin/codesign",
        [
          "--verify",
          "--strict",
          `-R=${developerID} and identifier "${HELPER_BUNDLE_ID}.install"`,
          installer,
        ],
        siblingSignal,
      ),
    ];
    try {
      await Promise.all(checks);
    } catch (error) {
      controller.abort(error);
      await Promise.allSettled(checks);
      throw error;
    }
    if (stageDir === undefined) {
      rememberVerifiedBundle(app, key);
    }
    return installer;
  } catch (error) {
    throw await operationError(
      "Macuse Helper signature verification failed",
      error,
      signal,
      stageDir,
    );
  }
}

/** @param {string} stage @param {Awaited<ReturnType<typeof releaseManifest>>} release @param {AbortSignal} [signal] */
async function download(stage, release, signal) {
  try {
    signal?.throwIfAborted();
    const archive = join(stage, HELPER_ASSET);
    // Disable user curl configuration and permit only HTTPS, including GitHub's redirect.
    await execFileJoined(
      "/usr/bin/curl",
      [
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--max-filesize",
        "52428800",
        "--max-time",
        "60",
        "--location",
        "--proto",
        "=https",
        "--output",
        archive,
        `https://github.com/fitchmultz/macuse/releases/download/${release.tag}/${HELPER_ASSET}`,
      ],
      signal,
    );
    const digest = createHash("sha256");
    await pipeline(createReadStream(archive), digest, { signal });
    if (digest.digest("hex") !== release.sha256) {
      throw new Error("SHA-256 verification failed.");
    }
    await execFileJoined("/usr/bin/ditto", ["-x", "-k", archive, stage], signal);
  } catch (error) {
    throw await operationError("Macuse Helper download failed", error, signal, stage);
  }
}

/** @typedef {{ appPath: string, bundleId: string, signingMode: "release", buildTag: string }} ReleasedHelper */
/** @typedef {{ controller: AbortController, promise: Promise<ReleasedHelper>, waiters: number }} PendingInstall */
/** @type {Map<string, PendingInstall>} */
const pendingInstalls = new Map();

/** @param {Promise<unknown>} promise @param {AbortSignal | undefined} signal */
async function waitForSettled(promise, signal) {
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  if (signal === undefined) {
    await settled;
    return;
  }
  signal.throwIfAborted();
  /** @type {PromiseWithResolvers<never>} */
  const cancelled = Promise.withResolvers();
  using _listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
  await Promise.race([settled, cancelled.promise]);
  signal.throwIfAborted();
}

/** @param {PendingInstall} install @param {AbortSignal | undefined} signal @returns {Promise<ReleasedHelper>} */
async function awaitInstall(install, signal) {
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    install.waiters--;
  };
  /** @type {PromiseWithResolvers<never>} */
  const cancelled = Promise.withResolvers();
  const onAbort = () => {
    if (install.waiters > 1) {
      release();
      cancelled.reject(signal?.reason);
    } else {
      install.controller.abort(signal?.reason);
    }
  };
  using _listener = signal === undefined ? undefined : addAbortListener(signal, onAbort);
  try {
    const result = await Promise.race([install.promise, cancelled.promise]);
    signal?.throwIfAborted();
    return result;
  } finally {
    release();
  }
}

/** @param {string} baseDir @param {AbortSignal} signal @returns {Promise<ReleasedHelper>} */
async function runInstallReleasedHelper(baseDir, signal) {
  signal.throwIfAborted();
  const release = await releaseManifest();
  const appPath = join(baseDir, appName);
  if ((await verify(appPath, release.cdhash, signal).catch(() => null)) === null) {
    signal.throwIfAborted();
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    try {
      await using stage = await mkdtempDisposable(join(baseDir, ".release-"));
      await download(stage.path, release, signal);
      const app = join(stage.path, appName);
      const installer = await verify(app, release.cdhash, signal, stage.path);
      signal.throwIfAborted();
      // Let the atomic swap and Swift's deferred staging cleanup finish before cancelling.
      try {
        await execFileJoined(installer, [app, appPath, release.sha256, "--replace"]);
      } catch (error) {
        throw await operationError(
          "Macuse Helper installation failed",
          error,
          undefined,
          stage.path,
        );
      }
      await verify(appPath, release.cdhash, signal);
    } catch (error) {
      // A failed directory disposal must not replace the installation error.
      if (error instanceof SuppressedError && error.suppressed instanceof Error) {
        throw error.suppressed;
      }
      throw error;
    }
  }
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: "release", buildTag: release.sha256 };
}

/** @param {string} baseDir @param {AbortSignal} [signal] @returns {Promise<ReleasedHelper>} */
export async function installReleasedHelper(baseDir, signal) {
  const key = resolvePath(baseDir);
  for (;;) {
    signal?.throwIfAborted();
    const existing = pendingInstalls.get(key);
    if (existing !== undefined && existing.controller.signal.aborted) {
      await waitForSettled(existing.promise, signal);
      continue;
    }
    let install = existing;
    if (install === undefined) {
      const controller = new AbortController();
      /** @type {PendingInstall} */
      const created = {
        controller,
        promise: runInstallReleasedHelper(key, controller.signal),
        waiters: 0,
      };
      const evict = () => {
        if (pendingInstalls.get(key) === created) {
          pendingInstalls.delete(key);
        }
      };
      void created.promise.then(evict, evict);
      pendingInstalls.set(key, created);
      install = created;
    }
    install.waiters++;
    return awaitInstall(install, signal);
  }
}
