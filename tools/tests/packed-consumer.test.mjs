import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { isObject } from "../../lib/guards.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const repoNodeModules = resolve(repoRoot, "node_modules");

const EXPECTED_DURABLE_EXPORTS = /** @type {const} */ ({
  MACUSE_DISPATCH_MEMO_KEY: { type: "string", value: "macuseDispatch" },
  MACUSE_DURABLE_EXTENSION_NAME: { type: "string", value: "fitchmultz.macuse" },
  MACUSE_LOCALITY_DOC_KIND: { type: "string", value: "fitchmultz.macuse.locality" },
  createMacuseDurableExtension: { type: "function" },
  createMacuseDurableExtensionWithPrimitives: { type: "function" },
  createMacuseDurableHost: { type: "function" },
  createMacuseDurableHostWithPrimitives: { type: "function" },
  isDurableHost: { type: "function" },
  loadMacuseDurableExtension: { type: "function" },
});

const CONSUMER_TS_SOURCE = `import {
  MACUSE_DISPATCH_MEMO_KEY,
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  createMacuseDurableExtension,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHost,
  createMacuseDurableHostWithPrimitives,
  isDurableHost,
  loadMacuseDurableExtension,
  type DurableContext,
  type MacuseDurableExtension,
  type MacuseDurableOptions,
} from "@fitchmultz/macuse/durable";

export const durableNames: readonly [string, string, string] = [
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  MACUSE_DISPATCH_MEMO_KEY,
];

export const durableOptions: MacuseDurableOptions = {
  host: "durable",
  platform: "darwin",
  arch: "arm64",
};

export function exercisePrimitives(candidate: unknown): MacuseDurableExtension | undefined {
  if (!isDurableHost(candidate)) {
    return undefined;
  }
  const host = createMacuseDurableHost(candidate, durableOptions);
  const direct = createMacuseDurableExtension(candidate, durableOptions);
  const rawHost = createMacuseDurableHostWithPrimitives(candidate, durableOptions);
  const rawDirect = createMacuseDurableExtensionWithPrimitives(candidate, durableOptions);
  void host;
  void direct;
  void rawHost;
  return rawDirect;
}

export function exerciseLoader(context: DurableContext): Promise<MacuseDurableExtension> {
  void context.abortSignal;
  return loadMacuseDurableExtension(durableOptions);
}
`;

const RUNTIME_CHECK_SOURCE = `import * as durable from "@fitchmultz/macuse/durable";

const entries = Object.entries(durable)
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([name, value]) => [name, typeof value, typeof value === "string" ? value : null]);

process.stdout.write(
  JSON.stringify({
    entries,
    emptyHostAccepted: durable.isDurableHost({}),
  }),
);
`;

/**
 * @param {string} jsonPath
 * @returns {Record<string, unknown>}
 */
function readJsonObject(jsonPath) {
  const parsed = /** @type {unknown} */ (JSON.parse(readFileSync(jsonPath, "utf8")));
  assert.ok(isObject(parsed), `Expected JSON object in ${jsonPath}`);
  return parsed;
}

/**
 * @param {string} packDir
 * @returns {string}
 */
function packTarball(packDir) {
  const packResult = spawnSync(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", packDir, "--json"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(
    packResult.status,
    0,
    `npm pack failed (exit ${String(packResult.status)}):\n${packResult.stderr}`,
  );
  const parsed = /** @type {unknown} */ (JSON.parse(packResult.stdout));
  /** @type {unknown} */
  let entry;
  if (Array.isArray(parsed)) {
    entry = parsed[0];
  } else if (isObject(parsed)) {
    entry = Object.values(parsed)[0];
  }
  assert.ok(isObject(entry), "Unexpected npm pack --json output");
  const filename = entry["filename"];
  assert.ok(typeof filename === "string", "npm pack output must include tarball filename");
  const tarballPath = resolve(packDir, filename);
  assert.ok(existsSync(tarballPath), `Packed tarball missing at ${tarballPath}`);
  return tarballPath;
}

/**
 * @param {Record<string, unknown>} unpackedPkg
 * @returns {string[]}
 */
