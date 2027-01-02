#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";

const approvedConfigs = new Set([
  ".gitignore",
  ".ignore",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "tsconfig.json",
  "tsconfig.declarations.json",
]);
const configFile =
  /(?:^|\/)(?:\.(?:gitignore|ignore|eslintignore|prettierignore|oxlint(?:rc[^/]*|ignore)|oxfmt(?:rc[^/]*|ignore))|ox(?:lint|fmt)\.config\.[cm]?[jt]s|tsconfig[^/]*\.json|oxlint-suppressions\.json)$/u;
const codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const declarationFile = /\.d\.[cm]?ts$/u;
const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ciWorkflow = ".github/workflows/ci.yml";
const macCiScript = "scripts/ci-mac.sh";
const pinnedAction = /^[^@\s]+@[a-f\d]{40}$/iu;
const pinnedImage = /^[^@\s]+@sha256:[a-f\d]{64}$/iu;
const sharedWorkflow = /^fitchmultz\/\.github\/\.github\/workflows\/[^/]+\.ya?ml@main$/u;
const macosRunWorkflow = /^fitchmultz\/\.github\/\.github\/workflows\/macos-run\.yml@(.+)$/iu;
const macosWorkerWorkflow = /^fitchmultz\/\.github\/\.github\/workflows\/macos-worker\.yml@(.+)$/iu;
const sha40 = /^[a-f\d]{40}$/iu;
const nativeFile = /\.(?:h|hh|hpp|hxx|c|cc|cpp|cxx|m|mm|metal)$/u;
const appNamePath = "native/ApplicationName.h";
const appNamePragma = '#pragma clang diagnostic ignored "-Wdeprecated-declarations"';

/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...value };
  }
  return {};
}

/** @param {unknown} value @returns {readonly unknown[]} */
function array(value) {
  return Array.isArray(value) ? value : [];
}

/** @param {string} command @param {string[]} args */
function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8" });
}

/** @param {readonly unknown[]} paths */
function pathSet(paths) {
  return new Set(
    paths.filter((path) => typeof path === "string").map((path) => path.replace(/^\.\//u, "")),
  );
}

/** @param {string} project */
function compilerFiles(project) {
  const config = record(
    JSON.parse(run("./node_modules/.bin/tsc", ["--showConfig", "-p", project])),
  );
  const options = record(config["compilerOptions"]);
  if (
    project === "tsconfig.declarations.json" &&
    (options["skipLibCheck"] === true || options["noCheck"] === true)
  ) {
    throw new Error(`${project}: maintained declarations must be checked in full.`);
  }
  return pathSet(array(config["files"]));
}

/** @param {string[]} files */
function checkCoverage(files) {
  const linted = pathSet(run("./node_modules/.bin/oxlint", ["--debug=files", "."]).split(/\r?\n/u));
  const source = compilerFiles("tsconfig.json");
  const declarations = compilerFiles("tsconfig.declarations.json");
  for (const file of files.filter((path) => codeFile.test(path))) {
    if (!linted.has(file)) {
      throw new Error(`Oxlint scope missing maintained source: ${file}`);
    }
    const roots = declarationFile.test(file) ? declarations : source;
    if (!roots.has(file)) {
      throw new Error(`Compiler root missing maintained source: ${file}`);
    }
  }
}

/** @param {unknown} permissions */
function hasExplicitReadOnlyPermissions(permissions) {
  if (permissions === "read-all") {
    return true;
  }
  if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
    return false;
  }
  for (const [scope, level] of Object.entries(record(permissions))) {
    if (level === "none") {
      continue;
    }
    if (level !== "read" || scope.toLowerCase() === "id-token") {
      return false;
    }
  }
  return true;
}

/** @param {unknown} uses @param {string} label @param {boolean} [allowShared] */
function checkUses(uses, label, allowShared = false) {
  if (uses === undefined) {
    return;
  }
  if (typeof uses === "string") {
    const pinned = uses.startsWith("docker://") ? pinnedImage.test(uses) : pinnedAction.test(uses);
    if (uses.startsWith("./") || pinned || (allowShared && sharedWorkflow.test(uses))) {
      return;
    }
  }
  throw new Error(
    `${label}: uses must be SHA-pinned (only secret-free, non-OIDC callers with explicit read-only or empty effective permissions may use the shared workflow at @main).`,
  );
}

/** @param {unknown} container @param {string} label */
function checkImage(container, label) {
  const image = typeof container === "string" ? container : record(container)["image"];
  if (typeof image !== "string" || !pinnedImage.test(image)) {
    throw new Error(`${label}: container/service image must be digest-pinned.`);
  }
}

/** @param {Record<string, unknown>} item @param {string} label */
function requireFailurePropagation(item, label) {
  const setting = item["continue-on-error"];
  if (setting !== undefined && setting !== false) {
    throw new Error(`${label}: continue-on-error can hide verification failures.`);
  }
}

/** @param {unknown} value @returns {boolean} */
function referencesSecrets(value) {
  if (typeof value === "string") {
    // A quoted string (including doubled apostrophes) can contain the closing delimiter.
    for (const match of value.matchAll(/\$\{\{((?:'[^']*'|[^'}]|\}(?!\}))*)\}\}/gu)) {
      if (/(?<!\.)\bsecrets\b/iu.test(match[1] ?? "")) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => referencesSecrets(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((item) => referencesSecrets(item));
  }
  return false;
}

