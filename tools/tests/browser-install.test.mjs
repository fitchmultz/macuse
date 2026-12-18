import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import nodeTest from "node:test";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";

const exec = promisify(execFile);
const repo = join(import.meta.dirname, "../..");

/** @param {string} home @param {number} revision */
async function checkout(home, revision) {
  const root = await mkdtemp(join(home, ".pi-git-"));
  for (const folder of ["tools", "lib", "browser"]) {
    await mkdir(join(root, folder));
  }
  await copyFile(join(repo, "lib/browser-install.mjs"), join(root, "lib/browser-install.mjs"));
  await copyFile(join(repo, "tools/macuse.mjs"), join(root, "tools/macuse.mjs"));
  await symlink(join(repo, "lib/tools.mjs"), join(root, "lib/tools.mjs"));
  await symlink(join(repo, "node_modules"), join(root, "node_modules"));
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const file of [
    "browser/manifest.json",
    "browser/worker.js",
    "browser/page.js",
    "tools/macuse-browser-host.mjs",
    "lib/browser-wire.mjs",
    "lib/guards.mjs",
  ]) {
    const source = await readFile(join(repo, file), "utf8");
    const contents = file.endsWith(".json") ? source : `${source}\n// Revision ${revision}\n`;
    await writeFile(join(root, file), contents);
    files.set(file, contents);
  }
  return { root, files };
}

nodeTest(
  "browser install survives checkout replacement and refreshes the extension and host in place",
  async (t) => {
    const home = await realpath(await mkdtemp("/tmp/Macuse's $home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, PATH: "" };
    const manifest = /** @type {unknown} */ (
      JSON.parse(await readFile(join(repo, "browser/manifest.json"), "utf8"))
    );
    assert.ok(isObject(manifest) && typeof manifest.key === "string");
    assert.deepEqual(manifest.background, { service_worker: "worker.js", type: "module" });
    assert.deepEqual(manifest.host_permissions, ["http://*/*", "https://*/*"]);
    // Chromium maps the first 128 bits of SHA-256(public key) to the letters a–p.
    const id = hash("sha256", Buffer.from(manifest.key, "base64"))
      .slice(0, 32)
      .replace(/./gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    const origin = `chrome-extension://${id}/`;
    const support = join(home, "Library/Application Support");
    const directory = join(support, "macuse");
    const launcher = join(directory, "macuse-browser-host");
    const links = join(directory, "links");
    for (const revision of [1, 2]) {
      const { root, files } = await checkout(home, revision);
      const cli = join(root, "tools/macuse.mjs");
      const { stdout } = await exec(process.execPath, [cli, "browser", "install"], { env });
      await rm(root, { recursive: true });
      assert.match(stdout, /Load unpacked/u);
      assert.ok(stdout.split("\n").includes(join(directory, "browser")), stdout);
      for (const [file, contents] of files) {
        assert.equal(await readFile(join(directory, file), "utf8"), contents, file);
      }
      assert.ok((await readFile(launcher, "utf8")).includes(process.execPath));
      const child = spawn(launcher, [origin], { env, timeout: 5_000 });
      await once(child, "spawn");
      const closed = once(child, "close");
      try {
        await t.waitFor(async () => {
          const entries = await readdir(links, { withFileTypes: true });
          assert.ok(entries.some((entry) => entry.isSocket() && entry.name.endsWith(".sock")));
        });
      } finally {
        child.stdin.end();
        assert.deepEqual(await closed, [0, null]);
      }
      assert.deepEqual(await readdir(links), []);
    }
    for (const browser of ["Google/Chrome", "BraveSoftware/Brave-Browser"]) {
      assert.deepEqual(await readdir(join(support, browser)), ["NativeMessagingHosts"]);
      const path = join(support, browser, "NativeMessagingHosts/com.fitchmultz.macuse.json");
      const registration = /** @type {unknown} */ (JSON.parse(await readFile(path, "utf8")));
      assert.ok(isObject(registration));
      assert.equal(registration.name, "com.fitchmultz.macuse");
      assert.equal(registration.type, "stdio");
      assert.equal(registration.path, launcher);
      assert.deepEqual(registration.allowed_origins, [origin]);
    }
  },
);
