import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseJsonc } from "jsonc-parser";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { writeAtomic } from "../macuse-utils.mjs";

const exec = promisify(execFile);
const configBin = fileURLToPath(new URL("../macuse-config.mjs", import.meta.url));
const mcpScript = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "");

/** @param {...string} args */
function runConfig(...args) {
  return exec(process.execPath, [configBin, ...args], { timeout: 15_000 });
}

/** @param {import("node:test").TestContext} t */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "macuse-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "mcp_config.json");
  return {
    dir,
    path,
    /** @param {...string} args */
    run: (...args) => runConfig("antigravity", "--out", path, ...args),
  };
}

nodeTest(
  "failed partial config write keeps the original bytes and removes the temporary file",
  async (t) => {
    const { dir, path } = await fixture(t);
    const original = '{"mcpServers":{"other":{"command":"node"}}}\n';
    await writeFile(path, original);
    await chmod(path, 0o640);
    const inject = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const originalFsync = fs.fsyncSync;
    fs.fsyncSync = (fd) => {
      if (process.env.MACUSE_TEST_WRITE_FAILURE === "fsync") {
        throw new Error("fsync failed");
      }
      return originalFsync(fd);
    };
    const write = fs.writeSync;
    fs.writeSync = (fd, data, ...args) => {
      const mode = process.env.MACUSE_TEST_WRITE_FAILURE;
      if (mode !== "fsync" && typeof data === "string" && data.includes('"mcpServers"')) {
        const written = write(fd, data.slice(0, 12), ...args);
        if (mode === "EFBIG") {
          throw Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
        }
        return mode === "misreported" ? Buffer.byteLength(data) : written;
      }
      return write(fd, data, ...args);
    };
    syncBuiltinESMExports();
  `;
    const utils = new URL("../macuse-utils.mjs", import.meta.url).href;
    // Verify all four writeAtomic failure modes in a single child process.
    await exec(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(inject)}`,
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
         import { readdirSync, readFileSync, statSync } from "node:fs";
         import { dirname } from "node:path";
         import { writeAtomic } from ${JSON.stringify(utils)};
         const target = process.argv[1];
         const original = ${JSON.stringify(original)};
         for (const [mode, pattern] of [["EFBIG", /EFBIG/u], ["short", /Short write/u], ["misreported", /Short write/u], ["fsync", /fsync failed/u]]) {
           process.env.MACUSE_TEST_WRITE_FAILURE = mode;
           assert.throws(() => writeAtomic(target, '{"mcpServers":{}}\\n'), pattern);
           assert.equal(readFileSync(target, "utf8"), original);
           assert.equal(statSync(target).mode & 0o777, 0o640);
           assert.deepEqual(readdirSync(dirname(target)), ["mcp_config.json"]);
         }`,
        path,
      ],
      { timeout: 15_000 },
    );
    // Also verify the CLI releases its lock and preserves the file on write failure.
    await assert.rejects(
      exec(
        process.execPath,
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(inject)}`,
          configBin,
          "--out",
          path,
        ],
        { env: { ...process.env, MACUSE_TEST_WRITE_FAILURE: "EFBIG" }, timeout: 15_000 },
      ),
      /EFBIG/u,
    );
    assert.equal(await readFile(path, "utf8"), original);
    assert.equal((await stat(path)).mode & 0o777, 0o640);
    assert.deepEqual(await readdir(dir), ["mcp_config.json"]);
  },
);

nodeTest(
  "a known config can be updated without permission to list its directory",
  { skip: process.platform === "win32" || process.geteuid?.() === 0 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-config-unlistable-"));
    t.after(async () => {
      await chmod(dir, 0o700);
      await rm(dir, { recursive: true, force: true });
    });
    const path = join(dir, "mcp_config.json");
    await writeFile(path, '{"mcpServers":{"other":{"command":"node"}}}\n');
    await chmod(dir, 0o300);
    await assert.rejects(readdir(dir), { code: "EACCES" });

    const { stdout } = await runConfig("--out", path);
    assert.equal(stdout.trim(), path);
    const updated = /** @type {unknown} */ (JSON.parse(await readFile(path, "utf8")));
    assert.ok(isObject(updated) && isObject(updated["mcpServers"]));
    assert.deepEqual(updated["mcpServers"]["other"], { command: "node" });
    assert.ok(isObject(updated["mcpServers"]["macuse"]));
    assert.equal(updated["mcpServers"]["macuse"]["command"], process.execPath);
    await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
  },
);