/** @param {Record<string, unknown>} workflow @param {Record<string, unknown>} job */
function allowsSharedWorkflow(workflow, job) {
  const effectivePermissions = Object.hasOwn(job, "permissions")
    ? job["permissions"]
    : workflow["permissions"];
  return (
    !Object.hasOwn(job, "secrets") &&
    !referencesSecrets(job) &&
    !referencesSecrets(workflow["env"]) &&
    hasExplicitReadOnlyPermissions(effectivePermissions)
  );
}

const requiredCiCommands = new Set([
  "npm run check:workflows",
  "npm run check:static",
  "npm audit --package-lock-only",
]);
const requiredMacSuiteProfiles = /** @type {const} */ ({
  vision: "macos-26",
  observation: "xcode-27",
  helper: "xcode-27",
});
const requiredMacDispatchInputs = /** @type {const} */ ({
  mac_worker: { type: "boolean", default: false },
  mac_sha: { type: "string", default: "" },
  mac_profile: { type: "string", default: "" },
  mac_suite: { type: "string", default: "" },
  mac_event: { type: "string", default: "" },
});
const requiredMacScriptSuites = /** @type {const} */ ({
  vision: { fn: "run_vision", commands: ["node tools/check-compat.mjs vision"] },
  observation: { fn: "run_observation", commands: ["node tools/check-compat.mjs observation"] },
  helper: {
    fn: "run_helper",
    commands: [
      "ensure_reviewed_npm",
      "npm ci --ignore-scripts",
      "node tools/check-engineering-policy.mjs",
      "node tools/check-compat.mjs helper",
    ],
  },
});

/**
 * @param {unknown} actual
 * @param {Record<string, string>} expected
 * @param {string} label
 */
function assertExactPermissions(actual, expected, label) {
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) {
    throw new Error(`${label}: permissions must be an explicit mapping.`);
  }
  const actualMap = record(actual);
  const actualKeys = Object.keys(actualMap).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (
    actualKeys.length !== expectedKeys.length ||
    expectedKeys.some((key, index) => actualKeys[index] !== key || actualMap[key] !== expected[key])
  ) {
    throw new Error(`${label}: permissions do not match the required least-privilege grant.`);
  }
}

/**
 * @param {Record<string, unknown>} workflow
 * @param {string} label
 */
function checkMacDispatchInputs(workflow, label) {
  const inputs = record(record(record(workflow["on"])["workflow_dispatch"])["inputs"]);
  for (const [name, spec] of Object.entries(requiredMacDispatchInputs)) {
    const input = record(inputs[name]);
    if (input["type"] !== spec.type || input["default"] !== spec.default) {
      throw new Error(
        `${label}: workflow_dispatch input "${name}" must have type "${spec.type}" and default ${JSON.stringify(spec.default)}.`,
      );
    }
  }
}

/**
 * @param {Record<string, unknown>} jobs
 * @param {string} workerName
 * @param {string} label
 */
