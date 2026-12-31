#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { compatGates, staticGates, nativeGates, runtimeGates } from "./compat-gates.mjs";

const shellScriptPattern = /\.(?:sh|bash|zsh)$/u;
const workflowPattern = /^\.github\/workflows\/.*\.ya?ml$/u;

/** @param {string} command @param {string[]} args @param {string} label */
function requireTool(command, args, label) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 15_000 });
  if (result.error !== undefined) {
    throw new Error(`Missing or failing required tool ${label}: ${result.error.message}`, {
      cause: result.error,
    });
  }
  if (result.status !== 0) {
    const stderr = result.stderr.trim();
    const detail = stderr !== "" ? stderr : String(result.signal ?? result.status ?? "unknown");
    throw new Error(`Missing or failing required tool ${label}: ${detail}`);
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
  const native =
    phase === "native" || phase === "helper" || phase === "observation" || phase === "vision";
  if (!native && phase !== "compat" && phase !== "static" && phase !== "runtime") {
    throw new Error(`Unknown acceptance phase: ${phase}`);
  }
  if (native && (process.platform !== "darwin" || process.arch !== "arm64")) {
    throw new Error("check:native requires Apple Silicon macOS (darwin/arm64).");
  }
  const byPhase = {
    compat: compatGates,
    static: staticGates,
    native: nativeGates,
    helper: nativeGates.filter((gate) => gate.name !== "observation" && gate.name !== "vision"),
    observation: nativeGates.filter((gate) => gate.name === "observation"),
    vision: nativeGates.filter((gate) => gate.name === "vision"),
    runtime: runtimeGates,
  };
  const selected = byPhase[phase];
  if (selected.length === 0) {
    throw new Error(`Acceptance phase ${phase} discovered no gates`);
  }
  return selected;
}

/**
 * @param {import("./compat-gates.mjs").Gate} gate
 * @param {{ child: import("node:child_process").ChildProcess | null }} state
 * @returns {Promise<{ error?: Error | undefined, status: number | null, signal: NodeJS.Signals | null }>}
 */
function runGate(gate, state) {
  return new Promise((resolve) => {
    let settled = false;
    /** @param {{ error?: Error | undefined, status: number | null, signal: NodeJS.Signals | null }} result */
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      state.child = null;
      resolve(result);
    };
    const child = spawn(gate.command, gate.args, { stdio: "inherit" });
    state.child = child;
    child.once("error", (error) => finish({ error, status: null, signal: null }));
    child.once("close", (status, signal) => finish({ status, signal }));
  });
}

/** @param {NodeJS.Signals | null} signal @returns {signal is "SIGINT" | "SIGTERM"} */
function isInterruptSignal(signal) {
  return signal === "SIGINT" || signal === "SIGTERM";
}

/** @param {string} phase */
async function runAcceptancePhase(phase) {
  const selected = selectPhaseGates(phase);
  /** @type {string[]} */
  const failures = [];
  /** @type {{ interrupted: "SIGINT" | "SIGTERM" | null, child: import("node:child_process").ChildProcess | null }} */
  const state = { interrupted: null, child: null };
  const getInterrupted = () => state.interrupted;
  /** @param {"SIGINT" | "SIGTERM"} signal */
  const onSignal = (signal) => {
    state.interrupted ??= signal;
    if (state.child !== null && state.child.exitCode === null && state.child.signalCode === null) {
      state.child.kill(signal);
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    for (const gate of selected) {
      if (getInterrupted() !== null) {
        break;
      }
      console.log(`\n=== ${gate.name} ===`);
      assertTestGateValid(gate);
      const result = await runGate(gate, state);
      const interrupt =
        getInterrupted() ?? (isInterruptSignal(result.signal) ? result.signal : null);
      if (interrupt !== null) {
        state.interrupted = interrupt;
        console.error(`${gate.name}: interrupted (${interrupt})`);
        break;
      }
      if (result.error !== undefined || result.status !== 0) {
        failures.push(gate.name);
        const reason = result.error?.message ?? result.signal ?? result.status ?? "unknown";
        console.error(`${gate.name}: failed (${String(reason)})`);
      }
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  const interrupted = getInterrupted();
  if (interrupted !== null) {
    process.exitCode = 128 + constants.signals[interrupted];
    return;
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
  await runAcceptancePhase(phase);
}
