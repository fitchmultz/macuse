import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { promisify } from "node:util";
import manifest from "../../browser/manifest.json" with { type: "json" };
import { browserFiles, extensionIds } from "../../lib/browser-install.mjs";
import { isObject } from "../../lib/guards.mjs";
import { waitReadyFrame } from "./browser-link.test-support.mjs";

const exec = promisify(execFile);
const repo = join(import.meta.dirname, "../..");

// Each invocation sees the current checkout, like starting a fresh Pi.
const linkedRequest = `
  import { copyFile } from "node:fs/promises";
  import { listBrowsers, sendBrowserStep } from "./lib/browser-link.mjs";
  const signal = AbortSignal.timeout(10000);
  const request = () => process.argv[1] === "list"
    ? listBrowsers({}, signal)
    : sendBrowserStep({ browserId: "missing", tabId: "1" }, { type: "page_read" }, signal);
  await Promise.all([request(), request()]);
  if (process.argv[2]) {
    await copyFile(process.argv[2], "browser/icons/48.png");
    await copyFile(process.argv[3], "browser/manifest.json");
  }
  await request();
`;

/** @param {string} home @param {number} revision */
async function checkout(home, revision) {
  const root = await mkdtemp(join(home, ".pi-git-"));
  for (const folder of ["tools", "lib", "browser/icons"]) {
    await mkdir(join(root, folder), { recursive: true });
  }
  await copyFile(join(repo, "lib/browser-install.mjs"), join(root, "lib/browser-install.mjs"));
  await copyFile(join(repo, "lib/browser-link.mjs"), join(root, "lib/browser-link.mjs"));
  await symlink(join(repo, "lib/atomic-write.mjs"), join(root, "lib/atomic-write.mjs"));
  await symlink(join(repo, "lib/process-signals.mjs"), join(root, "lib/process-signals.mjs"));
  await symlink(join(repo, "lib/browser-actions.mjs"), join(root, "lib/browser-actions.mjs"));
  await symlink(join(repo, "lib/request-budget.mjs"), join(root, "lib/request-budget.mjs"));
  await symlink(join(repo, "lib/request-queue.mjs"), join(root, "lib/request-queue.mjs"));
  await copyFile(join(repo, "tools/macuse.mjs"), join(root, "tools/macuse.mjs"));
  await symlink(join(repo, "tools/macuse-utils.mjs"), join(root, "tools/macuse-utils.mjs"));
  await symlink(join(repo, "lib/tools.mjs"), join(root, "lib/tools.mjs"));
  await symlink(join(repo, "node_modules"), join(root, "node_modules"));
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  const version = `1.0.${revision}`;
  for (const file of [
    ...browserFiles.map((name) => `browser/${name}`),
    "tools/macuse-browser-host.mjs",
    "lib/browser-wire.mjs",
    "lib/guards.mjs",
  ]) {
    if (file === "browser/manifest.json") {
      await writeFile(join(root, file), JSON.stringify({ ...manifest, version }));
      continue;
    }
    const source = await readFile(join(repo, file));
    const contents = file.endsWith(".png")
      ? source
      : Buffer.concat([source, Buffer.from(`\n// Revision ${revision}\n`)]);
    await writeFile(join(root, file), contents);
    files.set(file, contents);
  }
  return { root, files, version };
}

/** @param {string} support */
async function timestamps(support) {
  const times = new Map();
  for (const file of await readdir(support, { recursive: true })) {
    const info = await stat(join(support, file), { bigint: true });
    if (info.isFile()) {
      times.set(file, [info.ino, info.mtimeNs, info.ctimeNs]);
    }
  }
  return times;
}

