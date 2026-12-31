import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { writeAtomicFile, writeExclusiveFileSync } from "../../lib/atomic-write.mjs";
import { isLocalExecutionEnv, resolveHostId } from "../../lib/host-locality.mjs";

nodeTest("isLocalExecutionEnv rejects null and non-object inputs safely", () => {
  assert.equal(isLocalExecutionEnv(undefined), false);
  for (const invalid of [null, "node:local", [], 42]) {
    assert.equal(Reflect.apply(isLocalExecutionEnv, undefined, [invalid]), false);
  }
  assert.equal(isLocalExecutionEnv({ id: "node:local" }), true);
  assert.equal(isLocalExecutionEnv({ id: "node:local", os: "darwin", arch: "arm64" }), true);
  assert.equal(isLocalExecutionEnv({ id: "node:local", os: "linux", arch: "arm64" }), false);
});

nodeTest("persistentHostId unlinks its temporary file if writeFileSync throws", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mu-host-id-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = new URL("../../lib/host-locality.mjs?write-fail", import.meta.url).href;
  const atomicWriteUrl = new URL("../../lib/atomic-write.mjs?write-fail", import.meta.url).href;
  const fsStubUrl = `data:text/javascript,${encodeURIComponent(
    `import * as fs from "node:fs";
     export * from "node:fs";
     export function writeFileSync(path, data, options) {
       fs.writeFileSync(path, "", options);
       const err = new Error("ENOSPC: no space left on device");
       err.code = "ENOSPC";
       throw err;
     }`,
  )}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url && specifier === "./atomic-write.mjs") {
        return { url: atomicWriteUrl, shortCircuit: true };
      }
      if (context.parentURL === atomicWriteUrl && specifier === "node:fs") {
        return { url: fsStubUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  /** @returns {Promise<typeof import("../../lib/host-locality.mjs")>} */
  const load = () => import(url);
  const mod = await load().finally(() => hooks.deregister());
  const id = mod.resolveHostId({ stateDir: dir });
  assert.match(id, /^[a-f0-9]{16}$/u);
  assert.deepEqual(await readdir(dir), []);
  // Regular persistence still works normally on the real module.
  const persisted = resolveHostId({ stateDir: dir });
  assert.match(persisted, /^[a-f0-9]{16}$/u);
  assert.deepEqual(await readdir(dir), ["host-id"]);
});

nodeTest(
  "writeAtomicFile and writeExclusiveFileSync succeed in an unlistable mode 0o300 directory",
  async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root bypasses directory mode 0o300");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "mu-atomic-300-"));
    const unlistable = join(dir, "unlistable");
    await mkdir(unlistable, { mode: 0o300 });
    await chmod(unlistable, 0o300);
    t.after(async () => {
      await chmod(unlistable, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    });
    try {
      const atomicPath = join(unlistable, "atomic.txt");
      await writeAtomicFile(atomicPath, "atomic-payload");
      assert.equal(await readFile(atomicPath, "utf8"), "atomic-payload");

      const exclusivePath = join(unlistable, "exclusive.txt");
      assert.equal(writeExclusiveFileSync(exclusivePath, "exclusive-payload"), true);
      assert.equal(writeExclusiveFileSync(exclusivePath, "ignored-payload"), false);
      assert.equal(await readFile(exclusivePath, "utf8"), "exclusive-payload");
    } finally {
      await chmod(unlistable, 0o700);
    }
  },
);
