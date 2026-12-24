import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { helperInputs } from "../../lib/helper-build.mjs";
import { releaseManifest } from "../../lib/helper-release.mjs";
import { parseValidationArgs } from "../validate-macuse.mjs";
import { checkStdio } from "./helper-stdio.mjs";

const execute = promisify(execFile);
const appName = "MacuseHelper.app";
const executable = join("Contents", "MacOS", "MacuseHelper");
const bundleId = "com.fitchmultz.macuse.helper";

nodeTest("the pinned helper release matches the native sources and build recipe", async () => {
  const { digest } = await helperInputs();
  assert.equal(
    (await releaseManifest()).tag,
    `helper-${digest}`,
    "Build and notarize the changed helper before shipping: docs/reference/releasing.md",
  );
});

/** @param {string} root */
async function cachedHashes(root) {
  const names = await readdir(join(root, "bundles"));
  for (const name of names) {
    assert.match(name, /^[a-f0-9]{64}$/u);
    assert.ok((await lstat(join(root, "bundles", name, appName))).isDirectory());
  }
  return names;
}

nodeTest(
  "builds stay cached and replace one signed helper at a stable path",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-helper-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const lib = join(dir, "lib");
    const native = join(dir, "native");
    const source = join(native, "Main.swift");
    const root = join(dir, "helper home");
    const appPath = join(root, appName);
    await cp(new URL("../../lib/", import.meta.url), lib, { recursive: true });
    /** @returns {Promise<typeof import("../../lib/helper-build.mjs")>} */
    const loadBuild = () => import(pathToFileURL(join(lib, "helper-build.mjs")).href);
    const { helperInputs: fixtureInputs } = await loadBuild();
    await mkdir(native);

    // Changing only the imported header must invalidate the cached binary.
    await writeFile(
      source,
      "@main struct Main { static func main() { print(MACUSE_REVISION) } }\n",
    );
    /** @param {number} revision */
    const writeRevision = (revision) =>
      writeFile(join(native, "ApplicationName.h"), `#define MACUSE_REVISION ${revision}\n`);
    const ensure = async () => {
      const { stdout } = await execute(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          "const { ensureHelperBundle } = await import(process.argv[1]); console.log(JSON.stringify(await ensureHelperBundle()));",
          pathToFileURL(join(lib, "helper-bundle.mjs")).href,
        ],
        { env: { ...process.env, MACUSE_HELPER_DIR: root, MACUSE_HELPER_SIGN_IDENTITY: "-" } },
      );
      const parsed = /** @type {unknown} */ (JSON.parse(stdout));
      assert.ok(
        typeof parsed === "object" &&
          parsed !== null &&
          "appPath" in parsed &&
          "bundleId" in parsed &&
          "signingMode" in parsed &&
          "buildTag" in parsed &&
          parsed.appPath === appPath &&
          parsed.bundleId === bundleId &&
          parsed.signingMode === "configured" &&
          typeof parsed.buildTag === "string" &&
          /^[a-f0-9]{64}$/u.test(parsed.buildTag),
      );
      const { stdout: stamp } = await execute("/usr/bin/xattr", [
        "-p",
        "com.fitchmultz.macuse.build-hash",
        appPath,
      ]);
      assert.equal(parsed.buildTag, stamp.trim(), "Source build tag must match the daemon hello");
      const { digest } = await fixtureInputs();
      await execute("/usr/bin/codesign", [
        "--verify",
        "--strict",
        `-R=info[MacuseSourceDigest] = "${digest}" and !(info[MacuseBuildTag] exists)`,
        appPath,
      ]);
      const installed = await lstat(appPath);
      assert.ok(installed.isDirectory(), "The launch path must be a real app directory");
      return installed.ino;
    };
    const verify = () => execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);

    await writeRevision(1);
    const firstInode = await ensure();
    const [firstHash, ...otherHashes] = await cachedHashes(root);
    assert.ok(firstHash !== undefined && otherHashes.length === 0);
    const firstBuild = join(root, "bundles", firstHash, appName);
    const cachedInode = (await lstat(firstBuild)).ino;
    assert.notEqual(firstInode, cachedInode);
    const { stdout: lsui } = await execute("/usr/bin/plutil", [
      "-extract",
      "LSUIElement",
      "raw",
      "-o",
      "-",
      join(appPath, "Contents", "Info.plist"),
    ]);
    assert.equal(lsui.trim(), "true", "MacuseHelper.app must declare LSUIElement = true");
    const { stdout: description } = await execute("/usr/bin/plutil", [
      "-extract",
      "NSScreenCaptureUsageDescription",
      "raw",
      "-o",
      "-",
      join(appPath, "Contents", "Info.plist"),
    ]);
    assert.match(description, /screenshots.*Vision OCR/u);
    const { stdout: automationDescription } = await execute("/usr/bin/plutil", [
      "-extract",
      "NSAppleEventsUsageDescription",
      "raw",
      "-o",
      "-",
      join(appPath, "Contents", "Info.plist"),
    ]);
    assert.match(
      automationDescription,
      /reads browser tabs and navigates the specific browser window/u,
    );
    const { stdout: entitlements } = await execute("/usr/bin/codesign", [
      "--display",
      "--entitlements",
      "-",
      "--xml",
      appPath,
    ]);
    assert.match(
      entitlements,
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/u,
    );
    await verify();

    await writeRevision(2);
    const secondInode = await ensure();
    assert.notEqual(secondInode, firstInode);
    const hashes = await cachedHashes(root);
    const secondHash = hashes.find((hash) => hash !== firstHash);
    assert.ok(hashes.length === 2 && hashes.includes(firstHash) && secondHash !== undefined);
    const secondBuild = join(root, "bundles", secondHash, appName);
    const installedBinary = await readFile(join(appPath, executable));
    assert.deepEqual(installedBinary, await readFile(join(secondBuild, executable)));
    assert.notDeepEqual(installedBinary, await readFile(join(firstBuild, executable)));
    await verify();

    assert.deepEqual(await Promise.all([ensure(), ensure()]), [secondInode, secondInode]);
    await writeRevision(1);
    await ensure();
    assert.deepEqual(
      await readFile(join(appPath, executable)),
      await readFile(join(firstBuild, executable)),
    );
    assert.equal((await lstat(firstBuild)).ino, cachedInode);
  },
);

