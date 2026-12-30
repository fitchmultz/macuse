import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { pathToFileURL } from "node:url";
import { callbackify, promisify } from "node:util";
import { HELPER_BUNDLE_ID, verify } from "../../lib/helper-release.mjs";

const archive = Buffer.from("offline release bytes");
const release = {
  tag: `helper-${"a".repeat(64)}`,
  sha256: hash("sha256", archive),
  cdhash: "b".repeat(40),
};
const appName = "MacuseHelper.app";
const executable = join("Contents", "MacOS", "MacuseHelper");
const installer = join("Contents", "Helpers", "helper-install");

// Redirect only the fixture module's subprocess import. No network or installed app is touched.
const platform = {
  /** @param {string} file @param {string[]} args @param {{signal?:AbortSignal}} [_options] @returns {Promise<void>} */
  async run(file, args, _options) {
    assert.fail(`Unexpected command ${file} ${args.join(" ")}`);
  },
};
/** @type {typeof platform.run} */
const run = (file, args, config) => platform.run(file, args, config);
let runningChecks = 0;
export const execFile = Object.assign(callbackify(run), {
  [promisify.custom]: (/** @type {Parameters<typeof run>} */ ...args) => {
    const result = run(...args);
    const child = Object.assign(new EventEmitter(), { pid: 123 });
    runningChecks++;
    const finish = () => {
      setImmediate(() => {
        runningChecks--;
        child.emit("close");
      });
    };
    void result.then(finish, finish);
    return Object.assign(result, { child });
  },
});

/** @param {string} dir */
async function loadRelease(dir) {
  for (const file of ["helper-release.mjs", "guards.mjs"]) {
    await copyFile(new URL(`../../lib/${file}`, import.meta.url), join(dir, file));
  }
  const url = pathToFileURL(join(dir, "helper-release.mjs")).href;
  let redirected = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL?.endsWith("/helper-release.mjs") === true &&
        specifier === "node:child_process"
      ) {
        redirected = true;
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    /** @returns {Promise<typeof import("../../lib/helper-release.mjs")>} */
    const load = () => import(url);
    const fixtureModule = await load();
    assert.equal(redirected, true, "Refusing to run with real subprocesses");
    return fixtureModule;
  } finally {
    hooks.deregister();
  }
}

/** @param {string} app @param {string} revision */
async function writeApp(app, revision) {
  for (const path of [executable, installer]) {
    await mkdir(join(app, dirname(path)), { recursive: true });
    await writeFile(join(app, path), revision, { mode: 0o755 });
  }
}

/** @param {string[]} args @param {boolean} nested */
function checkRequirements(args, nested) {
  assert.ok(args.includes("--verify") && args.includes("--strict"));
  const requirement = args.find((arg) => arg.startsWith("-R="));
  assert.ok(requirement !== undefined);
  assert.ok(requirement.includes("anchor apple generic"));
  assert.ok(requirement.includes("certificate 1[field.1.2.840.113635.100.6.2.6] exists"));
  assert.ok(requirement.includes("certificate leaf[field.1.2.840.113635.100.6.1.13] exists"));
  assert.ok(requirement.includes('certificate leaf[subject.OU] = "GM4Q87JJ47"'));
  if (nested) {
    assert.ok(requirement.includes(`identifier "${HELPER_BUNDLE_ID}.install"`));
  } else {
    assert.ok(args.includes("--deep"));
    assert.ok(requirement.includes(`identifier "${HELPER_BUNDLE_ID}"`));
    assert.ok(requirement.includes(`cdhash H"${release.cdhash}"`));
  }
}

