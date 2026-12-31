import assert from "node:assert/strict";
import nodeTest from "node:test";
import { validatedInput } from "../../lib/session-validation.mjs";
import {
  actionDefaults,
  assertStructured,
  fixture,
  press,
  pressRequest,
} from "./macuse-session.test-support.mjs";

nodeTest("window_tile keeps the destination display separate from the window target", () => {
  const tile = { type: "window_tile", position: "top_left", displayId: 4_000_000_000 };
  const centered = { type: "window_tile", position: "center" };
  const actions = [tile, centered];
  assert.deepEqual(validatedInput("macuse_act", { windowId: 7, actions })["actions"], actions);
  assert.deepEqual(validatedInput("macuse_act", { snapshotId: "s", action: tile })["actions"], [
    tile,
  ]);
  assert.throws(() => validatedInput("macuse_act", { displayId: 1, action: tile }), /windowId/u);
  for (const action of [
    { type: "window_tile" },
    { ...tile, position: "corner" },
    { ...tile, displayId: -1 },
    { ...tile, displayId: 1.5 },
    { ...tile, displayId: 2 ** 32 },
  ]) {
    assert.throws(
      () => validatedInput("macuse_act", { windowId: 7, action }),
      /position|displayId/u,
    );
  }
});

nodeTest("act forwards live refs for AX and pointer actions in the same request", async () => {
  const { session, calls } = fixture({});
  const ref = { role: "AXTextArea", text: "Notes", matchMode: "prefix", childRole: "AXSheet" };
  const edit = { type: "replace_text", ref, oldText: "🦊 Beta", newText: "" };
  const actions = [
    { type: "press", ref: { text: "Edit" } },
    { type: "read_text", ref },
    { type: "action", ref, name: "AXShowMenu" },
    { type: "set_value", ref, value: "🦊 Beta" },
    edit,
    { type: "set_selected_text", ref, text: "🦉" },
    { type: "set_selected_range", ref, location: 0, length: 2 },
    { type: "set_disclosing", ref: { role: "AXRow" }, disclosing: true },
    { type: "focus_element", ref },
    { type: "scroll_to_visible", ref },
    { type: "click", ref, delivery: "session" },
    { type: "hover", ref: { text: "Help", matchMode: "contains", childRole: "AXPopover" } },
    { type: "mouse_down", ref },
    { type: "mouse_up", ref },
    { type: "scroll", ref, direction: "down" },
    { type: "type", ref, text: "🙂" },
    { type: "key", ref, key: "return" },
    { type: "paste", ref, text: "Notes" },
  ];
  const batch = { windowId: 7, timeoutMs: 3500, actions };
  const pinned = { ...edit, ref: "e2", newText: "🦉" };
  const mixed = {
    snapshotId: "s",
    actions: [pinned, { type: "press", ref: { text: "Save", matchMode: "exact" } }],
  };
  for (const params of [batch, mixed]) {
    assert.equal((await session.callTool("macuse_act", params)).isError, false);
  }
  assert.deepEqual(
    calls,
    [batch, mixed].map((params) => ({
      method: "act",
      params: { ...actionDefaults, ...params },
    })),
  );
});

nodeTest("windowTitle selects a document independently of AX filters and wait predicates", () => {
  const target = { app: "Fixture", windowTitle: "Report" };
  const observe = { ...target, query: "Save", matchMode: "prefix", diffFromSnapshotId: "before" };
  assert.deepEqual(validatedInput("macuse_observe", observe), observe);
  const action = { type: "press", ref: { text: "Save" } };
  const act = { pid: 7, windowTitle: "Report", windowTitleMatchMode: "contains" };
  assert.deepEqual(validatedInput("macuse_act", { ...act, action }), {
    ...act,
    actions: [action],
    allowFocus: false,
  });
  const wait = {
    ...target,
    windowTitleMatchMode: "prefix",
    condition: { kind: "window_title", text: "Saved", matchMode: "exact" },
  };
  assert.deepEqual(validatedInput("macuse_wait", wait), wait);
});

nodeTest("windowTitle rejects competing pins and invalid selectors before dispatch", async () => {
  const { session, calls } = fixture({});
  const target = { app: "Fixture", windowTitle: "Report", windowTitleMatchMode: "exact" };
  const change = { kind: "ui_changed", snapshotId: "before" };
  const open = { type: "open_url", windowId: 42, url: "https://example.com" };
  for (const [tool, input] of /** @type {const} */ ([
    ["macuse_observe", { windowTitle: "Report" }],
    ["macuse_observe", { ...target, windowTitle: "" }],
    ["macuse_observe", { ...target, windowTitleMatchMode: "fuzzy" }],
    ["macuse_observe", { app: "Fixture", windowTitleMatchMode: "prefix" }],
    ["macuse_observe", { ...target, scope: "menubar" }],
    ["macuse_observe", { ...target, displayId: 1 }],
    ["macuse_observe", { ...target, windowId: 42 }],
    ["macuse_act", { ...target, ...pressRequest }],
    ["macuse_act", { ...target, actions: [{ type: "click", x: 1, y: 2 }, open] }],
    ["macuse_wait", { ...target, condition: change }],
    [
      "macuse_wait",
      { ...target, condition: { kind: "anyOf", conditions: [{ kind: "window_present" }, change] } },
    ],
  ])) {
    const result = assertStructured(await session.callTool(tool, input));
    assert.equal(result.outcome, "not_dispatched");
    assert.match(result.error?.message ?? "", /windowTitle/u);
  }
  assert.deepEqual(calls, []);
});

