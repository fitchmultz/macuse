// Run after npm run build, on an Apple Silicon Mac. No installs or live desktop probes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isObject } from "../lib/guards.mjs";

if (process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("verify-6cell-matrix requires Apple Silicon macOS (darwin/arm64).");
}

const repo = realpathSync(join(import.meta.dirname, ".."));
const tempRoot = existsSync("/Volumes/Scratch") ? "/Volumes/Scratch" : tmpdir();
const agent = "@earendil-works/pi-coding-agent";
/** @returns {string} */
function readExpectedVersion() {
  const repoPackage = object(readFileSync(join(repo, "package.json"), "utf8"));
  const devDependencies = repoPackage.devDependencies;
  assert.ok(isObject(devDependencies), "package.json devDependencies must be an object");
  const version = devDependencies[agent];
  assert.ok(
    typeof version === "string" && version.trim() !== "",
    `package.json devDependencies[${agent}] must be a non-empty string`,
  );
  return version;
}
const expectedVersion = readExpectedVersion();
const labels = [
  "Official Pi",
  "Fitch Pi",
  "Official Durable",
  "Fitch Durable",
  "Official Roam",
  "Fitch Roam",
  "Connected Mac",
];
const { values } = parseArgs({
  options: {
    cells: { type: "string", default: "1,2,3,4,5,6,7" },
    "hosts-dir": { type: "string" },
    json: { type: "boolean" },
  },
});
const selectedHosts = values["hosts-dir"] ?? process.env.MACUSE_MATRIX_HOSTS_DIR;
const hosts = resolve(selectedHosts ?? "/Volumes/Scratch/pi-subagents-6cell-hosts");
const selected = new Set(values.cells.split(","));
assert.ok(
  [...selected].every((id) => /^[1-7]$/u.test(id)),
  "Expected --cells 1,2,3,4,5,6,7",
);

/** @param {string} json */
function object(json) {
  /** @type {unknown} */
  const parsed = JSON.parse(json);
  assert.ok(isObject(parsed), "Expected a JSON object");
  return parsed;
}

// Allowlist instead of forwarding PI_*, NODE_OPTIONS, credentials, or local helper overrides.
/** @param {string} scratch */
function environment(scratch) {
  return {
    PATH: process.env.PATH,
    LANG: "en_US.UTF-8",
    HOME: scratch,
    TMPDIR: scratch,
    PI_OFFLINE: "1",
    MACUSE_NO_PERMISSION_PROMPT: "1",
    MACUSE_HELPER_DIR: join(scratch, "unused-helper"),
  };
}

