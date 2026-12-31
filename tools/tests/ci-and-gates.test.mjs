import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

nodeTest("check-compat reports failed gates and still runs the remaining checks", () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "macuse-compat-"));
  const cwd = workspace.path;
  mkdirSync(join(cwd, "tools"));
  copyFileSync(join(repoRoot, "tools/check-compat.mjs"), join(cwd, "tools/check-compat.mjs"));

  /** @param {{ name: string; script: string }[]} gates */
  function runGates(gates) {
    const entries = gates.map(({ name, script }) => ({
      name,
      command: process.execPath,
      args: ["-e", script],
    }));
    writeFileSync(
      join(cwd, "tools/compat-gates.mjs"),
      `export const compatGates = ${JSON.stringify(entries)}, staticGates = [], nativeGates = [], runtimeGates = [];\n`,
    );
    return spawnSync(process.execPath, ["tools/check-compat.mjs"], { cwd, encoding: "utf8" });
  }

  const later = { name: "format", script: 'console.log("format check ran")' };
  const passed = runGates([later]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /format check ran/u);

  const failed = runGates([{ name: "policy", script: "process.exit(2)" }, later]);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /policy: failed \(2\)/u);
  assert.match(failed.stdout, /format check ran/u);

  for (const [signal, code] of /** @type {const} */ ([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])) {
    const interrupted = runGates([
      { name: "policy", script: `process.kill(process.pid, ${JSON.stringify(signal)})` },
      later,
    ]);
    assert.equal(interrupted.status, code, interrupted.stderr);
    assert.doesNotMatch(interrupted.stdout, /format check ran/u);
  }

  const missing = spawnSync(process.execPath, ["tools/check-compat.mjs", "workflows"], {
    cwd,
    env: { PATH: "" },
    encoding: "utf8",
  });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Missing or failing required tool shellcheck:.*ENOENT/u);
});

nodeTest(
  "check-lock-freshness passes on a clean pair and rejects a stale package-lock.json offline",
  () => {
    using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-lock-test-"));
    const workspace = temp.path;
    for (const file of ["package.json", "package-lock.json"]) {
      copyFileSync(join(repoRoot, file), join(workspace, file));
    }

    const scriptPath = join(repoRoot, "tools/check-lock-freshness.mjs");
    const offlineEnv = {
      ...process.env,
      npm_config_offline: "true",
      npm_config_cache: join(workspace, "cache"),
    };
    const clean = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      env: offlineEnv,
      encoding: "utf8",
    });
    assert.equal(clean.status, 0, `fresh lockfile failed: ${clean.stdout} ${clean.stderr}`);

    const manifestPath = join(workspace, "package.json");
    const original = readFileSync(manifestPath, "utf8");
    writeFileSync(manifestPath, original.replace(/"version": "[^"]+"/u, '"version": "0.0.0-ci"'));
    const stale = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      env: offlineEnv,
      encoding: "utf8",
    });
    assert.equal(stale.status, 1, stale.stderr);
    assert.match(stale.stderr, /package-lock\.json is stale/u);

    const missingNpm = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      env: { PATH: "" },
      encoding: "utf8",
    });
    assert.equal(missingNpm.status, 1, missingNpm.stderr);
    assert.match(missingNpm.stderr, /Failed to query npm version:.*ENOENT/u);
  },
);

nodeTest("the popup template is covered by the web size limits", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-size-"));
  const cwd = repo.path;
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "popup.html"), "x".repeat(49_153));
  const result = spawnSync("sh", [join(repoRoot, "tools/check-size.sh")], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /popup\.html: .*limit 49152/u);
});
