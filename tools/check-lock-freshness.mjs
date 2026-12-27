#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
  if (actual.error !== undefined || actual.status !== 0) {
    throw new Error(`Failed to query npm version: ${actual.error?.message ?? actual.stderr}`);
  }
  const version = actual.stdout.trim();
  if (version !== expected) {
    throw new Error(`npm version mismatch: expected ${expected} (npm@${expected}), got ${version}`);
  }
}

/** @param {string} cwd @returns {Promise<void>} */
function regenerateLockfile(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    /** @type {string | undefined} */
    let abortReason;
    /** @type {number | undefined} */
    let exitStatus;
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
    const onInt = () => {
      abortReason = "Interrupted by SIGINT";
      exitStatus = 130;
      stopChild();
    };
    const onTerm = () => {
      abortReason = "Interrupted by SIGTERM";
      exitStatus = 143;
      stopChild();
    };
    const timeoutTimer = setTimeout(() => {
      abortReason = "Lockfile generation timed out after 60000ms";
      stopChild();
    }, 60_000);
    const cleanupListeners = () => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    };
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${String(chunk)}`.slice(-8000);
    });
    child.once("error", (error) => {
      cleanupListeners();
      reject(error);
    });
    // Wait for close so the temp directory is removed only after npm exits.
    child.once("close", (code, signal) => {
      cleanupListeners();
      if (exitStatus !== undefined) {
        process.exitCode = exitStatus;
      }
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
try {
  const project = join(temporary, "macuse");
  mkdirSync(project);
  for (const file of ["package.json", "package-lock.json"]) {
    copyFileSync(file, join(project, file));
  }
  if (existsSync(".npmrc")) {
    copyFileSync(".npmrc", join(project, ".npmrc"));
  }
  await regenerateLockfile(project);
  if (!readFileSync("package-lock.json").equals(readFileSync(join(project, "package-lock.json")))) {
    throw new Error("package-lock.json is stale; regenerate it with npm install.");
  }
  console.log("package-lock.json matches npm's generated output.");
} catch (error) {
  if (process.exitCode !== 130 && process.exitCode !== 143) {
    throw error;
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
