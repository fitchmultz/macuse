import assert from "node:assert/strict";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
import { observeOptionProperties, toolByName } from "../../lib/tools.mjs";
import {
  actionDefaults,
  assertStructured,
  cropRect,
  fixture,
  press,
  pressRequest,
} from "./macuse-session.test-support.mjs";

nodeTest("live AX crops need no snapshot or returned AX tree and reject invalid uses", async () => {
  const { session, calls } = fixture({});
  const cropRef = {
    role: "AXButton",
    text: "Show",
    matchMode: "prefix",
    within: { role: "AXRow", text: "Berlin" },
  };
  const observe = { windowId: 7, cropRef, includeAx: false };
  const action = { type: "press", ref: { text: "Expand" } };
  const act = { windowId: 7, action, observeOptions: { cropRef }, observeAfter: false };
  assert.equal((await session.callTool("macuse_observe", observe)).isError, false);
  assert.equal((await session.callTool("macuse_act", act)).isError, false);
  assert.deepEqual(calls[0]?.params, observe);
  assert.deepEqual(calls[1]?.params["observeOptions"], act.observeOptions);
  assert.equal(calls[1].params["observeAfter"], false);
  assert.equal(calls[1].params["screenshotAfter"], true);

  const invalid = fixture({});
  const sleep = { type: "sleep", ms: 0 };
  const valid = { role: "AXButton" };
  for (const options of [
    { cropRef: {} },
    { cropRef: { ...valid, text: "" } },
    { cropRef: { ...valid, matchMode: "exact" } },
    { cropRef: { ...valid, within: { role: "AXRow" } } },
    { cropRef: { ...valid, childRole: "AXSheet" } },
    { cropRef: { ocr: "Show" } },
    { cropRef: valid, cropRect },
  ]) {
    assert.equal(
      (await invalid.session.callTool("macuse_observe", { windowId: 7, ...options })).details
        .macuse["outcome"],
      "not_dispatched",
      JSON.stringify(options),
    );
    assert.equal(
      (
        await invalid.session.callTool("macuse_act", {
          windowId: 7,
          action: sleep,
          observeOptions: options,
        })
      ).details.macuse["outcome"],
      "not_dispatched",
      JSON.stringify(options),
    );
  }
  for (const target of [{ displayId: 1 }, { scope: "menubar", pid: 7 }, { scope: "dock" }]) {
    const res = await invalid.session.callTool("macuse_observe", { ...target, cropRef: valid });
    assert.equal(res.details.macuse["outcome"], "not_dispatched");
  }
  assert.equal(
    (
      await invalid.session.callTool("macuse_act", {
        displayId: 1,
        action: sleep,
        observeOptions: { cropRef: valid },
      })
    ).details.macuse["outcome"],
    "not_dispatched",
  );
  assert.equal(invalid.calls.length, 0);
});

nodeTest(
  "a failed post-action screenshot keeps the confirmed action in the tool result",
  async () => {
    const steps = [{ type: "press", status: "ok", dispatched: true }];
    const observationError = {
      code: "capture_unavailable",
      message: "Window is no longer visible.",
    };
    const { session, calls } = fixture({
      completedCount: 1,
      dispatched: true,
      steps,
      observationError,
    });
    const result = await session.callTool("macuse_act", {
      windowId: 7,
      ...pressRequest,
      screenshotAfter: true,
    });
    const structured = assertStructured(result);
    assert.equal(structured.outcome, null);
    assert.equal(structured.dispatched, true);
    assert.equal(structured.completedCount, 1);
    assert.deepEqual(structured.steps, steps);
    assert.deepEqual(structured["observationError"], observationError);
    assert.match(JSON.stringify(result.content), /capture_unavailable/u);
    assert.equal(
      result.content.some((item) => item.type === "image"),
      false,
    );
    assert.equal(calls.length, 1);
  },
);

nodeTest(
  "screen-coordinate actions forward the display for screenshot and OCR follow-ups",
  async () => {
    const { session, calls } = fixture({});
    const actions = [
      { type: "click", x: 42, y: 12 },
      { type: "drag", fromX: 0, fromY: 0, toX: 42, toY: 12 },
    ];
    for (const followUp of [{ screenshotAfter: true }, { ocrAfter: true }]) {
      const target = { displayId: 3, ...followUp };
      const result = await session.callTool("macuse_act", { actions, ...target });
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.deepEqual(calls.at(-1), {
        method: "act",
        params: { ...actionDefaults, actions, scope: "display", ...target },
      });
    }
  },
);

