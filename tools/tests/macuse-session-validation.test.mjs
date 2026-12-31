import assert from "node:assert/strict";
import nodeTest from "node:test";
import { runInNewContext } from "node:vm";
import { isPlainObject } from "../../lib/guards.mjs";
import { isJsonObject, validatedInput, ValidatorRegistry } from "../../lib/session-validation.mjs";
import {
  observeOptionProperties as sharedObserveOptions,
  primaryTools as allPrimaryTools,
  recordingTools as allRecordingTools,
  toolByName,
  tools as allTools,
} from "../../lib/tools.mjs";
import {
  assertStructured,
  fixture,
  press,
  pressRequest,
  validator,
} from "./macuse-session.test-support.mjs";

nodeTest("strict input validation agrees with the MCP validator on the published schemas", () => {
  const registry = new ValidatorRegistry();
  const setValue = { type: "set_value", ref: "e2", value: null };
  const condition = { kind: "window_present" };
  for (const [tool, inputs] of /** @type {const} */ ([
    ["macuse_list", [{ includeApps: false }, { includeApps: "false" }]],
    [
      "macuse_observe",
      [
        { pid: 7, maxDepth: 120 },
        { pid: 7, maxDepth: 121 },
        { pid: "7" },
        { app: "Fixture", windowTitle: "Report", windowTitleMatchMode: "exact" },
        { app: "Fixture", windowTitle: "" },
      ],
    ],
    [
      "macuse_act",
      [
        { snapshotId: "s", action: setValue, allowFocus: undefined },
        { snapshotId: "s", action: { ...setValue, value: undefined } },
        { snapshotId: "s", actions: [press, { type: "click", x: 0.5, y: 0 }] },
        { snapshotId: "s", actions: [press, { type: "click", x: "0.5", y: 0 }] },
        { windowId: 7, actions: [{ type: "press", ref: { text: "Save" } }] },
        { windowId: 7, actions: [{ type: "press", ref: { text: "Save", matchMode: "regex" } }] },
        { windowId: 7, action: { type: "click", ref: { ocr: "Continue" } } },
        { windowId: 7, actions: [{ type: "hover", ref: { ocr: "Go", matchMode: "prefix" } }] },
        { windowId: 7, action: { type: "click", ref: { ocr: "Go", text: "Go" } } },
        {
          windowId: 7,
          action: {
            type: "drag",
            fromRef: { ocr: "Card", sameRowAs: "Staging" },
            toRef: { text: "Drop" },
          },
        },
        {
          pid: 7,
          action: { type: "drag", fromX: 0, fromY: 1, toRef: { ocr: "Go", sameRowAs: "" } },
        },
        { windowId: 7, action: { type: "press", ref: { ocr: "Continue" } } },
        { windowId: 7, action: { type: "read_text", ref: { role: "AXTextArea" } } },
        { windowId: 7, action: { type: "read_text", ref: { ocr: "Continue" } } },
        { windowId: 7, action: { type: "read_rows", ref: { role: "AXTable" }, start: 0 } },
        { windowId: 7, action: { type: "read_rows", ref: { role: "AXTable" }, count: 0 } },
        {
          snapshotId: "s",
          action: { type: "select_rows", ref: "e1", rowRefs: ["e2", { text: "A" }] },
        },
        {
          snapshotId: "s",
          action: { type: "select_rows", ref: "e1", rowRefs: [{ role: "AXRow" }] },
        },
        { windowId: 7, action: { type: "wait", condition, intervalMs: 50 } },
        { windowId: 7, action: { type: "wait", condition, intervalMs: 49 } },
        { windowId: 7, action: { type: "wait", condition, timeoutMs: 0 } },
        { windowId: 7, action: { type: "wait", condition, screenshot: true } },
        {
          windowId: 7,
          action: { type: "replace_text", ref: { role: "AXTextArea" }, oldText: "🦊", newText: "" },
        },
        {
          windowId: 7,
          action: { type: "replace_text", ref: { role: "AXTextArea" }, oldText: "", newText: "!" },
        },
        { action: { type: "clipboard_write", items: [{}] } },
        { ...pressRequest, observeOptions: { screenshot: true } },
      ],
    ],
    [
      "macuse_wait",
      [
        { condition },
        { condition, intervalMs: 50.5 },
        { condition: {} },
        { pid: 7, condition: { kind: "ocr_present", text: "Card", sameColumnAs: "Queue" } },
        { pid: 7, condition: { kind: "ocr_absent", text: "Card", sameColumnAs: 3 } },
      ],
    ],
    ["macuse_reset", [{ restart: false }, { restart: null }]],
    ["macuse_record_start", [{ maxDurationSec: 86_400 }, { maxDurationSec: 86_401 }]],
    ["macuse_record_status", [{}, { extra: true }]],
    ["macuse_record_stop", [{}, { extra: true }]],
  ])) {
    const spec = toolByName.get(tool);
    assert.ok(spec);
    const oracle = validator.getValidator(spec.inputSchema);
    for (const input of inputs) {
      const validate = () => validatedInput(tool, input, undefined, registry);
      if (oracle(input).valid) {
        assert.doesNotThrow(validate);
      } else {
        assert.throws(validate, Error, `${tool}: ${JSON.stringify(input)}`);
      }
    }
  }
});

