import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, isUnknownArray } from "../lib/auxiliary-schema.mjs";
import { MacuseSession } from "../lib/macuse-session.mjs";
import { NativeClient } from "../lib/native-client.mjs";
import { startTwoWindowFixture } from "./actuator-fixture.mjs";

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
  return { target, observe, ref, act };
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
/** @param {number} pid */
export function assertExited(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `PID ${pid} did not exit`);
}
export async function liveFixture() {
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
    const access = await nativeClient.call("permissions");
    assert.ok(isObject(access));
    if (access.screenCapture === true) {
      const result = await session.callTool("macuse_observe", {
        ...pinned.target,
        screenshot: true,
        ocr: true,
      });
      assert.equal(result.isError, false, JSON.stringify(result.details.macuse.error));
      assert.ok(result.content.some((p) => p.type === "image"));
      assert.ok(
        result.content.some((p) => p.type === "text" && /OCR:[\s\S]*Count/i.test(p.text)),
        "Expected counter in OCR from Window B",
      );
    }
    assert.equal((await fixture.readState()).windowA.isKey, true);
    await session.stop();
    assertExited(ping.pid);
    return {
      windows: 2,
      backgroundActions: 4,
      focusRefusals: 4,
      wait: true,
      captureAndOcr: access.screenCapture === true ? "passed" : "not granted",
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
