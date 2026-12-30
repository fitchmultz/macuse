import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isObject } from "../lib/guards.mjs";
import { MacuseSession as Session } from "../lib/macuse-session.mjs";
import { withCleanup, withSignals } from "../lib/process-signals.mjs";
import { validationSession } from "./macuse-utils.mjs";
/** @typedef {ReturnType<typeof validationSession>} MacuseSession */
import { NativeClient } from "../lib/native-client.mjs";
import {
  checked,
  records,
  startStatusItemFixture,
  startTwoWindowFixture,
  stopFixture,
  waitState,
} from "./actuator-fixture.mjs";
import { expectDeepEqual, expectSame } from "./validate-assert.mjs";
import {
  validateOpenMenuSurface,
  validatePopoverSurface,
  validateReadOnlySystemSurfaces,
  validateSheetSurface,
} from "./validate-desktop-surfaces.mjs";
import { validateRichTextAndOutline, validateRowQueries } from "./validate-rich-text-outline.mjs";

/** @typedef {Awaited<ReturnType<typeof startTwoWindowFixture>>} Fixture */
/** @param {MacuseSession} session @param {Fixture} fixture */
async function discover(session, fixture) {
  const listing = await checked(session, "macuse_list", { pid: fixture.pid });
  const windows = records(listing["windows"]);
  const windowA = windows.find((w) => w["title"] === fixture.windowA.title);
  const windowB = windows.find((w) => w["title"] === fixture.windowB.title);
  assert.ok(
    windowA?.["isFocused"] === true && windowA["isFrontmostApp"] === true,
    "Fixture Window A must be key in the frontmost app",
  );
  assert.ok(
    windowB?.["isFocused"] === false && typeof windowB["windowId"] === "number",
    "Fixture Window B must be a distinct non-key window",
  );
  assert.notEqual(windowA["windowId"], windowB["windowId"]);
  const target = { pid: fixture.pid, windowId: windowB["windowId"] };
  const observe = () => checked(session, "macuse_observe", target);
  const snapshot = await observe();
  assert.ok(isObject(snapshot["window"]));
  assert.equal(snapshot["window"]["windowId"], target.windowId);
  assert.equal(typeof snapshot["snapshotId"], "string");
  /** @param {string} id */
  const ref = (id) => {
    const value = records(snapshot["elements"]).find((el) => el["identifier"] === id)?.["ref"];
    assert.equal(typeof value, "string", id);
    return value;
  };
  /** @param {Record<string,unknown>} action */
  const act = (action) =>
    session.callTool("macuse_act", {
      ...target,
      snapshotId: snapshot["snapshotId"],
      allowFocus: false,
      action,
    });
  return {
    target,
    windowA: { pid: fixture.pid, windowId: windowA["windowId"] },
    observe,
    ref,
    act,
  };
}
/** @typedef {Awaited<ReturnType<typeof discover>>} Pinned */
/** @param {Pinned} pinned @param {Fixture} fixture */
async function backgroundActions(pinned, fixture) {
  const marker = "Verified Ω🦊";
  const actions = [
    { type: "press", ref: pinned.ref("agent-button") },
    { type: "click", ref: pinned.ref("agent-button") },
    { type: "set_value", ref: pinned.ref("agent-input"), value: marker },
    { type: "set_selected_text", ref: pinned.ref("agent-notes"), text: marker },
    { type: "scroll", ref: pinned.ref("agent-notes-scroll"), direction: "down", amount: 4 },
  ];
  for (const action of actions) {
    const result = await pinned.act(action);
    const meta = result.details.macuse;
    assert.equal(result.isError, false, JSON.stringify(meta));
    const step = records(meta["steps"])[0];
    assert.equal(step?.["focusChanged"], false, action.type);
    assert.equal(step["dispatched"], true, action.type);
    if (action.type === "click") {
      assert.equal(step["delivery"], "background");
      assert.equal(step["method"], "AXPress");
      assert.equal(step["verified"], false);
    }
    assert.equal(meta["dispatched"], true, action.type);
    assert.equal((await fixture.readState()).windowA.isKey, true);
  }
  const state = await waitState(
    fixture,
    (s) => s.windowB.pressCount === 2 && s.windowB.scrollOffset > 0,
  );
  assert.equal(state.windowA.userInputValue, "");
  const elements = records((await pinned.observe())["elements"]);
  assert.equal(elements.find((el) => el["identifier"] === "agent-input")?.["value"], marker);
  const notes = elements.find((el) => el["identifier"] === "agent-notes")?.["value"];
  assert.ok(
    typeof notes === "string" && notes.includes(marker),
    "Selected text must reach Window B",
  );
}
/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function titleTargets(session, pinned, fixture) {
  const before = await fixture.readState();
  // Both siblings have one AXTextField. Only the window title distinguishes the writes.
  const field = { role: "AXTextField" };
  /** @param {string} title @param {unknown} id @param {string} value */
  const edit = async (title, id, value) => {
    const snapshot = await checked(session, "macuse_observe", {
      pid: fixture.pid,
      windowTitle: title.slice(0, title.lastIndexOf(" ")),
      windowTitleMatchMode: "prefix",
    });
    assert.ok(isObject(snapshot["window"]));
    expectSame(snapshot["window"]["windowId"], id);
    const result = await checked(session, "macuse_act", {
      pid: fixture.pid,
      windowTitle: title,
      allowFocus: false,
      action: { type: "set_value", ref: field, value },
    });
    const step = records(result["steps"])[0];
    assert.equal(step?.["verified"], true);
    assert.equal(step["focusChanged"], false);
    const wait = await checked(session, "macuse_wait", {
      pid: fixture.pid,
      windowTitle: title.slice(fixture.titlePrefix.length + 1),
      windowTitleMatchMode: "contains",
      condition: { kind: "element_value", ...field, value },
    });
    assert.equal(wait["matched"], true);
    const state = await fixture.readState();
    assert.equal(state.windowA.isKey, true);
    assert.equal(state.windowB.isKey, false);
    expectSame(state.windowA.becameKeyCount, before.windowA.becameKeyCount);
    return state;
  };
  const b = await edit(fixture.windowB.title, pinned.target.windowId, "Document B");
  assert.equal(b.windowB.agentInputValue, "Document B");
  expectSame(b.windowA.userInputValue, before.windowA.userInputValue);
  const a = await edit(fixture.windowA.title, pinned.windowA.windowId, "Document A");
  assert.equal(a.windowA.userInputValue, "Document A");
  assert.equal(a.windowB.agentInputValue, "Document B");
}
/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function orderedActions(session, { target }, fixture) {
  const before = await fixture.readState();
  const original = before.windowB.agentInputValue;
  const field = { role: "AXTextField" };
  const marker = "Verified Ω🦊";
  assert.notEqual(original, marker);
  const condition = { kind: "element_value", ...field, value: marker };
  const input = { ...target, allowFocus: false };
  /** @param {Awaited<ReturnType<typeof checked>>} batch @param {string[]} types @param {string} value */
  const checkBatch = async (batch, types, value) => {
    assert.equal(batch["dispatched"], true);
    assert.equal(batch["focusChanged"], false);
    const steps = records(batch["steps"]);
    assert.deepEqual(
      steps.map((step) => step["type"]),
      types,
    );
    for (const step of steps) {
      assert.equal(step["dispatched"], step["type"] === "set_value");
      assert.equal(step["focusChanged"], false);
    }
    const after = await fixture.readState();
    expectSame(after.windowB.agentInputValue, value);
    expectDeepEqual(after.windowA, before.windowA);
    assert.equal(after.windowB.isKey, false);
    return steps;
  };
  const success = await checked(session, "macuse_act", {
    ...input,
    actions: [
      { type: "set_value", ref: field, value: marker },
      { type: "wait", condition },
      { type: "read_text", ref: field },
    ],
  });
  assert.equal(success["completedCount"], 3);
  const steps = await checkBatch(success, ["set_value", "wait", "read_text"], marker);
  assert.equal(steps[1]?.["matched"], true);
  assert.equal(steps[2]?.["text"], marker);

  // Restoring the original value makes the same predicate miss. The sentinel must never run.
  const result = await session.callTool("macuse_act", {
    ...input,
    actions: [
      { type: "set_value", ref: field, value: original },
      { type: "wait", condition, timeoutMs: 150, intervalMs: 50 },
      { type: "set_value", ref: field, value: "sentinel" },
    ],
  });
  const failure = result.details.macuse;
  assert.ok(result.isError && isObject(failure["error"]), JSON.stringify(failure));
  assert.equal(failure["error"]["code"], "verification_failed");
  assert.equal(failure["completedCount"], 1);
  const stopped = await checkBatch(failure, ["set_value", "wait"], original);
  assert.equal(stopped[1]?.["matched"], false);
  assert.equal(stopped[1]["timedOut"], true);
}
/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function inactiveTab(session, pinned, fixture) {
  // Quitting the capture fixture's keyboard owner need not make Window A key again.
  await checked(session, "macuse_act", {
    ...pinned.windowA,
    allowFocus: true,
    actions: [
      { type: "window_focus" },
      { type: "select_menu", path: ["Fixture", "Group Windows"] },
    ],
  });
  const grouped = await waitState(
    fixture,
    ({ windowA, windowB }) => windowA.isSelectedTab && windowA.isKey && !windowB.isKey,
  );
  const waited = await checked(session, "macuse_wait", {
    pid: fixture.pid,
    condition: { kind: "window_title", text: fixture.windowB.title, matchMode: "exact" },
    includeAx: false,
  });
  assert.equal(waited["matched"], true);
  assert.ok(isObject(waited["observation"]) && isObject(waited["observation"]["window"]));
  assert.equal(waited["observation"]["window"]["windowId"], pinned.target.windowId);
  // Repeat the write/wait/read and stop-on-miss checks with B's original window ID.
  await orderedActions(session, pinned, fixture);
  expectDeepEqual((await fixture.readState()).windowA, grouped.windowA);
}
/** @param {Awaited<ReturnType<typeof checked>>} observation */
function diffOf({ diff }) {
  assert.ok(isObject(diff));
  return diff;
}
/** @param {MacuseSession} session @param {Pinned} pinned */
async function observationDiffValidation(session, { target, windowA }) {
  const observe = (/** @type {Record<string, unknown>} */ params) =>
    checked(session, "macuse_observe", { ...target, ...params });
  const limited = await observe({ maxElements: 1 });
  const limitedDiff = await observe({ maxElements: 1, diffFromSnapshotId: limited["snapshotId"] });
  assert.equal(diffOf(limitedDiff)["baselineTruncated"], true);
  assert.equal(limitedDiff["truncated"], true);
  const { snapshotId } = await observe({ scope: "menubar" });
  const menu = await observe({ scope: "menubar", diffFromSnapshotId: snapshotId });
  expectSame(diffOf(menu)["fromSnapshotId"], snapshotId);
  for (const [input, code] of /** @type {const} */ ([
    [{ diffFromSnapshotId: "missing" }, "stale_snapshot"],
    [{ diffFromSnapshotId: snapshotId }, "target_changed"],
    [{ diffFromSnapshotId: snapshotId, scope: "menubar", ...windowA }, "target_changed"],
    [{ diffFromSnapshotId: snapshotId, scope: "menubar", includeBounds: true }, "invalid_argument"],
  ])) {
    const result = await session.callTool("macuse_observe", { ...target, ...input });
    const { error } = result.details.macuse;
    assert.ok(result.isError && isObject(error));
    assert.equal(error["code"], code);
  }
}
/**
 * @param {Awaited<ReturnType<typeof checked>>} observation
 * @param {string} identifier
 * @param {{beforeRef: unknown, before: string, after: string}} expected
 */
