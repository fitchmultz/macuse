import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { inspect, isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { helperSwiftArgs } from "../lib/helper-build.mjs";
import {
  compatGates,
  staticGates,
  workflowGates,
  nativeGates,
  runtimeGates,
} from "./compat-gates.mjs";
import { checkWaiverRules, loadWaivers } from "./engineering-policy-directives.mjs";

/** @typedef {import("./engineering-policy-directives.mjs").WaiverEntry} WaiverEntry */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {string} path @returns {Record<string, unknown>} */
function jsonObject(path) {
  const value = /** @type {unknown} */ (JSON.parse(readFileSync(path, "utf8")));
  if (!isRecord(value)) {
    throw new Error(`${path}: expected an object`);
  }
  return value;
}

/** @returns {Record<string, unknown>} */
function resolvedLintConfig() {
  const text = execFileSync("./node_modules/.bin/oxlint", ["--print-config"], {
    encoding: "utf8",
  });
  const value = /** @type {unknown} */ (JSON.parse(text));
  if (!isRecord(value)) {
    throw new Error("oxlint --print-config: expected an object");
  }
  return value;
}

/** @param {unknown} value @returns {string} */
function summarizeValue(value) {
  const raw = inspect(value, { compact: true, breakLength: Infinity, depth: 6 });
  return raw.length > 200 ? `${raw.slice(0, 197)}...` : raw;
}

/** @param {string} label @param {unknown} actual @param {unknown} expected */
function same(label, actual, expected) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `${label}: policy mismatch (expected ${summarizeValue(expected)}, got ${summarizeValue(actual)})`,
    );
  }
}

const resolvedPlugins = ["typescript", "unicorn", "oxc", "import", "promise"];
const rootPluginSet = new Set(["eslint", ...resolvedPlugins]);
const requiredJsPlugins = ["./tools/oxlint-suppressions-plugin.mjs"];
const requiredPolicyRules = ["repo-policy/no-disables", "repo-policy/no-nested-node-test"];
const requiredCategories = ["correctness", "suspicious", "perf"];
const retiredRuleNames = ["max-lines-per-function", "max-statements"];
const firstPartyWorkflowPrefix = "fitchmultz/.github/.github/workflows/";
const firstPartyWorkflowPattern = /^fitchmultz\/\.github\/\.github\/workflows\/[^/@]+\.yml@main$/u;
const pinnedActionPattern = /^[^@]+@[a-f0-9]{40}$/u;
const scopeWorkflow = ".github/workflows/ci-scope.yml";
const pruneWorkflow = ".github/workflows/ci-prune.yml";
const mainPush = "github.event_name == 'push' && github.ref == 'refs/heads/main'";
const prunePermissions = { contents: "read", actions: "write" };
const macOnlyRuntimeTestFiles = new Set(["tools/tests/pi-lifecycle.test.mjs"]);

const testNoUnnecessaryCondition = [
  "error",
  {
    checkTypePredicates: false,
    allowConstantLoopConditions: "only-allowed-literals",
  },
];
const testDTypeCommentRule = [
  "error",
  {
    "ts-check": false,
    "ts-expect-error": "allow-with-description",
    "ts-ignore": true,
    "ts-nocheck": true,
    minimumDescriptionLength: 10,
  },
];

const testProfileRules = {
  "no-empty-function": "off",
  "typescript/no-unnecessary-condition": testNoUnnecessaryCondition,
  complexity: ["error", { max: 20, variant: "modified" }],
  "max-depth": ["error", { max: 5 }],
  "max-params": ["error", { max: 8 }],
  "max-lines": "off",
};

const rootV62Rules = {
  "no-param-reassign": ["error", { props: false }],
  "import/no-cycle": ["error", { ignoreTypes: true }],
  "no-empty-function": "error",
  "unicorn/require-post-message-target-origin": "off",
  complexity: ["error", { max: 15, variant: "modified" }],
  "max-depth": ["error", { max: 4 }],
  "max-params": ["error", { max: 7 }],
  "max-lines": ["error", { max: 1000, skipBlankLines: true, skipComments: true }],
};

