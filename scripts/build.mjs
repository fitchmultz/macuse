import { rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

/** @param {typeof import("esbuild")} esbuild */
export async function buildPackage(esbuild) {
  rmSync(resolve(root, "dist/extensions"), { recursive: true, force: true });
  await esbuild.build({
    absWorkingDir: root,
    entryPoints: { macuse: "extensions/entry.ts", "macuse-darwin": "extensions/macuse.ts" },
    outdir: "dist/extensions",
    splitting: true,
    minify: true,
    // These modules locate assets (and hash their own source) relative to the original lib/ URLs.
    external: ["browser-install", "helper-build", "helper-release"].map((name) =>
      resolve(root, "lib", `${name}.mjs`),
    ),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    packages: "external",
  });
}

if (import.meta.main) {
  await buildPackage(await import("esbuild"));
}