function checkMacJobGuards(jobs, workerName, label) {
  for (const [name, raw] of Object.entries(jobs)) {
    const condition = record(raw)["if"];
    if (typeof condition !== "string") {
      throw new Error(`${label}:${name}: missing required mac_worker guard in job if.`);
    }
    if (name === workerName) {
      if (
        !condition.includes("github.event_name == 'workflow_dispatch'") ||
        !/(?<!!)inputs\.mac_worker\b/u.test(condition)
      ) {
        throw new Error(
          `${label}:${name}: macos-worker must be gated on workflow_dispatch and inputs.mac_worker.`,
        );
      }
    } else if (!/!inputs\.mac_worker\b/u.test(condition)) {
      throw new Error(`${label}:${name}: regular CI job must be gated on !inputs.mac_worker.`);
    }
  }
}

/**
 * @param {Record<string, unknown>} runJob
 * @param {string} label
 * @returns {Map<string, string>}
 */
function collectMacSuites(runJob, label) {
  const matrix = record(record(runJob["strategy"])["matrix"]);
  const entries = Object.hasOwn(matrix, "include")
    ? array(matrix["include"]).map((entry) => record(entry))
    : [record(runJob["with"])];
  /** @type {Set<string>} */
  const seenPairs = new Set();
  /** @type {Map<string, string>} */
  const suiteProfiles = new Map();
  for (const entry of entries) {
    const profile = typeof entry["profile"] === "string" ? entry["profile"].trim() : "";
    const suiteList = typeof entry["suite"] === "string" ? entry["suite"].trim() : "";
    if (profile === "" || suiteList === "") {
      throw new Error(`${label}: macos-run.yml matrix entry must define profile and suite.`);
    }
    const pairKey = `${profile}:${suiteList}`;
    if (seenPairs.has(pairKey)) {
      throw new Error(`${label}: duplicate macos-run.yml (profile, suite) pair ${pairKey}.`);
    }
    seenPairs.add(pairKey);
    for (const suite of suiteList.split(",")) {
      if (suite !== "") {
        suiteProfiles.set(suite, profile);
      }
    }
  }
  return suiteProfiles;
}

/**
 * @param {Record<string, unknown>} runJob
 * @param {string} label
 */
function checkMacRunJob(runJob, label) {
  assertExactPermissions(
    runJob["permissions"],
    { actions: "write", contents: "read", statuses: "read" },
    `${label}:macos-run`,
  );
  const inputs = record(runJob["with"]);
  if (inputs["workflow"] !== "ci.yml") {
    throw new Error(`${label}: macos-run.yml must pass with.workflow = "ci.yml".`);
  }
  if (inputs["mode"] !== "hosted-first") {
    throw new Error(`${label}: macos-run.yml must pass with.mode = "hosted-first".`);
  }
  const suiteProfiles = collectMacSuites(runJob, label);
  for (const [suite, expectedProfile] of Object.entries(requiredMacSuiteProfiles)) {
    const actualProfile = suiteProfiles.get(suite);
    if (actualProfile === undefined) {
      throw new Error(`${label}: missing required macOS suite ${suite}`);
    }
    if (actualProfile !== expectedProfile) {
      throw new Error(
        `${label}: macOS suite "${suite}" must run on profile "${expectedProfile}" (got "${actualProfile}").`,
      );
    }
  }
}

/**
 * @param {Record<string, unknown>} workerJob
 * @param {string} label
 */
function checkMacWorkerJob(workerJob, label) {
  assertExactPermissions(workerJob["permissions"], { contents: "read" }, `${label}:macos-worker`);
  const inputs = record(workerJob["with"]);
  const expected = {
    sha: "${{ inputs.mac_sha }}",
    profile: "${{ inputs.mac_profile }}",
    suite: "${{ inputs.mac_suite }}",
    event: "${{ inputs.mac_event }}",
  };
  for (const [key, value] of Object.entries(expected)) {
    if (typeof inputs[key] !== "string" || inputs[key].trim() !== value) {
      throw new Error(`${label}: macos-worker.yml must forward with.${key} = ${value}.`);
    }
  }
}

/**
 * @param {readonly string[]} lines
 * @param {string} fnName
 * @returns {Set<string>}
 */