nodeTest("atomic writes reject dangling links and preserve existing targets' modes", async (t) => {
  const { dir, path } = await fixture(t);
  const target = join(dir, "target.json");
  await symlink("target.json", path);
  assert.throws(() => writeAtomic(path, "{}"), { code: "ENOENT" });
  assert.equal(await readlink(path), "target.json");
  assert.deepEqual(await readdir(dir), ["mcp_config.json"]);

  await writeFile(target, "old");
  await chmod(target, 0o600);
  writeAtomic(path, "new");
  assert.equal(await readlink(path), "target.json");
  assert.equal(await readFile(target, "utf8"), "new");
  assert.equal((await stat(target)).mode & 0o777, 0o600);
});

nodeTest(
  "writeAtomic fsyncs the staged file before rename and the parent directory after rename",
  async (t) => {
    const { dir, path } = await fixture(t);
    const utils = new URL("../macuse-utils.mjs", import.meta.url).href;
    const trace = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const events = [];
    const fds = new Map();
    const open = fs.openSync;
    fs.openSync = (target, ...args) => {
      const fd = open(target, ...args);
      fds.set(fd, String(target));
      return fd;
    };
    const fsync = fs.fsyncSync;
    fs.fsyncSync = (fd) => {
      events.push(["fsync", fds.get(fd) ?? "unknown"]);
      return fsync(fd);
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      events.push(["rename", String(to)]);
      return rename(from, to);
    };
    syncBuiltinESMExports();
    globalThis.__writeAtomicEvents = events;
  `;
    const { stdout } = await exec(process.execPath, [
      "--import",
      `data:text/javascript,${encodeURIComponent(trace)}`,
      "--input-type=module",
      "-e",
      `import { writeAtomic } from ${JSON.stringify(utils)};
     writeAtomic(process.argv[1], "durable\\n");
     process.stdout.write(JSON.stringify(globalThis.__writeAtomicEvents));`,
      path,
    ]);
    const events = /** @type {unknown} */ (JSON.parse(stdout));
    assert.ok(isUnknownArray(events));
    assert.equal(events.length, 3);
    const [first, second, third] = events;
    assert.ok(isUnknownArray(first) && typeof first[1] === "string");
    assert.equal(first[0], "fsync");
    assert.ok(first[1].startsWith(join(dir, ".macuse-")));
    assert.deepEqual(second, ["rename", path]);
    assert.deepEqual(third, ["fsync", dir]);
    assert.equal(await readFile(path, "utf8"), "durable\n");
  },
);

nodeTest(
  "installing through dangling config symlinks creates missing parents and the final target",
  async (t) => {
    const { dir, path, run } = await fixture(t);
    const middle = join(dir, "middle.json");
    const relativeTarget = join("nested", "deep", "target.json");
    const target = join(dir, relativeTarget);
    await symlink(relativeTarget, middle);
    await symlink("middle.json", path);
    await run("--cwd", "/", "--pretty");
    assert.ok((await lstat(path)).isSymbolicLink());
    assert.equal(await readlink(path), "middle.json");
    assert.ok((await lstat(middle)).isSymbolicLink());
    assert.equal(await readlink(middle), relativeTarget);
    const raw = await readFile(target, "utf8");
    assert.match(raw, /\n {4}"macuse":/u);
    assert.deepEqual(JSON.parse(raw), {
      mcpServers: {
        macuse: {
          command: process.execPath,
          args: [mcpScript],
          env: { MACUSE_CWD: "/" },
        },
      },
    });
    assert.equal((await stat(target)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(dir)).sort(), ["mcp_config.json", "middle.json", "nested"]);
  },
);

nodeTest("cyclic config symlinks are rejected without replacing the links", async (t) => {
  const { dir, path, run } = await fixture(t);
  const target = join(dir, "target.json");
  await symlink("target.json", path);
  await symlink("mcp_config.json", target);
  await assert.rejects(run(), /Config symlink cycle/u);
  assert.equal(await readlink(path), "target.json");
  assert.equal(await readlink(target), "mcp_config.json");
  assert.deepEqual((await readdir(dir)).sort(), ["mcp_config.json", "target.json"]);
});

nodeTest("an interrupted lock waiter removes its owner and prints no success path", async (t) => {
  const { path, dir } = await fixture(t);
  await writeFile(`${path}.lock`, String(process.pid));
  const interrupt = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const link = fs.linkSync;
    fs.linkSync = (...args) => {
      process.kill(process.pid, "SIGTERM");
      return link(...args);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(
    exec(process.execPath, [
      "--import",
      `data:text/javascript,${encodeURIComponent(interrupt)}`,
      configBin,
      "--out",
      path,
    ]),
    (error) =>
      isObject(error) && error["code"] === 143 && error["stdout"] === "" && error["stderr"] === "",
  );
  assert.deepEqual(await readdir(dir), ["mcp_config.json.lock"]);
  assert.equal(await readFile(`${path}.lock`, "utf8"), String(process.pid));
});

nodeTest("empty and corrupt owner files are recovered under the reaper lock", async (t) => {
  const { path, dir, run } = await fixture(t);
  for (const contents of ["", "0x1", "1\n\n"]) {
    await writeFile(`${path}.lock`, contents);
    await run();
    assert.deepEqual(await readdir(dir), ["mcp_config.json"]);
  }
});

nodeTest("a SIGKILL leaves only the published lock except during publication itself", async (t) => {
  const { dir, path, run } = await fixture(t);
  const inject = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    const kill = () => process.kill(process.pid, "SIGKILL");
    const link = fs.linkSync;
    fs.linkSync = (owner, target) => {
      link(owner, target);
      if (process.env.KILL_DURING_LINK === "1") kill();
    };
    const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      if (typeof path === "string" && basename(path).startsWith(".macuse-")) kill();
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `;
  for (const duringLink of [true, false]) {
    await assert.rejects(
      exec(
        process.execPath,
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(inject)}`,
          configBin,
          "--out",
          path,
        ],
        { env: { ...process.env, KILL_DURING_LINK: duringLink ? "1" : "0" }, timeout: 15_000 },
      ),
      (error) => isObject(error) && error["signal"] === "SIGKILL",
    );
    const files = await readdir(dir);
    assert.ok(files.includes("mcp_config.json.lock"));
    assert.equal(
      files.filter((name) => name.startsWith("mcp_config.json.lock.")).length,
      duringLink ? 1 : 0,
    );
    const unrelated = `${path}.lock.notes`;
    const liveOwner = `${path}.lock.ede70229-f943-4c30-90c5-2ef2c630ac38`;
    await writeFile(unrelated, await readFile(`${path}.lock`));
    await writeFile(liveOwner, `${process.pid}\n`);
    await run();
    assert.deepEqual((await readdir(dir)).sort(), [
      "mcp_config.json",
      "mcp_config.json.lock.ede70229-f943-4c30-90c5-2ef2c630ac38",
      "mcp_config.json.lock.notes",
    ]);
    await rm(liveOwner);
    await rm(unrelated);
  }
});

nodeTest(
  "12 concurrent config installers recover a dead lock and keep every registration",
  async (t) => {
    const { dir, path, run } = await fixture(t);
    const { stdout: deadPid } = await exec(process.execPath, ["-p", "process.pid"]);
    await writeFile(`${path}.lock`, deadPid, { flag: "wx" });
    const names = Array.from({ length: 12 }, (_, i) => `macuse-${i}`);
    await Promise.all(names.map((name) => run("--server", name)));
    const expected = Object.fromEntries(
      names.map((name) => [
        name,
        {
          command: process.execPath,
          args: [mcpScript],
          env: { MACUSE_CWD: repoRoot },
        },
      ]),
    );
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { mcpServers: expected });
    assert.deepEqual(await readdir(dir), ["mcp_config.json"]);
  },
);

nodeTest(
  "switching to stdio strips remote transport and preserves other config bytes and mode",
  async (t) => {
    const { path, run } = await fixture(t);
    const prefix =
      '\uFEFF{\r\n  "mcp\\u0053ervers": { "other" : {"id":9007199254740993},"macuse" : ';
    const suffix = ' },\r\n  "largeId" : 9007199254740993, "outside": ["}","\\u0061"]\r\n}\r\n';
    const remote = JSON.stringify({
      serverUrl: "https://example.com/server",
      url: "https://example.com",
      httpUrl: "https://example.com/http",
      transport: "http",
      type: "sse",
      headers: { Custom: "keep out of stdio" },
      env: { CUSTOM: "keep" },
      disabled: true,
    });
    await writeFile(path, prefix + remote + suffix);
    await chmod(path, 0o640);
    await run("--cwd", "/");
    const raw = await readFile(path, "utf8");
    assert.ok(raw.startsWith(prefix));
    assert.ok(raw.endsWith(suffix));
    assert.deepEqual(JSON.parse(raw.slice(prefix.length, -suffix.length)), {
      command: process.execPath,
      args: [mcpScript],
      env: { CUSTOM: "keep", MACUSE_CWD: "/" },
      disabled: true,
    });
    assert.equal((await stat(path)).mode & 0o777, 0o640);
  },
);

nodeTest(
  "adding mcpServers to an existing config leaves its existing tokens untouched",
  async (t) => {
    const { path, run } = await fixture(t);
    const prefix = ' { "largeId":9007199254740993,"nested":{"mcpServers":["}","{","\\""]}';
    const suffix = " \n}\n";
    await writeFile(path, prefix + suffix);
    await run("--server", "__proto__");
    const raw = await readFile(path, "utf8");
    assert.ok(raw.startsWith(`${prefix},"mcpServers":`));
    assert.ok(raw.endsWith(suffix));
    const parsed = /** @type {unknown} */ (JSON.parse(raw));
    assert.ok(isObject(parsed) && isObject(parsed["mcpServers"]));
    assert.ok(Object.hasOwn(parsed["mcpServers"], "__proto__"));

    // --pretty must also preserve unrelated whitespace and large integer tokens byte-for-byte.
    const prettyPrefix = '{"unrelated":   {"v": 9223372036854775807}';
    const prettySuffix = "}\n";
    await writeFile(path, prettyPrefix + prettySuffix);
    await run("--pretty");
    const prettyRaw = await readFile(path, "utf8");
    assert.ok(prettyRaw.startsWith(`${prettyPrefix},"mcpServers":`));
    assert.ok(prettyRaw.endsWith(prettySuffix));
    assert.ok(prettyRaw.includes('\n  "command":'));
  },
);

nodeTest("malformed or ambiguous target config is rejected without changing bytes", async (t) => {
  const { dir, path, run } = await fixture(t);
  for (const [original, message] of /** @type {const} */ ([
    [' { "mcpServers": { "macuse": [] } }\n', /mcpServers\.macuse must be a JSON object/u],
    [
      ' { "mcpServers": { "macuse": { "env": [] } } }\n',
      /mcpServers\.macuse\.env must be a JSON object/u,
    ],
    [
      ' { "mcpServers": { "macuse": { "env": { "PORT": 443 } } } }\n',
      /mcpServers\.macuse\.env\["PORT"\] must be a string/u,
    ],
    ['{"mcpServers":[]}', /expected "mcpServers" to be a JSON object/u],
    ['{"mcpServers":{},"mcpServers":{}}', /duplicate keys/u],
    ['{"mcpServers":{"macuse":{},"macuse":{}}}', /duplicate keys/u],
    ['\uFEFF\n{\n  "mcpServers": { nope }\n}\n', /invalid JSON at line 3 column 19/u],
  ])) {
    await writeFile(path, original);
    await assert.rejects(run(), message);
    assert.equal(await readFile(path, "utf8"), original);
    assert.deepEqual(await readdir(dir), ["mcp_config.json"]);
  }
});

nodeTest(
  "JSON clients preview stdio configs and claude-code merges into .mcp.json cleanly",
  async (t) => {
    const { dir } = await fixture(t);
    for (const client of ["antigravity", "cursor", "claude-desktop", "claude-code", "generic"]) {
      const { stdout } = await runConfig(client, "--pretty", "--cwd", dir);
      assert.deepEqual(JSON.parse(stdout), {
        mcpServers: {
          macuse: {
            ...(client === "claude-code" ? { type: "stdio" } : {}),
            command: process.execPath,
            args: [mcpScript],
            env: { MACUSE_CWD: dir },
          },
        },
      });
    }

    const mcpPath = join(dir, ".mcp.json");
    await writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          other: { type: "http", url: "https://example.com/mcp" },
          macuse: {
            type: "sse",
            url: "https://old.example/mcp",
            env: { KEEP_ME: "1" },
          },
        },
      }),
    );
    await runConfig("claude-code", "--pretty", "--out", mcpPath, "--cwd", dir);
    assert.deepEqual(JSON.parse(await readFile(mcpPath, "utf8")), {
      mcpServers: {
        other: { type: "http", url: "https://example.com/mcp" },
        macuse: {
          type: "stdio",
          command: process.execPath,
          args: [mcpScript],
          env: { KEEP_ME: "1", MACUSE_CWD: dir },
        },
      },
    });
  },
);

nodeTest(
  "codex prints a valid TOML snippet with escaped keys/strings and rejects --out before writing",
  async (t) => {
    const { dir } = await fixture(t);
    const cwd = `${dir}/quoted "dir"\\nested`;
    const { stdout } = await runConfig(
      "codex",
      "--pretty",
      "--server",
      "work.macuse dev",
      "--cwd",
      cwd,
    );
    assert.equal(
      stdout,
      [
        '[mcp_servers."work.macuse dev"]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(mcpScript)}]`,
        "",
        '[mcp_servers."work.macuse dev".env]',
        `MACUSE_CWD = ${JSON.stringify(cwd)}`,
        "",
      ].join("\n"),
    );

    const outToml = join(dir, "config.toml");
    await assert.rejects(
      runConfig("codex", "--out", outToml),
      /--out only supports JSON mcpServers files/u,
    );
    assert.deepEqual(await readdir(dir), []);
  },
);

