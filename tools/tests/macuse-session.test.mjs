import assert from "node:assert/strict";
import nodeTest from "node:test";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { linkDirectory, readFrames, toBrowser } from "../../lib/browser-wire.mjs";
import { isObject, isPlainObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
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
import {
  actionBranch,
  actionDefaults,
  assertStructured,
  fixture,
  press,
  pressRequest,
  trackServerSockets,
  validator,
} from "./macuse-session.test-support.mjs";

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

nodeTest("validation snapshots nested input before a queued call can be changed", async () => {
  const { session, calls } = fixture({});
  const input = { condition: { kind: "window_title", text: "Original" } };
  const barrier = session.reset();
  const pending = session.callTool("macuse_wait", input);
  assert.equal(calls.length, 1);
  input.condition.text = "";
  await barrier;
  assert.equal((await pending).isError, false);
  assert.deepEqual(calls[1]?.params["condition"], { kind: "window_title", text: "Original" });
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
  assert.deepEqual(calls[3]?.params["actions"], [{ type: "read_text", ref: "e2" }]);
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
      assert.equal(result.details.macuse["dispatched"], false);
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
  assert.equal(assertStructured(start)["sessionId"], "recording");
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
    assert.equal(result.details.macuse["stepsPath"], "/private/steps.json");
    assert.equal(assertStructured(result)["stepsPath"], "/private/steps.json");
    assert.equal(result.details.macuse["previewTruncated"], true);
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
      assert.equal(result.details.macuse["tool"], tool);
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
    assert.deepEqual(calls[3]?.params["actions"], batch);
    assert.equal(calls[3].params["allowFocus"], true);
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
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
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
    assert.equal(invalid.details.macuse["outcome"], "not_dispatched");
  }
  assert.equal(calls.length, 0);
  for (const settleMs of [0, 30_001, Number.MAX_SAFE_INTEGER]) {
    const result = await session.callTool("macuse_act", {
      ...pressRequest,
      settleMs,
      observeAfter: true,
    });
    assert.equal(result.isError, false);
    assert.equal(calls.at(-1)?.params["settleMs"], settleMs);
    assert.deepEqual(result.details.macuse["settle"], settle);
  }
  // settleMs > 0 also works without observeAfter, screenshotAfter, or ocrAfter.
  const settleOnly = await session.callTool("macuse_act", {
    windowId: 7,
    ...pressRequest,
    settleMs: 150,
  });
  assert.equal(settleOnly.isError, false);
  assert.equal(calls.at(-1)?.params["settleMs"], 150);
  assert.equal(calls.at(-1)?.params["observeAfter"], undefined);
  assert.deepEqual(settleOnly.details.macuse["settle"], settle);
});