function changedValue(observation, identifier, { beforeRef, before, after }) {
  const change = records(diffOf(observation)["changed"]).find(
    ({ element }) => isObject(element) && element["identifier"] === identifier,
  );
  assert.ok(change && isObject(change["element"]) && isObject(change["changes"]));
  expectSame(change["beforeRef"], beforeRef);
  assert.equal(change["element"]["value"], after);
  assert.deepEqual(change["changes"]["value"], { before, after });
  assert.equal(change["changes"]["ref"], undefined);
  assert.equal(typeof change["element"]["ref"], "string");
  return change["element"]["ref"];
}
/**
 * @param {Pinned["target"]} target
 * @param {{ identifier: string, value: string, signal: AbortSignal }} options
 * @param {() => Promise<void>} change
 */
async function waitForFieldChange(target, { identifier, value, signal }, change) {
  // Mutations fence reads within one session; observe the change from a second session.
  const owner = new Session();
  const watcher = validationSession(owner, signal);
  await withCleanup(
    async () => {
      await checked(watcher, "macuse_wait", {
        ...target,
        condition: { kind: "window_present" },
        includeAx: false,
      });
      const [read, write] = await Promise.allSettled([
        checked(watcher, "macuse_wait", {
          ...target,
          intervalMs: 5000,
          timeoutMs: 7000,
          includeAx: false,
          condition: { kind: "element_value", text: identifier, value },
        }),
        delay(300, undefined, { signal }).then(change),
      ]);
      if (write.status === "rejected") {
        throw new Error("Fixture field change failed", { cause: write.reason });
      }
      if (read.status === "rejected") {
        throw new Error("Fixture wait failed", { cause: read.reason });
      }
      const wait = read.value;
      assert.equal(wait["matched"], true);
      assert.ok(
        typeof wait["elapsedMs"] === "number" && wait["elapsedMs"] < 5000,
        "Notification must beat the fallback poll",
      );
    },
    () => owner.stop(),
  );
}

