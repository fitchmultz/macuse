import { existsSync, readdirSync } from "node:fs";

/** @typedef {{ name: string, command: string, args: string[] }} Gate */

const helperTests = [
  "clipboard-workspace",
  "daemon-installer",
  "helper-bundle",
  "native-observation",
  "objc-bridge",
  "observer-wake",
  "recorder",
];
const visionTests = ["screenshot-raster"];
// These files test both portable behavior and Mac-only browser and Roam paths.
const platformTests = [
  "browser-install",
  "browser-link",
  "browser-link-page-actions",
  "roam-remote",
  "roam-settings",
];
const runtimeTests = [
  "native-client",
  "pi-extension",
  "pi-extension-images",
  "pi-extension-locality",
  "pi-action-cards",
  "pi-observation-cards",
  ...(process.platform === "darwin" ? ["pi-lifecycle"] : []),
];
const portableTests = readdirSync(new URL("./tests/", import.meta.url))
  .filter((file) => file.endsWith(".test.mjs"))
  .sort()
  .map((file) => file.slice(0, -".test.mjs".length))
  .filter(
    (name) =>
      name !== "recorder-live" &&
      !helperTests.includes(name) &&
      !visionTests.includes(name) &&
      !platformTests.includes(name) &&
      !runtimeTests.includes(name),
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
const platform = testGate("platform", platformTests);

/** @type {Gate[]} */
export const staticGates = [
  build,
  { name: "lint", command: "npm", args: ["run", "lint"] },
  typecheck,
  testGate("portable", portableTests),
  platform,
  { name: "format", command: "npm", args: ["run", "format:check"] },
  { name: "size", command: "sh", args: ["tools/check-size.sh"] },
  { name: "waivers", command: "node", args: ["tools/check-waivers.mjs", "--probe"] },
  // A selected host replaces the development dependencies and lockfile.
  ...(process.env["PI_COMPAT_HOST"] === undefined
    ? [{ name: "lock-freshness", command: "node", args: ["tools/check-lock-freshness.mjs"] }]
    : []),
  { name: "policy", command: "node", args: ["tools/check-engineering-policy.mjs"] },
  { name: "mcp", command: "node", args: ["tools/validate-macuse.mjs", "extension", "--mcp-only"] },
  { name: "package", command: "npm", args: ["run", "pack:check"] },
];

export const workflowGates = [
  { name: "workflows", command: "npm", args: ["run", "check:workflows"] },
];

/** @type {Gate[]} */
export const nativeGates = [
  ...(process.platform === "darwin"
    ? [
        {
          name: "swift-format",
          command: "xcrun",
          args: [
            "swift-format",
            "lint",
            "--configuration",
            ".swift-format",
            "--strict",
            "--recursive",
            "native",
            "lib/helper-install.swift",
            "tools/fixtures",
            "tools/tests",
          ],
        },
      ]
    : []),
  testGate("helper", helperTests, nativeTestTimeoutMs),
  platform,
  testGate("vision", visionTests, nativeTestTimeoutMs),
];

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
