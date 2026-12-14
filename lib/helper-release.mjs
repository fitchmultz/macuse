import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { isObject } from "./guards.mjs";

export const HELPER_BUNDLE_ID = "com.fitchmultz.macuse.helper";
export const HELPER_TEAM_ID = "GM4Q87JJ47";
export const HELPER_ASSET = "MacuseHelper-arm64.zip";
const execute = promisify(execFile);
const appName = "MacuseHelper.app";
const MAX_VERIFIED_CACHE = 16;
/** @type {Set<string>} */
const verifiedCache = new Set();

/** @param {string} file @returns {Promise<string | undefined>} */
async function statFingerprint(file) {
  try {
    const info = await lstat(file);
    return info.isFile() ? `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : undefined;
  } catch {
    return;
  }
}

/** @param {string} app @param {string} cdhash @param {string} binary @param {string} installer @returns {Promise<string | undefined>} */
async function verifyCacheKey(app, cdhash, binary, installer) {
  const codeResources = join(app, "Contents", "_CodeSignature", "CodeResources");
  const [binSig, instSig, resSig] = await Promise.all([
    statFingerprint(binary),
    statFingerprint(installer),
    statFingerprint(codeResources),
  ]);
  if (binSig === undefined || instSig === undefined || resSig === undefined) {
    return;
  }
  return `${app}\0${cdhash}\0${binSig}\0${instSig}\0${resSig}`;
}

/** @param {string} key */
function recordVerifiedCacheKey(key) {
  if (verifiedCache.size >= MAX_VERIFIED_CACHE && !verifiedCache.has(key)) {
    const oldest = verifiedCache.values().next().value;
    if (oldest !== undefined) {
      verifiedCache.delete(oldest);
    }
  }
  verifiedCache.add(key);
}
// Apple's Developer ID intermediate and Developer ID Application leaf extensions.
const developerID = [
  "anchor apple generic",
  "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
  "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
  `certificate leaf[subject.OU] = "${HELPER_TEAM_ID}"`,
].join(" and ");

/** @param {unknown} value @returns {value is string} */
const isCDHash = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);

/** @returns {Promise<{tag:string, sha256:string, cdhash:string}>} */
export async function releaseManifest() {
  const file = new URL("./helper-release.json", import.meta.url);
  const release = /** @type {unknown} */ (JSON.parse(await readFile(file, "utf8")));
  if (
    !isObject(release) ||
    typeof release.tag !== "string" ||
    !/^helper-[a-f0-9]{64}$/u.test(release.tag) ||
    typeof release.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(release.sha256) ||
    !isCDHash(release.cdhash)
  ) {
    throw new Error("Invalid Macuse Helper release manifest.");
  }
  return { tag: release.tag, sha256: release.sha256, cdhash: release.cdhash };
}

/** @param {string} app @param {string} cdhash @returns {Promise<string>} Path to the verified installer. */
export async function verify(app, cdhash) {
  if (!isCDHash(cdhash)) {
    throw new Error("Invalid Macuse Helper CDHash.");
  }
  if (!(await lstat(app)).isDirectory()) {
    throw new Error(`Expected an app directory at ${app}.`);
  }
  const binary = join(app, "Contents", "MacOS", "MacuseHelper");
  const installer = join(app, "Contents", "Helpers", "helper-install");
  await access(binary, constants.X_OK);
  await access(installer, constants.X_OK);
  const cacheKey = await verifyCacheKey(app, cdhash, binary, installer);
  if (cacheKey !== undefined && verifiedCache.has(cacheKey)) {
    return installer;
  }
  // Have Security.framework match the pin and identity during signature verification.
  await execute("/usr/bin/codesign", [
    "--verify",
    "--strict",
    "--deep",
    `-R=${developerID} and identifier "${HELPER_BUNDLE_ID}" and info[CFBundleIdentifier] = "${HELPER_BUNDLE_ID}" and cdhash H"${cdhash}"`,
    app,
  ]);
  await execute("/usr/bin/codesign", [
    "--verify",
    "--strict",
    `-R=${developerID} and identifier "${HELPER_BUNDLE_ID}.install"`,
    installer,
  ]);
  if (cacheKey !== undefined) {
    recordVerifiedCacheKey(cacheKey);
  }
  return installer;
}

/** @param {string} stage @param {Awaited<ReturnType<typeof releaseManifest>>} release @param {AbortSignal} [signal] */
async function download(stage, release, signal) {
  signal?.throwIfAborted();
  const archive = join(stage, HELPER_ASSET);
  // Disable user curl configuration and permit only HTTPS, including GitHub's redirect.
  await execute(
    "/usr/bin/curl",
    [
      "-q",
      "--fail",
      "--silent",
      "--show-error",
      "--max-time",
      "60",
      "--location",
      "--proto",
      "=https",
      "--output",
      archive,
      `https://github.com/fitchmultz/macuse/releases/download/${release.tag}/${HELPER_ASSET}`,
    ],
    { signal },
  );
  const digest = createHash("sha256");
  await pipeline(createReadStream(archive), digest);
  if (digest.digest("hex") !== release.sha256) {
    throw new Error("Macuse Helper download failed SHA-256 verification.");
  }
  await execute("/usr/bin/ditto", ["-x", "-k", archive, stage]);
}

/** @param {string} baseDir @param {AbortSignal} [signal] @returns {Promise<{appPath:string, bundleId:string, signingMode:string}>} */
export async function installReleasedHelper(baseDir, signal) {
  signal?.throwIfAborted();
  const release = await releaseManifest();
  const appPath = join(baseDir, appName);
  if ((await verify(appPath, release.cdhash).catch(() => null)) === null) {
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(baseDir, ".release-"));
    try {
      await download(stage, release, signal);
      const app = join(stage, appName);
      const installer = await verify(app, release.cdhash);
      signal?.throwIfAborted();
      await execute(installer, [app, appPath, release.sha256, "--replace"]);
      await verify(appPath, release.cdhash);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: "release" };
}