// Standard profile overrides locked to Strict Oxlint and Oxfmt Standard v6.2.
/** @type {Array<{ id: string, files: string[], rules: Record<string, unknown> }>} */
const standardOverrides = [
  {
    id: "tests",
    files: [
      "**/*.test.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/*.spec.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/__tests__/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/test/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/tests/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/test-support/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/test-fixtures/**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/*.test-fixtures.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      "**/*.test-support.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
    ],
    rules: testProfileRules,
  },
  {
    id: "declarations",
    files: ["**/*.d.{ts,mts,cts}"],
    rules: {
      complexity: "off",
      "max-depth": "off",
      "max-params": "off",
      "max-lines": "off",
    },
  },
  {
    id: "type-tests",
    files: ["**/*.test-d.{ts,mts,cts}", "**/*.spec-d.{ts,mts,cts}"],
    rules: {
      "typescript/ban-ts-comment": testDTypeCommentRule,
      ...testProfileRules,
    },
  },
];

/** @param {unknown} entry @returns {boolean} */
function isNodeTestSafeCall(entry) {
  if (!isRecord(entry) || entry.from !== "package" || entry.package !== "node:test") {
    return false;
  }
  if (entry.name === undefined) {
    return true;
  }
  if (typeof entry.name === "string") {
    return entry.name === "nodeTest";
  }
  return Array.isArray(entry.name) && entry.name.includes("nodeTest");
}

/** @param {unknown} rule @returns {boolean} */
function allowsNodeTest(rule) {
  if (!Array.isArray(rule) || !isRecord(rule[1])) {
    return false;
  }
  const calls = rule[1].allowForKnownSafeCalls;
  return Array.isArray(calls) && calls.some(isNodeTestSafeCall);
}

/** @param {Record<string, unknown>} config */
function checkLintPluginsAndCategories(config) {
  if (!Array.isArray(config.plugins)) {
    throw new Error("Oxlint plugins must be an array");
  }
  for (const plugin of resolvedPlugins) {
    if (!config.plugins.includes(plugin)) {
      throw new Error(`Oxlint missing required base plugin: ${plugin}`);
    }
  }
  if (!Array.isArray(config.jsPlugins)) {
    throw new Error("Oxlint jsPlugins must be an array");
  }
  for (const jsPlugin of requiredJsPlugins) {
    if (!config.jsPlugins.includes(jsPlugin)) {
      throw new Error(`Oxlint missing required JS plugin: ${jsPlugin}`);
    }
  }
  if (!isRecord(config.categories)) {
    throw new Error("Oxlint categories missing");
  }
  for (const category of requiredCategories) {
    same(`Oxlint category ${category}`, config.categories[category], "deny");
  }
}

/** @param {Record<string, unknown>} config */
function checkLintOptions(config) {
  if (!isRecord(config.options)) {
    throw new Error("Oxlint options missing");
  }
  same("Oxlint typeAware", config.options.typeAware, true);
  same("Oxlint denyWarnings", config.options.denyWarnings, true);
  same(
    "Oxlint reportUnusedDisableDirectives",
    config.options.reportUnusedDisableDirectives,
    "deny",
  );
  same(
    "Oxlint respectEslintDisableDirectives",
    config.options.respectEslintDisableDirectives,
    false,
  );
}

/** @param {unknown} entry @returns {boolean} */
function isErrorRule(entry) {
  const severity = Array.isArray(entry) ? /** @type {unknown} */ (entry[0]) : entry;
  return severity === "error" || severity === "deny" || severity === 2;
}

/** @param {Record<string, unknown>} rules */
function checkOverrideRules(rules) {
  for (const policyRule of requiredPolicyRules) {
    if (policyRule in rules && !isErrorRule(rules[policyRule])) {
      throw new Error(`Oxlint override must not weaken or disable ${policyRule}`);
    }
  }
  for (const retired of retiredRuleNames) {
    if (retired in rules) {
      throw new Error(`Oxlint override must not reintroduce retired rule ${retired}`);
    }
  }
}

/** @param {unknown} override */
function checkLintOverride(override) {
  if (!isRecord(override)) {
    throw new Error("Oxlint override must be an object");
  }
  if (override.jsPlugins !== undefined) {
    throw new Error("Oxlint override must not reconfigure jsPlugins");
  }
  if (Array.isArray(override.plugins)) {
    const repeated = override.plugins.filter((plugin) => rootPluginSet.has(String(plugin)));
    if (repeated.length > 0) {
      throw new Error(`Oxlint override repeats root plugins: ${repeated.join(", ")}`);
    }
  }
  if (isRecord(override.rules)) {
    checkOverrideRules(override.rules);
  }
}

/**
 * @param {Record<string, unknown>} raw
 * @param {{ id: string, files: string[], rules: Record<string, unknown> }} spec
 */
function checkStandardOverrideShape(raw, spec) {
  same(`Oxlint override keys for ${spec.id}`, Object.keys(raw).sort(), ["files", "rules"]);
  same(`Oxlint standard override rules for ${spec.id}`, raw.rules, spec.rules);
}

/**
 * @param {Record<string, unknown>} raw
 * @param {string[]} files
 * @param {WaiverEntry[]} waiverOverrides
 * @param {Set<string>} matchedWaivers
 * @returns {string}
 */
function checkWaiverOverrideEntry(raw, files, waiverOverrides, matchedWaivers) {
  const waiver = waiverOverrides.find(
    (entry) => entry.kind === "oxlint-override" && isDeepStrictEqual(entry.files, files),
  );
  if (waiver === undefined || waiver.kind !== "oxlint-override") {
    throw new Error(`Unregistered Oxlint override for ${files.join(", ")}`);
  }
  if (matchedWaivers.has(waiver.id)) {
    throw new Error(`Duplicate Oxlint waiver override for ${waiver.id}`);
  }
  checkWaiverRules(waiver.id, waiver.rule, waiver.rules);
  same(`Oxlint override keys for ${waiver.id}`, Object.keys(raw).sort(), ["files", "rules"]);
  same(`Oxlint waiver override ${waiver.id}`, raw.rules, waiver.rules);
  matchedWaivers.add(waiver.id);
  return waiver.id;
}

const overridePrecedenceOrder = [
  "QX-012",
  "tests",
  "QX-013",
  "QX-008",
  "declarations",
  "type-tests",
];

/** @param {unknown} value @returns {value is string[]} */
function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/**
 * @param {unknown} raw
 * @param {WaiverEntry[]} waiverOverrides
 * @param {{ standard: Set<string>, waivers: Set<string>, order: string[] }} matched
 */
function validateOverrideEntry(raw, waiverOverrides, matched) {
  if (!isRecord(raw) || !isStringArray(raw.files)) {
    throw new Error("Oxlint override must declare a string files array");
  }
  const spec = standardOverrides.find((entry) => isDeepStrictEqual(entry.files, raw.files));
  if (spec !== undefined) {
    if (matched.standard.has(spec.id)) {
      throw new Error(`Duplicate Oxlint standard override for ${spec.id}`);
    }
    checkStandardOverrideShape(raw, spec);
    matched.standard.add(spec.id);
    matched.order.push(spec.id);
    return;
  }
  matched.order.push(checkWaiverOverrideEntry(raw, raw.files, waiverOverrides, matched.waivers));
}

/** @param {unknown} overrides @param {WaiverEntry[]} waivers */
function checkRawOverrides(overrides, waivers) {
  if (!Array.isArray(overrides)) {
    throw new Error("Oxlint overrides missing");
  }
  for (const override of overrides) {
    checkLintOverride(override);
  }
  const waiverOverrides = waivers.filter((waiver) => waiver.kind === "oxlint-override");
  /** @type {{ standard: Set<string>, waivers: Set<string>, order: string[] }} */
  const matched = { standard: new Set(), waivers: new Set(), order: [] };
  for (const raw of overrides) {
    validateOverrideEntry(raw, waiverOverrides, matched);
  }
  if (matched.standard.size !== standardOverrides.length) {
    throw new Error("Oxlint is missing one or more standard profile overrides");
  }
  for (const waiver of waiverOverrides) {
    if (!matched.waivers.has(waiver.id)) {
      throw new Error(`Stale Oxlint override waiver ${waiver.id}`);
    }
  }
  const knownOrder = new Set(overridePrecedenceOrder);
  const unordered = [...matched.waivers].filter((id) => !knownOrder.has(id));
  if (unordered.length > 0) {
    throw new Error(
      `Oxlint override waiver(s) missing from overridePrecedenceOrder: ${unordered.join(", ")}`,
    );
  }
  const activeIds = new Set([...matched.standard, ...matched.waivers]);
  same(
    "Oxlint override order",
    matched.order,
    overridePrecedenceOrder.filter((id) => activeIds.has(id)),
  );
}

/** @param {Record<string, unknown>} rawConfig @param {WaiverEntry[]} waivers */
function checkRawLintPolicy(rawConfig, waivers) {
  if (!Array.isArray(rawConfig.jsPlugins)) {
    throw new Error("Oxlint jsPlugins must be an array");
  }
  for (const jsPlugin of requiredJsPlugins) {
    if (!rawConfig.jsPlugins.includes(jsPlugin)) {
      throw new Error(`Oxlint missing required JS plugin: ${jsPlugin}`);
    }
  }
  if (!isRecord(rawConfig.rules)) {
    throw new Error("Oxlint rules missing");
  }
  for (const policyRule of requiredPolicyRules) {
    if (!isErrorRule(rawConfig.rules[policyRule])) {
      throw new Error(`Oxlint root rule ${policyRule}: policy mismatch`);
    }
  }
  for (const [rule, expected] of Object.entries(rootV62Rules)) {
    same(`Oxlint root rule ${rule}`, rawConfig.rules[rule], expected);
  }
  checkRawOverrides(rawConfig.overrides, waivers);
}

/** @param {WaiverEntry[]} waivers */
function checkLintConfig(waivers) {
  const rawConfig = jsonObject(".oxlintrc.json");
  checkRawLintPolicy(rawConfig, waivers);
  const config = resolvedLintConfig();
  checkLintPluginsAndCategories(config);
  checkLintOptions(config);
  if (!isRecord(config.rules)) {
    throw new Error("Oxlint rules missing");
  }
  for (const policyRule of requiredPolicyRules) {
    if (!isErrorRule(config.rules[policyRule])) {
      throw new Error(`Oxlint resolved rule ${policyRule}: policy mismatch`);
    }
  }
  for (const retired of retiredRuleNames) {
    if (retired in config.rules) {
      throw new Error(`Oxlint root rules must not retain retired rule ${retired}`);
    }
  }
  if (allowsNodeTest(config.rules["typescript/no-floating-promises"])) {
    throw new Error("node:test floating-promise allowance must be scoped to test overrides");
  }
  if (!Array.isArray(config.overrides)) {
    throw new Error("Oxlint overrides missing");
  }
  for (const override of config.overrides) {
    checkLintOverride(override);
  }
}

/** @param {readonly string[]} args @returns {boolean} */
export function isSwift6(args) {
  let versionIndex = -1;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-swift-version") {
      if (versionIndex !== -1) {
        return false;
      }
      versionIndex = index;
    }
  }
  return versionIndex !== -1 && args[versionIndex + 1] === "6";
}