function extractShellFunctionLines(lines, fnName) {
  const start = lines.findIndex((line) => line === `${fnName}() {`);
  if (start === -1) {
    throw new Error(`${macCiScript}: missing required function ${fnName}.`);
  }
  const end = lines.indexOf("}", start + 1);
  if (end === -1) {
    throw new Error(`${macCiScript}: unterminated function ${fnName}.`);
  }
  return new Set(lines.slice(start + 1, end).map((line) => line.trim()));
}

/** @returns {void} */
function checkMacCiScript() {
  if (!existsSync(macCiScript)) {
    throw new Error(`Missing required macOS CI script: ${macCiScript}`);
  }
  const lines = readFileSync(macCiScript, "utf8").split(/\r?\n/u);
  const trimmedLines = new Set(lines.map((line) => line.trim()));
  for (const [suite, spec] of Object.entries(requiredMacScriptSuites)) {
    if (!trimmedLines.has(`${suite}) ${spec.fn} ;;`)) {
      throw new Error(`${macCiScript}: missing case dispatch for suite ${suite} -> ${spec.fn}.`);
    }
    const fnLines = extractShellFunctionLines(lines, spec.fn);
    for (const command of spec.commands) {
      if (!fnLines.has(command)) {
        throw new Error(`${macCiScript}:${spec.fn}: missing required command ${command}`);
      }
    }
  }
}

/**
 * @param {Record<string, unknown>} workflow
 * @param {Record<string, unknown>} jobs
 * @param {string} label
 */
function checkMacCi(workflow, jobs, label) {
  /** @type {Array<{ name: string; job: Record<string, unknown>; ref: string }>} */
  const runCalls = [];
  /** @type {Array<{ name: string; job: Record<string, unknown>; ref: string }>} */
  const workerCalls = [];
  for (const [name, raw] of Object.entries(jobs)) {
    const job = record(raw);
    const uses = typeof job["uses"] === "string" ? job["uses"] : "";
    const runMatch = macosRunWorkflow.exec(uses);
    if (runMatch?.[1] !== undefined) {
      runCalls.push({ name, job, ref: runMatch[1] });
    }
    const workerMatch = macosWorkerWorkflow.exec(uses);
    if (workerMatch?.[1] !== undefined) {
      workerCalls.push({ name, job, ref: workerMatch[1] });
    }
  }
  const [runCall] = runCalls;
  if (runCall === undefined) {
    throw new Error(`${label}: missing required macOS runner call (macos-run.yml).`);
  }
  if (runCalls.length > 1) {
    throw new Error(`${label}: must have only one macos-run.yml call site.`);
  }
  const [workerCall] = workerCalls;
  if (workerCall === undefined || workerCalls.length > 1) {
    throw new Error(`${label}: must have exactly one macos-worker.yml call site.`);
  }
  if (!sha40.test(runCall.ref) || !sha40.test(workerCall.ref)) {
    throw new Error(`${label}: macos-run.yml and macos-worker.yml must be pinned to a 40-hex SHA.`);
  }
  if (workerCall.ref.toLowerCase() !== runCall.ref.toLowerCase()) {
    throw new Error(`${label}: macos-run.yml and macos-worker.yml must pin the same commit SHA.`);
  }
  checkMacDispatchInputs(workflow, label);
  checkMacJobGuards(jobs, workerCall.name, label);
  checkMacRunJob(runCall.job, label);
  checkMacWorkerJob(workerCall.job, label);
  checkMacCiScript();
}

/**
 * @param {Array<{ command: string; step: Record<string, unknown>; label: string }>} steps
 * @param {Record<string, unknown>} workflow
 * @param {Record<string, unknown>} jobs
 * @param {string} label
 */
