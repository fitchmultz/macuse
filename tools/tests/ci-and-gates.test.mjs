import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

nodeTest("only a complete docs-only diff can skip macOS", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "macuse-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  /** @param {string[]} args */
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  /** @param {string} base @param {string} head @param {string} event */
  const scope = (base, head, event) => {
    const output = join(cwd, ".git", "output");
    writeFileSync(output, "");
    execFileSync("bash", [join(repoRoot, ".github/scripts/ci-scope.sh")], {
      cwd,
      env: {
        ...process.env,
        BASE_SHA: base,
        GITHUB_SHA: head,
        GITHUB_EVENT_NAME: event,
        GITHUB_OUTPUT: output,
      },
    });
    return readFileSync(output, "utf8").trim();
  };

  git("init", "-q");
  const empty = git("write-tree");
  for (const path of ["README.md", "docs/reference/install.md", "skills/macuse/SKILL.md"]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "text");
  }
  git("add", ".");
  const docs = git("write-tree");
  assert.equal(scope(empty, docs, "pull_request"), "docs-only=true");
  assert.equal(scope(docs, empty, "push"), "docs-only=true");
  assert.equal(scope(empty, docs, "workflow_dispatch"), "docs-only=false");
  assert.equal(scope(docs, docs, "push"), "docs-only=false");
  assert.equal(scope("", docs, "push"), "docs-only=false");

  git("mv", "README.md", "skills/macuse/script.js");
  const code = git("write-tree");
  assert.equal(scope(code, docs, "pull_request"), "docs-only=false");
  assert.equal(scope(empty, code, "push"), "docs-only=false");
});

