import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { getEventListeners, once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";
import { monitorChild } from "../../lib/process-signals.mjs";
import { markdownTable } from "../../lib/text-format.mjs";
import { buildPackage } from "../../scripts/build.mjs";
import { writeJsonFile } from "../macuse-utils.mjs";
import { parseValidationArgs } from "../validate-macuse.mjs";

const execFileAsync = promisify(execFile);
const cli = join(import.meta.dirname, "../macuse.mjs");

nodeTest("Markdown tables escape backslashes and pipes and normalize line endings", () => {
  assert.equal(
    markdownTable(["Name"], [["A\\|B\r\nC\rD\nE"]]),
    "| Name |\n| --- |\n| A\\\\\\|B<br>C<br>D<br>E |",
  );
});

nodeTest("live fixture capture requires an explicit opt-in", () => {
  assert.equal(parseValidationArgs(["live-fixture"]).withCapture, false);
  assert.equal(parseValidationArgs(["live-fixture", "--skip-capture"]).withCapture, false);
  assert.equal(parseValidationArgs(["live-fixture", "--with-capture"]).withCapture, true);
  assert.throws(() => parseValidationArgs(["live-fixture", "--with-capture", "--skip-capture"]));
  assert.throws(() => parseValidationArgs(["quick", "--with-capture"]));
});

nodeTest(
  "monitorChild settles for children that were already closed",
  { timeout: 5000 },
  async (t) => {
    for (const killed of [false, true]) {
      const child = spawn(
        process.execPath,
        ["-e", killed ? "setInterval(() => {}, 1000)" : "process.exit(7)"],
        {
          stdio: "ignore",
        },
      );
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      });
      const closed = once(child, "close", { signal: t.signal });
      if (killed) {
        await once(child, "spawn", { signal: t.signal });
        child.kill("SIGKILL");
      }
      await closed;
      const { signal } = new AbortController();
      const monitor = monitorChild(child, signal);
      assert.deepEqual(await monitor.closed, {
        code: killed ? null : 7,
        signal: killed ? "SIGKILL" : null,
        error: undefined,
      });
      await monitor.stop();
      assert.deepEqual(getEventListeners(signal, "abort"), []);
    }
  },
);

nodeTest("writeJsonFile rejects undefined without replacing the existing file", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-write-json-"));
  const path = join(temp.path, "data.json");
  writeJsonFile(path, { before: true });
  const before = readFileSync(path, "utf8");
  assert.throws(() => writeJsonFile(path, undefined), TypeError);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(readdirSync(temp.path), ["data.json"]);
});

/** @param {string} [missing] @returns {(options: import("esbuild").BuildOptions) => Promise<void>} */
function fixturesBuild(missing) {
  return async ({ outdir }) => {
    assert.ok(outdir !== undefined);
    const files = outdir.includes(".extensions-")
      ? ["macuse.js", "macuse-darwin.js", "chunk.js"]
      : ["index.js"];
    for (const name of files) {
      if (name !== missing) {
        writeFileSync(join(outdir, name), `new ${name}`);
      }
    }
  };
}

nodeTest("build checks every staged entry before changing either published bundle", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-partial-build-"));
  const extensions = join(temp.path, "dist", "extensions");
  const durable = join(temp.path, "dist", "durable");
  mkdirSync(extensions, { recursive: true });
  mkdirSync(durable, { recursive: true });
  writeFileSync(join(extensions, "macuse.js"), "old extension");
  writeFileSync(join(extensions, "old-chunk.js"), "old chunk");
  writeFileSync(join(durable, "index.js"), "old durable");
  for (const missing of ["macuse.js", "macuse-darwin.js", "index.js"]) {
    await assert.rejects(
      buildPackage({ build: fixturesBuild(missing) }, temp.path),
      new RegExp(missing.replace(".", "\\."), "u"),
    );
    assert.deepEqual(readdirSync(extensions).sort(), ["macuse.js", "old-chunk.js"]);
    assert.equal(readFileSync(join(extensions, "macuse.js"), "utf8"), "old extension");
    assert.equal(readFileSync(join(extensions, "old-chunk.js"), "utf8"), "old chunk");
    assert.equal(readFileSync(join(durable, "index.js"), "utf8"), "old durable");
    assert.deepEqual(readdirSync(join(temp.path, "dist")).sort(), ["durable", "extensions"]);
  }
});

