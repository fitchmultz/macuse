import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { staticGates, nativeGates, runtimeGates } from "./compat-gates.mjs";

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

/** @param {string} label @param {unknown} actual @param {unknown} expected */
function same(label, actual, expected) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`${label}: policy mismatch`);
  }
}

const resolvedPlugins = ["typescript", "unicorn", "oxc", "import", "promise"];
const rootPluginSet = new Set(["eslint", ...resolvedPlugins]);
const requiredJsPlugins = ["./tools/oxlint-suppressions-plugin.mjs"];
const requiredPolicyRules = ["repo-policy/no-disables", "repo-policy/no-nested-node-test"];
const requiredCategories = ["correctness", "suspicious", "perf"];
const retiredRuleNames = ["max-lines-per-function", "max-statements"];

/** @param {unknown} rule @returns {boolean} */
function allowsNodeTestOnly(rule) {
  if (!Array.isArray(rule) || !isRecord(rule[1])) {
    return false;
  }
  const calls = rule[1].allowForKnownSafeCalls;
  if (!Array.isArray(calls) || calls.length !== 1) {
    return false;
  }
  const entry = /** @type {unknown} */ (calls[0]);
  return (
    isRecord(entry) &&
    entry.from === "package" &&
    entry.package === "node:test" &&
    isDeepStrictEqual(entry.name, ["nodeTest"])
  );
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

/** @param {unknown} overrides */
function checkRawOverrides(overrides) {
  if (!Array.isArray(overrides)) {
    return;
  }
  for (const override of overrides) {
    if (isRecord(override) && override.jsPlugins !== undefined) {
      throw new Error("Oxlint override must not reconfigure jsPlugins");
    }
  }
}

/** @param {Record<string, unknown>} rawConfig */
function checkRawLintPolicy(rawConfig) {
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
  checkRawOverrides(rawConfig.overrides);
}

function checkLintConfig() {
  const rawConfig = jsonObject(".oxlintrc.json");
  checkRawLintPolicy(rawConfig);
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
  if (allowsNodeTestOnly(config.rules["typescript/no-floating-promises"])) {
    throw new Error("node:test floating-promise allowance must be scoped to test overrides");
  }
  if (!Array.isArray(config.overrides)) {
    throw new Error("Oxlint overrides missing");
  }
  for (const override of config.overrides) {
    checkLintOverride(override);
  }
  /** @type {unknown} */
  const testOverride = config.overrides.find(
    (entry) =>
      isRecord(entry) &&
      isRecord(entry.rules) &&
      allowsNodeTestOnly(entry.rules["typescript/no-floating-promises"]),
  );
  if (testOverride === undefined) {
    throw new Error("Oxlint test override missing scoped nodeTest floating-promise allowance");
  }
}

function checkFormatter() {
  const config = jsonObject(".oxfmtrc.json");
  same("Oxfmt semi", config.semi, true);
  same("Oxfmt singleQuote", config.singleQuote, false);
  same("Oxfmt endOfLine", config.endOfLine, "lf");
  same("Oxfmt insertFinalNewline", config.insertFinalNewline, true);
  same("Oxfmt sortPackageJson", config.sortPackageJson, true);
}

/** @type {[string,string,string[]]} */
const typecheck = ["typecheck", "npm", ["run", "typecheck"]];

/** @param {string} name @param {string[]} files @returns {[string,string,string[]]} */
function tests(name, files) {
  return [name, "node", ["--test", ...files.map((file) => `tools/tests/${file}.test.mjs`)]];
}

function checkGates() {
  const mac = process.platform === "darwin";
  const offline = readdirSync("tools/tests")
    .filter((file) => file.endsWith(".test.mjs") && file !== "recorder-live.test.mjs")
    .map((file) => `tools/tests/${file}`);
  const scheduled = [...staticGates, ...nativeGates, ...runtimeGates]
    .filter((gate) => gate.command === "node" && gate.args[0] === "--test")
    .flatMap((gate) => gate.args.slice(1));
  // Compare sorted lists, not sets: repeated files must fail just like omissions.
  same("Offline test coverage", scheduled.sort(), offline.sort());
  same(
    "Static gates",
    staticGates.map(({ name, command, args }) => [
      name,
      command,
      name === "portable" ? args.slice(0, 1) : args,
    ]),
    [
      ["build", "npm", ["run", "build"]],
      ["lint", "npm", ["run", "lint"]],
      typecheck,
      ["portable", "node", ["--test"]],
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
    "Native gates",
    nativeGates.map((gate) => [gate.name, gate.command, gate.args]),
    [
      tests("native", [
        "clipboard-workspace",
        "helper-bundle",
        "native-observation",
        "observer-wake",
        "recorder",
        "screenshot-raster",
      ]),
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
    lint: "oxlint --deny-warnings .",
    "format:check": "oxfmt --check .",
    check: "node tools/check-compat.mjs",
    "check:compat": "node tools/check-compat.mjs",
    "check:static": "node tools/check-compat.mjs static",
    "check:native": "node tools/check-compat.mjs native",
    "check:runtime": "node tools/check-compat.mjs runtime",
    typecheck: "tsc --noEmit && tsc --noEmit -p tsconfig.declarations.json",
    test: "node --test tools/tests/*.test.mjs",
    "pack:check": "npm pack --dry-run",
    ci: "npm run check:compat && node tools/validate-macuse.mjs quick",
  };
  for (const [name, command] of Object.entries(required)) {
    same(`package script ${name}`, pkg.scripts[name], command);
  }
  checkGates();
}

function checkCi() {
  const workflow = /** @type {unknown} */ (
    parseYaml(readFileSync(".github/workflows/ci.yml", "utf8"))
  );
  if (!isRecord(workflow) || !isRecord(workflow.jobs) || !isRecord(workflow.jobs.contracts)) {
    throw new Error("CI contracts job is missing");
  }
  same("CI triggers", workflow.on, {
    pull_request: { branches: ["main"] },
    push: { branches: ["main"] },
    workflow_dispatch: null,
  });
  checkCiJob(workflow.jobs.contracts, "static");
  checkCiJob(workflow.jobs["native-hosts"], "native");
}

/** @param {unknown} job @param {string} phase */
function checkCiJob(job, phase) {
  if (!isRecord(job)) {
    throw new Error(`Missing CI job for ${phase}`);
  }
  if (
    job.if !== undefined ||
    job.needs !== undefined ||
    job.strategy !== undefined ||
    job["continue-on-error"] !== undefined
  ) {
    throw new Error("CI contracts job may not skip or ignore failure");
  }

  checkCiSteps(job.steps, phase);
}

/** @param {unknown} steps @param {string} phase */
function checkCiSteps(steps, phase) {
  if (!Array.isArray(steps)) {
    throw new Error("CI contracts steps are missing");
  }
  const matches = steps.filter((step) => isRecord(step) && step.run === `npm run check:${phase}`);
  if (matches.length !== 1) {
    throw new Error(`CI must run ${phase} acceptance exactly once`);
  }
  const step = /** @type {unknown} */ (matches[0]);
  if (
    !isRecord(step) ||
    step.if !== undefined ||
    step["continue-on-error"] !== undefined ||
    step.shell !== undefined
  ) {
    throw new Error("CI acceptance step may not skip or ignore failure");
  }
}

export function checkPolicyConfig() {
  checkLintConfig();
  checkFormatter();
  checkScripts();
  checkCi();
}
