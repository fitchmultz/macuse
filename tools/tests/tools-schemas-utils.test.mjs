import assert from "node:assert/strict";
import nodeTest from "node:test";
import { inspect } from "node:util";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { globalActions } from "../../lib/global-actions.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { promptSnippets } from "../../lib/guidance.mjs";
import { createRuntimeTargets } from "../../lib/host-locality.mjs";
import {
  sanitizeInlineText,
  sanitizeLiteralText,
  sanitizeMultilineText,
} from "../../lib/inline-text.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { macuseImageIndex } from "../../lib/pi-images.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { deepFreeze } from "../../lib/tool-schema.mjs";
import {
  isGlobalAction,
  pointerActions,
  textMatchModes,
  toolByName,
  tools,
} from "../../lib/tools.mjs";
import { screenshotData } from "./native-stream-fixture.mjs";

nodeTest("published selector sets expose only the read-only collection interface", () => {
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
    assert.equal(view.size, expected.length);
    assert.ok(view.has(expected[0] ?? ""));
    assert.equal(view.has("unknown"), false);
    assert.deepEqual([...view], expected);
    assert.deepEqual([...view.values()], expected);
    assert.deepEqual([...view.keys()], expected);
    assert.deepEqual(
      [...view.entries()],
      expected.map((value) => [value, value]),
    );
    const seen = { values: /** @type {string[]} */ ([]) };
    view.forEach(
      /** @this {typeof seen} */ function (value, key, owner) {
        assert.equal(owner, view);
        assert.equal(value, key);
        this.values.push(value);
      },
      seen,
    );
    assert.deepEqual(seen.values, expected);
    assert.throws(() => Set.prototype.add.call(view, "x"), TypeError);
    assert.throws(() => Set.prototype.delete.call(view, expected[0] ?? ""), TypeError);
    assert.throws(() => Set.prototype.clear.call(view), TypeError);
    assert.equal(view.size, expected.length);
    assert.equal(view.has("x"), false);
    assert.deepEqual([...view], expected);
    const first = expected[0] ?? "";
    const other = new Set([first, "extra"]);
    assert.deepEqual([...view.union(other)], [...expected, "extra"]);
    assert.deepEqual([...view.intersection(other)], [first]);
    assert.deepEqual([...view.difference(other)], expected.slice(1));
    assert.deepEqual([...view.symmetricDifference(other)], [...expected.slice(1), "extra"]);
    assert.equal(view.isSubsetOf(new Set([...expected, "extra"])), true);
    assert.equal(view.isSupersetOf(new Set([first])), true);
    assert.equal(view.isDisjointFrom(new Set(["extra"])), true);
  }
});

nodeTest("prompt snippets form a frozen map covering the published tools", () => {
  /** @type {ReadonlyMap<string, string>} */
  const view = promptSnippets;
  assert.ok(Object.isFrozen(view));
  for (const method of ["set", "delete", "clear"]) {
    assert.equal(Reflect.has(view, method), false);
  }
  assert.equal(view.size, tools.length);
  assert.deepEqual(
    [...view.keys()],
    tools.map(({ name }) => name),
  );
  const entry = view.get("macuse_list");
  assert.match(entry ?? "", /existing browser tabs/u);
  view.forEach((snippet, name, owner) => {
    assert.equal(owner, view);
    assert.ok(owner.has(name));
    assert.equal(owner.get(name), snippet);
  });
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

nodeTest("global actions are frozen at their source and publish the native defaults", () => {
  assert.ok(Object.isFrozen(globalActions));
  assert.equal(Reflect.deleteProperty(globalActions, "open_url"), false);
  assert.equal(actionProperties("open_url"), globalActions.open_url.properties);
  assert.ok(Object.isFrozen(globalActions.open_url.properties));
  assert.deepEqual(actionProperties("paste")["preserveClipboard"], {
    type: "boolean",
    default: true,
  });
  assert.deepEqual(actionProperties("window_minimize")["minimized"], {
    type: "boolean",
    default: true,
  });
  assert.deepEqual(actionProperties("run_shortcut")["overwrite"], {
    type: "boolean",
    default: true,
  });
  const fullscreen = actionProperties("window_fullscreen")["fullscreen"];
  assert.ok(isObject(fullscreen) && typeof fullscreen.description === "string");
  assert.match(fullscreen.description, /omit to toggle/iu);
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
  /** @param {number} amount */
  const scroll = (amount) => ({ type: "scroll", direction: "down", x: 1, y: 2, amount });
  for (const amount of [0.5, 0.75, 2_147_483_647.4]) {
    const action = scroll(amount);
    assert.deepEqual(validatedInput("macuse_act", { action })["actions"], [action]);
  }
  for (const amount of [0.49, 2_147_483_647.5]) {
    assert.throws(() => validatedInput("macuse_act", { action: scroll(amount) }), /amount/u);
  }
});

nodeTest("invalid native action bounds and selectors fail before dispatch", async (t) => {
  const call = t.mock.fn(async () => ({}));
  /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
  const nativeClient = {
    call,
    reset: async () => ({ restarted: false }),
    stop: async () => {},
    status: () => ({ running: false, activeRequests: 0, signingMode: "configured" }),
  };
  await using session = new MacuseSession({ nativeClient });
  assert.equal(session.status().native.signingMode, "configured");
  const click = { type: "click", x: 1, y: 2 };
  const drag = { type: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 };
  const scroll = { type: "scroll", direction: "down", x: 1, y: 2 };
  const resize = { type: "window_resize", width: 100, height: 100 };
  const rename = { type: "action", ref: { role: "AXButton", text: "Save" }, name: "" };
  for (const action of [
    { ...click, durationMs: -1 },
    { ...drag, durationMs: -1 },
    { type: "key", key: "Return", durationMs: -1 },
    { ...click, clickCount: 0 },
    { ...scroll, amount: 0 },
    { ...scroll, amount: -1 },
    { ...scroll, amount: 2_147_483_648 },
    { ...resize, width: 0 },
    { ...resize, width: -1 },
    { ...resize, height: 0 },
    { ...resize, height: -1 },
    { type: "key", keyCode: 65_536 },
    { type: "key", key: "", modifiers: ["shift"] },
    { type: "launch_app", app: "" },
    { type: "app_activate", app: "" },
    { type: "app_hide", app: "Editor", pid: -1 },
    rename,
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

nodeTest("runtime target checks expose the injected browserId and preserve caller fields", () => {
  const targets = createRuntimeTargets("restarted");
  const browserId = "aaaaaaaaaaaaaaaa";
  const tabId = "17";
  targets.recordResult({ tool: "macuse_list", browsers: [{ browserId, tabs: [{ tabId }] }] });
  const result = targets.checkCall("macuse_act", { tabId, action: { type: "page_read" } });
  assert.ok("args" in result);
  assert.equal(result.args.browserId, browserId);
  assert.equal(result.args.action.type, "page_read");
});

nodeTest(
  "the image index returns the retained Pi tool result from the session manager",
  async () => {
    const manager = SessionManager.inMemory();
    /** @type {import("@earendil-works/pi-ai").ToolResultMessage} */
    const message = {
      role: "toolResult",
      toolName: "macuse_observe",
      toolCallId: "capture",
      timestamp: 1,
      isError: false,
      content: [{ type: "image", mimeType: "image/png", data: screenshotData }],
    };
    manager.appendMessage(message);
    const images = await macuseImageIndex().select(manager, [message]);
    const selected = images.get(message.toolCallId);
    assert.equal(selected?.role, "toolResult");
    assert.deepEqual(selected.content, message.content);
  },
);