nodeTest("a blocked extension target or entry does not update the durable bundle", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-blocked-build-"));
  const extensions = join(temp.path, "dist", "extensions");
  const durable = join(temp.path, "dist", "durable");
  mkdirSync(durable, { recursive: true });
  writeFileSync(join(durable, "index.js"), "old durable");
  writeFileSync(extensions, "not a directory");
  const esbuild = { build: fixturesBuild() };
  await assert.rejects(buildPackage(esbuild, temp.path), /extensions/u);
  assert.equal(readFileSync(join(durable, "index.js"), "utf8"), "old durable");

  const blocked = join(temp.path, "blocked");
  mkdirSync(join(blocked, "dist", "extensions", "macuse.js"), { recursive: true });
  mkdirSync(join(blocked, "dist", "durable"), { recursive: true });
  const index = join(blocked, "dist", "durable", "index.js");
  writeFileSync(index, "old durable");
  await assert.rejects(buildPackage(esbuild, blocked), /macuse\.js/u);
  assert.equal(readFileSync(index, "utf8"), "old durable");
});

nodeTest("prepare falls back to a temporary install when local esbuild's entry is missing", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-prepare-"));
  const scripts = join(temp.path, "scripts");
  mkdirSync(scripts);
  for (const name of [
    "scripts/build.mjs",
    "scripts/prepare.mjs",
    "package.json",
    "tsconfig.json",
  ]) {
    copyFileSync(join(import.meta.dirname, "../..", name), join(temp.path, name));
  }
  const local = join(temp.path, "node_modules", "esbuild");
  mkdirSync(local, { recursive: true });
  const manifest = '{"name":"esbuild","type":"module","main":"index.js"}';
  writeFileSync(join(local, "package.json"), manifest);
  const log = join(temp.path, "npm-prefix");
  const npm = join(temp.path, "npm-cli.js");
  writeFileSync(
    npm,
    `
    import assert from "node:assert/strict";
    import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    assert.equal(process.argv[2], "install");
    assert.match(process.argv.at(-1), /^esbuild@/);
    const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
    assert.equal(realpathSync(prefix), process.cwd());
    writeFileSync(${JSON.stringify(log)}, prefix);
    const pkg = join(prefix, "node_modules", "esbuild");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), ${JSON.stringify(manifest)});
    writeFileSync(join(pkg, "index.js"), \`
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      export async function build({ entryPoints, outdir }) {
        for (const name of Object.keys(entryPoints)) writeFileSync(join(outdir, name + ".js"), "fallback");
      }
    \`);
  `,
  );
  const result = spawnSync(process.execPath, [join(scripts, "prepare.mjs")], {
    env: { ...process.env, npm_execpath: npm },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(join(temp.path, "dist", "extensions", "macuse.js"), "utf8"),
    "fallback",
  );
  assert.equal(readFileSync(join(temp.path, "dist", "durable", "index.js"), "utf8"), "fallback");
  assert.deepEqual(readdirSync(local), ["package.json"]);
  assert.throws(() => readdirSync(readFileSync(log, "utf8")), { code: "ENOENT" });
});

nodeTest(
  "CLI prioritizes command and arity errors and never echoes malformed focus arguments",
  async () => {
    const cases = /** @type {const} */ ([
      [["nonsense", "--file", "path", "extra"], /Unknown command: nonsense/u],
      [["call", "macuse_list", "{}", "extra", "--file", "path"], /Usage: .*call <tool>/u],
      [["call", "macuse_list", "{}", "--file", "path"], /Use inline JSON or --file, not both/u],
      [["-h", "focus", "--fixture-private"], /Usage: .*focus/u],
    ]);
    await Promise.all(
      cases.map(async ([args, message]) => {
        await assert.rejects(
          execFileAsync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 5000 }),
          (error) => {
            assert.ok(isObject(error));
            assert.equal(error["code"], 1);
            assert.equal(error["stdout"], "");
            const stderr = error["stderr"];
            assert.ok(typeof stderr === "string");
            assert.match(stderr, message);
            assert.doesNotMatch(stderr, /fixture-private/u);
            return true;
          },
        );
      }),
    );
  },
);
