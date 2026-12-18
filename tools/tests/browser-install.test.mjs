import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { hash } from "node:crypto";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";

const exec = promisify(execFile);
const repo = join(import.meta.dirname, "../..");

nodeTest(
  "browser install registers the unpacked extension and runs its host without PATH",
  async (t) => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "macuse-browser-")));
    t.after(() => rm(home, { recursive: true, force: true }));
    const root = join(home, "Macuse's $checkout");
    const env = { HOME: home, PATH: "" };
    const cli = join(root, "tools/macuse.mjs");
    const host = join(root, "tools/macuse-browser-host.mjs");
    await mkdir(join(root, "tools"), { recursive: true });
    await mkdir(join(root, "lib"));
    await mkdir(join(root, "browser"));
    await copyFile(join(repo, "browser/manifest.json"), join(root, "browser/manifest.json"));
    await copyFile(join(repo, "lib/browser-install.mjs"), join(root, "lib/browser-install.mjs"));
    await copyFile(join(repo, "tools/macuse.mjs"), cli);
    await symlink(join(repo, "lib/tools.mjs"), join(root, "lib/tools.mjs"));
    await symlink(join(repo, "node_modules"), join(root, "node_modules"));
    await writeFile(host, "process.stdout.write(JSON.stringify(process.argv));\n");
    const install = () => exec(process.execPath, [cli, "browser", "install"], { env });
    const { stdout } = await install();
    assert.ok(stdout.includes(join(root, "browser")));
    assert.match(stdout, /Load unpacked/u);
    await install();
    const manifest = /** @type {unknown} */ (
      JSON.parse(await readFile(join(root, "browser/manifest.json"), "utf8"))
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
    const launcher = join(support, "macuse/macuse-browser-host");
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
    const result = await exec(launcher, [origin], { env });
    assert.deepEqual(JSON.parse(result.stdout), [process.execPath, host, origin]);
  },
);
