import assert from "node:assert/strict";
import nodeTest from "node:test";
import { hash } from "node:crypto";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { isObject, isPlainObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeClient, NativeRpcError } from "../../lib/native-client.mjs";
import { MAX_TIMEOUT_MS, requestBudget } from "../../lib/request-budget.mjs";
import {
  isReadAction,
  isReadNativeAction,
  isReadPageStep,
  READ_METHODS,
  READ_NATIVE_ACTIONS,
  requestAccess,
  RequestQueue,
  sessionRequestAccess,
} from "../../lib/request-queue.mjs";
import { isJsonObject, validatedInput, ValidatorRegistry } from "../../lib/session-validation.mjs";
import {
  observeOptionProperties as sharedObserveOptions,
  primaryTools as allPrimaryTools,
  recordingTools as allRecordingTools,
  toolByName,
  tools as allTools,
} from "../../lib/tools.mjs";
import { screenshotData } from "./native-stream-fixture.mjs";

const validator = new AjvJsonSchemaValidator();
/** @param {Awaited<ReturnType<MacuseSession["callTool"]>>} result */
function assertStructured(result) {
  const structured = result.structuredContent;
  const spec = toolByName.get(structured.tool);
  assert.ok(spec);
  const { valid, errorMessage } = validator.getValidator(spec.outputSchema)(structured);
  assert.ok(valid, errorMessage);
  assert.equal(structured.isError, result.isError);
  return structured;
}

/** @param {unknown} reply @param {string} [cwd] */
function fixture(reply, cwd) {
  /** @type {{method:string,params:Record<string,unknown>}[]} */ const calls = [];
  /** @type {import('../../lib/macuse-session.mjs').SessionNativeClient} */
  const nativeClient = {
    async call(method, params) {
      calls.push({ method, params });
      if (reply instanceof Error) {
        throw reply;
      }
      return reply;
    },
    async reset(params = {}) {
      calls.push({ method: "reset", params });
      return { cleared: 2 };
    },
    async stop() {
      calls.push({ method: "stop", params: {} });
    },
    status: () => ({ running: false, activeRequests: 0 }),
  };
  return { session: new MacuseSession({ nativeClient, cwd }), calls, nativeClient };
}
const actionDefaults = { allowFocus: false, cwd: process.cwd() };
const press = { type: "press", ref: "e2" };
const pressRequest = { snapshotId: "s", action: press };

/** @param {string} type */
function actionBranch(type) {
  const action = toolByName.get("macuse_act")?.inputSchema.properties.action;
  assert.ok(isObject(action) && Array.isArray(action.oneOf));
  const branch = action.oneOf.find((entry) => {
    const props = isObject(entry) ? entry.properties : undefined;
    const typeProp = isObject(props) ? props.type : undefined;
    return isObject(typeProp) && typeProp.const === type;
  });
  assert.ok(isObject(branch) && isObject(branch.properties));
  return { required: branch.required, properties: branch.properties };
}

nodeTest("strict input validation agrees with the MCP validator on the published schemas", () => {
  const setValue = { type: "set_value", ref: "e2", value: null };
  const condition = { kind: "window_present" };
  for (const [tool, inputs] of /** @type {const} */ ([
    ["macuse_list", [{ includeApps: false }, { includeApps: "false" }]],
    [
      "macuse_observe",
      [
        { pid: 7, maxDepth: 120 },
        { pid: 7, maxDepth: 121 },
        { pid: "7" },
        { app: "Fixture", windowTitle: "Report", windowTitleMatchMode: "exact" },
        { app: "Fixture", windowTitle: "" },
      ],
    ],
    [
      "macuse_act",
      [
        { snapshotId: "s", action: setValue, allowFocus: undefined },
        { snapshotId: "s", action: { ...setValue, value: undefined } },
        { snapshotId: "s", actions: [press, { type: "click", x: 0.5, y: 0 }] },
        { snapshotId: "s", actions: [press, { type: "click", x: "0.5", y: 0 }] },
        { windowId: 7, actions: [{ type: "press", ref: { text: "Save" } }] },
        { windowId: 7, actions: [{ type: "press", ref: { text: "Save", matchMode: "regex" } }] },
        { windowId: 7, action: { type: "click", ref: { ocr: "Continue" } } },
        { windowId: 7, actions: [{ type: "hover", ref: { ocr: "Go", matchMode: "prefix" } }] },
        { windowId: 7, action: { type: "click", ref: { ocr: "Go", text: "Go" } } },
        {
          windowId: 7,
          action: {
            type: "drag",
            fromRef: { ocr: "Card", sameRowAs: "Staging" },
            toRef: { text: "Drop" },
          },
        },
        {
          pid: 7,
          action: { type: "drag", fromX: 0, fromY: 1, toRef: { ocr: "Go", sameRowAs: "" } },
        },
        { windowId: 7, action: { type: "press", ref: { ocr: "Continue" } } },
        { windowId: 7, action: { type: "read_text", ref: { role: "AXTextArea" } } },
        { windowId: 7, action: { type: "read_text", ref: { ocr: "Continue" } } },
        { windowId: 7, action: { type: "read_rows", ref: { role: "AXTable" }, start: 0 } },
        { windowId: 7, action: { type: "read_rows", ref: { role: "AXTable" }, count: 0 } },
        {
          snapshotId: "s",
          action: { type: "select_rows", ref: "e1", rowRefs: ["e2", { text: "A" }] },
        },
        {
          snapshotId: "s",
          action: { type: "select_rows", ref: "e1", rowRefs: [{ role: "AXRow" }] },
        },
        { windowId: 7, action: { type: "wait", condition, intervalMs: 50 } },
        { windowId: 7, action: { type: "wait", condition, intervalMs: 49 } },
        { windowId: 7, action: { type: "wait", condition, timeoutMs: 0 } },
        { windowId: 7, action: { type: "wait", condition, screenshot: true } },
        {
          windowId: 7,
          action: { type: "replace_text", ref: { role: "AXTextArea" }, oldText: "🦊", newText: "" },
        },
        {
          windowId: 7,
          action: { type: "replace_text", ref: { role: "AXTextArea" }, oldText: "", newText: "!" },
        },
        { action: { type: "clipboard_write", items: [{}] } },
        { ...pressRequest, observeOptions: { screenshot: true } },
      ],
    ],
    [
      "macuse_wait",
      [
        { condition },
        { condition, intervalMs: 50.5 },
        { condition: {} },
        { pid: 7, condition: { kind: "ocr_present", text: "Card", sameColumnAs: "Queue" } },
        { pid: 7, condition: { kind: "ocr_absent", text: "Card", sameColumnAs: 3 } },
      ],
    ],
    ["macuse_reset", [{ restart: false }, { restart: null }]],
    ["macuse_record_start", [{ maxDurationSec: 86_400 }, { maxDurationSec: 86_401 }]],
    ["macuse_record_status", [{}, { extra: true }]],
    ["macuse_record_stop", [{}, { extra: true }]],
  ])) {
    const spec = toolByName.get(tool);
    assert.ok(spec);
    const oracle = validator.getValidator(spec.inputSchema);
    for (const input of inputs) {
      const validate = () => validatedInput(tool, input);
      if (oracle(input).valid) {
        assert.doesNotThrow(validate);
      } else {
        assert.throws(validate, Error, `${tool}: ${JSON.stringify(input)}`);
      }
    }
  }
});

nodeTest("list search accepts nonempty queries and requires one for matchMode", () => {
  const search = { query: "Notes", pid: 7, includeBrowserTabs: true };
  assert.deepEqual(validatedInput("macuse_list", search), search);
  for (const matchMode of ["contains", "exact", "prefix"]) {
    const input = { ...search, matchMode };
    assert.deepEqual(validatedInput("macuse_list", input), input);
  }
  assert.throws(() => validatedInput("macuse_list", { query: "" }), /query/u);
  assert.throws(
    () => validatedInput("macuse_list", { ...search, matchMode: "regex" }),
    /matchMode/u,
  );
  assert.throws(() => validatedInput("macuse_list", { matchMode: "exact" }), /requires query/u);
});

nodeTest("window_tile keeps the destination display separate from the window target", () => {
  const { displayId } = actionBranch("window_tile").properties;
  assert.ok(isObject(displayId));
  assert.equal(displayId.type, "number", "Pi truncates fractional integer inputs");
  const tile = { type: "window_tile", position: "top_left", displayId: 4_000_000_000 };
  const centered = { type: "window_tile", position: "center" };
  const actions = [tile, centered];
  assert.deepEqual(validatedInput("macuse_act", { windowId: 7, actions }).actions, actions);
  assert.deepEqual(validatedInput("macuse_act", { snapshotId: "s", action: tile }).actions, [tile]);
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
  "action errors name the offending field and its path without unrelated alternatives",
  async () => {
    const { session, calls } = fixture({});
    for (const [input, expected] of /** @type {const} */ ([
      [{ snapshotId: "s", action: { ...press, button: "left" } }, "/action/button: unknown field"],
      [
        { snapshotId: "s", actions: [press, { type: "type", txet: "hello" }] },
        "/actions/1/text: missing; /actions/1/txet: unknown field",
      ],
      [
        { snapshotId: "s", actions: [press, { type: "clik" }] },
        "/actions/1/type: expected an action type from the macuse_act schema",
      ],
    ])) {
      const result = assertStructured(await session.callTool("macuse_act", input));
      assert.equal(result.outcome, "not_dispatched");
      assert.equal(result.error?.message, `macuse_act: ${expected}`);
    }
    assert.deepEqual(calls, []);
  },
);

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
      assert.equal(result.userFocusChanged, false);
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
    assert.deepEqual(validatedInput("macuse_act", { snapshotId: "s", action }).actions, [action]);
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
  assert.deepEqual(standalone.observation, observation);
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

nodeTest("validation snapshots nested input before a queued call can be changed", async () => {
  const { session, calls } = fixture({});
  const input = { condition: { kind: "window_title", text: "Original" } };
  const barrier = session.reset();
  const pending = session.callTool("macuse_wait", input);
  assert.equal(calls.length, 1);
  input.condition.text = "";
  await barrier;
  assert.equal((await pending).isError, false);
  assert.deepEqual(calls[1]?.params.condition, { kind: "window_title", text: "Original" });
});

nodeTest("reads overlap, then an exclusive action fences all later reads", async () => {
  const { session, nativeClient } = fixture({});
  const list = Promise.withResolvers();
  const observe = Promise.withResolvers();
  const act = Promise.withResolvers();
  /** @type {string[]} */
  const started = [];
  nativeClient.call = (method) => {
    started.push(method);
    if (method === "act") {
      return act.promise;
    }
    return method === "observe" ? observe.promise : list.promise;
  };
  const first = session.callTool("macuse_list");
  const second = session.callTool("macuse_observe", { windowId: 7 });
  const mutation = session.callTool("macuse_act", pressRequest);
  const last = session.callTool("macuse_list");
  await nextTurn();
  assert.deepEqual(started, ["list", "observe"]);
  observe.resolve({});
  await second;
  assert.deepEqual(started, ["list", "observe"]);
  list.resolve({});
  await first;
  assert.deepEqual(started, ["list", "observe", "act"]);
  act.resolve({});
  await mutation;
  assert.equal((await last).isError, false);
  assert.deepEqual(started, ["list", "observe", "act", "list"]);
});

nodeTest("read actions overlap until a mixed batch queues, then resume on abort", async () => {
  const gate = Promise.withResolvers();
  const { session, calls } = fixture(gate.promise);
  const read = { type: "read_text", ref: "e2" };
  const batch = [{ type: "read_rows" }, read];
  const first = session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "window_present" },
  });
  const second = session.callTool("macuse_act", { snapshotId: "s", actions: batch });
  const list = session.callTool("macuse_list");
  const controller = new AbortController();
  const mixed = session.callTool(
    "macuse_act",
    { snapshotId: "s", actions: [read, press] },
    { signal: controller.signal },
  );
  const last = session.callTool("macuse_act", { snapshotId: "s", action: read });
  read.type = "press";
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["wait", "act", "list"],
  );
  controller.abort();
  const cancelled = await mixed;
  assert.equal(cancelled.structuredContent.outcome, "not_dispatched");
  assert.equal(cancelled.structuredContent.totalCount, 2);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3]?.params.actions, [{ type: "read_text", ref: "e2" }]);
  gate.resolve({});
  for (const result of await Promise.all([first, second, list, last])) {
    assert.equal(result.isError, false);
  }
});

nodeTest("a queued read aborts before the active mutation finishes", async () => {
  const gate = Promise.withResolvers();
  const { session, calls } = fixture(gate.promise);
  const mutation = session.callTool("macuse_act", pressRequest);
  const controller = new AbortController();
  const read = session.callTool("macuse_list", {}, { signal: controller.signal });
  controller.abort();
  const result = await Promise.race([read, nextTurn()]);
  assert.equal(result?.structuredContent.outcome, "not_dispatched");
  assert.equal(result.structuredContent.dispatched, false);
  gate.resolve({});
  assert.equal((await mutation).isError, false);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["act"],
  );
});

nodeTest("macuse_act defaults to background and never retries focus_required", async () => {
  const action = { type: "window_focus" };
  const error = { code: "focus_required", message: "window_focus requires allowFocus." };
  for (const options of [{}, { allowFocus: false }]) {
    const { session, calls } = fixture({ isError: true, error, dispatched: false });
    const result = await session.callTool("macuse_act", { windowId: 7, action, ...options });
    assert.equal(assertStructured(result).error?.code, "focus_required");
    assert.deepEqual(calls, [
      { method: "act", params: { ...actionDefaults, windowId: 7, actions: [action] } },
    ]);
  }
});

nodeTest("new global and window actions dispatch without legacy options", async () => {
  const { session, calls } = fixture({});
  const global = [
    { type: "app_quit", app: "Fixture" },
    { type: "run_applescript", script: "return 1" },
    { type: "run_jxa", script: "1 + 1" },
    { type: "key", key: "a" },
  ];
  const pinned = [
    { type: "hover", x: 1, y: 2 },
    { type: "switch_tab", tabIndex: 2 },
    { type: "window_fullscreen", fullscreen: true },
  ];
  await session.callTool("macuse_act", { actions: global });
  await session.callTool("macuse_act", { windowId: 7, actions: pinned, allowFocus: false });
  assert.deepEqual(calls, [
    { method: "act", params: { ...actionDefaults, actions: global } },
    {
      method: "act",
      params: { ...actionDefaults, windowId: 7, actions: pinned },
    },
  ]);
});

nodeTest(
  "native file, shortcut and clipboard requests use the per-call working directory",
  async () => {
    const { session, calls } = fixture({}, "/unused");
    const cwd = join(process.cwd(), "fixture");
    const options = { cwd: "fixture" };
    await session.callTool(
      "macuse_act",
      {
        actions: [
          { type: "open_file", path: "file" },
          { type: "clipboard_write", items: [{ fileURL: "item" }] },
          { type: "run_shortcut", shortcut: "Fixture", inputPaths: ["in"], outputPath: "out" },
        ],
      },
      options,
    );
    assert.deepEqual(calls[0]?.params, {
      cwd,
      allowFocus: false,
      actions: [
        { type: "open_file", path: join(cwd, "file") },
        { type: "clipboard_write", items: [{ fileURL: join(cwd, "item") }] },
        {
          type: "run_shortcut",
          shortcut: "Fixture",
          inputPaths: [join(cwd, "in")],
          outputPath: join(cwd, "out"),
        },
      ],
    });
    await session.callTool(
      "macuse_observe",
      {
        scope: "clipboard",
        clipboard: { format: "png", outputPath: "export.png" },
        overwrite: false,
      },
      options,
    );
    assert.deepEqual(calls[1]?.params, {
      cwd,
      scope: "clipboard",
      clipboard: { format: "png", outputPath: join(cwd, "export.png") },
      overwrite: false,
    });
  },
);

nodeTest("clipboard types, base64 and inline PNG need no note or output file", async () => {
  for (const [format, clipboardData] of /** @type {const} */ ([
    ["types", ["public.png"]],
    ["base64", screenshotData],
  ])) {
    const { session, calls } = fixture({ clipboardData });
    const result = await session.callTool("macuse_observe", {
      scope: "clipboard",
      clipboard: { format },
    });
    assert.deepEqual(calls[0]?.params.clipboard, { format });
    assert.deepEqual(result.structuredContent.clipboardData, clipboardData);
  }
  const { session } = fixture({ screenshot: { mimeType: "image/png", base64: screenshotData } });
  const result = await session.callTool("macuse_observe", {
    scope: "clipboard",
    clipboard: { format: "png" },
  });
  assert.deepEqual(
    result.content.find((part) => part.type === "image"),
    { type: "image", data: screenshotData, mimeType: "image/png" },
  );
});

nodeTest("text-only OCR returns coordinates without an image", async () => {
  const frame = { x: 5, y: 10, width: 30, height: 20 };
  const ocr = [{ text: "Ready", frame, center: { x: 20, y: 20 }, confidence: 1 }];
  const condition = { kind: "ocr_present", text: "Ready" };
  for (const [tool, input, reply] of /** @type {const} */ ([
    ["macuse_observe", { displayId: 2, cropRect: frame, ocr: "text" }, { ocr }],
    [
      "macuse_wait",
      { windowId: 7, condition, ocr: "text" },
      { matched: true, observation: { ocr, ocrMatchCount: 1 } },
    ],
    [
      "macuse_act",
      { ...pressRequest, observeOptions: { cropRef: "e2" }, ocrAfter: "text" },
      { ocr, observationAfter: { scope: "window" } },
    ],
  ])) {
    const { session, calls } = fixture(reply);
    const result = await session.callTool(tool, input);
    const structured = assertStructured(result);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const params = calls[0]?.params;
    assert.ok(params);
    assert.equal(params[tool === "macuse_act" ? "ocrAfter" : "ocr"], "text");
    assert.equal(params[tool === "macuse_act" ? "screenshotAfter" : "screenshot"], undefined);
    assert.deepEqual(structured.ocr, ocr);
    assert.equal(structured.screenshot, undefined);
    assert.equal(structured.savedImage, null);
    assert.ok(result.content.every((part) => part.type === "text"));
    assert.ok(result.content.some((part) => part.text === "OCR:\nReady @ (20, 20)"));
    if (tool === "macuse_wait") {
      assert.deepEqual(structured.observation, { ocrMatchCount: 1 });
    }
  }
});

