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
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { checkPolicyConfig } from "../engineering-policy-config.mjs";
import { checkCoverage, projectFiles } from "../engineering-policy-coverage.mjs";
import { checkManifestInventory } from "../engineering-policy-directives.mjs";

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
      checkPolicyConfig();
      checkCoverage(projectFiles());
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
  "manifest inventory requires unique entries, maintained paths, and decision records",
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
    assert.doesNotThrow(() => checkManifestInventory([entry], maintained, records));
    assert.throws(() => checkManifestInventory([entry, entry], maintained, records), /Duplicate/);
    assert.throws(
      () => checkManifestInventory([entry], new Set(["tools/other.mjs"]), records),
      /unowned or missing source/,
    );
    assert.throws(
      () => checkManifestInventory([entry], maintained, "### QX-002: Other\n"),
      /Missing decision record for QX-900/,
    );
  },
);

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
          /Engineering policy, project coverage, and directive inventory verified\./,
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
        () => assertPolicyFails(workspace, /Oxlint category correctness: policy mismatch/),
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

    await t.test("rejects repeated root plugin in override and retired complexity rules", () => {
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
    });

    await t.test("rejects nodeTest floating-promise allowance moved to root", () => {
      withJsonEdit(
        workspace,
        ".oxlintrc.json",
        (config) =>
          withRootFloatingPromises(config, (options) => ({
            ...options,
            allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["nodeTest"] }],
          })),
        () =>
          assertPolicyFails(
            workspace,
            /node:test floating-promise allowance must be scoped to test overrides/,
          ),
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
        () => {
          const result = runPolicy(workspace);
          assert.equal(result.status, 0, result.stderr);
        },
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
      withTextEdit(
        workspace,
        ".github/workflows/ci.yml",
        "  workflow_dispatch:",
        "  # workflow_dispatch removed",
        () => assertPolicyFails(workspace, /CI triggers: policy mismatch/),
      );
      for (const phase of ["static", "native"]) {
        const step = `- run: npm run check:${phase}`;
        withTextEdit(
          workspace,
          ".github/workflows/ci.yml",
          step,
          `${step}\n        continue-on-error: true`,
          () => assertPolicyFails(workspace, /CI acceptance step may not skip or ignore failure/),
        );
      }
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
  },
);

nodeTest(
  "check-lock-freshness passes on a clean pair and rejects a stale package-lock.json",
  (t) => {
    const workspace = mkdtempSync(join(tmpdir(), "macuse-lock-test-"));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    for (const file of ["package.json", "package-lock.json"]) {
      copyFileSync(join(repoRoot, file), join(workspace, file));
    }

    const scriptPath = join(repoRoot, "tools/check-lock-freshness.mjs");
    const clean = spawnSync(process.execPath, [scriptPath], {
      cwd: workspace,
      encoding: "utf8",
    });
    assert.equal(clean.status, 0, `fresh lockfile failed: ${clean.stdout} ${clean.stderr}`);
    assert.match(clean.stdout, /package-lock\.json matches npm's generated output\./);

    withJsonEdit(
      workspace,
      "package.json",
      (pkg) => {
        const devDeps = expectRecord(pkg.devDependencies);
        assert.equal(typeof devDeps.oxfmt, "string", "lock control dependency oxfmt is missing");
        return {
          ...pkg,
          devDependencies: {
            ...devDeps,
            oxfmt: devDeps.oxfmt === "0.80.0" ? "0.81.0" : "0.80.0",
          },
        };
      },
      () => {
        const stale = spawnSync(process.execPath, [scriptPath], {
          cwd: workspace,
          encoding: "utf8",
        });
        assert.notEqual(stale.status, 0, "stale lockfile passed freshness gate");
        assert.match(stale.stderr, /package-lock\.json is stale/);
      },
    );
  },
);