/** @param {WaiverEntry[]} waivers */
function checkCompilerFlagWaivers(waivers) {
  if (!isSwift6(helperSwiftArgs)) {
    throw new Error("helperSwiftArgs must enable -swift-version 6 (QX-014 is retired)");
  }
  const flagWaivers = waivers.filter((waiver) => waiver.kind === "compiler-flag");
  if (flagWaivers.length > 0) {
    throw new Error(
      `Retired/unexpected compiler-flag waiver(s) with Swift 6 active: ${flagWaivers.map((w) => w.id).join(", ")}`,
    );
  }
}

function checkFormatter() {
  const config = jsonObject(".oxfmtrc.json");
  same("Oxfmt printWidth", config.printWidth, 100);
  same("Oxfmt tabWidth", config.tabWidth, 2);
  same("Oxfmt useTabs", config.useTabs, false);
  same("Oxfmt semi", config.semi, true);
  same("Oxfmt singleQuote", config.singleQuote, false);
  same("Oxfmt trailingComma", config.trailingComma, "all");
  same("Oxfmt endOfLine", config.endOfLine, "lf");
  same("Oxfmt insertFinalNewline", config.insertFinalNewline, true);
  same("Oxfmt sortImports", config.sortImports, false);
  same("Oxfmt sortPackageJson", config.sortPackageJson, true);
  same("Oxfmt sortTailwindcss", config.sortTailwindcss, false);
  same("Oxfmt jsdoc", config.jsdoc, false);
}