/** @param {string} home @param {string} [stderr] @param {string | number} [code] @param {string} [message] @param {string} [signal] */
function commandFailure(home, stderr, code, message, signal) {
  const detail =
    message ??
    `Command failed: /usr/bin/curl -q --output ${join(home, ".release-999999-AbCdEf", "MacuseHelper-arm64.zip")} https://example.invalid\n${stderr ?? ""}`;
  return Object.assign(new Error(detail), {
    ...(stderr === undefined ? {} : { stderr }),
    ...(code === undefined ? {} : { code }),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** @param {import("node:test").TestContext} t @param {{corrupt?:boolean, revision?:string, invalidInstaller?:boolean, loseRace?:boolean, cancelAt?:string, failAt?:string | undefined, failStderr?:string | undefined, failCode?:string | number | undefined, failSignal?:string | undefined, failMessage?:string | undefined}} [options] */
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "macuse-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "helper home");
  const app = join(home, appName);
  const manifest = join(dir, "helper-release.json");
  const { installReleasedHelper } = await loadRelease(dir);
  await writeFile(manifest, JSON.stringify(release));
  /** @type {string[]} */
  const events = [];
  const cancel = new AbortController();
  /** @param {string} event @param {AbortSignal | undefined} signal */
  function started(event, signal) {
    events.push(event);
    if (options.cancelAt === event) {
      cancel.abort();
      if (event === "install") {
        assert.equal(signal, undefined);
        return;
      }
      assert.ok(signal?.aborted === true);
      signal.throwIfAborted();
    }
  }
  /** @param {string} event */
  function maybeFail(event) {
    if (options.failAt !== event) {
      return;
    }
    throw commandFailure(
      home,
      options.failStderr,
      options.failCode,
      options.failMessage,
      options.failSignal,
    );
  }
  const payload = options.corrupt === true ? "damaged" : archive;
  t.mock.method(
    platform,
    "run",
    async (
      /** @type {string} */ file,
      /** @type {string[]} */ args,
      /** @type {{signal?:AbortSignal} | undefined} */ config,
    ) => {
      const target = args.at(-1);
      const signal = config?.signal;
      assert.ok(target !== undefined);
      if (file === "/usr/bin/curl") {
        assert.equal(args[0], "-q");
        assert.ok(Number(args[args.indexOf("--max-time") + 1]) > 0);
        assert.equal(args[args.indexOf("--max-filesize") + 1], "52428800");
        assert.ok(args.includes("--fail") && args.includes("--location"));
        assert.equal(args[args.indexOf("--proto") + 1], "=https");
        assert.equal(
          target,
          `https://github.com/fitchmultz/macuse/releases/download/${release.tag}/MacuseHelper-arm64.zip`,
        );
        const zip = args[args.indexOf("--output") + 1];
        assert.ok(zip !== undefined);
        await writeFile(zip, payload);
        started("download", signal);
        maybeFail("download");
      } else if (file === "/usr/bin/ditto") {
        started("extract", signal);
        assert.deepEqual(args, ["-x", "-k", join(target, "MacuseHelper-arm64.zip"), target]);
        maybeFail("extract");
        await writeApp(join(target, appName), options.revision ?? release.cdhash);
      } else if (file === "/usr/bin/codesign") {
        const nested = target.endsWith(installer);
        const installed = target === app || target === join(app, installer);
        const location = installed ? "installed" : "staged";
        started(`${location} ${nested ? "installer" : "app"}`, signal);
        checkRequirements(args, nested);
        maybeFail(`${location} ${nested ? "installer" : "app"}`);
        if (nested && options.invalidInstaller === true) {
          throw new Error("Installer signature rejected");
        }
        if (!nested) {
          await Promise.resolve();
          assert.equal(
            events.at(-1),
            `${location} installer`,
            "Both signature checks must start before either finishes",
          );
          if ((await readFile(join(target, executable), "utf8")) !== release.cdhash) {
            throw new Error("CDHash mismatch");
          }
        }
      } else {
        started("install", signal);
        maybeFail("install");
        const [staged] = args;
        assert.ok(staged !== undefined);
        assert.equal(file, join(staged, installer));
        assert.deepEqual(args, [staged, app, release.sha256, "--replace"]);
        if (options.loseRace !== true) {
          await cp(staged, app, { recursive: true });
        }
      }
    },
  );
  return {
    app,
    home,
    manifest,
    events,
    install: () =>
      installReleasedHelper(home, options.cancelAt === undefined ? undefined : cancel.signal),
  };
}

nodeTest(
  "cancellation stops download, extraction and verification and clears staging",
  async (t) => {
    for (const cancelAt of [
      "download",
      "extract",
      "staged app",
      "staged installer",
      "installed app",
      "installed installer",
    ]) {
      await t.test(cancelAt, async (s) => {
        const { home, events, install } = await fixture(s, { cancelAt });
        await assert.rejects(install(), { name: "AbortError" });
        assert.ok(events.includes(cancelAt));
        assert.equal(runningChecks, 0);
        const installed = cancelAt.startsWith("installed");
        assert.deepEqual(await readdir(home), installed ? [appName] : []);
        assert.equal(events.includes("install"), installed);
      });
    }
  },
);

nodeTest("cancellation during atomic install waits for publication before returning", async (t) => {
  const { app, home, events, install } = await fixture(t, { cancelAt: "install" });
  await assert.rejects(install(), { name: "AbortError" });
  assert.equal(events.at(-1), "install");
  assert.equal(await readFile(join(app, executable), "utf8"), release.cdhash);
  assert.deepEqual(await readdir(home), [appName]);
});

nodeTest("cancelling verification of an existing app never starts a replacement", async (t) => {
  const { app, events, home, install } = await fixture(t, { cancelAt: "installed installer" });
  await writeApp(app, release.cdhash);
  await assert.rejects(install(), { name: "AbortError" });
  assert.deepEqual(events, ["installed app", "installed installer"]);
  assert.deepEqual(await readdir(home), [appName]);
});

nodeTest(
  "verify the download before running the installer, then reuse the verified app offline",
  async (t) => {
    const { app, home, events, install } = await fixture(t);
    const result = {
      appPath: app,
      bundleId: HELPER_BUNDLE_ID,
      signingMode: "release",
      buildTag: release.sha256,
    };
    assert.deepEqual(await install(), result);
    assert.deepEqual(events, [
      "download",
      "extract",
      "staged app",
      "staged installer",
      "install",
      "installed app",
      "installed installer",
    ]);
    assert.deepEqual(await readdir(home), [appName]);
    events.length = 0;
    assert.deepEqual(await install(), result);
    assert.deepEqual(events, []);
  },
);

nodeTest(
  "replace a mismatched installed app and verify the winner at the stable path",
  async (t) => {
    const { app, events, install } = await fixture(t);
    await writeApp(app, "previous");
    await install();
    assert.equal(await readFile(join(app, executable), "utf8"), release.cdhash);
    assert.deepEqual(events.slice(0, 3), ["installed app", "installed installer", "download"]);
    assert.deepEqual(events.slice(-3), ["install", "installed app", "installed installer"]);
  },
);

nodeTest("reject damaged bytes before extraction and preserve the previous app", async (t) => {
  const { app, home, events, install } = await fixture(t, { corrupt: true });
  await writeApp(app, "previous");
  await assert.rejects(install(), /SHA-256/u);
  assert.deepEqual(events, ["installed app", "installed installer", "download"]);
  assert.equal(await readFile(join(app, executable), "utf8"), "previous");
  assert.deepEqual(await readdir(home), [appName]);
});

nodeTest("reject a different app even when the archive hash matches", async (t) => {
  const { home, events, install } = await fixture(t, { revision: "other" });
  await assert.rejects(install(), /CDHash mismatch/u);
  assert.deepEqual(events, ["download", "extract", "staged app", "staged installer"]);
  assert.deepEqual(await readdir(home), []);
});

nodeTest("do not execute an installer that fails its own signature check", async (t) => {
  const { app, home, events, install } = await fixture(t, { invalidInstaller: true });
  await writeApp(app, "previous");
  await assert.rejects(install(), /Installer signature rejected/u);
  assert.equal(events.at(-1), "staged installer");
  assert.equal(await readFile(join(app, executable), "utf8"), "previous");
  assert.deepEqual(await readdir(home), [appName]);
});

nodeTest("never return a stale winner even if the installer succeeded", async (t) => {
  const { app, home, events, install } = await fixture(t, { loseRace: true });
  await writeApp(app, "previous");
  await assert.rejects(install(), /CDHash mismatch/u);
  assert.deepEqual(events.slice(-3), ["install", "installed app", "installed installer"]);
  assert.deepEqual(await readdir(home), [appName]);
});

nodeTest("reject malformed pins before invoking platform tools", async (t) => {
  const { manifest, events, install } = await fixture(t);
  await writeFile(manifest, "{");
  await assert.rejects(install(), (error) => {
    assert.ok(error instanceof Error && error.cause instanceof SyntaxError);
    assert.match(error.message, /Invalid Macuse Helper release manifest/u);
    return true;
  });
  for (const invalid of [{ tag: "helper-../main" }, { sha256: "" }, { cdhash: '" or always' }]) {
    await writeFile(manifest, JSON.stringify({ ...release, ...invalid }));
    await assert.rejects(install(), /Invalid Macuse Helper release manifest/u);
  }
  await assert.rejects(verify("unused", '" or always'), /Invalid Macuse Helper CDHash/u);
  assert.deepEqual(events, []);
});

nodeTest(
  "report clean operation failures with trimmed stderr and no raw argv or stage paths",
  async (t) => {
    const cases = [
      [
        "download",
        "Macuse Helper download failed: curl: (22) not found",
        "  curl: (22) not found \n",
      ],
      [
        "staged app",
        "Macuse Helper signature verification failed: codesign: invalid signature",
        "\n codesign: invalid signature \n",
      ],
      [
        "install",
        "Macuse Helper installation failed: helper-install: denied",
        "helper-install: denied\n",
      ],
    ];
    for (const [failAt, expected, stderr] of cases) {
      await t.test(failAt, async (s) => {
        const { install } = await fixture(s, { failAt, failStderr: stderr });
        await assert.rejects(install(), (error) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, expected);
          assert.equal(error.message.includes(".release-"), false);
          assert.equal(error.message.includes("/usr/bin/"), false);
          assert.ok(error.cause instanceof Error);
          assert.ok("stderr" in error.cause && error.cause.stderr === stderr);
          return true;
        });
      });
    }
    await t.test("stage paths are scrubbed and execFile argv is never dumped", async (s) => {
      const dir = await mkdtemp(join(tmpdir(), "mu-stage-"));
      s.after(() => rm(dir, { recursive: true, force: true }));
      const stageDir = join(dir, "helper home", ".release-123-AbCdEf");
      const app = join(stageDir, appName);
      await writeApp(app, release.cdhash);
      const offline = await loadRelease(dir);
      s.mock.method(
        platform,
        "run",
        async (
          /** @type {string} */ _file,
          /** @type {string[]} */ _args,
          /** @type {{signal?:AbortSignal} | undefined} */ _config,
        ) => {
          throw Object.assign(new Error(`Command failed: /usr/bin/codesign ${app}`), {
            stderr: `codesign: failed for ${app}\n`,
          });
        },
      );
      await assert.rejects(offline.verify(app, release.cdhash, undefined, stageDir), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          "Macuse Helper signature verification failed: codesign: failed for <stage>/MacuseHelper.app",
        );
        assert.equal(error.message.includes(".release-"), false);
        assert.ok(error.cause instanceof Error);
        assert.ok(
          "stderr" in error.cause && error.cause.stderr === `codesign: failed for ${app}\n`,
        );
        return true;
      });
    });
    await t.test("argv-bearing execFile failures fall back to the error code", async (s) => {
      const { install } = await fixture(s, { failAt: "download", failCode: "ENOENT" });
      await assert.rejects(install(), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Macuse Helper download failed: ENOENT");
        assert.equal(error.message.includes(".release-"), false);
        assert.equal(error.message.includes("/usr/bin/curl"), false);
        return true;
      });
    });
    await t.test("numeric exit codes and signals are preserved when stderr is empty", async (s) => {
      for (const [options, expected] of /** @type {const} */ ([
        [{ failAt: "download", failStderr: "  \n", failCode: 22 }, "exit code 22"],
        [{ failAt: "download", failStderr: "", failSignal: "SIGKILL" }, "signal SIGKILL"],
      ])) {
        const { install } = await fixture(s, options);
        await assert.rejects(install(), (error) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, `Macuse Helper download failed: ${expected}`);
          assert.equal(error.message.includes(".release-"), false);
          assert.equal(error.message.includes("/usr/bin/curl"), false);
          return true;
        });
      }
    });
  },
);