/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function observationDiffs(session, pinned, fixture) {
  const identifier = "agent-input";
  const marker = "MAC-208 fixture value";
  const original = (await fixture.readState()).windowB.agentInputValue;
  /** @param {Record<string, unknown>} [params] */
  const observe = (params = {}) =>
    checked(session, "macuse_observe", { ...pinned.target, ...params });
  const full = await observe();
  const field = records(full["elements"]).find((element) => element["identifier"] === identifier);
  assert.ok(field && typeof field["ref"] === "string");
  assert.equal(field["value"], original);
  const subtree = await observe({ snapshotId: full["snapshotId"], rootRef: field["ref"] });
  const filtered = await observe({ query: identifier });
  const renumbered = records(filtered["elements"]).find(
    (element) => element["identifier"] === identifier,
  );
  assert.ok(renumbered && typeof renumbered["ref"] === "string");
  assert.notEqual(renumbered["ref"], field["ref"]);
  const filteredOut = await observe({ query: marker });

  /** @param {unknown} snapshotId @param {unknown} ref @param {string} value */
  const setValue = async (snapshotId, ref, value) => {
    const result = await checked(session, "macuse_act", {
      ...pinned.target,
      snapshotId,
      action: { type: "set_value", ref, value },
      observeAfter: true,
      settleMs: 80,
    });
    assert.ok(isObject(result["settle"]) && typeof result["settle"]["elapsedMs"] === "number");
    assert.ok(result["settle"]["elapsedMs"] >= 80);
    assert.ok(result["settle"]["reason"] === "quiet" || result["settle"]["reason"] === "deadline");
    assert.equal(
      records(result["elements"]).find((el) => el["identifier"] === identifier)?.["value"],
      value,
    );
    await waitState(fixture, (state) => state.windowB.agentInputValue === value);
  };
  await withCleanup(
    async () => {
      await waitForFieldChange(
        pinned.target,
        { identifier, value: marker, signal: session.signal },
        () => setValue(full["snapshotId"], field["ref"], marker),
      );
      const delta = await observe({
        diffFromSnapshotId: full["snapshotId"],
        compact: true,
        interactiveOnly: false,
        includeBounds: false,
        maxDepth: 24,
        maxElements: 600,
      });
      assert.notEqual(delta["snapshotId"], full["snapshotId"]);
      assert.ok(
        isObject(delta["window"]) && delta["window"]["windowId"] === pinned.target.windowId,
      );
      assert.equal(delta["elements"], undefined);
      expectSame(diffOf(delta)["fromSnapshotId"], full["snapshotId"]);
      assert.deepEqual([diffOf(delta)["baselineTruncated"], delta["truncated"]], [false, false]);
      const values = { before: original, after: marker };
      const newRef = changedValue(delta, identifier, { ...values, beforeRef: field["ref"] });

      const scoped = await observe({
        diffFromSnapshotId: subtree["snapshotId"],
        snapshotId: filtered["snapshotId"],
        rootRef: renumbered["ref"],
      });
      changedValue(scoped, identifier, { ...values, beforeRef: "e1" });
      const entered = await observe({
        diffFromSnapshotId: filteredOut["snapshotId"],
        query: marker,
      });
      const added = records(diffOf(entered)["added"]).find(
        (element) => element["identifier"] === identifier,
      );
      assert.ok(added && typeof added["ref"] === "string");
      assert.equal(added["value"], marker);

      // A diff that reports no changes still retains every fresh element for actions.
      const empty = await observe({ diffFromSnapshotId: delta["snapshotId"] });
      const { added: appeared, removed, changed } = diffOf(empty);
      assert.deepEqual([appeared, removed, changed], [[], [], []]);
      await setValue(empty["snapshotId"], newRef, original);
      const left = await observe({ diffFromSnapshotId: entered["snapshotId"], query: marker });
      assert.deepEqual(diffOf(left)["removed"], [added]);
    },
    async () => {
      if ((await fixture.readState()).windowB.agentInputValue !== original) {
        await setValue(full["snapshotId"], field["ref"], original);
      }
    },
  );
  assert.equal((await fixture.readState()).windowA.isKey, true);
}
/** @param {Pinned} pinned @param {Fixture} fixture */
async function refusals(pinned, fixture) {
  const before = await fixture.readState();
  for (const action of [
    { type: "type", text: "refused" },
    { type: "key", key: "a" },
    { type: "paste", text: "refused" },
    { type: "click", delivery: "background", ref: pinned.ref("agent-button") },
    { type: "click", clickCount: 2, ref: pinned.ref("agent-button") },
    { type: "select_menu", path: ["Fixture", "Export", "PDF..."] },
  ]) {
    const result = await pinned.act(action);
    assert.equal(result.isError, true, action.type);
    const meta = result.details.macuse;
    assert.ok(isObject(meta["error"]));
    assert.equal(meta["error"]["code"], "focus_required", JSON.stringify(meta));
    assert.equal(meta["dispatched"], false);
    assert.equal(meta["outcome"], "not_dispatched");
    assert.equal(meta["completedCount"], 0);
    assert.equal(records(meta["steps"])[0]?.["focusChanged"], false);
    expectDeepEqual(await fixture.readState(), before);
  }
}
/** @param {Awaited<ReturnType<MacuseSession["callTool"]>>} result @param {string} code */
function assertRefused(result, code) {
  const meta = result.details.macuse;
  assert.ok(result.isError && isObject(meta["error"]), JSON.stringify(meta));
  assert.equal(meta["error"]["code"], code, JSON.stringify(meta));
  assert.equal(meta["completedCount"], 0);
}
/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function namedRows(session, { target, observe }, fixture) {
  // Group A is expanded by the snapshot-ref checks. Every row has a Pin button.
  const before = await fixture.readState();
  const input = { ...target, allowFocus: false };
  const ref = { role: "AXOutline", text: "agent-outline" };
  const pin = { role: "AXButton", text: "Pin" };
  const within = { role: "AXRow", text: "Item A2" };
  assertRefused(
    await session.callTool("macuse_act", { ...input, action: { type: "press", ref: pin } }),
    "ambiguous_target",
  );
  const batch = await checked(session, "macuse_act", {
    ...input,
    actions: [
      { type: "press", ref: { ...pin, within } },
      { type: "wait", condition: { kind: "element_present", ...pin, text: "Unpin", within } },
      { type: "read_rows", ref },
    ],
  });
  assert.equal(batch["focusChanged"], false);
  const [, wait, table] = records(batch["steps"]);
  assert.equal(wait?.["matched"], true);
  assert.equal(table?.["dispatched"], false);
  assert.equal(table["rowCount"], 4);
  assert.deepEqual(
    records(table["rows"]).map(({ index, cells }) => [index, cells]),
    [
      [0, ["Group A", "Pin"]],
      [1, ["Item A1", "Pin"]],
      [2, ["Item A2", "Unpin"]],
      [3, ["Group B", "Pin"]],
    ],
  );
  expectDeepEqual((await fixture.readState()).windowB.outlinePinnedTitles, ["Item A2"]);
  // A window-wide wait would still see three other Pin buttons.
  const absent = await checked(session, "macuse_wait", {
    ...target,
    condition: { kind: "element_absent", ...pin, matchMode: "exact", within },
  });
  assert.equal(absent["matched"], true);
  await validateRowQueries(session, target, fixture);

  const snapshot = await observe();
  const groupB = records(snapshot["elements"]).findLast((el) => el["role"] === "AXRow");
  assert.ok(groupB && typeof groupB["ref"] === "string");
  const expanded = await checked(session, "macuse_act", {
    ...input,
    snapshotId: snapshot["snapshotId"],
    action: { type: "set_disclosing", ref: groupB["ref"], disclosing: true },
  });
  assert.equal(expanded["focusChanged"], false);
  const viewport = (await fixture.readState()).windowB.outlineVisibleTitles;
  const last = "Item B8";
  assert.ok(viewport.length > 0 && !viewport.includes(last), JSON.stringify(viewport));
  const selected = await checked(session, "macuse_act", {
    ...input,
    actions: [
      { type: "select_rows", rowRefs: [{ text: "Item B7" }] },
      { type: "read_rows", start: 11, count: 1 },
    ],
  });
  assert.equal(selected["focusChanged"], false);
  const [selection, page] = records(selected["steps"]);
  assert.equal(selection?.["selectedCount"], 1);
  assert.equal(page?.["rowCount"], 12);
  expectDeepEqual((await fixture.readState()).windowB.outlineSelectedTitles, ["Item B7"]);
  const rows = records(page["rows"]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row?.["index"], 11);
  assert.deepEqual(row["cells"], [last, "Pin"]);
  const indexed = await checked(session, "macuse_act", {
    ...input,
    action: { type: "select_rows", rowRefs: [{ index: row["index"], text: row["cells"][0] }] },
  });
  assert.equal(indexed["focusChanged"], false);
  const after = await fixture.readState();
  expectDeepEqual(after.windowB.outlineSelectedTitles, [last]);
  expectDeepEqual(after.windowB.outlineVisibleTitles, viewport);
  assert.equal(after.windowB.isKey, false);
  expectDeepEqual(after.windowA, before.windowA);

  // Neither partial selection nor falling back to the right label at the wrong index is safe.
  for (const [code, rowRefs] of /** @type {const} */ ([
    ["ambiguous_target", [{ text: "Item A2" }, { text: "Item A", matchMode: "prefix" }]],
    ["target_changed", [{ index: row["index"] - 1, text: "Item A2" }]],
  ])) {
    const result = await session.callTool("macuse_act", {
      ...input,
      action: { type: "select_rows", ref, rowRefs },
    });
    assertRefused(result, code);
    assert.equal(result.details.macuse["dispatched"], false);
    expectDeepEqual(await fixture.readState(), after);
  }
}
/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function menuCommands(session, pinned, fixture) {
  const snapshot = await checked(session, "macuse_observe", { ...pinned.target, scope: "menubar" });
  const pdf = records(snapshot["elements"]).find(
    (el) => el["role"] === "AXMenuItem" && el["title"] === "PDF…",
  );
  assert.ok(
    pdf && typeof pdf["ref"] === "string" && pdf["cmdChar"] === "P",
    "Expected fixture PDF menu command and shortcut",
  );

  for (const action of [
    { type: "press", ref: pdf["ref"] },
    { type: "action", name: "AXPress", ref: pdf["ref"] },
  ]) {
    assertRefused(
      await session.callTool("macuse_act", {
        allowFocus: false,
        ...pinned.target,
        snapshotId: snapshot["snapshotId"],
        action,
      }),
      "focus_required",
    );
  }
  for (const [title, code] of Object.entries({
    "Disabled Item": "unsupported_action",
    Duplicate: "ambiguous_target",
    Missing: "target_not_found",
    Export: "unsupported_action",
  })) {
    assertRefused(
      await session.callTool("macuse_act", {
        allowFocus: false,
        ...pinned.windowA,
        action: { type: "select_menu", path: ["Fixture", title] },
      }),
      code,
    );
  }
  assert.equal((await fixture.readState()).menuInvocations, 0);
  const result = await checked(session, "macuse_act", {
    allowFocus: false,
    ...pinned.windowA,
    action: { type: "select_menu", path: ["Fixture", "Export", "PDF..."] },
  });
  const step = records(result["steps"])[0];
  assert.deepEqual(step?.["matchedPath"], ["Fixture", "Export", "PDF…"]);
  assert.equal(step["dispatched"], true);
  assert.equal(step["verified"], false);
  assert.equal(step["focusChanged"], false);
  const state = await waitState(fixture, (s) => s.menuInvocations === 1);
  assert.equal(state.lastMenuCommand, "PDF…");
  expectSame(state.lastMenuWindowTitle, fixture.windowA.title);
  assert.equal(state.windowA.isKey, true);
}
/** @param {MacuseSession} session @param {Fixture} fixture @param {string} title */
async function waitForStatusItem(session, fixture, title) {
  const end = Date.now() + 3000;
  do {
    const snapshot = await checked(session, "macuse_observe", {
      scope: "extras",
      pid: fixture.pid,
    });
    if (records(snapshot["elements"]).some((item) => item["title"] === title)) {
      return;
    }
    await delay(40);
  } while (Date.now() < end);
  assert.fail(`Fixture PID ${fixture.pid} did not publish its status item`);
}
/** @param {MacuseSession} session */
async function extrasIdentity(session) {
  const desktop = await checked(session, "macuse_observe", { scope: "extras" });
  assert.equal(typeof desktop["snapshotId"], "string");
  assert.ok(records(desktop["elements"]).length > 0);
  assert.equal(desktop["window"], undefined);

  const title = "MX";
  const first = await startStatusItemFixture(title, session.signal);
  await withCleanup(
    async () => {
      const second = await startStatusItemFixture(title, session.signal);
      await withCleanup(
        async () => {
          await waitForStatusItem(session, first, title);
          await waitForStatusItem(session, second, title);
          const snap = await checked(session, "macuse_observe", { scope: "extras", query: title });
          const items = records(snap["elements"]);
          /** @param {Fixture} fixture */
          const ref = (fixture) => {
            const matches = items.filter(
              (el) =>
                el["pid"] === fixture.pid &&
                el["bundleId"] === fixture.bundleId &&
                el["title"] === title,
            );
            assert.ok(
              matches.length === 1 && typeof matches[0]?.["ref"] === "string",
              `Missing owned status item for PID ${fixture.pid}`,
            );
            return matches[0]["ref"];
          };
          const a = ref(first),
            b = ref(second);
          assert.notEqual(a, b);
          assert.notEqual(first.pid, second.pid);
          const args = {
            snapshotId: snap["snapshotId"],
          };
          await stopFixture(first);
          assertRefused(
            await session.callTool("macuse_act", { ...args, action: { type: "press", ref: a } }),
            "target_changed",
          );
          await checked(session, "macuse_act", { ...args, action: { type: "press", ref: b } });
          const state = await waitState(second, (s) => s.menuInvocations === 1);
          assert.equal(state.lastMenuCommand, title);
        },
        () => stopFixture(second),
      );
    },
    () => stopFixture(first),
  );
  return { desktopItems: records(desktop["elements"]).length, identicalStatusItems: 2 };
}