nodeTest(
  "browser install survives checkout replacement and refreshes the extension and host in place",
  async (t) => {
    const home = await realpath(await mkdtemp("/tmp/Macuse's $home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, PATH: "" };
    assert.deepEqual(manifest.background, { service_worker: "worker.js", type: "module" });
    assert.deepEqual(manifest.host_permissions, ["http://*/*", "https://*/*"]);
    assert.deepEqual(manifest.action, {
      default_title: "Macuse profile access",
      default_popup: "popup.html",
    });
    assert.ok(isObject(manifest.icons));
    for (const size of /** @type {const} */ ([16, 32, 48, 128])) {
      const name = `icons/${size}.png`;
      assert.equal(manifest.icons[size], name);
      assert.ok(browserFiles.includes(name));
      const icon = await readFile(join(repo, "browser", name));
      assert.equal(icon.toString("hex", 0, 8), "89504e470d0a1a0a");
      assert.equal(icon.readUInt32BE(16), size);
      assert.equal(icon.readUInt32BE(20), size);
    }
    // Chromium maps the first 128 bits of SHA-256(public key) to the letters a–p.
    const id = hash("sha256", Buffer.from(manifest.key, "base64"))
      .slice(0, 32)
      .replace(/./gu, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    const origin = `chrome-extension://${id}/`;
    assert.equal(id, "hgifihkifpfjeiikcjdopoohnckhfmma");
    assert.deepEqual(extensionIds, [id, "nbjndgjgnjgibbdkofmeppjoakpfdjhl"]);
    const support = join(home, "Library/Application Support");
    const directory = join(support, "macuse");
    /** @param {string} version */
    async function checkManifest(version) {
      const contents = await readFile(join(directory, "browser/manifest.json"), "utf8");
      assert.deepEqual(JSON.parse(contents), {
        ...manifest,
        version,
        background: { service_worker: `worker.js?v=${version}`, type: "module" },
      });
    }
    const launcher = join(directory, "macuse-browser-host");
    const links = join(directory, "links");
    const chromeHost = join(
      support,
      "Google/Chrome/NativeMessagingHosts/com.fitchmultz.macuse.json",
    );
    for (const revision of [1, 2]) {
      const { root, files, version } = await checkout(home, revision);
      const cli = join(root, "tools/macuse.mjs");
      const install = () => exec(process.execPath, [cli, "browser", "install"], { env });
      /** @param {"list" | "read"} action */
      const request = (action) =>
        exec(process.execPath, ["--input-type=module", "--eval", linkedRequest, action], {
          cwd: root,
          env,
        });
      if (revision === 1) {
        await request("list");
        await assert.rejects(stat(support), { code: "ENOENT" });
        await mkdir(directory, { recursive: true });
        await request("read");
        assert.deepEqual(await readdir(support, { recursive: true }), ["macuse"]);
        const { stdout } = await install();
        assert.ok(
          stdout
            .split("\n")
            .includes(
              "https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl",
            ),
          stdout,
        );
        assert.match(stdout, /Load unpacked/u);
        assert.ok(stdout.split("\n").includes(join(directory, "browser")), stdout);
      } else {
        await writeFile(launcher, "#!/bin/sh\nexec /retired/node\n");
        await writeFile(join(directory, "browser/icons/128.png"), "stale icon");
        await rm(chromeHost);
        await request("list");
        if (process.platform !== "darwin") {
          await assert.rejects(stat(chromeHost), { code: "ENOENT" });
          await install();
        }
        await stat(chromeHost);
      }
      await checkManifest(version);
      for (const [file, contents] of files) {
        assert.deepEqual(await readFile(join(directory, file)), contents, file);
      }
      assert.ok((await readFile(launcher, "utf8")).includes(process.execPath));
      const before = await timestamps(support);
      await install();
      await request("list");
      assert.deepEqual(await timestamps(support), before);
      if (revision === 2 && process.platform === "darwin") {
        await chmod(launcher, 0o600);
        await rm(join(directory, "browser/page.js"));
        await request("read");
        assert.deepEqual(
          await readFile(join(directory, "browser/page.js")),
          files.get("browser/page.js"),
        );
        // Pi is replacing the checkout: one source has changed, another is still missing.
        const installed = await timestamps(support);
        await appendFile(join(root, "lib/guards.mjs"), "\n// Revision 3\n");
        await rm(join(root, "browser/icons/48.png"));
        await request("list");
        assert.deepEqual(await timestamps(support), installed);
        // Concurrent refreshes share the failure. A subsequent request in the same
        // process should pick up the replacement checkout as soon as it's complete.
        const { stderr } = await exec(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            linkedRequest,
            "list",
            join(directory, "browser/icons/48.png"),
            join(repo, "browser/manifest.json"),
          ],
          { cwd: root, env },
        );
        assert.equal(stderr.match(/could not update the browser integration/gu)?.length, 1);
        await checkManifest(manifest.version);
        const worker = join("macuse", "browser", "worker.js");
        assert.deepEqual((await timestamps(support)).get(worker), installed.get(worker));
        assert.deepEqual(
          await readFile(join(directory, "lib/guards.mjs")),
          await readFile(join(root, "lib/guards.mjs")),
        );
      }
      await rm(root, { recursive: true });
      const child = spawn(launcher, [origin], { env, timeout: 15_000 });
      const closed = once(child, "close");
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.stdin.destroy();
          child.kill("SIGKILL");
          await closed;
        }
      });
      await once(child, "spawn");
      try {
        await waitReadyFrame(child.stdout);
        const entries = await readdir(links, { withFileTypes: true });
        assert.ok(entries.some((entry) => entry.isSocket() && entry.name.endsWith(".sock")));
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
      assert.equal(registration["name"], "com.fitchmultz.macuse");
      assert.equal(registration["type"], "stdio");
      assert.equal(registration["path"], launcher);
      assert.deepEqual(
        registration["allowed_origins"],
        extensionIds.map((item) => `chrome-extension://${item}/`),
      );
    }
  },
);

