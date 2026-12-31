import assert from "node:assert/strict";
import nodeTest from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatedInput } from "../../lib/session-validation.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import { screenshotData } from "./native-stream-fixture.mjs";
import {
  actionDefaults,
  assertStructured,
  fixture,
  press,
} from "./macuse-session.test-support.mjs";

nodeTest("a mixed wait exports only when the winning condition has a window", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "macuse-wait-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const visible = { kind: "element_present", title: "Error" };
  const absent = { kind: "window_absent" };
  const request = {
    pid: 42,
    condition: { kind: "anyOf", conditions: [visible, absent] },
    ocr: "text",
    saveImagePath: "error.png",
  };
  const image = { base64: screenshotData, mimeType: "image/png", width: 1, height: 1 };
  const found = fixture({ matched: true, matchedCondition: visible, screenshot: image }, cwd);
  const saved = assertStructured(await found.session.callTool("macuse_wait", request));
  assert.equal(saved.isError, false, saved.error?.message);
  assert.equal(found.calls[0]?.params["screenshot"], true);
  assert.equal(found.calls[0].params["ocr"], "text");
  const path = join(cwd, "error.png");
  assert.equal(saved.savedImage?.["path"], path);
  const closed = fixture(
    { matched: true, matchedCondition: absent, observation: { window: null } },
    cwd,
  );
  const skipped = assertStructured(await closed.session.callTool("macuse_wait", request));
  assert.equal(skipped.isError, false, skipped.error?.message);
  assert.equal(skipped.savedImage, null);
  assert.deepEqual(await readFile(path), Buffer.from(screenshotData, "base64"));
  const missing = fixture({ matched: true, matchedCondition: visible }, cwd);
  const failed = await missing.session.callTool("macuse_wait", request);
  assert.equal(failed.isError, true, "Missing evidence for a visible winner must still fail");
});

nodeTest(
  "wait rejects window_absent capture/export and invalid screenshot options upfront",
  async () => {
    const { session, calls } = fixture({ matched: true });
    for (const invalid of [
      { pid: 42, condition: { kind: "window_absent" }, saveImagePath: "absent.png" },
      { pid: 42, condition: { kind: "window_absent" }, screenshot: true },
      { pid: 42, condition: { kind: "window_absent" }, ocr: "text" },
      { pid: 42, condition: { kind: "window_present" }, ocr: "invalid" },
      { windowId: 7, condition: { kind: "window_present" }, screenshotFormat: "webp" },
      { windowId: 7, condition: { kind: "window_present" }, screenshotQuality: 1.1 },
      ...[0, 1.5, Number.MAX_SAFE_INTEGER + 1].map((maxImageDimension) => ({
        windowId: 7,
        condition: { kind: "window_present" },
        maxImageDimension,
      })),
    ]) {
      const result = await session.callTool("macuse_wait", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
      assert.doesNotMatch(
        JSON.stringify(result.content),
        /No PNG or JPEG screenshot was returned/u,
      );
    }
    assert.deepEqual(calls, []);
    const allowedAbsent = await session.callTool("macuse_wait", {
      pid: 42,
      condition: { kind: "window_absent" },
      screenshot: false,
      ocr: false,
    });
    assert.equal(allowedAbsent.isError, false, JSON.stringify(allowedAbsent.content));
    assert.equal(calls.length, 1);
    const surfaceSnapshotWait = fixture(
      new NativeRpcError(
        "invalid_argument",
        'scope: "extras" cannot target a window, display, screenshot or OCR.',
      ),
    );
    const surfaceRefused = await surfaceSnapshotWait.session.callTool("macuse_wait", {
      snapshotId: "extras-snapshot",
      condition: { kind: "element_present", ref: "e1" },
      saveImagePath: "never.png",
    });
    assert.equal(surfaceRefused.isError, true);
    assert.equal(surfaceRefused.details.macuse["dispatched"], false);
    assert.equal(surfaceRefused.details.macuse["outcome"], "not_dispatched");
    assert.equal(surfaceRefused.structuredContent.savedImage, null);
    assert.equal(surfaceRefused.structuredContent.error?.["code"], "invalid_argument");
  },
);

nodeTest(
  "a timed-out wait reports its last observation without requiring a screenshot",
  async () => {
    const observation = {
      window: { windowId: 7 },
      truncated: true,
      truncatedReasons: ["timeout"],
      visitedCount: 400,
    };
    const { session } = fixture({ matched: false, timedOut: true, elapsedMs: 1000, observation });
    const result = assertStructured(
      await session.callTool("macuse_wait", {
        windowId: 7,
        condition: { kind: "window_present" },
        screenshot: true,
        saveImagePath: "timeout-never.png",
      }),
    );
    assert.partialDeepStrictEqual(result, {
      isError: false,
      matched: false,
      timedOut: true,
      savedImage: null,
      error: null,
      observation,
    });
  },
);

nodeTest("a mixed window wait reports which condition matched without reordering it", async () => {
  const matchedCondition = { kind: "window_url", text: "/complete", matchMode: "contains" };
  const observation = {
    window: { windowId: 7 },
    url: "https://app.example.com/complete",
    urlSource: "AXURL",
  };
  const { session, calls } = fixture({
    matched: true,
    matchedIndex: 1,
    matchedCondition,
    observation,
  });
  const params = {
    windowId: 7,
    condition: {
      kind: "anyOf",
      conditions: [{ kind: "window_title", text: "Done", matchMode: "exact" }, matchedCondition],
    },
  };
  const result = assertStructured(await session.callTool("macuse_wait", params));
  assert.partialDeepStrictEqual(result, {
    matched: true,
    matchedIndex: 1,
    matchedCondition,
    observation,
  });
  assert.deepEqual(calls, [{ method: "wait", params }]);
});

nodeTest(
  "ordered waits and text reads inherit the target and preserve per-step evidence",
  async () => {
    const condition = {
      kind: "anyOf",
      conditions: [{ kind: "element_enabled", ref: "e2" }, { kind: "window_absent" }],
    };
    const wait = { type: "wait", condition, timeoutMs: 2000, intervalMs: 75 };
    const read = { type: "read_text", ref: "e2" };
    const steps = [
      { type: "wait", matched: true, matchedIndex: 0, elapsedMs: 123, dispatched: false },
      { type: "read_text", text: "🦉\n".repeat(3000), dispatched: false },
    ];
    const { session, calls } = fixture({ steps, dispatched: false });
    const input = { snapshotId: "s", actions: [wait, read], timeoutMs: 5000 };
    const result = assertStructured(await session.callTool("macuse_act", input));
    assert.equal(result.isError, false);
    assert.equal(result.dispatched, false);
    assert.deepEqual(result.steps, steps);
    assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...input } }]);
  },
);

