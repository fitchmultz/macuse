import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const hostScript = fileURLToPath(new URL("../macuse-browser-host.mjs", import.meta.url));

/** @param {unknown} message */
export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** @param {import('node:stream').Readable} stream */
async function* readNativeFrames(stream) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    assert.ok(Buffer.isBuffer(chunk));
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const end = 4 + buffer.readUInt32LE();
      const raw = buffer.subarray(4, end);
      buffer = buffer.subarray(end);
      yield {
        bytes: raw.length,
        message: /** @type {unknown} */ (JSON.parse(raw.toString("utf8"))),
      };
    }
  }
}

/** @param {import('node:test').TestContext} t */
export async function spawnHost(t) {
  const prevHome = process.env["HOME"];
  /** @type {{home?: string, child?: import('node:child_process').ChildProcessWithoutNullStreams, exited?: Promise<unknown[]>}} */
  const state = {};
  t.after(async () => {
    try {
      if (
        state.child !== undefined &&
        state.child.exitCode === null &&
        state.child.signalCode === null
      ) {
        state.child.stdin.destroy();
        state.child.stdout.destroy();
        state.child.stderr.destroy();
        state.child.kill("SIGKILL");
      }
      if (state.exited !== undefined) {
        await state.exited;
      }
    } finally {
      if (prevHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = prevHome;
      }
      if (state.home !== undefined) {
        await rm(state.home, { recursive: true, force: true });
      }
    }
  });
  const home = await mkdtemp("/tmp/macuse-chunk-");
  state.home = home;
  process.env["HOME"] = home;
  const dir = join(home, "Library", "Application Support", "macuse", "links");
  const child = spawn(process.execPath, [hostScript], {
    cwd: home,
    env: { ...process.env, TMPDIR: home },
  });
  state.child = child;
  state.exited = once(child, "exit");
  const frames = readNativeFrames(child.stdout);
  const next = async () => {
    const item = await frames.next();
    assert.ok(item.done !== true);
    return item.value;
  };
  assert.deepEqual((await next()).message, { id: "" });
  const entry = (await readdir(dir)).find((name) => name.endsWith(".sock"));
  assert.ok(entry !== undefined, "the ready host must have bound a socket");
  return { child, sock: join(dir, entry), next };
}
