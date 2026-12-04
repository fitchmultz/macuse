#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isObject } from "../lib/guards.mjs";

/** @param {string} path @returns {Record<string, unknown>} */
function readJsonObject(path) {
  const value = /** @type {unknown} */ (JSON.parse(readFileSync(path, "utf8")));
  if (!isObject(value)) {
    throw new Error(`${path} must be a JSON object.`);
  }
  return value;
}

/** @param {string} project @returns {Buffer} */
function stageProject(project) {
  if (process.platform === "darwin") {
    for (const file of ["package.json", "package-lock.json"]) {
      copyFileSync(file, join(project, file));
    }
    return readFileSync("package-lock.json");
  }
  const pkg = readJsonObject("package.json");
  const lock = readJsonObject("package-lock.json");
  const rootLock = isObject(lock.packages) ? lock.packages[""] : undefined;
  if (!isObject(rootLock)) {
    throw new Error('package-lock.json is missing packages[""].');
  }
  if (!isDeepStrictEqual(rootLock.os, pkg.os)) {
    throw new Error("package-lock.json is stale; regenerate it with npm install.");
  }
  delete pkg.os;
  delete rootLock.os;
  writeFileSync(join(project, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  const expectedLock = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`, "utf8");
  writeFileSync(join(project, "package-lock.json"), expectedLock);
  return expectedLock;
}

const temporary = mkdtempSync(join(tmpdir(), "macuse-lock-check-"));
try {
  const project = join(temporary, "macuse");
  mkdirSync(project);
  const expectedLock = stageProject(project);
  const result = spawnSync(
    "npm",
    ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: project, encoding: "utf8" },
  );
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`Lockfile generation failed: ${result.error?.message ?? result.stderr}`);
  }
  if (!expectedLock.equals(readFileSync(join(project, "package-lock.json")))) {
    throw new Error("package-lock.json is stale; regenerate it with npm install.");
  }
  console.log("package-lock.json matches npm's generated output.");
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