nodeTest("JSONC comments and trailing commas are preserved during merges", async (t) => {
  const { path, run } = await fixture(t);
  const raw = [
    "{",
    "  // Keep comments and trailing commas",
    '  "mcpServers": {',
    '    "other": { "command": "node", },',
    '    "macuse": { "command": "old", "env": { "KEEP": "1", }, },',
    "  },",
    '  "outside": [1, 2,],',
    "}",
    "",
  ].join("\n");
  await writeFile(path, raw);
  await run("--cwd", "/");
  const updated = await readFile(path, "utf8");
  assert.ok(updated.includes("// Keep comments and trailing commas"));
  assert.ok(updated.includes('"other": { "command": "node", },'));
  assert.ok(updated.includes('"outside": [1, 2,],'));
  /** @type {import("jsonc-parser").ParseError[]} */
  const errors = [];
  const parsed = /** @type {unknown} */ (parseJsonc(updated, errors, { allowTrailingComma: true }));
  assert.deepEqual(errors, []);
  assert.ok(isObject(parsed) && isObject(parsed["mcpServers"]));
  assert.deepEqual(parsed["mcpServers"]["other"], { command: "node" });
  assert.deepEqual(parsed["mcpServers"]["macuse"], {
    command: process.execPath,
    args: [mcpScript],
    env: { KEEP: "1", MACUSE_CWD: "/" },
  });
  assert.deepEqual(parsed["outside"], [1, 2]);
});

