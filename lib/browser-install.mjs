import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import writeFileAtomic from "write-file-atomic";

const hostName = "com.fitchmultz.macuse";
// Stable unpacked ID from the public key in browser/manifest.json.
const extensionId = "hgifihkifpfjeiikcjdopoohnckhfmma";
const hostScript = "tools/macuse-browser-host.mjs";

/** @param {string} path */
function shellQuote(path) {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export async function installBrowserHost() {
  const root = join(import.meta.dirname, "..");
  const support = join(homedir(), "Library", "Application Support");
  const directory = join(support, "macuse");
  const launcher = join(directory, "macuse-browser-host");
  const host = join(directory, hostScript);
  // Pi can replace the checkout while the unpacked extension is still loaded.
  for (const file of [
    "browser/manifest.json",
    "browser/worker.js",
    "browser/page.js",
    hostScript,
    "lib/browser-wire.mjs",
    "lib/guards.mjs",
  ]) {
    const destination = join(directory, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFileAtomic(destination, await readFile(join(root, file)), { mode: 0o600 });
  }
  await writeFileAtomic(
    launcher,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(host)} "$@"\n`,
    { mode: 0o700 },
  );
  const manifest = {
    name: hostName,
    description: "Macuse browser host",
    path: launcher,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  for (const browser of ["Google/Chrome", "BraveSoftware/Brave-Browser"]) {
    const hosts = join(support, browser, "NativeMessagingHosts");
    await mkdir(hosts, { recursive: true });
    await writeFileAtomic(
      join(hosts, `${hostName}.json`),
      `${JSON.stringify(manifest, null, 2)}\n`,
      {
        mode: 0o600,
      },
    );
  }
  return join(directory, "browser");
}