nodeTest(
  "a failed codesign aborts and joins its sibling before returning the first error",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mu-codesign-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const app = join(dir, appName);
    await writeApp(app, release.cdhash);
    const offline = await loadRelease(dir);
    const failure = new Error("invalid installer");
    let joined = false;
    t.mock.method(
      platform,
      "run",
      async (/** @type {Parameters<typeof run>} */ ...[, args, options]) => {
        if (args.at(-1)?.endsWith(installer) === true) {
          throw failure;
        }
        const signal = options?.signal;
        assert.ok(signal);
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
        await readFile(join(app, executable));
        joined = true;
        signal.throwIfAborted();
      },
    );
    await assert.rejects(offline.verify(app, release.cdhash), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Macuse Helper signature verification failed: invalid installer");
      assert.equal(error.cause, failure);
      return true;
    });
    assert.equal(joined, true);
    assert.equal(runningChecks, 0);
  },
);

nodeTest("parallel codesign checks are cached until a sealed file changes", async (t) => {
  const { app, events, install } = await fixture(t);
  const plist = join(app, "Contents", "Info.plist");
  await writeApp(app, release.cdhash);
  await writeFile(plist, "<plist>v1</plist>");
  for (const change of [
    () => writeFile(plist, "<plist>different size</plist>"),
    () => utimes(join(app, executable), 1000, 1000),
    () => writeFile(join(app, installer), "new installer content"),
  ]) {
    await install();
    assert.deepEqual(events, ["installed app", "installed installer"]);
    events.length = 0;
    await install();
    assert.deepEqual(events, []);
    await change();
  }
  await install();
  assert.deepEqual(events, ["installed app", "installed installer"]);
});

