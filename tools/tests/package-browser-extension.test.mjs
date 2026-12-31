import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import manifest from "../../browser/manifest.json" with { type: "json" };
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { storeVersion } from "../../lib/browser-install.mjs";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

const exec = promisify(execFile);
const packager = join(import.meta.dirname, "../package-browser-extension.mjs");
const packagerURL = pathToFileURL(packager).href;

nodeTest(
  "the reproducible Store archive can run its packaged worker but cannot evaluate custom code",
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "macuse-store-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const zip = join(directory, "store upload.zip");
    const build = (/** @type {string} */ TZ) =>
      exec(process.execPath, [packager, zip], { cwd: directory, env: { ...process.env, TZ } });
    await build("Asia/Tokyo");
    const original = await readFile(zip);
    await writeFile(zip, "old output");
    await build("America/Chicago");
    assert.deepEqual(await readFile(zip), original);
    assert.deepEqual(await readdir(directory), ["store upload.zip"]);

    const { stdout } = await exec("unzip", ["-Z1", zip]);
    assert.deepEqual(
      stdout.trim().split("\n").sort(),
      [
        ...Object.values(manifest.icons),
        manifest.action.default_popup,
        manifest.background.service_worker,
        "evaluate.js",
        "manifest.json",
        "page.js",
        "popup.css",
        "popup.js",
        "tab-windows.js",
      ].sort(),
    );
    await exec("unzip", ["-q", zip, "-d", directory]);
    const store = /** @type {unknown} */ (
      JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))
    );
    assert.ok(isObject(store) && !Object.hasOwn(store, "key"));
    assert.deepEqual(store["permissions"], ["tabs", "scripting", "nativeMessaging", "storage"]);
    assert.equal(store["version"], storeVersion);
    assert.deepEqual(store["background"], manifest.background);
    assert.deepEqual(store["action"], manifest.action);
    assert.deepEqual(store["icons"], manifest.icons);

    const get = t.mock.fn(() => {
      throw new Error("Store cannot use chrome.userScripts");
    });
    const fx = await loadWorkerFixture(t, {
      url: pathToFileURL(join(directory, manifest.background.service_worker)),
      version: storeVersion,
      userScriptsDescriptor: { get },
    });
    const probe = await workerReply(fx, undefined, { type: "page_tabs", capabilitiesOnly: true });
    assert.partialDeepStrictEqual(probe, {
      extensionVersion: storeVersion,
      installation: "store",
      pageEvalAvailable: false,
    });
    assert.ok(isObject(probe) && isUnknownArray(probe["supportedActions"]));
    assert.deepEqual(
      new Set(probe["supportedActions"]),
      new Set(pageActionNames.filter((name) => name !== "page_eval")),
    );
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", { type: "page_eval", expression: "42" }),
      {
        dispatched: false,
        error: { code: "permission_denied" },
      },
    );
    assert.equal(get.mock.callCount(), 0);
  },
);

nodeTest("failed atomic publish preserves an existing ZIP and leaves no .tmp file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "macuse-store-fail-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const zip = join(directory, "existing.zip");
  const sentinel = "preserved zip contents";
  await writeFile(zip, sentinel);
  const fsStub =
    "data:text/javascript," +
    encodeURIComponent(
      `export * from "node:fs/promises"; export async function rename() { throw new Error("Simulated publish failure"); }`,
    );
  const hook =
    "data:text/javascript," +
    encodeURIComponent(`
      import { registerHooks } from "node:module";
      registerHooks({
        resolve(specifier, context, next) {
          return context.parentURL === ${JSON.stringify(packagerURL)} && specifier === "node:fs/promises"
            ? { url: ${JSON.stringify(fsStub)}, shortCircuit: true }
            : next(specifier, context);
        },
      });
    `);
  await assert.rejects(
    exec(process.execPath, ["--import", hook, packager, zip], {
      cwd: directory,
      env: { ...process.env, TZ: "UTC" },
    }),
    /Simulated publish failure/u,
  );
  assert.equal(await readFile(zip, "utf8"), sentinel);
  assert.deepEqual(await readdir(directory), ["existing.zip"]);
});

nodeTest("packager help exits cleanly and invalid output arguments create no files", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "macuse-store-args-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const flag of ["-h", "--help"]) {
    const { stdout, stderr } = await exec(process.execPath, [packager, flag], { cwd });
    assert.match(stdout, /<output\.zip>/u);
    assert.equal(stderr, "");
  }
  for (const args of [[], ["   "], ["directory/"], ["a.zip", "b.zip"], ["--help", "a.zip"]]) {
    await assert.rejects(exec(process.execPath, [packager, ...args], { cwd }), /Usage:/u);
  }
  assert.deepEqual(await readdir(cwd), []);
});

nodeTest(
  "packager rejects URL suffixes and manifest assets outside the ZIP allowlist",
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "macuse-store-assets-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    for (const [change, reason] of /** @type {const} */ ([
      [
        { background: { service_worker: "worker.js?v=1" } },
        /must not contain a query or fragment/u,
      ],
      [
        { background: { service_worker: "worker.js#v=1" } },
        /must not contain a query or fragment/u,
      ],
      [{ background: { service_worker: "" } }, /Manifest asset is not packaged: ""/u],
      [
        { background: { service_worker: "other.js" } },
        /Manifest asset is not packaged: "other.js"/u,
      ],
      [
        { action: { default_popup: "other.html" } },
        /Manifest asset is not packaged: "other.html"/u,
      ],
      [{ icons: { 16: "icons/other.png" } }, /Manifest asset is not packaged: "icons\/other.png"/u],
    ])) {
      const source = `data:application/json,${encodeURIComponent(JSON.stringify({ ...manifest, ...change }))}`;
      const hook =
        "data:text/javascript," +
        encodeURIComponent(`
        import { registerHooks } from "node:module";
        registerHooks({
          resolve(specifier, context, next) {
            return context.parentURL === ${JSON.stringify(packagerURL)}
              && specifier === "../browser/manifest.json"
              ? { url: ${JSON.stringify(source)}, shortCircuit: true }
              : next(specifier, context);
          },
        });
      `);
      await assert.rejects(
        exec(process.execPath, ["--import", hook, packager, "store.zip"], { cwd }),
        reason,
      );
    }
    assert.deepEqual(await readdir(cwd), []);
  },
);
