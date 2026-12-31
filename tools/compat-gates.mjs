import { readdirSync } from "node:fs";

/** @typedef {{ name: string, command: string, args: string[] }} Gate */

const testDir = "tools/tests/";
const testSuffix = ".test.mjs";
const testFiles = readdirSync(new URL("./tests/", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(testSuffix))
  .map((entry) => `${testDir}${entry.name}`)
  .sort();

/** @param {string} file @param {string} family */
function matchesTestFamily(file, family) {
  const prefix = `${testDir}${family}`;
  return file === `${prefix}${testSuffix}` || file.startsWith(`${prefix}-`);
}

/** @param {string[]} families */
function discoverTestFiles(...families) {
  return families.flatMap((family) => {
    const files = testFiles.filter((file) => matchesTestFamily(file, family));
    if (files.length === 0) {
      throw new Error(`Test family ${family} discovered no test files`);
    }
    return files;
  });
}

const helperTests = discoverTestFiles(
  "clipboard-workspace",
  "daemon-installer",
  "helper-bundle",
  "objc-bridge",
  "observer-wake",
  "recorder",
);
const observationTests = discoverTestFiles("native-observation");
const visionTests = discoverTestFiles("screenshot-raster");
// These families cover portable and Mac-only paths, except browser-link inventory, which is portable.
const platformTests = discoverTestFiles(
  "browser-install",
  "browser-link",
  "roam-remote",
  "roam-settings",
  "roam-web-host",
).filter((file) => !matchesTestFamily(file, "browser-link-inventory"));
const piExtensionTests = discoverTestFiles(
  "pi-extension",
  "pi-action-cards",
  "pi-observation-cards",
);
export const piLifecycleTestFiles = discoverTestFiles("pi-lifecycle");
export const piValidationTestFiles = [...piExtensionTests, ...piLifecycleTestFiles];
const runtimeTests = [
  ...discoverTestFiles("native-client"),
  ...piExtensionTests,
  ...(process.platform === "darwin" ? piLifecycleTestFiles : []),
];
const nonPortableTests = new Set([
  ...helperTests,
  ...observationTests,
  ...visionTests,
  ...platformTests,
  ...runtimeTests,
]);
const portableTests = testFiles.filter((file) => !nonPortableTests.has(file));

const defaultTestTimeoutMs = 60_000;
const nativeTestTimeoutMs = 600_000;

/** @param {string} name @param {string[]} tests @param {number} [timeoutMs] @returns {Gate} */
function testGate(name, tests, timeoutMs = defaultTestTimeoutMs) {
  if (tests.length === 0) {
    throw new Error(`Test gate ${name} discovered no test files`);
  }
  return {
    name,
    command: "node",
    args: ["--test", `--test-timeout=${timeoutMs}`, ...tests],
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
  testGate("observation", observationTests, nativeTestTimeoutMs),
  // Roam validates the package's built exports before exercising worker teardown.
  build,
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