nodeTest(
  "verificationKey invalidates on permission mode change and rejects a root directory swap",
  async (t) => {
    const { app, events, install } = await fixture(t);
    const plist = join(app, "Contents", "Info.plist");
    await writeApp(app, release.cdhash);
    await writeFile(plist, "<plist>v1</plist>", { mode: 0o644 });
    await install();
    assert.deepEqual(events, ["installed app", "installed installer"]);
    events.length = 0;

    // Changing only mode bits must invalidate the cached verification key.
    await chmod(plist, 0o600);
    await install();
    assert.deepEqual(events, ["installed app", "installed installer"]);
  },
);

nodeTest(
  "verifying a staged app never evicts the cached installed-app verification key",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mu-stage-cache-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const installedApp = join(dir, "installed", appName);
    const stageDir = join(dir, ".release-ephemeral");
    const stagedApp = join(stageDir, appName);
    await writeApp(installedApp, release.cdhash);
    await writeApp(stagedApp, release.cdhash);
    const offline = await loadRelease(dir);
    /** @type {string[]} */
    const verified = [];
    t.mock.method(
      platform,
      "run",
      async (/** @type {string} */ file, /** @type {string[]} */ args) => {
        assert.equal(file, "/usr/bin/codesign");
        verified.push(args.at(-1) ?? "");
      },
    );
    await offline.verify(installedApp, release.cdhash);
    assert.equal(verified.length, 2);
    verified.length = 0;

    // Verify staged app (stageDir !== undefined); installed cache entry must survive.
    await offline.verify(stagedApp, release.cdhash, undefined, stageDir);
    assert.equal(verified.length, 2);
    verified.length = 0;

    // Re-verifying the installed app must still hit cache (0 codesign invocations).
    await offline.verify(installedApp, release.cdhash);
    assert.deepEqual(verified, []);

    // Re-verifying the staged app is not cached either (runs codesign again).
    await offline.verify(stagedApp, release.cdhash, undefined, stageDir);
    assert.equal(verified.length, 2);
  },
);

