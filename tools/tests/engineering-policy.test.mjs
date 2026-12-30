import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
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
import { checkPolicyConfig, isSwift6 } from "../engineering-policy-config.mjs";
import { checkCoverage, projectFiles } from "../engineering-policy-coverage.mjs";
import {
  checkDirectives,
  checkManifestInventory,
  checkNativePragmas,
  checkWaiverExpiry,
  loadWaivers,
  parseActiveQxHeadings,
  parseManifestSite,
} from "../engineering-policy-directives.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function expectRecord(value) {
  if (!isRecord(value)) {
    throw new Error("Expected JSON object");
  }
  return value;
}

/** @param {unknown} value @returns {unknown[]} */
function expectArray(value) {
  if (!Array.isArray(value)) {
    throw new Error("Expected JSON array");
  }
  return value;
}

/** @returns {string} */
function createPolicyWorkspace() {
  const workspace = mkdtempSync(join(tmpdir(), "macuse-policy-test-"));
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file !== "");
  for (const relativePath of files) {
    const source = join(repoRoot, relativePath);
    if (!existsSync(source)) {
      continue;
    }
    const target = join(workspace, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  symlinkSync(join(repoRoot, "node_modules"), join(workspace, "node_modules"), "dir");
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  return workspace;
}

/** @param {string} workspace */
function runPolicy(workspace) {
  return spawnSync(process.execPath, ["tools/check-engineering-policy.mjs"], {
    cwd: workspace,
    encoding: "utf8",
  });
}

/** @param {string} workspace @param {RegExp} pattern */
function assertPolicyFails(workspace, pattern) {
  const previous = process.cwd();
  try {
    process.chdir(workspace);
    assert.throws(() => {
      const files = projectFiles();
      const waivers = loadWaivers();
      checkPolicyConfig(waivers);
      checkCoverage(files);
      checkDirectives(files, waivers, { verifyActiveOverrides: false });
    }, pattern);
  } finally {
    process.chdir(previous);
  }
}

/**
 * @param {string} workspace
 * @param {string} relativePath
 * @param {string} nextContent
 * @param {() => void} fn
 */
function withTempFile(workspace, relativePath, nextContent, fn) {
  const fullPath = join(workspace, relativePath);
  const hadFile = existsSync(fullPath);
  const previous = hadFile ? readFileSync(fullPath, "utf8") : undefined;
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, nextContent);
  try {
    fn();
  } finally {
    if (previous !== undefined) {
      writeFileSync(fullPath, previous);
    } else {
      rmSync(fullPath, { force: true });
    }
  }
}

/**
 * @param {string} workspace
 * @param {string} relativePath
 * @param {(current: Record<string, unknown>) => Record<string, unknown>} transform
 * @param {() => void} fn
 */
function withJsonEdit(workspace, relativePath, transform, fn) {
  const original = readFileSync(join(workspace, relativePath), "utf8");
  const parsed = /** @type {unknown} */ (JSON.parse(original));
  const updated = JSON.stringify(transform(expectRecord(parsed)), null, 2);
  withTempFile(workspace, relativePath, `${updated}\n`, fn);
}

/**
 * @param {string} workspace
 * @param {string} relativePath
 * @param {string} search
 * @param {string} replacement
 * @param {() => void} fn
 */
function withTextEdit(workspace, relativePath, search, replacement, fn) {
  const original = readFileSync(join(workspace, relativePath), "utf8");
  assert.ok(original.includes(search), `Missing anchor ${search} in ${relativePath}`);
  withTempFile(workspace, relativePath, original.replace(search, replacement), fn);
}

/**
 * @param {Record<string, unknown>} lintConfig
 * @param {(ruleOptions: Record<string, unknown>) => Record<string, unknown>} updateOptions
 * @returns {Record<string, unknown>}
 */
function withRootFloatingPromises(lintConfig, updateOptions) {
  const rules = expectRecord(lintConfig.rules);
  const current = expectArray(rules["typescript/no-floating-promises"]);
  const nextOptions = updateOptions(expectRecord(current[1]));
  return {
    ...lintConfig,
    rules: {
      ...rules,
      "typescript/no-floating-promises": [current[0], nextOptions],
    },
  };
}

/**
 * @param {Record<string, unknown>} lintConfig
 * @param {(firstOverride: Record<string, unknown>) => Record<string, unknown>} updateOverride
 * @returns {Record<string, unknown>}
 */
function withFirstOverride(lintConfig, updateOverride) {
  const overrides = expectArray(lintConfig.overrides);
  const first = expectRecord(overrides[0]);
  return {
    ...lintConfig,
    overrides: [updateOverride(first), ...overrides.slice(1)],
  };
}