/** @type {[string,string,string[]]} */
const typecheck = ["typecheck", "npm", ["run", "typecheck"]];

const defaultTestTimeoutMs = 60_000;
const nativeTestTimeoutMs = 600_000;

/** @param {string} name @param {string[]} files @param {number} [timeoutMs] @returns {[string,string,string[]]} */
function tests(name, files, timeoutMs = defaultTestTimeoutMs) {
  return [
    name,
    "node",
    [
      "--test",
      `--test-timeout=${timeoutMs}`,
      ...files.map((file) => `tools/tests/${file}.test.mjs`),
    ],
  ];
}

function checkGates() {
  const mac = process.platform === "darwin";
  const offline = readdirSync("tools/tests")
    .filter((file) => file.endsWith(".test.mjs") && file !== "recorder-live.test.mjs")
    .map((file) => `tools/tests/${file}`)
    .filter((file) => mac || !macOnlyRuntimeTestFiles.has(file));
  const scheduled = [...staticGates, ...workflowGates, ...nativeGates, ...runtimeGates]
    .filter((gate) => gate.command === "node" && gate.args[0] === "--test")
    .flatMap((gate) => gate.args.slice(2));
  // Compare sorted lists, not sets: repeated files must fail just like omissions.
  same("Offline test coverage", scheduled.sort(), offline.sort());
  const expectedCompat = [
    ...new Set([...staticGates, ...workflowGates, ...nativeGates, ...runtimeGates]),
  ];
  if (expectedCompat.length === 0) {
    throw new Error("compatGates must not be empty");
  }
  same("Compatibility gates union", compatGates, expectedCompat);
  same(
    "Static gates",
    staticGates.map(({ name, command, args }) => [
      name,
      command,
      name === "portable" ? args.slice(0, 2) : args,
    ]),
    [
      ["build", "npm", ["run", "build"]],
      ["lint", "npm", ["run", "lint"]],
      typecheck,
      ["portable", "node", ["--test", `--test-timeout=${defaultTestTimeoutMs}`]],
      ["format", "npm", ["run", "format:check"]],
      ...(process.env.PI_COMPAT_HOST === undefined
        ? [["lock-freshness", "node", ["tools/check-lock-freshness.mjs"]]]
        : []),
      ["policy", "node", ["tools/check-engineering-policy.mjs"]],
      ["mcp", "node", ["tools/validate-macuse.mjs", "extension", "--mcp-only"]],
      ["package", "npm", ["run", "pack:check"]],
    ],
  );
  same(
    "Workflow gates",
    workflowGates.map((gate) => [gate.name, gate.command, gate.args]),
    [["workflows", "npm", ["run", "check:workflows"]]],
  );
  same(
    "Native gates",
    nativeGates.map((gate) => [gate.name, gate.command, gate.args]),
    [
      tests(
        "native",
        [
          "clipboard-workspace",
          "helper-bundle",
          "native-observation",
          "objc-bridge",
          "observer-wake",
          "recorder",
          "screenshot-raster",
        ],
        nativeTestTimeoutMs,
      ),
    ],
  );
  same(
    "Runtime gates",
    runtimeGates.map((gate) => [gate.name, gate.command, gate.args]),
    [
      ["build", "npm", ["run", "build"]],
      typecheck,
      tests("runtime", ["native-client", "pi-extension", ...(mac ? ["pi-lifecycle"] : [])]),
      ...(mac
        ? [
            ["pi-host", "node", ["tools/validate-pi-host.mjs"]],
            ["pi-cli", "node", [".github/scripts/validate-pi-cli.mjs"]],
          ]
        : []),
    ],
  );
}