nodeTest(
  "browser install repairs permissions, replaces symlinks, rejects invalid manifests, and re-refreshes",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const home = await realpath(await mkdtemp("/tmp/macuse-inst-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, PATH: "" };
    const { root } = await checkout(home, 1);
    const support = join(home, "Library/Application Support/macuse");
    const cli = join(root, "tools/macuse.mjs");
    await exec(process.execPath, [cli, "browser", "install"], { env });
    const pagePath = join(support, "browser/page.js");
    const pageContents = await readFile(pagePath);
    await chmod(pagePath, 0o644);
    const sentinelPath = join(home, "sentinel.txt");
    await writeFile(sentinelPath, "untouched sentinel");
    await rm(join(support, "browser/popup.css"));
    await symlink(sentinelPath, join(support, "browser/popup.css"));
    await exec(process.execPath, [cli, "browser", "install"], { env });
    assert.equal((await stat(pagePath)).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(pagePath), pageContents);
    assert.equal(await readFile(sentinelPath, "utf8"), "untouched sentinel");
    const cssInfo = await lstat(join(support, "browser/popup.css"));
    assert.equal(cssInfo.isSymbolicLink(), false);
    assert.equal(cssInfo.isFile(), true);
    assert.equal(cssInfo.mode & 0o777, 0o600);

    // Reject invalid service workers and version "0.0.0" without clobbering the installed manifest,
    // then verify refreshBrowserHost does not latch permanently after its first success.
    const { stderr } = await exec(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import assert from "node:assert/strict";
          import { readFile, writeFile } from "node:fs/promises";
          import { installBrowserHost, refreshBrowserHost } from "./lib/browser-install.mjs";
          const base = JSON.parse(await readFile("browser/manifest.json", "utf8"));
          const installedPath = process.argv[1];
          const installedBefore = await readFile(installedPath);
          const badManifests = [
            { ...base, version: "1.0.2", background: { ...base.background, service_worker: "worker.js?existing=1" } },
            { ...base, version: "1.0.2", background: { ...base.background, service_worker: "worker.js#old" } },
            { ...base, version: "1.0.2", background: { ...base.background, service_worker: "   " } },
            { ...base, version: "0.0.0" },
          ];
          for (const bad of badManifests) {
            await writeFile("browser/manifest.json", JSON.stringify(bad));
            await assert.rejects(installBrowserHost(), /Invalid Macuse browser manifest/u);
            assert.deepEqual(await readFile(installedPath), installedBefore);
          }
          await writeFile("browser/manifest.json", JSON.stringify({ ...base, version: "1.0.3" }));
          await refreshBrowserHost();
          await writeFile("browser/manifest.json", JSON.stringify({ ...base, version: "1.0.4" }));
          await refreshBrowserHost();
        `,
        join(support, "browser/manifest.json"),
      ],
      { cwd: root, env },
    );
    assert.equal(stderr, "");
    const installedManifest = /** @type {unknown} */ (
      JSON.parse(await readFile(join(support, "browser/manifest.json"), "utf8"))
    );
    assert.ok(isObject(installedManifest));
    assert.equal(installedManifest["version"], "1.0.4");
  },
);

nodeTest(
  "automatic refresh ignores a symlink at every installation marker",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const home = await mkdtemp("/tmp/macuse-markers-");
    t.after(() => rm(home, { recursive: true, force: true }));
    const support = join(home, "Library/Application Support");
    const sentinel = join(home, "sentinel");
    await writeFile(sentinel, "not installed");
    const markers = [
      "macuse/macuse-browser-host",
      "macuse/browser/manifest.json",
      "Google/Chrome/NativeMessagingHosts/com.fitchmultz.macuse.json",
      "BraveSoftware/Brave-Browser/NativeMessagingHosts/com.fitchmultz.macuse.json",
    ];
    for (const marker of markers) {
      const path = join(support, marker);
      await mkdir(dirname(path), { recursive: true });
      await symlink(sentinel, path);
    }
    const { stderr } = await exec(
      process.execPath,
      ["--input-type=module", "--eval", linkedRequest, "list"],
      { cwd: repo, env: { ...process.env, HOME: home } },
    );
    assert.equal(stderr, "");
    for (const marker of markers) {
      assert.ok((await lstat(join(support, marker))).isSymbolicLink());
    }
    assert.equal(await readFile(sentinel, "utf8"), "not installed");
  },
);