nodeTest("text-only OCR respects explicit images and does not turn a crop into one", () => {
  const act = { ...pressRequest, ocrAfter: "text", observeOptions: { cropRect } };
  assert.equal(validatedInput("macuse_act", act).screenshotAfter, undefined);
  for (const options of [
    { screenshotAfter: true },
    { saveImagePath: "after.png" },
    { observeOptions: { annotate: true } },
  ]) {
    const params = validatedInput("macuse_act", { ...act, ...options });
    assert.equal(params.ocrAfter, "text");
    assert.equal(params.screenshotAfter, true);
  }
  for (const [tool, target] of /** @type {const} */ ([
    ["macuse_observe", { windowId: 7 }],
    ["macuse_wait", { windowId: 7, condition: { kind: "window_present" } }],
  ])) {
    for (const options of [{ screenshot: true }, { saveImagePath: "image.png" }]) {
      const params = validatedInput(tool, { ...target, ocr: "text", ...options });
      assert.equal(params.ocr, "text");
      assert.equal(params.screenshot, true);
    }
  }
});

nodeTest("OCR, AX and screenshot data occur only once per output channel", async () => {
  const ocr = [{ text: "unique-ocr" }];
  const elements = [{ ref: "e1", title: "unique-element" }];
  const screenshot = { mimeType: "image/png", base64: screenshotData, ocr };
  const observationAfter = { ocr, elements, screenshot, axText: "unique-ax" };
  const { session } = fixture({ ...observationAfter, observationAfter });
  const result = await session.callTool("macuse_act", {
    ...pressRequest,
    windowId: 7,
    observeAfter: true,
    ocrAfter: true,
  });
  for (const evidence of [result.structuredContent, result.details.macuse]) {
    assert.deepEqual(evidence.elements, elements);
    assert.deepEqual(evidence.ocr, ocr);
    assert.deepEqual(evidence.observationAfter, { screenshot: { mimeType: "image/png" } });
    assert.deepEqual(evidence.screenshot, { mimeType: "image/png" });
  }
  const payload = JSON.stringify(result);
  assert.equal(payload.split("unique-ocr").length - 1, 3);
  assert.equal(payload.split("unique-element").length - 1, 2);
  assert.equal(payload.split("unique-ax").length - 1, 2);
  assert.equal(payload.split(screenshotData).length - 1, 1);
});

nodeTest("output schemas distinguish window IDs and element refs across observations", async () => {
  const target = { windowId: 7 };
  const window = { ...target, title: null, browser: {} };
  const element = { role: "AXButton", enabled: null, title: null, identifier: null, frame: {} };
  const observation = { window, elements: [{ ...element, ref: "e2" }], snapshotId: "s" };
  const act = { ...target, ...pressRequest, observeAfter: true };
  const wait = { ...target, condition: { kind: "element_present", role: "AXButton" } };
  const match = { matched: true, observation: { ...observation, element } };
  const miss = { matched: false, observation: { window: null, element: null } };
  const badWindow = { windowId: "7" };
  const badElement = { ref: 1 };
  const badTree = { elements: [badElement] };
  for (const [name, input, reply, malformed] of /** @type {const} */ ([
    ["macuse_list", {}, { windows: [{ windowId: null }] }, { windows: [badWindow] }],
    ["macuse_observe", target, observation, badTree],
    ["macuse_act", act, observation, { window: badWindow }],
    ["macuse_wait", wait, match, { observation: { ...match.observation, ...badTree } }],
    ["macuse_wait", wait, miss, { observation: { ...miss.observation, element: badElement } }],
  ])) {
    const spec = toolByName.get(name);
    assert.ok(spec);
    const validate = validator.getValidator(spec.outputSchema);
    const { session } = fixture(reply);
    const result = assertStructured(await session.callTool(name, input));
    assert.equal(result.isError, false);
    assert.equal(validate({ ...result, ...malformed }).valid, false, name);
  }
});

nodeTest(
  "recording accepts omitted legacy flags and refuses invalid input before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const input of [
      { allowRecording: 1 },
      { safetyNote: false },
      ...[0, 9_223_372_037, 1.5, "1"].map((maxDurationSec) => ({ maxDurationSec })),
    ]) {
      const result = await session.callTool("macuse_record_start", input);
      assert.equal(result.isError, true);
      assert.equal(result.details.macuse.dispatched, false);
    }
    assert.deepEqual(calls, []);
    assert.equal((await session.callTool("macuse_record_start")).isError, false);
    const long = { maxDurationSec: 30 * 24 * 60 * 60 };
    assert.equal((await session.callTool("macuse_record_start", long)).isError, false);
    assert.deepEqual(calls, [
      { method: "record_start", params: {} },
      { method: "record_start", params: long },
    ]);
  },
);

nodeTest("recording tools route to the helper and preserve bounded preview metadata", async () => {
  const started = fixture({ active: true, sessionId: "recording", maxDurationSec: 1800 });
  const safetyNote = "Record the fixture workflow until I finish.";
  const start = await started.session.callTool("macuse_record_start", {
    allowRecording: true,
    safetyNote,
  });
  assert.equal(start.isError, false);
  assert.equal(assertStructured(start).sessionId, "recording");
  assert.deepEqual(start.content[0], {
    type: "text",
    text: "Workflow recording started (up to 1800 seconds).",
  });
  assert.deepEqual(started.calls, [
    { method: "record_start", params: { allowRecording: true, safetyNote } },
  ]);
  const stopped = fixture({
    active: false,
    sessionId: "recording",
    stepsPath: "/private/steps.json",
    stepCount: 2,
    redactedCount: 1,
    stepsPreview: [{ kind: "redacted_input", reason: "secure_field" }],
    previewTruncated: true,
  });
  for (const name of ["macuse_record_status", "macuse_record_stop"]) {
    const result = await stopped.session.callTool(name);
    assert.equal(result.isError, false);
    assert.equal(result.details.macuse.stepsPath, "/private/steps.json");
    assert.equal(assertStructured(result).stepsPath, "/private/steps.json");
    assert.equal(result.details.macuse.previewTruncated, true);
    assert.match(JSON.stringify(result.content), /steps 2, redacted inputs 1/u);
  }
  assert.deepEqual(stopped.calls, [
    { method: "record_status", params: {} },
    { method: "record_stop", params: {} },
  ]);
});

nodeTest(
  "primary tools dispatch structured requests and normalize single or batch actions",
  async () => {
    const { session, calls } = fixture({ snapshotId: "s", steps: [{ status: "ok" }] });
    const batch = [press, { type: "window_focus" }];
    for (const [tool, input] of /** @type {const} */ ([
      ["macuse_list", {}],
      ["macuse_observe", { windowId: 7 }],
      ["macuse_act", { ...pressRequest, allowMutating: true, safetyNote: "  Press once.  " }],
      ["macuse_act", { snapshotId: "s", actions: batch, allowFocus: true }],
      ["macuse_wait", { condition: { kind: "window_present" } }],
      ["macuse_reset", { restart: true }],
    ])) {
      const result = await session.callTool(tool, input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.equal(result.details.macuse.tool, tool);
      assert.equal(assertStructured(result).error, null);
    }
    assert.deepEqual(
      calls.map((c) => c.method),
      ["list", "observe", "act", "act", "wait", "reset"],
    );
    assert.deepEqual(calls[2]?.params, {
      ...actionDefaults,
      snapshotId: "s",
      allowMutating: true,
      safetyNote: "Press once.",
      actions: [press],
    });
    assert.deepEqual(calls[3]?.params.actions, batch);
    assert.equal(calls[3].params.allowFocus, true);
    assert.deepEqual(calls[5]?.params, { restart: true });
  },
);
nodeTest(
  "invalid envelopes, mistyped legacy options and a malformed later step refuse the entire batch before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const input of [
      null,
      [],
      { ...pressRequest, allowMutating: 1 },
      { ...pressRequest, safetyNote: false },
      { snapshotId: "s", actions: [press, { type: "unknown" }] },
      { ...pressRequest, screenshotAfter: true, maxImageDimension: 0 },
      { ...pressRequest, actions: [press] },
      {},
    ]) {
      const result = await session.callTool("macuse_act", input);
      assert.equal(result.isError, true);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
      const structured = assertStructured(result);
      assert.equal(structured.dispatched, false);
      assert.equal(structured.outcome, "not_dispatched");
      assert.equal(structured.completedCount, 0);
      assert.deepEqual(structured.steps, []);
      assert.match(structured.error?.message ?? "", /\S/u);
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("act forwards the quiet window and retains the helper's settle evidence", async () => {
  const settle = { reason: "deadline", elapsedMs: 10000 };
  const { session, calls } = fixture({ settle });
  for (const settleMs of [-1, Number.MAX_SAFE_INTEGER + 1, 1.5, "50", null, true]) {
    const invalid = await session.callTool("macuse_act", { ...pressRequest, settleMs });
    assert.equal(invalid.details.macuse.outcome, "not_dispatched");
  }
  assert.equal(calls.length, 0);
  for (const settleMs of [0, 30_001, Number.MAX_SAFE_INTEGER]) {
    const result = await session.callTool("macuse_act", {
      ...pressRequest,
      settleMs,
      observeAfter: true,
    });
    assert.equal(result.isError, false);
    assert.equal(calls.at(-1)?.params.settleMs, settleMs);
    assert.deepEqual(result.details.macuse.settle, settle);
  }
  // settleMs > 0 also works without observeAfter, screenshotAfter, or ocrAfter.
  const settleOnly = await session.callTool("macuse_act", {
    windowId: 7,
    ...pressRequest,
    settleMs: 150,
  });
  assert.equal(settleOnly.isError, false);
  assert.equal(calls.at(-1)?.params.settleMs, 150);
  assert.equal(calls.at(-1)?.params.observeAfter, undefined);
  assert.deepEqual(settleOnly.details.macuse.settle, settle);
});

nodeTest("observe requires a target unless using the default display", async () => {
  const { session, calls } = fixture({});
  for (const input of [
    {},
    { scope: "window" },
    { scope: "menubar" },
    { annotate: true },
    { cropRef: "e2", snapshotId: "s" },
  ]) {
    const result = await session.callTool("macuse_observe", input);
    assert.equal(result.isError, true);
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
  const result = await session.callTool("macuse_observe", { scope: "display" });
  assert.equal(result.isError, false);
  assert.deepEqual(calls, [{ method: "observe", params: { scope: "display" } }]);
});

nodeTest("observe rejects displayId conflicts and explains missing menubar targets", async () => {
  const { session, calls } = fixture({});
  for (const invalid of [
    { scope: "menubar", displayId: 1 },
    { windowId: 7, displayId: 1 },
    { pid: 42, displayId: 1 },
    { app: "Fixture", displayId: 1 },
  ]) {
    const result = await session.callTool("macuse_observe", invalid);
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(invalid));
    assert.equal(result.structuredContent.dispatched, false);
  }
  const missing = await session.callTool("macuse_observe", { scope: "menubar" });
  assert.equal(missing.isError, true);
  assert.equal(
    missing.structuredContent.error?.message,
    'scope: "menubar" requires windowId, pid, or app.',
  );
  assert.deepEqual(calls, []);
});

const clipboardRead = {
  scope: "clipboard",
  clipboard: { format: "text" },
};

nodeTest(
  "clipboard reads require a representation and reject window or capture parameters",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { safetyNote: 1 },
      { clipboard: {} },
      { clipboard: undefined },
      { windowId: 3 },
      { pid: 4 },
      { app: "Fixture" },
      { displayId: 2 },
      { screenshot: true },
      { ocr: true },
      { rootRef: "e1" },
      { diffFromSnapshotId: "s" },
      { includeBrowserMetadata: false },
      { annotate: false },
      { cropRef: "e1" },
      { cropRect: { x: 0, y: 0, width: 1, height: 1 } },
      { scope: "display" },
      { clipboard: { format: "text", outputPath: "/tmp/unused" } },
      { clipboard: { format: "html", itemIndex: -1 } },
    ]) {
      const result = await session.callTool("macuse_observe", { ...clipboardRead, ...invalid });
      assert.equal(result.details.macuse.outcome, "not_dispatched", JSON.stringify(invalid));
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "clipboard data reaches the model as inert JSON separate from the evidence footer",
  async () => {
    for (const format of ["text", "html", "fileURLs"]) {
      const value =
        format === "fileURLs"
          ? [{ path: "/tmp/private", url: "file:///tmp/private" }]
          : "<b>private</b>";
      const { session, calls } = fixture({
        scope: "clipboard",
        format,
        accessBehavior: "ask",
        clipboardData: value,
      });
      const params = { ...clipboardRead, clipboard: { format, itemIndex: 0 } };
      const result = await session.callTool("macuse_observe", params);
      assert.deepEqual(calls, [{ method: "observe", params: { ...params, cwd: process.cwd() } }]);
      assert.equal(result.isError, false);
      assert.ok(
        result.content.some(
          (block) =>
            block.type === "text" && block.text === JSON.stringify({ clipboardData: value }),
        ),
      );
      assert.doesNotMatch(JSON.stringify(result.content.at(-1)), /private/u);
      assert.doesNotMatch(JSON.stringify(result.details), /private/u);
    }
  },
);

nodeTest(
  "global actions dispatch without a window and preserve targets in mixed batches",
  async () => {
    const actions = [
      {
        type: "clipboard_write",
        items: [{ text: "one", html: "<p>one</p>" }, { fileURL: "/tmp/two" }],
      },
      { type: "open_url", url: "example:hello" },
      { type: "open_file", path: "/tmp/document", application: "fixture.id" },
      {
        type: "run_shortcut",
        shortcut: "Fixture",
        inputPaths: ["/tmp/in"],
        outputPath: "/tmp/out",
      },
    ];
    const { session, calls } = fixture({});
    assert.equal((await session.callTool("macuse_act", { actions })).isError, false);
    assert.deepEqual(calls[0]?.params, {
      ...actionDefaults,
      actions,
    });
    const mixed = [press, ...actions, press];
    const target = { windowId: 3, snapshotId: "pinned", observeAfter: true };
    assert.equal(
      (await session.callTool("macuse_act", { ...target, actions: mixed })).isError,
      false,
    );
    assert.deepEqual(calls[1]?.params, {
      ...actionDefaults,
      ...target,
      actions: mixed,
    });
  },
);

nodeTest(
  "global-only follow-up observation and invalid clipboard items are refused before dispatch",
  async () => {
    const { session, calls } = fixture({});
    const action = { type: "clipboard_write", items: [{ text: "private" }] };
    for (const invalid of [
      { action, observeAfter: true },
      { action, screenshotAfter: true },
      { action, saveImagePath: "after.png" },
      { action, ocrAfter: true },
      { action, ocrAfter: "text" },
      { action, settleMs: 100 },
      { action: { type: "sleep", ms: 10 }, settleMs: 100 },
      { action: { type: "run_shortcut", shortcut: "Fixture" }, settleMs: 100 },
      { action: { type: "open_url", url: "example:hello" }, settleMs: 100 },
      { action: { type: "open_file", path: "/tmp/doc" }, settleMs: 100 },
      { action, observeOptions: { interactiveOnly: true } },
      { action, observeOptions: { cropRect } },
      { action, observeOptions: { includeBrowserMetadata: true } },
      { actions: [action, { type: "clipboard_write", items: [{}] }] },
      { action: { type: "clipboard_write", items: [] } },
      { action: { type: "run_shortcut" } },
      { action: { type: "open_file" } },
      { action: { type: "open_url" } },
    ]) {
      const result = await session.callTool("macuse_act", { ...invalid });
      assert.equal(result.details.macuse.outcome, "not_dispatched");
      assert.doesNotMatch(JSON.stringify(result.content), /private/u);
    }
    assert.deepEqual(calls, []);
    assert.equal(
      (
        await session.callTool("macuse_act", {
          action: { type: "sleep", ms: 10 },
          settleMs: 0,
        })
      ).isError,
      false,
    );
    const launch = { type: "launch_app", app: "Fixture" };
    for (const batch of [
      [action, launch],
      [launch, { type: "sleep", ms: 10 }],
    ]) {
      assert.equal(
        (
          await session.callTool("macuse_act", {
            actions: batch,
            observeAfter: true,
          })
        ).isError,
        false,
      );
      assert.equal(
        (
          await session.callTool("macuse_act", {
            actions: batch,
            settleMs: 100,
          })
        ).isError,
        false,
      );
    }
    for (const targeted of [
      { windowId: 7, action: { type: "sleep", ms: 10 }, observeAfter: true },
      { windowId: 7, action: { type: "sleep", ms: 10 }, settleMs: 100 },
      { windowId: 7, action, settleMs: 100 },
      { snapshotId: "snap-1", action: { type: "open_url", url: "example:hello" }, settleMs: 100 },
      { windowId: 7, action, screenshotAfter: true },
      { snapshotId: "snap-1", action, ocrAfter: true },
    ]) {
      assert.equal((await session.callTool("macuse_act", { ...targeted })).isError, false);
    }
  },
);

const cropRect = { x: -0.5, y: 8, width: 20.5, height: 10 };

nodeTest("live AX crops need no snapshot or returned AX tree", async () => {
  const { session, calls } = fixture({});
  const cropRef = {
    role: "AXButton",
    text: "Show",
    matchMode: "prefix",
    within: { role: "AXRow", text: "Berlin" },
  };
  const observe = { windowId: 7, cropRef, includeAx: false };
  const action = { type: "press", ref: { text: "Expand" } };
  const act = { windowId: 7, action, observeOptions: { cropRef }, observeAfter: false };
  assert.equal((await session.callTool("macuse_observe", observe)).isError, false);
  assert.equal((await session.callTool("macuse_act", act)).isError, false);
  assert.deepEqual(calls[0]?.params, observe);
  assert.deepEqual(calls[1]?.params.observeOptions, act.observeOptions);
  assert.equal(calls[1].params.observeAfter, false);
  assert.equal(calls[1].params.screenshotAfter, true);
});