/** @param {unknown} match @param {string} label */
function assertOcrMatch(match, label) {
  assert.ok(isObject(match));
  assert.equal(match["text"], label);
  const { confidence, frame, center } = match;
  assert.ok(typeof confidence === "number" && confidence >= 0 && confidence <= 1);
  assert.ok(isObject(frame) && isObject(center));
  const { x, y, width, height } = frame;
  assert.ok(typeof x === "number" && typeof y === "number");
  assert.ok(typeof width === "number" && width > 0);
  assert.ok(typeof height === "number" && height > 0);
  assert.equal(center["x"], x + width / 2);
  assert.equal(center["y"], y + height / 2);
}

/** @param {MacuseSession} session @param {Fixture} fixture @param {Pinned["windowA"]} windowA */
async function checkOcrDrag(session, fixture, windowA) {
  const before = (await fixture.readState()).windowA;
  assert.equal(before.isKey, false);
  assert.equal(before.cardMoved, false);
  const input = { ...windowA, allowFocus: false };
  const source = { sameRowAs: "Staging", sameColumnAs: "Queue" };
  const destination = { sameRowAs: "Staging", sameColumnAs: "Ready" };
  const toRef = { ocr: "Drop", ...destination };
  // Testing and Staging both have a Card in Queue. A column alone cannot identify it.
  const ambiguous = await session.callTool("macuse_act", {
    ...input,
    action: { type: "drag", fromRef: { ocr: "Card", sameColumnAs: "Queue" }, toRef },
  });
  assertRefused(ambiguous, "ambiguous_target");
  assert.equal(ambiguous.details.macuse["dispatched"], false);
  expectDeepEqual((await fixture.readState()).windowA, before);
  const result = await checked(session, "macuse_act", {
    ...input,
    actions: [
      { type: "drag", fromRef: { ocr: "Card", ...source }, toRef },
      { type: "wait", condition: { kind: "ocr_present", text: "Card", ...destination } },
    ],
  });
  const [drag, wait] = records(result["steps"]);
  // The inactive app can move AX focus from B to A without taking keyboard focus.
  assert.equal(result["userFocusChanged"], false);
  assert.equal(drag?.["delivery"], "background");
  assert.equal(drag["dispatched"], true);
  assertOcrMatch(drag["fromOcrMatch"], "Card");
  assertOcrMatch(drag["toOcrMatch"], "Drop");
  assert.equal(wait?.["matched"], true);
  assert.ok(isObject(wait["observation"]));
  assert.equal(wait["observation"]["ocrMatchCount"], 1);
  assertOcrMatch(wait["observation"]["ocrMatch"], "Card");
  // A Card remains in the same row and another in the same column, but not at their intersection.
  const absent = await checked(session, "macuse_wait", {
    ...windowA,
    condition: { kind: "ocr_absent", text: "Card", ...source },
  });
  assert.equal(absent["matched"], true);
  assert.ok(isObject(absent["observation"]));
  assert.equal(absent["observation"]["ocrMatchCount"], 0);
  assert.equal(absent["observation"]["ocrMatch"], undefined);
  assert.deepEqual((await fixture.readState()).windowA, { ...before, cardMoved: true });
}

