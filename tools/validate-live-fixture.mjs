import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../lib/auxiliary-schema.mjs";
import { MacuseSession } from "../lib/macuse-session.mjs";
import { NativeClient } from "../lib/native-client.mjs";
import { startStatusItemFixture, startTwoWindowFixture } from "./actuator-fixture.mjs";

/** @typedef {Awaited<ReturnType<typeof startTwoWindowFixture>>} Fixture */
/** @param {unknown} value */
function records(value) {
  assert.ok(isUnknownArray(value) && value.every(isObject));
  return value;
}
/** @param {MacuseSession} session @param {string} tool @param {Record<string,unknown>} input */
async function checked(session, tool, input) {
  const result = await session.callTool(tool, input);
  assert.equal(result.isError, false, JSON.stringify(result.details.macuse));
  return result.details.macuse;
}
/** @param {Fixture} fixture @param {(state:import('./actuator-fixture.mjs').FixtureState)=>boolean} predicate */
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
/** @param {MacuseSession} session @param {Fixture} fixture */
async function discover(session, fixture) {
  const listing = await checked(session, "macuse_list", { pid: fixture.pid });
  const windows = records(listing.windows);
  const windowA = windows.find((w) => w.title === fixture.windowA.title);
  const windowB = windows.find((w) => w.title === fixture.windowB.title);
  assert.ok(
    windowA?.isFocused === true && windowA.isFrontmostApp === true,
    "Fixture Window A must be key in the frontmost app",
  );
  assert.ok(
    windowB?.isFocused === false && typeof windowB.windowId === "number",
    "Fixture Window B must be a distinct non-key window",
  );
  assert.notEqual(windowA.windowId, windowB.windowId);
  const target = { pid: fixture.pid, windowId: windowB.windowId };
  const observe = () => checked(session, "macuse_observe", target);
  const snapshot = await observe();
  assert.ok(isObject(snapshot.window));
  assert.equal(snapshot.window.windowId, target.windowId);
  assert.equal(typeof snapshot.snapshotId, "string");
  /** @param {string} id */
  const ref = (id) => {
    const value = records(snapshot.elements).find((el) => el.identifier === id)?.ref;
    assert.equal(typeof value, "string", id);
    return value;
  };
  /** @param {Record<string,unknown>} action */
  const act = (action) =>
    session.callTool("macuse_act", {
      ...target,
      snapshotId: snapshot.snapshotId,
      allowMutating: true,
      safetyNote: "Target only fixture Window B; perform one test action and stop.",
      action,
    });
  return { target, windowA: { pid: fixture.pid, windowId: windowA.windowId }, observe, ref, act };
}
/** @typedef {Awaited<ReturnType<typeof discover>>} Pinned */
/** @param {Pinned} pinned @param {Fixture} fixture */
async function backgroundActions(pinned, fixture) {
  const marker = "Verified Ω🦊";
  const actions = [
    { type: "press", ref: pinned.ref("agent-button") },
    { type: "set_value", ref: pinned.ref("agent-input"), value: marker },
    { type: "set_selected_text", ref: pinned.ref("agent-notes"), text: marker },
    { type: "scroll", ref: pinned.ref("agent-notes-scroll"), direction: "down", amount: 4 },
  ];
  for (const action of actions) {
    const result = await pinned.act(action);
    const meta = result.details.macuse;
    assert.equal(result.isError, false, JSON.stringify(meta));
    assert.equal(records(meta.steps)[0]?.focusChanged, false, action.type);
    assert.equal((await fixture.readState()).windowA.isKey, true);
  }
  const state = await waitState(
    fixture,
    (s) => s.windowB.pressCount === 1 && s.windowB.scrollOffset > 0,
  );
  assert.equal(state.windowA.userInputValue, "");
  const elements = records((await pinned.observe()).elements);
  assert.equal(elements.find((el) => el.identifier === "agent-input")?.value, marker);
  const notes = elements.find((el) => el.identifier === "agent-notes")?.value;
  assert.ok(
    typeof notes === "string" && notes.includes(marker),
    "Selected text must reach Window B",
  );
}
/** @param {Pinned} pinned @param {Fixture} fixture */
async function refusals(pinned, fixture) {
  const before = await fixture.readState();
  for (const action of [
    { type: "type", text: "refused" },
    { type: "key", key: "a" },
    { type: "paste", text: "refused" },
    { type: "click", button: "left", ref: pinned.ref("agent-button") },
    { type: "select_menu", path: ["Fixture", "Export", "PDF..."] },
  ]) {
    const result = await pinned.act(action);
    assert.equal(result.isError, true, action.type);
    const meta = result.details.macuse;
    assert.ok(isObject(meta.error));
    assert.equal(meta.error.code, "focus_required", JSON.stringify(meta));
    assert.equal(meta.completedCount, 0);
    assert.equal(records(meta.steps)[0]?.focusChanged, false);
    assert.deepEqual(await fixture.readState(), before);
  }
}
/** @param {Awaited<ReturnType<MacuseSession["callTool"]>>} result @param {string} code */
function assertRefused(result, code) {
  const meta = result.details.macuse;
  assert.ok(result.isError && isObject(meta.error), JSON.stringify(meta));
  assert.equal(meta.error.code, code, JSON.stringify(meta));
  assert.equal(meta.completedCount, 0);
}
/** @param {MacuseSession} session @param {Pinned} pinned @param {Fixture} fixture */
async function menuCommands(session, pinned, fixture) {
  const snapshot = await checked(session, "macuse_observe", { ...pinned.target, scope: "menubar" });
  const pdf = records(snapshot.elements).find(
    (el) => el.role === "AXMenuItem" && el.title === "PDF…",
  );
  assert.ok(
    pdf && typeof pdf.ref === "string" && pdf.cmdChar === "P",
    "Expected fixture PDF menu command and shortcut",
  );
  const safety = {
    allowMutating: true,
    safetyNote: "Select only the disposable fixture command; stop after one attempt.",
  };
  for (const action of [
    { type: "press", ref: pdf.ref },
    { type: "action", name: "AXPress", ref: pdf.ref },
  ]) {
    assertRefused(
      await session.callTool("macuse_act", {
        ...safety,
        ...pinned.target,
        snapshotId: snapshot.snapshotId,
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
        ...safety,
        ...pinned.windowA,
        action: { type: "select_menu", path: ["Fixture", title] },
      }),
      code,
    );
  }
  assert.equal((await fixture.readState()).menuInvocations, 0);
  const result = await checked(session, "macuse_act", {
    ...safety,
    ...pinned.windowA,
    action: { type: "select_menu", path: ["Fixture", "Export", "PDF..."] },
  });
  const step = records(result.steps)[0];
  assert.deepEqual(step?.matchedPath, ["Fixture", "Export", "PDF…"]);
  assert.equal(step.dispatched, true);
  assert.equal(step.verified, false);
  assert.equal(step.focusChanged, false);
  const state = await waitState(fixture, (s) => s.menuInvocations === 1);
  assert.equal(state.lastMenuCommand, "PDF…");
  assert.equal(state.lastMenuWindowTitle, fixture.windowA.title);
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
    if (records(snapshot.elements).some((item) => item.title === title)) {
      return;
    }
    await delay(40);
  } while (Date.now() < end);
  assert.fail(`Fixture PID ${fixture.pid} did not publish its status item`);
}
/** @param {MacuseSession} session */
async function extrasIdentity(session) {
  const desktop = await checked(session, "macuse_observe", { scope: "extras" });
  assert.equal(typeof desktop.snapshotId, "string");
  assert.ok(records(desktop.elements).length > 0);
  assert.equal(desktop.window, undefined);

  const title = "MX";
  const first = await startStatusItemFixture(title);
  try {
    const second = await startStatusItemFixture(title);
    try {
      await waitForStatusItem(session, first, title);
      await waitForStatusItem(session, second, title);
      const snap = await checked(session, "macuse_observe", { scope: "extras", query: title });
      const items = records(snap.elements);
      /** @param {Fixture} fixture */
      const ref = (fixture) => {
        const matches = items.filter(
          (el) => el.pid === fixture.pid && el.bundleId === fixture.bundleId && el.title === title,
        );
        assert.ok(
          matches.length === 1 && typeof matches[0]?.ref === "string",
          `Missing owned status item for PID ${fixture.pid}`,
        );
        return matches[0].ref;
      };
      const a = ref(first),
        b = ref(second);
      assert.notEqual(a, b);
      assert.notEqual(first.pid, second.pid);
      const args = {
        snapshotId: snap.snapshotId,
        allowMutating: true,
        safetyNote:
          "Press only the observed disposable fixture status item; stop after one attempt.",
      };
      await first.stop();
      assertExited(first.pid);
      assertRefused(
        await session.callTool("macuse_act", { ...args, action: { type: "press", ref: a } }),
        "target_changed",
      );
      await checked(session, "macuse_act", { ...args, action: { type: "press", ref: b } });
      const state = await waitState(second, (s) => s.menuInvocations === 1);
      assert.equal(state.lastMenuCommand, title);
    } finally {
      await second.stop();
      assertExited(second.pid);
    }
  } finally {
    await first.stop();
    assertExited(first.pid);
  }
  return { desktopItems: records(desktop.elements).length, identicalStatusItems: 2 };
}
/** @param {number} pid */
export function assertExited(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `PID ${pid} did not exit`);
}