nodeTest("live crops reject non-window targets and invalid AX selectors", async () => {
  const { session, calls } = fixture({});
  const action = { type: "sleep", ms: 0 };
  const valid = { role: "AXButton" };
  for (const options of [
    { cropRef: {} },
    { cropRef: { ...valid, text: "" } },
    { cropRef: { ...valid, matchMode: "exact" } },
    { cropRef: { ...valid, within: { role: "AXRow" } } },
    { cropRef: { ...valid, childRole: "AXSheet" } },
    { cropRef: { ocr: "Show" } },
    { cropRef: valid, cropRect },
  ]) {
    const observe = await session.callTool("macuse_observe", { windowId: 7, ...options });
    const act = await session.callTool("macuse_act", {
      windowId: 7,
      action,
      observeOptions: options,
    });
    assert.equal(observe.details.macuse.outcome, "not_dispatched", JSON.stringify(options));
    assert.equal(act.details.macuse.outcome, "not_dispatched", JSON.stringify(options));
  }
  for (const target of [{ displayId: 1 }, { scope: "menubar", pid: 7 }, { scope: "dock" }]) {
    const result = await session.callTool("macuse_observe", { ...target, cropRef: valid });
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  const result = await session.callTool("macuse_act", {
    displayId: 1,
    action,
    observeOptions: { cropRef: valid },
  });
  assert.equal(result.details.macuse.outcome, "not_dispatched");
  assert.deepEqual(calls, []);
});

nodeTest("observe forwards window and display image geometry to the helper", async () => {
  const { session, calls } = fixture({});
  const inputs = [
    { windowId: 7, cropRef: "e2", snapshotId: "s", includeAx: false, screenshot: false },
    { windowId: 7, cropRect, annotate: true },
    { windowId: 7, annotate: true, screenshot: false },
    { scope: "display", cropRect },
    { displayId: 2, cropRect, screenshot: false },
  ];
  for (const input of inputs) {
    const result = await session.callTool("macuse_observe", input);
    assert.equal(result.isError, false, JSON.stringify(result.content));
  }
  assert.deepEqual(
    calls,
    inputs.map((params) => ({ method: "observe", params })),
  );
});

nodeTest("observe rejects invalid image geometry before dispatch", async () => {
  const { session, calls } = fixture({});
  for (const input of [
    { cropRef: "e2" },
    { cropRef: "e2", snapshotId: "" },
    { cropRef: "", snapshotId: "s" },
    { cropRef: "e2", snapshotId: "s", cropRect },
    { cropRect: { x: 0, y: 0, width: 10 } },
    { cropRect: { ...cropRect, x: false } },
    { cropRect: { ...cropRect, y: Infinity } },
    { cropRect: { ...cropRect, width: 0 } },
    { cropRect: { ...cropRect, height: -1 } },
    { annotate: "true" },
    { annotate: true, includeAx: false },
    { scope: "display", cropRef: "e2", snapshotId: "s" },
    { displayId: 2, annotate: true },
    { scope: "menubar", cropRect },
    { scope: "menubar", annotate: true },
  ]) {
    const result = await session.callTool("macuse_observe", { windowId: 7, ...input });
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest("act and wait do not accept observe image geometry", async () => {
  const { session, calls } = fixture({});
  for (const geometry of [{ cropRect }, { cropRef: "e2" }, { annotate: true }]) {
    const acted = await session.callTool("macuse_act", { ...pressRequest, ...geometry });
    const waited = await session.callTool("macuse_wait", {
      condition: { kind: "window_present" },
      ...geometry,
    });
    assert.equal(acted.details.macuse.outcome, "not_dispatched");
    assert.equal(waited.details.macuse.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest("observe forwards AX diffs and preserves the full records for consumers", async () => {
  const diff = {
    fromSnapshotId: "baseline",
    baselineTruncated: false,
    added: [{ ref: "e1", role: "AXButton" }],
    removed: [{ ref: "e3", role: "AXTextField" }],
    changed: [
      {
        beforeRef: "e1",
        element: { ref: "e2", title: "New" },
        changes: { title: { before: null, after: "New" } },
      },
    ],
  };
  const { session, calls } = fixture({
    window: { windowId: 7 },
    snapshotId: "fresh",
    focusedRef: "e2",
    truncated: true,
    diff,
    axText: "AX diff: 1 added, 1 removed, 1 changed\nChanged refs: e2",
  });
  const params = { windowId: 7, scope: "menubar", diffFromSnapshotId: "baseline" };
  const result = await session.callTool("macuse_observe", params);
  assert.equal(result.isError, false);
  assert.deepEqual(calls, [{ method: "observe", params }]);
  assert.equal(result.details.macuse.snapshotId, "fresh");
  assert.equal(result.details.macuse.focusedRef, "e2");
  assert.equal(result.details.macuse.truncated, true);
  assert.deepEqual(result.details.macuse.diff, diff);
  assert.ok(!("elements" in result.details.macuse));
  const footer = result.content.at(-1);
  assert.ok(footer?.type === "text");
  const metadata = /** @type {unknown} */ (JSON.parse(footer.text));
  assert.deepEqual(metadata, result.details.macuse);
});

nodeTest("observe rejects AX diffs on extras, displays and non-AX observations", async () => {
  const { session, calls } = fixture({});
  for (const input of [
    { scope: "extras" },
    { scope: "display" },
    { displayId: 1 },
    { scope: "window", displayId: 1, windowId: 7 },
    { includeAx: false, windowId: 7 },
  ]) {
    const result = await session.callTool("macuse_observe", {
      ...input,
      diffFromSnapshotId: "baseline",
    });
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.equal(result.details.macuse.dispatched, false);
    const failure = result.content[0];
    assert.ok(failure?.type === "text");
    assert.match(failure.text, /diffFromSnapshotId/);
  }
  assert.deepEqual(calls, []);
});

nodeTest("the session forwards select_menu without rewriting path titles", async () => {
  const { session, calls } = fixture({ steps: [{ status: "ok" }] });
  const action = { type: "select_menu", path: ["File", "Export", "PDF..."] };
  const result = await session.callTool("macuse_act", {
    windowId: 7,

    action,
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls, [
    {
      method: "act",
      params: {
        windowId: 7,
        ...actionDefaults,
        actions: [action],
      },
    },
  ]);
});

nodeTest("an invalid select_menu path refuses the whole batch before dispatch", async () => {
  const { session, calls } = fixture({});
  for (const path of [["File"], ["File", ""], ["File", 7], "File › Export"]) {
    const result = await session.callTool("macuse_act", {
      windowId: 7,
      snapshotId: "s",
      actions: [press, { type: "select_menu", path }],
    });
    assert.equal(result.isError, true, JSON.stringify(path));
    assert.equal(result.details.macuse.dispatched, false);
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "the session forwards extras observations without a target or with an owner filter",
  async () => {
    const { session, calls } = fixture({
      scope: "extras",
      elements: [],
      snapshotId: "extras-snapshot",
    });
    const inputs = [
      { scope: "extras", screenshot: false, ocr: false },
      { scope: "extras", app: "Fixture" },
      { scope: "extras", pid: 42 },
    ];
    for (const input of inputs) {
      const result = await session.callTool("macuse_observe", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.equal(result.details.macuse.snapshotId, "extras-snapshot");
    }
    assert.deepEqual(
      calls,
      inputs.map((params) => ({ method: "observe", params })),
    );
  },
);

nodeTest(
  "extras observations refuse a window, display, or geometry request before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const [field, value] of /** @type {const} */ ([
      ["windowId", 7],
      ["displayId", 1],

      ["cropRect", cropRect],
      ["annotate", true],
    ])) {
      const result = await session.callTool("macuse_observe", { scope: "extras", [field]: value });
      assert.equal(result.isError, true, field);
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
      assert.ok(result.content.some((line) => line.type === "text" && line.text.includes(field)));
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "the session forwards extras press and action without window or owner arguments",
  async () => {
    const { session, calls } = fixture({ steps: [{ status: "ok" }] });
    const actions = [press, { type: "action", ref: "e2", name: "AXPress" }];
    const params = { snapshotId: "extras-snapshot", actions };
    const result = await session.callTool("macuse_act", params);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(calls, [
      {
        method: "act",
        params: { ...actionDefaults, ...params },
      },
    ]);
  },
);

nodeTest("list forwards includeOffSpace and leaves the default to the helper", async () => {
  const { session, calls } = fixture({ windows: [] });
  for (const params of [{}, { includeOffSpace: true }, { includeOffSpace: false }]) {
    const result = await session.callTool("macuse_list", params);
    assert.equal(result.isError, false);
    assert.deepEqual(calls.at(-1), { method: "list", params });
  }
  const invalid = await session.callTool("macuse_list", { includeOffSpace: "false" });
  assert.equal(invalid.structuredContent.outcome, "not_dispatched");
  assert.equal(calls.length, 3);
});

/** @param {import("node:net").Server} server */
function trackServerSockets(server) {
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    if (!server.listening) {
      return;
    }
    const closed = once(server, "close");
    server.close();
    await closed;
  };
}

/** @param {import("node:test").TestContext} t */
async function isolatedListHome(t) {
  const previous = process.env.HOME;
  const home = await mkdtemp("/tmp/macuse-list-");
  /** @type {Array<() => unknown>} */
  const cleanups = [];
  process.env.HOME = home;
  t.after(async () => {
    /** @type {unknown[]} */
    const errors = [];
    try {
      for (const cleanup of [...cleanups].reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      if (previous === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previous;
      }
      await rm(home, { recursive: true, force: true });
    }
    if (errors.length === 1) {
      const [only] = errors;
      throw only instanceof Error ? only : new Error(String(only));
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Test cleanup failed.");
    }
  });
  return {
    home,
    /** @type {(cleanup: () => unknown) => void} */
    trackCleanup: (cleanup) => {
      cleanups.push(cleanup);
    },
  };
}

nodeTest("list scopes linked profiles by browser family independently of tab search", async (t) => {
  const { trackCleanup } = await isolatedListHome(t);
  const directory = await linkDirectory(true);
  const tab = {
    tabId: "7",
    title: "Jobs",
    url: "https://example.org/jobs",
    selected: false,
    index: 1,
    browserWindowId: 2,
  };
  const tabs = [tab, { ...tab, tabId: "8", title: "Home", url: "https://example.org/" }];
  const brave = {
    browserId: "aaaaaaaaaaaaaaaa",
    browser: "Brave",
    tabs,
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: pageActionNames,
    pageEvalAvailable: true,
  };
  const chrome = {
    browserId: "bbbbbbbbbbbbbbbb",
    browser: "Chrome",
    tabs,
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: pageActionNames.filter((name) => name !== "page_eval"),
    pageEvalAvailable: false,
  };
  const otherBrave = { ...brave, browserId: "cccccccccccccccc" };
  let pausedBrave = false;
  let requests = 0;
  for (const profile of [brave, chrome, otherBrave]) {
    const server = createServer((socket) => {
      readFrames(socket, toBrowser, (id, request) => {
        const requested = isObject(request.step) ? request.step.browser : undefined;
        assert.deepEqual(
          request.step,
          requested === undefined
            ? { type: "page_tabs" }
            : { type: "page_tabs", browser: requested },
        );
        requests++;
        // Exercise both new worker family skipping (on otherBrave) and legacy unfiltered replies (on brave).
        /** @type {Record<string, unknown>} */
        let payload = {
          id,
          browser: profile.browser,
          tabs,
          supportedActions: profile.supportedActions,
          pageEvalAvailable: profile.pageEvalAvailable,
        };
        if (profile === otherBrave && pausedBrave) {
          if (requested !== undefined && requested !== profile.browser) {
            payload = { id, browser: profile.browser, skipped: true };
          } else {
            payload = {
              id,
              dispatched: false,
              error: {
                code: "permission_denied",
                message: "Macuse is paused in this profile.",
              },
            };
          }
        }
        const body = Buffer.from(JSON.stringify(payload));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.end(Buffer.concat([header, body]));
      });
    });
    const closeProfileServer = trackServerSockets(server);
    server.listen(join(directory, `${profile.browserId}.sock`));
    await once(server, "listening");
    trackCleanup(closeProfileServer);
  }
  const windows = [
    { windowId: 42, minimized: true, browser: { tabs: [{ title: "Unlinked profile" }] } },
  ];
  const { session, calls, nativeClient } = fixture({ windows });
  const linked = assertStructured(
    await session.callTool("macuse_list", {
      includeBrowserTabs: true,
      includeApps: false,
      includeWindows: false,
      app: "Chrome",
    }),
  );
  assert.deepEqual(linked.browsers, [chrome]);
  assert.equal(calls.length, 0);
  const nativeList = nativeClient.call;
  let requestsAtNativeList = -1;
  nativeClient.call = (...args) => {
    requestsAtNativeList = requests;
    return nativeList(...args);
  };
  /** @param {Record<string, unknown>} params */
  const profiles = async (params) => {
    const result = assertStructured(await session.callTool("macuse_list", params));
    assert.deepEqual(result.windows, windows);
    assert.ok(Array.isArray(result.browsers));
    // The link directory has no guaranteed enumeration order.
    return new Set(result.browsers);
  };
  for (const [app, expected, nativeApp] of /** @type {const} */ ([
    ["Brave", [brave, otherBrave], "Brave Browser"],
    ["bRAVE bROWSER", [brave, otherBrave], "bRAVE bROWSER"],
    ["com.brave.Browser", [brave, otherBrave], "com.brave.Browser"],
    ["CHROME", [chrome], "Google Chrome"],
    ["Google Chrome", [chrome], "Google Chrome"],
    ["com.google.chrome", [chrome], "com.google.chrome"],
  ])) {
    const params = { includeBrowserTabs: true, includeWindows: true, app };
    const beforeList = requests;
    assert.deepEqual(await profiles(params), new Set(expected), app);
    assert.equal(
      requestsAtNativeList,
      beforeList,
      "native discovery must not wait for linked replies",
    );
    assert.deepEqual(calls.at(-1)?.params, { ...params, app: nativeApp });
  }
  const search = { includeBrowserTabs: true, app: "Brave Browser", matchMode: "exact" };
  assert.deepEqual(
    await profiles({ ...search, query: "JOBS" }),
    new Set([
      { ...brave, tabs: [tab] },
      { ...otherBrave, tabs: [tab] },
    ]),
  );
  assert.deepEqual(await profiles({ ...search, query: "Job" }), new Set());
  assert.equal(calls.at(-1)?.params.skipBrowserBundleIds, undefined);
  assert.deepEqual(
    await profiles({ includeBrowserTabs: true }),
    new Set([brave, chrome, otherBrave]),
  );
  pausedBrave = true;
  const chromeOnly = assertStructured(
    await session.callTool("macuse_list", { includeBrowserTabs: true, app: "Chrome" }),
  );
  assert.deepEqual(chromeOnly.browsers, [chrome]);
  assert.equal(chromeOnly.unavailable, undefined);
  for (const params of [{ includeBrowserTabs: true, app: "Brave" }, { includeBrowserTabs: true }]) {
    const mixed = assertStructured(await session.callTool("macuse_list", params));
    assert.ok(Array.isArray(mixed.browsers));
    assert.deepEqual(
      new Set(mixed.browsers),
      new Set(params.app === "Brave" ? [brave] : [brave, chrome]),
    );
    assert.deepEqual(mixed.unavailable, [
      {
        browserId: otherBrave.browserId,
        error: { code: "permission_denied", message: "Macuse is paused in this profile." },
      },
    ]);
  }
  const nativeFailure = {
    isError: true,
    error: { code: "permission_denied", message: "Native inventory requires accessibility." },
    unavailable: [{ pid: 42, error: { code: "timeout", message: "Window listing timed out." } }],
  };
  const failedNative = fixture(nativeFailure).session;
  const recovered = assertStructured(
    await failedNative.callTool("macuse_list", { includeBrowserTabs: true, app: "Chrome" }),
  );
  assert.equal(recovered.isError, false);
  assert.deepEqual(recovered.browsers, [chrome]);
  assert.deepEqual(recovered.unavailable, [
    { source: "native", error: nativeFailure.error },
    ...nativeFailure.unavailable,
  ]);
  const noMatchingLinks = assertStructured(
    await failedNative.callTool("macuse_list", {
      includeBrowserTabs: true,
      app: "Brave",
      query: "no matching tabs",
    }),
  );
  assert.equal(noMatchingLinks.isError, true);
  assert.deepEqual(noMatchingLinks.error, nativeFailure.error);
  assert.deepEqual(noMatchingLinks.unavailable, [
    ...nativeFailure.unavailable,
    {
      browserId: otherBrave.browserId,
      error: { code: "permission_denied", message: "Macuse is paused in this profile." },
    },
  ]);
  pausedBrave = false;
  const before = requests;
  for (const app of ["Safari", "Brave Browser Helper"]) {
    assert.deepEqual(await profiles({ includeBrowserTabs: true, app }), new Set());
  }
  for (const params of [
    { includeBrowserTabs: true, pid: 42 },
    { includeBrowserTabs: true, pid: 42, app: "Brave Browser" },
    { app: "Google Chrome" },
  ]) {
    const result = await session.callTool("macuse_list", params);
    assert.equal(result.structuredContent.browsers, undefined);
    assert.deepEqual(calls.at(-1)?.params, params);
  }
  assert.equal(requests, before);
});

nodeTest(
  "links-only list bypasses native work except for explicit permission requests",
  async (t) => {
    await isolatedListHome(t);
    const { session, calls } = fixture({});
    const params = { includeBrowserTabs: true, includeApps: false, includeWindows: false };
    const listed = assertStructured(await session.callTool("macuse_list", params));
    assert.deepEqual(listed.apps, []);
    assert.deepEqual(listed.windows, []);
    assert.deepEqual(listed.browsers, []);
    assert.equal(calls.length, 0);
    const nativeStatus = t.mock.method(NativeClient.prototype, "status");
    const noNativeClient = new MacuseSession();
    assert.equal((await noNativeClient.callTool("macuse_list", params)).isError, false);
    assert.deepEqual(noNativeClient.status().native, { running: false, activeRequests: 0 });
    assert.equal(nativeStatus.mock.callCount(), 0);
    for (const key of [
      "promptAccessibility",
      "promptScreenCapture",
      "promptAutomation",
      "includeDisplays",
    ]) {
      const input = { ...params, [key]: true };
      await session.callTool("macuse_list", input);
      assert.deepEqual(calls.at(-1)?.params, input);
    }
  },
);

nodeTest("list offers browser setup only when it sees unlinked Chrome or Brave", async (t) => {
  await isolatedListHome(t);
  for (const [inventory, hint] of /** @type {const} */ ([
    [{ apps: [{ name: "Google Chrome" }] }, true],
    [{ windows: [{ bundleId: "com.brave.Browser" }] }, true],
    [{ windows: [{ appName: "Safari" }] }, false],
  ])) {
    const { session } = fixture(inventory);
    const listed = assertStructured(
      await session.callTool("macuse_list", { includeBrowserTabs: true }),
    );
    assert.equal(typeof listed.browserSetupHint === "string", hint);
    if (hint) {
      assert.ok(typeof listed.browserSetupHint === "string");
      assert.match(listed.browserSetupHint, /\/macuse-setup.*browser install/u);
    }
  }
});

nodeTest("list preserves omitted, explicit and suppressed permission requests", async (t) => {
  await isolatedListHome(t);
  const { session, calls } = fixture({});
  const list = toolByName.get("macuse_list");
  for (const key of [
    "includeBrowserTabs",
    "promptAccessibility",
    "promptScreenCapture",
    "promptAutomation",
  ]) {
    const implicit = key === "promptAccessibility" || key === "promptAutomation";
    assert.deepEqual(
      list?.inputSchema.properties[key],
      implicit ? { type: "boolean" } : { type: "boolean", default: false },
    );
    const result = await session.callTool("macuse_list", { [key]: "true" });
    assert.equal(result.isError, true);
  }
  assert.equal(calls.length, 0);
  for (const params of [
    {},
    { includeBrowserTabs: true, promptAutomation: true, pid: 42 },
    { includeBrowserTabs: true, promptAccessibility: false, promptAutomation: false },
    { includeWindows: false, promptScreenCapture: true },
  ]) {
    assert.equal((await session.callTool("macuse_list", params)).isError, false);
    assert.deepEqual(calls.at(-1)?.params, params);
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
      assert.equal(result.details.macuse.outcome, "not_dispatched");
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
    assert.equal(result.details.macuse.observationSkipped, "window_closed");
    assert.equal(result.details.macuse.savedImage, undefined);
  },
);

nodeTest("browser metadata is forwarded for the pinned window without an AX snapshot", async () => {
  const browser = {
    url: "https://example.com/",
    urlSource: "AXDocument",
    webAreaUrls: ["https://example.com/"],
    tabs: [
      { title: "Example", selected: true, url: null },
      { title: "Another tab", selected: false, url: null },
    ],
    truncated: false,
  };
  const { session, calls } = fixture({ window: { windowId: 7, browser } });
  const params = { windowId: 7, includeAx: false, includeBrowserMetadata: true };
  const result = await session.callTool("macuse_observe", params);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls, [{ method: "observe", params }]);
  assert.deepEqual(result.details.macuse.window, { windowId: 7, browser });
  assert.equal(result.details.macuse.snapshotId, undefined);
  const footer = result.content.at(-1);
  assert.equal(footer?.type, "text");
  assert.deepEqual(JSON.parse(footer.text), result.details.macuse);
});

nodeTest("browser metadata refuses non-window observation before native dispatch", async () => {
  const { session, calls } = fixture({});
  for (const target of [
    { scope: "menubar", pid: 7 },
    { scope: "display" },
    { scope: "extras" },
    { scope: "window", windowId: 7, displayId: 1 },
  ]) {
    const result = await session.callTool("macuse_observe", {
      ...target,
      includeBrowserMetadata: true,
    });
    assert.equal(result.isError, true);
    assert.equal(result.details.macuse.dispatched, false);
    assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /window scope/);
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "a failed post-action screenshot keeps the confirmed action in the tool result",
  async () => {
    const steps = [{ type: "press", status: "ok", dispatched: true }];
    const observationError = {
      code: "capture_unavailable",
      message: "Window is no longer visible.",
    };
    const { session, calls } = fixture({
      completedCount: 1,
      dispatched: true,
      steps,
      observationError,
    });
    const result = await session.callTool("macuse_act", {
      windowId: 7,
      ...pressRequest,
      screenshotAfter: true,
    });
    const structured = assertStructured(result);
    assert.equal(structured.outcome, null);
    assert.equal(structured.dispatched, true);
    assert.equal(structured.completedCount, 1);
    assert.deepEqual(structured.steps, steps);
    assert.deepEqual(structured.observationError, observationError);
    assert.match(JSON.stringify(result.content), /capture_unavailable/u);
    assert.equal(
      result.content.some((item) => item.type === "image"),
      false,
    );
    assert.equal(calls.length, 1);
  },
);

nodeTest("partial and transport failures preserve evidence without replay", async () => {
  const steps = [{ status: "ok" }, { status: "failed", dispatched: true, outcome: "unknown" }];
  const batch = fixture({ steps, completedCount: 1 });
  const result = await batch.session.callTool("macuse_act", {
    snapshotId: "s",
    actions: [press, press],
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.details.macuse.steps, steps);
  assert.equal(result.details.macuse.completedCount, 1);
  const partial = assertStructured(result);
  assert.deepEqual(partial.steps, steps);
  assert.equal(partial.dispatched, true);
  assert.equal(partial.outcome, "unknown");
  assert.equal(partial.completedCount, 1);
  assert.equal(partial.totalCount, 2);
  assert.equal(batch.calls.length, 1);
  const lost = fixture(
    new NativeRpcError("unknown_outcome", "Lost reply after timeout", {
      dispatched: true,
      outcome: "unknown",
    }),
  );
  const error = await lost.session.callTool("macuse_act", pressRequest);
  const lostReply = assertStructured(error);
  assert.deepEqual(lostReply.error, {
    code: "unknown_outcome",
    message: "Lost reply after timeout",
  });
  assert.equal(lostReply.dispatched, true);
  assert.equal(lostReply.outcome, "unknown");
  assert.deepEqual(lostReply.steps, []);
  assert.equal(lostReply.completedCount, null);
  assert.equal(lostReply.totalCount, 1);
  assert.equal(error.details.macuse.dispatched, true);
  assert.equal(error.details.macuse.outcome, "unknown");
  assert.match(JSON.stringify(error.content), /unknown_outcome/u);
  assert.equal(lost.calls.length, 1);
  const stale = fixture(new NativeRpcError("stale_snapshot", "Unknown snapshotId."));
  const preDispatch = await stale.session.callTool("macuse_act", pressRequest);
  assert.equal(preDispatch.isError, true);
  assert.deepEqual(preDispatch.details.macuse.error, {
    code: "stale_snapshot",
    message: "Unknown snapshotId.",
  });
  assert.equal(preDispatch.details.macuse.dispatched, false);
  assert.equal(preDispatch.details.macuse.outcome, "not_dispatched");
  const waitObsError = fixture({
    matched: true,
    elapsedMs: 12,
    isError: true,
    error: { code: "permission_denied", message: "Screen Recording is not granted." },
    observation: { window: { windowId: 7 } },
  });
  const waited = await waitObsError.session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "window_present" },
    screenshot: true,
  });
  assert.equal(waited.isError, true);
  assert.equal(waited.details.macuse.matched, true);
  assert.deepEqual(waited.details.macuse.error, {
    code: "permission_denied",
    message: "Screen Recording is not granted.",
  });
});
nodeTest(
  "saveImagePath replaces by default and preserves existing files with overwrite: false",
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "macuse-export-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const data = screenshotData;
    const metadata = {
      mimeType: "image/png",
      width: 1,
      height: 1,
      cropRect: { x: 4, y: 2, width: 1, height: 1 },
      marksDrawn: 0,
      marksOmitted: 1,
    };
    const { session, calls } = fixture({ screenshot: { base64: data, ...metadata } }, cwd);
    const observe = (options = {}) =>
      session.callTool("macuse_observe", {
        windowId: 7,
        cropRect: { x: 4, y: 2, width: 3, height: 1 },
        annotate: true,
        saveImagePath: "image.png",
        ...options,
      });
    const result = await observe();
    assert.equal(result.isError, false);
    assert.ok(result.content.some((p) => p.type === "image" && p.data === data));
    assert.deepEqual(result.details.macuse.screenshot, metadata);
    const path = join(cwd, "image.png");
    const structured = assertStructured(result);
    assert.deepEqual(structured.screenshot, metadata);
    assert.equal(structured.image, undefined);
    assert.equal(structured.savedImage?.path, path);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(path), Buffer.from(data, "base64"));
    assert.equal(calls[0]?.params.saveImagePath, undefined);
    assert.equal(calls[0]?.params.screenshot, true);
    const acted = await session.callTool("macuse_act", {
      windowId: 7,
      ...pressRequest,
      showsCursor: true,
      saveImagePath: "after.png",
    });
    assert.equal(acted.isError, false);
    assert.equal(calls[1]?.params.screenshotAfter, true);
    assert.equal(calls[1].params.showsCursor, true);
    assert.deepEqual(await readFile(join(cwd, "after.png")), Buffer.from(data, "base64"));
    assert.equal(structured.savedImage.sha256, hash("sha256", Buffer.from(data, "base64")));
    await writeFile(path, "previous");
    const refused = assertStructured(await observe({ overwrite: false }));
    assert.equal(refused.isError, true);
    assert.match(refused.error?.message ?? "", /Screenshot export failed/u);
    assert.equal(refused.savedImage, null);
    assert.deepEqual(refused.screenshot, metadata);
    assert.equal(await readFile(path, "utf8"), "previous");
    assert.equal((await observe()).isError, false);
    assert.deepEqual(await readFile(path), Buffer.from(data, "base64"));
    const exclusive = await observe({ saveImagePath: "new.png", overwrite: false });
    assert.equal(exclusive.isError, false);
    assert.equal((await stat(join(cwd, "new.png"))).mode & 0o777, 0o600);
    const waitFixture = fixture(
      { matched: true, screenshot: { base64: data, mimeType: "image/png", width: 1, height: 1 } },
      cwd,
    );
    const waited = await waitFixture.session.callTool("macuse_wait", {
      snapshotId: "win-snap-1",
      condition: { kind: "window_present" },
      screenshotFormat: "png",
      screenshotQuality: 0.9,
      maxImageDimension: 1024,
      showsCursor: true,
      saveImagePath: "waited.png",
    });
    assert.equal(waited.isError, false, JSON.stringify(waited.content));
    const [firstWaitCall] = waitFixture.calls;
    assert.ok(firstWaitCall !== undefined);
    assert.equal(firstWaitCall.params.screenshot, true);
    assert.equal(firstWaitCall.params.showsCursor, true);
    assert.equal(firstWaitCall.params.snapshotId, "win-snap-1");
    assert.equal(firstWaitCall.params.screenshotFormat, "png");
    assert.equal(firstWaitCall.params.screenshotQuality, 0.9);
    assert.equal(firstWaitCall.params.maxImageDimension, 1024);
    assert.equal(firstWaitCall.params.saveImagePath, "waited.png");
    assert.deepEqual(await readFile(join(cwd, "waited.png")), Buffer.from(data, "base64"));
    const waitedOverrideFalse = await waitFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: { kind: "window_present" },
      screenshot: false,
      screenshotFormat: "png",
      saveImagePath: "waited-override.png",
    });
    assert.equal(waitedOverrideFalse.isError, false, JSON.stringify(waitedOverrideFalse.content));
    assert.equal(waitFixture.calls[1]?.params.screenshot, true);
    assert.deepEqual(await readFile(join(cwd, "waited-override.png")), Buffer.from(data, "base64"));
    const waitedBare = await waitFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: { kind: "window_present" },
      saveImagePath: "waited-bare.png",
    });
    assert.equal(waitedBare.isError, false, JSON.stringify(waitedBare.content));
    assert.equal(waitFixture.calls[2]?.params.screenshot, true);
    assert.deepEqual(await readFile(join(cwd, "waited-bare.png")), Buffer.from(data, "base64"));
  },
);
nodeTest("image limits allow thumbnails and native sizes across capture tools", () => {
  for (const maxImageDimension of [1, 128, 8193, Number.MAX_SAFE_INTEGER]) {
    for (const [tool, params] of /** @type {const} */ ([
      ["macuse_observe", { windowId: 7, screenshot: true }],
      ["macuse_act", { ...pressRequest, screenshotAfter: true }],
      ["macuse_wait", { windowId: 7, condition: { kind: "window_present" }, screenshot: true }],
    ])) {
      const input = validatedInput(tool, { ...params, maxImageDimension });
      assert.equal(input.maxImageDimension, maxImageDimension);
    }
  }
});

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
  assert.equal(found.calls[0]?.params.screenshot, true);
  assert.equal(found.calls[0].params.ocr, "text");
  const path = join(cwd, "error.png");
  assert.equal(saved.savedImage?.path, path);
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
      { pid: 42, condition: { kind: "window_absent" }, ocr: true },
      { pid: 42, condition: { kind: "window_absent" }, ocr: "text" },
      { pid: 42, condition: { kind: "window_present" }, ocr: "invalid" },
      { windowId: 7, condition: { kind: "window_present" }, screenshotFormat: "webp" },
      { windowId: 7, condition: { kind: "window_present" }, screenshotQuality: 0 },
      { windowId: 7, condition: { kind: "window_present" }, screenshotQuality: 1.1 },
      ...[0, 1.5, Number.MAX_SAFE_INTEGER + 1].map((maxImageDimension) => ({
        windowId: 7,
        condition: { kind: "window_present" },
        maxImageDimension,
      })),
    ]) {
      const result = await session.callTool("macuse_wait", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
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
    assert.equal(surfaceRefused.details.macuse.dispatched, false);
    assert.equal(surfaceRefused.details.macuse.outcome, "not_dispatched");
    assert.equal(surfaceRefused.details.macuse.savedImage, undefined);
    assert.doesNotMatch(
      JSON.stringify(surfaceRefused.content),
      /No PNG or JPEG screenshot was returned/u,
    );
  },
);
nodeTest("a wait timeout does not export an absent screenshot", async () => {
  const { session } = fixture({ matched: false });
  const result = await session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "window_present" },
    screenshot: true,
    saveImagePath: "missing.png",
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.equal(result.details.macuse.savedImage, undefined);
  const structured = assertStructured(result);
  assert.equal(structured.matched, false);
  assert.equal(structured.savedImage, null);
  assert.equal(structured.error, null);
});

