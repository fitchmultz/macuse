import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import manifest from "../browser/manifest.json" with { type: "json" };
import { browserFiles, storeVersion } from "../lib/browser-install.mjs";

const output = process.argv[2];
if (output === undefined || output === "") {
  throw new Error("Usage: node tools/package-browser-extension.mjs <output.zip>");
}

// The dashboard assigns the item ID. Only the unpacked build uses the development key.
// Agent expressions aren't user-provided scripts: omit both the API and the implementation.
const { key: _key, permissions, ...common } = manifest;
const store = {
  ...common,
  version: storeVersion,
  permissions: permissions.filter((name) => name !== "userScripts"),
};
const denied = `export async function evaluate() {
  return {
    error: {
      code: "permission_denied",
      message: "page_eval is unavailable in the Chrome Web Store edition of Macuse. Load the unpacked extension for custom JavaScript.",
    },
  };
}
`;

const stage = await mkdtemp(join(tmpdir(), "macuse-cws-"));
try {
  const stamp = new Date("2000-01-01T00:00:00Z");
  for (const file of browserFiles) {
    const target = join(stage, file);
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
    cwd: stage,
    env: { PATH: process.env.PATH, TZ: "UTC" },
  });
  await mkdir(dirname(output), { recursive: true });
  await copyFile(join(stage, "upload.zip"), output);
} finally {
  await rm(stage, { recursive: true, force: true });
}
