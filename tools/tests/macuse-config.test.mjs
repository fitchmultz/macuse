import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";

const exec = promisify(execFile);
const configBin = fileURLToPath(new URL("../macuse-config.mjs", import.meta.url));

/** @param {import("node:test").TestContext} t */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "macuse-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "mcp_config.json");
  return {
    dir,
    path,
    /** @param {...string} args */
    run: (...args) => exec(process.execPath, [configBin, "antigravity", "--out", path, ...args]),
  };
}

nodeTest(
  "failed partial config write keeps the original bytes and removes the temporary file",
  async (t) => {
    const { dir, path } = await fixture(t);
    const original = '{"mcpServers":{"other":{"command":"node"}}}\n';
    await writeFile(path, original);
    const inject = `
    import fs from "node:fs";
    import {syncBuiltinESMExports} from "node:module";
    const write = fs.writeFileSync;
    fs.writeFileSync = (fd, data, ...args) => {
      if (typeof data === "string" && data.includes('"mcpServers"')) {
        write(fd, data.slice(0, 12));
        throw Object.assign(new Error("EFBIG: file too large"), {code: "EFBIG"});
      }
      return write(fd, data, ...args);
    };
    syncBuiltinESMExports();
  `;
    await assert.rejects(
      exec(process.execPath, [
        "--import",
        `data:text/javascript,${encodeURIComponent(inject)}`,
        configBin,
        "--out",
        path,
      ]),
      /EFBIG/u,
    );
    assert.equal(await readFile(path, "utf8"), original);
    assert.deepEqual(await readdir(dir), ["mcp_config.json"]);
  },
);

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
          args: [fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url))],
          env: {
            MACUSE_CWD: fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, ""),
          },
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
      args: [fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url))],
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
    assert.ok(isObject(parsed) && isObject(parsed.mcpServers));
    assert.ok(Object.hasOwn(parsed.mcpServers, "__proto__"));
  },
);

nodeTest("malformed target entry or env is rejected without changing config", async (t) => {
  const { dir, path, run } = await fixture(t);
  /** @type {Array<[unknown, RegExp]>} */
  const invalidEntries = [
    [[], /mcpServers\.macuse must be a JSON object/u],
    ["remote", /mcpServers\.macuse must be a JSON object/u],
    [42, /mcpServers\.macuse must be a JSON object/u],
    [{ env: [] }, /mcpServers\.macuse\.env must be a JSON object/u],
    [{ env: { PORT: 443 } }, /mcpServers\.macuse\.env\["PORT"\] must be a string/u],
  ];
  for (const [entry, message] of invalidEntries) {
    const original = ` { "mcpServers": { "macuse": ${JSON.stringify(entry)} } }\n`;
    await writeFile(path, original);
    await assert.rejects(run(), message);
    assert.equal(await readFile(path, "utf8"), original);
    assert.deepEqual(await readdir(dir), ["mcp_config.json"]);
  }
});
