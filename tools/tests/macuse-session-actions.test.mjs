import assert from "node:assert/strict";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import {
  actionBranch,
  actionDefaults,
  assertStructured,
  fixture,
  press,
  pressRequest,
  validator,
} from "./macuse-session.test-support.mjs";

nodeTest("window_tile keeps the destination display separate from the window target", () => {
  const { displayId } = actionBranch("window_tile").properties;
  assert.ok(isObject(displayId));
  assert.equal(displayId.type, "number", "Pi truncates fractional integer inputs");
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

nodeTest(
  "act forwards live refs on every single-element action and keeps the request budget",
  async () => {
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
    for (const params of [batch, { windowId: 7, action: edit, allowFocus: false }, mixed]) {
      const result = await session.callTool("macuse_act", params);
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(calls[0]?.params, { ...actionDefaults, ...batch });
    assert.deepEqual(calls[1]?.params, {
      ...actionDefaults,
      windowId: 7,
      actions: [edit],
    });
    assert.deepEqual(calls[2]?.params, { ...actionDefaults, ...mixed });
  },
);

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
    for (const target of [{ windowId: 7 }, { pid: 42 }, { app: "Fixture" }, { snapshotId: "s" }]) {
      const result = assertStructured(await session.callTool("macuse_act", { ...target, action }));
      assert.equal(result.isError, false, result.error?.message);
      assert.deepEqual(result.steps, steps);
      assert.equal(result["userFocusChanged"], false);
      assert.deepEqual(calls.at(-1)?.params, { ...actionDefaults, ...target, actions: [action] });
    }
    const actions = [
      { type: "press", ref: { role: "AXButton", text: "Next" } },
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

nodeTest("text reads and targeted edits preserve UTF-16 ranges and occurrences", async () => {
  const ref = { role: "AXTextArea" };
  const ranges = [
    { location: 0, length: 2 },
    { location: 4, length: 2 },
  ];
  const find = { type: "find_text", ref, text: "🦉" };
  const select = { ...find, type: "select_text" };
  const read = { type: "read_text", ref: "e2" };
  const replace = { type: "replace_text", ref, oldText: "🦉", newText: "" };
  const input = {
    snapshotId: "s",
    actions: [
      { ...find, count: 1 },
      { ...read, range: ranges[0] },
      { ...select, occurrence: 2 },
      { ...read, selectionOnly: true },
      { ...replace, occurrence: "all" },
    ],
  };
  const steps = [
    { type: "find_text", matchCount: 2, ranges: ranges.slice(0, 1), hasMore: true },
    { type: "read_text", text: "🦉" },
    { type: "select_text", selectedRange: ranges[1], verified: true },
    { type: "read_text", text: "🦉" },
    { type: "replace_text", replacedCount: 2, verified: true },
  ];
  const { session, calls } = fixture({ steps });
  const result = assertStructured(await session.callTool("macuse_act", input));
  assert.equal(result.isError, false);
  assert.deepEqual(result.steps, steps);
  assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...input } }]);
  for (const action of [
    find,
    { ...find, start: 1 },
    { ...find, start: 0, count: 0 },
    { ...read, range: { location: 0, length: 0 } },
    { ...read, selectionOnly: false },
    { ...read, selectionOnly: false, range: ranges[0] },
    { ...select, text: " " },
    { ...select, occurrence: "last" },
    { ...replace, occurrence: 1 },
    { ...replace, occurrence: "last" },
  ]) {
    assert.deepEqual(validatedInput("macuse_act", { snapshotId: "s", action })["actions"], [
      action,
    ]);
  }
});

