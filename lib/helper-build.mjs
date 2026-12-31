import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { HELPER_BUNDLE_ID } from "./helper-release.mjs";

const MAX_OUTPUT_CHARS = 65_536;
const actorDiagnosticMarker = "[#ActorIsolatedCall]";

/**
 * Swift 6.4 can emit this diagnostic with a successful exit under -warnings-as-errors.
 * Keep the first diagnostic even if later output evicts it from the displayed logs.
 * @param {{ stdout: import("node:stream").Readable, stderr: import("node:stream").Readable }} output
 */
export function watchSwiftActorDiagnostics({ stdout, stderr }) {
  /** @type {string | undefined} */
  let diagnostic;
  for (const input of [stdout, stderr]) {
    createInterface({ input, crlfDelay: Infinity }).on("line", (line) => {
      if (diagnostic === undefined && line.includes(actorDiagnosticMarker)) {
        diagnostic = line;
      }
    });
  }
  return () => diagnostic;
}

/** @param {string} current @param {string} chunk */
function appendOutputTail(current, chunk) {
  const next = current + chunk;
  return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next;
}

/** @param {import("node:child_process").ChildProcess} child */
function killProcessGroup(child) {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * @param {string} label
 * @param {number | null} code
 * @param {NodeJS.Signals | null} closeSignal
 * @param {string} stdout
 * @param {string} stderr
 */
function commandFailure(label, code, closeSignal, stdout, stderr) {
  const detail = (stderr !== "" ? stderr : stdout).trim();
  const status = closeSignal === null ? `code ${code ?? "unknown"}` : `signal ${closeSignal}`;
  return new Error(
    detail === "" ? `${label} failed with ${status}` : `${label} failed with ${status}: ${detail}`,
  );
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ signal?: AbortSignal | undefined, label: string }} options
 * @returns {Promise<void>}
 */