nodeTest("act.observeOptions matches observe options without target or mode overrides", () => {
  const observe = toolByName.get("macuse_observe");
  const act = toolByName.get("macuse_act");
  assert.ok(observe && act);
  const observeOptions = act.inputSchema.properties["observeOptions"];
  assert.ok(isObject(observeOptions) && isObject(observeOptions.properties));
  assert.equal(observeOptions.additionalProperties, false);
  const keys = Object.keys(observeOptions.properties).sort();
  assert.deepEqual(keys, Object.keys(observeOptionProperties).sort());
  for (const key of keys) {
    assert.deepEqual(observeOptions.properties[key], observe.inputSchema.properties[key], key);
  }
  for (const forbidden of [
    "scope",
    "windowId",
    "pid",
    "app",
    "displayId",
    "clipboard",
    "safetyNote",
    "timeoutMs",
    "includeAx",
    "screenshot",
    "ocr",
  ]) {
    assert.equal(forbidden in observeOptions.properties, false, forbidden);
  }
});

nodeTest(
  "act observeOptions defaults observeAfter/screenshotAfter and rejects contradictions and invalid fields",
  async () => {
    const { session, calls } = fixture({ steps: [{ status: "ok" }] });
    const base = { windowId: 7, snapshotId: "snap-1", action: press };
    const axCases = [
      { compact: false },
      { interactiveOnly: true },
      { includeBounds: true },
      { query: "Save" },
      { role: "AXButton" },
      { matchMode: "exact" },
      { role: "AXButton", query: "Save", matchMode: "prefix" },
      { rootRef: "e2" },
      { rootRef: "e4", textRange: { location: 0, length: 5 } },
      { diffFromSnapshotId: "snap-1" },
      { maxDepth: 8 },
      { maxElements: 100 },
      { enableManualAX: true },
    ];
    for (const observeOptions of axCases) {
      const ok = await session.callTool("macuse_act", { ...base, observeOptions });
      assert.equal(ok.isError, false, JSON.stringify(observeOptions));
      assert.equal(calls.at(-1)?.params["observeAfter"], true);
      assert.equal(calls.at(-1)?.params["screenshotAfter"], undefined);
      assert.deepEqual(calls.at(-1)?.params["observeOptions"], observeOptions);
      const conflict = await session.callTool("macuse_act", {
        ...base,
        observeAfter: false,
        observeOptions,
      });
      assert.equal(conflict.details.macuse["outcome"], "not_dispatched");
    }

    const annotated = await session.callTool("macuse_act", {
      ...base,
      observeOptions: { annotate: true, interactiveOnly: true },
    });
    assert.equal(annotated.isError, false);
    assert.equal(calls.at(-1)?.params["observeAfter"], true);
    assert.equal(calls.at(-1)?.params["screenshotAfter"], true);

    for (const input of [
      { ...base, observeOptions: { cropRef: "e2" } },
      { ...base, observeOptions: { cropRect }, observeAfter: false },
      { ...base, observeOptions: { cropRect }, screenshotAfter: false },
      {
        windowId: 7,
        action: { type: "key", key: "return" },
        observeOptions: { cropRef: "e2", snapshotId: "snap-1" },
      },
    ]) {
      assert.equal((await session.callTool("macuse_act", input)).isError, false);
      assert.equal(calls.at(-1)?.params["screenshotAfter"], true);
      assert.notEqual(calls.at(-1)?.params["observeAfter"], true);
    }

    for (const observeOptions of [{ includeBrowserMetadata: true }, { annotate: false }]) {
      const res = await session.callTool("macuse_act", {
        ...base,
        observeAfter: false,
        observeOptions,
      });
      assert.equal(res.isError, false);
      assert.equal(calls.at(-1)?.params["observeAfter"], false);
      assert.equal(calls.at(-1)?.params["screenshotAfter"], undefined);
    }

    const rejected = fixture({});
    const actBase = { windowId: 7, action: { type: "press", ref: { text: "Save" } } };
    for (const invalid of [
      { ...actBase, observeOptions: { scope: "display" } },
      { ...actBase, observeOptions: { windowId: 99 } },
      { ...actBase, observeOptions: { displayId: 1 } },
      { ...actBase, observeOptions: { includeAx: true } },
      { ...actBase, observeOptions: { screenshot: true } },
      { ...actBase, observeOptions: { ocr: true } },
      { ...actBase, observeOptions: { timeoutMs: 1000 } },
      { ...actBase, observeAfter: false, observeOptions: { annotate: true } },
      { ...actBase, observeOptions: { role: "" } },
      { ...actBase, observeOptions: { matchMode: "regex" } },
      { ...actBase, observeOptions: { snapshotId: "" } },
      { ...actBase, observeOptions: { cropRef: "e2" } },
      { ...actBase, snapshotId: "snap-1", observeOptions: { cropRef: "e2", snapshotId: "" } },
      { ...actBase, snapshotId: "snap-1", observeOptions: { cropRef: "e2", cropRect } },
      { ...actBase, observeOptions: { cropRect: { ...cropRect, y: Infinity } } },
      { ...actBase, observeOptions: { rootRef: "e2" } },
      { ...actBase, snapshotId: "snap-1", observeOptions: { rootRef: "" } },
      { ...actBase, snapshotId: "snap-1", observeOptions: { rootRef: "e2", snapshotId: "" } },
      {
        ...actBase,
        snapshotId: "snap-1",
        observeOptions: { textRange: { location: 0, length: 5 } },
      },
      { ...actBase, observeOptions: { rootRef: "e4", textRange: { location: 0, length: 5 } } },
      {
        ...actBase,
        snapshotId: "snap-1",
        observeOptions: { rootRef: "e4", textRange: { location: -1, length: 5 } },
      },
      { ...actBase, observeOptions: { diffFromSnapshotId: "" } },
    ]) {
      const res = await rejected.session.callTool("macuse_act", invalid);
      assert.equal(res.isError, true, JSON.stringify(invalid));
      assert.equal(res.details.macuse["outcome"], "not_dispatched");
    }
    assert.equal(rejected.calls.length, 0);
  },
);

