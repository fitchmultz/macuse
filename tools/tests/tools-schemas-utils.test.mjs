import assert from "node:assert/strict";
import nodeTest from "node:test";
import { inspect } from "node:util";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { globalActions } from "../../lib/global-actions.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { promptSnippets } from "../../lib/guidance.mjs";
import {
  sanitizeInlineText,
  sanitizeLiteralText,
  sanitizeMultilineText,
} from "../../lib/inline-text.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { validatedInput, ValidatorRegistry } from "../../lib/session-validation.mjs";
import { deepFreeze } from "../../lib/tool-schema.mjs";
import {
  isGlobalAction,
  pointerActions,
  textMatchModes,
  toolByName,
  tools,
} from "../../lib/tools.mjs";

nodeTest("published selector sets and prompt snippets expose frozen read-only views", () => {
  /** @type {Array<[ReadonlySet<string>, string[]]>} */
  const sets = [
    [textMatchModes, ["contains", "exact", "prefix"]],
    [pointerActions, ["click", "hover", "mouse_down", "mouse_up", "scroll"]],
  ];
  for (const [view, expected] of sets) {
    assert.ok(Object.isFrozen(view));
    for (const method of ["add", "delete", "clear"]) {
      assert.equal(Reflect.has(view, method), false);
    }
    assert.deepEqual([...view], expected);
    assert.equal(view.has("unknown"), false);
    assert.throws(() => Set.prototype.add.call(view, "x"), TypeError);
    assert.throws(() => Set.prototype.clear.call(view), TypeError);
    const seen = { values: /** @type {string[]} */ ([]) };
    view.forEach(
      /** @this {typeof seen} */ function (value, _key, owner) {
        assert.equal(owner, view);
        this.values.push(value);
      },
      seen,
    );
    assert.deepEqual(seen.values, expected);
    const first = expected[0] ?? "";
    assert.deepEqual([...view.intersection(new Set([first, "extra"]))], [first]);
    assert.equal(view.isDisjointFrom(new Set(["extra"])), true);
  }

  assert.ok(Object.isFrozen(promptSnippets));
  for (const method of ["set", "delete", "clear"]) {
    assert.equal(Reflect.has(promptSnippets, method), false);
  }
  assert.deepEqual(
    [...promptSnippets.keys()],
    tools.map(({ name }) => name),
  );
  for (const { name } of tools) {
    const snippet = promptSnippets.get(name);
    assert.ok(typeof snippet === "string" && snippet.length > 0, name);
  }
});

nodeTest("deepFreeze reaches the mutable entries of a shallowly frozen cycle", () => {
  const leaf = { ready: true };
  /** @type {unknown[]} */
  const children = [leaf];
  const root = Object.freeze({ children });
  children.push(root);
  assert.equal(deepFreeze(root), root);
  assert.ok(Object.isFrozen(children));
  assert.ok(Object.isFrozen(leaf));
  assert.equal(children[1], root);
});

/** @param {string} type */
function actionProperties(type) {
  const branches = toolByName.get("macuse_act")?.inputSchema.properties["action"]?.oneOf;
  assert.ok(isUnknownArray(branches));
  for (const branch of branches) {
    const properties = isObject(branch) ? branch.properties : undefined;
    if (isObject(properties) && isObject(properties["type"]) && properties["type"].const === type) {
      return properties;
    }
  }
  throw new Error(`Missing published action: ${type}`);
}

nodeTest("global actions are frozen and publish expected native schema defaults", () => {
  assert.ok(Object.isFrozen(globalActions));
  assert.ok(Object.isFrozen(globalActions.open_url.properties));
  for (const [type, field] of /** @type {const} */ ([
    ["paste", "preserveClipboard"],
    ["window_minimize", "minimized"],
    ["run_shortcut", "overwrite"],
  ])) {
    assert.deepEqual(actionProperties(type)[field], { type: "boolean", default: true }, type);
  }
  const fullscreen = actionProperties("window_fullscreen")["fullscreen"];
  assert.ok(isObject(fullscreen));
  assert.equal(Object.hasOwn(fullscreen, "default"), false);
});