async function execute(command, args, { signal, label }) {
  signal?.throwIfAborted();
  // Isolate compiler workers in a dedicated process group so abort cleans up the whole tree.
  const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const readActorDiagnostic =
    command === "/usr/bin/xcrun" && args[0] === "swiftc"
      ? watchSwiftActorDiagnostics(child)
      : undefined;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stdout = appendOutputTail(stdout, chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    stderr = appendOutputTail(stderr, chunk);
  });
  /** @type {Error | undefined} */
  let spawnError;
  child.once("error", (error) => {
    spawnError = error;
  });
  const state = { aborted: false };
  const onAbort = () => {
    state.aborted = true;
    killProcessGroup(child);
  };
  if (signal !== undefined) {
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  }
  try {
    /** @type {Promise<[number | null, NodeJS.Signals | null]>} */
    const closed = new Promise((resolve) => {
      child.once("close", (exitCode, exitSignal) => {
        resolve([exitCode, exitSignal]);
      });
    });
    const [code, closeSignal] = await closed;
    if (spawnError !== undefined) {
      throw new Error(`${label} failed to start: ${spawnError.message}`, { cause: spawnError });
    }
    if (state.aborted) {
      /** @type {unknown} */
      const reason = signal?.reason;
      throw reason instanceof Error ? reason : new Error(`${label} was aborted.`);
    }
    if (code !== 0) {
      throw commandFailure(label, code, closeSignal, stdout, stderr);
    }
    const actorDiagnostic = readActorDiagnostic?.();
    if (actorDiagnostic !== undefined) {
      throw new Error(`${label} emitted Swift ActorIsolatedCall diagnostic:\n${actorDiagnostic}`);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * @param {readonly string[]} args
 * @param {{ label: string, signal?: AbortSignal | undefined, timeoutMs?: number }} options
 */
export function compileSwift(args, { label, signal, timeoutMs }) {
  if (timeoutMs !== undefined) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return execute("/usr/bin/xcrun", args, {
      label,
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
  }
  return execute("/usr/bin/xcrun", args, { signal, label });
}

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
/** @param {string} digest */
const plist = (digest) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${HELPER_BUNDLE_ID}</string>
<key>CFBundleName</key><string>Macuse Helper</string>
<key>CFBundleExecutable</key><string>${executable}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1.0</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MacuseSourceDigest</key><string>${digest}</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Macuse Helper captures window and display screenshots and runs Vision OCR when requested by your automation client.</string>
<key>NSAppleEventsUsageDescription</key><string>Macuse Helper reads browser tabs and navigates the specific browser window requested by your automation client.</string>
</dict></plist>`;
const entitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.automation.apple-events</key><true/>
</dict></plist>`;

const swiftCompiler = [
  "swiftc",
  "-swift-version",
  "6",
  "-warnings-as-errors",
  "-target",
  "arm64-apple-macosx14.0",
];
export const helperSwiftArgs = Object.freeze([...swiftCompiler, "-parse-as-library"]);
export const objcBridgeFlags = Object.freeze([
  "-Xcc",
  "-Wall",
  "-Xcc",
  "-Wextra",
  "-Xcc",
  "-Werror",
  "-Xcc",
  "-Wshadow",
  "-Xcc",
  "-Wconversion",
  "-Xcc",
  "-Wsign-conversion",
  "-Xcc",
  "-Wundef",
  "-Xcc",
  "-Wpedantic",
]);
const bridgeHeader = "ApplicationName.h";

/** @param {string} left @param {string} right */
function compareCodeUnits(left, right) {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

/**
 * @param {{ optimize?: boolean, sanitize?: "address" | "thread" | null }} [options]
 * @returns {string[]}
 */
export function swiftTestArgs({ optimize = false, sanitize = null } = {}) {
  const args = [...helperSwiftArgs];
  if (optimize) {
    args.push("-O");
  }
  switch (sanitize) {
    case null:
      break;
    case "address":
    case "thread":
      args.push(`-sanitize=${sanitize}`);
      break;
    default: {
      /** @type {never} */
      const unexpected = sanitize;
      throw new TypeError(`Unsupported Swift sanitizer: ${String(unexpected)}`);
    }
  }
  return args;
}

/**
 * @template T
 * @param {PromiseSettledResult<T>[]} results
 * @param {string} message
 * @returns {T[]}
 */
function unwrapSettled(results, message) {
  /** @type {unknown[]} */
  const errors = [];
  /** @type {T[]} */
  const values = [];
  for (const result of results) {
    if (result.status === "rejected") {
      errors.push(result.reason);
    } else {
      values.push(result.value);
    }
  }
  if (errors.length === 1 && errors[0] instanceof Error) {
    throw errors[0];
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, message);
  }
  return values;
}

export async function helperInputs() {
  const src = fileURLToPath(new URL("../native/", import.meta.url));
  const names = (await readdir(src))
    .filter((name) => name.endsWith(".swift") || name.endsWith(".h"))
    .sort(compareCodeUnits);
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

/**
 * @param {string} detail
 * @param {string} stage
 * @param {readonly string[]} sourceNames
 * @returns {string}
 */
function rewriteStagePaths(detail, stage, sourceNames) {
  const prefix = `${stage}/`;
  let rewritten = detail
    .replaceAll(`${prefix}helper-install.swift`, "lib/helper-install.swift")
    .replaceAll(`${prefix}Entitlements.plist`, "Entitlements.plist")
    .replaceAll(`${prefix}${appName}`, appName);
  for (const name of sourceNames) {
    rewritten = rewritten.replaceAll(`${prefix}${name}`, `native/${name}`);
  }
  return rewritten;
}

/**
 * @param {string} path
 * @param {string} identity
 * @param {{ id: string, options?: string[] }} target
 * @param {AbortSignal | undefined} signal
 * @param {string} label
 * @param {boolean} timestamp
 */
async function sign(path, identity, target, signal, label, timestamp) {
  signal?.throwIfAborted();
  await execute(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      identity,
      ...(identity === "-"
        ? []
        : ["--options", "runtime", timestamp ? "--timestamp" : "--timestamp=none"]),
      "--identifier",
      target.id,
      ...(target.options ?? []),
      path,
    ],
    { signal, label },
  );
}

/** @param {string} appPath @returns {Promise<boolean>} */
async function ready(appPath) {
  return (
    (await stat(join(appPath, "Contents", "MacOS", executable)).catch(() => null))?.isFile() ===
    true
  );
}

/** @param {string} stage @param {boolean} throwOnError */
async function cleanupStage(stage, throwOnError) {
  try {
    await rm(stage, { recursive: true, force: true });
  } catch (cleanupError) {
    if (throwOnError) {
      throw cleanupError;
    }
    console.error(`Could not remove helper build stage ${stage}:`, cleanupError);
  }
}

/**
 * @param {string} stage
 * @param {Awaited<ReturnType<typeof helperInputs>>} inputs
 * @param {string} identity
 * @param {AbortSignal | undefined} signal
 * @param {boolean} timestamp
 */
async function buildInStage(stage, { sources, installer, digest }, identity, signal, timestamp) {
  const app = join(stage, appName);
  const bin = join(app, "Contents", "MacOS");
  const installerSource = join(stage, "helper-install.swift");
  const sourceNames = sources.map(({ name }) => name);
  signal?.throwIfAborted();
  await mkdir(bin, { recursive: true });
  await writeFile(join(app, "Contents", "Info.plist"), plist(digest));
  const writeResults = await Promise.allSettled(
    sources.map(async ({ name, data }) => {
      const path = join(stage, name);
      await writeFile(path, data);
      return path;
    }),
  );
  const files = unwrapSettled(writeResults, "Failed to stage native helper sources.");
  const entitlementsPath = join(stage, "Entitlements.plist");
  await writeFile(entitlementsPath, entitlements);
  try {
    signal?.throwIfAborted();
    await compileSwift(
      [
        ...helperSwiftArgs,
        ...objcBridgeFlags,
        "-O",
        "-whole-module-optimization",
        "-import-objc-header",
        join(stage, bridgeHeader),
        ...frameworks.flatMap((f) => ["-framework", f]),
        ...files.filter((path) => path.endsWith(".swift")),
        "-o",
        join(bin, executable),
      ],
      { signal, label: "Compile MacuseHelper" },
    );
    signal?.throwIfAborted();
    const helpers = join(app, "Contents", "Helpers");
    await mkdir(helpers);
    const installerPath = join(helpers, "helper-install");
    await writeFile(installerSource, installer);
    signal?.throwIfAborted();
    await compileSwift([...swiftCompiler, "-O", installerSource, "-o", installerPath], {
      signal,
      label: "Compile helper installer",
    });
    await sign(
      installerPath,
      identity,
      { id: `${HELPER_BUNDLE_ID}.install` },
      signal,
      "Sign helper installer",
      timestamp,
    );
    await sign(
      app,
      identity,
      { id: HELPER_BUNDLE_ID, options: ["--entitlements", entitlementsPath] },
      signal,
      "Sign MacuseHelper.app",
      timestamp,
    );
  } catch (error) {
    if (!(error instanceof Error) || signal?.aborted === true) {
      throw error;
    }
    throw new Error(rewriteStagePaths(error.message, stage, sourceNames), { cause: error });
  }
  signal?.throwIfAborted();
  const removeResults = await Promise.allSettled(
    [...files, installerSource, entitlementsPath].map((path) => rm(path)),
  );
  unwrapSettled(removeResults, "Failed to remove staged helper build files.");
}

/**
 * @param {string} stage
 * @param {string} dir
 * @param {AbortSignal} [signal]
 */
async function publishStage(stage, dir, signal) {
  signal?.throwIfAborted();
  try {
    await rename(stage, dir);
  } catch (error) {
    if (!(await ready(join(dir, appName)))) {
      throw error;
    }
  }
}

/**
 * @param {string} dir
 * @param {Awaited<ReturnType<typeof helperInputs>>} inputs
 * @param {string} identity
 * @param {AbortSignal | undefined} signal
 * @param {boolean} timestamp
 */
async function buildHelper(dir, inputs, identity, signal, timestamp) {
  const root = dirname(dir);
  signal?.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  signal?.throwIfAborted();
  const stage = await mkdtemp(join(root, ".build-"));
  try {
    await buildInStage(stage, inputs, identity, signal, timestamp);
    await publishStage(stage, dir, signal);
  } catch (error) {
    await cleanupStage(stage, false);
    throw error;
  }
  await cleanupStage(stage, true);
}

/**
 * @param {string} baseDir
 * @param {string} identity
 * @param {AbortSignal} [signal]
 * @param {{ timestamp?: boolean | undefined }} [options]
 */
export async function buildFromSource(baseDir, identity, signal, { timestamp = false } = {}) {
  signal?.throwIfAborted();
  const inputs = await helperInputs();
  signal?.throwIfAborted();
  const root = join(baseDir, "bundles");
  const buildHash = createHash("sha256")
    .update(inputs.digest)
    .update(identity)
    .update(timestamp ? "timestamp" : "no-timestamp")
    .digest("hex");
  const dir = join(root, buildHash);
  const cachedAppPath = join(dir, appName);
  if (!(await ready(cachedAppPath))) {
    await buildHelper(dir, inputs, identity, signal, timestamp);
  }
  signal?.throwIfAborted();
  const appPath = join(baseDir, appName);
  await execute(
    join(cachedAppPath, "Contents", "Helpers", "helper-install"),
    [cachedAppPath, appPath, buildHash],
    { signal, label: "Install MacuseHelper.app" },
  );
  return { appPath, digest: inputs.digest, buildHash };
}
