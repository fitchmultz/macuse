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
const pinnedAction = /^[^@\s]+@[a-f\d]{40}$/iu;
const pinnedImage = /^[^@\s]+@sha256:[a-f\d]{64}$/iu;
const sharedWorkflow = /^fitchmultz\/\.github\/\.github\/workflows\/[^/]+\.ya?ml@main$/u;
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
  "node tools/check-compat.mjs helper",
  "node tools/check-compat.mjs observation",
  "node tools/check-compat.mjs vision",
  "npm audit --package-lock-only",
]);

/**
 * @param {Array<{ command: string; step: Record<string, unknown>; label: string }>} steps
 * @param {string} label
 */
function checkCi(steps, label) {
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
}

/** @param {string} file */
function checkWorkflow(file) {
  const workflow = record(parse(readFileSync(file, "utf8")));
  const isCi = file === ciWorkflow;
  if (isCi && /\bPI_COMPAT_HOST\b/u.test(JSON.stringify(workflow))) {
    throw new Error(`${file}: PI_COMPAT_HOST must not be set in repository CI.`);
  }
  /** @type {Array<{ command: string; step: Record<string, unknown>; label: string }>} */
  const steps = [];
  for (const [name, raw] of Object.entries(record(workflow["jobs"]))) {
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
    checkCi(steps, file);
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
