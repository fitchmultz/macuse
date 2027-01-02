import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument, visit } from "yaml";
import { isObject } from "../../lib/guards.mjs";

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
      writeFileSync(join(cwd, file), contents, file === macCiScript ? { mode: 0o755 } : undefined);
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

nodeTest(
  "unified macOS CI call site, matrix forwarding, worker pin, and script contract are enforced",
  () => {
    const workflow = readFileSync(join(repoRoot, ci), "utf8");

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
        workflow.replace("profile: ${{ matrix.profile }}", "profile: macos-26"),
        /must pass with\.profile = \$\{\{ matrix\.profile \}\}/u,
      ],
      [
        workflow.replace("suite: ${{ matrix.suite }}", "suite: vision"),
        /must pass with\.suite = \$\{\{ matrix\.suite \}\}/u,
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
        /must pass with\.workflow = ci\.yml/u,
      ],
      [
        workflow.replace("mode: hosted-first", "mode: hosted-only"),
        /must pass with\.mode = hosted-first/u,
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

    const badShebang = check({ [macCiScript]: "#!/bin/sh\necho ok\n" });
    assert.equal(badShebang.status, 1, badShebang.stdout);
    assert.match(badShebang.stderr, /must start with a bash shebang/u);

    using nonExecRepo = mkdtempDisposableSync(join(tmpdir(), "macuse-policy-noexec-"));
    const cwd = nonExecRepo.path;
    execFileSync("git", ["init", "-q"], { cwd });
    symlinkSync(join(repoRoot, "node_modules"), join(cwd, "node_modules"), "dir");
    mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    writeFileSync(join(cwd, "source.mjs"), "export const safe = 1;\n");
    writeFileSync(join(cwd, "types.d.mts"), "export declare const safe: number;\n");
    writeFileSync(join(cwd, ci), workflow);
    writeFileSync(join(cwd, macCiScript), readFileSync(join(repoRoot, macCiScript), "utf8"));
    chmodSync(join(cwd, macCiScript), 0o644);
    writeFileSync(
      join(cwd, "tsconfig.json"),
      '{"compilerOptions":{"allowJs":true},"files":["source.mjs"]}',
    );
    writeFileSync(join(cwd, "tsconfig.declarations.json"), '{"files":["types.d.mts"]}');
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    execFileSync("git", ["add", "source.mjs"], { cwd });
    const nonExec = spawnSync(
      process.execPath,
      [join(repoRoot, "tools/check-engineering-policy.mjs")],
      {
        cwd,
        encoding: "utf8",
      },
    );
    assert.equal(nonExec.status, 1, nonExec.stdout);
    assert.match(nonExec.stderr, /must be executable/u);
  },
);

/**
 * @param {string} stubsDir
 * @param {string} expectedPm
 */