nodeTest("a main push can cancel only older commits in its own verification workflow", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "macuse-prune-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=CI Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  const tree = git("write-tree");
  const first = git("commit-tree", tree, "-m", "first");
  const older = git("commit-tree", tree, "-p", first, "-m", "older");
  const current = git("commit-tree", tree, "-p", older, "-m", "current");
  const newer = git("commit-tree", tree, "-p", current, "-m", "newer");
  const other = git("commit-tree", tree, "-p", first, "-m", "other");
  const runs = `50\t${newer}\n40\t${current}\n30\t${older}\n20\t${first}\n10\t${other}`;
  const cancelled = join(cwd, "cancelled");
  writeFileSync(
    join(cwd, "gh"),
    `#!/usr/bin/env bash
set -euo pipefail
case "$2:$3" in
  --paginate:repos/example/macuse/actions/workflows/"$WORKFLOW"/runs\\?branch=main\\&event=push\\&status=*)
    if [[ "$3" == *'&status=queued&'* ]]; then printf '%s\\n' "$RUNS"; fi ;;
  --method:POST) printf '%s\\n' "$4" >> "$CANCELLED" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  /** @param {string} workflow @param {string} sha */
  const prune = (workflow, sha) => {
    writeFileSync(cancelled, "");
    execFileSync("bash", [join(repoRoot, ".github/scripts/ci-prune.sh")], {
      cwd,
      env: {
        ...process.env,
        PATH: [cwd, process.env["PATH"] ?? ""].join(delimiter),
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_REPOSITORY: "example/macuse",
        GITHUB_SHA: sha,
        WORKFLOW: workflow,
        WORKFLOW_REF: `example/macuse/.github/workflows/${workflow}@refs/heads/main`,
        RUNS: runs,
        CANCELLED: cancelled,
      },
    });
    return readFileSync(cancelled, "utf8").trim();
  };
  const cancelFirst = "repos/example/macuse/actions/runs/20/cancel";
  const cancelOlder = "repos/example/macuse/actions/runs/30/cancel";
  for (const workflow of ["ci.yml", "pi-compatibility.yml"]) {
    assert.equal(prune(workflow, current), `${cancelFirst}\n${cancelOlder}`);
    assert.equal(prune(workflow, older), cancelFirst);
  }
  assert.equal(prune("npm-release.yml", current), "");
});

nodeTest(
  "check-compat propagates individual gate failures and passes when all gates succeed",
  (t) => {
    const workspace = mkdtempSync(join(tmpdir(), "macuse-compat-test-"));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    mkdirSync(join(workspace, "tools"));
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ type: "module" }));
    copyFileSync(
      join(repoRoot, "tools/check-compat.mjs"),
      join(workspace, "tools/check-compat.mjs"),
    );

    /** @param {Array<{ name: string, exitCode: number }>} gates */
    const writeGates = (gates) => {
      const entries = gates.map((gate) => ({
        name: gate.name,
        command: process.execPath,
        args: ["-e", `process.exit(${gate.exitCode})`],
      }));
      writeFileSync(
        join(workspace, "tools/compat-gates.mjs"),
        `export const compatGates = ${JSON.stringify(entries)}, staticGates = [], nativeGates = [], runtimeGates = [];\n`,
      );
    };

    writeGates([
      { name: "lint", exitCode: 0 },
      { name: "policy", exitCode: 2 },
      { name: "format", exitCode: 0 },
    ]);
    const failed = spawnSync(process.execPath, ["tools/check-compat.mjs"], {
      cwd: workspace,
      encoding: "utf8",
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /policy: failed \(2\)/);
    assert.match(failed.stderr, /Acceptance failed: policy/);
    assert.match(failed.stdout, /=== format ===/);

    writeGates([
      { name: "lint", exitCode: 0 },
      { name: "policy", exitCode: 0 },
    ]);
    const passed = spawnSync(process.execPath, ["tools/check-compat.mjs"], {
      cwd: workspace,
      encoding: "utf8",
    });
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /All compatibility gates passed\./);

    for (const [signal, expectedCode] of /** @type {const} */ ([
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ])) {
      const entries = [
        {
          name: "first",
          command: process.execPath,
          args: ["-e", `process.kill(process.pid, ${JSON.stringify(signal)})`],
        },
        {
          name: "later",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
        },
      ];
      writeFileSync(
        join(workspace, "tools/compat-gates.mjs"),
        `export const compatGates = ${JSON.stringify(entries)}, staticGates = [], nativeGates = [], runtimeGates = [];\n`,
      );
      const interrupted = spawnSync(process.execPath, ["tools/check-compat.mjs"], {
        cwd: workspace,
        encoding: "utf8",
      });
      assert.equal(interrupted.status, expectedCode, interrupted.stderr);
      assert.match(interrupted.stderr, new RegExp(`first: interrupted \\(${signal}\\)`));
      assert.doesNotMatch(interrupted.stdout, /=== later ===/);
    }

    const missingTool = spawnSync(process.execPath, ["tools/check-compat.mjs", "workflows"], {
      cwd: workspace,
      env: { PATH: "" },
      encoding: "utf8",
    });
    assert.notEqual(missingTool.status, 0);
    assert.match(missingTool.stderr, /Missing or failing required tool shellcheck:.*ENOENT/);
    assert.doesNotMatch(missingTool.stderr, /TypeError/);
  },
);

nodeTest(
  "check-lock-freshness passes on a clean pair and rejects a stale package-lock.json offline",
  (t) => {
    const workspace = mkdtempSync(join(tmpdir(), "macuse-lock-test-"));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    for (const file of ["package.json", "package-lock.json"]) {
      copyFileSync(join(repoRoot, file), join(workspace, file));
    }

    const scriptPath = join(repoRoot, "tools/check-lock-freshness.mjs");
    const offlineEnv = { ...process.env, npm_config_offline: "true" };
    const clean = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      env: offlineEnv,
      encoding: "utf8",
    });
    assert.equal(clean.status, 0, `fresh lockfile failed: ${clean.stdout} ${clean.stderr}`);
    assert.match(clean.stdout, /package-lock\.json matches npm's generated output\./);

    const manifestPath = join(workspace, "package.json");
    const original = readFileSync(manifestPath, "utf8");
    writeFileSync(manifestPath, original.replace('"version": "1.0.0"', '"version": "1.0.1"'));
    const stale = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      env: offlineEnv,
      encoding: "utf8",
    });
    assert.notEqual(stale.status, 0, "stale lockfile passed freshness gate");
    assert.match(stale.stderr, /package-lock\.json is stale/);
    writeFileSync(manifestPath, original);

    const missingNpm = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      env: { PATH: "" },
      encoding: "utf8",
    });
    assert.notEqual(missingNpm.status, 0);
    assert.match(missingNpm.stderr, /Failed to query npm version:.*ENOENT/);
    assert.doesNotMatch(missingNpm.stderr, /TypeError/);
  },
);

nodeTest("repo guards reject ignored sources and unsafe added workflows or native pragmas", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "macuse-repo-guards-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  symlinkSync(join(repoRoot, "node_modules"), join(cwd, "node_modules"), "dir");
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
  writeFileSync(join(cwd, "source.mjs"), "export const safe = 1;\n");
  writeFileSync(join(cwd, "types.d.mts"), "export declare const safe: number;\n");
  writeFileSync(
    join(cwd, "tsconfig.json"),
    '{"compilerOptions":{"allowJs":true},"files":["source.mjs"]}',
  );
  writeFileSync(join(cwd, "tsconfig.declarations.json"), '{"files":["types.d.mts"]}');
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  copyFileSync(join(repoRoot, ".github/workflows/ci.yml"), join(cwd, ".github/workflows/ci.yml"));
  const checker = join(repoRoot, "tools/check-engineering-policy.mjs");
  const check = () => spawnSync(process.execPath, [checker], { cwd, encoding: "utf8" });
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  execFileSync("git", ["add", "source.mjs"], { cwd });
  const ignore = join(cwd, ".gitignore");
  writeFileSync(ignore, "node_modules/\nsource.mjs\n");
  const ignored = check();
  assert.equal(ignored.status, 1);
  assert.match(ignored.stderr, /Oxlint scope missing .*source\.mjs/u);
  writeFileSync(ignore, "node_modules/\n");

  /** @param {string} file @param {string} contents @param {RegExp} expected */
  function reject(file, contents, expected) {
    const path = join(cwd, file);
    writeFileSync(path, contents);
    const result = check();
    rmSync(path);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  }

  reject("uncovered.mjs", "export const missing = 1;", /Compiler root missing .*uncovered\.mjs/u);
  reject("oxlint-suppressions.json", "{}", /bulk suppressions/u);
  reject(
    "leak.hpp",
    '#pragma GCC diagnostic ignored "-Wunused-variable"\n',
    /unapproved native diagnostic suppression/u,
  );
  reject(
    "leak.metal",
    '#define QUIET _Pragma("clang diagnostic ignored")\n',
    /unapproved native diagnostic suppression/u,
  );
  reject(
    "leak.cc",
    '#pragma GCC diagnostic ignored "-Wunused-variable"\n',
    /unapproved native diagnostic suppression/u,
  );
  reject("leak.hxx", "#pragma clang system_header\n", /unapproved native diagnostic suppression/u);
  reject("leak-gcc.h", "#pragma GCC system_header\n", /unapproved native diagnostic suppression/u);

  const other = ".github/workflows/another.yml";
  const runner = "jobs:\n  test:\n    runs-on: ubuntu-latest\n";
  reject(
    other,
    `${runner}    steps:\n      - uses: actions/checkout@v7\n`,
    /uses must be SHA-pinned/u,
  );
  reject(
    other,
    `${runner}    services:\n      cache:\n        image: redis:latest\n`,
    /image must be digest-pinned/u,
  );
  reject(
    other,
    `${runner}    steps:\n      - continue-on-error: true\n        run: npm test\n`,
    /continue-on-error can hide/u,
  );
  const caller = "jobs:\n  call:\n    uses: fitchmultz/.github/.github/workflows/shared.yml@main\n";
  reject(other, `${caller}    secrets: inherit\n`, /only secret-free, non-OIDC/u);
  reject(
    other,
    `${caller}    with:\n      token: \${{ secrets.FOO }}\n`,
    /only secret-free, non-OIDC/u,
  );
  reject(
    other,
    `${caller}    env:\n      TOKEN: \${{ secrets.BAR }}\n`,
    /only secret-free, non-OIDC/u,
  );
  reject(other, `permissions:\n  id-token: write\n${caller}`, /only secret-free, non-OIDC/u);

  const ciPath = join(cwd, ".github/workflows/ci.yml");
  const originalCi = readFileSync(ciPath, "utf8");
  /** @param {string} target @param {string} replacement @param {RegExp} expected */
  function rejectCiMutation(target, replacement, expected) {
    assert.ok(originalCi.includes(target), `expected ${target} in ci.yml`);
    writeFileSync(ciPath, originalCi.replace(target, replacement));
    try {
      const result = check();
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, expected);
    } finally {
      writeFileSync(ciPath, originalCi);
    }
  }
  rejectCiMutation(
    "      - run: npm run check:static\n",
    "      - if: false\n        run: npm run check:static\n",
    /required gate "npm run check:static" must not override if/u,
  );
  rejectCiMutation(
    "      - run: npm run check:workflows\n",
    "      - shell: bash\n        run: npm run check:workflows\n",
    /required gate "npm run check:workflows" must not override shell/u,
  );
  rejectCiMutation(
    "      - run: npm run check:native\n",
    "      - working-directory: /tmp\n        run: npm run check:native\n",
    /required gate "npm run check:native" must not override working-directory/u,
  );
});

nodeTest("waiver probes distinguish an active, removable, or expired waiver", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "macuse-waiver-probe-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "tsconfig.json"), "{}");
  execFileSync("git", ["add", "tsconfig.json"], { cwd });
  const file = join(cwd, "record.json");
  const removalCommand = "test ! -f repaired || exit 0; exit 1";
  writeFileSync(
    file,
    JSON.stringify({
      standards: [
        {
          slug: "oxlint-oxfmt",
          version: "v6.4",
          url: "https://fitchhub.com/standards/oxlint-oxfmt/v6.4.md",
        },
      ],
      waivers: [
        {
          id: "fixture",
          rule: "oxlint-oxfmt:4.2/skipLibCheck",
          scope: "tsconfig.json",
          approvedBy: "fixture",
          approvedAt: "2026-12-30",
          expiresOn: "2027-06-30",
          reason: "A fixture dependency still needs a waiver.",
          compensatingCheck: "A declaration project runs full library checks.",
          removalCommand,
        },
      ],
    }),
  );
  const script = join(repoRoot, "tools/check-waivers.mjs");
  /** @param {string} today */
  const check = (today) =>
    spawnSync(process.execPath, [script, "--file", file, "--today", today, "--probe"], {
      cwd,
      encoding: "utf8",
    });
  const active = check("2026-12-30");
  assert.equal(active.status, 0, active.stderr);
  const expired = check("2027-07-01");
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /expired/u);
  writeFileSync(join(cwd, "repaired"), "");
  const removable = check("2026-12-30");
  assert.equal(removable.status, 1);
  assert.match(removable.stderr, /removalCommand/u);
});
