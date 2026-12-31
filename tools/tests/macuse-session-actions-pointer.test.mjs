import assert from "node:assert/strict";
import nodeTest from "node:test";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import {
  actionDefaults,
  assertStructured,
  fixture,
  validator,
} from "./macuse-session.test-support.mjs";

nodeTest(
  "live OCR supports window pointer actions and returns the matched span with delivery evidence",
  async () => {
    const ref = { ocr: "Continue", sameRowAs: "Staging", sameColumnAs: "Queue" };
    const action = { type: "click", ref };
    const ocrMatch = {
      text: "Continue",
      confidence: 0.42,
      frame: { x: 12, y: 20, width: 80, height: 14 },
      center: { x: 52, y: 27 },
    };
    const steps = [
      { type: "click", dispatched: true, delivery: "background", focusChanged: false, ocrMatch },
    ];
    const { session, calls } = fixture({ steps, userFocusChanged: false });
    for (const target of [{ pid: 42 }, { snapshotId: "s" }]) {
      const result = assertStructured(await session.callTool("macuse_act", { ...target, action }));
      assert.equal(result.isError, false, result.error?.message);
      assert.deepEqual(result.steps, steps);
      assert.equal(result["userFocusChanged"], false);
      assert.deepEqual(calls.at(-1)?.params, { ...actionDefaults, ...target, actions: [action] });
    }
    const actions = [
      { type: "hover", ref: { ...ref, matchMode: "prefix", childRole: "AXPopover" } },
      { type: "mouse_down", ref: { ...ref, matchMode: "exact" } },
      { type: "mouse_up", ref, delivery: "session" },
      {
        type: "scroll",
        ref: { ...ref, matchMode: "contains", childRole: "AXSheet" },
        direction: "down",
      },
    ];
    const batch = { windowId: 7, actions, timeoutMs: 1200 };
    assert.deepEqual(validatedInput("macuse_act", batch), { ...batch, allowFocus: false });
  },
);

nodeTest("a pinned URL supplies a window only to later live refs", async () => {
  const { session, calls } = fixture({});
  const down = { type: "mouse_down", x: 12, y: 9 };
  const open = { type: "open_url", windowId: 42, url: "https://example.com" };
  for (const ref of [{ ocr: "Drop" }, { text: "Drop" }]) {
    const up = { type: "mouse_up", ref };
    const actions = [down, up, open];
    const result = assertStructured(await session.callTool("macuse_act", { actions }));
    assert.equal(result.outcome, "not_dispatched");
    assert.match(result.error?.message ?? "", /actions\[1\]\.ref.*windowId/u);
    const ordered = [down, open, up];
    assert.deepEqual(validatedInput("macuse_act", { actions: ordered }), {
      actions: ordered,
      allowFocus: false,
    });
  }
  assert.deepEqual(calls, []);
});

nodeTest("malformed and unsupported OCR refs refuse the entire batch before dispatch", async () => {
  const { session, calls } = fixture({});
  const ref = { ocr: "Continue" };
  const click = { type: "click", ref };
  for (const invalid of [
    { type: "click", ref: { ocr: "" } },
    { type: "click", ref: { ocr: true } },
    { type: "click", ref: { ...ref, role: "AXButton" } },
    { type: "click", ref: { ...ref, text: "Continue" } },
    { type: "click", ref: { ...ref, matchMode: "regex" } },
    { type: "click", ref: { ...ref, childRole: "AXWindow" } },
    { type: "press", ref },
    { type: "key", ref, key: "return" },
    { type: "replace_text", ref, oldText: "a", newText: "b" },
    { ...click, ref: { ...ref, sameRowAs: "" } },
    { ...click, ref: { ...ref, sameColumnAs: false } },
    { ...click, ref: { text: "Continue", sameRowAs: "Staging" } },
  ]) {
    const result = assertStructured(
      await session.callTool("macuse_act", {
        windowId: 7,
        actions: [click, invalid],
      }),
    );
    assert.equal(result.outcome, "not_dispatched", JSON.stringify(invalid));
  }
  for (const params of [{ action: click }, { displayId: 1, action: click }]) {
    const result = assertStructured(await session.callTool("macuse_act", params));
    assert.equal(result.outcome, "not_dispatched");
    assert.match(result.error?.message ?? "", /windowId/u);
  }
  assert.deepEqual(calls, []);
});