function checkScripts() {
  const pkg = jsonObject("package.json");
  if (!isRecord(pkg.scripts)) {
    throw new Error("Missing package scripts");
  }
  const required = {
    build: "node scripts/build.mjs",
    prepare: "node scripts/prepare.mjs",
    lint: "oxlint --deny-warnings .",
    "lint:agent": "oxlint --deny-warnings --format=agent .",
    "format:check": "oxfmt --check .",
    check: "node tools/check-compat.mjs",
    "check:compat": "node tools/check-compat.mjs",
    "check:static": "node tools/check-compat.mjs static",
    "check:native": "node tools/check-compat.mjs native",
    "check:runtime": "node tools/check-compat.mjs runtime",
    "check:workflows": "node tools/check-compat.mjs workflows",
    typecheck: "tsc --noEmit && tsc --noEmit -p tsconfig.declarations.json",
    test: "node --test tools/tests/*.test.mjs",
    "pack:check": "npm pack --dry-run --ignore-scripts",
    ci: "npm run check:compat && node tools/validate-macuse.mjs quick",
  };
  for (const [name, command] of Object.entries(required)) {
    same(`package script ${name}`, pkg.scripts[name], command);
  }
  checkGates();
}

/** @param {unknown} env @param {string} label */
function rejectCompatHostEnv(env, label) {
  if (isRecord(env) && "PI_COMPAT_HOST" in env) {
    throw new Error(`${label} may not inject PI_COMPAT_HOST`);
  }
}

