import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { NativeClient } from "../../lib/native-client.mjs";
import { mac, runtimeFixture } from "./pi-extension.test-support.mjs";
import { png } from "./pi-png.test-support.mjs";
import { isRecord } from "./pi-test-values.test-support.mjs";

const event = "pi-change-working-dir:resolve-execution-cwd";
const data = png(1, 1);
const bytes = Buffer.from(data, "base64");

/** @param {import("node:test").TestContext} t */
async function cwdFixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "macuse-pi-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const active = join(cwd, "active");
  await mkdir(active);
  const f = runtimeFixture(t);
  const observe = f.tools.get("macuse_observe");
  assert.ok(observe);
  const call = t.mock.method(NativeClient.prototype, "call", async () => ({
    matched: true,
    screenshot: { mimeType: "image/png", base64: data, width: 1, height: 1 },
  }));
  return { ...f, cwd, active, observe, call };
}

nodeTest("screenshot exports follow invocation cwd on Vanilla and Fitch Pi", mac, async (t) => {
  const { cwd, active, observe } = await cwdFixture(t);
  for (const [name, ctx, expected] of /** @type {const} */ ([
    ["launch", { cwd }, cwd],
    ["moved", { cwd: active }, active],
    ["fitch", { cwd, executionCwd: active }, active],
    ["invalid executionCwd", { cwd, executionCwd: "relative/dir" }, cwd],
  ])) {
    const saveImagePath = `${name}.png`;
    const result = await observe.execute(
      name,
      { windowId: 7, screenshot: true, saveImagePath },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, false, name);
    const path = join(expected, saveImagePath);
    assert.equal(result.structuredContent.savedImage?.["path"], path);
    assert.deepEqual(await readFile(path), bytes);
    assert.deepEqual(result.structuredContent.image, {
      type: "image",
      data,
      mimeType: "image/png",
    });
    assert.deepEqual(
      result.content.find((part) => part.type === "image"),
      result.structuredContent.image,
    );
    assert.deepEqual(result.structuredContent["screenshot"], {
      mimeType: "image/png",
      width: 1,
      height: 1,
    });
  }
});

nodeTest(
  "the working-directory extension resolves exports only for its own session",
  mac,
  async (t) => {
    const { cwd, active, tools, events, observe } = await cwdFixture(t);
    const wait = tools.get("macuse_wait");
    assert.ok(wait);
    const sessionManager = {};
    events.on(event, (request) => {
      if (isRecord(request) && request["sessionManager"] === sessionManager) {
        request["result"] = { cwd: active };
      }
    });
    for (const { tool, session, expected, input } of [
      { tool: observe, session: sessionManager, expected: active, input: { windowId: 7 } },
      {
        tool: wait,
        session: sessionManager,
        expected: active,
        input: {
          windowId: 7,
          condition: { kind: "window_present" },
          screenshotFormat: "png",
        },
      },
      { tool: observe, session: {}, expected: cwd, input: { windowId: 7 } },
    ]) {
      const saveImagePath = `${tool.name}.png`;
      const result = await tool.execute(
        saveImagePath,
        { ...input, saveImagePath },
        undefined,
        undefined,
        {
          cwd,
          sessionManager: session,
        },
      );
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.deepEqual(await readFile(join(expected, saveImagePath)), bytes);
    }
  },
);

nodeTest("unavailable or malformed execution directories refuse dispatch", mac, async (t) => {
  const { cwd, active, events, observe, call } = await cwdFixture(t);
  /** @type {unknown} */
  let reply;
  /** @type {unknown} */
  let forwarded;
  events.on(event, (request) => {
    assert.ok(isRecord(request));
    forwarded = request["cwd"];
    request["result"] = reply;
  });
  const unavailable = "Selected working directory '/gone' is unavailable.";
  for (const { fallback, response, expectedForwarded, message } of [
    {
      fallback: cwd,
      response: { cwd: active, error: unavailable },
      expectedForwarded: cwd,
      message: unavailable,
    },
    ...["relative/path", "/bad\0path", ""].flatMap((bad) => [
      { fallback: cwd, response: { cwd: bad }, expectedForwarded: cwd, message: undefined },
      { fallback: bad, response: undefined, expectedForwarded: undefined, message: undefined },
    ]),
  ]) {
    reply = response;
    const result = await observe.execute(
      "refused",
      { windowId: 7, saveImagePath: "never.png" },
      undefined,
      undefined,
      { cwd: fallback },
    );
    assert.equal(forwarded, expectedForwarded);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.dispatched, false);
    assert.equal(result.structuredContent.outcome, "not_dispatched");
    const text = result.structuredContent.error?.message ?? "";
    if (message === undefined) {
      assert.match(
        text,
        response === undefined ? /absolute local working directory/ : /invalid execution directory/,
      );
    } else {
      assert.equal(text, message);
    }
  }
  assert.equal(call.mock.callCount(), 0);
});
