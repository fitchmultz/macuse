import assert from "node:assert/strict";
import nodeTest from "node:test";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import { assertStructured, fixture, press, validator } from "./macuse-session.test-support.mjs";

nodeTest("within scopes AX refs and waits independently of the control match mode", () => {
  const within = { role: "AXRow", text: "Staging" };
  const ref = { text: "Edit", matchMode: "prefix", within };
  const condition = { kind: "element_enabled", ...ref };
  const branch = {
    kind: "element_absent",
    ref: "e3",
    within: { ...within, matchMode: "contains" },
  };
  const composite = { kind: "anyOf", conditions: [condition, branch] };
  for (const input of [
    { scope: "menus", pid: 42, condition },
    { snapshotId: "s", condition: composite },
  ]) {
    assert.deepEqual(validatedInput("macuse_wait", input), input);
  }
  assert.throws(
    () => validatedInput("macuse_wait", { snapshotId: "s", condition: { ...condition, ref } }),
    /expected string/u,
  );
  const actions = [
    { type: "wait", condition: composite },
    { type: "press", ref },
    { type: "click", ref: { role: "AXButton", within: { ...within, role: "AXGroup" } } },
  ];
  const input = { snapshotId: "s", actions };
  assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
});

nodeTest("invalid scopes refuse standalone waits and whole batches before dispatch", async () => {
  const { session, calls } = fixture({});
  const within = { role: "AXRow", text: "Staging" };
  const leaf = { kind: "element_present", text: "Edit" };
  const conditions = [leaf, { kind: "window_present" }];
  const invalid = [
    null,
    { role: "AXRow" },
    { text: "Staging" },
    { ...within, role: "" },
    { ...within, matchMode: "regex" },
    { ...within, index: 0 },
    { ...within, within },
  ];
  const badConditions = [
    ...invalid.map((scope) => ({ kind: leaf.kind, text: leaf.text, within: scope })),
    { kind: "window_present", within },
    { kind: "ui_changed", within },
    { kind: "anyOf", conditions, within },
    { kind: "anyOf", conditions: [leaf, { ...leaf, within: { role: "AXRow" } }] },
    { kind: "anyOf", conditions: [leaf, { kind: "window_absent", within }] },
  ];
  for (const condition of badConditions) {
    const result = await session.callTool("macuse_wait", { windowId: 7, condition });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(condition));
  }
  for (const step of [
    { type: "wait", condition: badConditions.at(-1) },
    { type: "press", ref: { text: "Edit", within: { role: "AXRow" } } },
    { type: "click", ref: { ocr: "Edit", within } },
    { type: "press", ref: { within } },
  ]) {
    const result = await session.callTool("macuse_act", {
      snapshotId: "s",
      actions: [press, step],
    });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(step));
  }
  assert.deepEqual(calls, []);
});

nodeTest("OCR waits share window pins and preserve anyOf order", () => {
  const present = { kind: "ocr_present", text: "Card", sameRowAs: "Staging", matchMode: "prefix" };
  const absent = { kind: "ocr_absent", text: "Drop", sameColumnAs: "Ready", matchMode: "contains" };
  const element = { kind: "element_present", text: "Done" };
  const composite = { kind: "anyOf", conditions: [present, element, absent] };
  const pinned = { kind: "anyOf", conditions: [{ ...element, snapshotId: "s" }, present] };
  for (const input of [
    { windowId: 7, condition: composite },
    { snapshotId: "s", condition: composite, includeAx: true, ocr: true },
    { condition: pinned },
  ]) {
    assert.deepEqual(validatedInput("macuse_wait", input), input);
  }
  const actions = [pinned, composite, absent].map((condition) => ({ type: "wait", condition }));
  assert.deepEqual(validatedInput("macuse_act", { actions }), { actions, allowFocus: false });
});