function writeMacCiStubs(stubsDir, expectedPm) {
  const toolStub = (/** @type {string} */ name) => `#!/usr/bin/env bash
set -euo pipefail
cmd="${name} $*"
printf '%s\\n' "$cmd" >> "$STUB_LOG"
if [[ -n "\${STUB_FAIL_CMD:-}" && "$cmd" == "$STUB_FAIL_CMD" ]]; then
  exit 42
fi
`;
  for (const name of ["xcrun", "xcodebuild"]) {
    writeFileSync(join(stubsDir, name), toolStub(name), { mode: 0o755 });
  }
  writeFileSync(
    join(stubsDir, "node"),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="node $*"
printf '%s\\n' "$cmd" >> "$STUB_LOG"
if [[ -n "\${STUB_FAIL_CMD:-}" && "$cmd" == "$STUB_FAIL_CMD" ]]; then
  exit 42
fi
if [[ "\${1:-}" == "-p" ]]; then
  printf '%s\\n' ${JSON.stringify(expectedPm)}
fi
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(stubsDir, "npm"),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="npm $*"
printf '%s\\n' "$cmd" >> "$STUB_LOG"
if [[ -n "\${STUB_FAIL_CMD:-}" && "$cmd" == "$STUB_FAIL_CMD" ]]; then
  exit 42
fi
if [[ "\${1:-}" == "--version" ]]; then
  printf '%s\\n' "\${STUB_NPM_VERSION}"
  exit 0
fi
if [[ "\${1:-}" == "exec" ]]; then
  prefix=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--prefix" ]]; then
      prefix="$arg"
      break
    fi
    prev="$arg"
  done
  mkdir -p "$prefix/bin"
  cat > "$prefix/bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cmd="reviewed-npm $*"
printf '%s\\n' "$cmd" >> "$STUB_LOG"
if [[ -n "\${STUB_FAIL_CMD:-}" && "$cmd" == "$STUB_FAIL_CMD" ]]; then
  exit 42
fi
EOF
  chmod 755 "$prefix/bin/npm"
fi
`,
    { mode: 0o755 },
  );
}

nodeTest("scripts/ci-mac.sh executes exact suite sequences and propagates failures", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "macuse-ci-mac-"));
  const stubsDir = join(dir.path, "stubs");
  const runnerTemp = join(dir.path, "runner-temp");
  mkdirSync(stubsDir);
  mkdirSync(runnerTemp);
  const pkg = /** @type {unknown} */ (
    JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))
  );
  assert.ok(isObject(pkg) && typeof pkg["packageManager"] === "string");
  const expectedPm = pkg["packageManager"];
  const expectedNpmVersion = expectedPm.replace(/^npm@/u, "");
  writeMacCiStubs(stubsDir, expectedPm);

  /** @param {string[]} args @param {{ npmVersion?: string; failCmd?: string }} [options] */
  const runSuite = (args, options = {}) => {
    const logPath = join(dir.path, `log-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(logPath, "");
    const result = spawnSync("bash", [join(repoRoot, macCiScript), ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        PATH: `${stubsDir}:/usr/bin:/bin`,
        RUNNER_TEMP: runnerTemp,
        STUB_LOG: logPath,
        STUB_NPM_VERSION: options.npmVersion ?? expectedNpmVersion,
        ...(options.failCmd === undefined ? {} : { STUB_FAIL_CMD: options.failCmd }),
      },
    });
    const commands = readFileSync(logPath, "utf8")
      .split(/\r?\n/u)
      .filter((line) => line !== "");
    return { result, commands };
  };

  const vision = runSuite(["vision"]);
  assert.equal(vision.result.status, 0, vision.result.stderr);
  assert.deepEqual(vision.commands, [
    "xcrun swiftc --version",
    "node tools/check-compat.mjs vision",
  ]);

  const observation = runSuite(["observation"]);
  assert.equal(observation.result.status, 0, observation.result.stderr);
  assert.deepEqual(observation.commands, [
    "xcrun swiftc --version",
    "node tools/check-compat.mjs observation",
  ]);

  const helperMatchingNpm = runSuite(["helper"]);
  assert.equal(helperMatchingNpm.result.status, 0, helperMatchingNpm.result.stderr);
  assert.deepEqual(helperMatchingNpm.commands, [
    "xcodebuild -version",
    "xcrun swiftc --version",
    'node -p require("./package.json").packageManager',
    "npm --version",
    "npm ci --ignore-scripts",
    "node tools/check-engineering-policy.mjs",
    "node tools/check-compat.mjs helper",
  ]);

  const helperStaleNpm = runSuite(["helper"], { npmVersion: "10.0.0" });
  assert.equal(helperStaleNpm.result.status, 0, helperStaleNpm.result.stderr);
  assert.equal(helperStaleNpm.commands.length, 8);
  assert.deepEqual(helperStaleNpm.commands.slice(0, 4), [
    "xcodebuild -version",
    "xcrun swiftc --version",
    'node -p require("./package.json").packageManager',
    "npm --version",
  ]);
  assert.match(
    helperStaleNpm.commands[4] ?? "",
    new RegExp(
      `^npm exec --yes --package=${expectedPm.replaceAll(".", "\\.")} -- npm install --global --prefix .+ --ignore-scripts ${expectedPm.replaceAll(".", "\\.")}$`,
      "u",
    ),
  );
  assert.deepEqual(helperStaleNpm.commands.slice(5), [
    "reviewed-npm ci --ignore-scripts",
    "node tools/check-engineering-policy.mjs",
    "node tools/check-compat.mjs helper",
  ]);
  assert.deepEqual(readdirSync(runnerTemp), []);

  for (const [suite, failCmd] of /** @type {const} */ ([
    ["vision", "node tools/check-compat.mjs vision"],
    ["observation", "node tools/check-compat.mjs observation"],
    ["helper", "node tools/check-engineering-policy.mjs"],
    ["helper", "node tools/check-compat.mjs helper"],
  ])) {
    const failed = runSuite([suite], { failCmd });
    assert.equal(failed.result.status, 42, `${suite} failing at ${failCmd}`);
    if (failCmd === "node tools/check-engineering-policy.mjs") {
      assert.equal(failed.commands.includes("node tools/check-compat.mjs helper"), false);
    }
  }

  assert.equal(runSuite([]).result.status, 1);
  assert.equal(runSuite(["unknown"]).result.status, 1);
});
