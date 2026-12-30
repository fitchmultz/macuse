import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import manifest from "../../browser/manifest.json" with { type: "json" };
import { pageActions } from "../../lib/browser-actions.mjs";
import { browserFiles, storeVersion } from "../../lib/browser-install.mjs";

const exec = promisify(execFile);
const packager = join(import.meta.dirname, "../package-browser-extension.mjs");

nodeTest("store ZIP is reproducible and ships only packaged page actions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "macuse-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const zip = join(directory, "store upload.zip");
  const build = (/** @type {string} */ TZ) =>
    exec(process.execPath, [join(import.meta.dirname, "../package-browser-extension.mjs"), zip], {
      cwd: directory,
      env: { ...process.env, TZ },
    });
  await build("Asia/Tokyo");
  const original = await readFile(zip);
  await writeFile(zip, "old output");
  await build("America/Chicago");
  assert.deepEqual(await readFile(zip), original);
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    [],
  );
  const { stdout } = await exec("unzip", ["-Z1", zip]);
  const entries = stdout.trim().split("\n");
  assert.deepEqual(entries, browserFiles);
  for (const file of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    "popup.css",
    "popup.js",
    "page.js",
    "evaluate.js",
    "tab-windows.js",
    ...Object.values(manifest.icons),
  ]) {
    assert.ok(entries.includes(file), `Missing ${file}`);
  }
  await exec("unzip", ["-q", zip, "-d", directory]);
  const { key, ...common } = manifest;
  assert.notEqual(key, "");
  assert.ok(manifest.permissions.includes("userScripts"));
  const store = /** @type {unknown} */ (
    JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))
  );
  assert.deepEqual(store, {
    ...common,
    version: storeVersion,
    permissions: ["tabs", "scripting", "nativeMessaging", "storage"],
  });
  for (const file of browserFiles) {
    const data = await readFile(join(directory, file));
    if (file.endsWith(".js")) {
      assert.doesNotMatch(data.toString(), /userScripts/u);
    }
    if (file === "evaluate.js") {
      const stub = await exec(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          'import { evaluate } from "./evaluate.js"; console.log(JSON.stringify(await evaluate()));',
        ],
        { cwd: directory },
      );
      assert.deepEqual(JSON.parse(stub.stdout), {
        error: {
          code: "permission_denied",
          message:
            "page_eval is unavailable in the Chrome Web Store edition of Macuse. Load the unpacked extension for custom JavaScript.",
        },
      });
    } else if (file !== "manifest.json") {
      assert.deepEqual(data, await readFile(join(import.meta.dirname, "../../browser", file)));
    }
  }

  const event = { addListener: t.mock.fn() };
  const postMessage = t.mock.fn();
  /** @type {((message: object) => void) | undefined} */
  let receive;
  const onMessage = {
    /** @param {(message: object) => void} listener */
    addListener(listener) {
      receive = listener;
    },
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      runtime: {
        getManifest: () => store,
        onConnect: event,
        onStartup: event,
        connectNative: () => ({ onMessage, onDisconnect: event, postMessage }),
      },
      storage: { local: { get: () => ({ enabled: true }) } },
      tabs: { onRemoved: event, onReplaced: event },
    },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  await import(pathToFileURL(join(directory, manifest.background.service_worker)).href);
  assert.ok(receive);
  receive({ id: "probe", step: { type: "page_tabs", capabilitiesOnly: true } });
  await nextTurn();
  assert.deepEqual(postMessage.mock.calls[0]?.arguments, [
    {
      id: "probe",
      browser: "Chrome",
      extensionVersion: storeVersion,
      installation: "store",
      pageEvalAvailable: false,
      supportedActions: pageActions
        .map(({ title }) => title)
        .filter((type) => type !== "page_eval"),
      tabs: [],
    },
  ]);
});

nodeTest("failed atomic publish preserves an existing ZIP and leaves no .tmp file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "macuse-store-fail-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const zip = join(directory, "existing.zip");
  const sentinel = "preserved zip contents";
  await writeFile(zip, sentinel);
  const pkgUrl = pathToFileURL(join(import.meta.dirname, "../package-browser-extension.mjs")).href;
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
          return context.parentURL === ${JSON.stringify(pkgUrl)} && specifier === "node:fs/promises"
            ? { url: ${JSON.stringify(fsStub)}, shortCircuit: true }
            : next(specifier, context);
        },
      });
    `);
  await assert.rejects(
    exec(
      process.execPath,
      ["--import", hook, join(import.meta.dirname, "../package-browser-extension.mjs"), zip],
      { cwd: directory, env: { ...process.env, TZ: "UTC" } },
    ),
    /Simulated publish failure/u,
  );
  assert.equal(await readFile(zip, "utf8"), sentinel);
  assert.deepEqual(
    (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});

nodeTest("packager help exits cleanly and invalid output arguments create no files", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "macuse-store-args-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const flag of ["-h", "--help"]) {
    const { stdout, stderr } = await exec(process.execPath, [packager, flag], { cwd });
    assert.match(stdout, /^Usage: .* <output\.zip>\n$/u);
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
            return context.parentURL === ${JSON.stringify(pathToFileURL(packager).href)}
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
