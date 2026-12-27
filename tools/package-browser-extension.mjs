import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempDisposableSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import manifest from "../browser/manifest.json" with { type: "json" };
import { browserFiles, storeVersion } from "../lib/browser-install.mjs";
import { manifestVersion } from "../lib/browser-wire.mjs";

const output = process.argv[2];
if (output === undefined || output === "") {
  throw new Error("Usage: node tools/package-browser-extension.mjs <output.zip>");
}

// The dashboard assigns the item ID. Only the unpacked build uses the development key.
// Agent expressions aren't user-provided scripts: omit both the API and the implementation.
/** @param {typeof manifest} source */
function buildStoreManifest(source) {
  if (source.manifest_version !== 3) {
    throw new Error("Expected a Manifest V3 browser manifest.");
  }
  if (manifestVersion(storeVersion) === null) {
    throw new Error(`Invalid Chrome Web Store version: ${storeVersion}.`);
  }
  if (typeof source.key !== "string" || source.key === "") {
    throw new Error("Expected a non-empty unpacked manifest key.");
  }
  const { key: _key, permissions, ...common } = source;
  const store = {
    ...common,
    version: storeVersion,
    permissions: permissions.filter((name) => name !== "userScripts"),
  };
  if (Object.hasOwn(store, "key") || store.permissions.includes("userScripts")) {
    throw new Error("Store manifest must omit key and userScripts.");
  }
  return store;
}

const store = buildStoreManifest(manifest);
const denied = `export async function evaluate() {
  return {
    error: {
      code: "permission_denied",
      message: "page_eval is unavailable in the Chrome Web Store edition of Macuse. Load the unpacked extension for custom JavaScript.",
    },
  };
}
`;

/** @param {string} stagePath */
async function stagePackage(stagePath) {
  const stamp = new Date("2000-01-01T00:00:00Z");
  for (const file of browserFiles) {
    const target = join(stagePath, file);
    await mkdir(dirname(target), { recursive: true });
    if (file === "manifest.json") {
      await writeFile(target, `${JSON.stringify(store, null, 2)}\n`);
    } else if (file === "evaluate.js") {
      await writeFile(target, denied);
    } else {
      await copyFile(join(import.meta.dirname, "../browser", file), target);
    }
    await chmod(target, 0o644);
    await utimes(target, stamp, stamp);
  }
  // Info-ZIP: no timestamps beyond the fixed DOS date, local UID/GID or extra attributes.
  await promisify(execFile)("zip", ["-Xq", "upload.zip", ...browserFiles], {
    cwd: stagePath,
    env: { PATH: process.env.PATH, TZ: "UTC" },
  });
}

/** @param {string} source @param {string} destination */
async function writeAtomic(source, destination) {
  const destinationDir = dirname(destination);
  await mkdir(destinationDir, { recursive: true });
  const temp = join(
    destinationDir,
    `.${basename(destination)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    await copyFile(source, temp);
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

try {
  using stage = mkdtempDisposableSync(join(tmpdir(), "macuse-cws-"));
  await stagePackage(stage.path);
  await writeAtomic(join(stage.path, "upload.zip"), output);
} catch (err) {
  if (err instanceof SuppressedError) {
    console.error("Failed to remove temporary staging directory:", err.error);
    throw err.suppressed instanceof Error ? err.suppressed : new Error(String(err.suppressed));
  }
  throw err;
}
