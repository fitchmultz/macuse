import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../lib/guards.mjs";

/** @typedef {import("../lib/macuse-session.mjs").MacuseSession} MacuseSession */
/** @typedef {Awaited<ReturnType<typeof import("./actuator-fixture.mjs").startTwoWindowFixture>>} Fixture */
/** @typedef {{ target: { pid: number, windowId: number }, windowA: { windowId: unknown }, ref: (id: string) => unknown, act: (action: Record<string, unknown>) => Promise<import("../lib/macuse-session.mjs").MacuseResult> }} PinnedTarget */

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

/** @param {MacuseSession} session @param {Record<string, unknown>} input */
async function waitForObservation(session, input) {
  const wait = await checked(session, "macuse_wait", { ...input, timeoutMs: 3000 });
  assert.equal(wait.matched, true, JSON.stringify(wait.observation));
  assert.ok(isObject(wait.observation));
  return wait.observation;
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validateSheetSurface(session, pinned, fixture) {
  const before = await fixture.readState();
  assert.equal(before.windowA.isKey, true);
  const live = await checked(session, "macuse_act", {
    ...pinned.target,
    allowFocus: false,
    observeAfter: true,
    actions: [
      { type: "press", ref: { role: "AXButton", text: "Open Sheet" } },
      { type: "set_value", ref: { childRole: "AXSheet", text: "sheet-input" }, value: "Live OK" },
      { type: "press", ref: { childRole: "AXSheet", text: "Confirm Sheet" } },
    ],
  });
  assert.ok(isObject(live.window) && live.window.windowId === pinned.target.windowId);
  assert.equal(live.completedCount, 3);
  for (const step of records(live.steps)) {
    assert.ok(isObject(step.focusBefore));
    assert.equal(step.focusBefore.frontmostPid, fixture.pid);
    assert.equal(step.focusBefore.targetFocusedWindowId, pinned.windowA.windowId);
    assert.equal(step.focusChanged, false);
  }
  await waitForObservation(session, {
    ...pinned.target,
    condition: { kind: "window_absent", role: "AXSheet" },
  });
  const after = await waitState(
    fixture,
    (s) => !s.windowB.sheetOpen && s.windowB.sheetConfirmCount === 1,
  );
  assert.equal(after.windowB.sheetInputValue, "Live OK");
  assert.deepEqual(after.windowA, before.windowA);

  const opened = await pinned.act({ type: "press", ref: pinned.ref("agent-sheet-button") });
  assert.equal(opened.isError, false, JSON.stringify(opened.details.macuse));
  const obs = await waitForObservation(session, {
    ...pinned.target,
    condition: { kind: "window_present", role: "AXSheet" },
  });
  const sheet = obs.window;
  assert.ok(isObject(sheet) && sheet.role === "AXSheet" && typeof sheet.windowId === "number");
  assert.equal(sheet.parentWindowId, pinned.target.windowId);
  assert.notEqual(sheet.windowId, pinned.target.windowId);
  const elements = records(obs.elements);
  const inputRef = elements.find((el) => el.identifier === "sheet-input")?.ref;
  const confirmRef = elements.find((el) => el.identifier === "sheet-confirm-button")?.ref;
  assert.equal(typeof inputRef, "string");
  assert.equal(typeof confirmRef, "string");
  await checked(session, "macuse_act", {
    windowId: sheet.windowId,
    snapshotId: obs.snapshotId,
    actions: [
      { type: "set_value", ref: inputRef, value: "Sheet OK" },
      { type: "press", ref: confirmRef },
    ],
  });
  await waitForObservation(session, {
    ...pinned.target,
    condition: { kind: "window_absent", role: "AXSheet" },
  });
  const state = await waitState(
    fixture,
    (s) => !s.windowB.sheetOpen && s.windowB.sheetConfirmCount === 2,
  );
  assert.equal(state.windowB.sheetInputValue, "Sheet OK");
  return { sheetWindowId: sheet.windowId };
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validatePopoverSurface(session, pinned, fixture) {
  const opened = await pinned.act({ type: "press", ref: pinned.ref("agent-popover-button") });
  assert.equal(opened.isError, false, JSON.stringify(opened.details.macuse));
  const obs = await waitForObservation(session, {
    ...pinned.target,
    condition: { kind: "window_present", role: "AXPopover" },
  });
  const popover = obs.window;
  assert.ok(
    isObject(popover) && popover.role === "AXPopover" && typeof popover.windowId === "number",
  );
  assert.equal(popover.parentWindowId, pinned.target.windowId);
  assert.notEqual(popover.windowId, pinned.target.windowId);
  const actionRef = records(obs.elements).find(
    (el) => el.identifier === "popover-action-button",
  )?.ref;
  assert.equal(typeof actionRef, "string");
  await checked(session, "macuse_act", {
    windowId: popover.windowId,
    snapshotId: obs.snapshotId,
    action: { type: "press", ref: actionRef },
  });
  await waitForObservation(session, {
    ...pinned.target,
    condition: { kind: "window_absent", role: "AXPopover" },
  });
  await waitState(fixture, (s) => !s.windowB.popoverOpen && s.windowB.popoverActionCount === 1);
  return { popoverWindowId: popover.windowId };
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validateOpenMenuSurface(session, pinned, fixture) {
  const opened = await pinned.act({ type: "press", ref: pinned.ref("agent-menu-button") });
  assert.equal(opened.isError, false, JSON.stringify(opened.details.macuse));
  const snap = await waitForObservation(session, {
    scope: "menus",
    pid: fixture.pid,
    condition: { kind: "element_present", role: "AXMenuItem", title: "Popup Action" },
  });
  const item = snap.element;
  assert.ok(isObject(item) && typeof item.ref === "string");
  assert.equal(item.cmdChar, "K");
  const submenuItem = records(snap.elements).find(
    (el) => el.role === "AXMenuItem" && el.title === "Popup Submenu",
  );
  assert.equal(submenuItem?.hasSubmenu, true);
  await checked(session, "macuse_act", {
    snapshotId: snap.snapshotId,
    pid: fixture.pid,
    action: { type: "press", ref: item.ref },
  });
  await waitForObservation(session, {
    condition: { kind: "element_absent", ref: item.ref, snapshotId: snap.snapshotId },
    includeAx: false,
  });
  const state = await waitState(fixture, (s) => s.windowB.popupMenuCount === 1);
  assert.equal(state.windowB.lastPopupCommand, "Popup Action");
  return { menuElements: records(snap.elements).length };
}

/** Read-only verification of live Dock and Notification Center; never mutates them.
 * @param {MacuseSession} session
 */
export async function validateReadOnlySystemSurfaces(session) {
  const dock = await checked(session, "macuse_observe", { scope: "dock" });
  assert.equal(dock.scope, "dock");
  assert.equal(typeof dock.snapshotId, "string");
  assert.equal(dock.window, undefined);
  const dockItems = records(dock.elements);
  assert.ok(dockItems.length > 0, "Expected at least one Dock item");
  assert.ok(dockItems.every((item) => item.role === "AXDockItem"));

  const notifications = await checked(session, "macuse_observe", { scope: "notifications" });
  assert.equal(notifications.scope, "notifications");
  assert.equal(typeof notifications.snapshotId, "string");
  assert.equal(notifications.window, undefined);
  const notificationItems = records(notifications.elements);
  return { dockItems: dockItems.length, notificationElements: notificationItems.length };
}
