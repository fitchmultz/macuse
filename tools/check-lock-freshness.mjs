#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

/** @param {string} pkgPath @returns {string} */
function readExpectedNpmVersion(pkgPath) {
  const pkg = /** @type {unknown} */ (JSON.parse(readFileSync(pkgPath, "utf8")));
  if (typeof pkg !== "object" || pkg === null || !("packageManager" in pkg)) {
    throw new Error(`${pkgPath}: missing packageManager field`);
  }
  const pm = pkg.packageManager;
  if (typeof pm !== "string" || !/^npm@(\d+\.\d+\.\d+)$/u.test(pm)) {
    throw new Error(`${pkgPath}: unsupported packageManager value ${String(pm)}`);
  }
  return pm.slice("npm@".length);
}

/** @param {string} pkgPath */
function verifyNpmVersion(pkgPath) {
  const expected = readExpectedNpmVersion(pkgPath);
  const actual = spawnSync("npm", ["--version"], { encoding: "utf8", timeout: 15_000 });
  if (actual.error !== undefined) {
    throw new Error(`Failed to query npm version: ${actual.error.message}`, {
      cause: actual.error,
    });
  }
  if (actual.status !== 0) {
    const stderr = actual.stderr.trim();
    const detail = stderr !== "" ? stderr : String(actual.signal ?? actual.status ?? "unknown");
    throw new Error(`Failed to query npm version: ${detail}`);
  }
  const version = actual.stdout.trim();
  if (version !== expected) {
    throw new Error(`npm version mismatch: expected ${expected} (npm@${expected}), got ${version}`);
  }
}

/**
 * @param {string} cwd
 * @param {{ getInterrupted: () => NodeJS.Signals | null, setStopper: (stopper: (() => void) | null) => void }} control
 * @returns {Promise<void>}
 */
function regenerateLockfile(cwd, control) {
  const interrupted = control.getInterrupted();
  if (interrupted !== null) {
    return Promise.reject(new Error(`Interrupted by ${interrupted}`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    /** @type {string | undefined} */
    let abortReason;
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer;
    let terminating = false;
    const stopChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      if (terminating) {
        child.kill("SIGKILL");
        return;
      }
      terminating = true;
      child.kill("SIGTERM");
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        }, 5_000);
      }
    };
    const timeoutTimer = setTimeout(() => {
      abortReason = "Lockfile generation timed out after 60000ms";
      stopChild();
    }, 60_000);
    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      control.setStopper(null);
    };
    control.setStopper(() => {
      const sig = control.getInterrupted();
      if (sig !== null && abortReason === undefined) {
        abortReason = `Interrupted by ${sig}`;
      }
      stopChild();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-8000);
    });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    // Wait for close so the temp directory is removed only after npm exits.
    child.once("close", (code, signal) => {
      cleanup();
      if (abortReason !== undefined) {
        reject(new Error(abortReason));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `Lockfile generation failed (${signal ?? String(code ?? "unknown")}): ${stderr.trim()}`,
          ),
        );
        return;
      }
      resolve();
    });
  });
}

verifyNpmVersion("package.json");
const temporary = mkdtempSync(join(tmpdir(), "macuse-lock-check-"));
/** @type {{ interrupted: NodeJS.Signals | null, stopActiveChild: (() => void) | null }} */
const signalState = { interrupted: null, stopActiveChild: null };
const getInterrupted = () => signalState.interrupted;
/** @param {NodeJS.Signals} signal */
const onSignal = (signal) => {
  if (signalState.interrupted === null) {
    signalState.interrupted = signal;
    process.exitCode = 128 + constants.signals[signal];
  }
  signalState.stopActiveChild?.();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
try {
  const project = join(temporary, "macuse");
  mkdirSync(project);
  for (const file of ["package.json", "package-lock.json"]) {
    copyFileSync(file, join(project, file));
  }
  if (existsSync(".npmrc")) {
    copyFileSync(".npmrc", join(project, ".npmrc"));
  }
  await regenerateLockfile(project, {
    getInterrupted,
    setStopper: (stopper) => {
      signalState.stopActiveChild = stopper;
    },
  });
  const interrupted = getInterrupted();
  if (interrupted !== null) {
    throw new Error(`Interrupted by ${interrupted}`);
  }
  if (!readFileSync("package-lock.json").equals(readFileSync(join(project, "package-lock.json")))) {
    throw new Error("package-lock.json is stale; regenerate it with npm install.");
  }
  console.log("package-lock.json matches npm's generated output.");
} catch (error) {
  if (getInterrupted() === null) {
    throw error;
  }
} finally {
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  rmSync(temporary, { recursive: true, force: true });
}