/** @param {string} executable @param {string[]} args @param {NodeJS.ProcessEnv} env */
function run(executable, args, env) {
  const result = spawnSync(executable, args, {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return result;
}

/** @param {string[]} args @param {NodeJS.ProcessEnv} env */
function node(args, env) {
  const result = run(process.execPath, args, env);
  assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function installedFitch() {
  using temp = mkdtempDisposableSync(join(tempRoot, "macuse-pi-"));
  const env = environment(temp.path);
  const info = spawnSync("pi", ["--build-info"], {
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  if (info.status !== 0) {
    return;
  }
  try {
    const pkg = object(info.stdout).package;
    assert.ok(
      isObject(pkg) &&
        typeof pkg.path === "string" &&
        pkg.name === agent &&
        pkg.version === expectedVersion,
    );
    const root = realpathSync(pkg.path);
    const manifest = object(readFileSync(join(root, "package.json"), "utf8"));
    assert.equal(manifest.name, agent);
    assert.equal(manifest.version, expectedVersion);
    identity(root, false, env);
    return root;
  } catch {
    // The launcher may point at a stale, incomplete, or non-Fitch package.
    return;
  }
}

function fitchAgent() {
  const workspace = join(hosts, "fitch-fork/packages/coding-agent");
  if (selectedHosts !== undefined || existsSync(join(workspace, "dist/cli.js"))) {
    return workspace;
  }
  return installedFitch() ?? join(homedir(), ".local/share/npm-global/lib/node_modules", agent);
}

/** @param {number} cell */
function companion(cell) {
  const official = cell === 3 || cell === 5;
  const kind = cell <= 4 ? "durable" : "roam";
  const workspace = kind === "durable" ? "packages/durable" : "apps/roam";
  const location = official ? `node_modules/@earendil-works/pi-${kind}` : workspace;
  const ancestor = join(hosts, official ? "official" : "fitch-fork");
  const root = join(ancestor, location);
  return { root, ancestor, name: `@earendil-works/pi-${kind}` };
}

/** @param {number} cell */
function targets(cell) {
  if (cell === 1) {
    const vanilla =
      process.env.MACUSE_MATRIX_VANILLA ??
      join(homedir(), ".local/share/pi-vanilla/lib/node_modules", agent);
    const official = join(hosts, "official/node_modules", agent);
    const primary =
      process.env.MACUSE_MATRIX_OFFICIAL ??
      (selectedHosts !== undefined || existsSync(official)
        ? official
        : join(repo, "node_modules", agent));
    const checkVanilla = process.env.MACUSE_MATRIX_VANILLA !== undefined || existsSync(vanilla);
    return [primary, ...(checkVanilla ? [vanilla] : [])].map((root) => ({ root, name: agent }));
  }
  if (cell === 2) {
    return [{ root: process.env.MACUSE_MATRIX_FITCH ?? fitchAgent(), name: agent }];
  }
  if (cell === 7) {
    const root =
      process.env.MACUSE_MATRIX_DEVICE ??
      join(homedir(), "Projects/AI/pi-ecosystem/pi-durable/device");
    return [{ root, name: "pi-durable-device" }];
  }
  return [companion(cell)];
}

/** @param {string} root @param {boolean} official @param {NodeJS.ProcessEnv} env */
function identity(root, official, env) {
  const cli = join(root, "dist/cli.js");
  const info = run(process.execPath, [cli, "--build-info"], env);
  if (official) {
    // This switch is Fitch-only. Upstream 1.12 rejects it before loading extensions.
    assert.notEqual(info.status, 0);
    assert.match(info.stderr, /Unknown option: --build-info/u);
    const actualVersion = node([cli, "--version"], env);
    if (!Object.is(actualVersion, expectedVersion)) {
      throw new assert.AssertionError({
        actual: actualVersion,
        expected: expectedVersion,
        operator: "strictEqual",
      });
    }
    return info.stderr.trim();
  }
  assert.equal(info.status, 0, info.stderr);
  const build = object(info.stdout);
  const pkg = build.package;
  assert.ok(isObject(pkg) && typeof pkg.path === "string");
  assert.ok(realpathSync(pkg.path) === root);
  assert.equal(pkg.version, expectedVersion);
  assert.equal(pkg.name, agent);
  // Unpackaged Fitch workspaces expose the switch but have no release receipt.
  assert.ok(
    isObject(build.fork) || (build.fork === null && existsSync(join(root, "FORK_CHANGELOG.md"))),
  );
  return build;
}

/** @param {number} cell @param {string} root @param {NodeJS.ProcessEnv} env */
function baseline(cell, root, env) {
  const buildInfo = identity(root, cell === 1, env);
  const sdk = object(node(["tools/validate-pi-host.mjs", root], env));
  const cli = object(node([".github/scripts/validate-pi-cli.mjs", root], env));
  for (const probe of [sdk, cli]) {
    assert.equal(probe.host, root);
    assert.equal(probe.version, expectedVersion);
  }
  const lifecycle = node(["--test", "--test-reporter=tap", "tools/tests/pi-lifecycle.test.mjs"], {
    ...env,
    MACUSE_TEST_PI_ROOT: root,
  });
  const summary = lifecycle.split("\n").filter((line) => /^# (pass|fail|skipped) /u.test(line));
  assert.match(summary.join("\n"), /# pass [1-9]/u);
  return { buildInfo, sdk, cli, lifecycle: summary };
}

/**
 * @param {number} cell
 * @param {{ root: string, name: string, ancestor?: string }} target
 */
function verify(cell, target) {
  /** @type {{target: string, name: string, realpath?: string, version?: string}} */
  const host = { target: target.root, name: target.name };
  try {
    const root = realpathSync(target.root);
    host.realpath = root;
    const ancestor = target.ancestor === undefined ? root : realpathSync(target.ancestor);
    if (target.ancestor !== undefined) {
      assert.ok(
        root === join(ancestor, relative(target.ancestor, target.root)),
        "Companion must resolve to the selected distribution",
      );
    }
    const pkg = object(readFileSync(join(root, "package.json"), "utf8"));
    assert.ok(typeof pkg.version === "string");
    host.version = pkg.version;
    assert.equal(pkg.name, target.name);
    // The device wrapper has its own release cycle. Check its installed Pi SDK.
    let runtime = pkg;
    if (cell === 7) {
      const sdk = findPackageJSON(agent, join(root, "tool-host.mjs"));
      assert.ok(sdk !== undefined);
      runtime = object(readFileSync(sdk, "utf8"));
      assert.equal(runtime.name, agent);
    }
    assert.equal(runtime.version, expectedVersion);
    using temp = mkdtempDisposableSync(join(tempRoot, "macuse-cell-"));
    const env = environment(temp.path);
    const args = [
      "tools/verify-6cell-cells.mjs",
      String(cell),
      root,
      ancestor,
      temp.path,
      expectedVersion,
    ];
    if (cell === 5 || cell === 6) {
      const hook = join(root, "dist/src/api/v1/testing-register.js");
      assert.ok(realpathSync(hook) === hook);
      args.unshift(`--import=${pathToFileURL(hook).href}`);
    }
    const evidence = cell <= 2 ? baseline(cell, root, env) : object(node(args, env));
    assert.ok(!existsSync(env.MACUSE_HELPER_DIR), "Unexpected native helper installation");
    return { ...host, ok: true, evidence };
  } catch (error) {
    return { ...host, ok: false, error: String(error) };
  }
}

/** @param {number} cell */
function check(cell) {
  const label = labels[cell - 1];
  try {
    const installations = targets(cell).map((target) => verify(cell, target));
    return { cell, label, passed: installations.every((result) => result.ok), installations };
  } catch (error) {
    return { cell, label, passed: false, error: String(error) };
  }
}

const cells = [...selected].map((id) => check(Number(id)));
const passed = cells.every((cell) => cell.passed);
if (values.json === true) {
  console.log(JSON.stringify({ passed, cells }, null, 2));
} else {
  for (const cell of cells) {
    console.log(`${cell.passed ? "PASS" : "FAIL"} ${cell.cell}: ${String(cell.label)}`);
    for (const host of cell.installations ?? []) {
      console.log(`  ${host.version ?? "unknown"} ${host.realpath ?? host.target}`);
      if ("error" in host) {
        console.error(host.error);
      }
    }
    if (cell.error !== undefined) {
      console.error(cell.error);
    }
  }
}
if (!passed) {
  process.exitCode = 1;
}
