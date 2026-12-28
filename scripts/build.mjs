import { mkdirSync, mkdtempDisposableSync, readdirSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";

/** @param {typeof import("esbuild")} esbuild @param {string} [root] */
export async function buildPackage(esbuild, root = resolve(import.meta.dirname, "..")) {
  const dist = resolve(root, "dist");
  mkdirSync(dist, { recursive: true });
  const target = resolve(dist, "extensions");
  using staging = mkdtempDisposableSync(resolve(dist, ".extensions-"));
  // Keep the same depth as the published bundle for relative external imports.
  const output = staging.path;
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: { macuse: "extensions/entry.ts", "macuse-darwin": "extensions/macuse.ts" },
    outdir: output,
    splitting: true,
    minify: true,
    // Preserve the native transport boundary and asset-relative imports in lib/.
    // The helper build also hashes its own source as part of the release identity.
    external: ["browser-install", "native-client"].map((name) =>
      resolve(root, "lib", `${name}.mjs`),
    ),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    supported: { using: false },
    packages: "external",
  });
  using durable = mkdtempDisposableSync(resolve(dist, ".durable-"));
  const durableStaging = durable.path;
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: { index: "lib/durable/index.mjs" },
    outdir: durableStaging,
    bundle: true,
    minify: true,
    format: "esm",
    platform: "node",
    target: "node24",
    supported: { using: false },
    packages: "external",
    // Keep helper hashing and native asset paths relative to the installed session module.
    external: [resolve(root, "lib", "macuse-session.mjs")],
  });
  const durableTarget = resolve(dist, "durable");
  mkdirSync(durableTarget, { recursive: true });
  renameSync(resolve(durableStaging, "index.js"), resolve(durableTarget, "index.js"));
  mkdirSync(target, { recursive: true });
  const files = readdirSync(output);
  // Publish chunks before the stable entries that import them, and keep old chunks until both entries exist.
  const priority = (/** @type {string} */ name) => {
    if (name === "macuse.js") {
      return 2;
    }
    return name === "macuse-darwin.js" ? 1 : 0;
  };
  for (const name of files.sort((a, b) => priority(a) - priority(b))) {
    renameSync(resolve(output, name), resolve(target, name));
  }
  for (const name of readdirSync(target)) {
    if (!files.includes(name)) {
      rmSync(resolve(target, name), { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  await buildPackage(await import("esbuild"));
}
