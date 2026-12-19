import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { promisify } from "node:util";
import manifest from "../../browser/manifest.json" with { type: "json" };
import { browserFiles } from "../../lib/browser-install.mjs";

const exec = promisify(execFile);

nodeTest("store ZIP is reproducible and ships only packaged page actions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "macuse-store-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const zip = join(directory, "store upload.zip");
  const build = (/** @type {string} */ TZ) =>
    exec(process.execPath, [join(import.meta.dirname, "../package-browser-extension.mjs"), zip], {
      cwd: directory,
      env: { ...process.env, TZ },
    });
  await build("Asia/Tokyo");
  const original = await readFile(zip);
  await writeFile(zip, "old output");
  await build("America/Chicago");
  assert.deepEqual(await readFile(zip), original);
  const { stdout } = await exec("unzip", ["-Z1", zip]);
  const entries = stdout.trim().split("\n");
  assert.deepEqual(entries, browserFiles);
  for (const file of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    "popup.css",
    "popup.js",
    "page.js",
    "evaluate.js",
    ...Object.values(manifest.icons),
  ]) {
    assert.ok(entries.includes(file), `Missing ${file}`);
  }
  await exec("unzip", ["-q", zip, "-d", directory]);
  const { key, ...common } = manifest;
  assert.notEqual(key, "");
  assert.ok(manifest.permissions.includes("userScripts"));
  assert.deepEqual(JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")), {
    ...common,
    permissions: ["tabs", "scripting", "nativeMessaging", "storage"],
  });
  for (const file of browserFiles) {
    const data = await readFile(join(directory, file));
    if (file.endsWith(".js")) {
      assert.doesNotMatch(data.toString(), /userScripts/u);
    }
    if (file === "evaluate.js") {
      const stub = await exec(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          'import { evaluate } from "./evaluate.js"; console.log(JSON.stringify(await evaluate()));',
        ],
        { cwd: directory },
      );
      assert.deepEqual(JSON.parse(stub.stdout), {
        error: {
          code: "permission_denied",
          message:
            "page_eval is unavailable in the Chrome Web Store edition of Macuse. Load the unpacked extension for custom JavaScript.",
        },
      });
    } else if (file !== "manifest.json") {
      assert.deepEqual(data, await readFile(join(import.meta.dirname, "../../browser", file)));
    }
  }
});
