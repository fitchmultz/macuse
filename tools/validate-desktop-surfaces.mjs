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

/** @param {Record<string, unknown>} live @param {Record<string, unknown>[]} steps */
function checkSheetFocus(live, steps) {
  // The app can move focus when presenting a sheet, even without an activation request.
  // A changed keyboard recipient within one window isn't visible in the window IDs.
  for (const result of [...steps, live]) {
    assert.equal(result.dispatched, true);
    assert.ok(isObject(result.focusBefore) && isObject(result.focusAfter));
    assert.equal(typeof result.focusChanged, "boolean");
    for (const key of ["frontmostPid", "frontmostWindowId"]) {
      const before = result.focusBefore[key];
      const after = result.focusAfter[key];
      if (![before, after].every(Number.isInteger)) {
        // A different keyboard recipient or another sample can still prove a move.
        assert.ok(result.userFocusChanged === null || result.userFocusChanged === true);
      } else if (before !== after) {
        assert.equal(result.userFocusChanged, true);
      }
    }
    if (result.focusChanged === false) {
      assert.deepEqual(result.focusAfter, result.focusBefore);
    }
    if (live.focusChanged === false) {
      assert.equal(result.focusChanged, false);
      assert.deepEqual(result.focusBefore, live.focusBefore);
    }
  }
  assert.deepEqual(live.focusBefore, steps[0]?.focusBefore);
  // The sheet may finish closing between the last step and the post-action observation.
  return [...steps.flatMap((step) => [step.focusBefore, step.focusAfter]), live.focusAfter].filter(
    isObject,
  );
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
async function validateLiveSheet(session, pinned, fixture) {
  const before = await fixture.readState();
  assert.equal(before.windowA.isKey, true);
  assert.equal(before.windowB.sheetConfirmCount, 0);
  const live = await checked(session, "macuse_act", {
    ...pinned.target,
    allowFocus: false,
    observeAfter: true,
    actions: [
      { type: "press", ref: { text: "Open Sheet" } },
      { type: "set_value", ref: { childRole: "AXSheet", text: "sheet-input" }, value: "Live OK" },
      { type: "press", ref: { childRole: "AXSheet", text: "Confirm Sheet" } },
    ],
  });
  assert.ok(isObject(live.window));
  assert.equal(live.window.windowId, pinned.target.windowId);
  assert.equal(live.completedCount, 3);
  const steps = records(live.steps);
  assert.deepEqual(
    steps.map((step) => step.type),
    ["press", "set_value", "press"],
  );
  assert.equal(steps[1]?.verified, true);
  assert.equal(steps[1].readbackMatched, "exact");
  const samples = checkSheetFocus(live, steps);
  assert.ok(isObject(live.focusBefore));
  assert.ok(isObject(live.focusAfter));
  assert.equal(live.focusBefore.frontmostPid, fixture.pid);
  assert.equal(live.focusBefore.targetFocusedWindowId, pinned.windowA.windowId);
  await waitForObservation(session, {
    ...pinned.target,
    condition: { kind: "window_absent", role: "AXSheet" },
  });
  const after = await waitState(
    fixture,
    (s) => !s.windowB.sheetOpen && s.windowB.sheetConfirmCount === 1,
  );
  assert.equal(after.windowB.sheetInputValue, "Live OK");
  assert.deepEqual(after.windowA, {
    ...before.windowA,
    isKey: after.windowA.isKey,
    becameKeyCount: after.windowA.becameKeyCount,
  });
  if (live.focusChanged === false) {
    assert.equal(after.windowA.becameKeyCount, before.windowA.becameKeyCount);
  }
  const leftUserWindow = samples.some(
    ({ targetFocusedWindowId: id }) => typeof id === "number" && id !== pinned.windowA.windowId,
  );
  if (leftUserWindow && after.windowA.isKey) {
    assert.ok(after.windowA.becameKeyCount > before.windowA.becameKeyCount);
  }
  assert.equal(after.windowB.agentInputValue, before.windowB.agentInputValue);
  if (after.windowA.isKey || after.windowB.isKey) {
    assert.equal(live.focusAfter.frontmostPid, fixture.pid);
    assert.equal(
      live.focusAfter.targetFocusedWindowId,
      after.windowA.isKey ? pinned.windowA.windowId : pinned.target.windowId,
    );
  }
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validateSheetSurface(session, pinned, fixture) {
  await validateLiveSheet(session, pinned, fixture);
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