/** @param {MacuseSession} session @param {Fixture} fixture @param {Pinned} pinned */
async function checkOcrActions(session, fixture, pinned) {
  // A click in another window of the frontmost app can take key focus.
  const foreground = await startTwoWindowFixture({
    titlePrefix: "OCR Keyboard Owner",
    signal: session.signal,
  });
  await withCleanup(
    async () => {
      const before = await waitState(foreground, (s) => s.windowA.isKey);
      const target = await waitState(fixture, (s) => !s.windowA.isKey && !s.windowB.isKey);
      const label = "Increment";
      const result = await checked(session, "macuse_act", {
        windowId: pinned.target.windowId,
        allowFocus: false,
        action: { type: "click", ref: { ocr: label } },
      });
      const step = records(result["steps"])[0];
      assert.equal(step?.["delivery"], "background");
      assert.equal(step["dispatched"], true);
      assert.equal(step["focusChanged"], false);
      assertOcrMatch(step["ocrMatch"], label);
      const after = await waitState(
        fixture,
        (s) => s.windowB.pressCount === target.windowB.pressCount + 1,
      );
      assert.equal(after.windowB.isKey, false);
      await checkOcrDrag(session, fixture, pinned.windowA);
      expectDeepEqual((await foreground.readState()).windowA, before.windowA);
    },
    () => stopFixture(foreground),
  );
}

