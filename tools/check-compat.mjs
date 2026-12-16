#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { compatGates, staticGates, nativeGates, runtimeGates } from "./compat-gates.mjs";

const phase = process.argv[2] ?? "compat";
if (phase !== "compat" && phase !== "static" && phase !== "native" && phase !== "runtime") {
  throw new Error(`Unknown acceptance phase: ${phase}`);
}
const gates = {
  compat: compatGates,
  static: staticGates,
  native: nativeGates,
  runtime: runtimeGates,
};

/** @type {string[]} */
const failures = [];
for (const gate of gates[phase]) {
  console.log(`\n=== ${gate.name} ===`);
  const result = spawnSync(gate.command, gate.args, { stdio: "inherit" });
  if (result.error !== undefined || result.status !== 0) {
    failures.push(gate.name);
    console.error(
      `${gate.name}: failed (${result.error?.message ?? result.signal ?? result.status ?? "unknown"})`,
    );
  }
}
if (failures.length > 0) {
  console.error(`Acceptance failed: ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("All compatibility gates passed.");
}
