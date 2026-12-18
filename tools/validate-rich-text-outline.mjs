import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../lib/guards.mjs";

/** @typedef {import("../lib/macuse-session.mjs").MacuseSession} MacuseSession */
/** @typedef {Awaited<ReturnType<typeof import("./actuator-fixture.mjs").startTwoWindowFixture>>} Fixture */
/** @typedef {{ target: { pid: number, windowId: number }, observe: () => Promise<Record<string, unknown>> }} PinnedTarget */

/** @param {unknown} value */
function records(value) {
  assert.ok(isUnknownArray(value) && value.every(isObject));
  return value;
}

/** @param {MacuseSession} session @param {string} tool @param {Record<string, unknown>} input */
async function checked(session, tool, input) {
  const result = await session.callTool(tool, input);
  assert.equal(result.isError, false, JSON.stringify(result.details.macuse));
  return result.details.macuse;
}

/** @param {Fixture} fixture @param {(state: import("./actuator-fixture.mjs").FixtureState) => boolean} predicate */
async function waitState(fixture, predicate) {
  const end = Date.now() + 3000;
  let state = await fixture.readState();
  while (!predicate(state) && Date.now() < end) {
    await delay(40);
    state = await fixture.readState();
  }
  assert.ok(predicate(state), JSON.stringify(state));
  return state;
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
async function validateRichText(session, pinned, fixture) {
  const snap = await pinned.observe();
  const rich = records(snap.elements).find((el) => el.identifier === "agent-rich-text");
  assert.ok(rich && typeof rich.ref === "string");
  assert.equal(typeof rich.characterCount, "number");
  assert.ok(isObject(rich.selectedRange));
  // "Alpha 🦊 Beta\nLine 2: Ω🎉 End": 🦊 is 2 UTF-16 code units at index 6..8.
  const sliced = await checked(session, "macuse_observe", {
    ...pinned.target,
    snapshotId: snap.snapshotId,
    rootRef: rich.ref,
    textRange: { location: 6, length: 7 },
  });
  assert.ok(isObject(sliced.textSlice));
  assert.equal(sliced.textSlice.text, "🦊 Beta");
  assert.equal(typeof sliced.snapshotId, "string");
  const slicedNoAx = await checked(session, "macuse_observe", {
    ...pinned.target,
    snapshotId: snap.snapshotId,
    rootRef: rich.ref,
    includeAx: false,
    textRange: { location: 6, length: 7 },
  });
  assert.ok(isObject(slicedNoAx.textSlice));
  assert.equal(slicedNoAx.textSlice.text, "🦊 Beta");
  assert.equal(slicedNoAx.snapshotId, undefined);
  /** @param {Record<string, unknown>} action */
  const act = (action) =>
    checked(session, "macuse_act", {
      ...pinned.target,
      snapshotId: snap.snapshotId,
      allowFocus: false,
      action,
    });
  const selected = await act({ type: "set_selected_range", ref: rich.ref, location: 6, length: 2 });
  assert.deepEqual(records(selected.steps)[0]?.selectedRange, { location: 6, length: 2 });
  await act({ type: "set_selected_text", ref: rich.ref, text: "🦉" });
  const state = await waitState(fixture, (s) => s.windowB.richTextValue.includes("Alpha 🦉 Beta"));
  assert.equal(state.windowA.isKey, true);

  const oldText = "Ω🎉";
  const newText = "🌱\n\tΔ";
  const edited = await act({ type: "replace_text", ref: rich.ref, oldText, newText });
  const step = records(edited.steps)[0];
  assert.equal(step?.verified, true);
  assert.equal(step.focusChanged, false);
  assert.deepEqual(step.replacedRange, {
    location: state.windowB.richTextValue.indexOf(oldText),
    length: oldText.length,
  });
  assert.equal(step.newLength, newText.length);
  const after = await waitState(
    fixture,
    (s) => s.windowB.richTextValue === "Alpha 🦉 Beta\nLine 2: 🌱\n\tΔ End",
  );
  assert.equal(after.windowA.isKey, true);

  // Neither typing over a selection nor pasting at a caret should take the user's key window.
  for (const [type, text, location, length, expected] of /** @type {const} */ ([
    ["type", "Z", 6, 2, "Alpha Z Beta\nLine 2: 🌱\n\tΔ End"],
    ["paste", "⚡️\n\t", 7, 0, "Alpha Z⚡️\n\t Beta\nLine 2: 🌱\n\tΔ End"],
  ])) {
    await act({ type: "set_selected_range", ref: rich.ref, location, length });
    const result = await act({ type, ref: rich.ref, text });
    const edit = records(result.steps)[0];
    assert.equal(edit?.method, "AXSelectedText");
    assert.equal(edit.delivery, "background");
    assert.equal(edit.verified, true);
    assert.equal(edit.focusChanged, false);
    const current = await waitState(fixture, (s) => s.windowB.richTextValue === expected);
    assert.equal(current.windowA.isKey, true);
    assert.equal(current.windowA.becameKeyCount, state.windowA.becameKeyCount);
    assert.equal(current.windowA.userInputValue, state.windowA.userInputValue);
  }
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
async function validateCheckbox(session, { target }, fixture) {
  const before = await fixture.readState();
  assert.equal(before.windowB.checkboxState, false);
  const ref = { role: "AXCheckBox", text: "agent-checkbox" };
  const read = { type: "read_value", ref };
  const enable = { type: "set_checked", ref, checked: true };
  const batch = await checked(session, "macuse_act", {
    ...target,
    allowFocus: false,
    actions: [read, enable, enable, read],
  });
  assert.equal(batch.focusChanged, false);
  const steps = records(batch.steps);
  assert.deepEqual(
    steps.map((step) => step.dispatched),
    [false, true, false, false],
  );
  const [initial, changed, repeated, final] = steps;
  assert.ok(initial?.value === 0 || initial?.value === false);
  assert.ok(final?.value === 1 || final?.value === true);
  for (const step of [changed, repeated]) {
    assert.equal(step?.checked, true);
    assert.equal(step.verified, true);
  }
  const after = await waitState(fixture, (s) => s.windowB.checkboxState);
  assert.deepEqual(after.windowA, before.windowA);
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
async function validateTextOccurrences(session, { target }, fixture) {
  const before = await fixture.readState();
  const ref = { role: "AXTextArea", text: "agent-rich-text" };
  const text = "Draft";
  const prefix = `${text} 🦊 `;
  const second = { location: prefix.length, length: text.length };
  const newText = "Ready";
  const batch = await checked(session, "macuse_act", {
    ...target,
    allowFocus: false,
    actions: [
      { type: "set_selected_range", ref, location: 0, length: before.windowB.richTextValue.length },
      { type: "set_selected_text", ref, text: prefix + text },
      { type: "find_text", ref, text },
      { type: "select_text", ref, text, occurrence: 2 },
      { type: "read_text", ref, selectionOnly: true },
      { type: "replace_text", ref, oldText: text, newText, occurrence: "last" },
      { type: "read_text", ref, range: second },
    ],
  });
  assert.equal(batch.focusChanged, false);
  const [, , found, selected, selection, edit, slice] = records(batch.steps);
  assert.equal(found?.dispatched, false);
  assert.equal(found.matchCount, 2);
  assert.deepEqual(found.ranges, [{ location: 0, length: text.length }, second]);
  assert.deepEqual(selected?.selectedRange, second);
  assert.equal(selection?.text, text);
  assert.equal(edit?.verified, true);
  assert.equal(slice?.text, newText);
  const after = await waitState(fixture, (s) => s.windowB.richTextValue === prefix + newText);
  assert.deepEqual(after.windowA, before.windowA);
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
async function validatePlainField(session, pinned, fixture) {
  const snap = await pinned.observe();
  const field = records(snap.elements).find((el) => el.identifier === "agent-input");
  assert.ok(field && typeof field.ref === "string");
  const before = await fixture.readState();
  /** @param {Record<string, unknown>} action */
  const act = (action) =>
    checked(session, "macuse_act", {
      ...pinned.target,
      snapshotId: snap.snapshotId,
      allowFocus: false,
      action: { ...action, ref: field.ref },
    });
  await act({ type: "set_value", value: "" });
  let length = 0;
  for (const [type, text] of /** @type {const} */ ([
    ["type", "Draft 🦊"],
    ["paste", "Updated"],
    ["set_selected_text", before.windowB.agentInputValue],
  ])) {
    if (length > 0) {
      await act({ type: "set_selected_range", location: 0, length });
    }
    const edit = records((await act({ type, text })).steps)[0];
    assert.equal(edit?.method, "AXValue");
    assert.equal(edit.verified, true);
    assert.equal(edit.focusChanged, false);
    const current = await waitState(fixture, (s) => s.windowB.agentInputValue === text);
    assert.deepEqual(current.windowA, before.windowA);
    length = text.length;
  }
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
async function validateOutline(session, pinned, fixture) {
  const initial = await checked(session, "macuse_observe", {
    ...pinned.target,
    interactiveOnly: true,
  });
  const outline = records(initial.elements).find((el) => el.identifier === "agent-outline");
  const rows = records(initial.elements).filter((el) => el.role === "AXRow");
  assert.ok(outline && typeof outline.ref === "string" && rows.length >= 2);
  assert.equal(outline.rowCount, 2);
  assert.equal(rows[0]?.disclosing, false);
  /** @param {unknown} snapshotId @param {Record<string, unknown>} action */
  const act = (snapshotId, action) =>
    checked(session, "macuse_act", {
      ...pinned.target,
      snapshotId,
      action,
    });
  const expanded = await act(initial.snapshotId, {
    type: "set_disclosing",
    ref: rows[0].ref,
    disclosing: true,
  });
  assert.equal(records(expanded.steps)[0]?.disclosing, true);
  await waitState(fixture, (s) => s.windowB.outlineExpandedTitles.includes("Group A"));
  const afterExpand = await pinned.observe();
  const expandedOutline = records(afterExpand.elements).find(
    (el) => el.identifier === "agent-outline",
  );
  const expandedRows = records(afterExpand.elements).filter((el) => el.role === "AXRow");
  assert.ok(
    expandedOutline && typeof expandedOutline.ref === "string" && expandedRows.length === 4,
  );
  const picked = await act(afterExpand.snapshotId, {
    type: "select_rows",
    ref: expandedOutline.ref,
    rowRefs: [expandedRows[1]?.ref, expandedRows[2]?.ref],
  });
  assert.equal(records(picked.steps)[0]?.selectedCount, 2);
  await waitState(
    fixture,
    (s) =>
      s.windowB.outlineSelectedTitles.length === 2 &&
      s.windowB.outlineSelectedTitles.includes("Item A1") &&
      s.windowB.outlineSelectedTitles.includes("Item A2"),
  );
  await act(afterExpand.snapshotId, {
    type: "select_rows",
    ref: expandedOutline.ref,
    rowRefs: [],
  });
  const finalState = await waitState(fixture, (s) => s.windowB.outlineSelectedTitles.length === 0);
  assert.equal(finalState.windowA.isKey, true);
}

/** @param {MacuseSession} session @param {PinnedTarget["target"]} target @param {Fixture} fixture */
export async function validateRowQueries(session, target, fixture) {
  // The outline hides its headers. A1 is the only unpinned Item A after pressing A2.
  const where = [
    { column: 0, text: "Item A", matchMode: "prefix" },
    { column: 1, text: "Pin" },
  ];
  const batch = await checked(session, "macuse_act", {
    ...target,
    allowFocus: false,
    actions: [
      { type: "read_rows", where, columns: [0] },
      { type: "select_rows", rowRefs: [{ where }] },
      { type: "read_rows", rowScope: "selected", columns: [1] },
    ],
  });
  assert.equal(batch.focusChanged, false);
  const [filtered, selected, picked] = records(batch.steps);
  assert.equal(selected?.selectedCount, 1);
  for (const [page, cell] of /** @type {const} */ ([
    [filtered, "Item A1"],
    [picked, "Pin"],
  ])) {
    assert.equal(page?.rowCount, 4);
    assert.deepEqual(
      records(page.rows).map(({ index, cells }) => [index, cells]),
      [[1, [cell]]],
    );
  }
  assert.deepEqual((await fixture.readState()).windowB.outlineSelectedTitles, ["Item A1"]);
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validateRichTextAndOutline(session, pinned, fixture) {
  await validatePlainField(session, pinned, fixture);
  await validateRichText(session, pinned, fixture);
  await validateTextOccurrences(session, pinned, fixture);
  await validateCheckbox(session, pinned, fixture);
  await validateOutline(session, pinned, fixture);
  return { richTextSlice: true, textOccurrences: true, checkedState: true, outlineControls: true };
}
