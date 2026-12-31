import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

nodeTest("only a complete docs-only diff can skip macOS", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-scope-"));
  const cwd = repo.path;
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

  git("init", "-q", "--object-format=sha1");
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

nodeTest("a main push can cancel only older commits in its own verification workflow", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-prune-"));
  const cwd = repo.path;
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=CI Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "--object-format=sha1");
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
  /** @param {string} workflow @param {string} [event] @param {string} [branch] */
  const prune = (workflow, event = "push", branch = "main") => {
    writeFileSync(cancelled, "");
    execFileSync("bash", [join(repoRoot, ".github/scripts/ci-prune.sh")], {
      cwd,
      env: {
        ...process.env,
        PATH: [cwd, process.env["PATH"] ?? ""].join(delimiter),
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: `refs/heads/${branch}`,
        GITHUB_REPOSITORY: "example/macuse",
        GITHUB_SHA: current,
        WORKFLOW: workflow,
        WORKFLOW_REF: `example/macuse/.github/workflows/${workflow}@refs/heads/main`,
        RUNS: runs,
        CANCELLED: cancelled,
      },
    });
    return readFileSync(cancelled, "utf8").trim().split("\n").filter(Boolean).sort();
  };
  const cancelFirst = "repos/example/macuse/actions/runs/20/cancel";
  const cancelOlder = "repos/example/macuse/actions/runs/30/cancel";
  for (const workflow of ["ci.yml", "pi-compatibility.yml"]) {
    assert.deepEqual(prune(workflow), [cancelFirst, cancelOlder], workflow);
  }
  assert.deepEqual(prune("npm-release.yml"), []);
  assert.deepEqual(prune("ci.yml", "pull_request"), []);
  assert.deepEqual(prune("ci.yml", "push", "topic"), []);
});
