import assert from "node:assert/strict";
import nodeTest from "node:test";
import { toolByName } from "../../lib/tools.mjs";
import {
  actionDefaults,
  assertStructured,
  fixture,
  press,
  validator,
} from "./macuse-session.test-support.mjs";

nodeTest("row reads preserve long cells, source columns, and selection evidence", async () => {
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
});

nodeTest(
  "row selection forwards ordered mixed refs, discovered tables, and empty clears",
  async () => {
    const { session, calls } = fixture({ dispatched: true });
    const spec = toolByName.get("macuse_act");
    assert.ok(spec);
    const validate = validator.getValidator(spec.inputSchema);
    const rowRefs = [{ index: 7, text: "Staging" }, { index: 0 }];
    for (const input of [
      {
        pid: 42,
        actions: [
          { type: "read_rows" },
          { type: "select_rows", rowRefs },
          { type: "select_rows", rowRefs: [] },
        ],
      },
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
  assert.equal(validate(input).valid, true);
  const result = await session.callTool("macuse_act", input);
  assert.equal(result.isError, false);
  assert.deepEqual(calls, [{ method: "act", params: { ...actionDefaults, ...input } }]);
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
    ...invalidFilters.map((where) => ({ type: "read_rows", where })),
    { type: "select_rows", rowRefs: [{ index: 0, where: [cell, { text: "Dev" }] }] },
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
      { ...select, rowRefs: "" },
      { ...select, rowRefs: [""] },
      { ...read, ref: "" },
      { ...read, ref: { ocr: "Users" } },
      { ...read, start: -1 },
      { ...read, start: 1.5 },
      { ...read, count: 0 },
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
        { role: "AXRow" },
        { text: "" },
        { text: "A", role: "AXRow" },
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
      { type: "select_rows", rowRefs: [{ index: 0 }, "e2"] },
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
