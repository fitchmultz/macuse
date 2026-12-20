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
    // Preserve the native transport boundary and asset-relative imports in lib/.
    // The helper build also hashes its own source as part of the release identity.
    external: ["browser-install", "native-client"].map((name) =>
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