nodeTest(
  "updates inside an existing server preserve custom 64-bit IDs and their comments",
  async (t) => {
    const { path, run } = await fixture(t);
    const original = `{
  "mcpServers": {
    "macuse": {
      "url": "https://old.example/mcp",
      // Preserve this custom setting
      "largeId": 9007199254740993, // The original ID
      "headers": { "Authorization": "old" },
      "env": {
        // Keep the custom variable
        "CUSTOM": "keep" // Custom variable comment
      },
      "type": "sse",
      "nested": { "id": 9223372036854775807 } // Another original ID
    }
  }
}
`;
    for (const options of [[], ["--pretty"]]) {
      await writeFile(path, original);
      await run("--cwd", "/", ...options);
      const updated = await readFile(path, "utf8");
      assert.match(
        updated,
        /\/\/ Preserve this custom setting\r?\n\s*"largeId": 9007199254740993, \/\/ The original ID/u,
      );
      assert.match(updated, /"id": 9223372036854775807\s*\} \/\/ Another original ID/u);
      assert.match(
        updated,
        /\/\/ Keep the custom variable\r?\n\s*"CUSTOM": "keep" \/\/ Custom variable comment/u,
      );
      assert.match(updated, /"MACUSE_CWD": "\/"/u);
      assert.doesNotMatch(updated, /"url"|"headers"|"type"/u);
    }
  },
);

