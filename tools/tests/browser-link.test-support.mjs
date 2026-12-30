import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { linkDirectory } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";

export const host = fileURLToPath(new URL("../macuse-browser-host.mjs", import.meta.url));

// Give ps real parent/child relationships and synthetic launch paths without starting a browser.
const fakeBrowser = `
  import { spawn } from "node:child_process";
  const renderer = spawn(process.execPath, ["-e", "process.stdin.resume()"], { argv0: process.argv[2] });
  const host = spawn(process.execPath, [process.argv[1]], { stdio: "inherit" });
  process.once("SIGTERM", () => host.kill());
  host.once("exit", () => renderer.kill());
`;

export const tab = {
  tabId: "7",
  title: "Ångström",
  url: "https://example.org/",
  selected: false,
  index: 1,
  browserWindowId: 2,
};

export const click = { type: "page_click", target: { name: "☀️" } };

export const signal = () => AbortSignal.timeout(5_000);

export const legacy = {
  extensionVersion: null,
  versionSkew: null,
  installation: "unknown",
  supportedActions: [
    "page_open",
    "page_navigate",
    "page_close",
    "page_read",
    "page_click",
    "page_fill",
    "page_select",
    "page_check",
    "page_wait",
  ],
};

/** @param {unknown} message */
export function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** @param {import('node:stream').Readable} output */
async function* requests(output) {
  let bytes = Buffer.alloc(0);
  for await (const block of output) {
    assert.ok(Buffer.isBuffer(block));
    bytes = Buffer.concat([bytes, block]);
    while (bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32LE()) {
      const end = 4 + bytes.readUInt32LE();
      const message = /** @type {unknown} */ (JSON.parse(bytes.toString("utf8", 4, end)));
      assert.ok(isObject(message) && typeof message["id"] === "string");
      yield message;
      bytes = bytes.subarray(end);
    }
  }
}

/** @param {import('node:test').TestContext} t @param {boolean} [longHome] */
export async function fixture(t, longHome = false) {
  const previous = process.env["HOME"];
  /** @type {{home?: string, dir?: string}} */
  const dirs = {};
  /** @type {{child: import('node:child_process').ChildProcessWithoutNullStreams, exited: Promise<unknown[]>}[]} */
  const children = [];
  t.after(async () => {
    if (previous === undefined) {
      delete process.env["HOME"];
    } else {
      process.env["HOME"] = previous;
    }
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      await exited;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    if (dirs.home !== undefined) {
      await rm(dirs.home, { recursive: true, force: true });
    }
    if (
      longHome &&
      dirs.dir !== undefined &&
      dirs.home !== undefined &&
      !dirs.dir.startsWith(`${dirs.home}/`)
    ) {
      await rmdir(dirs.dir);
    }
  });
  const home = await mkdtemp(longHome ? `/tmp/macuse-link-${"界".repeat(8)}` : "/tmp/macuse-link-");
  dirs.home = home;
  process.env["HOME"] = home;
  const dir = longHome
    ? await linkDirectory(true)
    : join(home, "Library", "Application Support", "macuse", "links");
  dirs.dir = dir;
  /** @param {string} [origin] @param {{browser:string,renderer:string}} [paths] @param {string} [preload] */
  const launch = async (origin, paths, preload) => {
    const names = new Set(await readdir(dir).catch(() => []));
    const args = origin === undefined ? [host] : [host, origin];
    if (preload !== undefined) {
      args.unshift("--import", preload);
    }
    const child = spawn(
      process.execPath,
      paths === undefined
        ? args
        : ["--input-type=module", "--eval", fakeBrowser, host, paths.renderer],
      {
        argv0: paths?.browser ?? process.execPath,
        cwd: home,
        env: { ...process.env, TMPDIR: home },
      },
    );
    const exited = once(child, "exit");
    children.push({ child, exited });
    const messages = requests(child.stdout);
    const next = async () => {
      const result = await messages.next();
      assert.ok(result.done !== true);
      return result.value;
    };
    assert.deepEqual(await next(), { id: "" });
    const socket = (await readdir(dir)).find((name) => name.endsWith(".sock") && !names.has(name));
    assert.ok(socket !== undefined, "the ready host must have bound a new socket");
    return { child, exited, browserId: socket.slice(0, -5), next, socket: join(dir, socket) };
  };
  return { launch, dir, home };
}

/** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
export const nativeClient = {
  async call(method) {
    assert.equal(method, "list");
    return { displays: [{ visibleFrame: { x: 0, y: 24, width: 1440, height: 800 } }], windows: [] };
  },
  async reset() {
    return {};
  },
  async stop() {
    return;
  },
  status: () => ({ running: false, activeRequests: 0 }),
};