/** @param {unknown} uses @param {string} label */
function checkPinnedUses(uses, label) {
  if (typeof uses !== "string") {
    throw new Error(`${label} must specify uses as a string`);
  }
  if (uses.startsWith(firstPartyWorkflowPrefix)) {
    if (!firstPartyWorkflowPattern.test(uses)) {
      throw new Error(`${label} must reference first-party workflows at @main`);
    }
    return;
  }
  if (!pinnedActionPattern.test(uses)) {
    throw new Error(`${label} must pin uses to a full 40-hex commit SHA`);
  }
}

/** @param {unknown} workflow @param {string} file */
function checkReadPermissions(workflow, file) {
  if (!isRecord(workflow)) {
    throw new Error(`${file} must be a YAML object`);
  }
  same(`${file} permissions`, workflow.permissions, { contents: "read" });
}

/** @param {unknown} job @param {string} label */
function checkJobPermissions(job, label) {
  if (isRecord(job) && job.permissions !== undefined) {
    same(`${label} permissions`, job.permissions, { contents: "read" });
  }
}

/** @param {unknown} step @param {string} jobName */
function checkCiStep(step, jobName) {
  if (!isRecord(step)) {
    throw new Error(`CI ${jobName} step must be an object`);
  }
  if (step.uses !== undefined) {
    checkPinnedUses(step.uses, `CI ${jobName} step`);
  }
  rejectCompatHostEnv(step.env, `CI ${jobName} step`);
}

/** @param {unknown} steps @param {string} jobName */
function checkContractsSupplyChain(steps, jobName) {
  if (!Array.isArray(steps)) {
    throw new Error(`CI ${jobName} steps are missing`);
  }
  const hasAudit = steps.some(
    (step) =>
      isRecord(step) &&
      typeof step.run === "string" &&
      step.run.trim() === "npm audit --package-lock-only" &&
      step.if === undefined &&
      step.shell === undefined &&
      step["working-directory"] === undefined &&
      step["continue-on-error"] === undefined,
  );
  if (!hasAudit) {
    throw new Error(`CI ${jobName} job must audit the committed lockfile with npm audit`);
  }
  const workflowsIndex = steps.findIndex(
    (step) => isRecord(step) && step.run === "npm run check:workflows",
  );
  const toolsIndex = steps.findIndex(
    (step) =>
      isRecord(step) &&
      typeof step.run === "string" &&
      step.run.includes("shellcheck") &&
      step.run.includes("actionlint") &&
      step.run.includes("sha256sum -c"),
  );
  if (toolsIndex === -1 || workflowsIndex === -1 || toolsIndex >= workflowsIndex) {
    throw new Error(
      `CI ${jobName} job must install checksum-verified shellcheck and actionlint before check:workflows`,
    );
  }
}

/** @param {unknown[]} steps @param {string} jobName @param {string} phase */
function checkAcceptanceStep(steps, jobName, phase) {
  const matches = steps.filter((step) => isRecord(step) && step.run === `npm run check:${phase}`);
  if (matches.length !== 1) {
    throw new Error(`CI ${jobName} must run ${phase} acceptance exactly once`);
  }
  const step = matches[0];
  if (
    !isRecord(step) ||
    step.if !== undefined ||
    step["continue-on-error"] !== undefined ||
    step.shell !== undefined ||
    step["working-directory"] !== undefined
  ) {
    throw new Error(`CI ${jobName} acceptance step may not skip or ignore failure`);
  }
}

/** @param {unknown} steps @param {string} jobName */
function checkNativePolicyStep(steps, jobName) {
  if (!Array.isArray(steps)) {
    throw new Error(`CI ${jobName} steps are missing`);
  }
  const hasPolicy = steps.some(
    (step) =>
      isRecord(step) &&
      typeof step.run === "string" &&
      step.run.trim() === "node tools/check-engineering-policy.mjs" &&
      step.if === undefined &&
      step.shell === undefined &&
      step["working-directory"] === undefined &&
      step["continue-on-error"] === undefined,
  );
  if (!hasPolicy) {
    throw new Error(
      `CI ${jobName} job must run node tools/check-engineering-policy.mjs without skipping or ignoring failure`,
    );
  }
}

