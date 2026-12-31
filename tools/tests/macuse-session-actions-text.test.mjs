import assert from "node:assert/strict";
import nodeTest from "node:test";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import {
  actionDefaults,
  assertStructured,
  fixture,
  press,
  validator,
} from "./macuse-session.test-support.mjs";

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
  assert.deepEqual(
    validatedInput("macuse_act", {
      snapshotId: "s",
      actions: [
        { ...find, start: 0, count: 0 },
        { ...read, selectionOnly: false, range: ranges[0] },
        { ...select, text: " ", occurrence: "last" },
      ],
    })["actions"],
    [
      { ...find, start: 0, count: 0 },
      { ...read, selectionOnly: false, range: ranges[0] },
      { ...select, text: " ", occurrence: "last" },
    ],
  );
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
    { ...read, range: { location: Number.MAX_SAFE_INTEGER + 1, length: 1 } },
    { ...find, text: "" },
    { ...find, start: -1 },
    { ...find, count: 1.5 },
    { ...find, count: Number.MAX_SAFE_INTEGER + 1 },
    { ...find, occurrence: 1 },
    { ...find, ref: { ocr: "Notes" } },
    { ...select, occurrence: "all" },
    { ...select, occurrence: 0 },
    { ...replace, occurrence: 1.5 },
    { ...replace, occurrence: Number.MAX_SAFE_INTEGER + 1 },
    { ...replace, occurrence: "first" },
    { ...replace, occurrence: "2" },
  ]) {
    const input = { snapshotId: "s", actions: [press, invalid] };
    const result = assertStructured(await session.callTool("macuse_act", input));
    assert.equal(result.outcome, "not_dispatched", JSON.stringify(invalid));
  }
  assert.deepEqual(calls, []);
});

nodeTest("selection and disclosure accept empty ranges and explicit false", async () => {
  const { session, calls } = fixture({});
  const actions = [
    { type: "set_selected_text", ref: "e4", text: "🦉" },
    { type: "set_selected_range", ref: "e4", location: 6, length: 0 },
    { type: "set_disclosing", ref: "e11", disclosing: false },
  ];
  const input = { snapshotId: "s", actions };
  assert.equal((await session.callTool("macuse_act", input)).isError, false);
  assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...input } }]);
});

nodeTest(
  "malformed selection and disclosure payloads prevent earlier steps from dispatching",
  async () => {
    const { session, calls } = fixture({});
    const select = { type: "set_selected_range", ref: "e4", location: 0 };
    for (const step of [
      select,
      { ...select, length: -2 },
      { ...select, location: 0.5, length: 1 },
      { type: "set_disclosing", ref: "e11" },
      { type: "set_disclosing", ref: "e11", disclosing: "true" },
    ]) {
      const result = await session.callTool("macuse_act", {
        snapshotId: "s",
        actions: [press, step],
      });
      assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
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
    ...[0, "false", null].map((checked) => ({ type: set.type, ref: "e1", checked })),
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
  "set_value forwards verification modes, scalar values, and readback evidence",
  async () => {
    const set = { type: "set_value", ref: "e4" };
    const actions = [
      { ...set, value: "hello" },
      { ...set, value: "hello", verify: "normalized" },
      { ...set, value: 42, verify: "changed" },
      { ...set, value: "secret", verify: "none" },
      { ...set, value: false, verify: "exact" },
    ];
    const steps = [
      {
        type: "set_value",
        status: "ok",
        dispatched: true,
        verified: true,
        readbackMatched: "normalized",
        actualValue: "\uFEFFhello",
      },
    ];
    const { session, calls } = fixture({ steps });
    const snapshotId = "s";
    const result = assertStructured(
      await session.callTool("macuse_act", { snapshotId, action: actions[1] }),
    );
    assert.equal(result.isError, false);
    assert.deepEqual(result.steps, steps);
    assert.deepEqual(calls, [
      { method: "act", params: { ...actionDefaults, snapshotId, actions: [actions[1]] } },
    ]);
    assert.deepEqual(validatedInput("macuse_act", { snapshotId, actions })["actions"], actions);

    const invalid = fixture({});
    for (const step of [
      { ...set, value: null },
      { ...set, value: { nested: true } },
      { ...set, value: [1] },
      { ...set, value: Number.POSITIVE_INFINITY },
      { ...set, value: "hello", verify: "fuzzy" },
      { ...set, value: "hello", verify: true },
    ]) {
      const failed = await invalid.session.callTool("macuse_act", {
        snapshotId,
        actions: [press, step],
      });
      assert.equal(failed.structuredContent.outcome, "not_dispatched");
    }
    assert.deepEqual(invalid.calls, []);
  },
);

nodeTest("failed set_value verification reports a mutation and the actual value", async () => {
  const error = {
    code: "verification_failed",
    message: 'AX value readback differed: actual "$100"',
    details: { dispatched: true, verify: "exact", actual: "$100" },
  };
  const { session, calls } = fixture({
    dispatched: true,
    steps: [{ type: "set_value", status: "failed", dispatched: true, error }],
  });
  const result = assertStructured(
    await session.callTool("macuse_act", {
      snapshotId: "s",
      action: { type: "set_value", ref: "e4", value: "100" },
    }),
  );
  assert.equal(result.isError, true);
  assert.equal(result.dispatched, true);
  assert.deepEqual(result.error, error);
  assert.equal(calls.length, 1);
});