nodeTest("OCR waits require a window and reject mixed AX and visual filters", async () => {
  const { session, calls } = fixture({});
  const valid = { kind: "ocr_absent", text: "Drop" };
  const element = { kind: "element_present", text: "Done" };
  const composite = { kind: "anyOf", conditions: [element, valid] };
  const invalid = [
    { kind: "ocr_present" },
    { ...valid, text: "" },
    { ...valid, matchMode: "regex" },
    { ...valid, sameRowAs: "" },
    { ...valid, sameColumnAs: "" },
    { ...valid, role: "AXButton" },
    { ...valid, title: "Drop" },
    { ...valid, value: false },
    { ...valid, within: { role: "AXGroup", text: "Queue" } },
    { ...valid, childRole: "AXSheet" },
    { ...valid, snapshotId: "s" },
    { ...valid, ref: "e1" },
    { ...element, sameColumnAs: "Ready" },
    { kind: "window_present", sameRowAs: "Ready" },
  ];
  const first = { type: "app_activate", app: "Fixture" };
  for (const condition of [
    ...invalid,
    { kind: "anyOf", conditions: [element, { ...valid, role: "AXButton" }] },
    { ...composite, sameRowAs: "Queue" },
  ]) {
    const wait = await session.callTool("macuse_wait", { windowId: 7, condition });
    assert.equal(wait.structuredContent.outcome, "not_dispatched", JSON.stringify(condition));
  }
  for (const condition of [valid, composite]) {
    for (const scope of ["menus", "window"]) {
      const result = await session.callTool("macuse_wait", { scope, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched", scope);
    }
    const actions = [first, { type: "wait", condition }];
    const batch = await session.callTool("macuse_act", { displayId: 1, actions });
    assert.equal(batch.structuredContent.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "standalone wait preserves the matched OCR span and declares structured evidence",
  async () => {
    const condition = { kind: "ocr_present", text: "Card", sameRowAs: "Staging" };
    const observation = {
      ocrMatchCount: 1,
      ocrMatch: {
        text: "Card",
        confidence: 1,
        frame: { x: 20, y: 30, width: 40, height: 20 },
        center: { x: 40, y: 40 },
      },
    };
    const { session, calls } = fixture({ matched: true, observation });
    const params = { windowId: 7, condition };
    const result = assertStructured(await session.callTool("macuse_wait", params));
    assert.deepEqual(result["observation"], observation);
    assert.deepEqual(calls, [{ method: "wait", params }]);
    const spec = toolByName.get("macuse_wait");
    assert.ok(spec);
    assert.equal(
      validator.getValidator(spec.outputSchema)({
        ...result,
        observation: { ocrMatchCount: -1 },
      }).valid,
      false,
    );
  },
);

nodeTest(
  "element text matching keeps selectors and rejects match modes on other predicates",
  async () => {
    const { session, calls } = fixture({ matched: true });
    const valid = {
      scope: "menus",
      pid: 42,
      condition: { kind: "element_enabled", text: "Copy", matchMode: "contains" },
    };
    assert.equal((await session.callTool("macuse_wait", valid)).isError, false);
    for (const condition of [
      { kind: "element_present", title: "Save", matchMode: "exact" },
      { kind: "element_present", text: "Save", matchMode: "regex" },
      { kind: "window_present", matchMode: "exact" },
      { kind: "title_contains", text: "Report", matchMode: "exact" },
      { kind: "document_contains", text: "file://", matchMode: "prefix" },
    ]) {
      const result = await session.callTool("macuse_wait", { windowId: 7, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(condition));
    }
    assert.deepEqual(calls, [{ method: "wait", params: valid }]);
  },
);

nodeTest(
  "ui_changed accepts window baselines, refs and roles, including inside anyOf",
  async () => {
    const { session, calls } = fixture({ matched: true });
    const change = { kind: "ui_changed", snapshotId: "previous", ref: "e1", role: "AXButton" };
    const anyOf = { kind: "anyOf", conditions: [change, { kind: "window_present" }] };
    for (const params of [
      { windowId: 7, condition: { kind: "ui_changed" } },
      { scope: "window", windowId: 7, condition: change },
      { snapshotId: "previous", condition: { kind: "ui_changed" } },
      { windowId: 7, condition: anyOf },
    ]) {
      const result = await session.callTool("macuse_wait", params);
      assert.equal(result.isError, false);
      assert.deepEqual(calls.at(-1), { method: "wait", params });
    }
  },
);

nodeTest("ui_changed rejects surface scopes and text filters before dispatch", async () => {
  const { session, calls } = fixture({});
  const change = { kind: "ui_changed" };
  const composite = (/** @type {object} */ leaf) => ({
    kind: "anyOf",
    conditions: [{ kind: "element_present" }, leaf],
  });
  for (const [scope, condition] of [
    ["extras", change],
    ["menus", composite(change)],
  ]) {
    const result = await session.callTool("macuse_wait", { scope, condition });
    assert.equal(result.structuredContent.outcome, "not_dispatched");
  }
  for (const filter of [
    { text: "Save" },
    { matchMode: "exact" },
    { title: "Title" },
    { value: false },
  ]) {
    const invalid = { ...change, ...filter };
    const result = await session.callTool("macuse_wait", {
      windowId: 7,
      condition: composite(invalid),
    });
    assert.equal(result.structuredContent.outcome, "not_dispatched");
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "wait refuses invalid window_title, window_url, and anyOf inputs before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { windowId: 7, condition: { kind: "window_title", text: "" } },
      { windowId: 7, condition: { kind: "window_title", text: "Done", matchMode: "regex" } },
      { windowId: 7, condition: { kind: "window_url" } },
      { windowId: 7, condition: { kind: "title_contains" } },
      { windowId: 7, condition: { kind: "document_contains" } },
      { windowId: 7, condition: { kind: "element_value", title: "Status" } },
      { scope: "menus", condition: { kind: "window_title", text: "Done" } },
      { windowId: 7, condition: { kind: "anyOf" } },
      { windowId: 7, condition: { kind: "anyOf", conditions: [{ kind: "window_present" }] } },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "window_present" },
            {
              kind: "anyOf",
              conditions: [
                { kind: "element_present", title: "A" },
                { kind: "element_present", title: "B" },
              ],
            },
          ],
        },
      },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          text: "outer-field",
          conditions: [{ kind: "window_present" }, { kind: "element_present", title: "OK" }],
        },
      },
      {
        windowId: 7,
        condition: {
          kind: "element_present",
          conditions: [
            { kind: "element_present", title: "A" },
            { kind: "element_present", title: "B" },
          ],
        },
      },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", title: "OK" },
            { kind: "window_title", text: "" },
          ],
        },
      },
      {
        scope: "extras",
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", title: "Wi-Fi" },
            { kind: "window_url", text: "https://example.com" },
          ],
        },
      },
      {
        pid: 42,
        condition: {
          kind: "anyOf",
          conditions: [{ kind: "window_absent", role: "AXSheet" }, { kind: "window_absent" }],
        },
        saveImagePath: "absent.png",
      },
    ]) {
      const result = await session.callTool("macuse_wait", invalid);
      assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(invalid));
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "standalone macuse_wait enforces non-empty snapshotId and ref with shared validation",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { snapshotId: "", condition: { kind: "window_present" } },
      { snapshotId: "", condition: { kind: "clipboard_changed" } },
      { snapshotId: "s", condition: { kind: "element_present", ref: "" } },
      { snapshotId: "s", condition: { kind: "element_present", snapshotId: "", ref: "e1" } },
      { windowId: 7, condition: { kind: "element_present", ref: "e1" } },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", snapshotId: "s", ref: "e1" },
            { kind: "element_present", ref: "e2" },
          ],
        },
      },
    ]) {
      const result = assertStructured(await session.callTool("macuse_wait", invalid));
      assert.equal(result.outcome, "not_dispatched", JSON.stringify(invalid));
      assert.equal(result.dispatched, false, JSON.stringify(invalid));
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("element_value waits reject non-JSON values before dispatch", async () => {
  const { session, calls } = fixture({});
  /** @type {unknown[]} */
  const cyclic = [];
  cyclic.push(cyclic);
  for (const value of [cyclic, new Date(), NaN, 1n]) {
    const condition = { kind: "element_value", value };
    for (const response of [
      await session.callTool("macuse_wait", { windowId: 7, condition }),
      await session.callTool("macuse_act", { windowId: 7, action: { type: "wait", condition } }),
    ]) {
      assert.equal(assertStructured(response).outcome, "not_dispatched");
      assert.match(response.structuredContent.error?.message ?? "", /requires a JSON value/u);
    }
  }
  assert.deepEqual(calls, []);
  const valid = await session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "element_value", value: { checked: [true, null, 7] } },
  });
  assert.equal(valid.isError, false);
});