/** @param {unknown} job @param {string} jobName @param {string} phase */
function checkCiJob(job, jobName, phase) {
  if (!isRecord(job)) {
    throw new Error(`Missing CI ${jobName} job for ${phase}`);
  }
  if (job.strategy !== undefined || job["continue-on-error"] !== undefined) {
    throw new Error(`CI ${jobName} job may not skip or ignore failure`);
  }
  same(
    `CI ${jobName} required check name`,
    job.name,
    phase === "native" ? "Native and Pi hosts (macOS)" : "Offline contracts (Linux)",
  );
  same(`CI ${jobName} dependencies`, job.needs, phase === "native" ? "scope" : undefined);
  same(
    `CI ${jobName} condition`,
    job.if,
    phase === "native"
      ? "${{ !cancelled() && (needs.scope.result != 'success' || needs.scope.outputs.docs-only != 'true') }}"
      : undefined,
  );
  rejectCompatHostEnv(job.env, `CI ${jobName} job`);
  checkJobPermissions(job, `CI ${jobName} job`);
  if (!Array.isArray(job.steps)) {
    throw new Error(`CI ${jobName} steps are missing`);
  }
  for (const step of job.steps) {
    checkCiStep(step, jobName);
  }
  checkAcceptanceStep(job.steps, jobName, phase);
  if (phase === "static") {
    checkAcceptanceStep(job.steps, jobName, "workflows");
    checkContractsSupplyChain(job.steps, jobName);
  }
  if (phase === "native") {
    checkNativePolicyStep(job.steps, jobName);
  }
}

/** @param {unknown} defaults @param {string} label */
function rejectRunDefaults(defaults, label) {
  if (!isRecord(defaults) || !isRecord(defaults.run)) {
    return;
  }
  if (defaults.run.shell !== undefined) {
    throw new Error(`${label} may not override defaults.run.shell`);
  }
  if (defaults.run["working-directory"] !== undefined) {
    throw new Error(`${label} may not override defaults.run.working-directory`);
  }
}

/** @param {Record<string, unknown>} jobs @param {string} file */
function checkAllWorkflowJobs(jobs, file) {
  for (const [jobName, job] of Object.entries(jobs)) {
    if (!isRecord(job)) {
      throw new Error(`${file} job ${jobName} must be an object`);
    }
    if (job["continue-on-error"] !== undefined) {
      throw new Error(`${file} job ${jobName} may not ignore failure`);
    }
    if (job.concurrency !== undefined) {
      throw new Error(`${file} job ${jobName} may not cancel newer pushes with job concurrency`);
    }
    rejectCompatHostEnv(job.env, `${file} job ${jobName}`);
    rejectRunDefaults(job.defaults, `${file} job ${jobName}`);
    if (jobName === "prune" && file !== scopeWorkflow) {
      same(`${file} job ${jobName} permissions`, job.permissions, prunePermissions);
    } else {
      checkJobPermissions(job, `${file} job ${jobName}`);
    }
    if (
      job.uses !== undefined &&
      job.uses !== `./${scopeWorkflow}` &&
      job.uses !== `./${pruneWorkflow}`
    ) {
      checkPinnedUses(job.uses, `${file} job ${jobName}`);
    }
    if (Array.isArray(job.steps)) {
      for (const step of job.steps) {
        checkCiStep(step, `${file} ${jobName}`);
      }
    }
  }
}

/** @param {string} file @param {string} [label] */
function checkWorkflow(file, label = file) {
  if (!existsSync(file)) {
    throw new Error(`Missing workflow ${file}`);
  }
  const workflow = /** @type {unknown} */ (parseYaml(readFileSync(file, "utf8")));
  checkReadPermissions(workflow, file);
  if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
    throw new Error(`${file} jobs are missing`);
  }
  rejectCompatHostEnv(workflow.env, label);
  rejectRunDefaults(workflow.defaults, label);
  checkAllWorkflowJobs(workflow.jobs, file);
  if (file !== scopeWorkflow && file !== pruneWorkflow) {
    same(`${file} scope`, workflow.jobs.scope, { uses: `./${scopeWorkflow}` });
    same(`${file} main push pruning`, workflow.jobs.prune, {
      needs: "scope",
      if: `\${{ ${mainPush} && needs.scope.outputs.docs-only == 'false' }}`,
      permissions: prunePermissions,
      uses: `./${pruneWorkflow}`,
    });
    same(`${file} workflow concurrency`, workflow.concurrency, {
      group: `${basename(file, ".yml")}-\${{ github.event_name }}-\${{ github.event_name == 'push' && github.sha || github.ref }}`,
      "cancel-in-progress": true,
    });
  }
  return { triggers: workflow.on, jobs: workflow.jobs };
}