nodeTest(
  "an invalid helper screenshot returns a structured error without image bytes",
  async () => {
    const { session } = fixture({ screenshot: { base64: "invalid", mimeType: "image/webp" } });
    const result = await session.callTool("macuse_observe", {
      windowId: 7,
      saveImagePath: "unused.png",
    });
    const structured = assertStructured(result);
    assert.equal(structured.isError, true);
    assert.deepEqual(structured.error, {
      message: "Macuse Helper returned an invalid screenshot.",
    });
    assert.deepEqual(structured.screenshot, { mimeType: "image/webp" });
    assert.equal(structured.savedImage, null);
    assert.equal(structured.image, undefined);
    assert.equal(
      result.content.some((part) => part.type === "text" && part.text.includes("export failed")),
      false,
    );
    assert.equal(
      result.content.some((part) => part.type === "image"),
      false,
    );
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
  assert.deepEqual(calls[0]?.params.actions, actions);
  assert.equal(calls[0].params.screenshotQuality, 0.7);
});
nodeTest(
  "the eight native tool schemas use plain root objects and expose eight observe scopes",
  async () => {
    const { primaryTools, recordingTools, tools } = await import("../../lib/tools.mjs");
    assert.deepEqual(
      primaryTools.map(({ name }) => name),
      ["macuse_list", "macuse_observe", "macuse_act", "macuse_wait", "macuse_reset"],
    );
    assert.deepEqual(
      recordingTools.map(({ name }) => name),
      ["macuse_record_start", "macuse_record_status", "macuse_record_stop"],
    );
    assert.ok(recordingTools.every(({ exposure }) => exposure === "deferred"));
    const wait = tools.find((spec) => spec.name === "macuse_wait");
    const observe = tools.find((spec) => spec.name === "macuse_observe");
    assert.ok(wait !== undefined && observe !== undefined);
    assert.deepEqual(wait.inputSchema.properties.scope, {
      type: "string",
      enum: ["window", "extras", "dock", "notifications", "menus", "clipboard"],
    });
    assert.deepEqual(wait.inputSchema.properties.snapshotId, { type: "string" });
    assert.deepEqual(
      wait.inputSchema.properties.screenshotFormat,
      observe.inputSchema.properties.screenshotFormat,
    );
    assert.deepEqual(
      wait.inputSchema.properties.screenshotQuality,
      observe.inputSchema.properties.screenshotQuality,
    );
    assert.deepEqual(
      wait.inputSchema.properties.maxImageDimension,
      observe.inputSchema.properties.maxImageDimension,
    );
    for (const spec of tools) {
      assert.equal(spec.inputSchema.type, "object", spec.name);
      assert.equal("anyOf" in spec.inputSchema, false, spec.name);
      assert.equal("oneOf" in spec.inputSchema, false, spec.name);
    }
    assert.deepEqual(observe.inputSchema.properties.scope, {
      type: "string",
      enum: [
        "window",
        "menubar",
        "display",
        "extras",
        "dock",
        "notifications",
        "menus",
        "clipboard",
      ],
      default: "window",
    });
  },
);

nodeTest("target schemas reject fractional numeric identifiers", () => {
  for (const [tool, input] of /** @type {const} */ ([
    ["macuse_observe", { windowId: 1, pid: 1.5 }],
    ["macuse_act", { windowId: 7, action: { type: "switch_tab", tabIndex: 1.5 } }],
    [
      "macuse_act",
      {
        windowId: 7,
        action: { type: "drag", fromX: 0, fromY: 0, toX: 1, toY: 2, toWindowId: 1.5 },
      },
    ],
    [
      "macuse_act",
      { windowId: 7, action: { type: "open_url", url: "https://example.test/", windowId: 1.5 } },
    ],
    ["macuse_observe", { displayId: 1.5 }],
  ])) {
    assert.throws(() => validatedInput(tool, input), Error, JSON.stringify(input));
  }
  for (const [branch, field] of /** @type {const} */ ([
    ["app_quit", "pid"],
    ["switch_tab", "tabIndex"],
    ["drag", "toWindowId"],
    ["open_url", "windowId"],
  ])) {
    const schema = actionBranch(branch).properties[field];
    assert.ok(isObject(schema), `${branch}.${field}`);
    assert.equal(schema.type, "number", `${branch}.${field}`);
    assert.equal(schema.multipleOf, 1, `${branch}.${field}`);
  }
});

nodeTest("clipboard waits take an optional count without targeting a window", async () => {
  const condition = { kind: "clipboard_changed" };
  const previous = { ...condition, changeCount: 0 };
  const observation = { scope: "clipboard", changeCount: 1 };
  const { session, calls } = fixture({ matched: true, observation });
  for (const input of [
    { condition },
    { scope: "clipboard", condition: previous, timeoutMs: 500 },
  ]) {
    const result = assertStructured(await session.callTool("macuse_wait", input));
    assert.deepEqual(result.observation, observation);
    assert.deepEqual(calls.at(-1), { method: "wait", params: input });
  }
  const wait = { type: "wait", condition: previous };
  const sleep = { type: "sleep", ms: 0 };
  const pin = { type: "wait", condition: { kind: "window_present", snapshotId: "s" } };
  const read = { type: "read_text", ref: { role: "AXTextArea" } };
  for (const input of [
    { actions: [sleep, wait] },
    { app: "Fixture", windowTitle: "Draft", actions: [wait, read] },
    { actions: [pin, wait, read] },
  ]) {
    assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
  }
  for (const input of [
    { actions: [wait, read] },
    { actions: [wait, { type: "wait", condition: { kind: "window_present" } }] },
    { action: wait, observeAfter: true },
  ]) {
    assert.throws(() => validatedInput("macuse_act", input), /windowId/u);
  }
});