nodeTest(
  "act scopes displayId actions correctly and refuses window-only observeOptions without a window target",
  async () => {
    const { session, calls } = fixture({});
    const sleep = { type: "sleep", ms: 0 };
    for (const observeOptions of [
      { annotate: true },
      { diffFromSnapshotId: "baseline" },
      { includeBrowserMetadata: true },
      { rootRef: "e2" },
      { rootRef: "e2", textRange: { location: 0, length: 1 } },
      { snapshotId: "ref-owner", rootRef: "e2", textRange: { location: 0, length: 1 } },
      { cropRef: { role: "AXButton" } },
      { cropRef: "e2" },
    ]) {
      const res = await session.callTool("macuse_act", {
        displayId: 1,
        action: sleep,
        observeOptions,
      });
      assert.equal(assertStructured(res).outcome, "not_dispatched", JSON.stringify(observeOptions));
    }
    assert.equal(calls.length, 0);

    assert.equal(
      (
        await session.callTool("macuse_act", {
          displayId: 1,
          action: sleep,
          observeOptions: { cropRect },
          ocrAfter: "text",
        })
      ).isError,
      false,
    );
    assert.equal(calls.at(-1)?.params["scope"], "display");

    for (const target of [{ windowId: 7 }, { pid: 42 }, { app: "Fixture" }, { snapshotId: "s" }]) {
      const observeOptions = {
        annotate: true,
        includeBrowserMetadata: true,
        ...("snapshotId" in target
          ? { snapshotId: "ref-owner", rootRef: "e2", textRange: { location: 0, length: 1 } }
          : {}),
      };
      const res = await session.callTool("macuse_act", {
        ...target,
        displayId: 1,
        actions: [sleep],
        observeOptions,
      });
      assert.equal(res.isError, false, JSON.stringify(res.content));
      assert.equal(calls.at(-1)?.params["scope"], undefined);
      assert.deepEqual(calls.at(-1)?.params["observeOptions"], observeOptions);
    }
  },
);