nodeTest(
  "action errors name the offending field and its path without unrelated alternatives",
  async () => {
    const { session, calls } = fixture({});
    for (const [input, expected] of /** @type {const} */ ([
      [{ snapshotId: "s", action: { ...press, button: "left" } }, "/action/button: unknown field"],
      [
        { snapshotId: "s", actions: [press, { type: "type", txet: "hello" }] },
        "/actions/1/text: missing; /actions/1/txet: unknown field",
      ],
      [
        { snapshotId: "s", actions: [press, { type: "clik" }] },
        "/actions/1/type: expected an action type from the macuse_act schema",
      ],
    ])) {
      const result = assertStructured(await session.callTool("macuse_act", input));
      assert.equal(result.outcome, "not_dispatched");
      assert.equal(result.error?.message, `macuse_act: ${expected}`);
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("target schemas reject fractional numeric identifiers", () => {
  const registry = new ValidatorRegistry();
  for (const [tool, input] of /** @type {const} */ ([
    ["macuse_observe", { windowId: 1, pid: 1.5 }],
    ["macuse_observe", { displayId: 1.5 }],
    ["macuse_act", { action: { type: "app_quit", pid: 1.5 } }],
    ["macuse_act", { windowId: 7, action: { type: "switch_tab", tabIndex: 1.5 } }],
    [
      "macuse_act",
      {
        windowId: 7,
        action: { type: "drag", fromX: 0, fromY: 0, toX: 1, toY: 2, toWindowId: 1.5 },
      },
    ],
    [
      "macuse_act",
      { windowId: 7, action: { type: "open_url", url: "https://example.test/", windowId: 1.5 } },
    ],
  ])) {
    assert.throws(
      () => validatedInput(tool, input, undefined, registry),
      Error,
      JSON.stringify(input),
    );
  }
});

nodeTest("long waits and large ordered batches survive validation intact", () => {
  const registry = new ValidatorRegistry();
  const condition = {
    kind: "anyOf",
    conditions: Array.from({ length: 11 }, (_, index) => ({
      kind: "element_present",
      title: `Item ${index}`,
    })),
  };
  const wait = { condition, timeoutMs: Number.MAX_SAFE_INTEGER };
  const input = { windowId: 7, ...wait };
  assert.deepEqual(validatedInput("macuse_wait", input, undefined, registry), input);
  const actions = [
    ...Array.from({ length: 200 }, (_, index) => ({ type: "sleep", ms: 60_001 + index })),
    { type: "wait", ...wait },
  ];
  assert.deepEqual(
    validatedInput("macuse_act", { windowId: 7, actions }, undefined, registry)["actions"],
    actions,
  );
  for (const ms of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() =>
      validatedInput("macuse_act", { action: { type: "sleep", ms } }, undefined, registry),
    );
    assert.throws(() =>
      validatedInput("macuse_wait", { ...input, timeoutMs: ms }, undefined, registry),
    );
  }
});

nodeTest(
  "isPlainObject and validatedInput reject non-plain objects and normalize clone errors",
  () => {
    const registry = new ValidatorRegistry();
    class CustomArgs {
      includeApps = false;
    }
    class NullProtoArgs extends null {}
    const nullDerived = /** @type {unknown} */ (Object.create(NullProtoArgs.prototype));
    const nullProto = /** @type {unknown} */ (Object.create(null));
    assert.ok(isPlainObject(nullProto));
    nullProto["includeApps"] = false;
    const nullChain = /** @type {unknown} */ (Object.create(nullProto));
    const crossRealm = /** @type {unknown} */ (runInNewContext("({ includeApps: false })"));

    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(crossRealm), true);
    for (const nonPlain of [
      null,
      undefined,
      [],
      new Date(),
      new Map(),
      new Set(),
      /abc/u,
      new Error("boom"),
      new CustomArgs(),
      nullDerived,
      nullChain,
    ]) {
      assert.equal(isPlainObject(nonPlain), false);
      assert.throws(
        () => validatedInput("macuse_list", nonPlain, undefined, registry),
        /macuse_list arguments must be an object/u,
      );
    }
    assert.deepEqual(validatedInput("macuse_list", nullProto, undefined, registry), {
      includeApps: false,
    });
    assert.deepEqual(validatedInput("macuse_list", crossRealm, undefined, registry), {
      includeApps: false,
    });
    assert.throws(
      () =>
        validatedInput("macuse_list", { query: "ok", fn: () => undefined }, undefined, registry),
      { message: /^macuse_list: /u },
    );
  },
);

nodeTest("JSON validation handles deeply nested objects without recursion", () => {
  /** @type {Record<string, unknown>} */
  let tree = { leaf: true };
  for (let i = 0; i < 20_000; i++) {
    tree = { children: [tree] };
  }
  assert.equal(isJsonObject(tree), true);
});

nodeTest("ValidatorRegistry compiles tool schemas lazily and isolates owners", () => {
  const registry = new ValidatorRegistry();
  assert.equal(registry.compiledCount, 0);
  validatedInput("macuse_list", {}, undefined, registry);
  assert.equal(registry.compiledCount, 1);
  validatedInput("macuse_list", { includeApps: false }, undefined, registry);
  assert.equal(registry.compiledCount, 1);
  validatedInput("macuse_reset", {}, undefined, registry);
  assert.equal(registry.compiledCount, 2);
});

nodeTest("published tool collections and toolByName registry are immutable", () => {
  const actSpec = toolByName.get("macuse_act");
  assert.ok(actSpec);
  assert.equal(Object.isFrozen(allTools), true);
  assert.equal(Object.isFrozen(allPrimaryTools), true);
  assert.equal(Object.isFrozen(allRecordingTools), true);
  assert.equal(Object.isFrozen(sharedObserveOptions), true);
  assert.equal(Object.isFrozen(actSpec.inputSchema), true);
  assert.equal(Object.isFrozen(actSpec.inputSchema.properties), true);
  assert.equal("set" in toolByName, false);
  assert.equal("delete" in toolByName, false);
  assert.equal("clear" in toolByName, false);
  assert.throws(() => Map.prototype.set.call(toolByName, "macuse_fake", {}), TypeError);
  assert.throws(() => Map.prototype.delete.call(toolByName, "macuse_list"), TypeError);
  assert.throws(() => Map.prototype.clear.call(toolByName), TypeError);
  toolByName.forEach((_spec, _name, map) => {
    assert.equal(map, toolByName);
  });
  assert.equal(toolByName.size, allTools.length);
});