/** @param {MacuseSession} session @param {NativeClient} client @param {{ windowId: number }} target */
async function checkCaptureAndOcr(session, client, target) {
  const access = await client.call("permissions");
  assert.ok(isObject(access));
  if (access.screenCapture !== true) {
    return "not granted";
  }
  const result = await session.callTool("macuse_observe", {
    ...target,
    screenshot: true,
    ocr: true,
  });
  assert.equal(result.isError, false, JSON.stringify(result.details.macuse.error));
  assert.ok(result.content.some((p) => p.type === "image"));
  assert.ok(
    result.content.some((p) => p.type === "text" && /OCR:[\s\S]*Count/i.test(p.text)),
    "Expected counter in OCR from Window B",
  );
  return "passed";
}

export async function liveFixture({ skipCapture = false } = {}) {
  const nativeClient = new NativeClient();
  const session = new MacuseSession({ nativeClient });
  const fixture = await startTwoWindowFixture();
  try {
    const ping = await nativeClient.call("ping");
    assert.ok(isObject(ping) && typeof ping.pid === "number");
    await waitState(fixture, (s) => s.windowA.isKey && !s.windowB.isKey);
    const pinned = await discover(session, fixture);
    await backgroundActions(pinned, fixture);
    await refusals(pinned, fixture);
    const waited = await checked(session, "macuse_wait", {
      ...pinned.target,
      condition: { kind: "title_contains", text: fixture.windowB.title },
    });
    assert.equal(waited.matched, true);
    const waitedEl = await checked(session, "macuse_wait", {
      ...pinned.target,
      condition: { kind: "element_present", role: "AXButton", text: "agent-button" },
    });
    assert.equal(waitedEl.matched, true);
    assert.ok(isObject(waitedEl.observation) && isObject(waitedEl.observation.element));
    const waitedRef = waitedEl.observation.element.ref;
    const waitedSnapId = waitedEl.observation.snapshotId;
    assert.equal(typeof waitedRef, "string");
    assert.equal(typeof waitedSnapId, "string");
    const waitedSnapMatch = records(waitedEl.observation.elements).find(
      (el) => el.ref === waitedRef,
    );
    assert.equal(waitedSnapMatch?.identifier, "agent-button");
    const captureAndOcr = skipCapture
      ? "skipped"
      : await checkCaptureAndOcr(session, nativeClient, pinned.target);
    const state = await fixture.readState();
    assert.equal(state.windowA.isKey, true, JSON.stringify(state));
    await menuCommands(session, pinned, fixture);
    const extras = await extrasIdentity(session);
    await session.stop();
    assertExited(ping.pid);
    return {
      windows: 2,
      backgroundActions: 4,
      focusRefusals: 7,
      menuCommand: true,
      extras,
      wait: true,
      captureAndOcr,
      helperExited: true,
    };
  } finally {
    try {
      await session.stop();
    } finally {
      await fixture.stop();
      assertExited(fixture.pid);
    }
  }
}