nodeTest(
  "manifest inventory enforces unique entries, active headings, retired IDs, and forbidden rules",
  () => {
    const entry = {
      path: "tools/example.mjs",
      rule: "no-param-reassign",
      id: "QX-900",
      owner: "guarded",
      conditions: [],
      operation: "value.field = 1;",
    };
    const maintained = new Set(["tools/example.mjs"]);
    const records = "### QX-900: Fixture\n";
    assert.doesNotThrow(() => checkManifestInventory([entry], maintained, records, []));
    assert.throws(
      () => checkManifestInventory([entry, entry], maintained, records, []),
      /Duplicate/,
    );
    assert.throws(
      () => checkManifestInventory([entry], new Set(["tools/other.mjs"]), records, []),
      /unowned or missing source/,
    );
    assert.throws(
      () => checkManifestInventory([entry], maintained, "### QX-901: Other\n", []),
      /Missing decision record for QX-900/,
    );
    assert.throws(
      () =>
        checkManifestInventory(
          [entry],
          maintained,
          "### QX-900: Fixture\n### QX-901: Orphan\n",
          [],
        ),
      /Orphaned decision record without active manifest entry: QX-901/,
    );
    assert.throws(
      () =>
        checkManifestInventory(
          [{ ...entry, id: "QX-002" }],
          maintained,
          "### QX-002: Retired\n",
          [],
        ),
      /retired exception ID QX-002/,
    );
    assert.throws(
      () =>
        checkManifestInventory(
          [{ ...entry, rule: "repo-policy/no-nested-node-test" }],
          maintained,
          records,
          [],
        ),
      /cannot waive policy rule/,
    );
    assert.deepEqual(
      [
        ...parseActiveQxHeadings(
          "```md\n```still-fenced\n### QX-999: In fence\n```\n   ### QX-900: Real\n",
        ),
      ],
      ["QX-900"],
    );
    assert.deepEqual(
      [...parseActiveQxHeadings("```js`bad\n### QX-901: Not fenced\n```\n")],
      ["QX-901"],
    );
    assert.throws(() => parseActiveQxHeadings("### QX-900 Missing colon\n"), /Malformed/);
    assert.throws(
      () => parseActiveQxHeadings("### QX-900: One\n### QX-900: Two\n"),
      /Duplicate exception heading/,
    );
    for (const field of ["path", "rule", "owner", "operation"]) {
      for (const blank of ["", "   \t"]) {
        assert.throws(
          () => parseManifestSite({ ...entry, [field]: blank }),
          /Invalid directive inventory entry/,
        );
      }
    }
  },
);

nodeTest("isSwift6 requires exactly one -swift-version 6 entry", () => {
  assert.equal(isSwift6(["swiftc", "-swift-version", "6"]), true);
  assert.equal(isSwift6(["swiftc", "-swift-version", "5"]), false);
  assert.equal(isSwift6(["swiftc", "-swift-version"]), false);
  assert.equal(isSwift6(["swiftc", "-swift-version", "6", "-swift-version", "5"]), false);
  assert.equal(isSwift6(["swiftc", "-swift-version", "6", "-swift-version", "6"]), false);
  assert.equal(isSwift6(["swiftc", "-warnings-as-errors"]), false);
});

nodeTest("Oxlint waivers can only change their declared rule", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "macuse-waiver-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "waivers.json");
  const waivers = loadWaivers();
  const waiver = waivers.find((entry) => entry.kind === "oxlint-override");
  assert.ok(waiver);
  for (const rules of [{ ...waiver.rules, "no-eval": "off" }, { "no-eval": "off" }, {}]) {
    waiver.rules = rules;
    writeFileSync(path, JSON.stringify(waivers));
    assert.throws(() => loadWaivers(path), /rules must contain only/);
    assert.throws(() => checkPolicyConfig(waivers), /rules must contain only/);
  }
});

nodeTest("native policy checks diagnostic ignores only in C and Objective-C code", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "macuse-pragma-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.cwd();
  try {
    process.chdir(dir);
    for (const path of ["native/Test.h", "native/Test.m", "native/Test.mm", "native/Test.c"]) {
      const literal = String.raw`const char *s = "_Pragma(\"clang diagnostic ignored\")";`;
      withTempFile(dir, path, literal, () => checkNativePragmas([path], []));
      for (const pragma of [
        '#pragma GCC diagnostic ignored "-Wdeprecated-declarations"',
        String.raw`#define HIDE _Pragma("clang diagnostic ignored \"-Wdeprecated-declarations\"")`,
        String.raw`_Pragma(L"clang diagnostic ignored \"-Wdeprecated-declarations\"")`,
        String.raw`_Pragma(u8"clang diagnostic ignored \"-Wdeprecated-declarations\"")`,
        "#define DO_PRAGMA(x) _Pragma(#x)",
        "#define CALL_PRAGMA _Pragma(DYNAMIC_PRAGMA)",
      ]) {
        withTempFile(dir, path, `${literal}\n${pragma}`, () => {
          assert.throws(() => checkNativePragmas([path], []), /Unregistered Clang diagnostic/);
        });
      }
      withTempFile(dir, path, '_Pragma("once")\n', () => checkNativePragmas([path], []));
    }
    const mmPath = "native/RawString.mm";
    withTempFile(
      dir,
      mmPath,
      'const char *s = R"delim(\n#pragma clang diagnostic ignored "-Wdeprecated-declarations"\n)delim";\n',
      () => checkNativePragmas([mmPath], []),
    );
    withTempFile(
      dir,
      mmPath,
      'const char *s = R"(quote " /*)";\n#pragma clang diagnostic ignored "-Wdeprecated-declarations"\n',
      () => {
        assert.throws(() => checkNativePragmas([mmPath], []), /Unregistered Clang diagnostic/);
      },
    );
    withTempFile(
      dir,
      mmPath,
      'void f() { _Pragma(R"(clang diagnostic ignored "-Wdeprecated-declarations")"); }\n',
      () => {
        assert.throws(() => checkNativePragmas([mmPath], []), /Unregistered Clang diagnostic/);
      },
    );
    for (const path of [
      "native/Test.swift",
      "lib/helper-install.swift",
      "tools/fixtures/test.swift",
    ]) {
      const swift =
        'let example = """\n#pragma GCC diagnostic ignored "-Wdeprecated-declarations"\n"""';
      withTempFile(dir, path, swift, () => checkNativePragmas([path], []));
    }
  } finally {
    process.chdir(previous);
  }
});

