import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../check-waivers.mjs", import.meta.url));
const standards = /** @type {const} */ ([
  {
    slug: "agent-baseline",
    version: "v1.9",
    url: "https://fitchhub.com/standards/agent-baseline/v1.9.md",
  },
  {
    slug: "oxlint-oxfmt",
    version: "v6.5",
    url: "https://fitchhub.com/standards/oxlint-oxfmt/v6.5.md",
  },
]);
const waiver = Object.freeze({
  id: "fixture",
  rule: "agent-baseline/workflow-pin",
  scope: ".github/workflows/release.yml",
  approvedBy: "repo-owner",
  approvedAt: "2026-12-31",
  expiresOn: "2027-06-30",
  reason: "Fixture reusable workflow waiver.",
  compensatingCheck: "CI verifies resolved automation SHAs.",
});

/** @param {string} cwd @param {Record<string, unknown>} entry @param {string[]} [args] @param {readonly unknown[]} [references] */
function check(cwd, entry, args = [], references = standards) {
  writeFileSync(
    join(cwd, "record.json"),
    JSON.stringify({ standards: references, waivers: [entry] }),
  );
  return spawnSync(
    process.execPath,
    [script, "--file", "record.json", "--today", "2026-12-31", ...args],
    {
      cwd,
      encoding: "utf8",
    },
  );
}

nodeTest("waiver probes distinguish active, expired, broken, and removable waivers", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-waiver-probe-"));
  const cwd = repo.path;
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "tsconfig.json"), "{}");
  execFileSync("git", ["add", "tsconfig.json"], { cwd });
  for (const [code, expiresOn, expected] of /** @type {const} */ ([
    [1, "2027-06-30", undefined],
    [1, "2026-12-30", /expired/u],
    [2, "2027-06-30", /broken removalCommand exited 2/u],
    [0, "2027-06-30", /removalCommand/u],
  ])) {
    const result = check(
      cwd,
      {
        ...waiver,
        rule: "oxlint-oxfmt/skip-lib-check",
        scope: "tsconfig.json",
        expiresOn,
        removalCommand: `exit ${code}`,
      },
      ["--probe"],
    );
    assert.equal(result.status, expected === undefined ? 0 : 1, result.stderr);
    if (expected !== undefined) {
      assert.match(result.stderr, expected);
    }
  }
});

nodeTest("waiver records validate tracked scopes, decision metadata, and standards URLs", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "macuse-waiver-meta-"));
  const cwd = repo.path;
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  for (const file of [waiver.scope, ".github/workflows/untracked.yml"]) {
    writeFileSync(join(cwd, file), "name: Release\n");
  }
  writeFileSync(join(cwd, "scripts-gen.mjs"), "export {};\n");
  execFileSync("git", ["add", waiver.scope, "scripts-gen.mjs"], { cwd });

  for (const fields of [
    { decisionRef: "fixture", decidedBy: "delegate-reviewer" },
    {
      rule: "oxlint-oxfmt/skip-lib-check",
      scope: "scripts-gen.mjs",
      program: "generated-host-app",
      decisionRef: "https://example.com/decisions/1",
    },
    { rule: "agent-baseline/native-execution", scope: "." },
  ]) {
    const result = check(cwd, { ...waiver, ...fields });
    assert.equal(result.status, 0, result.stderr);
  }

  const exactWorkflow = /agent-baseline\/workflow-pin requires an exact/u;
  for (const [fields, expected] of /** @type {const} */ ([
    [{ scope: ".github/workflows" }, exactWorkflow],
    [{ scope: ".github/workflows/sub/a.yml" }, exactWorkflow],
    [{ scope: ".github/workflows/untracked.yml" }, /is not a Git-tracked workflow file/u],
    [{ decidedBy: "delegate-reviewer" }, /decisionRef: required when decidedBy is present/u],
    [{ decisionRef: "   " }, /decisionRef: must be a non-empty/u],
    [{ decisionRef: "fixture", decidedBy: "" }, /decidedBy: must be a non-empty/u],
    [{ program: " " }, /program: must be a non-empty/u],
  ])) {
    const result = check(cwd, { ...waiver, ...fields });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  }

  const [baseline, oxlint] = standards;
  const malformed = [{ ...baseline, url: "https:example.com" }, oxlint];
  const result = check(cwd, waiver, [], malformed);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /standards\[0\]\.url: must be a valid https:/u);
});