nodeTest(
  "operationError scrubs both symlinked stageDir and its canonical realpath without partial prefixes",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mu-scrub-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const realParent = join(dir, "real-root");
    const linkParent = join(dir, "link-root");
    await mkdir(realParent, { recursive: true });
    await symlink(realParent, linkParent, "dir");
    const stageDir = join(linkParent, ".release-456");
    const app = join(stageDir, appName);
    await writeApp(app, release.cdhash);
    const canonicalStage = await realpath(stageDir);
    assert.notEqual(canonicalStage, stageDir);
    const offline = await loadRelease(dir);
    t.mock.method(platform, "run", async () => {
      throw Object.assign(new Error("Command failed: codesign"), {
        stderr: `failed at ${canonicalStage}/MacuseHelper.app and ${stageDir}/MacuseHelper.app\n`,
      });
    });
    await assert.rejects(offline.verify(app, release.cdhash, undefined, stageDir), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "Macuse Helper signature verification failed: failed at <stage>/MacuseHelper.app and <stage>/MacuseHelper.app",
      );
      assert.equal(error.message.includes(".release-456"), false);
      return true;
    });
  },
);

nodeTest(
  "concurrent installReleasedHelper calls coalesce per resolved baseDir with per-waiter abort",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mu-coalesce-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const home = join(dir, "helper home");
    const app = join(home, appName);
    await writeFile(join(dir, "helper-release.json"), JSON.stringify(release));
    const offline = await loadRelease(dir);

    /** @type {PromiseWithResolvers<void>} */
    const downloadStarted = Promise.withResolvers();
    /** @type {PromiseWithResolvers<void>} */
    const releaseDownload = Promise.withResolvers();
    let downloads = 0;
    t.mock.method(
      platform,
      "run",
      async (
        /** @type {string} */ file,
        /** @type {string[]} */ args,
        /** @type {{signal?:AbortSignal} | undefined} */ config,
      ) => {
        const target = args.at(-1);
        assert.ok(target !== undefined);
        if (file === "/usr/bin/curl") {
          downloads += 1;
          const zip = args[args.indexOf("--output") + 1];
          assert.ok(zip !== undefined);
          await writeFile(zip, archive);
          downloadStarted.resolve();
          await releaseDownload.promise;
          config?.signal?.throwIfAborted();
        } else if (file === "/usr/bin/ditto") {
          await writeApp(join(target, appName), release.cdhash);
        } else if (file !== "/usr/bin/codesign") {
          const [staged] = args;
          assert.ok(staged !== undefined);
          await cp(staged, app, { recursive: true });
        }
      },
    );

    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = offline.installReleasedHelper(home, firstController.signal);
    const second = offline.installReleasedHelper(join(home, "."), secondController.signal);
    await downloadStarted.promise;
    assert.equal(downloads, 1);

    // Aborting the first waiter rejects only it; the shared install continues for the second waiter.
    firstController.abort();
    await assert.rejects(first, { name: "AbortError" });
    releaseDownload.resolve();
    const result = await second;
    assert.equal(downloads, 1);
    assert.equal(result.appPath, app);
    assert.equal(await readFile(join(app, executable), "utf8"), release.cdhash);
  },
);

