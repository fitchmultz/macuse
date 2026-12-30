import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { buildPackage } from "./build.mjs";

async function localEsbuild() {
  try {
    return await import("esbuild");
  } catch {
    return null;
  }
}

/** @param {string} url @returns {Promise<typeof import("esbuild")>} */
const loadEsbuild = (url) => import(url);

const esbuild = await localEsbuild();
if (esbuild !== null) {
  await buildPackage(esbuild);
} else {
  // Git installs omit dev dependencies. Never install or prune the checkout's dependency tree.
  using temp = mkdtempDisposableSync(join(tmpdir(), "pi-esbuild-"));
  const args = [
    "install",
    "--prefix",
    temp.path,
    "--no-save",
    "--no-package-lock",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `esbuild@${manifest.devDependencies.esbuild}`,
  ];
  // Other package managers also set npm_execpath, sometimes to a native executable.
  const npm = process.env["npm_execpath"];
  if (npm !== undefined && basename(npm) === "npm-cli.js") {
    execFileSync(process.execPath, [npm, ...args], { cwd: temp.path, stdio: "inherit" });
  } else {
    execFileSync("npm", args, { cwd: temp.path, stdio: "inherit" });
  }
  const require = createRequire(join(temp.path, "package.json"));
  const moduleUrl = pathToFileURL(require.resolve("esbuild")).href;
  await buildPackage(await loadEsbuild(moduleUrl));
}