nodeTest("macuse_act defaults to background and never retries focus_required", async () => {
  const action = { type: "window_focus" };
  const error = { code: "focus_required", message: "window_focus requires allowFocus." };
  const { session, calls } = fixture({ isError: true, error, dispatched: false });
  const result = assertStructured(await session.callTool("macuse_act", { windowId: 7, action }));
  assert.equal(result.error?.["code"], "focus_required");
  assert.deepEqual(calls, [
    { method: "act", params: { ...actionDefaults, windowId: 7, actions: [action] } },
  ]);
});

nodeTest(
  "window-pinned URL and close actions preserve their options and reject invalid variants",
  async () => {
    const { session, calls } = fixture({});
    const url = "https://example.com/";
    for (const params of [
      { action: { type: "navigate_url", url: "" } },
      { action: { type: "navigate_url", url, newTab: "true" } },
      { action: { type: "open_url", url, windowId: "7" } },
      { action: { type: "open_url", url, windowId: 0 } },
      { action: { type: "open_url", url, newTab: true }, windowId: 7 },
      { action: { type: "open_url", url, windowId: 7, application: "com.apple.Safari" } },
      { action: { type: "open_url", url, windowId: 7 }, windowId: 8 },
      { action: { type: "window_close", confirmSheet: "true" } },
    ]) {
      const result = await session.callTool("macuse_act", { ...params });
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }
    assert.equal(calls.length, 0);

    for (const { action, ...target } of [
      { action: { type: "navigate_url", url, newTab: true }, snapshotId: "pinned" },
      { action: { type: "open_url", url, windowId: 7, newTab: false } },
      { action: { type: "open_url", url }, windowId: 7, observeAfter: true },
      { action: { type: "window_close", confirmSheet: true }, windowId: 7 },
    ]) {
      const result = await session.callTool("macuse_act", { ...target, action });
      assert.equal(result.isError, false);
      assert.deepEqual(calls.at(-1)?.params, {
        ...actionDefaults,
        ...target,
        actions: [action],
      });
    }
  },
);

nodeTest(
  "verified close skips post-action image export without reporting false failure",
  async () => {
    const { session } = fixture({
      steps: [
        { type: "window_close", status: "ok", dispatched: true, closed: true, verified: true },
      ],
      completedCount: 1,
      dispatched: true,
      observationSkipped: "window_closed",
    });
    const result = await session.callTool("macuse_act", {
      windowId: 7,
      action: { type: "window_close" },
      saveImagePath: "after-close.png",
    });
    assert.equal(result.isError, false);
    assert.equal(result.details.macuse["observationSkipped"], "window_closed");
    assert.equal(result.details.macuse["savedImage"], undefined);
  },
);

nodeTest(
  "invalid selectors, missing snapshots and malformed edits fail before any step",
  async () => {
    const { session, calls } = fixture({});
    const edit = { type: "replace_text", ref: { role: "AXTextArea" }, oldText: "🦊", newText: "" };
    for (const [step, expected] of /** @type {const} */ ([
      [{ ...press, ref: { childRole: "AXSheet" } }, /role, text/u],
      [{ ...press, ref: { role: "AXButton", matchMode: "prefix" } }, /matchMode requires .*text/u],
      [{ ...press, ref: { text: "OK", matchMode: "regex" } }, /matchMode.*exact/u],
      [{ ...press, ref: { text: "OK", childRole: "AXWindow" } }, /childRole.*AXSheet/u],
      [{ ...press, ref: { text: "" } }, /ref\/text/u],
      [{ ...press, ref: { query: "OK" } }, /query/u],
      [press, /snapshotId.*top level/u],
      [{ ...edit, oldText: "" }, /oldText/u],
      [{ ...edit, newText: null }, /newText/u],
      [{ type: "replace_text", ref: edit.ref, oldText: "🦊" }, /newText/u],
    ])) {
      const result = assertStructured(
        await session.callTool("macuse_act", {
          windowId: 7,
          observeOptions: { snapshotId: "not-an-action-snapshot" },
          actions: [edit, step],
        }),
      );
      assert.equal(result.outcome, "not_dispatched");
      assert.match(result.error?.message ?? "", expected);
    }
    assert.deepEqual(calls, []);
  },
);