nodeTest(
  "optimized MacuseHelper satisfies symbol and stdio contracts",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "macuse-helper-symbols-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { stdout } = await execute(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        "const { ensureHelperBundle } = await import(process.argv[1]); console.log(JSON.stringify(await ensureHelperBundle()));",
        new URL("../../lib/helper-bundle.mjs", import.meta.url).href,
      ],
      { env: { ...process.env, MACUSE_HELPER_DIR: root, MACUSE_HELPER_SIGN_IDENTITY: "-" } },
    );
    const built = /** @type {unknown} */ (JSON.parse(stdout));
    assert.ok(
      typeof built === "object" &&
        built !== null &&
        "appPath" in built &&
        typeof built.appPath === "string" &&
        "bundleId" in built &&
        built.bundleId === bundleId,
    );
    const binary = join(built.appPath, executable);
    await t.test("validates observeOptions and targetless settleMs before dispatch", () =>
      checkStdio(binary),
    );
    await t.test("links no cursor-warp or event-tap APIs", async () => {
      const { stdout: undefinedSymbols } = await execute("/usr/bin/nm", ["-u", binary]);
      const forbidden = [
        "CGWarpMouseCursorPosition",
        "CGDisplayMoveCursorToPoint",
        "CGAssociateMouseAndMouseCursorPosition",
        "CGEventTapCreate",
        "CGEventTapCreateForPid",
        "CGEventTapCreateForPSN",
        "CGEventTapEnable",
      ];
      for (const symbol of forbidden) {
        assert.doesNotMatch(
          undefinedSymbols,
          new RegExp(`_${symbol}\\b`, "u"),
          `MacuseHelper must not link forbidden API ${symbol}`,
        );
      }
    });
  },
);

nodeTest("live fixture capture requires an explicit opt-in", () => {
  assert.equal(parseValidationArgs(["live-fixture"]).withCapture, false);
  assert.equal(parseValidationArgs(["live-fixture", "--skip-capture"]).withCapture, false);
  assert.equal(parseValidationArgs(["live-fixture", "--with-capture"]).withCapture, true);
  assert.throws(() => parseValidationArgs(["live-fixture", "--with-capture", "--skip-capture"]));
  assert.throws(() => parseValidationArgs(["quick", "--with-capture"]));
});