nodeTest("isGlobalAction distinguishes coordinate, live-ref, and window-targeted actions", () => {
  const drag = { type: "drag", fromX: -1, fromY: 0, toX: 10, toY: 20 };
  const click = { type: "click", x: 0, y: 1 };
  const url = { type: "open_url", url: "https://example.test/" };
  const key = { type: "key", key: "Return" };
  const ref = { role: "AXButton", text: "Save" };
  /** @type {Array<[Record<string, unknown>, boolean]>} */
  const cases = [
    [url, true],
    [{ ...url, windowId: 2 }, false],
    [drag, true],
    [{ type: "drag", fromRef: ref, toRef: ref }, false],
    [{ ...drag, fromRef: ref }, false],
    [{ ...drag, toWindowId: 2 }, false],
    [{ ...drag, toSnapshotId: "snap" }, false],
    [click, true],
    [{ ...click, ref }, false],
    [key, true],
    [{ ...key, ref }, false],
  ];
  for (const coordinate of [NaN, Infinity, -Infinity]) {
    cases.push([{ ...drag, toY: coordinate }, false], [{ ...click, x: coordinate }, false]);
  }
  for (const [step, expected] of cases) {
    assert.equal(isGlobalAction(step), expected, inspect(step));
  }
});

nodeTest("text sanitizers strip terminal strings and retain only the requested whitespace", () => {
  assert.equal(
    sanitizeInlineText("  \x1b[31mred\x1b[0m\x00\u200f\r\nnext\t word  "),
    "red next word",
  );
  assert.equal(sanitizeMultilineText("a\r\nb\nc\rd\te\x00f"), "a\nb\nc\nd   e f");
  assert.equal(sanitizeLiteralText("  A\t B\r\nC\x1b]1;x\x07 \u202eD  "), "  A  B  C D  ");
  for (const sanitize of [sanitizeInlineText, sanitizeMultilineText, sanitizeLiteralText]) {
    assert.equal(sanitize("before\x98SOS\x9cvisible\x90DCS\x9cafter"), "beforevisibleafter");
    assert.equal(sanitize("before\x1b]unterminated title"), "before");
    // A CSI fragment loses the control introducer even without a final byte.
    assert.equal(sanitize("before\x1b[31"), "before31");
    assert.equal(sanitize("before\x9b31"), "before 31");
  }
  assert.equal(sanitizeInlineText("before\x1b"), "before");
  assert.equal(sanitizeMultilineText("before\x1b"), "before ");
  assert.equal(sanitizeLiteralText("before\x1b"), "before ");
});

nodeTest("Pi rejects fractional action counts, positions, and timings without truncating", () => {
  /** @type {Array<[string, import("@earendil-works/pi-ai").JsonObject, [string, string?]]>} */
  const cases = [
    [
      "macuse_act",
      { action: { type: "click", x: 1, y: 2, clickCount: 1 } },
      ["action", "clickCount"],
    ],
    [
      "macuse_act",
      { action: { type: "click", x: 1, y: 2, durationMs: 1 } },
      ["action", "durationMs"],
    ],
    [
      "macuse_act",
      { action: { type: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4, steps: 2 } },
      ["action", "steps"],
    ],
    ["macuse_act", { action: { type: "key", keyCode: 1 } }, ["action", "keyCode"]],
    [
      "macuse_wait",
      { condition: { kind: "clipboard_changed", changeCount: 1 } },
      ["condition", "changeCount"],
    ],
    ["macuse_wait", { condition: { kind: "clipboard_changed" }, intervalMs: 50 }, ["intervalMs"]],
    ["macuse_record_start", { maxDurationSec: 1 }, ["maxDurationSec"]],
    ["macuse_observe", { app: "Editor", maxImageDimension: 1 }, ["maxImageDimension"]],
    ["macuse_list", { timeoutMs: 1 }, ["timeoutMs"]],
    ["macuse_act", { windowId: 1, action: { type: "window_zoom" }, settleMs: 1 }, ["settleMs"]],
  ];
  for (const [name, args, path] of cases) {
    const [parent, child] = path;
    const spec = toolByName.get(name);
    assert.ok(spec);
    const tool = { ...spec, parameters: spec.inputSchema };
    const call = {
      type: /** @type {const} */ ("toolCall"),
      id: "schema-test",
      name,
      arguments: args,
    };
    assert.deepEqual(validateToolArguments(tool, call), args);
    const value = args[parent];
    const invalid =
      typeof child === "string" && isObject(value)
        ? { ...args, [parent]: { ...value, [child]: Number(value[child]) + 0.9 } }
        : { ...args, [parent]: Number(value) + 0.9 };
    assert.throws(
      () => validateToolArguments(tool, { ...call, arguments: invalid }),
      /expected a multiple of 1/u,
      `${name} ${path.join(".")}`,
    );
  }
});