function collectRuntimeDependencies(unpackedPkg) {
  const directDeps = unpackedPkg["dependencies"];
  assert.ok(isObject(directDeps), "Unpacked package.json must declare dependencies");
  const peerDeps = unpackedPkg["peerDependencies"];
  const peerNames = new Set(isObject(peerDeps) ? Object.keys(peerDeps) : []);

  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const queue = Object.keys(directDeps);
  while (queue.length > 0) {
    const depName = queue.shift();
    if (depName === undefined || seen.has(depName)) {
      continue;
    }
    assert.equal(
      peerNames.has(depName),
      false,
      `Runtime dependency closure must not include optional peer "${depName}"`,
    );
    seen.add(depName);
    const depPkgPath = resolve(repoNodeModules, depName, "package.json");
    assert.ok(existsSync(depPkgPath), `Missing repo dependency "${depName}" at ${depPkgPath}`);
    const depPkg = readJsonObject(depPkgPath);
    const nestedDeps = depPkg["dependencies"];
    if (isObject(nestedDeps)) {
      for (const nested of Object.keys(nestedDeps)) {
        if (!seen.has(nested)) {
          queue.push(nested);
        }
      }
    }
  }
  return [...seen].sort((left, right) => left.localeCompare(right));
}

/**
 * @param {string} consumerNodeModules
 * @param {string} packageName
 */
function linkRepoPackage(consumerNodeModules, packageName) {
  const source = resolve(repoNodeModules, packageName);
  assert.ok(existsSync(source), `Missing package "${packageName}" in ${repoNodeModules}`);
  const target = resolve(consumerNodeModules, packageName);
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(source, target, "dir");
}

/**
 * @param {string} scriptPath
 * @param {readonly string[]} args
 * @param {string} cwd
 * @returns {{ status: number | null; stdout: string; stderr: string }}
 */
function runNodeScript(scriptPath, args, cwd) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: "utf8",
    input: "",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