nodeTest("a wait snapshot targets later live refs without becoming a batch snapshot", () => {
  const pinned = { kind: "window_present", snapshotId: "first" };
  const present = { kind: "window_present" };
  const wait = { type: "wait", condition: present };
  const edit = { type: "set_value", ref: { role: "AXTextArea" }, value: "updated" };
  for (const condition of [pinned, { kind: "anyOf", conditions: [present, pinned] }]) {
    const first = { ...wait, condition };
    const actions = [first, edit, wait];
    assert.deepEqual(validatedInput("macuse_act", { actions }), { actions, allowFocus: false });
    for (const invalid of [
      [edit, first],
      [first, { ...edit, ref: "e1" }],
      [first, { ...wait, condition: { kind: "element_present", ref: "e1" } }],
    ]) {
      assert.throws(() => validatedInput("macuse_act", { actions: invalid }), /snapshotId/iu);
    }
  }
});

nodeTest("invalid ordered reads and waits refuse the whole batch before dispatch", async () => {
  const { session, calls } = fixture({});
  const missingSnapshot = { kind: "element_present", ref: "e2" };
  const previous = { ...missingSnapshot, snapshotId: "previous" };
  const open = { type: "open_url", url: "https://example.com", windowId: 7 };
  const wait = { type: "wait", condition: { kind: "window_present" } };
  const first = { type: "app_activate", app: "Fixture" };
  for (const input of [
    { actions: [first, wait, open] },
    { actions: [first, { type: "read_text", ref: { role: "AXTextArea" } }] },
    { windowId: 7, actions: [first, { type: "read_text", ref: "e2" }] },
    { app: "Fixture", windowTitle: "Report", actions: [first, { ...wait, condition: previous }] },
    ...[
      missingSnapshot,
      { kind: "anyOf", conditions: [previous, missingSnapshot] },
      { kind: "ui_changed", text: "Done" },
    ].map((condition) => ({ actions: [open, { ...wait, condition }] })),
  ]) {
    const result = assertStructured(await session.callTool("macuse_act", input));
    assert.equal(result.outcome, "not_dispatched", JSON.stringify(input));
  }
  assert.deepEqual(calls, []);
  for (const actions of [[open, wait], [{ ...wait, condition: previous }]]) {
    assert.deepEqual(validatedInput("macuse_act", { actions }), { actions, allowFocus: false });
  }
});

nodeTest(
  "an unmet ordered wait preserves earlier dispatch and the skipped tail count",
  async () => {
    const error = { code: "verification_failed", message: "Wait condition not met." };
    const steps = [
      { type: "press", status: "ok", dispatched: true },
      { type: "wait", status: "failed", dispatched: false, matched: false, elapsedMs: 100, error },
    ];
    const { session } = fixture({ steps, dispatched: true, completedCount: 1 });
    const wait = { type: "wait", condition: { kind: "window_present" }, timeoutMs: 100 };
    const result = assertStructured(
      await session.callTool("macuse_act", { snapshotId: "s", actions: [press, wait, press] }),
    );
    assert.equal(result.isError, true);
    assert.equal(result.dispatched, true);
    assert.equal(result.outcome, null);
    assert.equal(result.completedCount, 1);
    assert.equal(result.totalCount, 3);
    assert.deepEqual(result.error, error);
    assert.deepEqual(result.steps, steps);
  },
);
