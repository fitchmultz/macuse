import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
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
  const release = /** @type {unknown} */ (JSON.parse(await readFile(file, "utf8")));
  const invalid = "Invalid Macuse Helper release manifest.";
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
/** @type {string | undefined} */
let verifiedBundle;

/** @param {string} app @param {string} cdhash */
async function verificationKey(app, cdhash) {
  const root = await lstat(app);
  if (!root.isDirectory()) {
    throw new Error(`Expected an app directory at ${app}.`);
  }
  const paths = await readdir(app, { recursive: true });
  const stamps = await Promise.all(
    paths.sort().map(async (path) => {
      const { ino, mtimeMs, ctimeMs } = await lstat(join(app, path));
      return [path, ino, mtimeMs, ctimeMs];
    }),
  );
  return JSON.stringify([app, cdhash, root.mtimeMs, root.ino, stamps]);
}

/** @param {string} app @param {string} pin @param {AbortSignal} [signal] @returns {Promise<string>} Path to the verified installer. */
export async function verify(app, pin, signal) {
  signal?.throwIfAborted();
  const cdhash = parseCDHash(pin, "Invalid Macuse Helper CDHash.");
  const binary = join(app, "Contents", "MacOS", "MacuseHelper");
  const installer = join(app, "Contents", "Helpers", "helper-install");
  const key = await verificationKey(app, cdhash);
  signal?.throwIfAborted();
  if (verifiedBundle === key) {
    return installer;
  }
  await Promise.all([access(binary, constants.X_OK), access(installer, constants.X_OK)]);
  // Have Security.framework match the pin and identity during signature verification.
  await Promise.all([
    execute(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        "--deep",
        `-R=${developerID} and identifier "${HELPER_BUNDLE_ID}" and info[CFBundleIdentifier] = "${HELPER_BUNDLE_ID}" and cdhash H"${cdhash}"`,
        app,
      ],
      { signal },
    ),
    execute(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        `-R=${developerID} and identifier "${HELPER_BUNDLE_ID}.install"`,
        installer,
      ],
      { signal },
    ),
  ]);
  verifiedBundle = key;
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
  await pipeline(createReadStream(archive), digest, { signal });
  if (digest.digest("hex") !== release.sha256) {
    throw new Error("Macuse Helper download failed SHA-256 verification.");
  }
  await execute("/usr/bin/ditto", ["-x", "-k", archive, stage], { signal });
}

/** @param {string} baseDir @param {AbortSignal} [signal] @returns {Promise<{appPath:string, bundleId:string, signingMode:string, buildTag:string}>} */
export async function installReleasedHelper(baseDir, signal) {
  signal?.throwIfAborted();
  const release = await releaseManifest();
  const appPath = join(baseDir, appName);
  if ((await verify(appPath, release.cdhash, signal).catch(() => null)) === null) {
    signal?.throwIfAborted();
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(baseDir, ".release-"));
    try {
      await download(stage, release, signal);
      const app = join(stage, appName);
      const installer = await verify(app, release.cdhash, signal);
      signal?.throwIfAborted();
      // Let the atomic swap and Swift's deferred staging cleanup finish before cancelling.
      await execute(installer, [app, appPath, release.sha256, "--replace"]);
      await verify(appPath, release.cdhash, signal);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: "release", buildTag: release.sha256 };
}
