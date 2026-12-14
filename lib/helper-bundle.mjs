import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { Socket, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/** @typedef {import('./helper-bundle.mjs').HelperSession} HelperSession */
const execute = promisify(execFile);
const executable = "MacuseHelper";
const appName = `${executable}.app`;
export const HELPER_BUNDLE_ID = "com.fitchmultz.macuse.helper";
const frameworks = [
  "AppKit",
  "ApplicationServices",
  "Carbon",
  "CoreGraphics",
  "ScreenCaptureKit",
  "Vision",
  "CoreImage",
  "UniformTypeIdentifiers",
];
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${HELPER_BUNDLE_ID}</string>
<key>CFBundleName</key><string>Macuse Helper</string>
<key>CFBundleExecutable</key><string>${executable}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1.0</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Macuse Helper captures window and display screenshots and runs Vision OCR when requested by your automation client.</string>
<key>NSAppleEventsUsageDescription</key><string>Macuse Helper reads browser tabs and navigates the specific browser window requested by your automation client.</string>
</dict></plist>`;
const entitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.automation.apple-events</key><true/>
</dict></plist>`;

/** @returns {{identity:string, mode:string}} */
function signingIdentity() {
  const override = process.env.MACUSE_HELPER_SIGN_IDENTITY?.trim();
  if (override !== undefined && override !== "") {
    return { identity: override, mode: "configured" };
  }
  const result = spawnSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  const matches =
    result.status === 0
      ? [
          ...result.stdout.matchAll(
            /^\s*\d+\)\s+([A-F0-9]{40})\s+"(Developer ID Application|Apple Development):/gmu,
          ),
        ]
      : [];
  for (const type of ["Developer ID Application", "Apple Development"]) {
    const hash = matches.find((v) => v[2] === type)?.[1];
    if (hash !== undefined) {
      return { identity: hash, mode: type };
    }
  }
  return { identity: "-", mode: "adhoc" };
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
 * @param {string} dir
 * @param {{sources: {name: string, data: Buffer}[], installer: Buffer, identity: string, target: string}} build
 */
async function buildHelper(root, dir, { sources, installer, identity, target }) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, ".build-")),
    app = join(stage, appName),
    bin = join(app, "Contents", "MacOS");
  try {
    await mkdir(bin, { recursive: true });
    await writeFile(join(app, "Contents", "Info.plist"), plist);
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
      "swiftc",
      "-O",
      "-parse-as-library",
      "-target",
      target,
      ...frameworks.flatMap((f) => ["-framework", f]),
      ...files,
      "-o",
      join(bin, executable),
    ]);
    await execute("/usr/bin/codesign", [
      "--force",
      "--sign",
      identity,
      ...(identity === "-" ? [] : ["--options", "runtime"]),
      "--entitlements",
      entitlementsPath,
      "--identifier",
      HELPER_BUNDLE_ID,
      app,
    ]);
    const installerSource = join(stage, "helper-install.swift");
    await writeFile(installerSource, installer);
    await execute("/usr/bin/xcrun", [
      "swiftc",
      "-target",
      target,
      installerSource,
      "-o",
      join(stage, "helper-install"),
    ]);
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

/** @returns {Promise<{appPath:string, bundleId:string, signingMode:string}>} */
export async function ensureHelperBundle() {
  if (process.platform !== "darwin") {
    throw new Error("Native macuse requires macOS.");
  }
  if (process.arch !== "arm64") {
    throw new Error("Native macuse requires Apple Silicon (arm64 Node.js).");
  }
  const baseDir = resolvePath(
    process.env.MACUSE_HELPER_DIR ?? join(homedir(), "Library", "Application Support", "macuse"),
  );
  const root = join(baseDir, "bundles");
  const src = fileURLToPath(new URL("../native/", import.meta.url));
  const names = (await readdir(src))
    .filter((name) => name.endsWith(".swift"))
    .sort((a, b) => a.localeCompare(b, "en"));
  const sources = await Promise.all(
    names.map(async (name) => ({ name, data: await readFile(join(src, name)) })),
  );
  const installer = await readFile(new URL("./helper-install.swift", import.meta.url));
  const signing = signingIdentity();
  const target = "arm64-apple-macosx14.0";
  const hash = createHash("sha256").update(
    JSON.stringify([
      target,
      frameworks,
      plist,
      entitlements,
      signing.identity,
      "-O",
      "-parse-as-library",
    ]),
  );
  for (const { name, data } of [...sources, { name: "helper-install.swift", data: installer }]) {
    hash.update(name).update("\0").update(createHash("sha256").update(data).digest());
  }
  const buildHash = hash.digest("hex");
  const dir = join(root, buildHash);
  const cachedAppPath = join(dir, appName);
  if (!(await ready(cachedAppPath))) {
    await buildHelper(root, dir, { sources, installer, identity: signing.identity, target });
  }
  const appPath = join(baseDir, appName);
  await execute(join(dir, "helper-install"), [cachedAppPath, appPath, buildHash]);
  return { appPath, bundleId: HELPER_BUNDLE_ID, signingMode: signing.mode };
}

