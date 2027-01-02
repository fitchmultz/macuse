import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument, visit } from "yaml";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const ci = ".github/workflows/ci.yml";
const macCiScript = "scripts/ci-mac.sh";

/** @param {Record<string, string>} [changes] */
function check(changes = {}) {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-policy-"));
  const cwd = repo.path;
  execFileSync("git", ["init", "-q"], { cwd });
  symlinkSync(join(repoRoot, "node_modules"), join(cwd, "node_modules"), "dir");
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  mkdirSync(join(cwd, "scripts"), { recursive: true });
  const files = {
    "source.mjs": "export const safe = 1;\n",
    "types.d.mts": "export declare const safe: number;\n",
    [ci]: readFileSync(join(repoRoot, ci), "utf8"),
    [macCiScript]: readFileSync(join(repoRoot, macCiScript), "utf8"),
    "tsconfig.json": '{"compilerOptions":{"allowJs":true},"files":["source.mjs"]}',
    "tsconfig.declarations.json": '{"files":["types.d.mts"]}',
    ...changes,
  };
  for (const [file, contents] of Object.entries(files)) {
    if (file !== ".gitignore") {
      writeFileSync(join(cwd, file), contents);
    }
  }
  execFileSync("git", ["add", "source.mjs"], { cwd });
  writeFileSync(join(cwd, ".gitignore"), `node_modules/\n${changes[".gitignore"] ?? ""}`);
  return spawnSync(process.execPath, [join(repoRoot, "tools/check-engineering-policy.mjs")], {
    cwd,
    encoding: "utf8",
  });
}

nodeTest("engineering policy guards compiler and linter coverage and native diagnostics", () => {
  const baseline = check();
  assert.equal(baseline.status, 0, baseline.stderr);
  for (const [file, contents, expected] of /** @type {const} */ ([
    [
      "tsconfig.declarations.json",
      '{"compilerOptions":{"skipLibCheck":true},"files":["types.d.mts"]}',
      /maintained declarations must be checked in full/u,
    ],
    [".gitignore", "source.mjs\n", /Oxlint scope missing .*source\.mjs/u],
    ["uncovered.mjs", "export const missing = 1;", /Compiler root missing .*uncovered\.mjs/u],
    ["oxlint-suppressions.json", "{}", /bulk suppressions/u],
    [
      "leak.cc",
      '#pragma GCC diagnostic ignored "-Wunused-variable"\n',
      /unapproved native diagnostic suppression/u,
    ],
    [
      "leak.metal",
      '#define QUIET _Pragma("clang diagnostic ignored")\n',
      /unapproved native diagnostic suppression/u,
    ],
    ["leak.hxx", "#pragma clang system_header\n", /unapproved native diagnostic suppression/u],
    ["leak-gcc.h", "#pragma GCC system_header\n", /unapproved native diagnostic suppression/u],
  ])) {
    const result = check({ [file]: contents });
    assert.equal(result.status, 1, file);
    assert.match(result.stderr, expected, file);
  }
});

nodeTest("added jobs must use pinned dependencies and propagate failures", () => {
  const runner = "jobs:\n  test:\n    runs-on: ubuntu-latest\n";
  for (const [job, expected] of /** @type {const} */ ([
    ["steps:\n      - uses: actions/checkout@v7\n", /uses must be SHA-pinned/u],
    ["services:\n      cache:\n        image: redis:latest\n", /image must be digest-pinned/u],
    [
      "steps:\n      - continue-on-error: true\n        run: npm test\n",
      /continue-on-error can hide/u,
    ],
  ])) {
    const result = check({ ".github/workflows/another.yml": `${runner}    ${job}` });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  }
});

nodeTest(
  "floating reusable workflows require explicit read-only access without secrets or OIDC",
  () => {
    const sharedRef = "fitchmultz/.github/.github/workflows/shared.yml";
    const caller = `jobs:\n  call:\n    uses: ${sharedRef}@main\n`;
    const readOnly = "permissions:\n  contents: read\n";
    const pinned = caller.replace("@main", "@0123456789abcdef0123456789abcdef01234567");
    for (const contents of [
      `${readOnly}${caller}`,
      `permissions: read-all\n${caller}`,
      `permissions:\n  contents: read\n  id-token: none\n${caller}`,
      `permissions: write-all\n${caller}    permissions: {}\n`,
      `permissions: write-all\n${pinned}    secrets: inherit\n`,
    ]) {
      const result = check({ ".github/workflows/another.yml": contents });
      assert.equal(result.status, 0, result.stderr);
    }

    for (const contents of [
      caller,
      `permissions: write-all\n${caller}`,
      `permissions:\n  id-token: write\n${caller}`,
      `${readOnly}${caller}    permissions:\n      contents: write\n`,
      `${readOnly}${caller}    permissions:\n`,
      `${readOnly}${caller}    secrets: inherit\n`,
      `${readOnly}${caller}    secrets:\n      token: \${{ secrets.FOO }}\n`,
      `${readOnly}${caller}    with:\n      token: \${{ SECRETS.FOO }}\n`,
      `${readOnly}env:\n  TOKEN: \${{ format('{0}', '}}') && secrets.BAZ }}\n${caller}`,
    ]) {
      const result = check({ ".github/workflows/another.yml": contents });
      assert.equal(result.status, 1, contents);
      assert.match(result.stderr, /explicit read-only or empty effective permissions/u, contents);
    }
  },
);

