#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { compatGates, staticGates, nativeGates, runtimeGates } from "./compat-gates.mjs";

const shellScriptPattern = /\.(?:sh|bash|zsh)$/u;
const workflowPattern = /^\.github\/workflows\/.*\.ya?ml$/u;

/** @param {string} command @param {string[]} args @param {string} label */
function requireTool(command, args, label) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 15_000 });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(
      `Missing or failing required tool ${label}: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
}

/** @param {string} command @param {string[]} args @param {string} label */
function runCheckCommand(command, args, label) {
  const result = spawnSync(command, args, { stdio: "inherit", timeout: 60_000 });
  if (result.error !== undefined || result.status !== 0) {
    const reason = result.error?.message ?? String(result.status ?? "unknown");
    throw new Error(`${label} failed (${reason})`);
  }
}

/** @returns {void} */
function runWorkflowChecks() {
  requireTool("shellcheck", ["--version"], "shellcheck");
  requireTool("actionlint", ["--version"], "actionlint");
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file !== "" && existsSync(file));
  const workflows = files.filter((file) => workflowPattern.test(file));
  if (workflows.length === 0) {
    throw new Error("Workflow check discovered no GitHub Actions workflow files");
  }
  runCheckCommand("actionlint", ["-shellcheck", "shellcheck", ...workflows], "actionlint");
  const scripts = files.filter((file) => shellScriptPattern.test(file));
  if (scripts.length > 0) {
    runCheckCommand("shellcheck", scripts, "shellcheck");
  }
  console.log(
    `Workflow checks passed (${workflows.length} workflow(s), ${scripts.length} script(s)).`,
  );
}

const testTimeoutPattern = /^--test-timeout=[1-9]\d*$/u;

/** @param {import("./compat-gates.mjs").Gate} gate */
function assertTestGateValid(gate) {
  if (gate.command !== "node" || gate.args[0] !== "--test") {
    return;
  }
  const hasTimeout = testTimeoutPattern.test(gate.args[1] ?? "");
  const testFiles = gate.args.slice(hasTimeout ? 2 : 1);
  if (testFiles.length === 0) {
    throw new Error(`Gate ${gate.name} has an empty test file list`);
  }
  for (const file of testFiles) {
    if (!existsSync(file)) {
      throw new Error(`Gate ${gate.name} references missing test file: ${file}`);
    }
  }
}

/** @param {string} phase @returns {import("./compat-gates.mjs").Gate[]} */
function selectPhaseGates(phase) {
  if (phase !== "compat" && phase !== "static" && phase !== "native" && phase !== "runtime") {
    throw new Error(`Unknown acceptance phase: ${phase}`);
  }
  if (phase === "native" && (process.platform !== "darwin" || process.arch !== "arm64")) {
    throw new Error("check:native requires Apple Silicon macOS (darwin/arm64).");
  }
  const byPhase = {
    compat: compatGates,
    static: staticGates,
    native: nativeGates,
    runtime: runtimeGates,
  };
  const selected = byPhase[phase];
  if (selected.length === 0) {
    throw new Error(`Acceptance phase ${phase} discovered no gates`);
  }
  return selected;
}

/** @param {string} phase */
function runAcceptancePhase(phase) {
  const selected = selectPhaseGates(phase);
  /** @type {string[]} */
  const failures = [];
  for (const gate of selected) {
    console.log(`\n=== ${gate.name} ===`);
    assertTestGateValid(gate);
    const result = spawnSync(gate.command, gate.args, { stdio: "inherit" });
    if (result.error !== undefined || result.status !== 0) {
      failures.push(gate.name);
      const reason = result.error?.message ?? result.signal ?? result.status ?? "unknown";
      console.error(`${gate.name}: failed (${String(reason)})`);
    }
  }
  if (failures.length > 0) {
    console.error(`Acceptance failed: ${failures.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log("All compatibility gates passed.");
}

const phase = process.argv[2] ?? "compat";
if (phase === "workflows") {
  runWorkflowChecks();
} else {
  runAcceptancePhase(phase);
}
