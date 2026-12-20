import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import writeFileAtomic from "write-file-atomic";

const hostName = "com.fitchmultz.macuse";
export const extensionIds = [
  "hgifihkifpfjeiikcjdopoohnckhfmma", // Unpacked: browser/manifest.json public key.
  "nbjndgjgnjgibbdkofmeppjoakpfdjhl", // Chrome Web Store: unlisted listing.
];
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

/** @param {string} path @param {Buffer} contents @param {number} [mode] */
async function installFile(path, contents, mode = 0o600) {
  if ((await readFile(path).catch(ignoreMissing))?.equals(contents) !== true) {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, contents, { mode });
  } else if (mode === 0o700 && ((await stat(path)).mode & 0o100) === 0) {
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
    files.map(async (file) => ({ file, contents: await readFile(join(root, file)) })),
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
    if ((await stat(file).catch(ignoreMissing))?.isFile() === true) {
      await installBrowserHost();
      return;
    }
  }
}

/** @type {Promise<void> | undefined} */
let refresh;

export function refreshBrowserHost() {
  if (process.platform === "darwin") {
    refresh ??= refreshIfInstalled().catch((/** @type {unknown} */ error) => {
      refresh = undefined;
      process.emitWarning(`Macuse could not update the browser integration: ${String(error)}`);
    });
  }
  return refresh;
}