nodeTest("waiver expiry and native pragma checks fail on expired, stale, or extra waivers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "macuse-waiver-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const releasePath = join(dir, "release.json");
  const pinned = `helper-${"a".repeat(64)}`;
  const drifted = `helper-${"b".repeat(64)}`;
  writeFileSync(releasePath, JSON.stringify({ tag: drifted }));

  /** @type {import("../engineering-policy-directives.mjs").WaiverEntry} */
  const dateWaiver = {
    id: "QX-910",
    kind: "native-pragma",
    path: "native/Test.h",
    pragma: "-Wdeprecated-declarations",
    expiry: { type: "date", onOrBefore: "2026-12-01", reason: "Past deadline." },
  };
  assert.doesNotThrow(() => checkWaiverExpiry(dateWaiver, { today: "2026-12-01" }));
  assert.throws(() => checkWaiverExpiry(dateWaiver, { today: "2026-12-02" }), /expired on/);

  /** @type {import("../engineering-policy-directives.mjs").WaiverEntry} */
  const tagWaiver = {
    id: "QX-911",
    kind: "compiler-flag",
    path: "lib/helper-build.mjs",
    exportName: "helperSwiftArgs",
    expectedArgs: ["swiftc"],
    expiry: {
      type: "release-tag-unchanged",
      manifest: releasePath,
      pinnedTag: pinned,
      reason: "Expires on new helper release.",
    },
  };
  assert.throws(() => checkWaiverExpiry(tagWaiver), /tag changed from/);

  /** @type {import("../engineering-policy-directives.mjs").WaiverEntry} */
  const swiftWaiver = {
    id: "QX-912",
    kind: "native-pragma",
    path: "native/Test.h",
    pragma: "-Wdeprecated-declarations",
    expiry: {
      type: "swift-min-version",
      minVersion: "6.4.0",
      observedCiVersion: "6.3.0",
      reason: "Needs Swift 6.4 on CI.",
    },
  };
  assert.doesNotThrow(() => checkWaiverExpiry(swiftWaiver, { ciSwiftVersion: "6.3.0" }));
  assert.throws(
    () => checkWaiverExpiry(swiftWaiver, { ciSwiftVersion: "6.4.0" }),
    /macOS CI Swift 6\.4\.0 meets 6\.4\.0/,
  );

  const previous = process.cwd();
  try {
    process.chdir(dir);
    mkdirSync(join(dir, "native"), { recursive: true });
    const header = "native/Test.h";
    writeFileSync(
      join(dir, header),
      '#pragma clang diagnostic ignored "-Wdeprecated-declarations"\n',
    );
    assert.doesNotThrow(() => checkNativePragmas([header], [swiftWaiver]));
    assert.throws(() => checkNativePragmas([header], []), /Unregistered Clang diagnostic/);
    writeFileSync(
      join(dir, header),
      '#pragma clang/*x*/diagnostic ignored "-Wdeprecated-declarations"\n',
    );
    assert.doesNotThrow(() => checkNativePragmas([header], [swiftWaiver]));
    assert.throws(() => checkNativePragmas([header], []), /Unregistered Clang diagnostic/);
    writeFileSync(
      join(dir, header),
      '#pragma clang diagnostic \\\nignored "-Wdeprecated-declarations"\n',
    );
    assert.doesNotThrow(() => checkNativePragmas([header], [swiftWaiver]));
    assert.throws(() => checkNativePragmas([header], []), /Unregistered Clang diagnostic/);
    writeFileSync(
      join(dir, header),
      'const char *s = "/*";\n#pragma clang diagnostic ignored "-Wdeprecated-declarations"\n',
    );
    assert.doesNotThrow(() => checkNativePragmas([header], [swiftWaiver]));
    assert.throws(() => checkNativePragmas([header], []), /Unregistered Clang diagnostic/);
    writeFileSync(
      join(dir, header),
      [
        '#pragma clang diagnostic ignored "-Wdeprecated-declarations"',
        '#pragma clang diagnostic ignored "-Wdeprecated-declarations"',
      ].join("\n"),
    );
    assert.throws(
      () => checkNativePragmas([header], [swiftWaiver]),
      /Unexpected extra Clang diagnostic/,
    );
    writeFileSync(join(dir, header), "int ok(void) { return 0; }\n");
    assert.throws(() => checkNativePragmas([header], [swiftWaiver]), /Stale native pragma waiver/);

    symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"), "dir");
    mkdirSync(join(dir, "tools"), { recursive: true });
    copyFileSync(
      join(repoRoot, "tools/oxlint-suppressions-plugin.mjs"),
      join(dir, "tools/oxlint-suppressions-plugin.mjs"),
    );
    copyFileSync(
      join(repoRoot, "tools/engineering-policy-directives.mjs"),
      join(dir, "tools/engineering-policy-directives.mjs"),
    );
    mkdirSync(join(dir, "configs"), { recursive: true });
    mkdirSync(join(dir, "docs/reference"), { recursive: true });
    writeFileSync(join(dir, "configs/engineering-directive-sites.json"), "[]\n");
    writeFileSync(
      join(dir, "docs/reference/engineering-standard-records.md"),
      "### QX-913: Stale\n",
    );
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, allowJs: true, checkJs: true, noEmit: true },
        include: ["tools/**/*.mjs"],
      }),
    );
    writeFileSync(join(dir, "tools/clean.mjs"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, ".oxlintrc.json"),
      JSON.stringify({
        plugins: ["eslint", "typescript"],
        jsPlugins: ["./tools/oxlint-suppressions-plugin.mjs"],
        options: { typeAware: true, denyWarnings: true },
        rules: {
          "repo-policy/no-disables": "error",
          "max-lines": ["error", { max: 1000, skipBlankLines: true, skipComments: true }],
        },
        overrides: [{ files: ["tools/clean.mjs"], rules: { "max-lines": ["error", 1200] } }],
      }),
    );
    /** @type {import("../engineering-policy-directives.mjs").WaiverEntry} */
    const staleOverride = {
      id: "QX-913",
      kind: "oxlint-override",
      rule: "max-lines",
      files: ["tools/clean.mjs"],
      rules: { "max-lines": ["error", 1200] },
      expiry: { type: "oxlint-override-active", reason: "No longer needed." },
    };
    assert.throws(
      () => checkWaiverExpiry(staleOverride),
      /Waiver QX-913 is stale: removing override produced 0 max-lines diagnostics/,
    );
    const missingFileWaiver = {
      ...staleOverride,
      files: ["tools/missing.mjs"],
    };
    assert.throws(
      () => checkWaiverExpiry(missingFileWaiver),
      /Waiver QX-913: missing waived file tools\/missing\.mjs/,
    );
    writeFileSync(join(dir, "tools/dirty.mjs"), "var bad = 1;\nexport { bad };\n");
    writeFileSync(
      join(dir, ".oxlintrc.json"),
      JSON.stringify({
        plugins: ["eslint", "typescript"],
        jsPlugins: ["./tools/oxlint-suppressions-plugin.mjs"],
        options: { typeAware: true, denyWarnings: true },
        rules: {
          "repo-policy/no-disables": "error",
          "no-var": "error",
        },
        overrides: [
          { files: ["./tools/dirty.mjs"], rules: { "no-var": "off" } },
          { files: ["tools/dirt?.mjs"], rules: { "no-var": "off" } },
          { files: ["tools/[d]irty.mjs"], rules: { "no-var": "off" } },
          { files: ["tools/{dirty,other}.mjs"], rules: { "no-var": "off" } },
        ],
      }),
    );
    for (const files of [
      ["./tools/dirty.mjs"],
      ["tools/dirt?.mjs"],
      ["tools/[d]irty.mjs"],
      ["tools/{dirty,other}.mjs"],
    ]) {
      /** @type {import("../engineering-policy-directives.mjs").WaiverEntry} */
      const activeWaiver = {
        id: "QX-913",
        kind: "oxlint-override",
        rule: "no-var",
        files,
        rules: { "no-var": "off" },
        expiry: { type: "oxlint-override-active", reason: "Active test waiver." },
      };
      assert.doesNotThrow(() => checkWaiverExpiry(activeWaiver));
    }
    writeFileSync(
      join(dir, ".oxlintrc.json"),
      JSON.stringify({
        plugins: ["eslint"],
        jsPlugins: ["./tools/nonexistent-plugin.mjs"],
        rules: { "no-var": "error" },
        overrides: [{ files: ["tools/dirty.mjs"], rules: { "no-var": "off" } }],
      }),
    );
    /** @type {import("../engineering-policy-directives.mjs").WaiverEntry} */
    const brokenProbeWaiver = {
      id: "QX-913",
      kind: "oxlint-override",
      rule: "no-var",
      files: ["tools/dirty.mjs"],
      rules: { "no-var": "off" },
      expiry: { type: "oxlint-override-active", reason: "Active test waiver." },
    };
    assert.throws(
      () => checkWaiverExpiry(brokenProbeWaiver),
      /Waiver QX-913: oxlint probe exited 1 with invalid JSON output.*Failed to load JS plugin/s,
    );
    const stderrDir = mkdtempSync(join(tmpdir(), "macuse-waiver-stderr-"));
    try {
      mkdirSync(join(stderrDir, "node_modules", ".bin"), { recursive: true });
      mkdirSync(join(stderrDir, "tools"), { recursive: true });
      writeFileSync(join(stderrDir, "tools/dirty.mjs"), "var bad = 1;\n");
      writeFileSync(
        join(stderrDir, ".oxlintrc.json"),
        JSON.stringify({
          plugins: ["eslint"],
          rules: { "no-var": "error" },
          overrides: [{ files: ["tools/dirty.mjs"], rules: { "no-var": "off" } }],
        }),
      );
      writeFileSync(
        join(stderrDir, "node_modules/.bin/oxlint"),
        "#!/bin/sh\necho 'oxlint fatal stderr' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      process.chdir(stderrDir);
      assert.throws(
        () => checkWaiverExpiry(brokenProbeWaiver),
        /Waiver QX-913: oxlint probe exited 1 with invalid JSON output.*oxlint fatal stderr/,
      );
    } finally {
      process.chdir(dir);
      rmSync(stderrDir, { recursive: true, force: true });
    }
    const badComboPath = join(dir, "bad-waivers.json");
    writeFileSync(
      badComboPath,
      JSON.stringify([
        {
          id: "QX-914",
          kind: "native-pragma",
          path: "native/Test.h",
          pragma: "-Wdeprecated-declarations",
          expiry: { type: "oxlint-override-active", reason: "Incompatible." },
        },
      ]),
    );
    assert.throws(
      () => loadWaivers(badComboPath),
      /incompatible expiry oxlint-override-active for native-pragma/,
    );
    for (const invalidWaiver of [
      {
        id: "QX-914",
        kind: "native-pragma",
        path: "native/Test.h",
        pragma: "-Wdeprecated-declarations",
        expiry: { type: "date", onOrBefore: "2099-01-01", reason: "   " },
      },
      {
        id: "QX-914",
        kind: "native-pragma",
        path: "  ",
        pragma: "-Wdeprecated-declarations",
        expiry: { type: "date", onOrBefore: "2099-01-01", reason: "Valid reason." },
      },
      {
        id: "QX-914",
        kind: "oxlint-override",
        rule: "   ",
        files: ["tools/clean.mjs"],
        rules: { "   ": "off" },
        expiry: { type: "oxlint-override-active", reason: "Valid reason." },
      },
    ]) {
      writeFileSync(badComboPath, JSON.stringify([invalidWaiver]));
      assert.throws(() => loadWaivers(badComboPath), /Waiver QX-914: invalid/);
    }
  } finally {
    process.chdir(previous);
  }
});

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
        PATH: [cwd, process.env.PATH ?? ""].join(delimiter),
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
  "check-engineering-policy validates clean workspaces and rejects policy regressions",
  async (t) => {
    const workspace = createPolicyWorkspace();
    t.after(() => rmSync(workspace, { recursive: true, force: true }));

    await t.test("new portable tests join acceptance without editing policy", () => {
      withTempFile(workspace, "tools/tests/new-portable.test.mjs", "export {};\n", () => {
        const result = runPolicy(workspace);
        assert.equal(result.status, 0, result.stderr);
        assert.match(
          result.stdout,
          /Engineering policy, project coverage, waivers, and directive inventory verified\./,
        );
      });
    });

    await t.test("rejects downgraded lint category and disabled typeAware", () => {
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          categories: { ...expectRecord(config.categories), correctness: "warn" },
        }),
        () =>
          assertPolicyFails(
            workspace,
            /Oxlint category correctness: policy mismatch \(expected 'deny', got 'warn'\)/,
          ),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          options: { ...expectRecord(config.options), typeAware: false },
        }),
        () => assertPolicyFails(workspace, /Oxlint typeAware: policy mismatch/),
      );
    });

    await t.test("rejects repeated root plugin, retired rules, and locked override drift", () => {
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) =>
          withFirstOverride(config, (override) => ({ ...override, plugins: ["typescript"] })),
        () => assertPolicyFails(workspace, /Oxlint override repeats root plugins: typescript/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          rules: { ...expectRecord(config.rules), "max-statements": ["error", 20] },
        }),
        () =>
          assertPolicyFails(
            workspace,
            /Oxlint root rules must not retain retired rule max-statements/,
          ),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) =>
          withFirstOverride(config, (override) => ({
            ...override,
            rules: { ...expectRecord(override.rules), "max-lines-per-function": ["error", 50] },
          })),
        () =>
          assertPolicyFails(
            workspace,
            /Oxlint override must not reintroduce retired rule max-lines-per-function/,
          ),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => {
          const overrides = expectArray(config.overrides);
          return {
            ...config,
            overrides: [overrides[0], overrides[2], overrides[1], ...overrides.slice(3)],
          };
        },
        () => assertPolicyFails(workspace, /Oxlint override order: policy mismatch/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => {
          const overrides = expectArray(config.overrides);
          return {
            ...config,
            overrides: [...overrides, { files: ["tools/extra.mjs"], rules: { "no-var": "off" } }],
          };
        },
        () => assertPolicyFails(workspace, /Unregistered Oxlint override for tools\/extra\.mjs/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => {
          const overrides = expectArray(config.overrides);
          const declOverride = expectRecord(overrides[4]);
          return { ...config, overrides: [...overrides, declOverride] };
        },
        () => assertPolicyFails(workspace, /Duplicate Oxlint standard override for declarations/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => {
          const overrides = expectArray(config.overrides);
          const updated = overrides.map((entry, idx) => {
            if (idx !== 4) {
              return entry;
            }
            const record = expectRecord(entry);
            return Object.assign({}, record, {
              rules: Object.assign({}, expectRecord(record.rules), { "no-var": "off" }),
            });
          });
          return { ...config, overrides: updated };
        },
        () =>
          assertPolicyFails(
            workspace,
            /Oxlint standard override rules for declarations: policy mismatch/,
          ),
      );
    });

    await t.test("rejects nodeTest floating-promise allowance moved to root", () => {
      for (const allowForKnownSafeCalls of [
        [{ from: "package", package: "node:test", name: ["nodeTest"] }],
        [
          { from: "package", package: "other", name: ["safe"] },
          { from: "package", package: "node:test", name: ["nodeTest"] },
        ],
        [{ from: "package", package: "node:test", name: ["other", "nodeTest"] }],
        [{ from: "package", package: "node:test", name: "nodeTest" }],
      ]) {
        withJsonEdit(
          workspace,
          ".oxlintrc.json",
          (config) =>
            withRootFloatingPromises(config, (options) => ({
              ...options,
              allowForKnownSafeCalls,
            })),
          () =>
            assertPolicyFails(
              workspace,
              /node:test floating-promise allowance must be scoped to test overrides/,
            ),
        );
      }
    });

    await t.test("names waiver IDs missing from overridePrecedenceOrder", () => {
      const unorderedWaiver = {
        id: "QX-916",
        kind: "oxlint-override",
        rule: "no-var",
        files: ["tools/extra-waived.mjs"],
        rules: { "no-var": "off" },
        expiry: {
          type: "date",
          onOrBefore: "2099-01-01",
          reason: "Test unordered waiver diagnostic.",
        },
      };
      const existingWaivers = expectArray(
        JSON.parse(readFileSync(join(workspace, "configs/engineering-waivers.json"), "utf8")),
      );
      withTempFile(
        workspace,
        "configs/engineering-waivers.json",
        `${JSON.stringify([...existingWaivers, unorderedWaiver], null, 2)}\n`,
        () => {
          withJsonEdit(
            workspace,
            ".oxlintrc.json",
            (config) => ({
              ...config,
              overrides: [
                ...expectArray(config.overrides),
                { files: unorderedWaiver.files, rules: unorderedWaiver.rules },
              ],
            }),
            () =>
              assertPolicyFails(
                workspace,
                /Oxlint override waiver\(s\) missing from overridePrecedenceOrder: QX-916/,
              ),
          );
        },
      );
    });

    await t.test("rejects missing native JS policy plugin or weakened policy rules", () => {
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({ ...config, jsPlugins: [] }),
        () => assertPolicyFails(workspace, /Oxlint missing required JS plugin/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          rules: { ...expectRecord(config.rules), "repo-policy/no-disables": "off" },
        }),
        () => assertPolicyFails(workspace, /Oxlint root rule repo-policy\/no-disables/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          rules: { ...expectRecord(config.rules), "repo-policy/no-nested-node-test": "warn" },
        }),
        () => assertPolicyFails(workspace, /Oxlint root rule repo-policy\/no-nested-node-test/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) =>
          withFirstOverride(config, (override) => ({
            ...override,
            jsPlugins: [],
          })),
        () => assertPolicyFails(workspace, /Oxlint override must not reconfigure jsPlugins/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) =>
          withFirstOverride(config, (override) => ({
            ...override,
            rules: { ...expectRecord(override.rules), "repo-policy/no-disables": "off" },
          })),
        () =>
          assertPolicyFails(
            workspace,
            /Oxlint override must not weaken or disable repo-policy\/no-disables/,
          ),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) =>
          withFirstOverride(config, (override) => ({
            ...override,
            rules: { ...expectRecord(override.rules), "repo-policy/no-disables": "error" },
          })),
        () => assertPolicyFails(workspace, /Oxlint waiver override QX-012: policy mismatch/),
      );
    });

    await t.test("rejects unreviewed nested config and omitted maintained files", () => {
      withTempFile(workspace, "oxlint-suppressions.json", "{}\n", () =>
        assertPolicyFails(workspace, /Bulk Oxlint suppressions/),
      );
      withTempFile(workspace, "lib/.oxlintrc.json", "{}\n", () =>
        assertPolicyFails(workspace, /Unreviewed nested configuration: lib\/\.oxlintrc\.json/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          ignorePatterns: [...expectArray(config.ignorePatterns), "lib/tools.mjs"],
        }),
        () =>
          assertPolicyFails(workspace, /Oxlint scope missing maintained source: lib\/tools\.mjs/),
      );
      withJsonEdit(
        workspace,
        "tsconfig.json",
        (config) => ({
          ...config,
          exclude: [...expectArray(config.exclude), "lib/tools.mjs"],
        }),
        () =>
          assertPolicyFails(workspace, /Compiler root missing maintained source: lib\/tools\.mjs/),
      );
    });

    await t.test("rejects weakened compiler options in source and declaration projects", () => {
      withJsonEdit(
        workspace,
        "tsconfig.json",
        (config) => ({
          ...config,
          compilerOptions: { ...expectRecord(config.compilerOptions), strict: false },
        }),
        () => assertPolicyFails(workspace, /Compiler option strict must be enabled/),
      );
      withJsonEdit(
        workspace,
        "tsconfig.json",
        (config) => ({
          ...config,
          compilerOptions: { ...expectRecord(config.compilerOptions), erasableSyntaxOnly: false },
        }),
        () => assertPolicyFails(workspace, /Compiler option erasableSyntaxOnly must be enabled/),
      );
      withJsonEdit(
        workspace,
        "tsconfig.json",
        (config) => ({
          ...config,
          compilerOptions: { ...expectRecord(config.compilerOptions), checkJs: false },
        }),
        () =>
          assertPolicyFails(
            workspace,
            /Compiler JavaScript, declaration, or semantic checking is reduced/,
          ),
      );
      withJsonEdit(
        workspace,
        "tsconfig.declarations.json",
        (config) => ({
          ...config,
          compilerOptions: { ...expectRecord(config.compilerOptions), skipLibCheck: true },
        }),
        () =>
          assertPolicyFails(
            workspace,
            /Compiler JavaScript, declaration, or semantic checking is reduced/,
          ),
      );
    });

    await t.test("rejects altered package scripts and CI workflow contracts", () => {
      withJsonEdit(
        workspace,
        "package.json",
        (pkg) => ({
          ...pkg,
          scripts: { ...expectRecord(pkg.scripts), lint: "oxlint ." },
        }),
        () => assertPolicyFails(workspace, /package script lint: policy mismatch/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          rules: { ...expectRecord(config.rules), "max-params": ["error", { max: 4 }] },
        }),
        () => assertPolicyFails(workspace, /Oxlint root rule max-params: policy mismatch/),
      );
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) => ({
          ...config,
          rules: {
            ...expectRecord(config.rules),
            "import/no-cycle": ["error", { ignoreTypes: false }],
          },
        }),
        () => assertPolicyFails(workspace, /Oxlint root rule import\/no-cycle: policy mismatch/),
      );
      withTempFile(
        workspace,
        "configs/engineering-waivers.json",
        `${JSON.stringify(
          [
            ...expectArray(
              JSON.parse(readFileSync(join(workspace, "configs/engineering-waivers.json"), "utf8")),
            ),
            {
              id: "QX-915",
              kind: "compiler-flag",
              path: "lib/other.mjs",
              exportName: "otherArgs",
              expectedArgs: ["swiftc"],
              expiry: {
                type: "date",
                onOrBefore: "2099-01-01",
                reason: "Test retired compiler-flag waiver rejection.",
              },
            },
          ],
          null,
          2,
        )}\n`,
        () =>
          assertPolicyFails(
            workspace,
            /Retired\/unexpected compiler-flag waiver\(s\) with Swift 6 active: QX-915/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "        run: node tools/check-engineering-policy.mjs",
        "        continue-on-error: true\n        run: node tools/check-engineering-policy.mjs",
        () =>
          assertPolicyFails(
            workspace,
            /CI native-hosts job must run node tools\/check-engineering-policy\.mjs/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "        run: npm audit --package-lock-only",
        "        shell: bash\n        run: npm audit --package-lock-only",
        () =>
          assertPolicyFails(
            workspace,
            /CI contracts job must audit the committed lockfile with npm audit/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "        run: npm audit --package-lock-only",
        "        working-directory: .\n        run: npm audit --package-lock-only",
        () =>
          assertPolicyFails(
            workspace,
            /CI contracts job must audit the committed lockfile with npm audit/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "      - run: npm run check:static",
        "      - run: npm run check:static\n        working-directory: .",
        () =>
          assertPolicyFails(
            workspace,
            /CI contracts acceptance step may not skip or ignore failure/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "        run: node tools/check-engineering-policy.mjs",
        "        working-directory: .\n        run: node tools/check-engineering-policy.mjs",
        () =>
          assertPolicyFails(
            workspace,
            /CI native-hosts job must run node tools\/check-engineering-policy\.mjs/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "jobs:\n",
        "defaults:\n  run:\n    shell: bash\njobs:\n",
        () => assertPolicyFails(workspace, /CI workflow may not override defaults\.run\.shell/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "jobs:\n",
        "defaults:\n  run:\n    working-directory: .\njobs:\n",
        () =>
          assertPolicyFails(
            workspace,
            /CI workflow may not override defaults\.run\.working-directory/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "    runs-on: ubuntu-latest",
        "    runs-on: ubuntu-latest\n    defaults:\n      run:\n        shell: bash",
        () => assertPolicyFails(workspace, /contracts may not override defaults\.run\.shell/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "    runs-on: ubuntu-latest",
        "    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: .",
        () =>
          assertPolicyFails(
            workspace,
            /contracts may not override defaults\.run\.working-directory/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "  workflow_dispatch:",
        "  # workflow_dispatch removed",
        () => assertPolicyFails(workspace, /CI triggers: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "run: npm audit --package-lock-only",
        "run: npm audit --package-lock-only || true",
        () => assertPolicyFails(workspace, /must audit the committed lockfile/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "concurrency:",
        "env:\n  PI_COMPAT_HOST: official\n\nconcurrency:",
        () => assertPolicyFails(workspace, /CI workflow may not inject PI_COMPAT_HOST/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/pi-compatibility.yml",
        "@main",
        "@85839acfbaf000886efd6f85c35b669ab03868e4",
        () => assertPolicyFails(workspace, /must reference first-party workflows at @main/),
      );
      withTextEdit(workspace, ".github/workflows/pi-compatibility.yml", "@main", "@dev", () =>
        assertPolicyFails(workspace, /must reference first-party workflows at @main/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "      - run: npm run check:native",
        "      - run: npm run check:native\n\n  extra:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write\n    steps:\n      - uses: actions/checkout@v4",
        () =>
          assertPolicyFails(
            workspace,
            /\.github\/workflows\/ci\.yml job extra permissions: policy mismatch/,
          ),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "      - run: npm run check:native",
        "      - run: npm run check:native\n\n  extra:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4",
        () => assertPolicyFails(workspace, /must pin uses to a full 40-hex commit SHA/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "    runs-on: macos-latest",
        "    continue-on-error: true\n    runs-on: macos-latest",
        () =>
          assertPolicyFails(
            workspace,
            /\.github\/workflows\/ci\.yml job native-hosts may not ignore failure/,
          ),
      );
      for (const [jobName, phase] of /** @type {const} */ ([
        ["contracts", "static"],
        ["native-hosts", "native"],
      ])) {
        const step = `- run: npm run check:${phase}`;
        withTextEdit(
          workspace,
          ".github/workflows/ci.yml",
          step,
          `${step}\n        continue-on-error: true`,
          () =>
            assertPolicyFails(
              workspace,
              new RegExp(`CI ${jobName} acceptance step may not skip or ignore failure`),
            ),
        );
      }
    });

    await t.test("rejects bypasses of the required macOS checks", () => {
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "needs.scope.outputs.docs-only != 'true'",
        "false",
        () => assertPolicyFails(workspace, /CI native-hosts condition: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/pi-compatibility.yml",
        "docs-only: ${{ needs.scope.result == 'success' && needs.scope.outputs.docs-only == 'true' }}",
        "docs-only: true",
        () => assertPolicyFails(workspace, /Pi compatibility gate: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/pi-compatibility.yml",
        "  compatibility:\n",
        "  compatibility:\n    concurrency:\n      group: pi-compatibility-${{ github.ref }}\n      cancel-in-progress: true\n",
        () => assertPolicyFails(workspace, /compatibility may not cancel newer pushes/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "  native-hosts:\n",
        "  native-hosts:\n    concurrency:\n      group: ci-native-hosts-${{ github.ref }}\n      cancel-in-progress: true\n",
        () => assertPolicyFails(workspace, /native-hosts may not cancel newer pushes/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        " && needs.scope.outputs.docs-only == 'false'",
        "",
        () => assertPolicyFails(workspace, /main push pruning: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci-prune.yml",
        "          fetch-depth: 0\n",
        "",
        () => assertPolicyFails(workspace, /Prune checkout settings: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci-scope.yml",
        "value: ${{ jobs.scope.outputs.docs-only }}",
        "value: 'true'",
        () => assertPolicyFails(workspace, /Scope triggers: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci-scope.yml",
        "docs-only: ${{ steps.diff.outputs.docs-only }}",
        "docs-only: 'true'",
        () => assertPolicyFails(workspace, /Scope job outputs: policy mismatch/),
      );
      withTextEdit(
        workspace,
        ".github/workflows/ci-scope.yml",
        "run: bash .github/scripts/ci-scope.sh",
        'run: echo "docs-only=true" >> "$GITHUB_OUTPUT"',
        () => assertPolicyFails(workspace, /Scope diff step: policy mismatch/),
      );
    });

    await t.test("enforces workflow lint step presence, modifiers, and ordering", () => {
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "      - run: npm run check:workflows\n",
        "",
        () =>
          assertPolicyFails(workspace, /CI contracts must run workflows acceptance exactly once/),
      );
      for (const modifier of ["if: always()", "shell: bash", "continue-on-error: true"]) {
        withTextEdit(
          workspace,
          ".github/workflows/ci.yml",
          "      - run: npm run check:workflows",
          `      - run: npm run check:workflows\n        ${modifier}`,
          () =>
            assertPolicyFails(
              workspace,
              /CI contracts acceptance step may not skip or ignore failure/,
            ),
        );
      }
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "      - name: Install checksum-verified shellcheck and actionlint",
        "      - run: npm run check:workflows\n      - name: Install checksum-verified shellcheck and actionlint",
        () => {
          withTextEdit(
            workspace,
            ".github/workflows/ci.yml",
            "      - run: npm run check:workflows\n      - run: npm run check:static",
            "      - run: npm run check:static",
            () =>
              assertPolicyFails(
                workspace,
                /CI contracts job must install checksum-verified shellcheck and actionlint before check:workflows/,
              ),
          );
        },
      );
    });
  },
);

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

    withJsonEdit(
      workspace,
      "package.json",
      (pkg) => ({
        ...pkg,
        version: "1.0.1",
      }),
      () => {
        const stale = spawnSync(process.execPath, [scriptPath], {
          cwd: workspace,
          env: offlineEnv,
          encoding: "utf8",
        });
        assert.notEqual(stale.status, 0, "stale lockfile passed freshness gate");
        assert.match(stale.stderr, /package-lock\.json is stale/);
      },
    );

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