nodeTest("clipboard waits reject mixed scopes and content options before dispatch", async () => {
  const { session, calls } = fixture({});
  const condition = { kind: "clipboard_changed" };
  const present = { kind: "window_present" };
  for (const invalid of [
    { ...condition, changeCount: 1.5 },
    { ...condition, ref: "e1" },
    { ...condition, text: "secret" },
    { ...present, changeCount: 0 },
    { kind: "anyOf", conditions: [present, condition] },
  ]) {
    const actions = [
      { type: "sleep", ms: 0 },
      { type: "wait", condition: invalid },
    ];
    const result = await session.callTool("macuse_act", { windowId: 7, actions });
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  for (const invalid of [
    { scope: "clipboard", condition: present },
    { scope: "window" },
    { windowId: 7 },
    { app: "Fixture" },
    { snapshotId: "s" },
    { includeAx: true },
    { screenshot: true },
    { ocr: true },
    { saveImagePath: "unused.png" },
  ]) {
    const result = await session.callTool("macuse_wait", { condition, ...invalid });
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest("wait forwards child-window selectors and surface element conditions", async () => {
  const { session, calls } = fixture({ matched: true });
  const inputs = [
    { windowId: 42, condition: { kind: "window_present", role: "AXSheet", title: "Save" } },
    { pid: 42, condition: { kind: "window_absent", role: "AXPopover" } },
    { scope: "extras", app: "Fixture", condition: { kind: "element_enabled" } },
    { scope: "menus", pid: 42, condition: { kind: "element_absent", title: "Copy" } },
    { scope: "dock", condition: { kind: "element_present", role: "AXDockItem" } },
    { scope: "notifications", condition: { kind: "element_value", value: "Ready" } },
    { condition: { kind: "element_absent", ref: "e2", snapshotId: "surface-snapshot" } },
  ];
  for (const input of inputs) {
    assert.equal((await session.callTool("macuse_wait", input)).isError, false);
  }
  assert.deepEqual(
    calls,
    inputs.map((params) => ({ method: "wait", params })),
  );
});

nodeTest("surface waits refuse window conditions and invalid targets before dispatch", async () => {
  const { session, calls } = fixture({});
  const condition = { kind: "element_present" };
  for (const scope of ["extras", "menus", "dock", "notifications"]) {
    for (const invalid of [
      ...["window_present", "window_absent", "title_contains", "document_contains"].map((kind) => ({
        condition: { kind, text: "Fixture" },
      })),
      { windowId: 7 },
      ...(scope === "dock" || scope === "notifications" ? [{ pid: 42 }, { app: "Fixture" }] : []),
    ]) {
      const result = await session.callTool("macuse_wait", { scope, condition, ...invalid });
      assert.equal(result.details.macuse.outcome, "not_dispatched", JSON.stringify(invalid));
    }
  }
  assert.deepEqual(calls, []);
});

nodeTest("the session forwards dock, notifications, and menus surface observations", async () => {
  const { session, calls } = fixture({
    scope: "menus",
    elements: [],
    snapshotId: "surface-snapshot",
  });
  const inputs = [
    { scope: "dock", includeBounds: true, query: "Finder" },
    { scope: "notifications", compact: true, maxDepth: 12 },
    { scope: "menus", screenshot: false, ocr: false },
    { scope: "menus", app: "Fixture" },
    { scope: "menus", pid: 42 },
  ];
  for (const input of inputs) {
    const result = await session.callTool("macuse_observe", input);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.details.macuse.snapshotId, "surface-snapshot");
  }
  assert.deepEqual(
    calls,
    inputs.map((params) => ({ method: "observe", params })),
  );
});

nodeTest(
  "all four non-window AX scopes refuse window, display, geometry, diff, and browser options",
  async () => {
    const { session, calls } = fixture({});
    for (const scope of ["extras", "dock", "notifications", "menus"]) {
      for (const invalid of [
        { windowId: 7 },
        { displayId: 1 },
        { cropRect },
        { cropRef: "e1", snapshotId: "s" },
        { annotate: true },
        { diffFromSnapshotId: "baseline" },
        { includeBrowserMetadata: true },
      ]) {
        const result = await session.callTool("macuse_observe", { scope, ...invalid });
        assert.equal(result.isError, true, `${scope} ${JSON.stringify(invalid)}`);
        assert.equal(result.details.macuse.dispatched, false);
        assert.equal(result.details.macuse.outcome, "not_dispatched");
      }
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("dock and notifications refuse app and pid owner filters before dispatch", async () => {
  const { session, calls } = fixture({});
  for (const scope of ["dock", "notifications"]) {
    for (const filter of [{ app: "Finder" }, { pid: 42 }]) {
      const result = await session.callTool("macuse_observe", { scope, ...filter });
      assert.equal(result.isError, true, `${scope} ${JSON.stringify(filter)}`);
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
      assert.match(
        result.content[0]?.type === "text" ? result.content[0].text : "",
        /does not take pid or app/,
      );
    }
  }
  assert.deepEqual(calls, []);
});

nodeTest("the session forwards surface actions with snapshotId without windowId", async () => {
  const { session, calls } = fixture({ steps: [{ status: "ok" }] });
  const surfaceActions = [
    [press, { type: "sleep", ms: 25 }],
    [
      { type: "key", ref: "e3", key: "return" },
      { type: "set_value", ref: "e3", value: "Reply text" },
      { type: "set_selected_text", ref: "e3", text: "!" },
      { type: "focus_element", ref: "e3" },
      { type: "scroll_to_visible", ref: "e3" },
      { type: "action", ref: "e4", name: "AXPress" },
    ],
  ];
  for (const actions of surfaceActions) {
    const result = await session.callTool("macuse_act", {
      snapshotId: "surface-snapshot",
      actions,
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.params.actions, surfaceActions[0]);
  assert.deepEqual(calls[1]?.params.actions, surfaceActions[1]);
});

nodeTest(
  "screen-coordinate actions forward the display for screenshot and OCR follow-ups",
  async () => {
    const { session, calls } = fixture({});
    const actions = [
      { type: "click", x: 42, y: 12 },
      { type: "drag", fromX: 0, fromY: 0, toX: 42, toY: 12 },
    ];
    for (const followUp of [{ screenshotAfter: true }, { ocrAfter: true }]) {
      const target = { displayId: 3, ...followUp };
      const result = await session.callTool("macuse_act", { actions, ...target });
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.deepEqual(calls.at(-1), {
        method: "act",
        params: { ...actionDefaults, actions, scope: "display", ...target },
      });
    }
  },
);

nodeTest(
  "observe exposes textRange and act exposes rich text and table/outline actions on plain root schemas",
  async () => {
    const { tools } = await import("../../lib/tools.mjs");
    const observe = tools.find((spec) => spec.name === "macuse_observe");
    const act = tools.find((spec) => spec.name === "macuse_act");
    assert.ok(observe && act);
    assert.equal(observe.inputSchema.type, "object");
    assert.equal("anyOf" in observe.inputSchema, false);
    assert.equal("oneOf" in observe.inputSchema, false);
    assert.equal(act.inputSchema.type, "object");
    assert.equal("anyOf" in act.inputSchema, false);
    assert.equal("oneOf" in act.inputSchema, false);
    assert.deepEqual(observe.inputSchema.properties.textRange, {
      type: "object",
      properties: {
        location: { type: "number", multipleOf: 1, minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        length: { type: "number", multipleOf: 1, minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      required: ["location", "length"],
      additionalProperties: false,
      description:
        "Read a UTF-16 character slice from rootRef (requires snapshotId and rootRef; window scope only; never reads secure fields).",
    });
    const actionSchema = act.inputSchema.properties.action;
    assert.ok(isObject(actionSchema) && Array.isArray(actionSchema.oneOf));
    /** @type {Set<string>} */
    const actionTypes = new Set();
    for (const branch of actionSchema.oneOf) {
      const properties = isObject(branch) ? branch.properties : undefined;
      const typeProp = isObject(properties) ? properties.type : undefined;
      if (isObject(typeProp) && typeof typeProp.const === "string") {
        actionTypes.add(typeProp.const);
      }
    }
    for (const expected of ["set_selected_range", "read_rows", "select_rows", "set_disclosing"]) {
      assert.ok(actionTypes.has(expected), `missing action ${expected}`);
    }
  },
);

nodeTest("observe forwards textRange slices and preserves textSlice evidence", async () => {
  const textSlice = {
    text: "🦊 Beta",
    range: { location: 6, length: 7 },
    characterCount: 28,
    selectedRange: { location: 6, length: 2 },
  };
  const { session, calls } = fixture({
    window: { windowId: 7 },
    textSlice,
    axText: "[e4] AXTextArea slice=6..13 chars=28 sel=6..8\n🦊 Beta",
  });
  const params = {
    windowId: 7,
    snapshotId: "snap-1",
    rootRef: "e4",
    textRange: { location: 6, length: 7 },
  };
  const result = await session.callTool("macuse_observe", params);
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls, [{ method: "observe", params }]);
  assert.deepEqual(result.details.macuse.textSlice, textSlice);
  assert.deepEqual(assertStructured(result).textSlice, textSlice);
  assert.equal(JSON.stringify(result.content).split(textSlice.text).length - 1, 1);
  const footer = result.content.at(-1);
  assert.equal(footer?.type, "text");
  const { text: _text, ...metadata } = textSlice;
  const data = /** @type {unknown} */ (JSON.parse(footer.text));
  assert.ok(isObject(data));
  assert.deepEqual(data.textSlice, metadata);
});

nodeTest("observe rejects invalid textRange targets and bounds before dispatch", async () => {
  const { session, calls } = fixture({});
  const validSlice = { location: 0, length: 10 };
  for (const invalid of [
    { windowId: 7, snapshotId: "s", textRange: validSlice },
    { windowId: 7, snapshotId: "s", rootRef: "", textRange: validSlice },
    { windowId: 7, rootRef: "e4", textRange: validSlice },
    { windowId: 7, snapshotId: "", rootRef: "e4", textRange: validSlice },
    { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: -1, length: 5 } },
    { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: 0, length: -1 } },
    { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: 1.5, length: 5 } },
    { windowId: 7, snapshotId: "s", rootRef: "e4", textRange: { location: 0 } },
    {
      windowId: 7,
      snapshotId: "s",
      rootRef: "e4",
      textRange: { location: 0, length: 5, extra: 1 },
    },
    { scope: "menubar", pid: 7, snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { scope: "display", snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { windowId: 7, displayId: 1, snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { scope: "extras", snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { scope: "dock", snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { scope: "notifications", snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { scope: "menus", snapshotId: "s", rootRef: "e4", textRange: validSlice },
    { ...clipboardRead, snapshotId: "s", rootRef: "e4", textRange: validSlice },
  ]) {
    const result = await session.callTool("macuse_observe", invalid);
    assert.equal(result.isError, true, JSON.stringify(invalid));
    assert.equal(result.details.macuse.dispatched, false);
    assert.equal(result.details.macuse.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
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
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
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
    assert.deepEqual(setValueBranch.properties.value, {
      type: ["string", "number", "boolean"],
    });
    assert.deepEqual(setValueBranch.properties.verify, {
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
      calls.map((call) => call.params.actions),
      validActions.map((action) => [action]),
    );

    for (const badValue of [null, { nested: true }, [1], Number.POSITIVE_INFINITY]) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        snapshotId: "snap-1",
        action: { type: "set_value", ref: "e4", value: badValue },
      });
      assert.equal(result.isError, true, JSON.stringify(badValue));
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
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
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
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
    assert.equal(failed.details.macuse.dispatched, true);
    assert.deepEqual(failed.details.macuse.error, {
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

nodeTest(
  "act.observeOptions shares the canonical observe option schema without target or scope overrides",
  async () => {
    const { observeOptionProperties, tools } = await import("../../lib/tools.mjs");
    const observe = tools.find((spec) => spec.name === "macuse_observe");
    const act = tools.find((spec) => spec.name === "macuse_act");
    assert.ok(observe && act);
    const observeOptions = act.inputSchema.properties.observeOptions;
    assert.ok(isObject(observeOptions) && isObject(observeOptions.properties));
    assert.equal(observeOptions.type, "object");
    assert.equal(observeOptions.additionalProperties, false);
    const expectedKeys = Object.keys(observeOptionProperties).sort();
    assert.ok(expectedKeys.includes("role"));
    assert.ok(expectedKeys.includes("matchMode"));
    assert.deepEqual(Object.keys(observeOptions.properties).sort(), expectedKeys);
    for (const key of expectedKeys) {
      assert.deepEqual(observeOptions.properties[key], observeOptionProperties[key], key);
      assert.deepEqual(observeOptions.properties[key], observe.inputSchema.properties[key], key);
    }
    for (const forbidden of [
      "scope",
      "windowId",
      "pid",
      "app",
      "displayId",
      "clipboard",
      "safetyNote",
      "timeoutMs",
      "includeAx",
      "screenshot",
      "ocr",
    ]) {
      assert.equal(forbidden in observeOptions.properties, false, forbidden);
    }
  },
);

nodeTest(
  "act observeOptions applies optimized defaults and defaults snapshotId for ref options",
  async () => {
    const { session, calls } = fixture({ steps: [{ status: "ok" }] });
    const base = { windowId: 7, snapshotId: "snap-1", action: press };

    const axCases = [
      { compact: false },
      { interactiveOnly: true },
      { includeBounds: true },
      { query: "Save" },
      { role: "AXButton" },
      { matchMode: "exact" },
      { role: "AXButton", query: "Save", matchMode: "prefix" },
      { rootRef: "e2" },
      { rootRef: "e4", textRange: { location: 0, length: 5 } },
      { diffFromSnapshotId: "snap-1" },
      { maxDepth: 8 },
      { maxElements: 100 },
      { enableManualAX: true },
    ];
    for (const observeOptions of axCases) {
      const result = await session.callTool("macuse_act", { ...base, observeOptions });
      assert.equal(result.isError, false, JSON.stringify(observeOptions));
      assert.equal(calls.at(-1)?.params.observeAfter, true, JSON.stringify(observeOptions));
      assert.equal(calls.at(-1)?.params.screenshotAfter, undefined, JSON.stringify(observeOptions));
      assert.deepEqual(calls.at(-1)?.params.observeOptions, observeOptions);
    }

    const annotated = await session.callTool("macuse_act", {
      ...base,
      observeOptions: { annotate: true, interactiveOnly: true },
    });
    assert.equal(annotated.isError, false);
    assert.equal(calls.at(-1)?.params.observeAfter, true);
    assert.equal(calls.at(-1)?.params.screenshotAfter, true);

    for (const input of [
      { ...base, observeOptions: { cropRef: "e2" } },
      { ...base, observeOptions: { cropRect }, observeAfter: false },
      { ...base, observeOptions: { cropRect }, screenshotAfter: false },
      {
        windowId: 7,
        action: { type: "key", key: "return" },
        observeOptions: { cropRef: "e2", snapshotId: "snap-1" },
      },
    ]) {
      const result = await session.callTool("macuse_act", input);
      assert.equal(result.isError, false, JSON.stringify(input));
      assert.equal(calls.at(-1)?.params.screenshotAfter, true);
      assert.notEqual(calls.at(-1)?.params.observeAfter, true);
    }

    const browserOnly = await session.callTool("macuse_act", {
      ...base,
      observeAfter: false,
      observeOptions: { includeBrowserMetadata: true },
    });
    assert.equal(browserOnly.isError, false);
    assert.equal(calls.at(-1)?.params.observeAfter, false);
    assert.equal(calls.at(-1)?.params.screenshotAfter, undefined);

    const annotateFalse = await session.callTool("macuse_act", {
      ...base,
      observeAfter: false,
      observeOptions: { annotate: false },
    });
    assert.equal(annotateFalse.isError, false);
    assert.equal(calls.at(-1)?.params.observeAfter, false);
    assert.equal(calls.at(-1)?.params.screenshotAfter, undefined);
  },
);

nodeTest(
  "act rejects forbidden, contradictory, and cross-field invalid observeOptions before dispatch",
  async () => {
    const { session, calls } = fixture({});
    const base = { windowId: 7, action: { type: "press", ref: { text: "Save" } } };
    for (const invalid of [
      // Retargeting / forbidden keys inside observeOptions
      { ...base, observeOptions: { scope: "display" } },
      { ...base, observeOptions: { windowId: 99 } },
      { ...base, observeOptions: { pid: 42 } },
      { ...base, observeOptions: { app: "Finder" } },
      { ...base, observeOptions: { displayId: 1 } },
      { ...base, observeOptions: { clipboard: { format: "text" } } },
      { ...base, observeOptions: { safetyNote: "nested" } },
      { ...base, observeOptions: { timeoutMs: 1000 } },
      { ...base, observeOptions: { includeAx: true } },
      { ...base, observeOptions: { screenshot: true } },
      { ...base, observeOptions: { ocr: true } },
      // Explicit observeAfter: false conflicts with AX options
      { ...base, observeAfter: false, observeOptions: { compact: false } },
      { ...base, observeAfter: false, observeOptions: { interactiveOnly: true } },
      { ...base, observeAfter: false, observeOptions: { includeBounds: true } },
      { ...base, observeAfter: false, observeOptions: { query: "Save" } },
      { ...base, observeAfter: false, observeOptions: { role: "AXButton" } },
      { ...base, observeAfter: false, observeOptions: { matchMode: "exact" } },
      { ...base, snapshotId: "snap-1", observeAfter: false, observeOptions: { rootRef: "e2" } },
      {
        ...base,
        snapshotId: "snap-1",
        observeAfter: false,
        observeOptions: { rootRef: "e4", textRange: { location: 0, length: 5 } },
      },
      { ...base, observeAfter: false, observeOptions: { diffFromSnapshotId: "snap-1" } },
      { ...base, observeAfter: false, observeOptions: { maxDepth: 10 } },
      { ...base, observeAfter: false, observeOptions: { maxElements: 100 } },
      { ...base, observeAfter: false, observeOptions: { enableManualAX: true } },
      { ...base, observeAfter: false, observeOptions: { annotate: true } },
      // Invalid role and matchMode filter values
      { ...base, observeOptions: { role: "" } },
      { ...base, observeOptions: { role: 42 } },
      { ...base, observeOptions: { matchMode: "regex" } },
      { ...base, observeOptions: { matchMode: "" } },
      { ...base, observeOptions: { matchMode: true } },
      // Cross-field validation failures
      { ...base, observeOptions: { cropRef: "e2" } },
      { ...base, snapshotId: "snap-1", observeOptions: { cropRef: "e2", snapshotId: "" } },
      { ...base, snapshotId: "snap-1", observeOptions: { cropRef: "e2", cropRect } },
      { ...base, observeOptions: { cropRect: { ...cropRect, y: Infinity } } },
      { ...base, observeOptions: { rootRef: "e2" } },
      { ...base, snapshotId: "snap-1", observeOptions: { rootRef: "" } },
      { ...base, snapshotId: "snap-1", observeOptions: { rootRef: "e2", snapshotId: "" } },
      { ...base, snapshotId: "snap-1", observeOptions: { textRange: { location: 0, length: 5 } } },
      {
        ...base,
        observeOptions: { rootRef: "e4", textRange: { location: 0, length: 5 } },
      },
      {
        ...base,
        snapshotId: "snap-1",
        observeOptions: { rootRef: "e4", textRange: { location: -1, length: 5 } },
      },
      { ...base, observeOptions: { diffFromSnapshotId: "" } },
    ]) {
      const result = await session.callTool("macuse_act", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("act rejects window-only observeOptions when displayId targets a display", async () => {
  const { session, calls } = fixture({});
  const action = { type: "sleep", ms: 0 };
  for (const observeOptions of [
    { annotate: true },
    { diffFromSnapshotId: "baseline" },
    { includeBrowserMetadata: true },
    { rootRef: "e2" },
    { rootRef: "e2", textRange: { location: 0, length: 1 } },
    { cropRef: { role: "AXButton" } },
    { cropRef: "e2" },
  ]) {
    const result = await session.callTool("macuse_act", {
      displayId: 1,
      action,
      observeOptions,
    });
    assert.equal(
      assertStructured(result).outcome,
      "not_dispatched",
      JSON.stringify(observeOptions),
    );
  }
  assert.deepEqual(calls, []);
  const allowed = { displayId: 1, action, observeOptions: { cropRect }, ocrAfter: "text" };
  assert.equal((await session.callTool("macuse_act", allowed)).isError, false);
  assert.equal(calls.length, 1);
});

nodeTest("act keeps window observation options when displayId is also present", async () => {
  const { session, calls } = fixture({});
  for (const target of [{ windowId: 7 }, { pid: 42 }, { app: "Fixture" }, { snapshotId: "s" }]) {
    const observeOptions = {
      annotate: true,
      includeBrowserMetadata: true,
      ...("snapshotId" in target ? { rootRef: "e2" } : {}),
    };
    const result = await session.callTool("macuse_act", {
      ...target,
      displayId: 1,
      actions: [{ type: "sleep", ms: 0 }],
      observeOptions,
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(calls.at(-1)?.params.observeOptions, observeOptions);
  }
});

nodeTest(
  "surface sleep with settleMs forwards snapshotId without windowId and preserves settle evidence",
  async () => {
    const settle = { reason: "quiet", elapsedMs: 105 };
    const { session, calls } = fixture({ steps: [{ type: "sleep", status: "ok" }], settle });
    const result = await session.callTool("macuse_act", {
      snapshotId: "dock-snapshot",
      action: { type: "sleep", ms: 1 },
      settleMs: 100,
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.params, {
      snapshotId: "dock-snapshot",
      ...actionDefaults,
      actions: [{ type: "sleep", ms: 1 }],
      settleMs: 100,
    });
    assert.deepEqual(result.details.macuse.settle, settle);
  },
);

nodeTest(
  "pre-dispatch target_changed refusals from act report not_dispatched without replay warning",
  async () => {
    const mismatched = fixture(
      new NativeRpcError("target_changed", "Diff window, process or menu bar changed."),
    );
    const result = await mismatched.session.callTool("macuse_act", {
      windowId: 7,
      snapshotId: "snap-a",
      action: { type: "sleep", ms: 1 },
      observeOptions: { diffFromSnapshotId: "snap-b" },
    });
    assert.equal(result.isError, true);
    assert.deepEqual(result.details.macuse.error, {
      code: "target_changed",
      message: "Diff window, process or menu bar changed.",
    });
    assert.equal(result.details.macuse.dispatched, false);
    assert.equal(result.details.macuse.outcome, "not_dispatched");
    assert.equal(
      result.content.some(
        (p) => p.type === "text" && p.text.includes("Never automatically replay"),
      ),
      false,
    );
  },
);

nodeTest(
  "observe exposes and forwards role and matchMode across AX scopes and rejects invalid values",
  async () => {
    const { tools } = await import("../../lib/tools.mjs");
    const observe = tools.find((spec) => spec.name === "macuse_observe");
    const wait = tools.find((spec) => spec.name === "macuse_wait");
    assert.ok(observe && wait);
    const observeRole = observe.inputSchema.properties.role;
    const observeMatchMode = observe.inputSchema.properties.matchMode;
    assert.ok(isObject(observeRole) && isObject(observeMatchMode));
    assert.equal(observeRole.type, "string");
    assert.equal(observeRole.minLength, 1);
    assert.deepEqual(observeMatchMode.enum, ["contains", "exact", "prefix"]);
    assert.equal(observeMatchMode.default, "contains");
    const waitCondition = wait.inputSchema.properties.condition;
    assert.ok(isObject(waitCondition) && isObject(waitCondition.properties));
    const waitMatchMode = waitCondition.properties.matchMode;
    assert.ok(isObject(waitMatchMode));
    assert.deepEqual(waitMatchMode.enum, ["contains", "exact", "prefix"]);

    const { session, calls } = fixture({ snapshotId: "s", elements: [] });
    const validInputs = [
      { windowId: 7, role: "AXButton", query: "Save", matchMode: "exact" },
      { windowId: 7, scope: "menubar", role: "AXMenuItem", query: "Export", matchMode: "prefix" },
      { scope: "extras", role: "AXMenuBarItem", query: "Wi-Fi", matchMode: "contains" },
      { scope: "dock", role: "AXDockItem", query: "Finder", matchMode: "exact" },
      { scope: "notifications", role: "AXButton", query: "Reply", matchMode: "prefix" },
      { scope: "menus", role: "AXMenuItem", query: "Copy", matchMode: "exact" },
      { windowId: 7, query: "" },
    ];
    for (const input of validInputs) {
      const result = await session.callTool("macuse_observe", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(
      calls,
      validInputs.map((params) => ({ method: "observe", params })),
    );

    const invalidSession = fixture({});
    for (const invalid of [
      { windowId: 7, role: "" },
      { windowId: 7, role: 42 },
      { windowId: 7, matchMode: "regex" },
      { windowId: 7, matchMode: "" },
      { windowId: 7, matchMode: true },
      { ...clipboardRead, role: "AXButton" },
      { ...clipboardRead, matchMode: "exact" },
    ]) {
      const result = await invalidSession.session.callTool("macuse_observe", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
    }
    assert.deepEqual(invalidSession.calls, []);
  },
);

nodeTest(
  "wait forwards condition.matchMode on element_* conditions with text and refuses invalid uses",
  async () => {
    const { session, calls } = fixture({ matched: true });
    const validInputs = [
      {
        windowId: 7,
        condition: { kind: "element_present", role: "AXButton", text: "Save", matchMode: "exact" },
      },
      {
        windowId: 7,
        condition: { kind: "element_absent", text: "Loading", matchMode: "prefix" },
      },
      {
        scope: "menus",
        pid: 42,
        condition: { kind: "element_enabled", text: "Copy", matchMode: "contains" },
      },
      {
        windowId: 7,
        condition: {
          kind: "element_value",
          text: "status",
          matchMode: "prefix",
          value: "Ready",
        },
      },
    ];
    for (const input of validInputs) {
      const result = await session.callTool("macuse_wait", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(
      calls,
      validInputs.map((params) => ({ method: "wait", params })),
    );

    const invalidSession = fixture({});
    for (const invalid of [
      { windowId: 7, condition: { kind: "element_present", matchMode: "exact" } },
      { windowId: 7, condition: { kind: "element_present", title: "Save", matchMode: "exact" } },
      {
        windowId: 7,
        condition: { kind: "element_present", text: "Save", matchMode: "regex" },
      },
      { windowId: 7, condition: { kind: "window_present", matchMode: "exact" } },
      { windowId: 7, condition: { kind: "window_absent", matchMode: "prefix" } },
      {
        windowId: 7,
        condition: { kind: "title_contains", text: "Report", matchMode: "exact" },
      },
      {
        windowId: 7,
        condition: { kind: "document_contains", text: "file://", matchMode: "prefix" },
      },
    ]) {
      const result = await invalidSession.session.callTool("macuse_wait", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
    }
    assert.deepEqual(invalidSession.calls, []);
  },
);

nodeTest(
  "observe preserves conditional maxDepth omission and forwards truncatedReasons and visitedCount",
  async () => {
    const { tools } = await import("../../lib/tools.mjs");
    const observe = tools.find((spec) => spec.name === "macuse_observe");
    assert.ok(observe);
    const maxDepth = observe.inputSchema.properties.maxDepth;
    assert.ok(isObject(maxDepth));
    assert.equal(maxDepth.type, "integer");
    assert.equal(maxDepth.minimum, 1);
    assert.equal(maxDepth.maximum, 120);
    assert.equal("default" in maxDepth, false);

    const { session, calls } = fixture({
      window: { windowId: 7 },
      snapshotId: "s1",
      elements: [{ ref: "e1", role: "AXButton", title: "Authorize" }],
      truncated: true,
      truncatedReasons: ["visit_limit", "max_depth"],
      visitedCount: 50_000,
      axText: '[e1] AXButton "Authorize"',
    });
    const result = await session.callTool("macuse_observe", {
      windowId: 7,
      query: "Authorize",
      maxElements: 30,
    });
    assert.equal(result.isError, false);
    assert.deepEqual(calls, [
      { method: "observe", params: { windowId: 7, query: "Authorize", maxElements: 30 } },
    ]);
    assert.equal(result.details.macuse.truncated, true);
    assert.deepEqual(result.details.macuse.truncatedReasons, ["visit_limit", "max_depth"]);
    assert.equal(result.details.macuse.visitedCount, 50_000);
    const footer = result.content.at(-1);
    assert.ok(footer?.type === "text");
    const metadata = /** @type {unknown} */ (JSON.parse(footer.text));
    assert.ok(isObject(metadata));
    assert.deepEqual(metadata.truncatedReasons, ["visit_limit", "max_depth"]);
    assert.equal(metadata.visitedCount, 50_000);

    const waitFixture = fixture({
      matched: false,
      elapsedMs: 1000,
      observation: {
        window: { windowId: 7 },
        element: null,
        truncated: true,
        truncatedReasons: ["timeout"],
        visitedCount: 12_345,
      },
    });
    const waitResult = await waitFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: { kind: "element_present", role: "AXButton", title: "Authorize" },
      timeoutMs: 1000,
    });
    assert.equal(waitResult.isError, false);
    assert.deepEqual(waitResult.details.macuse.observation, {
      window: { windowId: 7 },
      element: null,
      truncated: true,
      truncatedReasons: ["timeout"],
      visitedCount: 12_345,
    });
  },
);

nodeTest(
  "wait exposes window_title, window_url, and anyOf on a plain root schema without nested anyOf",
  async () => {
    const { tools } = await import("../../lib/tools.mjs");
    const wait = tools.find((spec) => spec.name === "macuse_wait");
    assert.ok(wait !== undefined);
    assert.equal(wait.inputSchema.type, "object");
    assert.equal("anyOf" in wait.inputSchema, false);
    assert.equal("oneOf" in wait.inputSchema, false);
    const conditionSchema = wait.inputSchema.properties.condition;
    assert.ok(isObject(conditionSchema) && isObject(conditionSchema.properties));
    const ordered = actionBranch("wait");
    for (const field of ["condition", "timeoutMs", "intervalMs"]) {
      assert.deepEqual(ordered.properties[field], wait.inputSchema.properties[field]);
    }
    assert.equal("anyOf" in conditionSchema, false);
    assert.equal("oneOf" in conditionSchema, false);
    const kindSchema = conditionSchema.properties.kind;
    assert.ok(isObject(kindSchema) && Array.isArray(kindSchema.enum));
    for (const expected of ["window_title", "window_url", "ui_changed", "anyOf"]) {
      assert.ok(kindSchema.enum.includes(expected), `missing kind ${expected}`);
    }
    const conditionsSchema = conditionSchema.properties.conditions;
    assert.ok(isObject(conditionsSchema) && isObject(conditionsSchema.items));
    assert.equal(conditionsSchema.minItems, 2);
    assert.equal(conditionsSchema.maxItems, undefined);
    const leafProps = isObject(conditionsSchema.items.properties)
      ? conditionsSchema.items.properties
      : undefined;
    const leafKind =
      leafProps !== undefined && isObject(leafProps.kind) ? leafProps.kind : undefined;
    assert.ok(leafKind !== undefined && Array.isArray(leafKind.enum));
    assert.equal(leafKind.enum.includes("anyOf"), false);
    assert.ok(leafKind.enum.includes("window_title"));
    assert.ok(leafKind.enum.includes("window_url"));
    assert.ok(leafKind.enum.includes("ui_changed"));
  },
);

nodeTest(
  "ui_changed accepts window baselines, refs and roles, including inside anyOf",
  async () => {
    const { session, calls } = fixture({ matched: true });
    const change = { kind: "ui_changed", snapshotId: "previous", ref: "e1", role: "AXButton" };
    const anyOf = { kind: "anyOf", conditions: [change, { kind: "window_present" }] };
    for (const params of [
      { windowId: 7, condition: { kind: "ui_changed" } },
      { scope: "window", windowId: 7, condition: change },
      { snapshotId: "previous", condition: { kind: "ui_changed" } },
      { windowId: 7, condition: anyOf },
    ]) {
      const result = await session.callTool("macuse_wait", params);
      assert.equal(result.isError, false);
      assert.deepEqual(calls.at(-1), { method: "wait", params });
    }
  },
);

nodeTest("ui_changed rejects surface scopes and text filters before dispatch", async () => {
  const { session, calls } = fixture({});
  const change = { kind: "ui_changed" };
  const composite = (/** @type {object} */ leaf) => ({
    kind: "anyOf",
    conditions: [{ kind: "element_present" }, leaf],
  });
  for (const scope of ["extras", "dock", "notifications", "menus"]) {
    for (const condition of [change, composite(change)]) {
      const result = await session.callTool("macuse_wait", { scope, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
    }
  }
  for (const filter of [
    { text: "Save" },
    { matchMode: "exact" },
    { title: "Title" },
    { value: false },
  ]) {
    const invalid = { ...change, ...filter };
    for (const condition of [invalid, composite(invalid)]) {
      const result = await session.callTool("macuse_wait", { windowId: 7, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
    }
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "wait forwards window_title, window_url, and anyOf and preserves matchedIndex and timedOut",
  async () => {
    const matchedCondition = { kind: "window_url", text: "/complete", matchMode: "contains" };
    const matchedFixture = fixture({
      matched: true,
      matchedIndex: 1,
      matchedCondition,
      elapsedMs: 42,
      observation: {
        window: { windowId: 7 },
        url: "https://app.example.com/complete",
        urlSource: "AXURL",
      },
    });
    const validInputs = [
      { windowId: 7, condition: { kind: "window_title", text: "Dashboard" } },
      {
        windowId: 7,
        condition: { kind: "window_title", text: "Settings", matchMode: "exact" },
      },
      {
        windowId: 7,
        condition: { kind: "window_url", text: "https://example.com/", matchMode: "prefix" },
      },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "window_title", text: "Done", matchMode: "exact" },
            matchedCondition,
          ],
        },
      },
      {
        scope: "menus",
        pid: 42,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", role: "AXMenuItem", title: "Copy" },
            { kind: "element_absent", role: "AXMenuItem", title: "Loading" },
          ],
        },
      },
    ];
    for (const input of validInputs) {
      const result = await matchedFixture.session.callTool("macuse_wait", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(
      matchedFixture.calls,
      validInputs.map((params) => ({ method: "wait", params })),
    );
    const anyOfResult = await matchedFixture.session.callTool("macuse_wait", validInputs[3]);
    assert.equal(anyOfResult.details.macuse.matched, true);
    assert.equal(anyOfResult.details.macuse.matchedIndex, 1);
    assert.deepEqual(anyOfResult.details.macuse.matchedCondition, matchedCondition);

    const timedOutFixture = fixture({
      matched: false,
      timedOut: true,
      elapsedMs: 1000,
      observation: {
        window: { windowId: 7 },
        truncated: true,
        truncatedReasons: ["timeout"],
        visitedCount: 400,
      },
    });
    const timedOutResult = await timedOutFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: {
        kind: "anyOf",
        conditions: [
          { kind: "element_present", title: "Success" },
          { kind: "element_absent", title: "Spinner" },
        ],
      },
      screenshot: true,
      saveImagePath: "timeout-never.png",
    });
    assert.equal(timedOutResult.isError, false);
    assert.equal(timedOutResult.details.macuse.matched, false);
    assert.equal(timedOutResult.details.macuse.timedOut, true);
    assert.equal(timedOutResult.details.macuse.savedImage, undefined);
    assert.deepEqual(timedOutResult.details.macuse.observation, {
      window: { windowId: 7 },
      truncated: true,
      truncatedReasons: ["timeout"],
      visitedCount: 400,
    });
  },
);

nodeTest("long waits and large ordered batches survive validation intact", () => {
  const condition = {
    kind: "anyOf",
    conditions: Array.from({ length: 11 }, (_, index) => ({
      kind: "element_present",
      title: `Item ${index}`,
    })),
  };
  const wait = { condition, timeoutMs: Number.MAX_SAFE_INTEGER };
  const input = { windowId: 7, ...wait };
  assert.deepEqual(validatedInput("macuse_wait", input), input);
  const actions = [
    ...Array.from({ length: 200 }, (_, index) => ({ type: "sleep", ms: 60_001 + index })),
    { type: "wait", ...wait },
  ];
  assert.deepEqual(validatedInput("macuse_act", { windowId: 7, actions }).actions, actions);
  for (const ms of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validatedInput("macuse_act", { action: { type: "sleep", ms } }));
    assert.throws(() => validatedInput("macuse_wait", { ...input, timeoutMs: ms }));
  }
});

nodeTest(
  "wait refuses invalid window_title, window_url, and anyOf inputs before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { windowId: 7, condition: { kind: "window_title" } },
      { windowId: 7, condition: { kind: "window_title", text: "" } },
      { windowId: 7, condition: { kind: "window_title", text: "Done", matchMode: "regex" } },
      { windowId: 7, condition: { kind: "window_url" } },
      { windowId: 7, condition: { kind: "window_url", text: "" } },
      { windowId: 7, condition: { kind: "title_contains" } },
      { windowId: 7, condition: { kind: "document_contains" } },
      { windowId: 7, condition: { kind: "element_value", title: "Status" } },
      { scope: "menus", condition: { kind: "window_title", text: "Done" } },
      { scope: "dock", condition: { kind: "window_url", text: "https://example.com" } },
      { windowId: 7, condition: { kind: "anyOf" } },
      { windowId: 7, condition: { kind: "anyOf", conditions: [] } },
      { windowId: 7, condition: { kind: "anyOf", conditions: [{ kind: "window_present" }] } },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "window_present" },
            {
              kind: "anyOf",
              conditions: [
                { kind: "element_present", title: "A" },
                { kind: "element_present", title: "B" },
              ],
            },
          ],
        },
      },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          text: "outer-field",
          conditions: [{ kind: "window_present" }, { kind: "element_present", title: "OK" }],
        },
      },
      {
        windowId: 7,
        condition: {
          kind: "element_present",
          conditions: [
            { kind: "element_present", title: "A" },
            { kind: "element_present", title: "B" },
          ],
        },
      },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", title: "OK" },
            { kind: "window_title", text: "" },
          ],
        },
      },
      {
        scope: "extras",
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", title: "Wi-Fi" },
            { kind: "window_url", text: "https://example.com" },
          ],
        },
      },
      {
        pid: 42,
        condition: {
          kind: "anyOf",
          conditions: [{ kind: "window_absent", role: "AXSheet" }, { kind: "window_absent" }],
        },
        saveImagePath: "absent.png",
      },
    ]) {
      const result = await session.callTool("macuse_wait", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse.dispatched, false);
      assert.equal(result.details.macuse.outcome, "not_dispatched");
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "request queue classification matches native/Protocol.swift read methods and actions",
  () => {
    const swift = readFileSync(new URL("../../native/Protocol.swift", import.meta.url), "utf8");
    const actionMatch = /func isReadAction\(_ kind: String\) -> Bool \{[\s\S]*?case ([^:]+):/u.exec(
      swift,
    );
    const actionCase = actionMatch?.[1];
    assert.ok(actionCase !== undefined && actionCase !== "");
    const swiftReadActions = [...actionCase.matchAll(/"([^"]+)"/gu)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    );
    const methodMatch = /var isRead: Bool \{[\s\S]*?case ([^:]+): return true/u.exec(swift);
    const methodCase = methodMatch?.[1];
    assert.ok(methodCase !== undefined && methodCase !== "");
    const swiftReadMethods = [...methodCase.matchAll(/"([^"]+)"/gu)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    );
    const nonExclusiveMatch = swift.matchAll(
      /let (?:isWait|tracing) = request\.method == "([^"]+)"/gu,
    );
    const swiftNonExclusive = [...nonExclusiveMatch].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    );
    const compare = (/** @type {string} */ left, /** @type {string} */ right) =>
      left.localeCompare(right);

    assert.deepEqual([...READ_NATIVE_ACTIONS].sort(compare), [...swiftReadActions].sort(compare));
    assert.deepEqual(
      [...READ_METHODS].sort(compare),
      [...swiftReadMethods, ...swiftNonExclusive].sort(compare),
    );
    for (const method of READ_METHODS) {
      assert.equal(requestAccess(method, {}), "shared", method);
    }
    for (const method of ["reset", "record_start", "record_stop", "cancel", "unknown_method"]) {
      assert.equal(requestAccess(method, {}), "exclusive", method);
    }
    assert.equal(requestAccess("browser_page", { mutating: false }), "shared");
    assert.equal(requestAccess("browser_page", { mutating: true }), "exclusive");
    assert.equal(requestAccess("browser_page", {}), "exclusive");
    for (const type of READ_NATIVE_ACTIONS) {
      assert.equal(isReadNativeAction({ type }), true);
      assert.equal(isReadPageStep({ type }), false);
      assert.equal(isReadAction({ type }), true);
      assert.equal(requestAccess("act", { actions: [{ type }] }), "shared");
    }
    for (const type of ["page_read", "page_wait"]) {
      assert.equal(isReadNativeAction({ type }), false);
      assert.equal(isReadPageStep({ type }), true);
      assert.equal(isReadAction({ type }), true);
      assert.equal(requestAccess("act", { actions: [{ type }] }), "exclusive");
      assert.equal(sessionRequestAccess("act", { actions: [{ type }] }), "shared");
    }
    assert.equal(
      sessionRequestAccess("act", { actions: [{ type: "read_text" }, { type: "page_read" }] }),
      "exclusive",
    );
    assert.equal(requestAccess("act", { action: "read_text" }), "shared");
    assert.equal(requestAccess("act", { action: "page_read" }), "exclusive");
    assert.equal(sessionRequestAccess("act", { action: "page_read" }), "shared");
    assert.equal(requestAccess("act", { action: "click" }), "exclusive");
  },
);

nodeTest(
  "isPlainObject and validatedInput reject non-plain objects and normalize clone errors",
  () => {
    class CustomArgs {
      includeApps = false;
    }
    class NullProtoArgs extends null {}
    const nullDerived = /** @type {unknown} */ (Object.create(NullProtoArgs.prototype));
    const nullProto = /** @type {unknown} */ (Object.create(null));
    assert.ok(isPlainObject(nullProto));
    nullProto.includeApps = false;
    const nullChain = /** @type {unknown} */ (Object.create(nullProto));
    const crossRealm = /** @type {unknown} */ (runInNewContext("({ includeApps: false })"));

    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(crossRealm), true);
    for (const nonPlain of [
      null,
      undefined,
      [],
      new Date(),
      new Map(),
      new Set(),
      /abc/u,
      new Error("boom"),
      new CustomArgs(),
      nullDerived,
      nullChain,
    ]) {
      assert.equal(isPlainObject(nonPlain), false);
      assert.throws(
        () => validatedInput("macuse_list", nonPlain),
        /macuse_list arguments must be an object/u,
      );
    }
    assert.deepEqual(validatedInput("macuse_list", nullProto), { includeApps: false });
    assert.deepEqual(validatedInput("macuse_list", crossRealm), { includeApps: false });
    assert.throws(() => validatedInput("macuse_list", { query: "ok", fn: () => undefined }), {
      message: /^macuse_list: /u,
    });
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
      validatedInput("macuse_act", { snapshotId: "s", action: { type, ...extra, ref: "e1" } })
        .allowFocus,
      false,
    );
    assert.equal(
      validatedInput("macuse_act", { snapshotId: "s", action: { type, ...extra, x: 1, y: 2 } })
        .allowFocus,
      false,
    );
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "clipboard observation rejects saveImagePath unless format is png without outputPath",
  async () => {
    const { session, calls } = fixture({});
    for (const clipboard of [
      { format: "text" },
      { format: "rtf" },
      { format: "png", outputPath: "out.png" },
      { uti: "public.png" },
    ]) {
      const result = assertStructured(
        await session.callTool("macuse_observe", {
          scope: "clipboard",
          clipboard,
          saveImagePath: "saved.png",
        }),
      );
      assert.equal(result.outcome, "not_dispatched", JSON.stringify(clipboard));
      assert.match(result.error?.message ?? "", /saveImagePath.*png/u);
    }
    assert.deepEqual(calls, []);
    const valid = validatedInput("macuse_observe", {
      scope: "clipboard",
      clipboard: { format: "png" },
      saveImagePath: "saved.png",
    });
    assert.equal(valid.saveImagePath, "saved.png");
    assert.equal(valid.screenshot, undefined);
  },
);

nodeTest("clipboard observe accepts includeAx: true without forwarding it", async () => {
  const { session, calls } = fixture({ clipboardData: "hello" });
  const result = await session.callTool("macuse_observe", {
    scope: "clipboard",
    clipboard: { format: "text" },
    includeAx: true,
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls, [
    {
      method: "observe",
      params: { scope: "clipboard", clipboard: { format: "text" }, cwd: process.cwd() },
    },
  ]);
});

nodeTest(
  "standalone macuse_wait enforces non-empty snapshotId and ref with shared validation",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { snapshotId: "", condition: { kind: "window_present" } },
      { snapshotId: "", condition: { kind: "clipboard_changed" } },
      { snapshotId: "s", condition: { kind: "element_present", ref: "" } },
      { snapshotId: "s", condition: { kind: "element_present", snapshotId: "", ref: "e1" } },
      { windowId: 7, condition: { kind: "element_present", ref: "e1" } },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", snapshotId: "s", ref: "e1" },
            { kind: "element_present", ref: "e2" },
          ],
        },
      },
    ]) {
      const result = assertStructured(await session.callTool("macuse_wait", invalid));
      assert.equal(result.outcome, "not_dispatched", JSON.stringify(invalid));
      assert.equal(result.dispatched, false, JSON.stringify(invalid));
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "schema exposes list timeoutMs, act screenshotFormat default, and immutable exports",
  () => {
    const listSpec = toolByName.get("macuse_list");
    const actSpec = toolByName.get("macuse_act");
    const observeSpec = toolByName.get("macuse_observe");
    assert.ok(listSpec && actSpec && observeSpec);
    assert.deepEqual(
      listSpec.inputSchema.properties.timeoutMs,
      observeSpec.inputSchema.properties.timeoutMs,
    );
    assert.deepEqual(
      actSpec.inputSchema.properties.screenshotFormat,
      observeSpec.inputSchema.properties.screenshotFormat,
    );
    assert.equal(validatedInput("macuse_list", { timeoutMs: 250 }).timeoutMs, 250);
    assert.throws(() => validatedInput("macuse_list", { timeoutMs: 0 }));

    assert.equal(Object.isFrozen(allTools), true);
    assert.equal(Object.isFrozen(allPrimaryTools), true);
    assert.equal(Object.isFrozen(allRecordingTools), true);
    assert.equal(Object.isFrozen(sharedObserveOptions), true);
    assert.equal(Object.isFrozen(actSpec.inputSchema), true);
    assert.equal(Object.isFrozen(actSpec.inputSchema.properties), true);
    assert.equal("set" in toolByName, false);
    assert.equal("delete" in toolByName, false);
    assert.equal("clear" in toolByName, false);
    assert.throws(() => Map.prototype.set.call(toolByName, "macuse_fake", {}), TypeError);
    assert.throws(() => Map.prototype.delete.call(toolByName, "macuse_list"), TypeError);
    assert.throws(() => Map.prototype.clear.call(toolByName), TypeError);
    toolByName.forEach((_spec, _name, map) => {
      assert.equal(map, toolByName);
    });
    assert.equal(toolByName.size, allTools.length);
  },
);

nodeTest("ValidatorRegistry compiles tool schemas lazily and isolates owners", () => {
  const registry = new ValidatorRegistry();
  assert.equal(registry.compiledCount, 0);
  validatedInput("macuse_list", {}, undefined, registry);
  assert.equal(registry.compiledCount, 1);
  validatedInput("macuse_list", { includeApps: false }, undefined, registry);
  assert.equal(registry.compiledCount, 1);
  validatedInput("macuse_reset", {}, undefined, registry);
  assert.equal(registry.compiledCount, 2);
});

nodeTest(
  "MacuseSession stop is terminal, idempotent, does not deadlock on requestCode, and supports await using",
  async () => {
    let stops = 0;
    let calls = 0;
    const stopGate = Promise.withResolvers();
    /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
    const nativeClient = {
      async call() {
        calls++;
        return {};
      },
      async reset() {
        calls++;
        return { cleared: 0 };
      },
      async stop() {
        stops++;
        await stopGate.promise;
      },
      status: () => ({ running: true, activeRequests: 0 }),
    };
    const session = new MacuseSession({ nativeClient });
    const firstStop = session.stop();
    const secondStop = session.stop();
    const afterStop = assertStructured(await session.callTool("macuse_list", {}));
    const resetAfterStop = assertStructured(await session.reset());
    assert.equal(afterStop.outcome, "not_dispatched");
    assert.equal(afterStop.dispatched, false);
    assert.equal(resetAfterStop.outcome, "not_dispatched");
    stopGate.resolve(undefined);
    await Promise.all([firstStop, secondStop]);
    await session.stop();
    assert.equal(stops, 1);
    assert.equal(calls, 0);

    // Do not deadlock if an in-flight requestCode callback or its abort handler awaits stop().
    /** @type {PromiseWithResolvers<AbortSignal>} */
    const entered = Promise.withResolvers();
    const finishCode = Promise.withResolvers();
    const linked = await mkdtemp("/tmp/macuse-stop-code-");
    const previousHome = process.env.HOME;
    process.env.HOME = linked;
    try {
      const server = createServer((socket) => {
        readFrames(socket, toBrowser, (id) => {
          const body = Buffer.from(
            JSON.stringify({
              id,
              browser: "Chrome",
              tabs: [
                {
                  tabId: "7",
                  title: "T",
                  url: "https://example.org/",
                  selected: false,
                  index: 1,
                  browserWindowId: 1,
                },
              ],
              supportedActions: ["page_enter_code"],
            }),
          );
          const header = Buffer.alloc(4);
          header.writeUInt32LE(body.length);
          socket.end(Buffer.concat([header, body]));
        });
      });
      const closeCodeServer = trackServerSockets(server);
      const sockDir = await linkDirectory(true);
      server.listen(join(sockDir, "aaaaaaaaaaaaaaaa.sock"));
      await once(server, "listening");
      try {
        let codeStops = 0;
        const codeSession = new MacuseSession({
          nativeClient: {
            ...nativeClient,
            async stop() {
              codeStops++;
            },
          },
        });
        const pendingCall = codeSession.callTool(
          "macuse_act",
          {
            browserId: "aaaaaaaaaaaaaaaa",
            tabId: "7",
            action: { type: "page_enter_code", target: { ref: "otp" } },
          },
          {
            async requestCode(_host, signal) {
              entered.resolve(signal);
              await finishCode.promise;
              await codeSession.stop();
              return;
            },
          },
        );
        /** @type {NodeJS.Timeout | undefined} */
        let enterTimer;
        /** @type {AbortSignal} */
        let promptSignal;
        /** @type {Promise<never>} */
        const enterTimeout = new Promise((_, reject) => {
          enterTimer = setTimeout(() => {
            reject(new Error("Timed out waiting for requestCode"));
          }, 5_000);
        });
        try {
          promptSignal = await Promise.race([
            entered.promise,
            pendingCall.then(() => {
              throw new Error("requestCode was not invoked");
            }),
            enterTimeout,
          ]);
        } finally {
          clearTimeout(enterTimer);
        }
        /** @type {Promise<void> | undefined} */
        let reentrantStop;
        promptSignal.addEventListener(
          "abort",
          () => {
            reentrantStop = codeSession.stop();
          },
          { once: true },
        );
        const rejectedConcurrent = assertStructured(
          await codeSession.callTool(
            "macuse_act",
            {
              browserId: "aaaaaaaaaaaaaaaa",
              tabId: "7",
              action: { type: "page_enter_code", target: { ref: "otp" } },
            },
            {
              async requestCode() {
                return "123456";
              },
            },
          ),
        );
        assert.equal(rejectedConcurrent.outcome, "not_dispatched");
        assert.match(rejectedConcurrent.error?.message ?? "", /already in progress/u);
        const stopPromise = codeSession.stop();
        assert.equal(reentrantStop, stopPromise);
        assert.equal(promptSignal.aborted, true);
        /** @type {NodeJS.Timeout | undefined} */
        let stopTimer;
        try {
          await Promise.race([
            stopPromise,
            new Promise((_, reject) => {
              stopTimer = setTimeout(() => {
                reject(new Error("MacuseSession.stop() deadlocked on requestCode."));
              }, 5_000);
            }),
          ]);
        } finally {
          clearTimeout(stopTimer);
          finishCode.resolve(undefined);
        }
        assert.equal(codeStops, 1);
        const cancelled = assertStructured(await pendingCall);
        assert.equal(cancelled.outcome, "not_dispatched");
      } finally {
        finishCode.resolve(undefined);
        await closeCodeServer();
      }
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      await rm(linked, { recursive: true, force: true });
    }

    // await using disposes on both normal and throwing exits.
    let normalStops = 0;
    {
      await using _normal = new MacuseSession({
        nativeClient: {
          ...nativeClient,
          async stop() {
            normalStops++;
          },
        },
      });
      assert.equal(normalStops, 0);
    }
    assert.equal(normalStops, 1);

    let throwingStops = 0;
    await assert.rejects(async () => {
      await using _throwing = new MacuseSession({
        nativeClient: {
          ...nativeClient,
          async stop() {
            throwingStops++;
          },
        },
      });
      throw new Error("boom");
    }, /boom/u);
    assert.equal(throwingStops, 1);
  },
);

nodeTest(
  "requestBudget validates before clock start, skips aborted parents, and cleans up listeners",
  (t) => {
    const perfSpy = t.mock.method(performance, "now");
    for (const timeout of [-1, NaN, Infinity, 1.5]) {
      assert.throws(() => requestBudget(new AbortController().signal, timeout), RangeError);
    }
    assert.equal(perfSpy.mock.callCount(), 0);
    perfSpy.mock.restore();

    const setSpy = t.mock.method(globalThis, "setTimeout");
    const clearSpy = t.mock.method(globalThis, "clearTimeout");
    const aborted = AbortSignal.abort(new Error("already"));
    {
      using budget = requestBudget(aborted, 500);
      assert.equal(budget.signal, aborted);
    }
    assert.equal(setSpy.mock.callCount(), 0);

    const parent = new AbortController();
    const removeSpy = t.mock.method(parent.signal, "removeEventListener");
    {
      using budget = requestBudget(parent.signal, 10_000);
      assert.equal(budget.signal.aborted, false);
      assert.equal(setSpy.mock.callCount(), 1);
      parent.abort(new Error("parent aborted"));
      assert.equal(budget.signal.aborted, true);
      assert.equal(clearSpy.mock.callCount(), 1);
    }
    assert.ok(removeSpy.mock.callCount() >= 1);

    const liveParent = new AbortController();
    const liveRemoveSpy = t.mock.method(liveParent.signal, "removeEventListener");
    {
      using _budget = requestBudget(liveParent.signal, 10_000);
    }
    assert.equal(liveRemoveSpy.mock.callCount(), 1);
    assert.equal(clearSpy.mock.callCount(), 2);
  },
);

nodeTest(
  "reset stops without restarting when an abort handler calls stop reentrantly",
  async () => {
    let resetCalls = 0;
    let stopCalls = 0;
    let listCalls = 0;
    /** @type {Promise<void> | undefined} */
    let stopPromise;
    const entered = Promise.withResolvers();
    /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
    const nativeClient = {
      async call(method, _params, options) {
        if (method === "list") {
          listCalls++;
          return { windows: [] };
        }
        const abortDone = Promise.withResolvers();
        assert.ok(options?.signal);
        options.signal.addEventListener(
          "abort",
          () => {
            stopPromise = session.stop();
            abortDone.resolve(undefined);
          },
          { once: true },
        );
        entered.resolve(undefined);
        await abortDone.promise;
        throw new Error("aborted");
      },
      async reset() {
        resetCalls++;
        return { cleared: 0 };
      },
      async stop() {
        stopCalls++;
      },
      status: () => ({ running: true, activeRequests: 0 }),
    };
    const session = new MacuseSession({ nativeClient });
    const pendingObserve = session.callTool("macuse_observe", { windowId: 7 });
    await entered.promise;

    const resetResult = assertStructured(await session.reset({ restart: true }));
    assert.ok(stopPromise);
    await stopPromise;
    await pendingObserve;
    const afterStop = assertStructured(await session.callTool("macuse_list", {}));

    assert.equal(resetCalls, 0);
    assert.equal(stopCalls, 1);
    assert.equal(listCalls, 0);
    assert.equal(resetResult.isError, true);
    assert.equal(resetResult.outcome, "not_dispatched");
    assert.equal(resetResult.error?.message, "Macuse session is stopped.");
    assert.equal(afterStop.outcome, "not_dispatched");

    // Reentrant call during an ordinary non-stop reset is cancelled, not reported as stopped.
    let ordinaryListCalls = 0;
    /** @type {Promise<ReturnType<typeof assertStructured>> | undefined} */
    let reentrantList;
    const ordinaryEntered = Promise.withResolvers();
    const ordinarySession = new MacuseSession({
      nativeClient: {
        async call(method, _params, options) {
          if (method === "list") {
            ordinaryListCalls++;
            return { windows: [] };
          }
          const abortDone = Promise.withResolvers();
          assert.ok(options?.signal);
          options.signal.addEventListener(
            "abort",
            () => {
              reentrantList = ordinarySession
                .callTool("macuse_list", {})
                .then((res) => assertStructured(res));
              abortDone.resolve(undefined);
            },
            { once: true },
          );
          ordinaryEntered.resolve(undefined);
          await abortDone.promise;
          throw new Error("aborted");
        },
        async reset() {
          return { cleared: 0 };
        },
        async stop() {},
        status: () => ({ running: true, activeRequests: 0 }),
      },
    });
    const ordinaryObserve = ordinarySession.callTool("macuse_observe", { windowId: 7 });
    await ordinaryEntered.promise;
    const ordinaryReset = assertStructured(await ordinarySession.reset());
    assert.ok(reentrantList);
    const reentrantResult = await reentrantList;
    await ordinaryObserve;
    assert.equal(ordinaryReset.isError, false);
    assert.equal(ordinaryListCalls, 0);
    assert.equal(reentrantResult.outcome, "not_dispatched");
    assert.equal(reentrantResult.error?.message, "Cancelled before dispatch.");
  },
);
nodeTest("invalid programmatic timeouts do not dispatch or cancel sibling calls", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { nativeClient, calls } = fixture({});
  /** @type {AbortSignal | undefined} */
  let activeSignal;
  const session = new MacuseSession({
    nativeClient: {
      ...nativeClient,
      async call(method, params, options) {
        if (method === "act") {
          activeSignal = options?.signal;
          entered.resolve(undefined);
          await release.promise;
        }
        return nativeClient.call(method, params, options);
      },
    },
  });
  const active = session.callTool("macuse_act", pressRequest);
  await entered.promise;
  const queued = session.callTool("macuse_list");
  const resets = [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1].map((timeoutMs) =>
    session.callTool("macuse_reset", {}, { timeoutMs }),
  );
  const wasAborted = activeSignal?.aborted;
  release.resolve(undefined);
  for (const reset of resets) {
    const result = assertStructured(await reset);
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.error?.code, "invalid_argument");
  }
  assert.equal(wasAborted, false);
  assert.equal((await active).isError, false);
  assert.equal((await queued).isError, false);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ["act", "list"],
  );
});

nodeTest("recording status gives a summary with missing session or count metadata", async () => {
  for (const [reply, summary] of [
    [{ active: false }, "No workflow recording in this helper session."],
    [{ active: true, sessionId: "r1", stepCount: 1 }, "Workflow recording active."],
    [{ active: false, sessionId: "r1", redactedCount: 1 }, "Workflow recording stopped."],
  ]) {
    const { session } = fixture(reply);
    assert.deepEqual((await session.callTool("macuse_record_status")).content[0], {
      type: "text",
      text: summary,
    });
  }
});

nodeTest(
  "a rejected profile probe reports an action failure with or without native inventory",
  async (t) => {
    await isolatedListHome(t);
    await chmod(await linkDirectory(true), 0o755);
    for (const includeNative of [true, false]) {
      const { session, calls } = fixture({ apps: [] });
      const result = assertStructured(
        await session.callTool("macuse_list", {
          includeBrowserTabs: true,
          ...(includeNative ? {} : { includeApps: false, includeWindows: false }),
        }),
      );
      assert.equal(calls.length, includeNative ? 1 : 0);
      assert.equal(result.isError, true);
      assert.deepEqual(result.error, {
        code: "action_failed",
        message: "Macuse browser links require a private directory owned by this user.",
      });
    }
  },
);

nodeTest("combined list forwards the programmatic timeout to native inventory", async (t) => {
  await isolatedListHome(t);
  const { session, calls } = fixture({});
  const params = { includeBrowserTabs: true };
  for (const input of [params, { ...params, timeoutMs: 9_000 }, { ...params, pid: 42 }]) {
    assert.equal(
      (await session.callTool("macuse_list", input, { timeoutMs: 8_000 })).isError,
      false,
    );
    assert.deepEqual(calls.at(-1)?.params, { ...input, timeoutMs: 8_000 });
  }
  const expired = assertStructured(await session.callTool("macuse_list", params, { timeoutMs: 0 }));
  assert.equal(expired.error?.code, "timeout");
  assert.equal(calls.length, 3);
});

nodeTest(
  "RPC errors preserve dispatch evidence and valid details despite contradictory or non-JSON details",
  async () => {
    const { session } = fixture(
      new NativeRpcError("action_failed", "The reply was lost.", {
        outcome: "not_dispatched",
        dispatched: true,
        completedCount: 1,
        invalid: 1n,
        date: new Date(),
      }),
    );
    const result = assertStructured(await session.callTool("macuse_act", pressRequest));
    assert.deepEqual(result.error, { code: "action_failed", message: "The reply was lost." });
    assert.equal(result.outcome, "unknown");
    assert.equal(result.dispatched, true);
    assert.equal(result.completedCount, 1);
    assert.equal(result.invalid, undefined);
    assert.equal(result.date, undefined);

    const contradiction = fixture(
      new NativeRpcError("action_failed", "Unknown completion.", {
        dispatched: true,
        outcome: "not_dispatched",
      }),
    );
    const staleOutcome = assertStructured(
      await contradiction.session.callTool("macuse_act", pressRequest),
    );
    assert.equal(staleOutcome.outcome, "unknown");
    assert.equal(staleOutcome.dispatched, true);

    const unknown = fixture(
      new NativeRpcError("action_failed", "No completion evidence.", { outcome: "unknown" }),
    );
    const uncertain = assertStructured(await unknown.session.callTool("macuse_act", pressRequest));
    assert.equal(uncertain.outcome, "unknown");
    assert.equal(uncertain.dispatched, null);
  },
);

nodeTest(
  "RPC errors keep JSON scalar and array details but omit invalid details and empty codes",
  async () => {
    const examples = [
      { error: new NativeRpcError("", "Empty code.") },
      {
        error: new NativeRpcError("timeout", "Timed out.", false),
        code: "timeout",
        details: false,
      },
      {
        error: new NativeRpcError("timeout", "Timed out.", [1, null]),
        code: "timeout",
        details: [1, null],
      },
      { error: new NativeRpcError("timeout", "Timed out.", 1n), code: "timeout" },
      { error: new Error("The transport broke.") },
    ];
    for (const { error, code, details } of examples) {
      const { session } = fixture(error);
      const result = assertStructured(await session.callTool("macuse_act", pressRequest));
      assert.equal(result.error?.message, error.message);
      assert.equal(result.error.code, code);
      assert.deepEqual(result.errorDetails, details);
      assert.equal(result.outcome, code === undefined ? "unknown" : "not_dispatched");
    }
  },
);

nodeTest("helper replies must be acyclic JSON objects", async () => {
  /** @type {unknown[]} */
  const payload = [];
  const cycle = { payload };
  payload.push(cycle);
  for (const reply of [cycle, { payload: new Map() }, { payload: new Date() }]) {
    const { session } = fixture(reply);
    const result = assertStructured(await session.callTool("macuse_list"));
    assert.equal(result.error?.message, "Macuse Helper returned an invalid result.");
    assert.equal(result.outcome, "unknown");
  }
  const shared = { value: true };
  const plainFromAnotherRealm = /** @type {unknown} */ (runInNewContext("({ ready: true })"));
  const { session } = fixture({ payload: [shared, shared, plainFromAnotherRealm] });
  assert.equal((await session.callTool("macuse_list")).isError, false);
});

nodeTest("JSON validation handles deeply nested objects without recursion", () => {
  /** @type {Record<string, unknown>} */
  let tree = { leaf: true };
  for (let i = 0; i < 20_000; i++) {
    tree = { children: [tree] };
  }
  assert.equal(isJsonObject(tree), true);
});

nodeTest("an action reply validates nested steps once and keeps only object steps", async (t) => {
  const step = { status: "ok", evidence: { rowCount: 1 } };
  const values = t.mock.method(Object, "values");
  const { session } = fixture({ steps: [step, "ignored", null, []] });
  const result = assertStructured(await session.callTool("macuse_act", pressRequest));
  assert.deepEqual(result.steps, [step]);
  assert.equal(values.mock.calls.filter(({ arguments: [value] }) => value === step).length, 1);
});

nodeTest("action reply counts accept only nonnegative safe integers", async () => {
  for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { session } = fixture({ totalCount: count, completedCount: count });
    const result = assertStructured(await session.callTool("macuse_act", pressRequest));
    assert.equal(result.totalCount, 1);
    assert.equal(result.completedCount, null);
  }
});

nodeTest(
  "empty helper error messages fall back to a failed step, summary, or default",
  async () => {
    for (const [reply, message] of [
      [
        {
          error: { message: "" },
          steps: [{ status: "failed", error: { message: "Step failed." } }],
        },
        "Step failed.",
      ],
      [{ error: { message: "" }, summary: "Action failed." }, "Action failed."],
      [{ error: { message: "" }, summary: "" }, "Macuse Helper reported a failure."],
      [{ summary: "" }, "Macuse Helper reported a failure."],
    ]) {
      assert.ok(isObject(reply));
      const { session } = fixture({ ...reply, isError: true });
      assert.equal(
        assertStructured(await session.callTool("macuse_act", pressRequest)).error?.message,
        message,
      );
    }
  },
);

nodeTest(
  "action scope remains a window or snapshot when displayId accompanies another target",
  async () => {
    const { session, calls } = fixture({});
    for (const target of [
      { windowId: 7 },
      { pid: 42 },
      { app: "Finder" },
      { snapshotId: "s" },
      {},
    ]) {
      const result = await session.callTool("macuse_act", {
        ...target,
        displayId: 1,
        action: { type: "key", key: "return" },
      });
      assert.equal(result.isError, false);
      assert.equal(
        calls.at(-1)?.params.scope,
        Object.keys(target).length === 0 ? "display" : undefined,
      );
    }
  },
);

nodeTest(
  "observeOptions.snapshotId supplies refs, not a window target for a display action",
  async () => {
    const { session, calls } = fixture({});
    const action = { type: "key", key: "return" };
    const observeOptions = {
      snapshotId: "ref-owner",
      rootRef: "e2",
      textRange: { location: 0, length: 1 },
    };
    const display = await session.callTool("macuse_act", { displayId: 1, action, observeOptions });
    assert.equal(assertStructured(display).outcome, "not_dispatched");
    assert.match(
      display.structuredContent.error?.message ?? "",
      /textRange requires window scope/u,
    );
    assert.equal(calls.length, 0);
    const window = await session.callTool("macuse_act", {
      displayId: 1,
      snapshotId: "target",
      action,
      observeOptions,
    });
    assert.equal(window.isError, false);
    assert.deepEqual(calls[0]?.params.observeOptions, observeOptions);
  },
);

nodeTest(
  "observe refuses conflicting display targets and empty app or AX snapshot references",
  async () => {
    const { session, calls } = fixture({});
    for (const input of [
      { scope: "display", windowId: 7 },
      { scope: "display", pid: 42 },
      { scope: "display", app: "Finder" },
      { app: "" },
      { scope: "menubar", app: "" },
      { scope: "menus", app: "" },
      { windowId: 7, app: "" },
      { windowId: 7, diffFromSnapshotId: "" },
      { windowId: 7, snapshotId: "" },
      { windowId: 7, rootRef: "e2" },
      { windowId: 7, rootRef: "e2", snapshotId: "" },
      { windowId: 7, rootRef: "", snapshotId: "s" },
    ]) {
      const response = await session.callTool("macuse_observe", input);
      assert.equal(assertStructured(response).outcome, "not_dispatched", JSON.stringify(input));
    }
    for (const observeOptions of [
      { snapshotId: "" },
      { diffFromSnapshotId: "" },
      { rootRef: "e2" },
      { rootRef: "e2", snapshotId: "" },
      { rootRef: "", snapshotId: "s" },
    ]) {
      const response = await session.callTool("macuse_act", {
        windowId: 7,
        action: { type: "key", key: "return" },
        observeOptions,
      });
      assert.equal(
        assertStructured(response).outcome,
        "not_dispatched",
        JSON.stringify(observeOptions),
      );
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("element_value waits reject non-JSON values before dispatch", async () => {
  const { session, calls } = fixture({});
  /** @type {unknown[]} */
  const cyclic = [];
  cyclic.push(cyclic);
  for (const value of [cyclic, new Date(), new Map(), NaN, Infinity, 1n]) {
    const condition = { kind: "element_value", value };
    for (const response of [
      await session.callTool("macuse_wait", { windowId: 7, condition }),
      await session.callTool("macuse_act", { windowId: 7, action: { type: "wait", condition } }),
    ]) {
      assert.equal(assertStructured(response).outcome, "not_dispatched");
      assert.match(response.structuredContent.error?.message ?? "", /requires a JSON value/u);
    }
  }
  assert.deepEqual(calls, []);
  const valid = await session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "element_value", value: { checked: [true, null, 7] } },
  });
  assert.equal(valid.isError, false);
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

nodeTest("requestBudget re-arms past the timer limit and detaches on timeout", (t) => {
  const clock = t.mock.method(performance, "now", () => 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const set = t.mock.method(globalThis, "setTimeout");
  const clear = t.mock.method(globalThis, "clearTimeout");
  const parent = new AbortController();
  const add = t.mock.method(parent.signal, "addEventListener");
  const remove = t.mock.method(parent.signal, "removeEventListener");
  {
    using budget = requestBudget(parent.signal, MAX_TIMEOUT_MS + 10);
    assert.equal(set.mock.calls[0]?.arguments[1], MAX_TIMEOUT_MS);
    clock.mock.mockImplementation(() => MAX_TIMEOUT_MS);
    t.mock.timers.tick(MAX_TIMEOUT_MS);
    assert.equal(budget.signal.aborted, false);
    assert.equal(budget.remainingMs(), 10);
    assert.equal(set.mock.calls[1]?.arguments[1], 10);
    clock.mock.mockImplementation(() => MAX_TIMEOUT_MS + 10);
    t.mock.timers.tick(10);
    assert.equal(budget.signal.aborted, true);
    assert.ok(budget.signal.reason instanceof DOMException);
    assert.equal(budget.signal.reason.name, "TimeoutError");
    assert.equal(remove.mock.calls[0]?.arguments[1], add.mock.calls[0]?.arguments[1]);
  }
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(clear.mock.callCount(), 0);
});

nodeTest(
  "requestBudget does not allocate a timer or listener for zero or omitted timeouts",
  (t) => {
    const parent = new AbortController();
    const set = t.mock.method(globalThis, "setTimeout");
    const add = t.mock.method(parent.signal, "addEventListener");
    using unlimited = requestBudget(parent.signal);
    assert.equal(unlimited.signal, parent.signal);
    assert.equal(unlimited.remainingMs(), Infinity);
    using expired = requestBudget(parent.signal, 0);
    assert.equal(expired.signal.aborted, true);
    assert.ok(expired.signal.reason instanceof DOMException);
    assert.equal(expired.signal.reason.name, "TimeoutError");
    assert.ok(expired.remainingMs() <= 0);
    parent.abort(new Error("Already aborted."));
    using aborted = requestBudget(parent.signal, 0);
    assert.equal(aborted.signal, parent.signal);
    assert.equal(set.mock.callCount(), 0);
    assert.equal(add.mock.callCount(), 0);
  },
);

nodeTest(
  "RequestQueue rejects pre-aborted signals and admits idle work without listeners",
  async (t) => {
    const queue = new RequestQueue();
    const aborted = AbortSignal.abort(new Error("Before enqueue."));
    const task = t.mock.fn(async () => 42);
    await assert.rejects(queue.enqueue("exclusive", task, aborted), /Before enqueue/u);
    assert.equal(task.mock.callCount(), 0);
    const { signal } = new AbortController();
    const add = t.mock.method(signal, "addEventListener");
    const remove = t.mock.method(signal, "removeEventListener");
    for (const access of /** @type {const} */ (["shared", "exclusive"])) {
      assert.equal(await queue.enqueue(access, task, signal), 42);
    }
    assert.equal(task.mock.callCount(), 2);
    assert.equal(add.mock.callCount(), 0);
    assert.equal(remove.mock.callCount(), 0);
  },
);

nodeTest(
  "RequestQueue releases slots after synchronous throws and asynchronous rejections",
  async () => {
    for (const access of /** @type {const} */ (["shared", "exclusive"])) {
      for (const fails of [
        () => {
          throw new Error("Task failed.");
        },
        async () => {
          throw new Error("Task failed.");
        },
      ]) {
        const queue = new RequestQueue();
        const release = Promise.withResolvers();
        const active = queue.enqueue("exclusive", () => release.promise);
        const failure = assert.rejects(queue.enqueue(access, fails), /Task failed/u);
        const after = queue.enqueue("exclusive", async () => "next");
        release.resolve(undefined);
        await active;
        await failure;
        assert.equal(await after, "next");
      }
    }
  },
);

nodeTest("RequestQueue drains reentrant work after a queued writer aborts", async () => {
  const queue = new RequestQueue();
  const writer = new AbortController();
  /** @type {string[]} */
  const starts = [];
  const release = Promise.withResolvers();
  /** @type {Promise<void> | undefined} */
  let rejected;
  /** @type {Promise<void> | undefined} */
  let read;
  const first = queue.enqueue("shared", async () => {
    starts.push("first");
    rejected = assert.rejects(
      queue.enqueue(
        "exclusive",
        async () => {
          assert.fail("An aborted writer must not run.");
        },
        writer.signal,
      ),
      /Drop writer/u,
    );
    read = queue.enqueue("shared", async () => {
      starts.push("read");
    });
    assert.deepEqual(starts, ["first"]);
    writer.abort(new Error("Drop writer."));
    await release.promise;
  });
  const final = queue.enqueue("exclusive", async () => {
    starts.push("final");
  });
  assert.deepEqual(starts, ["first", "read"]);
  release.resolve(undefined);
  await first;
  await rejected;
  await read;
  await final;
  assert.deepEqual(starts, ["first", "read", "final"]);
});