nodeTest("invalid text reads and occurrences refuse the entire batch before dispatch", async () => {
  const { session, calls } = fixture({});
  const read = { type: "read_text", ref: "e2" };
  const find = { type: "find_text", ref: "e2", text: "." };
  const select = { ...find, type: "select_text" };
  const replace = { type: "replace_text", ref: "e2", oldText: ".", newText: "!" };
  for (const invalid of [
    { ...read, selectionOnly: true, range: { location: 0, length: 1 } },
    { ...read, selectionOnly: "false" },
    { ...read, range: { length: 1 } },
    { ...read, range: { location: -1, length: 2 } },
    { ...read, range: { location: 1.5, length: 1 } },
    { ...read, range: { location: 0, length: 1.5 } },
    { ...read, range: { location: Number.MAX_SAFE_INTEGER + 1, length: 1 } },
    { ...find, text: "" },
    { ...find, start: -1 },
    { ...find, start: 0.5 },
    { ...find, count: -1 },
    { ...find, count: 1.5 },
    { ...find, count: Number.MAX_SAFE_INTEGER + 1 },
    { ...find, occurrence: 1 },
    { ...find, ref: { ocr: "Notes" } },
    { ...select, text: "" },
    { ...select, occurrence: "all" },
    { ...select, occurrence: 0 },
    { ...select, occurrence: 1.5 },
    { ...replace, occurrence: -1 },
    { ...replace, occurrence: 1.5 },
    { ...replace, occurrence: Number.MAX_SAFE_INTEGER + 1 },
    { ...replace, occurrence: "first" },
    { ...replace, occurrence: "2" },
  ]) {
    const input = { snapshotId: "s", actions: [press, invalid] };
    const result = assertStructured(await session.callTool("macuse_act", input));
    assert.equal(result.outcome, "not_dispatched", JSON.stringify(invalid));
    assert.match(result.error?.message ?? "", /actions(?:\/1|\[1\])/u);
  }
  assert.deepEqual(calls, []);
});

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
      [wait, first],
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
    { snapshotId: "", actions: [first, wait] },
    { actions: [first, { type: "read_text", ref: { role: "AXTextArea" } }] },
    { windowId: 7, actions: [first, { type: "read_text", ref: "e2" }] },
    { app: "Fixture", windowTitle: "Report", actions: [first, { ...wait, condition: previous }] },
    ...[
      missingSnapshot,
      { ...previous, snapshotId: "" },
      { ...previous, ref: "" },
      { kind: "anyOf", conditions: [previous, missingSnapshot] },
      { kind: "element_value" },
      { kind: "window_title", text: "" },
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
    for (const target of [{ windowId: 42 }, { pid: 7 }, { app: "Fixture" }, { snapshotId: "s" }]) {
      const input = { ...target, actions };
      assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
    }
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
    { ...click, x: 0 },
    { ...click, y: 0 },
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
    assert.match(result.error?.message ?? "", /actions(?:\/1|\[1\])/u);
  }
  for (const params of [{ action: click }, { displayId: 1, action: click }]) {
    const result = assertStructured(await session.callTool("macuse_act", params));
    assert.equal(result.outcome, "not_dispatched");
    assert.match(result.error?.message ?? "", /windowId/u);
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "invalid selectors, missing snapshots and malformed edits fail before any step",
  async () => {
    const { session, calls } = fixture({});
    const edit = { type: "replace_text", ref: { role: "AXTextArea" }, oldText: "🦊", newText: "" };
    for (const [step, expected] of /** @type {const} */ ([
      [{ ...press, ref: {} }, /role, text/u],
      [{ ...press, ref: { childRole: "AXSheet" } }, /role, text/u],
      [{ ...press, ref: { role: "AXButton", matchMode: "prefix" } }, /matchMode requires .*text/u],
      [{ ...press, ref: { text: "OK", matchMode: "regex" } }, /matchMode.*exact/u],
      [{ ...press, ref: { text: "OK", childRole: "AXWindow" } }, /childRole.*AXSheet/u],
      [{ ...press, ref: { text: "" } }, /ref\/text/u],
      [{ ...press, ref: { role: "" } }, /ref\/role/u],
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

nodeTest("drag endpoints mix live refs, snapshot refs and coordinates independently", () => {
  const ref = { role: "AXRow", within: { role: "AXGroup", text: "Queue" } };
  const label = { ocr: "Drop", matchMode: "prefix", childRole: "AXPopover" };
  const drag = { type: "drag", fromRef: ref, toRef: label };
  const actions = [
    drag,
    { ...drag, fromRef: label, toRef: ref },
    { ...drag, toRef: "e2", toWindowId: 8, toSnapshotId: "dest" },
    { ...drag, toWindowId: 8 },
    { type: "drag", fromX: 0, fromY: 1, toRef: ref, toSnapshotId: "dest" },
    { type: "drag", fromRef: label, toX: 3, toY: 4 },
  ];
  const pinned = { type: "wait", condition: { kind: "window_present", snapshotId: "s" } };
  for (const input of [
    { windowId: 7, actions },
    { pid: 42, actions },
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

nodeTest("within scopes AX refs and waits independently of the control match mode", () => {
  const within = { role: "AXRow", text: "Staging" };
  const ref = { text: "Edit", matchMode: "prefix", within };
  const condition = { kind: "element_enabled", ...ref };
  const branch = {
    kind: "element_absent",
    ref: "e3",
    within: { ...within, matchMode: "contains" },
  };
  const composite = { kind: "anyOf", conditions: [condition, branch] };
  for (const input of [
    { windowId: 7, condition },
    { scope: "menus", pid: 42, condition },
    { snapshotId: "s", condition: composite },
  ]) {
    assert.deepEqual(validatedInput("macuse_wait", input), input);
  }
  assert.throws(
    () => validatedInput("macuse_wait", { snapshotId: "s", condition: { ...condition, ref } }),
    /expected string/u,
  );
  const actions = [
    { type: "wait", condition: composite },
    { type: "press", ref },
    { type: "click", ref: { role: "AXButton", within: { ...within, role: "AXGroup" } } },
  ];
  const input = { snapshotId: "s", actions };
  assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
});

nodeTest("invalid scopes refuse standalone waits and whole batches before dispatch", async () => {
  const { session, calls } = fixture({});
  const within = { role: "AXRow", text: "Staging" };
  const leaf = { kind: "element_present", text: "Edit" };
  const conditions = [leaf, { kind: "window_present" }];
  const invalid = [
    null,
    {},
    { role: "AXRow" },
    { text: "Staging" },
    { ...within, role: "" },
    { ...within, text: "" },
    { ...within, matchMode: "regex" },
    { ...within, index: 0 },
    { ...within, within },
  ];
  const badConditions = [
    ...invalid.map((scope) => ({ ...leaf, within: scope })),
    { kind: "window_present", within },
    { kind: "ui_changed", within },
    { kind: "anyOf", conditions, within },
    { kind: "anyOf", conditions: [leaf, { ...leaf, within: { role: "AXRow" } }] },
    { kind: "anyOf", conditions: [leaf, { kind: "window_absent", within }] },
  ];
  for (const condition of badConditions) {
    const result = await session.callTool("macuse_wait", { windowId: 7, condition });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(condition));
  }
  for (const step of [
    ...badConditions.map((condition) => ({ type: "wait", condition })),
    ...invalid.map((scope) => ({ type: "press", ref: { text: "Edit", within: scope } })),
    { type: "click", ref: { ocr: "Edit", within } },
    { type: "click", ref: { text: "Edit", within }, x: 10 },
    { type: "hover", ref: { text: "Edit", within }, y: 10 },
    { type: "press", ref: { within } },
  ]) {
    const result = await session.callTool("macuse_act", {
      snapshotId: "s",
      actions: [press, step],
    });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
  }
  assert.deepEqual(calls, []);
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
    { ...drag, fromY: 0 },
    { ...drag, toX: 0 },
    { ...drag, toY: 0 },
    { ...drag, toRef: { ocr: "Drop", sameColumnAs: "" } },
    { ...drag, fromRef: { ...fromRef, within: { role: "AXRow", text: "Staging" } } },
    { ...drag, fromRef: { role: "AXRow", matchMode: "contains" } },
    { ...drag, toRef: {} },
    { ...drag, toSnapshotId: "" },
    { ...drag, toRef: "e2" },
    { ...drag, fromRef: "e2", toSnapshotId: "dest" },
    { type: "drag", fromRef, toX: 0 },
    { type: "drag", toRef },
  ]) {
    const result = await session.callTool("macuse_act", { windowId: 7, actions: [first, step] });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
    assert.match(result.structuredContent.error?.message ?? "", /actions(?:\/1|\[1\])/u);
  }
  const open = { type: "open_url", windowId: 7, url: "https://example.com" };
  for (const step of [drag, { type: "drag", fromX: 1, fromY: 2, toRef, toWindowId: 8 }]) {
    for (const target of [{}, { displayId: 1 }, { snapshotId: "" }]) {
      const actions = [first, step, open];
      const result = await session.callTool("macuse_act", { ...target, actions });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
      assert.match(result.structuredContent.error?.message ?? "", /windowId/u);
    }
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
      { windowId: 7, snapshotId: "source", actions: [drag] },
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
  const wait = fixture({ matched: true, observation });
  const standalone = assertStructured(
    await wait.session.callTool("macuse_wait", { windowId: 7, condition }),
  );
  assert.deepEqual(standalone["observation"], observation);
  assert.deepEqual(wait.calls, [{ method: "wait", params: { windowId: 7, condition } }]);
  const actSpec = toolByName.get("macuse_act");
  const waitSpec = toolByName.get("macuse_wait");
  assert.ok(actSpec && waitSpec);
  const validate = validator.getValidator(actSpec.outputSchema);
  const invalid = { ocrMatchCount: -1 };
  for (const step of [{ fromOcrMatch: {} }, { toOcrMatch: {} }, { observation: invalid }]) {
    assert.equal(validate({ ...result, steps: [step] }).valid, false);
  }
  const validateWait = validator.getValidator(waitSpec.outputSchema);
  assert.equal(validateWait({ ...standalone, observation: invalid }).valid, false);
});

nodeTest("OCR waits share window pins and preserve anyOf order", () => {
  const present = { kind: "ocr_present", text: "Card", sameRowAs: "Staging", matchMode: "prefix" };
  const absent = { kind: "ocr_absent", text: "Drop", sameColumnAs: "Ready", matchMode: "contains" };
  const element = { kind: "element_present", text: "Done" };
  const composite = { kind: "anyOf", conditions: [present, element, absent] };
  const pinned = { kind: "anyOf", conditions: [{ ...element, snapshotId: "s" }, present] };
  for (const input of [
    { app: "Fixture", condition: present },
    { pid: 42, condition: absent },
    { windowId: 7, condition: composite },
    { snapshotId: "s", condition: composite, includeAx: true, ocr: true },
    { condition: pinned },
  ]) {
    assert.deepEqual(validatedInput("macuse_wait", input), input);
  }
  const actions = [pinned, composite, absent].map((condition) => ({ type: "wait", condition }));
  assert.deepEqual(validatedInput("macuse_act", { actions }), { actions, allowFocus: false });
});

nodeTest("OCR waits require a window and reject mixed AX and visual filters", async () => {
  const { session, calls } = fixture({});
  const valid = { kind: "ocr_absent", text: "Drop" };
  const element = { kind: "element_present", text: "Done" };
  const composite = { kind: "anyOf", conditions: [element, valid] };
  const invalid = [
    { kind: "ocr_present" },
    { ...valid, text: "" },
    { ...valid, matchMode: "regex" },
    { ...valid, sameRowAs: "" },
    { ...valid, sameColumnAs: "" },
    { ...valid, role: "AXButton" },
    { ...valid, title: "Drop" },
    { ...valid, value: false },
    { ...valid, within: { role: "AXGroup", text: "Queue" } },
    { ...valid, childRole: "AXSheet" },
    { ...valid, snapshotId: "s" },
    { ...valid, ref: "e1" },
    { ...element, sameColumnAs: "Ready" },
    { kind: "window_present", sameRowAs: "Ready" },
  ];
  const first = { type: "app_activate", app: "Fixture" };
  for (const condition of [
    ...invalid,
    ...invalid.map((leaf) => ({ kind: "anyOf", conditions: [element, leaf] })),
    { ...composite, sameRowAs: "Queue" },
    { ...composite, sameColumnAs: "Ready" },
  ]) {
    const wait = await session.callTool("macuse_wait", { windowId: 7, condition });
    const actions = [first, { type: "wait", condition }];
    const batch = await session.callTool("macuse_act", { windowId: 7, actions });
    for (const result of [wait, batch]) {
      assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(condition));
    }
  }
  for (const condition of [valid, composite]) {
    for (const scope of ["dock", "menus", "notifications", "extras", "window"]) {
      const result = await session.callTool("macuse_wait", { scope, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched", scope);
    }
    const actions = [first, { type: "wait", condition }];
    const batch = await session.callTool("macuse_act", { displayId: 1, actions });
    assert.equal(batch.structuredContent.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest("macuse_act defaults to background and never retries focus_required", async () => {
  const action = { type: "window_focus" };
  const error = { code: "focus_required", message: "window_focus requires allowFocus." };
  for (const options of [{}, { allowFocus: false }]) {
    const { session, calls } = fixture({ isError: true, error, dispatched: false });
    const result = await session.callTool("macuse_act", { windowId: 7, action, ...options });
    assert.equal(assertStructured(result).error?.["code"], "focus_required");
    assert.deepEqual(calls, [
      { method: "act", params: { ...actionDefaults, windowId: 7, actions: [action] } },
    ]);
  }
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
      { action: { type: "navigate_url", url }, windowId: 7, observeAfter: true },
      { action: { type: "navigate_url", url, newTab: true }, snapshotId: "pinned" },
      { action: { type: "open_url", url, windowId: 7 }, observeAfter: true },
      { action: { type: "open_url", url, windowId: 7, newTab: false } },
      { action: { type: "open_url", url }, windowId: 7, observeAfter: true },
      { action: { type: "window_close" }, windowId: 7 },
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

nodeTest(
  "act forwards set_selected_range, select_rows (including empty clear), and set_disclosing",
  async () => {
    const { session, calls } = fixture({ steps: [{ status: "ok" }] });
    const actions = [
      { type: "set_selected_range", ref: "e4", location: 6, length: 2 },
      { type: "select_rows", ref: "e10", rowRefs: ["e11", "e12"] },
      { type: "select_rows", ref: "e10", rowRefs: [] },
      { type: "set_disclosing", ref: "e11", disclosing: true },
      { type: "set_disclosing", ref: "e11", disclosing: false },
    ];
    const result = await session.callTool("macuse_act", {
      windowId: 7,
      snapshotId: "snap-1",
      actions,
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(calls, [
      {
        method: "act",
        params: {
          windowId: 7,
          snapshotId: "snap-1",
          ...actionDefaults,
          actions,
        },
      },
    ]);
  },
);

nodeTest(
  "row reads preserve all cells and selection accepts live, mixed and empty lists",
  async () => {
    const ref = { role: "AXTable", within: { role: "AXGroup", text: "Deployments" } };
    const read = { type: "read_rows", ref, start: 1, count: 2 };
    const rows = [
      { index: 1, cells: ["Staging", "🦉".repeat(3000)], selected: false },
      { index: 2, cells: ["Production", ""], columnIndices: [0, 3] },
    ];
    const steps = [
      { type: "read_rows", rows, rowCount: 25, columns: ["Name", "Notes"], dispatched: false },
    ];
    const { session, calls } = fixture({ steps, dispatched: false });
    const result = assertStructured(
      await session.callTool("macuse_act", { windowId: 7, action: read }),
    );
    assert.equal(result.dispatched, false);
    assert.deepEqual(result.steps, steps);
    assert.deepEqual(calls, [
      { method: "act", params: { ...actionDefaults, windowId: 7, actions: [read] } },
    ]);

    const select = {
      type: "select_rows",
      ref,
      rowRefs: [{ text: "Staging" }, { text: "Prod", matchMode: "prefix" }],
    };
    for (const input of [
      {
        pid: 42,
        actions: [{ type: "read_rows" }, { type: "select_rows", rowRefs: select.rowRefs }],
      },
      { snapshotId: "s", actions: [{ type: "select_rows", rowRefs: ["e1"] }] },
      { windowId: 7, actions: [select, { ...select, rowRefs: [] }] },
      {
        snapshotId: "s",
        actions: [
          { type: "read_rows", ref: "e1" },
          { ...select, rowRefs: ["e2", { text: "aging", matchMode: "contains" }] },
          { ...select, ref: "e1" },
        ],
      },
    ]) {
      assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
    }
  },
);

nodeTest(
  "row selection forwards positions, checked labels and snapshot refs in request order",
  async () => {
    const { session, calls } = fixture({ dispatched: true });
    const spec = toolByName.get("macuse_act");
    assert.ok(spec);
    const validate = validator.getValidator(spec.inputSchema);
    const rowRefs = [{ index: 7, text: "Staging" }, { index: 0 }];
    for (const input of [
      { pid: 42, actions: [{ type: "select_rows", rowRefs }] },
      {
        snapshotId: "s",
        actions: [
          {
            type: "select_rows",
            ref: "e1",
            rowRefs: [
              "e4",
              ...rowRefs,
              { text: "Prod" },
              { index: 3, text: "Dev", matchMode: "prefix" },
            ],
          },
        ],
      },
    ]) {
      assert.equal(validate(input).valid, true);
      const result = await session.callTool("macuse_act", input);
      assert.equal(result.isError, false);
      assert.deepEqual(calls.at(-1), { method: "act", params: { ...actionDefaults, ...input } });
    }
  },
);

nodeTest("table queries preserve source positions, column order and cell guards", async () => {
  const spec = toolByName.get("macuse_act");
  assert.ok(spec);
  const validate = validator.getValidator(spec.inputSchema);
  const { session, calls } = fixture({});
  const where = [
    { column: "Name", text: "Prod", matchMode: "prefix" },
    { column: 0, text: "West" },
    { column: "1", text: "Live", matchMode: "contains" },
    { column: "Owner", text: "" },
    { column: 2, text: "", matchMode: "exact" },
  ];
  const actions = [
    ...["all", "selected", "visible"].map((rowScope) => ({
      type: "read_rows",
      rowScope,
      start: 20,
      count: 10,
      columns: ["1", 1, "Name", 0],
      where,
    })),
    { type: "select_rows", rowRefs: [{ where }, { index: 23, where }] },
  ];
  const input = { windowId: 7, actions };
  const expected = structuredClone(input);
  assert.equal(validate(input).valid, true);
  const result = await session.callTool("macuse_act", input);
  assert.equal(result.isError, false);
  assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...expected } }]);
});

nodeTest("invalid column queries refuse the whole batch before dispatch", async () => {
  const { session, calls } = fixture({});
  const cell = { column: 0, text: "Staging" };
  const invalidColumns = ["", -1, 1.5, null, false, {}];
  const invalidFilters = [
    [],
    cell,
    [cell, { text: "Dev" }],
    [{ column: 0 }],
    [{ ...cell, text: "", matchMode: "prefix" }],
    [{ ...cell, text: "", matchMode: "contains" }],
    [{ ...cell, matchMode: "regex" }],
    ...invalidColumns.map((column) => [{ column, text: cell.text }]),
  ];
  for (const step of [
    { type: "read_rows", rowScope: "filtered" },
    ...[[], "Name", ...invalidColumns.map((column) => ["Name", column])].map((columns) => ({
      type: "read_rows",
      columns,
    })),
    ...invalidFilters.flatMap((where) => [
      { type: "read_rows", where },
      { type: "select_rows", rowRefs: [{ index: 0, where }] },
    ]),
    ...[{ text: "Dev" }, { matchMode: "exact" }, { index: 1.5 }].map((row) => ({
      type: "select_rows",
      rowRefs: [{ ...row, where: [cell] }],
    })),
  ]) {
    const result = await session.callTool("macuse_act", {
      snapshotId: "s",
      actions: [press, step],
    });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "invalid table reads and row selectors refuse the batch before the first mutation",
  async () => {
    const { session, calls } = fixture({});
    const ref = { role: "AXTable" };
    const read = { type: "read_rows", ref };
    const select = { type: "select_rows", ref, rowRefs: [{ text: "Staging" }] };
    for (const step of [
      { ...read, ref: null },
      { type: "select_rows" },
      { ...read, ref: "" },
      { ...read, ref: { ocr: "Users" } },
      { ...read, start: -1 },
      { ...read, start: 1.5 },
      { ...read, count: 0 },
      { ...read, count: 1.5 },
      { ...select, ref: {} },
      { ...select, ref: { ocr: "Users" } },
      ...[
        null,
        {},
        { index: -1 },
        { index: 1.5 },
        { index: "0" },
        { index: 0, matchMode: "exact" },
        { index: 0, text: "" },
        { index: 0, text: "Staging", matchMode: "regex" },
        { index: -1, text: "Staging" },
        { role: "AXRow" },
        { text: "" },
        { text: "A", role: "AXRow" },
        { text: "A", matchMode: "regex" },
      ].map((row) => ({ type: "select_rows", ref: "e1", rowRefs: ["e2", row] })),
    ]) {
      const result = await session.callTool("macuse_act", {
        snapshotId: "s",
        actions: [press, step],
      });
      assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
    }
    const first = { type: "press", ref: { text: "Save" } };
    for (const step of [
      { ...read, ref: "e1" },
      { ...select, ref: "e1" },
      { type: "select_rows", rowRefs: ["e2"] },
      { type: "select_rows", rowRefs: [{ index: 0 }, "e2"] },
      { ...select, rowRefs: [...select.rowRefs, "e2"] },
    ]) {
      const result = await session.callTool("macuse_act", { windowId: 7, actions: [first, step] });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
      assert.match(result.structuredContent.error?.message ?? "", /snapshotId/u);
    }
    for (const step of [{ type: "read_rows" }, { type: "select_rows", rowRefs: [] }]) {
      const actions = [{ type: "app_activate", app: "Fixture" }, step];
      const result = await session.callTool("macuse_act", { displayId: 1, actions });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
      assert.match(result.structuredContent.error?.message ?? "", /windowId/u);
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "invalid set_selected_range, select_rows, and set_disclosing payloads refuse before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const badAction of [
      { type: "set_selected_range", ref: "", location: 0, length: 1 },
      { type: "set_selected_range", ref: "e4", location: -1, length: 1 },
      { type: "set_selected_range", ref: "e4", location: 0, length: -2 },
      { type: "set_selected_range", ref: "e4", location: 0.5, length: 1 },
      { type: "set_selected_range", ref: "e4", location: 0 },
      { type: "select_rows", ref: "", rowRefs: ["e11"] },
      { type: "select_rows", ref: "e10" },
      { type: "select_rows", ref: "e10", rowRefs: [""] },
      { type: "select_rows", ref: "e10", rowRefs: "e11" },
      { type: "set_disclosing", ref: "", disclosing: true },
      { type: "set_disclosing", ref: "e11" },
      { type: "set_disclosing", ref: "e11", disclosing: "true" },
    ]) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        snapshotId: "snap-1",
        action: badAction,
      });
      assert.equal(result.isError, true, JSON.stringify(badAction));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("read_value and set_checked preserve scalar values and explicit false", async () => {
  const ref = { role: "AXCheckBox", text: "Alerts", within: { role: "AXGroup", text: "Mail" } };
  const actions = [
    { type: "read_value", ref: "e1" },
    { type: "read_value", ref: "e2" },
    { type: "set_checked", ref, checked: false },
    { type: "read_value", ref },
    { type: "set_checked", ref: "e3", checked: true },
  ];
  const steps = [
    { type: "read_value", value: "", dispatched: false },
    { type: "read_value", value: 0, dispatched: false },
    { type: "set_checked", checked: false, verified: true, dispatched: false },
    { type: "read_value", value: false, dispatched: false },
    { type: "set_checked", checked: true, verified: true, dispatched: true },
  ];
  const { session, calls } = fixture({ steps, dispatched: true });
  const input = { snapshotId: "s", actions };
  const result = assertStructured(await session.callTool("macuse_act", input));
  assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...input } }]);
  assert.deepEqual(result.steps, steps);
  const spec = toolByName.get("macuse_act");
  assert.ok(spec);
  const validate = validator.getValidator(spec.outputSchema);
  assert.equal(validate({ ...result, steps: [{ type: "read_value", value: {} }] }).valid, false);
});

nodeTest("invalid read_value and set_checked steps stop the batch before dispatch", async () => {
  const { session, calls } = fixture({});
  const read = { type: "read_value" };
  const set = { type: "set_checked", checked: false };
  for (const step of [
    read,
    set,
    { ...read, ref: "" },
    { ...read, ref: { ocr: "Alerts" } },
    { ...set, ref: {} },
    { ...set, ref: { ocr: "Alerts" } },
    { ...read, ref: "e1", checked: true },
    { type: "set_checked", ref: "e1" },
    ...[0, "false", null, undefined].map((checked) => ({ type: set.type, ref: "e1", checked })),
  ]) {
    const result = await session.callTool("macuse_act", {
      snapshotId: "s",
      actions: [press, step],
    });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
  }
  for (const step of [read, set]) {
    assert.throws(
      () => validatedInput("macuse_act", { windowId: 7, action: { ...step, ref: "e1" } }),
      /snapshotId/u,
    );
    assert.throws(
      () => validatedInput("macuse_act", { action: { ...step, ref: { text: "Alerts" } } }),
      /windowId/u,
    );
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "set_value schema exposes optional verify modes and preserves readback evidence",
  async () => {
    const setValueBranch = actionBranch("set_value");
    assert.deepEqual(setValueBranch.required, ["type", "ref", "value"]);
    assert.deepEqual(setValueBranch.properties["value"], {
      type: ["string", "number", "boolean"],
    });
    assert.deepEqual(setValueBranch.properties["verify"], {
      type: "string",
      enum: ["exact", "normalized", "changed", "none"],
      default: "exact",
    });

    const validActions = [
      { type: "set_value", ref: "e4", value: "hello" },
      { type: "set_value", ref: "e4", value: "hello", verify: "exact" },
      { type: "set_value", ref: "e4", value: "hello", verify: "normalized" },
      { type: "set_value", ref: "e4", value: "100", verify: "changed" },
      { type: "set_value", ref: "e4", value: "secret", verify: "none" },
      { type: "set_value", ref: "e4", value: 42 },
      { type: "set_value", ref: "e4", value: false },
    ];
    const { session, calls } = fixture({
      steps: [
        {
          type: "set_value",
          status: "ok",
          dispatched: true,
          verified: true,
          readbackMatched: "normalized",
          actualValue: "\uFEFFhello",
        },
      ],
    });
    for (const action of validActions) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        snapshotId: "snap-1",
        action,
      });
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(
      calls.map((call) => call.params["actions"]),
      validActions.map((action) => [action]),
    );

    for (const badValue of [null, { nested: true }, [1], Number.POSITIVE_INFINITY]) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        snapshotId: "snap-1",
        action: { type: "set_value", ref: "e4", value: badValue },
      });
      assert.equal(result.isError, true, JSON.stringify(badValue));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
      assert.match(JSON.stringify(result.content), /value/u);
    }
    assert.equal(calls.length, validActions.length);

    for (const badVerify of ["fuzzy", "", 1, true]) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        snapshotId: "snap-1",
        action: { type: "set_value", ref: "e4", value: "hello", verify: badVerify },
      });
      assert.equal(result.isError, true, JSON.stringify(badVerify));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }

    const failure = fixture({
      isError: true,
      dispatched: true,
      completedCount: 0,
      totalCount: 1,
      summary: 'AX value readback differed: actual "$100"',
      error: {
        code: "verification_failed",
        message: 'AX value readback differed: actual "$100"',
        details: { dispatched: true, verify: "exact", actual: "$100" },
      },
      steps: [
        {
          type: "set_value",
          status: "failed",
          dispatched: true,
          error: {
            code: "verification_failed",
            message: 'AX value readback differed: actual "$100"',
            details: { dispatched: true, verify: "exact", actual: "$100" },
          },
        },
      ],
    });
    const failed = await failure.session.callTool("macuse_act", {
      windowId: 7,
      snapshotId: "snap-1",
      action: { type: "set_value", ref: "e4", value: "100" },
    });
    assert.equal(failed.isError, true);
    assert.equal(failed.details.macuse["dispatched"], true);
    assert.deepEqual(failed.details.macuse["error"], {
      code: "verification_failed",
      message: 'AX value readback differed: actual "$100"',
      details: { dispatched: true, verify: "exact", actual: "$100" },
    });
    assert.ok(
      failed.content.some(
        (block) =>
          block.type === "text" && block.text.includes('AX value readback differed: actual "$100"'),
      ),
    );
  },
);

nodeTest("pointer action validation requires either ref or both finite coordinates", async () => {
  const { session, calls } = fixture({});
  for (const type of ["click", "hover", "mouse_down", "mouse_up", "scroll"]) {
    const extra = type === "scroll" ? { direction: "down" } : {};
    for (const invalid of [
      { type, ...extra },
      { type, ...extra, x: 1 },
      { type, ...extra, y: 2 },
      { type, ...extra, x: Number.NaN, y: 2 },
      { type, ...extra, x: 1, y: Number.POSITIVE_INFINITY },
      { type, ...extra, ref: "e1", x: 1, y: 2 },
      { type, ...extra, ref: "e1", x: 1 },
      { type, ...extra, ref: { text: "OK" }, x: 1, y: 2 },
    ]) {
      const result = assertStructured(
        await session.callTool("macuse_act", { snapshotId: "s", action: invalid }),
      );
      assert.equal(result.outcome, "not_dispatched", JSON.stringify(invalid));
      assert.equal(result.dispatched, false, JSON.stringify(invalid));
    }
    assert.equal(
      validatedInput("macuse_act", { snapshotId: "s", action: { type, ...extra, ref: "e1" } })[
        "allowFocus"
      ],
      false,
    );
    assert.equal(
      validatedInput("macuse_act", { snapshotId: "s", action: { type, ...extra, x: 1, y: 2 } })[
        "allowFocus"
      ],
      false,
    );
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "pointer actions report one ref and coordinates conflict for AX and OCR refs",
  async () => {
    const { session, calls } = fixture({});
    for (const ref of [
      "e2",
      { text: "OK", within: { role: "AXGroup", text: "Window" } },
      { ocr: "OK" },
    ]) {
      const result = await session.callTool("macuse_act", {
        snapshotId: "s",
        action: { type: "click", x: 1, y: 2, ref },
      });
      assert.equal(
        assertStructured(result).error?.message,
        "action: pass either ref or x and y, not both.",
      );
    }
    assert.deepEqual(calls, []);
  },
);