nodeTest("partial and transport failures preserve evidence without replay", async () => {
  const steps = [{ status: "ok" }, { status: "failed", dispatched: true, outcome: "unknown" }];
  const batch = fixture({ steps, completedCount: 1 });
  const result = await batch.session.callTool("macuse_act", {
    snapshotId: "s",
    actions: [press, press],
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.details.macuse["steps"], steps);
  assert.equal(result.details.macuse["completedCount"], 1);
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
  assert.equal(error.details.macuse["dispatched"], true);
  assert.equal(error.details.macuse["outcome"], "unknown");
  assert.match(JSON.stringify(error.content), /unknown_outcome/u);
  assert.equal(lost.calls.length, 1);
  const stale = fixture(new NativeRpcError("stale_snapshot", "Unknown snapshotId."));
  const preDispatch = await stale.session.callTool("macuse_act", pressRequest);
  assert.equal(preDispatch.isError, true);
  assert.deepEqual(preDispatch.details.macuse["error"], {
    code: "stale_snapshot",
    message: "Unknown snapshotId.",
  });
  assert.equal(preDispatch.details.macuse["dispatched"], false);
  assert.equal(preDispatch.details.macuse["outcome"], "not_dispatched");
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
  assert.equal(waited.details.macuse["matched"], true);
  assert.deepEqual(waited.details.macuse["error"], {
    code: "permission_denied",
    message: "Screen Recording is not granted.",
  });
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
    assert.deepEqual(wait.inputSchema.properties["scope"], {
      type: "string",
      enum: ["window", "extras", "dock", "notifications", "menus", "clipboard"],
    });
    assert.deepEqual(wait.inputSchema.properties["snapshotId"], { type: "string" });
    assert.deepEqual(
      wait.inputSchema.properties["screenshotFormat"],
      observe.inputSchema.properties["screenshotFormat"],
    );
    assert.deepEqual(
      wait.inputSchema.properties["screenshotQuality"],
      observe.inputSchema.properties["screenshotQuality"],
    );
    assert.deepEqual(
      wait.inputSchema.properties["maxImageDimension"],
      observe.inputSchema.properties["maxImageDimension"],
    );
    for (const spec of tools) {
      assert.equal(spec.inputSchema.type, "object", spec.name);
      assert.equal("anyOf" in spec.inputSchema, false, spec.name);
      assert.equal("oneOf" in spec.inputSchema, false, spec.name);
    }
    assert.deepEqual(observe.inputSchema.properties["scope"], {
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
    assert.deepEqual(observe.inputSchema.properties["textRange"], {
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
    const actionSchema = act.inputSchema.properties["action"];
    assert.ok(isObject(actionSchema) && Array.isArray(actionSchema.oneOf));
    /** @type {Set<string>} */
    const actionTypes = new Set();
    for (const branch of actionSchema.oneOf) {
      const properties = isObject(branch) ? branch.properties : undefined;
      const typeProp = isObject(properties) ? properties["type"] : undefined;
      if (isObject(typeProp) && typeof typeProp.const === "string") {
        actionTypes.add(typeProp.const);
      }
    }
    for (const expected of ["set_selected_range", "read_rows", "select_rows", "set_disclosing"]) {
      assert.ok(actionTypes.has(expected), `missing action ${expected}`);
    }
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
    assert.deepEqual(result.details.macuse["error"], {
      code: "target_changed",
      message: "Diff window, process or menu bar changed.",
    });
    assert.equal(result.details.macuse["dispatched"], false);
    assert.equal(result.details.macuse["outcome"], "not_dispatched");
    assert.equal(
      result.content.some(
        (p) => p.type === "text" && p.text.includes("Never automatically replay"),
      ),
      false,
    );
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
  assert.deepEqual(validatedInput("macuse_act", { windowId: 7, actions })["actions"], actions);
  for (const ms of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validatedInput("macuse_act", { action: { type: "sleep", ms } }));
    assert.throws(() => validatedInput("macuse_wait", { ...input, timeoutMs: ms }));
  }
});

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
    nullProto["includeApps"] = false;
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

nodeTest(
  "schema exposes list timeoutMs, act screenshotFormat default, and immutable exports",
  () => {
    const listSpec = toolByName.get("macuse_list");
    const actSpec = toolByName.get("macuse_act");
    const observeSpec = toolByName.get("macuse_observe");
    assert.ok(listSpec && actSpec && observeSpec);
    assert.deepEqual(
      listSpec.inputSchema.properties["timeoutMs"],
      observeSpec.inputSchema.properties["timeoutMs"],
    );
    assert.deepEqual(
      actSpec.inputSchema.properties["screenshotFormat"],
      observeSpec.inputSchema.properties["screenshotFormat"],
    );
    assert.equal(validatedInput("macuse_list", { timeoutMs: 250 })["timeoutMs"], 250);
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
    const previousHome = process.env["HOME"];
    process.env["HOME"] = linked;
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
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = previousHome;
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
    assert.equal(result.error?.["code"], "invalid_argument");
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
    assert.equal(result["invalid"], undefined);
    assert.equal(result["date"], undefined);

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
      assert.equal(result.error["code"], code);
      assert.deepEqual(result["errorDetails"], details);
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
