import assert from "node:assert/strict";
import nodeTest from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isObject } from "../../lib/guards.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import { screenshotData } from "./native-stream-fixture.mjs";
import { actionBranch, assertStructured, fixture } from "./macuse-session.test-support.mjs";

nodeTest("a mixed wait exports only when the winning condition has a window", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "macuse-wait-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const visible = { kind: "element_present", title: "Error" };
  const absent = { kind: "window_absent" };
  const request = {
    pid: 42,
    condition: { kind: "anyOf", conditions: [visible, absent] },
    ocr: "text",
    saveImagePath: "error.png",
  };
  const image = { base64: screenshotData, mimeType: "image/png", width: 1, height: 1 };
  const found = fixture({ matched: true, matchedCondition: visible, screenshot: image }, cwd);
  const saved = assertStructured(await found.session.callTool("macuse_wait", request));
  assert.equal(saved.isError, false, saved.error?.message);
  assert.equal(found.calls[0]?.params["screenshot"], true);
  assert.equal(found.calls[0].params["ocr"], "text");
  const path = join(cwd, "error.png");
  assert.equal(saved.savedImage?.["path"], path);
  const closed = fixture(
    { matched: true, matchedCondition: absent, observation: { window: null } },
    cwd,
  );
  const skipped = assertStructured(await closed.session.callTool("macuse_wait", request));
  assert.equal(skipped.isError, false, skipped.error?.message);
  assert.equal(skipped.savedImage, null);
  assert.deepEqual(await readFile(path), Buffer.from(screenshotData, "base64"));
  const missing = fixture({ matched: true, matchedCondition: visible }, cwd);
  const failed = await missing.session.callTool("macuse_wait", request);
  assert.equal(failed.isError, true, "Missing evidence for a visible winner must still fail");
});

