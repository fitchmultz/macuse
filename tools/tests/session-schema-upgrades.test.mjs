import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { fromBrowser, linkDirectory, readFrames } from "../../lib/browser-wire.mjs";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { requestAccess } from "../../lib/request-queue.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";

const act = toolByName.get("macuse_act");
assert.ok(act);
const validate = new AjvJsonSchemaValidator().getValidator(act.inputSchema);
const target = { css: "input" };
const press = { type: "page_press", key: "Enter" };
const scroll = { type: "page_scroll", dy: 1.25 };
const upload = { type: "page_upload", target };
const tabId = "17";

nodeTest("launch and open resolve only path-shaped applications, leaving argv intact", () => {
  const args = ["--flag", "", "./file with spaces"];
  const actions = [
    { type: "launch_app", app: "./build/Test.app", args },
    { type: "launch_app", app: "Safari", args: [] },
    { type: "open_url", url: "https://example.org/", application: "../Browser.app" },
    { type: "open_url", url: "https://example.org/", application: "com.apple.Safari" },
    { type: "open_file", path: "local.txt", application: "Tools/Editor.app" },
    { type: "open_file", path: "/file", application: "~/Applications/Editor.app" },
  ];
  assert.deepEqual(validatedInput("macuse_act", { actions }, "/project/src").actions, [
    { ...actions[0], app: "/project/src/build/Test.app" },
    actions[1],
    { ...actions[2], application: "/project/Browser.app" },
    actions[3],
    { ...actions[4], path: "/project/src/local.txt", application: "/project/src/Tools/Editor.app" },
    { ...actions[5], application: join(homedir(), "Applications/Editor.app") },
  ]);
  for (const invalid of ["--flag", [1], [true], [null]]) {
    assert.throws(() => validatedInput("macuse_act", { action: { ...actions[0], args: invalid } }));
  }
  assert.throws(
    () => validatedInput("macuse_act", { action: actions[3], settleMs: 200 }),
    /settleMs requires a target app\/window.*sleep.*ms/u,
  );
});

nodeTest("published and session schemas agree on page controls, modifiers and upload paths", () => {
  for (const action of [
    press,
    { ...press, target, modifiers: ["alt", "control", "meta", "shift"] },
    scroll,
    { type: "page_scroll", dx: 0 },
    { type: "page_scroll", target },
    { type: "page_scroll", to: "center" },
    { ...upload, path: "note.txt" },
    { ...upload, paths: ["foo.pdf", "bar.png"] },
  ]) {
    for (const route of [{ tabId }, { windowId: 5, tabIndex: 1 }]) {
      const input = { ...route, action };
      const { valid, errorMessage } = validate(input);
      assert.ok(valid, errorMessage);
      assert.deepEqual(validatedInput("macuse_act", input).actions, [action]);
      assert.equal(requestAccess("act", input), "exclusive");
    }
  }
  for (const action of [
    { ...press, key: "" },
    { ...press, modifiers: ["cmd"] },
    { type: "page_scroll" },
    { ...scroll, to: "middle" },
    { ...scroll, dx: "10" },
    { type: "page_upload", path: "document" },
    upload,
    { ...upload, path: "" },
    { ...upload, paths: [] },
    { ...upload, paths: [""] },
    { ...upload, path: "one", paths: ["two"] },
  ]) {
    const input = { tabId, action };
    assert.equal(validate(input).valid, false, JSON.stringify(action));
    assert.throws(() => validatedInput("macuse_act", input));
  }
});

/** @param {import("node:test").TestContext} t */
async function linkedSession(t) {
  const previous = process.env.HOME;
  const cwd = await mkdtemp("/tmp/macuse-page-");
  process.env.HOME = cwd;
  t.after(async () => {
    if (previous === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previous;
    }
    await rm(cwd, { recursive: true, force: true });
  });
  /** @type {Record<string, unknown>[]} */
  const steps = [];
  const server = createServer((socket) => {
    readFrames(socket, fromBrowser, (id, { step }) => {
      assert.ok(isObject(step));
      steps.push(step);
      const body = Buffer.from(
        JSON.stringify({
          id,
          ...(step.type === "page_tabs" ? { browser: "Chrome", tabs: [] } : {}),
          tabId,
          dispatched: true,
          verified: true,
          ...(step.type === "page_wait" ? { matched: true } : {}),
        }),
      );
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      socket.end(Buffer.concat([header, body]));
    });
  });
  server.listen(join(await linkDirectory(true), "aaaaaaaaaaaaaaaa.sock"));
  await once(server, "listening");
  t.after(() => server.close());
  return { session: new MacuseSession({ cwd }), steps, cwd };
}