/** @param {import('node:child_process').ChildProcess} child @returns {Promise<void>} */
function exited(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  });
}

/** @param {string} app @param {AbortSignal} signal @returns {Promise<HelperSession>} */
async function direct(app, signal) {
  signal.throwIfAborted();
  const child = spawn(join(app, "Contents", "MacOS", executable), ["--stdio"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const ended = exited(child);
  try {
    await once(child, "spawn", { signal });
  } catch (error) {
    child.kill();
    await ended.catch(() => null);
    throw error;
  }
  const dispose = () => {
    child.stdin.destroy();
    child.kill();
  };
  process.once("exit", dispose);
  const setReferenced = (/** @type {boolean} */ active) => {
    if (active) {
      child.ref();
    } else {
      child.unref();
    }
    for (const pipe of [child.stdin, child.stdout]) {
      if (pipe instanceof Socket) {
        if (active) {
          pipe.ref();
        } else {
          pipe.unref();
        }
      }
    }
  };
  return {
    input: child.stdout,
    output: child.stdin,
    transport: "stdio",
    setReferenced,
    close: async () => {
      process.off("exit", dispose);
      child.stdin.end();
      await ended;
    },
  };
}

/** @param {string} app @param {AbortSignal} signal @param {boolean} promptOnFirstUse @returns {Promise<HelperSession>} */
async function launchServices(app, signal, promptOnFirstUse) {
  const tmp = tmpdir();
  const dir = await mkdtemp(join(Buffer.byteLength(tmp) < 70 ? tmp : "/tmp", "mu-"));
  const path = join(dir, "s.sock"),
    server = createServer();
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  process.once("exit", dispose);
  const clean = async () => {
    process.off("exit", dispose);
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const listening = once(server, "listening", { signal });
    server.listen(path);
    await listening;
    await chmod(path, 0o600);
    const controller = new AbortController();
    const startup = AbortSignal.any([signal, AbortSignal.timeout(10_000), controller.signal]);
    const connected = once(server, "connection", { signal: startup });
    const child = spawn(
      "/usr/bin/open",
      [
        "-n",
        "-g",
        "-j",
        "-W",
        "-a",
        app,
        "--args",
        "--socket",
        path,
        ...(promptOnFirstUse ? ["--prompt-on-first-use"] : []),
      ],
      { stdio: "ignore" },
    );
    const ended = exited(child);
    void ended.then(
      () => controller.abort(new Error("LaunchServices exited before connection.")),
      (/** @type {unknown} */ e) => controller.abort(e),
    );
    try {
      const [candidate] = /** @type {unknown[]} */ (await connected);
      if (!(candidate instanceof Socket)) {
        throw new Error("Expected Unix socket connection.");
      }
      const setReferenced = (/** @type {boolean} */ active) => {
        if (active) {
          child.ref();
          candidate.ref();
        } else {
          child.unref();
          candidate.unref();
        }
      };
      server.close();
      await clean();
      return {
        input: candidate,
        output: candidate,
        transport: "socket",
        setReferenced,
        close: async () => {
          candidate.destroy();
          await ended;
        },
      };
    } catch (e) {
      child.kill();
      await ended.catch(() => null);
      throw e;
    }
  } catch (e) {
    server.close();
    await clean();
    throw e;
  }
}

/** @param {string} appPath @param {{stdio?:boolean,signal?:AbortSignal,promptOnFirstUse?:boolean}} [options] @returns {Promise<HelperSession>} */
export async function launchHelperSession(appPath, options = {}) {
  const signal = options.signal ?? new AbortController().signal;
  if (options.stdio !== true) {
    try {
      return await launchServices(appPath, signal, options.promptOnFirstUse === true);
    } catch (error) {
      signal.throwIfAborted();
      try {
        return await direct(appPath, signal);
      } catch (directError) {
        throw new AggregateError([error, directError], "Could not launch Macuse Helper.", {
          cause: directError,
        });
      }
    }
  }
  return direct(appPath, signal);
}