nodeTest("scroll accepts amounts that round to positive Int32 pixel deltas", () => {
  const registry = new ValidatorRegistry();
  /** @param {number} amount */
  const scroll = (amount) => ({ type: "scroll", direction: "down", x: 1, y: 2, amount });
  for (const amount of [0.5, 0.75, 2_147_483_647.4]) {
    const action = scroll(amount);
    assert.deepEqual(validatedInput("macuse_act", { action }, undefined, registry)["actions"], [
      action,
    ]);
  }
  for (const amount of [0.49, 2_147_483_647.5]) {
    assert.throws(
      () => validatedInput("macuse_act", { action: scroll(amount) }, undefined, registry),
      /amount/u,
    );
  }
});

nodeTest("invalid native action bounds and selectors fail before dispatch", async (t) => {
  const call = t.mock.fn(async () => ({}));
  /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
  const nativeClient = {
    call,
    reset: async () => ({ restarted: false }),
    stop: async () => {},
    status: () => ({ running: false, activeRequests: 0 }),
  };
  await using session = new MacuseSession({ nativeClient });
  const click = { type: "click", x: 1, y: 2 };
  const drag = { type: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 };
  const scroll = { type: "scroll", direction: "down", x: 1, y: 2 };
  const resize = { type: "window_resize", width: 100, height: 100 };
  for (const action of [
    { ...click, durationMs: -1 },
    { ...drag, durationMs: -1 },
    { type: "key", key: "Return", durationMs: -1 },
    { ...click, clickCount: 0 },
    { ...scroll, amount: 0 },
    { ...scroll, amount: -1 },
    { ...scroll, amount: 2_147_483_648 },
    { ...resize, width: 0 },
    { ...resize, height: -1 },
    { type: "key", keyCode: 65_536 },
    { type: "key", key: "", modifiers: ["shift"] },
    { type: "launch_app", app: "" },
    { type: "app_activate", app: "" },
    { type: "app_hide", app: "Editor", pid: -1 },
    { type: "action", ref: { role: "AXButton", text: "Save" }, name: "" },
  ]) {
    const result = await session.callTool("macuse_act", { windowId: 1, action });
    assert.equal(result.structuredContent.outcome, "not_dispatched", JSON.stringify(action));
    assert.equal(result.structuredContent.dispatched, false);
  }
  /** @type {Array<[string, Record<string, unknown>]>} */
  const toolsWithTarget = [
    ["macuse_list", {}],
    ["macuse_observe", {}],
    ["macuse_act", { action: click }],
    ["macuse_wait", { condition: { kind: "window_present" } }],
  ];
  for (const [tool, args] of toolsWithTarget) {
    for (const selector of [{ app: "" }, { pid: 0 }, { pid: -1 }]) {
      const result = await session.callTool(tool, { ...args, ...selector });
      assert.equal(
        result.structuredContent.outcome,
        "not_dispatched",
        `${tool} ${JSON.stringify(selector)}`,
      );
      assert.equal(result.structuredContent.dispatched, false);
    }
  }
  assert.equal(call.mock.callCount(), 0);
});