function checkScopeWorkflow() {
  const scope = checkWorkflow(scopeWorkflow);
  same("Scope triggers", scope.triggers, {
    workflow_call: {
      outputs: {
        "docs-only": { value: "${{ jobs.scope.outputs.docs-only }}" },
      },
    },
  });
  const job = scope.jobs.scope;
  if (!isRecord(job) || !Array.isArray(job.steps)) {
    throw new Error(`${scopeWorkflow} scope job is missing`);
  }
  if (job.if !== undefined || job.strategy !== undefined) {
    throw new Error(`${scopeWorkflow} scope job may not skip or expand`);
  }
  same("Scope job outputs", job.outputs, {
    "docs-only": "${{ steps.diff.outputs.docs-only }}",
  });
  const diffSteps = job.steps.filter((step) => isRecord(step) && step.id === "diff");
  if (diffSteps.length !== 1) {
    throw new Error(`${scopeWorkflow} must define diff step exactly once`);
  }
  same("Scope diff step", diffSteps[0], {
    id: "diff",
    env: {
      BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
    },
    run: "bash .github/scripts/ci-scope.sh",
  });
}

function checkPruneWorkflow() {
  const workflow = checkWorkflow(pruneWorkflow);
  same("Prune triggers", workflow.triggers, { workflow_call: null });
  const job = workflow.jobs.prune;
  if (!isRecord(job) || !Array.isArray(job.steps)) {
    throw new Error(`${pruneWorkflow} prune job is missing`);
  }
  same("Prune main push condition", job.if, `\${{ ${mainPush} }}`);
  const steps = /** @type {unknown[]} */ (job.steps);
  const [checkout, mutation] = steps;
  if (
    steps.length !== 2 ||
    !isRecord(checkout) ||
    typeof checkout.uses !== "string" ||
    !checkout.uses.startsWith("actions/checkout@")
  ) {
    throw new Error(`${pruneWorkflow} must check out full history before requesting cancellations`);
  }
  same("Prune checkout settings", checkout, {
    uses: checkout.uses,
    with: { "persist-credentials": false, "fetch-depth": 0 },
  });
  same("Prune mutation step", mutation, {
    name: "Cancel runs of earlier commits in this workflow",
    "continue-on-error": true,
    env: { GH_TOKEN: "${{ github.token }}", WORKFLOW_REF: "${{ github.workflow_ref }}" },
    run: "bash .github/scripts/ci-prune.sh",
  });
}

function checkCi() {
  checkScopeWorkflow();
  checkPruneWorkflow();
  const workflow = checkWorkflow(".github/workflows/ci.yml", "CI workflow");
  same("CI triggers", workflow.triggers, {
    pull_request: { branches: ["main"] },
    push: { branches: ["main"] },
    workflow_dispatch: null,
  });
  checkCiJob(workflow.jobs.contracts, "contracts", "static");
  checkCiJob(workflow.jobs["native-hosts"], "native-hosts", "native");
  const pi = checkWorkflow(".github/workflows/pi-compatibility.yml");
  same("Pi compatibility triggers", pi.triggers, {
    pull_request: null,
    push: { branches: ["main"] },
    workflow_dispatch: null,
  });
  same("Pi compatibility gate", pi.jobs.compatibility, {
    needs: "scope",
    if: "${{ !cancelled() }}",
    uses: `${firstPartyWorkflowPrefix}pi-compatibility.yml@main`,
    with: {
      "docs-only":
        "${{ needs.scope.result == 'success' && needs.scope.outputs.docs-only == 'true' }}",
    },
  });
}

/** @param {WaiverEntry[]} [waivers] */
export function checkPolicyConfig(waivers = loadWaivers()) {
  checkLintConfig(waivers);
  checkCompilerFlagWaivers(waivers);
  checkFormatter();
  checkScripts();
  checkCi();
}
