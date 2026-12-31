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

/** @param {Record<string, string>} [changes] */
function check(changes = {}) {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-policy-"));
  const cwd = repo.path;
  execFileSync("git", ["init", "-q"], { cwd });
  symlinkSync(join(repoRoot, "node_modules"), join(cwd, "node_modules"), "dir");
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  const files = {
    "source.mjs": "export const safe = 1;\n",
    "types.d.mts": "export declare const safe: number;\n",
    [ci]: readFileSync(join(repoRoot, ci), "utf8"),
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
  const observation = "node tools/check-compat.mjs observation";
  for (const [command, override, value, expected] of /** @type {const} */ ([
    ["npm run check:static", "if", false, /required gate .* must not override if/u],
    ["npm run check:workflows", "shell", "bash", /required gate .* must not override shell/u],
    [
      observation,
      "working-directory",
      "/tmp",
      /required gate .* must not override working-directory/u,
    ],
    [observation, undefined, undefined, /missing required command .* observation/u],
    [
      "node tools/check-compat.mjs vision",
      undefined,
      undefined,
      /missing required command .* vision/u,
    ],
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