nodeTest("packed tarball works in an external consumer with and without Durable", async (t) => {
  const tempRoot = mkdtempSync(resolve(tmpdir(), "macuse-packed-consumer-"));
  try {
    const packDir = resolve(tempRoot, "pack");
    const consumerDir = resolve(tempRoot, "consumer");
    const consumerNodeModules = resolve(consumerDir, "node_modules");
    const pkgDir = resolve(consumerNodeModules, "@fitchmultz", "macuse");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    const tarballPath = packTarball(packDir);
    const extractResult = spawnSync(
      "tar",
      ["-xzf", tarballPath, "--strip-components=1", "-C", pkgDir],
      { encoding: "utf8" },
    );
    assert.equal(
      extractResult.status,
      0,
      `tar extract failed (exit ${String(extractResult.status)}):\n${extractResult.stderr}`,
    );

    const unpackedPkg = readJsonObject(resolve(pkgDir, "package.json"));
    const runtimeDeps = collectRuntimeDependencies(unpackedPkg);
    for (const depName of [...runtimeDeps, "@types/node", "typescript"]) {
      linkRepoPackage(consumerNodeModules, depName);
    }

    const peerDeps = unpackedPkg["peerDependencies"];
    if (isObject(peerDeps)) {
      for (const peerName of Object.keys(peerDeps)) {
        assert.equal(
          existsSync(resolve(consumerNodeModules, peerName)),
          false,
          `Optional peer "${peerName}" must not be installed in bare consumer`,
        );
      }
    }

    writeFileSync(
      resolve(consumerDir, "package.json"),
      `${JSON.stringify({ name: "macuse-packed-consumer", private: true, type: "module" }, null, 2)}\n`,
    );
    writeFileSync(
      resolve(consumerDir, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2025",
            lib: ["ES2025", "ESNext.Disposable"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            skipLibCheck: false,
            exactOptionalPropertyTypes: true,
            noPropertyAccessFromIndexSignature: true,
            noEmit: true,
            types: ["node"],
          },
          include: ["consumer.ts"],
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(resolve(consumerDir, "consumer.ts"), CONSUMER_TS_SOURCE);
    writeFileSync(resolve(consumerDir, "runtime-check.mjs"), RUNTIME_CHECK_SOURCE);

    function checkConsumerTypes() {
      const tscBin = resolve(consumerNodeModules, "typescript", "bin", "tsc");
      const result = runNodeScript(
        tscBin,
        ["--noEmit", "-p", resolve(consumerDir, "tsconfig.json")],
        consumerDir,
      );
      assert.equal(
        result.status,
        0,
        `Consumer tsc --noEmit failed:\n${result.stdout}${result.stderr}`,
      );
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    }

    await t.test("typechecks without optional peers or DOM lib", checkConsumerTypes);

    await t.test(
      "imports all 9 @fitchmultz/macuse/durable exports at runtime from the unpacked tarball",
      () => {
        const result = runNodeScript(resolve(consumerDir, "runtime-check.mjs"), [], consumerDir);
        assert.equal(result.status, 0, `Runtime import failed:\n${result.stderr}`);
        assert.equal(result.stderr, "");

        const payload = /** @type {unknown} */ (JSON.parse(result.stdout));
        assert.ok(isObject(payload), "Runtime check must emit a JSON object");
        assert.equal(payload["emptyHostAccepted"], false);

        const rawEntries = payload["entries"];
        assert.ok(Array.isArray(rawEntries), "Runtime check entries must be an array");
        const expectedEntries = Object.entries(EXPECTED_DURABLE_EXPORTS)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([name, spec]) => [name, spec.type, "value" in spec ? spec.value : null]);
        assert.equal(expectedEntries.length, 9);
        assert.deepEqual(rawEntries, expectedEntries);
      },
    );

    await t.test(
      "runs shipped CLI bins from the unpacked tarball with exit code 0 and clean stdout/stderr",
      () => {
        const macuseHelp = runNodeScript(
          resolve(pkgDir, "tools/macuse.mjs"),
          ["--help"],
          consumerDir,
        );
        assert.equal(macuseHelp.status, 0, macuseHelp.stderr);
        assert.equal(macuseHelp.stderr, "");
        assert.match(macuseHelp.stdout, /\bUsage:/u);

        const configResult = runNodeScript(
          resolve(pkgDir, "tools/macuse-config.mjs"),
          ["generic"],
          consumerDir,
        );
        assert.equal(configResult.status, 0, configResult.stderr);
        assert.equal(configResult.stderr, "");
        const configJson = /** @type {unknown} */ (JSON.parse(configResult.stdout));
        assert.ok(isObject(configJson), "macuse-config generic must output a JSON object");
        const servers = configJson["mcpServers"];
        assert.ok(isObject(servers), "macuse-config output must include mcpServers");
        const macuseServer = servers["macuse"];
        assert.ok(isObject(macuseServer), "macuse-config output must include mcpServers.macuse");
        assert.equal(macuseServer["command"], process.execPath);
        const serverArgs = macuseServer["args"];
        assert.ok(Array.isArray(serverArgs) && typeof serverArgs[0] === "string");
        assert.equal(
          realpathSync(serverArgs[0]),
          realpathSync(resolve(pkgDir, "tools/macuse-mcp.mjs")),
        );

        const doctorHelp = runNodeScript(
          resolve(pkgDir, "tools/macuse-doctor.mjs"),
          ["--help"],
          consumerDir,
        );
        assert.equal(doctorHelp.status, 0, doctorHelp.stderr);
        assert.equal(doctorHelp.stderr, "");
        assert.match(doctorHelp.stdout, /\bUsage:/u);

        const mcpHelp = runNodeScript(
          resolve(pkgDir, "tools/macuse-mcp.mjs"),
          ["--help"],
          consumerDir,
        );
        assert.equal(mcpHelp.status, 0, mcpHelp.stderr);
        assert.equal(mcpHelp.stderr, "");
        assert.equal(mcpHelp.stdout, "");
      },
    );

    await t.test("binds the packed extension to the installed Durable peer", () => {
      linkRepoPackage(consumerNodeModules, "@earendil-works/pi-durable");
      // Exercise the public loader, which resolves the optional SDK at runtime.
      const consumer = resolve(consumerDir, "consumer.ts");
      writeFileSync(
        consumer,
        `import { loadMacuseDurableExtension } from "@fitchmultz/macuse/durable";
const extension = await loadMacuseDurableExtension({ platform: "darwin", arch: "arm64" });
process.stdout.write(JSON.stringify({ name: extension.name, tools: extension.tools.length }));
`,
      );
      checkConsumerTypes();
      const result = runNodeScript(consumer, [], consumerDir);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { name: "fitchmultz.macuse", tools: 8 });
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