nodeTest("required CI checks must be present and cannot override step execution", () => {
  const workflow = readFileSync(join(repoRoot, ci), "utf8");
  for (const [command, override, value, expected] of /** @type {const} */ ([
    ["npm run check:static", "if", false, /required gate .* must not override if/u],
    ["npm run check:workflows", "shell", "bash", /required gate .* must not override shell/u],
    [
      "npm audit --package-lock-only",
      "working-directory",
      "/tmp",
      /required gate .* must not override working-directory/u,
    ],
    ["npm run check:static", undefined, undefined, /missing required command .* check:static/u],
  ])) {
    const doc = parseDocument(workflow);
    let found = false;
    visit(doc, {
      Map(_key, step) {
        /** @type {typeof visit.REMOVE | undefined} */
        let action;
        if (step.get("run") === command) {
          found = true;
          if (override === undefined) {
            action = visit.REMOVE;
          } else {
            step.set(override, value);
          }
        }
        return action;
      },
    });
    assert.ok(found, `expected ${command} in ${ci}`);
    const result = check({ [ci]: doc.toString() });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  }
});

nodeTest("unified macOS CI call site, worker pin, suites, and script commands are enforced", () => {
  const workflow = readFileSync(join(repoRoot, ci), "utf8");
  const script = readFileSync(join(repoRoot, macCiScript), "utf8");

  for (const [mutated, expected] of /** @type {const} */ ([
    [workflow.replace("suite: vision", "suite: helper"), /missing required macOS suite vision/u],
    [
      workflow.replace("suite: observation,helper", "suite: helper"),
      /missing required macOS suite observation/u,
    ],
    [
      workflow.replace("profile: macos-26", "profile: xcode-27"),
      /suite "vision" must run on profile "macos-26"/u,
    ],
    [
      workflow.replace("profile: xcode-27", "profile: macos-26"),
      /suite "observation" must run on profile "xcode-27"/u,
    ],
    [
      workflow.replace(/macos-worker\.yml@[a-f\d]{40}/iu, "macos-worker.yml@main"),
      /must be pinned to a 40-hex SHA/u,
    ],
    [
      workflow.replace(
        /macos-worker\.yml@[a-f\d]{40}/iu,
        "macos-worker.yml@0123456789abcdef0123456789abcdef01234567",
      ),
      /must pin the same commit SHA/u,
    ],
    [
      `${workflow}\n  extra-mac:\n    if: \${{ !inputs.mac_worker }}\n    permissions:\n      contents: read\n    uses: fitchmultz/.github/.github/workflows/macos-run.yml@main\n`,
      /only one macos-run\.yml call site/u,
    ],
    [
      workflow.replace("workflow: ci.yml", "workflow: other.yml"),
      /must pass with\.workflow = "ci\.yml"/u,
    ],
    [
      workflow.replace("mode: hosted-first", "mode: hosted-only"),
      /must pass with\.mode = "hosted-first"/u,
    ],
    [workflow.replace("      statuses: read\n", ""), /macos-run: permissions do not match/u],
    [
      workflow.replace(
        "  macos-worker:\n    name: Hosted macOS worker\n    if: ${{ github.event_name == 'workflow_dispatch' && inputs.mac_worker }}\n    permissions:\n      contents: read",
        "  macos-worker:\n    name: Hosted macOS worker\n    if: ${{ github.event_name == 'workflow_dispatch' && inputs.mac_worker }}\n    permissions:\n      actions: write\n      contents: read",
      ),
      /macos-worker: permissions do not match/u,
    ],
    [
      workflow.replace("      mac_suite:\n", "      mac_other:\n"),
      /workflow_dispatch input "mac_suite"/u,
    ],
    [
      workflow.replace(
        "if: ${{ !inputs.mac_worker }}\n    uses: ./.github/workflows/ci-scope.yml",
        "uses: ./.github/workflows/ci-scope.yml",
      ),
      /scope: missing required mac_worker guard/u,
    ],
  ])) {
    const result = check({ [ci]: mutated });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  }

  for (const [mutatedScript, expected] of /** @type {const} */ ([
    [
      script.replace("node tools/check-compat.mjs vision", "# node tools/check-compat.mjs vision"),
      /run_vision: missing required command .* vision/u,
    ],
    [
      script.replace(
        "node tools/check-compat.mjs observation",
        "# node tools/check-compat.mjs observation",
      ),
      /run_observation: missing required command .* observation/u,
    ],
    [
      script.replace("  ensure_reviewed_npm\n", "  # ensure_reviewed_npm\n"),
      /run_helper: missing required command ensure_reviewed_npm/u,
    ],
    [
      script.replace("npm ci --ignore-scripts", "# npm ci --ignore-scripts"),
      /run_helper: missing required command npm ci --ignore-scripts/u,
    ],
    [
      script.replace(
        "node tools/check-engineering-policy.mjs",
        "# node tools/check-engineering-policy.mjs",
      ),
      /run_helper: missing required command .*check-engineering-policy/u,
    ],
    [
      script.replace("node tools/check-compat.mjs helper", "# node tools/check-compat.mjs helper"),
      /run_helper: missing required command .* helper/u,
    ],
    [
      script
        .replace("node tools/check-compat.mjs helper", "")
        .replace(
          "node tools/check-compat.mjs vision",
          "node tools/check-compat.mjs vision\n  node tools/check-compat.mjs helper",
        ),
      /run_helper: missing required command .* helper/u,
    ],
    [
      script.replace("helper) run_helper ;;", "helper) run_vision ;;"),
      /missing case dispatch for suite helper/u,
    ],
  ])) {
    const result = check({ [macCiScript]: mutatedScript });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  }
});