nodeTest("drag endpoints mix live refs, snapshot refs and coordinates independently", () => {
  const ref = { role: "AXRow", within: { role: "AXGroup", text: "Queue" } };
  const label = { ocr: "Drop", matchMode: "prefix", childRole: "AXPopover" };
  const drag = { type: "drag", fromRef: ref, toRef: label };
  const actions = [
    drag,
    { ...drag, toRef: "e2", toWindowId: 8, toSnapshotId: "dest" },
    { type: "drag", fromX: 0, fromY: 1, toRef: ref, toSnapshotId: "dest" },
    { type: "drag", fromRef: label, toX: 3, toY: 4 },
  ];
  const pinned = { type: "wait", condition: { kind: "window_present", snapshotId: "s" } };
  for (const input of [
    { windowId: 7, actions },
    { app: "Fixture", windowTitle: "Report", actions },
    { actions: [pinned, ...actions] },
    {
      snapshotId: "s",
      actions: [
        { ...drag, toRef: "e2" },
        { ...drag, fromRef: "e2" },
      ],
    },
  ]) {
    assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
  }
});

nodeTest("missing drag snapshots refuse the batch before a live press can dispatch", async () => {
  const { session, calls } = fixture({});
  const save = { type: "press", ref: { role: "AXButton", text: "Save" } };
  for (const [drag, expected] of /** @type {const} */ ([
    [{ fromRef: "e1", toX: 3, toY: 4 }, /actions\[1\]\.fromRef.*snapshotId/u],
    [{ fromRef: "e1", toRef: "e2", toSnapshotId: "dest" }, /fromRef.*snapshotId/u],
    [{ fromX: 1, fromY: 2, toRef: "e2" }, /actions\[1\]\.toRef.*snapshotId.*toSnapshotId/u],
    [{ fromX: 1, fromY: 2, toWindowId: 8, toRef: "e2", toSnapshotId: "" }, /toRef.*toSnapshotId/u],
  ])) {
    const result = assertStructured(
      await session.callTool("macuse_act", {
        windowId: 7,
        actions: [save, { type: "drag", ...drag }],
      }),
    );
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.dispatched, false);
    assert.match(result.error?.message ?? "", expected);
  }
  assert.deepEqual(calls, []);
});