nodeTest("--pretty indents the owned value with the file EOL and CRLF", async (t) => {
  const { path, run } = await fixture(t);
  const original = '{\r\n  "mcpServers": {\r\n    "macuse": { "command": "old" }\r\n  }\r\n}\r\n';
  await writeFile(path, original);
  await run("--cwd", "/", "--pretty");
  const updated = await readFile(path, "utf8");
  assert.ok(updated.startsWith('{\r\n  "mcpServers": {\r\n    "macuse": {'));
  assert.ok(updated.includes('\r\n      "command": '));
  assert.ok(updated.includes("\r\n    }\r\n  }\r\n}\r\n"));
  assert.ok(!/(?<!\r)\n/u.test(updated));
  assert.deepEqual(JSON.parse(updated), {
    mcpServers: {
      macuse: {
        command: process.execPath,
        args: [mcpScript],
        env: { MACUSE_CWD: "/" },
      },
    },
  });
});

nodeTest("unknown clients and extra positional arguments report actionable errors", async () => {
  await assert.rejects(runConfig("unknown-client"), /Unknown client "unknown-client"/u);
  await assert.rejects(
    runConfig("cursor", "extra"),
    (error) =>
      isObject(error) &&
      typeof error["stderr"] === "string" &&
      /Unexpected extra positional argument/u.test(error["stderr"]) &&
      /--out <path>/u.test(error["stderr"]),
  );
});