nodeTest(
  "wait rejects window_absent capture/export and invalid screenshot options upfront",
  async () => {
    const { session, calls } = fixture({ matched: true });
    for (const invalid of [
      { pid: 42, condition: { kind: "window_absent" }, saveImagePath: "absent.png" },
      { pid: 42, condition: { kind: "window_absent" }, screenshot: true },
      { pid: 42, condition: { kind: "window_absent" }, ocr: true },
      { pid: 42, condition: { kind: "window_absent" }, ocr: "text" },
      { pid: 42, condition: { kind: "window_present" }, ocr: "invalid" },
      { windowId: 7, condition: { kind: "window_present" }, screenshotFormat: "webp" },
      { windowId: 7, condition: { kind: "window_present" }, screenshotQuality: 0 },
      { windowId: 7, condition: { kind: "window_present" }, screenshotQuality: 1.1 },
      ...[0, 1.5, Number.MAX_SAFE_INTEGER + 1].map((maxImageDimension) => ({
        windowId: 7,
        condition: { kind: "window_present" },
        maxImageDimension,
      })),
    ]) {
      const result = await session.callTool("macuse_wait", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
      assert.doesNotMatch(
        JSON.stringify(result.content),
        /No PNG or JPEG screenshot was returned/u,
      );
    }
    assert.deepEqual(calls, []);
    const allowedAbsent = await session.callTool("macuse_wait", {
      pid: 42,
      condition: { kind: "window_absent" },
      screenshot: false,
      ocr: false,
    });
    assert.equal(allowedAbsent.isError, false, JSON.stringify(allowedAbsent.content));
    assert.equal(calls.length, 1);
    const surfaceSnapshotWait = fixture(
      new NativeRpcError(
        "invalid_argument",
        'scope: "extras" cannot target a window, display, screenshot or OCR.',
      ),
    );
    const surfaceRefused = await surfaceSnapshotWait.session.callTool("macuse_wait", {
      snapshotId: "extras-snapshot",
      condition: { kind: "element_present", ref: "e1" },
      saveImagePath: "never.png",
    });
    assert.equal(surfaceRefused.isError, true);
    assert.equal(surfaceRefused.details.macuse["dispatched"], false);
    assert.equal(surfaceRefused.details.macuse["outcome"], "not_dispatched");
    assert.equal(surfaceRefused.details.macuse["savedImage"], undefined);
    assert.doesNotMatch(
      JSON.stringify(surfaceRefused.content),
      /No PNG or JPEG screenshot was returned/u,
    );
  },
);

nodeTest("a wait timeout does not export an absent screenshot", async () => {
  const { session } = fixture({ matched: false });
  const result = await session.callTool("macuse_wait", {
    windowId: 7,
    condition: { kind: "window_present" },
    screenshot: true,
    saveImagePath: "missing.png",
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.equal(result.details.macuse["savedImage"], undefined);
  const structured = assertStructured(result);
  assert.equal(structured["matched"], false);
  assert.equal(structured.savedImage, null);
  assert.equal(structured.error, null);
});

nodeTest(
  "wait forwards condition.matchMode on element_* conditions with text and refuses invalid uses",
  async () => {
    const { session, calls } = fixture({ matched: true });
    const validInputs = [
      {
        windowId: 7,
        condition: { kind: "element_present", role: "AXButton", text: "Save", matchMode: "exact" },
      },
      {
        windowId: 7,
        condition: { kind: "element_absent", text: "Loading", matchMode: "prefix" },
      },
      {
        scope: "menus",
        pid: 42,
        condition: { kind: "element_enabled", text: "Copy", matchMode: "contains" },
      },
      {
        windowId: 7,
        condition: {
          kind: "element_value",
          text: "status",
          matchMode: "prefix",
          value: "Ready",
        },
      },
    ];
    for (const input of validInputs) {
      const result = await session.callTool("macuse_wait", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(
      calls,
      validInputs.map((params) => ({ method: "wait", params })),
    );

    const invalidSession = fixture({});
    for (const invalid of [
      { windowId: 7, condition: { kind: "element_present", matchMode: "exact" } },
      { windowId: 7, condition: { kind: "element_present", title: "Save", matchMode: "exact" } },
      {
        windowId: 7,
        condition: { kind: "element_present", text: "Save", matchMode: "regex" },
      },
      { windowId: 7, condition: { kind: "window_present", matchMode: "exact" } },
      { windowId: 7, condition: { kind: "window_absent", matchMode: "prefix" } },
      {
        windowId: 7,
        condition: { kind: "title_contains", text: "Report", matchMode: "exact" },
      },
      {
        windowId: 7,
        condition: { kind: "document_contains", text: "file://", matchMode: "prefix" },
      },
    ]) {
      const result = await invalidSession.session.callTool("macuse_wait", invalid);
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }
    assert.deepEqual(invalidSession.calls, []);
  },
);

nodeTest(
  "wait exposes window_title, window_url, and anyOf on a plain root schema without nested anyOf",
  async () => {
    const { tools } = await import("../../lib/tools.mjs");
    const wait = tools.find((spec) => spec.name === "macuse_wait");
    assert.ok(wait !== undefined);
    assert.equal(wait.inputSchema.type, "object");
    assert.equal("anyOf" in wait.inputSchema, false);
    assert.equal("oneOf" in wait.inputSchema, false);
    const conditionSchema = wait.inputSchema.properties["condition"];
    assert.ok(isObject(conditionSchema) && isObject(conditionSchema.properties));
    const ordered = actionBranch("wait");
    for (const field of ["condition", "timeoutMs", "intervalMs"]) {
      assert.deepEqual(ordered.properties[field], wait.inputSchema.properties[field]);
    }
    assert.equal("anyOf" in conditionSchema, false);
    assert.equal("oneOf" in conditionSchema, false);
    const kindSchema = conditionSchema.properties["kind"];
    assert.ok(isObject(kindSchema) && Array.isArray(kindSchema.enum));
    for (const expected of ["window_title", "window_url", "ui_changed", "anyOf"]) {
      assert.ok(kindSchema.enum.includes(expected), `missing kind ${expected}`);
    }
    const conditionsSchema = conditionSchema.properties["conditions"];
    assert.ok(isObject(conditionsSchema) && isObject(conditionsSchema.items));
    assert.equal(conditionsSchema.minItems, 2);
    assert.equal(conditionsSchema.maxItems, undefined);
    const leafProps = isObject(conditionsSchema.items.properties)
      ? conditionsSchema.items.properties
      : undefined;
    const leafKind =
      leafProps !== undefined && isObject(leafProps["kind"]) ? leafProps["kind"] : undefined;
    assert.ok(leafKind !== undefined && Array.isArray(leafKind.enum));
    assert.equal(leafKind.enum.includes("anyOf"), false);
    assert.ok(leafKind.enum.includes("window_title"));
    assert.ok(leafKind.enum.includes("window_url"));
    assert.ok(leafKind.enum.includes("ui_changed"));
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
  for (const scope of ["extras", "dock", "notifications", "menus"]) {
    for (const condition of [change, composite(change)]) {
      const result = await session.callTool("macuse_wait", { scope, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
    }
  }
  for (const filter of [
    { text: "Save" },
    { matchMode: "exact" },
    { title: "Title" },
    { value: false },
  ]) {
    const invalid = { ...change, ...filter };
    for (const condition of [invalid, composite(invalid)]) {
      const result = await session.callTool("macuse_wait", { windowId: 7, condition });
      assert.equal(result.structuredContent.outcome, "not_dispatched");
    }
  }
  assert.deepEqual(calls, []);
});

nodeTest(
  "wait forwards window_title, window_url, and anyOf and preserves matchedIndex and timedOut",
  async () => {
    const matchedCondition = { kind: "window_url", text: "/complete", matchMode: "contains" };
    const matchedFixture = fixture({
      matched: true,
      matchedIndex: 1,
      matchedCondition,
      elapsedMs: 42,
      observation: {
        window: { windowId: 7 },
        url: "https://app.example.com/complete",
        urlSource: "AXURL",
      },
    });
    const validInputs = [
      { windowId: 7, condition: { kind: "window_title", text: "Dashboard" } },
      {
        windowId: 7,
        condition: { kind: "window_title", text: "Settings", matchMode: "exact" },
      },
      {
        windowId: 7,
        condition: { kind: "window_url", text: "https://example.com/", matchMode: "prefix" },
      },
      {
        windowId: 7,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "window_title", text: "Done", matchMode: "exact" },
            matchedCondition,
          ],
        },
      },
      {
        scope: "menus",
        pid: 42,
        condition: {
          kind: "anyOf",
          conditions: [
            { kind: "element_present", role: "AXMenuItem", title: "Copy" },
            { kind: "element_absent", role: "AXMenuItem", title: "Loading" },
          ],
        },
      },
    ];
    for (const input of validInputs) {
      const result = await matchedFixture.session.callTool("macuse_wait", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    assert.deepEqual(
      matchedFixture.calls,
      validInputs.map((params) => ({ method: "wait", params })),
    );
    const anyOfResult = await matchedFixture.session.callTool("macuse_wait", validInputs[3]);
    assert.equal(anyOfResult.details.macuse["matched"], true);
    assert.equal(anyOfResult.details.macuse["matchedIndex"], 1);
    assert.deepEqual(anyOfResult.details.macuse["matchedCondition"], matchedCondition);

    const timedOutFixture = fixture({
      matched: false,
      timedOut: true,
      elapsedMs: 1000,
      observation: {
        window: { windowId: 7 },
        truncated: true,
        truncatedReasons: ["timeout"],
        visitedCount: 400,
      },
    });
    const timedOutResult = await timedOutFixture.session.callTool("macuse_wait", {
      windowId: 7,
      condition: {
        kind: "anyOf",
        conditions: [
          { kind: "element_present", title: "Success" },
          { kind: "element_absent", title: "Spinner" },
        ],
      },
      screenshot: true,
      saveImagePath: "timeout-never.png",
    });
    assert.equal(timedOutResult.isError, false);
    assert.equal(timedOutResult.details.macuse["matched"], false);
    assert.equal(timedOutResult.details.macuse["timedOut"], true);
    assert.equal(timedOutResult.details.macuse["savedImage"], undefined);
    assert.deepEqual(timedOutResult.details.macuse["observation"], {
      window: { windowId: 7 },
      truncated: true,
      truncatedReasons: ["timeout"],
      visitedCount: 400,
    });
  },
);

nodeTest(
  "wait refuses invalid window_title, window_url, and anyOf inputs before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { windowId: 7, condition: { kind: "window_title" } },
      { windowId: 7, condition: { kind: "window_title", text: "" } },
      { windowId: 7, condition: { kind: "window_title", text: "Done", matchMode: "regex" } },
      { windowId: 7, condition: { kind: "window_url" } },
      { windowId: 7, condition: { kind: "window_url", text: "" } },
      { windowId: 7, condition: { kind: "title_contains" } },
      { windowId: 7, condition: { kind: "document_contains" } },
      { windowId: 7, condition: { kind: "element_value", title: "Status" } },
      { scope: "menus", condition: { kind: "window_title", text: "Done" } },
      { scope: "dock", condition: { kind: "window_url", text: "https://example.com" } },
      { windowId: 7, condition: { kind: "anyOf" } },
      { windowId: 7, condition: { kind: "anyOf", conditions: [] } },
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
      assert.equal(result.isError, true, JSON.stringify(invalid));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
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
  for (const value of [cyclic, new Date(), new Map(), NaN, Infinity, 1n]) {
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
