import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { extensionIdsByInstallation, manifestVersion } from "./browser-wire.mjs";
import { isObject } from "./guards.mjs";

const hostName = "com.fitchmultz.macuse";
export const storeVersion = "1.4.2";
export const extensionIds = Object.values(extensionIdsByInstallation);
// Also the allowlist for the store ZIP. Publish the manifest last during a refresh.
export const browserFiles = [
  "icons/16.png",
  "icons/32.png",
  "icons/48.png",
  "icons/128.png",
  "popup.css",
  "popup.js",
  "popup.html",
  "page.js",
  "evaluate.js",
  "tab-windows.js",
  "worker.js",
  "manifest.json",
];
const hostScript = "tools/macuse-browser-host.mjs";

/** @param {string} path */
function shellQuote(path) {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** @param {NodeJS.ErrnoException} error */
function ignoreMissing(error) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}

/** @param {string} path @param {Buffer} contents @param {number} mode */
async function writeAtomicFile(path, contents, mode) {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(temp, contents, { mode, flag: "wx" });
    await chmod(temp, mode);
    // POSIX rename replaces a symlink itself without following it (unlike realpath-based writers).
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** @param {string} path @param {Buffer} contents @param {number} [mode] */
async function installFile(path, contents, mode = 0o600) {
  const info = await lstat(path).catch(ignoreMissing);
  if (
    info?.isFile() !== true ||
    (await readFile(path).catch(ignoreMissing))?.equals(contents) !== true
  ) {
    await writeAtomicFile(path, contents, mode);
  } else if ((info.mode & 0o777) !== mode) {
    await chmod(path, mode);
  }
}

function paths() {
  const support = join(homedir(), "Library", "Application Support");
  const directory = join(support, "macuse");
  const launcher = join(directory, "macuse-browser-host");
  const registrations = ["Google/Chrome", "BraveSoftware/Brave-Browser"].map((browser) =>
    join(support, browser, "NativeMessagingHosts", `${hostName}.json`),
  );
  return { directory, launcher, registrations };
}

async function installFiles() {
  const root = join(import.meta.dirname, "..");
  const { directory, launcher, registrations } = paths();
  const host = join(directory, hostScript);
  // Pi can replace the checkout mid-read. Leave the installation alone if a source is missing.
  const files = [
    "lib/guards.mjs",
    "lib/browser-wire.mjs",
    hostScript,
    ...browserFiles.map((file) => `browser/${file}`),
  ];
  const sources = await Promise.all(
    files.map(async (file) => {
      const contents = await readFile(join(root, file));
      if (file !== "browser/manifest.json") {
        return { file, contents };
      }
      // Chromium can reuse an old active worker across version bumps if its URL is unchanged.
      // https://issues.chromium.org/issues/578562493
      const unpacked = /** @type {unknown} */ (JSON.parse(contents.toString("utf8")));
      const version = isObject(unpacked) ? manifestVersion(unpacked.version) : null;
      if (
        !isObject(unpacked) ||
        version === null ||
        !isObject(unpacked.background) ||
        typeof unpacked.background.service_worker !== "string" ||
        unpacked.background.service_worker.trim() === "" ||
        /[?#]/u.test(unpacked.background.service_worker)
      ) {
        throw new Error("Invalid Macuse browser manifest.");
      }
      unpacked.background.service_worker += `?v=${version}`;
      return { file, contents: Buffer.from(`${JSON.stringify(unpacked, null, 2)}\n`) };
    }),
  );
  for (const { file, contents } of sources) {
    await installFile(join(directory, file), contents);
  }
  await installFile(
    launcher,
    Buffer.from(`#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(host)} "$@"\n`),
    0o700,
  );
  const manifest = {
    name: hostName,
    description: "Macuse browser host",
    path: launcher,
    type: "stdio",
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
  for (const path of registrations) {
    await installFile(path, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  }
  return join(directory, "browser");
}

/** @type {Promise<string> | undefined} */
let installing;

export function installBrowserHost() {
  installing ??= installFiles().finally(() => {
    installing = undefined;
  });
  return installing;
}

async function refreshIfInstalled() {
  const { directory, launcher, registrations } = paths();
  // The helper and browser links share a directory. Only installer files count.
  for (const file of [launcher, join(directory, "browser/manifest.json"), ...registrations]) {
    if ((await lstat(file).catch(ignoreMissing))?.isFile() === true) {
      await installBrowserHost();
      return;
    }
  }
}

/** @type {Promise<void> | undefined} */
let refresh;

export function refreshBrowserHost() {
  if (process.platform === "darwin") {
    refresh ??= refreshIfInstalled()
      .catch((/** @type {unknown} */ error) => {
        process.emitWarning(`Macuse could not update the browser integration: ${String(error)}`);
      })
      .finally(() => {
        refresh = undefined;
      });
  }
  return refresh;
}
