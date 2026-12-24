import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { HELPER_BUNDLE_ID } from "./helper-release.mjs";

const execute = promisify(execFile);
const executable = "MacuseHelper";
const appName = `${executable}.app`;
const frameworks = [
  "AppKit",
  "ApplicationServices",
  "Carbon",
  "CoreGraphics",
  "ScreenCaptureKit",
  "Vision",
  "CoreImage",
  "OSAKit",
  "UniformTypeIdentifiers",
];
/** @param {string} buildTag */
const plist = (buildTag) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${HELPER_BUNDLE_ID}</string>
<key>CFBundleName</key><string>Macuse Helper</string>
<key>CFBundleExecutable</key><string>${executable}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1.0</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MacuseBuildTag</key><string>${buildTag}</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Macuse Helper captures window and display screenshots and runs Vision OCR when requested by your automation client.</string>
<key>NSAppleEventsUsageDescription</key><string>Macuse Helper reads browser tabs and navigates the specific browser window requested by your automation client.</string>
</dict></plist>`;
const entitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.automation.apple-events</key><true/>
</dict></plist>`;

const swiftCompiler = ["swiftc", "-warnings-as-errors", "-target", "arm64-apple-macosx14.0"];
export const helperSwiftArgs = Object.freeze([
  ...swiftCompiler,
  "-parse-as-library",
  "-swift-version",
  "5",
  "-enable-upcoming-feature",
  "IsolatedDefaultValues",
]);
const bridgeHeader = "ApplicationName.h";

export async function helperInputs() {
  const src = fileURLToPath(new URL("../native/", import.meta.url));
  const names = (await readdir(src)).filter((name) => name.endsWith(".swift")).sort();
  names.push(bridgeHeader);
  const sources = await Promise.all(
    names.map(async (name) => ({ name, data: await readFile(join(src, name)) })),
  );
  const installer = await readFile(new URL("./helper-install.swift", import.meta.url));
  // Bind the release to the exact native sources, installer and build recipe.
  const hash = createHash("sha256")
    .update(HELPER_BUNDLE_ID)
    .update(await readFile(new URL(import.meta.url)));
  for (const { name, data } of [...sources, { name: "helper-install.swift", data: installer }]) {
    hash.update(name).update("\0").update(createHash("sha256").update(data).digest());
  }
  return { sources, installer, digest: hash.digest("hex") };
}

/** @param {string} path @param {string} identity @param {string} id @param {string[]} [options] */
async function sign(path, identity, id, options = []) {
  await execute("/usr/bin/codesign", [
    "--force",
    "--sign",
    identity,
    ...(identity === "-" ? [] : ["--options", "runtime", "--timestamp"]),
    "--identifier",
    id,
    ...options,
    path,
  ]);
}

/** @param {string} appPath @returns {Promise<boolean>} */
async function ready(appPath) {
  return (
    (await stat(join(appPath, "Contents", "MacOS", executable)).catch(() => null))?.isFile() ===
    true
  );
}

/**
 * @param {string} root
 * @param {string} buildHash
 * @param {Awaited<ReturnType<typeof helperInputs>>} inputs
 * @param {string} identity
 */
async function buildHelper(root, buildHash, { sources, installer }, identity) {
  const dir = join(root, buildHash);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, ".build-")),
    app = join(stage, appName),
    bin = join(app, "Contents", "MacOS");
  try {
    await mkdir(bin, { recursive: true });
    await writeFile(join(app, "Contents", "Info.plist"), plist(buildHash));
    const files = await Promise.all(
      sources.map(async ({ name, data }) => {
        const path = join(stage, name);
        await writeFile(path, data);
        return path;
      }),
    );
    const entitlementsPath = join(stage, "Entitlements.plist");
    await writeFile(entitlementsPath, entitlements);
    await execute("/usr/bin/xcrun", [
      ...helperSwiftArgs,
      "-O",
      "-whole-module-optimization",
      "-import-objc-header",
      join(stage, bridgeHeader),
      ...frameworks.flatMap((f) => ["-framework", f]),
      ...files.filter((path) => path.endsWith(".swift")),
      "-o",
      join(bin, executable),
    ]);
    const installerSource = join(stage, "helper-install.swift");
    const helpers = join(app, "Contents", "Helpers");
    await mkdir(helpers);
    const installerPath = join(helpers, "helper-install");
    await writeFile(installerSource, installer);
    await execute("/usr/bin/xcrun", [
      ...swiftCompiler,
      "-swift-version",
      "6",
      installerSource,
      "-o",
      installerPath,
    ]);
    await sign(installerPath, identity, `${HELPER_BUNDLE_ID}.install`);
    await sign(app, identity, HELPER_BUNDLE_ID, ["--entitlements", entitlementsPath]);
    await Promise.all([...files, installerSource, entitlementsPath].map((path) => rm(path)));
    try {
      await rename(stage, dir);
    } catch (error) {
      if (!(await ready(join(dir, appName)))) {
        throw error;
      }
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/** @param {string} baseDir @param {string} identity */
export async function buildFromSource(baseDir, identity) {
  const inputs = await helperInputs();
  const root = join(baseDir, "bundles");
  const buildHash = createHash("sha256").update(inputs.digest).update(identity).digest("hex");
  const cachedAppPath = join(root, buildHash, appName);
  if (!(await ready(cachedAppPath))) {
    await buildHelper(root, buildHash, inputs, identity);
  }
  const appPath = join(baseDir, appName);
  await execute(join(cachedAppPath, "Contents", "Helpers", "helper-install"), [
    cachedAppPath,
    appPath,
    buildHash,
  ]);
  return { appPath, digest: inputs.digest, buildHash };
}