nodeTest("verificationKey rejects a root directory swap detected after scanning", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mu-swap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, appName);
  const replacement = join(dir, "replacement.app");
  const backup = join(dir, "backup.app");
  await writeApp(app, release.cdhash);
  await writeApp(replacement, release.cdhash);
  for (const file of ["helper-release.mjs", "guards.mjs"]) {
    await copyFile(new URL(`../../lib/${file}`, import.meta.url), join(dir, file));
  }
  const moduleUrl = pathToFileURL(join(dir, "helper-release.mjs")).href;
  const swapHookUrl = `data:text/javascript,${encodeURIComponent(
    `import * as fsPromises from "node:fs/promises";
     export * from "node:fs/promises";
     export async function readdir(path, options) {
       const entries = await fsPromises.readdir(path, options);
       if (path === globalThis.__macuseSwapTarget) {
         globalThis.__macuseSwapTarget = undefined;
         await fsPromises.rename(path, globalThis.__macuseSwapBackup);
         await fsPromises.rename(globalThis.__macuseSwapReplacement, path);
       }
       return entries;
     }`,
  )}`;
  Object.assign(globalThis, {
    __macuseSwapTarget: app,
    __macuseSwapBackup: backup,
    __macuseSwapReplacement: replacement,
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "__macuseSwapTarget");
    Reflect.deleteProperty(globalThis, "__macuseSwapBackup");
    Reflect.deleteProperty(globalThis, "__macuseSwapReplacement");
  });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL?.endsWith("/helper-release.mjs") === true &&
        specifier === "node:fs/promises"
      ) {
        return { url: swapHookUrl, shortCircuit: true };
      }
      if (
        context.parentURL?.endsWith("/helper-release.mjs") === true &&
        specifier === "node:child_process"
      ) {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  /** @returns {Promise<typeof import("../../lib/helper-release.mjs")>} */
  const load = () => import(moduleUrl);
  const mod = await load().finally(() => hooks.deregister());
  await assert.rejects(
    mod.verify(app, release.cdhash),
    /App directory changed during verification/u,
  );
});