nodeTest("invalid live drag endpoints refuse the entire batch before dispatch", async () => {
  const { session, calls } = fixture({});
  const first = { type: "app_activate", app: "Fixture" };
  const fromRef = { ocr: "Card" };
  const toRef = { text: "Drop" };
  const drag = { type: "drag", fromRef, toRef };
  for (const step of [
    { ...drag, fromX: 0 },
    { ...drag, toY: 0 },
    { ...drag, toRef: { ocr: "Drop", sameColumnAs: "" } },
    { ...drag, fromRef: { ...fromRef, within: { role: "AXRow", text: "Staging" } } },
    { type: "drag", fromRef, toX: 0 },
    { type: "drag", toRef },
  ]) {
    const result = await session.callTool("macuse_act", { windowId: 7, actions: [first, step] });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
  }
  const open = { type: "open_url", windowId: 7, url: "https://example.com" };
  for (const step of [drag, { type: "drag", fromX: 1, fromY: 2, toRef, toWindowId: 8 }]) {
    const blocked = await session.callTool("macuse_act", {
      displayId: 1,
      actions: [first, step, open],
    });
    assert.equal(blocked.structuredContent.outcome, "not_dispatched");
    assert.match(blocked.structuredContent.error?.message ?? "", /windowId/u);
    const actions = [open, step];
    assert.deepEqual(validatedInput("macuse_act", { actions }), { actions, allowFocus: false });
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "explicit drag endpoints still accept screen coordinates and shared or destination snapshots",
  async () => {
    const { session, calls } = fixture({});
    const drag = { type: "drag", fromRef: "e1", toRef: "e2" };
    const points = { type: "drag", fromX: 0, fromY: 0, toX: 3, toY: 4 };
    const destination = { toWindowId: 8, toSnapshotId: "dest" };
    for (const params of [
      { actions: [points] },
      { snapshotId: "surface", actions: [drag] },
      { snapshotId: "menu", actions: [{ ...points, ...drag }] },
      { windowId: 7, snapshotId: "source", actions: [{ ...drag, ...destination }] },
      { windowId: 7, actions: [{ type: "drag", fromX: 1, fromY: 2, toRef: "e2", ...destination }] },
    ]) {
      const result = await session.callTool("macuse_act", params);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.deepEqual(calls.at(-1)?.params, { ...actionDefaults, ...params });
    }
  },
);

nodeTest("drag and wait report OCR evidence at the endpoint and observation", async () => {
  const fromRef = { ocr: "Card", sameRowAs: "Staging", sameColumnAs: "Queue" };
  const toRef = { ocr: "Drop", sameRowAs: "Staging", sameColumnAs: "Ready" };
  const condition = {
    kind: "ocr_present",
    text: "Card",
    sameRowAs: "Staging",
    sameColumnAs: "Ready",
  };
  const actions = [
    { type: "drag", fromRef, toRef },
    { type: "wait", condition },
  ];
  const input = { app: "Fixture", windowTitle: "Board", actions };
  const fromOcrMatch = {
    text: "Card",
    confidence: 1,
    frame: { x: 20, y: 30, width: 40, height: 20 },
    center: { x: 40, y: 40 },
  };
  const toOcrMatch = {
    ...fromOcrMatch,
    text: "Drop",
    frame: { ...fromOcrMatch.frame, x: 120 },
    center: { x: 140, y: 40 },
  };
  const observation = { ocrMatchCount: 1, ocrMatch: { ...toOcrMatch, text: "Card" } };
  const steps = [
    { type: "drag", fromOcrMatch, toOcrMatch },
    { type: "wait", matched: true, observation },
  ];
  const { session, calls } = fixture({ steps });
  const result = assertStructured(await session.callTool("macuse_act", input));
  assert.equal(result.isError, false);
  assert.deepEqual(result.steps, steps);
  assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...input } }]);
  const actSpec = toolByName.get("macuse_act");
  assert.ok(actSpec);
  const validate = validator.getValidator(actSpec.outputSchema);
  const invalid = { ocrMatchCount: -1 };
  for (const step of [{ fromOcrMatch: {} }, { toOcrMatch: {} }, { observation: invalid }]) {
    assert.equal(validate({ ...result, steps: [step] }).valid, false);
  }
});

nodeTest("drag and scroll forward modifiers and accept post-action image quality", async () => {
  const actions = [
    { type: "drag", fromX: 0, fromY: 0, toX: 10, toY: 20, modifiers: ["shift"] },
    { type: "scroll", x: 10, y: 20, direction: "down", modifiers: ["option"] },
  ];
  const { session, calls } = fixture({});
  const result = await session.callTool("macuse_act", {
    windowId: 7,
    actions,
    screenshotAfter: true,
    screenshotQuality: 0.7,
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls[0]?.params["actions"], actions);
  assert.equal(calls[0].params["screenshotQuality"], 0.7);
});

nodeTest("pointer actions require one finite coordinate pair or one ref", async () => {
  const { session, calls } = fixture({});
  for (const action of [
    { type: "click" },
    { type: "click", x: 1 },
    { type: "hover", y: 2 },
    { type: "mouse_down", x: Number.NaN, y: 2 },
    { type: "mouse_up", x: 1, y: Number.POSITIVE_INFINITY },
    { type: "scroll", direction: "down", ref: "e1", x: 1 },
    { type: "click", ref: { text: "OK" }, x: 1, y: 2 },
    { type: "click", ref: { ocr: "OK" }, x: 1, y: 2 },
  ]) {
    const result = assertStructured(
      await session.callTool("macuse_act", { snapshotId: "s", action }),
    );
    assert.equal(result.outcome, "not_dispatched", JSON.stringify(action));
  }
  assert.deepEqual(calls, []);
});
