import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../lib/auxiliary-schema.mjs";

/** @typedef {import("../lib/macuse-session.mjs").MacuseSession} MacuseSession */
/** @typedef {Awaited<ReturnType<typeof import("./actuator-fixture.mjs").startTwoWindowFixture>>} Fixture */
/** @typedef {{ target: { pid: number, windowId: number }, ref: (id: string) => unknown, act: (action: Record<string, unknown>) => Promise<import("../lib/macuse-session.mjs").MacuseResult> }} PinnedTarget */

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

/** @param {MacuseSession} session @param {number} pid @param {string} role */
async function waitForSurfaceWindow(session, pid, role) {
  const end = Date.now() + 3000;
  do {
    const listing = await checked(session, "macuse_list", { pid, includeApps: false });
    const match = records(listing.windows).find((w) => w.role === role);
    if (match !== undefined && typeof match.windowId === "number") {
      return match;
    }
    await delay(40);
  } while (Date.now() < end);
  assert.fail(`Expected ${role} window for PID ${pid}`);
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validateSheetSurface(session, pinned, fixture) {
  const opened = await pinned.act({ type: "press", ref: pinned.ref("agent-sheet-button") });
  assert.equal(opened.isError, false, JSON.stringify(opened.details.macuse));
  await waitState(fixture, (s) => s.windowB.sheetOpen);
  const sheet = await waitForSurfaceWindow(session, fixture.pid, "AXSheet");
  assert.equal(sheet.parentWindowId, pinned.target.windowId);
  assert.notEqual(sheet.windowId, pinned.target.windowId);
  const obs = await checked(session, "macuse_observe", { windowId: sheet.windowId });
  const elements = records(obs.elements);
  const inputRef = elements.find((el) => el.identifier === "sheet-input")?.ref;
  const confirmRef = elements.find((el) => el.identifier === "sheet-confirm-button")?.ref;
  assert.equal(typeof inputRef, "string");
  assert.equal(typeof confirmRef, "string");
  await checked(session, "macuse_act", {
    windowId: sheet.windowId,
    snapshotId: obs.snapshotId,
    allowMutating: true,
    safetyNote: "Fill and confirm only the disposable fixture sheet; stop after confirming.",
    actions: [
      { type: "set_value", ref: inputRef, value: "Sheet OK" },
      { type: "press", ref: confirmRef },
    ],
  });
  const state = await waitState(
    fixture,
    (s) => !s.windowB.sheetOpen && s.windowB.sheetConfirmCount === 1,
  );
  assert.equal(state.windowB.sheetInputValue, "Sheet OK");
  return { sheetWindowId: sheet.windowId };
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validatePopoverSurface(session, pinned, fixture) {
  const opened = await pinned.act({ type: "press", ref: pinned.ref("agent-popover-button") });
  assert.equal(opened.isError, false, JSON.stringify(opened.details.macuse));
  await waitState(fixture, (s) => s.windowB.popoverOpen);
  const popover = await waitForSurfaceWindow(session, fixture.pid, "AXPopover");
  assert.equal(popover.parentWindowId, pinned.target.windowId);
  assert.notEqual(popover.windowId, pinned.target.windowId);
  const obs = await checked(session, "macuse_observe", { windowId: popover.windowId });
  const actionRef = records(obs.elements).find(
    (el) => el.identifier === "popover-action-button",
  )?.ref;
  assert.equal(typeof actionRef, "string");
  await checked(session, "macuse_act", {
    windowId: popover.windowId,
    snapshotId: obs.snapshotId,
    allowMutating: true,
    safetyNote: "Press only the disposable fixture popover button once.",
    action: { type: "press", ref: actionRef },
  });
  await waitState(fixture, (s) => !s.windowB.popoverOpen && s.windowB.popoverActionCount === 1);
  return { popoverWindowId: popover.windowId };
}

/** @param {MacuseSession} session @param {PinnedTarget} pinned @param {Fixture} fixture */
export async function validateOpenMenuSurface(session, pinned, fixture) {
  const opened = await pinned.act({ type: "press", ref: pinned.ref("agent-menu-button") });
  assert.equal(opened.isError, false, JSON.stringify(opened.details.macuse));
  const end = Date.now() + 3000;
  /** @type {Record<string, unknown> | undefined} */
  let snap;
  /** @type {Record<string, unknown> | undefined} */
  let item;
  while (Date.now() < end) {
    snap = await checked(session, "macuse_observe", { scope: "menus", pid: fixture.pid });
    item = records(snap.elements).find(
      (el) => el.role === "AXMenuItem" && el.title === "Popup Action",
    );
    if (item !== undefined) {
      break;
    }
    await delay(40);
  }
  assert.ok(snap !== undefined && item !== undefined && typeof item.ref === "string");
  assert.equal(item.cmdChar, "K");
  const submenuItem = records(snap.elements).find(
    (el) => el.role === "AXMenuItem" && el.title === "Popup Submenu",
  );
  assert.equal(submenuItem?.hasSubmenu, true);
  await checked(session, "macuse_act", {
    snapshotId: snap.snapshotId,
    pid: fixture.pid,
    allowMutating: true,
    safetyNote: "Press only the disposable fixture popup menu item once.",
    action: { type: "press", ref: item.ref },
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