/** @param {MacuseSession} session @param {NativeClient} client @param {Pinned} pinned @param {Fixture} fixture */
async function checkCaptureAndOcr(session, client, pinned, fixture) {
  const access = await client.call("permissions", {}, { signal: session.signal });
  assert.ok(isObject(access));
  if (access["screenCapture"] !== true) {
    return "not granted";
  }
  /** @param {Record<string, unknown>} options */
  const observe = async (options) => {
    const result = await session.callTool("macuse_observe", { ...pinned.target, ...options });
    assert.equal(result.isError, false, JSON.stringify(result.details.macuse["error"]));
    assert.ok(
      result.content.some((p) => p.type === "text" && /OCR:[\s\S]*Count/i.test(p.text)),
      "Expected counter in OCR from Window B",
    );
    return result;
  };
  const full = await observe({ screenshot: true, ocr: true });
  assert.ok(full.content.some((p) => p.type === "image"));
  assert.ok(records(full.details.macuse["ocr"]).some((line) => line["text"] === "Increment"));
  const cropRef = { text: "agent-status" };
  const cropped = await observe({ cropRef, includeAx: false, ocr: "text" });
  assert.equal(cropped.details.macuse["screenshot"], undefined);
  assert.ok(cropped.content.every((p) => p.type !== "image"));
  assert.ok(!records(cropped.details.macuse["ocr"]).some((line) => line["text"] === "Increment"));
  await checkOcrActions(session, fixture, pinned);
  return "passed";
}