nodeTest(
  "macuse_list returns healthy profiles before a stalled link exhausts the session deadline",
  async (t) => {
    const { session } = await linkedSession(t);
    const stalled = createServer((socket) => socket.resume());
    stalled.listen(join(await linkDirectory(true), "bbbbbbbbbbbbbbbb.sock"));
    await once(stalled, "listening");
    t.after(() => stalled.close());
    const result = await session.callTool(
      "macuse_list",
      {
        includeBrowserTabs: true,
        includeApps: false,
        includeWindows: false,
      },
      { timeoutMs: 1_200 },
    );
    assert.partialDeepStrictEqual(result.structuredContent, {
      isError: false,
      browsers: [{ browserId: "aaaaaaaaaaaaaaaa", browser: "Chrome" }],
      unavailable: [{ browserId: "bbbbbbbbbbbbbbbb", error: { code: "timeout" } }],
    });
  },
);

nodeTest(
  "page_upload encodes local files in order without leaking paths or rejecting large socket frames",
  async (t) => {
    const { session, steps, cwd } = await linkedSession(t);
    const bytes = Buffer.alloc(1024 * 1024, 42);
    await writeFile(join(cwd, "Report.PDF"), bytes);
    await writeFile(join(cwd, "notes.txt"), "Hello");
    await writeFile(join(cwd, "raw"), Buffer.from([255]));
    const result = await session.callTool("macuse_act", {
      tabId,
      actions: [
        { ...upload, path: "./Report.PDF" },
        { ...upload, paths: ["~/notes.txt", "raw"] },
      ],
    });
    assert.equal(result.isError, false, result.structuredContent.error?.message);
    assert.deepEqual(
      steps.map(({ timeoutMs: _timeout, ...step }) => step),
      [
        {
          ...upload,
          files: [
            { name: "Report.PDF", mimeType: "application/pdf", base64: bytes.toString("base64") },
          ],
        },
        {
          ...upload,
          files: [
            { name: "notes.txt", mimeType: "text/plain", base64: "SGVsbG8=" },
            { name: "raw", mimeType: "application/octet-stream", base64: "/w==" },
          ],
        },
      ],
    );
  },
);

nodeTest("missing and collectively oversized uploads fail before dispatch", async (t) => {
  const { session, steps, cwd } = await linkedSession(t);
  const file = join(cwd, "big");
  await writeFile(file, "");
  await truncate(file, 25 * 1024 * 1024);
  await writeFile(join(cwd, "small"), "1");
  for (const [paths, reason] of /** @type {const} */ ([
    [["missing"], /missing/u],
    [["small", "big"], /25 MiB/u],
  ])) {
    const { structuredContent: result } = await session.callTool("macuse_act", {
      tabId,
      actions: [{ ...upload, paths }, press],
    });
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.dispatched, false);
    assert.match(result.error?.message ?? "", reason);
  }
  assert.deepEqual(steps, []);
});

nodeTest(
  "all linked steps reserve time for the worker to reply before socket expiry",
  async (t) => {
    const { session, steps } = await linkedSession(t);
    const url = "https://example.org/";
    const result = await session.callTool("macuse_act", {
      actions: [
        { type: "page_open", url },
        { type: "page_navigate", url },
        press,
        scroll,
        { type: "page_wait", url, timeoutMs: 1_000 },
      ],
    });
    assert.equal(result.isError, false, result.structuredContent.error?.message);
    assert.equal(steps.length, 5);
    for (const step of steps) {
      assert.ok(
        typeof step.timeoutMs === "number" && step.timeoutMs > 0 && step.timeoutMs <= 28_800,
      );
    }
    const wait = steps.at(-1);
    assert.ok(typeof wait?.timeoutMs === "number" && wait.timeoutMs <= 850);
  },
);
