import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { promisify } from "node:util";
import { runBrowserPages } from "../../lib/browser-pages.mjs";
import { pinned, stubNativeClient, tabId } from "./browser-pages.test-support.mjs";

const exec = promisify(execFile);

/**
 * Load an isolated copy of lib/browser-pages.mjs whose node:fs/promises.open
 * invokes an async test hook before returning each handle.
 * @param {import("node:test").TestContext} t
 * @param {string} tag
 * @param {(file: string, handle: import("node:fs/promises").FileHandle) => Promise<void> | void} onOpen
 * @returns {Promise<typeof import("../../lib/browser-pages.mjs")>}
 */
function loadPagesWithOpenHook(t, tag, onOpen) {
  const hookKey = Symbol.for(`macuse.test.${tag}`);
  Object.defineProperty(globalThis, hookKey, { configurable: true, value: onOpen });
  const wrapper =
    "data:text/javascript," +
    encodeURIComponent(`
      import { open as realOpen } from "node:fs/promises";
      export async function open(file, flags) {
        const handle = await realOpen(file, flags);
        const hook = globalThis[Symbol.for(${JSON.stringify(`macuse.test.${tag}`)})];
        if (hook) {
          await hook(file, handle);
        }
        return handle;
      }
    `);
  const modUrl = new URL(`../../lib/browser-pages.mjs?${tag}=1`, import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return context.parentURL === modUrl && specifier === "node:fs/promises"
        ? { url: wrapper, shortCircuit: true }
        : next(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, hookKey);
  });
  /** @returns {Promise<typeof import("../../lib/browser-pages.mjs")>} */
  const load = () => import(modUrl);
  return load();
}

nodeTest(
  "page_upload rejects directories and FIFOs immediately via file handle stat",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-upload-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fifo = join(dir, "pipe");
    await exec("mkfifo", [fifo]);
    const neverDispatch = stubNativeClient(async () => {
      throw new Error("should not dispatch");
    });
    for (const path of [dir, fifo]) {
      const res = await runBrowserPages(
        { ...pinned, actions: [{ type: "page_upload", target: { css: "input" }, path }] },
        neverDispatch,
        { signal: AbortSignal.timeout(2_000) },
      );
      assert.equal(res.isError, true);
      assert.ok("error" in res);
      assert.equal(res.dispatched, false);
      assert.match(res.error.message, /not a regular file/u);
    }
  },
);

nodeTest(
  "page_upload reads from the opened file handle inode even if the path is swapped after open",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-toctou-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = join(dir, "upload.txt");
    const replacement = join(dir, "replacement.txt");
    await writeFile(target, "original-content");
    await writeFile(replacement, "swapped-much-longer-content");

    const { rename } = await import("node:fs/promises");
    let swapped = false;
    let closed = false;
    const isolated = await loadPagesWithOpenHook(t, "uploadToctou", async (file, handle) => {
      if (file === target) {
        await rename(replacement, target);
        swapped = true;
        const origClose = handle.close.bind(handle);
        handle.close = async () => {
          closed = true;
          return origClose();
        };
      }
    });
    /** @type {unknown[]} */
    const sent = [];
    const res = await isolated.runBrowserPages(
      { ...pinned, actions: [{ type: "page_upload", target: { css: "input" }, path: target }] },
      stubNativeClient(async (_method, params) => {
        sent.push(params["script"]);
        return {
          tabId,
          reply: JSON.stringify({
            dispatched: true,
            verified: true,
            count: 1,
            names: ["upload.txt"],
          }),
        };
      }),
      { signal: new AbortController().signal },
    );
    assert.equal(swapped, true);
    assert.equal(closed, true);
    assert.equal(res.isError, false);
    assert.equal(await readFile(target, "utf8"), "swapped-much-longer-content");
    const script = String(sent[0]);
    assert.ok(script.includes(Buffer.from("original-content").toString("base64")));
    assert.ok(!script.includes(Buffer.from("swapped-much-longer-content").toString("base64")));
  },
);

nodeTest(
  "page_upload opens and closes multiple files sequentially one handle at a time",
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-upload-seq-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fileCount = 16;
    const paths = await Promise.all(
      Array.from({ length: fileCount }, async (_value, index) => {
        const file = join(dir, `file-${String(index).padStart(2, "0")}.txt`);
        await writeFile(file, `payload-${index}`);
        return file;
      }),
    );
    const stats = { active: 0, maxActive: 0, opened: 0, closed: 0 };
    const isolated = await loadPagesWithOpenHook(t, "uploadSequential", (_file, handle) => {
      stats.opened++;
      stats.active++;
      if (stats.active > stats.maxActive) {
        stats.maxActive = stats.active;
      }
      const origClose = handle.close.bind(handle);
      let didClose = false;
      handle.close = async () => {
        if (!didClose) {
          didClose = true;
          stats.active--;
          stats.closed++;
        }
        return origClose();
      };
    });
    /** @type {string[]} */
    const sent = [];
    const res = await isolated.runBrowserPages(
      { ...pinned, actions: [{ type: "page_upload", target: { css: "input" }, paths }] },
      stubNativeClient(async (_method, params) => {
        sent.push(String(params["script"]));
        return {
          tabId,
          reply: JSON.stringify({
            dispatched: true,
            verified: true,
            count: paths.length,
            names: paths.map((_, index) => `file-${String(index).padStart(2, "0")}.txt`),
          }),
        };
      }),
      { signal: new AbortController().signal },
    );
    assert.equal(res.isError, false);
    assert.equal(stats.opened, fileCount);
    assert.equal(stats.closed, fileCount);
    assert.equal(stats.active, 0);
    assert.equal(stats.maxActive, 1);
    assert.equal(sent.length, 1);
    const [script] = sent;
    assert.ok(script !== undefined);
    for (const index of [0, 8, fileCount - 1]) {
      assert.ok(script.includes(Buffer.from(`payload-${index}`).toString("base64")));
    }
  },
);