export async function liveFixture({ withCapture = false } = {}) {
  return withSignals(async ({ signal }) => {
    const fixture = await startTwoWindowFixture({ paintedBoard: withCapture, signal });
    return withCleanup(
      async () => {
        signal.throwIfAborted();
        const nativeClient = new NativeClient();
        const owner = new Session({ nativeClient });
        const session = validationSession(owner, signal);
        return withCleanup(
          async () => {
            const ping = await nativeClient.call("ping", {}, { signal });
            assert.ok(isObject(ping) && typeof ping["pid"] === "number");
            await waitState(fixture, (s) => s.windowA.isKey && !s.windowB.isKey);
            const pinned = await discover(session, fixture);
            await backgroundActions(pinned, fixture);
            const richTextAndOutline = await validateRichTextAndOutline(session, pinned, fixture);
            await refusals(pinned, fixture);
            await observationDiffs(session, pinned, fixture);
            await observationDiffValidation(session, pinned);
            await titleTargets(session, pinned, fixture);
            await orderedActions(session, pinned, fixture);
            await namedRows(session, pinned, fixture);
            const waited = await checked(session, "macuse_wait", {
              ...pinned.target,
              condition: { kind: "title_contains", text: fixture.windowB.title },
            });
            assert.equal(waited["matched"], true);
            const waitedEl = await checked(session, "macuse_wait", {
              ...pinned.target,
              condition: { kind: "element_present", role: "AXButton", text: "agent-button" },
            });
            assert.equal(waitedEl["matched"], true);
            assert.ok(
              isObject(waitedEl["observation"]) && isObject(waitedEl["observation"]["element"]),
            );
            const waitedRef = waitedEl["observation"]["element"]["ref"];
            const waitedSnapId = waitedEl["observation"]["snapshotId"];
            assert.equal(typeof waitedRef, "string");
            assert.equal(typeof waitedSnapId, "string");
            const waitedSnapMatch = records(waitedEl["observation"]["elements"]).find(
              (el) => el["ref"] === waitedRef,
            );
            assert.equal(waitedSnapMatch?.["identifier"], "agent-button");
            const state = await fixture.readState();
            assert.equal(state.windowA.isKey, true, JSON.stringify(state));
            await menuCommands(session, pinned, fixture);
            const extras = await extrasIdentity(session);
            const sheet = await validateSheetSurface(session, pinned, fixture);
            const popover = await validatePopoverSurface(session, pinned, fixture);
            const openMenu = await validateOpenMenuSurface(session, pinned, fixture);
            const systemSurfaces = await validateReadOnlySystemSurfaces(session);
            const captureAndOcr = withCapture
              ? await checkCaptureAndOcr(session, nativeClient, pinned, fixture)
              : "skipped (pass --with-capture to opt in)";
            await inactiveTab(session, pinned, fixture);
            await owner.stop();
            assert.equal(nativeClient.status().running, false);
            return {
              windows: 2,
              backgroundActions: 5,
              richTextAndOutline,
              focusRefusals: 8,
              observationDiffs: true,
              titleTargets: true,
              orderedActions: true,
              namedRows: true,
              menuCommand: true,
              extras,
              sheet,
              popover,
              openMenu,
              systemSurfaces,
              wait: true,
              captureAndOcr,
              inactiveTab: true,
              helperDisconnected: true,
            };
          },
          () => owner.stop(),
        );
      },
      () => stopFixture(fixture),
    );
  });
}