function checkCi(steps, workflow, jobs, label) {
  for (const { command, step, label: stepLabel } of steps) {
    if (!requiredCiCommands.has(command)) {
      continue;
    }
    for (const field of ["if", "shell", "working-directory"]) {
      if (step[field] !== undefined) {
        throw new Error(`${stepLabel}: required gate "${command}" must not override ${field}.`);
      }
    }
  }
  const commands = steps.map(({ command }) => command);
  for (const command of requiredCiCommands) {
    if (!commands.includes(command)) {
      throw new Error(`${label}: missing required command ${command}`);
    }
  }
  if (
    !commands.some(
      (command) =>
        /\bsha256sum\s+-c\b/u.test(command) &&
        /[a-f\d]{64}["']?[^\n]+\/shellcheck\.tar\./iu.test(command) &&
        /[a-f\d]{64}["']?[^\n]+\/actionlint\.tar\./iu.test(command),
    )
  ) {
    throw new Error(`${label}: shellcheck and actionlint archives must be checksum-verified.`);
  }
  checkMacCi(workflow, jobs, label);
}

/** @param {string} file */
function checkWorkflow(file) {
  const workflow = record(parse(readFileSync(file, "utf8")));
  const isCi = file === ciWorkflow;
  if (isCi && /\bPI_COMPAT_HOST\b/u.test(JSON.stringify(workflow))) {
    throw new Error(`${file}: PI_COMPAT_HOST must not be set in repository CI.`);
  }
  const jobs = record(workflow["jobs"]);
  /** @type {Array<{ command: string; step: Record<string, unknown>; label: string }>} */
  const steps = [];
  for (const [name, raw] of Object.entries(jobs)) {
    const job = record(raw);
    const label = `${file}:${name}`;
    checkUses(job["uses"], label, allowsSharedWorkflow(workflow, job));
    requireFailurePropagation(job, label);
    if (Object.hasOwn(job, "container")) {
      checkImage(job["container"], label);
    }
    for (const [service, container] of Object.entries(record(job["services"]))) {
      checkImage(container, `${label}:${service}`);
    }
    for (const [index, rawStep] of array(job["steps"]).entries()) {
      const step = record(rawStep);
      const stepLabel = `${label}:step ${index + 1}`;
      const command = typeof step["run"] === "string" ? step["run"].trim() : "";
      checkUses(step["uses"], stepLabel);
      if (!(
        file === ".github/workflows/ci-prune.yml" &&
        name === "prune" &&
        command === "bash .github/scripts/ci-prune.sh"
      )) {
        requireFailurePropagation(step, stepLabel);
      }
      steps.push({ command, step, label: stepLabel });
    }
  }
  if (isCi) {
    checkCi(steps, workflow, jobs, file);
  }
}

/** @param {string} file */
function checkNativePragmas(file) {
  const source = readFileSync(file, "utf8").replace(/\\\r?\n/gu, "");
  const masked = source.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu,
    (token) => token.replace(/[^\n]/gu, " "),
  );
  const lines = source.split(/\r?\n/u);
  let approved = false;
  for (const [index, line] of masked.split("\n").entries()) {
    if (
      !/^\s*#\s*pragma\s+(?:clang|GCC)\s+(?:diagnostic\s+ignored|system_header)\b|\b_Pragma\b/u.test(
        line,
      )
    ) {
      continue;
    }
    if (
      approved ||
      file !== appNamePath ||
      lines[index] !== appNamePragma ||
      lines[index - 1] !== "#pragma clang diagnostic push" ||
      lines[index + 1]?.trim() !== "return [workspace fullPathForApplication:name];" ||
      lines[index + 2] !== "#pragma clang diagnostic pop"
    ) {
      throw new Error(`${file}:${index + 1}: unapproved native diagnostic suppression.`);
    }
    approved = true;
  }
}

const files = run("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
  .split("\0")
  .filter((file) => file !== "" && existsSync(file));
const extraConfig = files.find((file) => configFile.test(file) && !approvedConfigs.has(file));
if (existsSync("oxlint-suppressions.json") || extraConfig !== undefined) {
  throw new Error(
    `Unreviewed configuration or bulk suppressions: ${extraConfig ?? "oxlint-suppressions.json"}`,
  );
}
const workflows = files.filter((path) => workflowFile.test(path));
if (!workflows.includes(ciWorkflow)) {
  throw new Error(`Missing required workflow: ${ciWorkflow}`);
}
for (const file of workflows) {
  checkWorkflow(file);
}
for (const file of files.filter((path) => nativeFile.test(path))) {
  checkNativePragmas(file);
}
checkCoverage(files);
console.log("Source coverage, workflow integrity, and native diagnostic boundaries verified.");
