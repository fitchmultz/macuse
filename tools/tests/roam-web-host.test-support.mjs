import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempDisposableSync, realpathSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isUnknownArray } from "../../lib/guards.mjs";
import { hostFunction, record, repo } from "./roam-web-ui.test-support.mjs";

const hosts = process.env["MACUSE_MATRIX_HOSTS_DIR"] ?? "/Volumes/Scratch/pi-subagents-6cell-hosts";

const FACET_FILES = /** @type {const} */ ({
  server: "server.ts",
  worker: "worker.ts",
  web: "web.tsx",
});

/** @typedef {keyof typeof FACET_FILES} FacetKind */

/**
 * @returns {Array<{ host: "official" | "fitch-fork"; modules: string; skip: boolean }>}
 */
export function roamMatrixEntries() {
  return /** @type {const} */ (["official", "fitch-fork"]).map((host) => {
    const modules =
      host === "official" && process.env["MACUSE_MATRIX_HOSTS_DIR"] === undefined
        ? join(repo, "node_modules/@earendil-works")
        : join(hosts, host, "node_modules/@earendil-works");
    // A sibling checkout may have workspace links before its packages are built.
    // Explicit matrix runs must still fail on an incomplete installation.
    const skip =
      host === "fitch-fork" &&
      process.env["MACUSE_MATRIX_HOSTS_DIR"] === undefined &&
      (!existsSync(join(modules, "pi-roam/dist/pi-roam.js")) ||
        !existsSync(join(modules, "pi-roam/dist/src/api/v1/worker.js")) ||
        [
          "chord",
          "pi-ai",
          "pi-codemode",
          "pi-durable",
          "pi-env",
          "pi-mcp",
          "pi-schema",
          "pi-telemetry",
        ].some((name) => !existsSync(join(modules, name, "dist/index.js"))));
    return { host, modules, skip };
  });
}

/** @param {string} path @returns {Promise<Record<string, unknown>>} */
export async function loadModule(path) {
  return record(await import(pathToFileURL(path).href));
}

/**
 * @param {string} modules
 * @param {readonly FacetKind[]} facetKinds
 * @param {(ctx: {
 *   root: string;
 *   plugin: Record<string, unknown>;
 *   facets: Partial<Record<FacetKind, Record<string, unknown>>>;
 *   evaluateFacet: (...args: unknown[]) => unknown;
 *   context: unknown;
 * }) => Promise<void>} run
 * @returns {Promise<void>}
 */
export async function withBuiltFacets(modules, facetKinds, run) {
  // Keep the host's node_modules outside Chord's plugin source region.
  using stage = mkdtempDisposableSync(join(tmpdir(), "macuse-roam-plugin-"));
  for (const part of ["package.json", "roam", "lib", "skills"]) {
    cpSync(join(repo, part), join(stage.path, part), { recursive: true });
  }
  const root = join(modules, "pi-roam/dist");
  const { KINDS } = await loadModule(join(root, "src/app.js"));
  const { PLUGIN_API } = await loadModule(join(root, "src/install.js"));
  const { HOST_EXPORTS } = await loadModule(join(root, "src/api/v1/testing/host-exports.js"));
  const { discoverOneRepository } = await loadModule(join(root, "src/repository-discovery.js"));
  const { buildFacet, evaluateFacet } = await loadModule(
    join(modules, "chord/dist/node/plugins/index.js"),
  );
  const { BACKGROUND_CONTEXT: context } = await loadModule(
    join(modules, "chord/dist/context/index.js"),
  );
  assert.ok(
    hostFunction(discoverOneRepository) && hostFunction(buildFacet) && hostFunction(evaluateFacet),
  );
  const kinds = record(KINDS);
  const { plugins, problems } = record(
    await discoverOneRepository(stage.path, Object.keys(kinds), context),
  );
  assert.deepEqual(problems, []);
  assert.ok(isUnknownArray(plugins) && plugins.length === 1);
  const plugin = record(plugins[0]);
  /** @type {Partial<Record<FacetKind, Record<string, unknown>>>} */
  const facets = {};
  for (const kind of facetKinds) {
    assert.equal(
      record(plugin["facets"])[kind],
      join(realpathSync(stage.path), "roam", FACET_FILES[kind]),
    );
    const options = { ...record(kinds[kind]), api: PLUGIN_API, hostExports: HOST_EXPORTS, plugins };
    const built = record(await buildFacet(plugin, kind, options, context));
    assert.equal(built["kind"], "script", JSON.stringify(built["errors"]));
    facets[kind] = built;
  }
  await run({ root, plugin, facets, evaluateFacet, context });
}

/**
 * @param {string} root
 * @returns {Promise<{
 *   req: NodeJS.Require;
 *   react: Record<string, unknown>;
 *   createElement: (...args: unknown[]) => unknown;
 *   renderToStaticMarkup: (...args: unknown[]) => unknown;
 *   piWeb: Record<string, unknown>;
 *   hostPackages: Record<string, unknown>;
 * }>}
 */
export async function loadWebHostPackages(root) {
  const entry = realpathSync(join(root, "src/app.js"));
  const req = createRequire(entry);
  const elanor = findPackageJSON("@earendil-works/elanor-react", entry);
  assert.ok(elanor !== undefined);
  const react = await loadModule(req.resolve("react"));
  const jsxRuntime = await loadModule(req.resolve("react/jsx-runtime"));
  const reactDomServer = await loadModule(req.resolve("react-dom/server"));
  const { renderToStaticMarkup } = reactDomServer;
  const { createElement } = react;
  assert.ok(hostFunction(renderToStaticMarkup) && hostFunction(createElement));
  const piV1 = await loadModule(join(root, "src/api/v1/index.js"));
  const piWeb = await loadModule(join(root, "src/api/v1/web.js"));
  const piHarness = await loadModule(join(root, "plugins/harness/contract.js"));
  return {
    req,
    react,
    createElement,
    renderToStaticMarkup,
    piWeb,
    hostPackages: {
      react,
      "react/jsx-runtime": jsxRuntime,
      "@earendil-works/elanor-react": await loadModule(join(dirname(elanor), "dist/index.js")),
      "@earendil-works/pi-roam/v1": piV1,
      "@earendil-works/pi-roam/v1/harness": piHarness,
      "@earendil-works/pi-roam/v1/web": piWeb,
    },
  };
}

/**
 * @param {(...args: unknown[]) => unknown} evaluateFacet
 * @param {Record<string, unknown>} built
 * @param {Record<string, unknown>} plugin
 * @param {Record<string, unknown>} hostPackages
 * @returns {Map<string, unknown[]>}
 */
export function evaluateWebRegistries(evaluateFacet, built, plugin, hostPackages) {
  const { setup } = record(evaluateFacet(built, { plugin, hostPackages }));
  assert.ok(hostFunction(setup));
  /** @type {Map<string, unknown[]>} */
  const registries = new Map();
  /** @param {unknown} registry @param {unknown} values */
  function contribute(registry, values) {
    assert.ok(isUnknownArray(values));
    registries.set(String(record(registry)["name"]), values);
  }
  setup({}, { contribute });
  return registries;
}
