import { existsSync, readdirSync } from "node:fs";

/** @typedef {{ name: string, command: string, args: string[] }} Gate */

const nativeTests = [
  "clipboard-workspace",
  "helper-bundle",
  "native-observation",
  "objc-bridge",
  "observer-wake",
  "recorder",
  "screenshot-raster",
];
const macOnlyRuntimeTests = ["pi-lifecycle"];
const runtimeTests = [
  "native-client",
  "pi-extension",
  ...(process.platform === "darwin" ? macOnlyRuntimeTests : []),
];
const portableTests = readdirSync(new URL("./tests/", import.meta.url))
  .filter((file) => file.endsWith(".test.mjs"))
  .sort()
  .map((file) => file.slice(0, -".test.mjs".length))
  .filter(
    (name) =>
      name !== "recorder-live" &&
      !nativeTests.includes(name) &&
      !runtimeTests.includes(name) &&
      !macOnlyRuntimeTests.includes(name),
  );

const defaultTestTimeoutMs = 60_000;
const nativeTestTimeoutMs = 600_000;

/** @param {string} name @param {string[]} tests @param {number} [timeoutMs] @returns {Gate} */
function testGate(name, tests, timeoutMs = defaultTestTimeoutMs) {
  if (tests.length === 0) {
    throw new Error(`Test gate ${name} discovered no test files`);
  }
  const files = tests.map((test) => {
    const file = `tools/tests/${test}.test.mjs`;
    if (!existsSync(new URL(`./tests/${test}.test.mjs`, import.meta.url))) {
      throw new Error(`Test gate ${name} references missing file ${file}`);
    }
    return file;
  });
  return {
    name,
    command: "node",
    args: ["--test", `--test-timeout=${timeoutMs}`, ...files],
  };
}

const build = { name: "build", command: "npm", args: ["run", "build"] };
const typecheck = { name: "typecheck", command: "npm", args: ["run", "typecheck"] };

/** @type {Gate[]} */
export const staticGates = [
  build,
  { name: "lint", command: "npm", args: ["run", "lint"] },
  typecheck,
  testGate("portable", portableTests),
  { name: "format", command: "npm", args: ["run", "format:check"] },
  // A selected host replaces the development dependencies and lockfile.
  ...(process.env.PI_COMPAT_HOST === undefined
    ? [{ name: "lock-freshness", command: "node", args: ["tools/check-lock-freshness.mjs"] }]
    : []),
  { name: "policy", command: "node", args: ["tools/check-engineering-policy.mjs"] },
  { name: "mcp", command: "node", args: ["tools/validate-macuse.mjs", "extension", "--mcp-only"] },
  { name: "package", command: "npm", args: ["run", "pack:check"] },
];

export const workflowGates = [
  { name: "workflows", command: "npm", args: ["run", "check:workflows"] },
];

export const nativeGates = [testGate("native", nativeTests, nativeTestTimeoutMs)];

// pi-compatibility.yml passes PI_PACKAGE_DIR for official Pi and Fitch Pi.
// Both check:compat and check:runtime qualify that selected host.
export const runtimeGates = [
  build,
  typecheck,
  testGate("runtime", runtimeTests),
  ...(process.platform === "darwin"
    ? [
        { name: "pi-host", command: "node", args: ["tools/validate-pi-host.mjs"] },
        { name: "pi-cli", command: "node", args: [".github/scripts/validate-pi-cli.mjs"] },
      ]
    : []),
];

// The local host is the development host, so typecheck it only once.
export const compatGates = [
  ...new Set([...staticGates, ...workflowGates, ...nativeGates, ...runtimeGates]),
];
