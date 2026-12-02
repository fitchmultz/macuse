import assert from "node:assert/strict";
import nodeTest from "node:test";
import { createJiti } from "jiti";
import { crc32, deflateSync } from "node:zlib";
import {
  ToolExecutionComponent,
  formatDimensionNote,
  initTheme,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { restoreMacuseImages, retainMacuseOriginals } from "../../lib/pi-images.mjs";
import { tools as specs } from "../../lib/tools.mjs";

const jiti = createJiti(import.meta.url);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * @param {unknown} value
 * @returns {value is unknown[]}
 */
const isUnknownArray = (value) => Array.isArray(value);
/**
 * Pluck a nested value from an unknown result for assertion plumbing.
 *
 * @param {unknown} value
 * @param {...(string | number)} path
 * @returns {unknown}
 */
const pick = (value, ...path) => {
  let current = value;
  for (const key of path) {
    if (typeof key === "number") {
      if (!isUnknownArray(current)) {
        return;
      }
      current = current[key];
    } else {
      if (!isRecord(current)) {
        return;
      }
      current = current[key];
    }
  }
  return current;
};
/** @typedef {{ type: "text", text: string } | { type: "image", mimeType: string, data: string }} ContentMock */
/** @typedef {import("@earendil-works/pi-coding-agent").MessageEndEvent["message"]} AgentMessage */
/** @typedef {Extract<AgentMessage, { role: "toolResult" }>} ToolResultMessage */
/**
 * The jiti-loaded extension default export, validated at load time.
 *
 * @param {unknown} value
 * @returns {value is (pi: Record<string, unknown>) => void}
 */
const isExtensionFactory = (value) => typeof value === "function";
/** @type {unknown} */
const extensionModule = await jiti.import("../../extensions/macuse.ts");
if (!isRecord(extensionModule) || !isExtensionFactory(extensionModule.default)) {
  assert.fail("macuse extension default export missing");
}
const extension = extensionModule.default;
/** @typedef {import("@earendil-works/pi-coding-agent").ToolRenderers} ToolRenderers */
/** @typedef {{ renderersForTool: (name: string) => ToolRenderers }} RenderersModule */
/**
 * @param {unknown} value
 * @returns {value is RenderersModule}
 */
const isRenderersModule = (value) =>
  isRecord(value) && typeof value.renderersForTool === "function";
/** @type {unknown} */
const renderersModule = await jiti.import("../../extensions/macuse-renderers.ts");
if (!isRenderersModule(renderersModule)) {
  assert.fail("macuse renderers module missing");
}
const { renderersForTool } = renderersModule;
/** macuse registers its Pi surface only on macOS; the macOS CI job runs these. */
const mac = { skip: process.platform !== "darwin" };
/** @typedef {Record<string, unknown> & { properties?: Record<string, Record<string, unknown>> }} SchemaMock */
/**
 * The tool surfaces the fixture reads. `execute` models the trailing-optional
 * runtime signature the tests call.
 *
 * @typedef {{ name: string, exposure?: string, parameters: SchemaMock, executionMode?: string, constrainedSampling?: unknown, discovery?: boolean | undefined, promptGuidelines?: string[] | undefined, renderCall?: ToolRenderers["renderCall"], renderResult?: ToolRenderers["renderResult"], execute?: (command: string, input?: Record<string, unknown>) => Promise<{ details?: unknown }> }} RegisteredToolMock
 */
/** @typedef {(event?: unknown, ctx?: unknown) => unknown} ExtensionHandlerMock */
/**
 * Minimal host API surface exercised by the extension fixture.
 *
 * @typedef {{
 *   registerTool: (tool: RegisteredToolMock) => void,
 *   registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => void,
 *   on: (name: string, handler: ExtensionHandlerMock) => void,
 *   getAllTools: () => RegisteredToolMock[],
 *   getActiveTools: () => string[],
 * }} PiApiMock
 */

export function extensionFixture() {
  /** @type {Map<string, RegisteredToolMock>} */
  const tools = new Map();
  /** @type {Map<string, ExtensionHandlerMock>} The last handler registered for each event. */
  const handlers = new Map();
  /** @type {Map<string, ExtensionHandlerMock[]>} Every handler for each event, in registration order. */
  const handlerLists = new Map();
  /** @type {Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>} */
  const commands = new Map();
  /** @type {PiApiMock} */
  const pi = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(name, handler) {
      handlers.set(name, handler);
      handlerLists.set(name, [...(handlerLists.get(name) ?? []), handler]);
    },
    getAllTools: () => [...tools.values()],
    // Like Pi, start with every tool that is not deferred.
    getActiveTools: () =>
      [...tools.values()].filter((tool) => tool.exposure !== "deferred").map((tool) => tool.name),
  };
  extension(pi);
  return { tools, handlers, handlerLists, commands };
}

nodeTest(
  "Pi uses the shared strict surface: entry tools direct, recording/history tools deferred",
  mac,
  async () => {
    const f = extensionFixture();
    const verifyToolSurface = () => {
      assert.deepEqual([...f.tools.keys()].sort(), specs.map((spec) => spec.name).sort());
      for (const spec of specs) {
        const tool = f.tools.get(spec.name);
        if (tool === undefined) {
          assert.fail(`missing tool: ${spec.name}`);
        }
        assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)), spec.inputSchema);
        assert.equal(tool.parameters.type, "object");
        assert.equal(tool.parameters.anyOf, undefined);
        assert.equal(tool.parameters.oneOf, undefined);
        assert.equal(tool.executionMode, "sequential");
        assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
        const deferred = /^(event_stream|computer_history)_/.test(spec.name);
        assert.equal(tool.exposure, deferred ? "deferred" : "direct", spec.name);
      }
      assert.equal(
        f.tools.get("macuse_wait")?.parameters.properties?.intervalMs?.description,
        "Fallback polling interval in milliseconds. Accessibility notifications can trigger an earlier check; bursts are coalesced.",
      );
      assert.equal(f.tools.get("macuse_act")?.parameters.properties?.settleMs?.default, 0);
      assert.deepEqual([...f.commands.keys()], ["macuse-status", "macuse-stop", "macuse-reset"]);
    };
    const verifyToolResultFlag = () => {
      const result = {
        toolName: "macuse_observe",
        content: [{ type: "text", text: "Partial observation" }],
        details: { macuse: { isError: true, actions: [{ dispatched: true, outcome: "unknown" }] } },
      };
      const toolResultHandler = f.handlers.get("tool_result");
      if (toolResultHandler === undefined) {
        assert.fail("missing tool_result handler");
      }
      assert.deepEqual(toolResultHandler(result), { isError: true });
      const resultMeta = isRecord(result.details.macuse) ? result.details.macuse : undefined;
      const resultActions =
        resultMeta !== undefined && isUnknownArray(resultMeta.actions)
          ? resultMeta.actions
          : undefined;
      if (resultActions === undefined) {
        assert.fail("missing result actions");
      }
      const firstAction = isRecord(resultActions[0]) ? resultActions[0] : undefined;
      if (firstAction === undefined) {
        assert.fail("missing first action");
      }
      assert.equal(firstAction.outcome, "unknown");
      assert.equal(toolResultHandler({ ...result, toolName: "foreign" }), undefined);
    };
    const verifyLifecycleHandlers = async () => {
      const sessionStartHandler = f.handlers.get("session_start");
      if (sessionStartHandler === undefined) {
        assert.fail("missing session_start handler");
      }
      await sessionStartHandler({ reason: "startup" });
      const treeHandler = f.handlers.get("session_tree");
      if (treeHandler === undefined) {
        assert.fail("missing session_tree handler");
      }
      await treeHandler();
      const shutdownHandler = f.handlers.get("session_shutdown");
      if (shutdownHandler === undefined) {
        assert.fail("missing session_shutdown handler");
      }
      await shutdownHandler();
    };
    verifyToolSurface();
    assert.equal(f.tools.size, 13);
    verifyToolResultFlag();
    await verifyLifecycleHandlers();
  },
);

nodeTest("macuse runs add a macos section; unreachable deferred tools warn once", mac, async () => {
  const f = extensionFixture();
  /** @type {string[]} */
  const notices = [];
  /** @typedef {{ selectedTools: string[], hiddenTools: string[], toolGuidelines: Record<string, string[]>, sections: Record<string, string> }} PromptOptionsMock */
  /**
   * @param {{ systemPromptOptions: PromptOptionsMock }} runEvent
   * @param {boolean} [hasUI]
   */
  const startRun = async (runEvent, hasUI = true) => {
    const ctx = {
      hasUI,
      ui: {
        notify: (/** @type {string} */ message) => {
          notices.push(message);
        },
      },
    };
    for (const handler of f.handlerLists.get("before_agent_start") ?? []) {
      await handler(runEvent, ctx);
    }
  };
  /** @type {{ systemPromptOptions: PromptOptionsMock }} */
  const event = {
    systemPromptOptions: {
      selectedTools: ["macuse_observe"],
      hiddenTools: [],
      toolGuidelines: {},
      sections: { existing: "Preserve other instructions." },
    },
  };
  // Headless runs (hasUI: false) still inject the macos section, without calling ctx.ui.notify or suppressing a later UI warning.
  await startRun(event, false);
  assert.equal(notices.length, 0);
  await startRun(event);
  const sections = event.systemPromptOptions.sections;
  assert.equal(sections.existing, "Preserve other instructions.");
  const macos = sections.macos;
  if (macos === undefined) {
    assert.fail("missing macos section");
  }
  assert.ok(macos.length < 2000, `macos section is ${macos.length} characters`);
  for (const instruction of [
    "browser tools for ordinary web pages",
    "fresh snapshotId",
    "allowMutating:true",
    "allowFocus:true",
    "Never replay",
    "tool_search",
    "allowRecording:true",
    "allowPrivacyChange:true",
  ]) {
    assert.ok(macos.includes(instruction), instruction);
  }
  assert.doesNotMatch(macos, /macuse_tools|macuse_enable|discover_tools/);
  assert.ok([...f.tools.values()].every((tool) => tool.discovery !== true));
  // One text: the section is the macuse tool's own guideline.
  assert.deepEqual(f.tools.get("macuse_observe")?.promptGuidelines, [macos]);
  // No tool_search or codemode is registered, so nothing reaches the deferred tools.
  await startRun({
    systemPromptOptions: {
      selectedTools: ["macuse_observe"],
      hiddenTools: [],
      toolGuidelines: {},
      sections: {},
    },
  });
  await startRun({
    systemPromptOptions: {
      selectedTools: ["macuse_observe"],
      hiddenTools: [],
      toolGuidelines: {},
      sections: {},
    },
  });
  assert.deepEqual(
    notices.filter((message) => message.startsWith("macuse recording and history tools")),
    [
      "macuse recording and history tools that are not selected directly are only reachable from the tool_search or codemode tool, but neither is active; they cannot be called.",
    ],
  );
  for (const name of ["macuse-status", "macuse-stop"]) {
    const cmd = f.commands.get(name);
    if (cmd === undefined) {
      assert.fail(`missing command: ${name}`);
    }
    /** @type {string[]} */
    const cmdNotices = [];
    await cmd.handler("", {
      hasUI: false,
      ui: {
        notify: (/** @type {string} */ msg) => {
          cmdNotices.push(msg);
        },
      },
    });
    assert.equal(cmdNotices.length, 0);
    await cmd.handler("", {
      hasUI: true,
      ui: {
        notify: (/** @type {string} */ msg) => {
          cmdNotices.push(msg);
        },
      },
    });
    assert.equal(cmdNotices.length, 1);
  }
});

/** @returns {import("@earendil-works/pi-tui").Terminal} */
function createTestTerminal() {
  return {
    start() {
      /* No-op terminal for headless rendering tests. */
    },
    stop() {
      /* No-op terminal for headless rendering tests. */
    },
    async drainInput() {
      /* No-op terminal for headless rendering tests. */
    },
    write() {
      /* No-op terminal for headless rendering tests. */
    },
    get columns() {
      return 80;
    },
    get rows() {
      return 24;
    },
    get kittyProtocolActive() {
      return false;
    },
    moveBy() {
      /* No-op. */
    },
    hideCursor() {
      /* No-op. */
    },
    showCursor() {
      /* No-op. */
    },
    clearLine() {
      /* No-op. */
    },
    clearFromCursor() {
      /* No-op. */
    },
    clearScreen() {
      /* No-op. */
    },
    setTitle() {
      /* No-op. */
    },
    setProgress() {
      /* No-op. */
    },
    setProgramStatus() {
      /* No-op. */
    },
  };
}

/**
 * Render lines through Pi's real ToolExecutionComponent and strip Pi's own styling ANSI codes.
 * @param {string} toolName
 * @param {unknown} args
 * @param {{ content: Array<{ type: string, text?: string }>, details?: unknown, isError: boolean } | undefined} result
 * @param {{ renderers?: ToolRenderers, expanded?: boolean, isPartial?: boolean, showImages?: boolean, width?: number }} [options]
 * @returns {string}
 */
function renderCard(toolName, args, result, options = {}) {
  initTheme(undefined, false);
  const tui = new TuiMainScreen(createTestTerminal());
  const renderers = options.renderers ?? renderersForTool(toolName);
  const component = new ToolExecutionComponent(
    toolName,
    "call_render",
    args,
    { showImages: options.showImages ?? false },
    renderers,
    tui,
    process.cwd(),
  );
  component.setExpanded(options.expanded ?? false);
  if (result !== undefined) {
    component.updateResult(result, options.isPartial ?? false);
  }
  return component.render(options.width ?? 76).join("\n");
}

nodeTest("menu cards show the requested title path and the matched result path", () => {
  const path = ["File", "Export", "PDF..."];
  const action = { type: "select_menu", path };
  const requested = /select_menu File › Export › PDF\.\.\./;
  for (const input of [{ action }, { actions: [action] }]) {
    const card = renderCard(
      "macuse_act",
      { windowId: 7, ...input },
      {
        content: [],
        details: {
          macuse: {
            steps: [{ type: "select_menu", status: "ok", matchedPath: ["File", "Export", "PDF…"] }],
          },
        },
        isError: false,
      },
    );
    assert.match(card, requested);
    assert.match(card, /select_menu File › Export › PDF…/);
  }
});

nodeTest("action cards show a non-quiet settle reason alongside successful steps", () => {
  for (const reason of ["quiet", "deadline", "timer_only"]) {
    const card = renderCard(
      "macuse_act",
      {},
      {
        content: [],
        isError: false,
        details: { macuse: { settle: { reason }, steps: [{ type: "press", status: "ok" }] } },
      },
    );
    assert.match(card, /✓ completed/u);
    assert.equal(card.includes(`[settle: ${reason}]`), reason !== "quiet");
  }
});

nodeTest("clipboard cards omit payloads in previews but preserve read failures", () => {
  const data = "<script>private clipboard text</script>";
  const args = {
    scope: "clipboard",
    clipboard: { format: "html" },
    safetyNote: `Read only the fixture that contains ${data}.`,
  };
  const meta = { tool: "macuse_observe", scope: "clipboard", format: "html", isError: false };
  const result = {
    details: { macuse: meta },
    isError: false,
    content: [
      { type: "text", text: JSON.stringify({ clipboardData: data }) },
      { type: "text", text: JSON.stringify(meta) },
    ],
  };
  const collapsed = renderCard("macuse_observe", args, result);
  assert.match(collapsed, /clipboard · html/iu);
  assert.doesNotMatch(collapsed, /private clipboard/u);
  assert.doesNotMatch(
    renderCard("macuse_observe", args, { ...result, details: undefined }),
    /private clipboard/u,
  );
  assert.match(
    renderCard("macuse_observe", args, result, { expanded: true }),
    /private clipboard/u,
  );
  const failure = {
    ...result,
    isError: true,
    details: { macuse: { ...meta, isError: true } },
    content: [{ type: "text", text: "Cannot retrieve clipboard items." }],
  };
  assert.match(renderCard("macuse_observe", args, failure), /Cannot retrieve clipboard items/u);
  const action = { type: "clipboard_write", items: [{ text: data, html: data }] };
  for (const input of [{ action }, { actions: [action] }]) {
    const card = renderCard(
      "macuse_act",
      { ...input, safetyNote: `Write ${data} only.` },
      { content: [], isError: false },
    );
    assert.match(card, /clipboard_write/u);
    assert.doesNotMatch(card, /private clipboard/u);
  }
});

nodeTest("wait cards show the surface or child role and flag incomplete timeout scans", () => {
  const timeout = {
    content: [],
    isError: false,
    details: {
      macuse: {
        matched: false,
        observation: { truncated: true },
      },
    },
  };
  const surface = renderCard(
    "macuse_wait",
    { scope: "menus", condition: { kind: "element_absent" } },
    timeout,
  );
  assert.match(surface, /open menus/);
  assert.match(surface, /Condition not met.*\[truncated\]/);
  const child = renderCard(
    "macuse_wait",
    { windowId: 7, condition: { kind: "window_present", role: "AXSheet" } },
    {
      content: [],
      isError: false,
      details: { macuse: { matched: true, observation: { truncated: true } } },
    },
  );
  assert.match(child, /window_present.*AXSheet/);
  assert.doesNotMatch(child, /\[truncated\]/);
});

nodeTest("extras cards show the scope, item count, and owner without window metadata", () => {
  const scope = "extras";
  const owner = { appName: "Fixture", pid: 42 };
  const elements = [
    { ...owner, ref: "e1", title: "First" },
    { ...owner, ref: "e2", title: "Second" },
  ];
  const card = renderCard(
    "macuse_observe",
    { scope },
    { content: [], details: { macuse: { scope, elements } }, isError: false },
  );
  assert.match(card, /menu bar extras/);
  assert.match(card, /2 menu bar extras · Fixture · PID 42/);
  assert.doesNotMatch(card, /window #/);
});

nodeTest(
  "non-window surface cards show call labels and counts for dock, notifications, and menus",
  () => {
    const cases = [
      {
        scope: "dock",
        callLabel: /Dock/,
        elements: [{ ref: "e1", role: "AXDockItem", title: "Finder" }],
        summary: /1 Dock item/,
      },
      {
        scope: "notifications",
        callLabel: /Notification Center/,
        elements: [],
        summary: /0 notification elements/,
      },
      {
        scope: "menus",
        callLabel: /open menus/,
        elements: [
          { ref: "e1", appName: "Fixture", pid: 42, role: "AXMenu" },
          { ref: "e2", appName: "Fixture", pid: 42, role: "AXMenuItem", title: "Copy" },
        ],
        summary: /2 menu elements · Fixture · PID 42/,
      },
    ];
    for (const item of cases) {
      const card = renderCard(
        "macuse_observe",
        { scope: item.scope },
        {
          content: [],
          details: { macuse: { scope: item.scope, elements: item.elements } },
          isError: false,
        },
      );
      assert.match(card, item.callLabel, item.scope);
      assert.match(card, item.summary, item.scope);
      assert.doesNotMatch(card, /window #/, item.scope);
    }
  },
);

nodeTest("macuse_list cards tag AXSheet and AXPopover windows with optional parentWindowId", () => {
  const meta = {
    tool: "macuse_list",
    isError: false,
    windows: [
      {
        appName: "Fixture",
        pid: 42,
        windowId: 101,
        role: "AXWindow",
        parentWindowId: null,
        title: "Main",
      },
      {
        appName: "Fixture",
        pid: 42,
        windowId: 102,
        role: "AXSheet",
        parentWindowId: 101,
        title: "Save",
      },
      {
        appName: "Fixture",
        pid: 42,
        windowId: 103,
        role: "AXPopover",
        parentWindowId: 101,
        title: "Info",
      },
      {
        appName: "ControlCenter",
        pid: 99,
        windowId: 104,
        role: "AXPopover",
        parentWindowId: null,
        title: "Wi-Fi",
      },
    ],
  };
  const card = renderCard(
    "macuse_list",
    {},
    { content: [], details: { macuse: meta }, isError: false },
    { expanded: true, width: 120 },
  );
  assert.match(card, /window #101 — Main/);
  assert.match(card, /window #102 \[sheet of #101\] — Save/);
  assert.match(card, /window #103 \[popover of #101\] — Info/);
  assert.match(card, /window #104 \[popover\] — Wi-Fi/);
});

nodeTest("observe card previews browser metadata and expands its tab evidence", () => {
  const args = { windowId: 7, includeAx: false, includeBrowserMetadata: true };
  const macuse = {
    tool: "macuse_observe",
    isError: false,
    window: {
      windowId: 7,
      browser: {
        url: "https://example.com/",
        urlSource: "AXDocument",
        webAreaUrls: [],
        tabs: [{ title: "Background tab", selected: false, url: null }],
        truncated: true,
      },
    },
  };
  const result = {
    content: [{ type: "text", text: JSON.stringify(macuse) }],
    details: { macuse },
    isError: false,
  };
  const collapsed = renderCard("macuse_observe", args, result);
  assert.match(collapsed, /https:\/\/example\.com\//);
  assert.match(collapsed, /1 tab shown; scan incomplete/);
  assert.doesNotMatch(collapsed, /Background tab/);
  const expanded = renderCard("macuse_observe", args, result, { expanded: true });
  assert.match(expanded, /Background tab/);
  assert.match(expanded, /"url": null/);
});

nodeTest("AX diff cards show counts and changed refs without printing the raw records", () => {
  const meta = {
    tool: "macuse_observe",
    isError: false,
    diff: {
      fromSnapshotId: "baseline",
      baselineTruncated: false,
      added: [],
      removed: [],
      changed: [{ element: { ref: "e5", value: "a large element record" } }],
    },
  };
  for (const expanded of [false, true]) {
    const card = renderCard(
      "macuse_observe",
      { windowId: 7, diffFromSnapshotId: "baseline" },
      {
        content: [
          { type: "text", text: "AX diff: 0 added, 0 removed, 1 changed\nChanged refs: e5" },
          { type: "text", text: JSON.stringify(meta) },
        ],
        details: { macuse: meta },
        isError: false,
      },
      { expanded },
    );
    assert.match(card, /0 added, 0 removed, 1 changed/);
    assert.match(card, /Changed refs: e5/);
    assert.doesNotMatch(card, /large element record/);
  }
});

nodeTest("textRange observe cards display slice range in call and header", () => {
  const meta = {
    tool: "macuse_observe",
    isError: false,
    window: { appName: "Fixture", pid: 42, windowId: 7 },
    textSlice: {
      text: "🦊 Beta",
      range: { location: 6, length: 7 },
      characterCount: 28,
      selectedRange: { location: 6, length: 2 },
    },
  };
  const card = renderCard(
    "macuse_observe",
    { windowId: 7, snapshotId: "snap-1", rootRef: "e4", textRange: { location: 6, length: 7 } },
    {
      content: [
        { type: "text", text: "[e4] AXTextArea slice=6..13 chars=28 sel=6..8\n🦊 Beta" },
        { type: "text", text: JSON.stringify(meta) },
      ],
      details: { macuse: meta },
      isError: false,
    },
    { width: 100 },
  );
  assert.match(card, /text e4 6\.\.13/);
  assert.match(card, /\[slice 6\.\.13 \/ 28 chars\]/);
  assert.match(card, /🦊 Beta/);
});

nodeTest(
  "rich text and table/outline action cards show range, row count, and disclosure state",
  () => {
    const cases = [
      {
        action: { type: "set_selected_range", ref: "e4", location: 6, length: 2 },
        step: {
          type: "set_selected_range",
          status: "ok",
          selectedRange: { location: 6, length: 2 },
        },
        callPattern: /set_selected_range 6\.\.8/,
        stepPattern: /set_selected_range 6\.\.8/,
      },
      {
        action: { type: "select_rows", ref: "e10", rowRefs: ["e11", "e12"] },
        step: { type: "select_rows", status: "ok", selectedCount: 2 },
        callPattern: /select_rows \(2 rows\)/,
        stepPattern: /select_rows \(2 rows\)/,
      },
      {
        action: { type: "select_rows", ref: "e10", rowRefs: [] },
        step: { type: "select_rows", status: "ok", selectedCount: 0 },
        callPattern: /select_rows \(0 rows\)/,
        stepPattern: /select_rows \(0 rows\)/,
      },
      {
        action: { type: "set_disclosing", ref: "e11", disclosing: true },
        step: { type: "set_disclosing", status: "ok", disclosing: true },
        callPattern: /set_disclosing expand/,
        stepPattern: /set_disclosing expand/,
      },
      {
        action: { type: "set_disclosing", ref: "e11", disclosing: false },
        step: { type: "set_disclosing", status: "ok", disclosing: false },
        callPattern: /set_disclosing collapse/,
        stepPattern: /set_disclosing collapse/,
      },
    ];
    for (const item of cases) {
      const card = renderCard(
        "macuse_act",
        { windowId: 7, action: item.action },
        { content: [], details: { macuse: { steps: [item.step] } }, isError: false },
        { width: 100 },
      );
      assert.match(card, item.callPattern);
      assert.match(card, item.stepPattern);
    }
    const failedSelectCard = renderCard(
      "macuse_act",
      { windowId: 7, action: { type: "select_rows", ref: "e10", rowRefs: ["e11", "e12"] } },
      {
        content: [],
        details: {
          macuse: {
            steps: [
              {
                type: "select_rows",
                status: "failed",
                error: { message: "AXSelectedRows readback mismatch" },
              },
            ],
          },
        },
        isError: true,
      },
      { width: 100 },
    );
    assert.match(failedSelectCard, /select_rows \(2 rows\)/);
    assert.match(failedSelectCard, /select_rows(?:\x1b\[[0-9;]*m)* (?:\x1b\[[0-9;]*m)*failed/);
    assert.doesNotMatch(failedSelectCard, /select_rows \(0 rows\)/);
  },
);

for (const toolName of [
  "macuse_observe",
  "macuse_act",
  "macuse_reset",
  "computer_history_status",
]) {
  nodeTest(
    `${toolName} cards sanitize terminal controls and expand truncated output with malformed or missing details`,
    () => {
      const payload = "Fixture\x1b[31m\x1b]52;c;unsafePayload\x07\u0085";
      const args = { app: payload, safetyNote: payload };
      for (const details of [undefined, null, { macuse: "invalid" }, { macuse: {} }]) {
        const lines = [payload, ...Array.from({ length: 10 }, (_, i) => `AX row ${i}`)];
        const result = {
          content: [{ type: "text", text: lines.join("\n") }],
          details,
          isError: false,
        };
        const collapsed = renderCard(toolName, args, result);
        const expanded = renderCard(toolName, args, result, { expanded: true });
        assert.match(collapsed, /more lines,/);
        assert.doesNotMatch(collapsed, /AX row 9/);
        assert.doesNotMatch(expanded, /more lines,/);
        assert.match(expanded, /AX row 9/);
        assert.match(expanded, /Fixture/);
        assert.doesNotMatch(expanded, /unsafePayload|\x1b\[31m|\u0085/);
      }
    },
  );
}
nodeTest("text-only turns return synchronously without opening the journal", mac, () => {
  const handlers = extensionFixture().handlers;
  const ctx = { model: { id: "gpt-6-astra", api: "openai-responses" }, sessionManager: {} };
  const message = { role: "user", content: [{ type: "text", text: "hello" }] };
  assert.equal(handlers.get("message_end")?.({ message }, ctx), undefined);
  assert.equal(handlers.get("context_with_system")?.({ messages: [message] }, ctx), undefined);
});

/**
 * @param {string} data
 * @returns {ContentMock}
 */
const image = (data) => ({ type: "image", mimeType: "image/png", data });
/**
 * @param {string} value
 * @returns {ContentMock}
 */
const text = (value) => ({ type: "text", text: value });
/**
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
function png(width, height) {
  /**
   * @param {string} name
   * @param {Buffer} bytes
   */
  const chunk = (name, bytes) => {
    const data = Buffer.concat([Buffer.from(name), bytes]),
      length = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    crc.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
const originalBytes = png(2200, 16),
  smallBytes = png(16, 16);
const resized = await resizeImage(Buffer.from(originalBytes, "base64"), "image/png");
if (resized === null) {
  assert.fail("resize failed");
}
const resizedData = resized.data;
assert.notEqual(resizedData, undefined, "resize result must include image data");
assert.equal(resized.wasResized, true);
/** @type {ContentMock[]} */
const original = [text("Observed"), image(originalBytes), image(smallBytes)];
/** @type {ContentMock[]} */
const normalized = [
  text("Observed"),
  image(resizedData),
  text(formatDimensionNote(resized) ?? ""),
  image(smallBytes),
];
/** @type {{ type: "message", message: ToolResultMessage }} */
const entry = {
  type: "message",
  message: {
    role: "toolResult",
    toolName: "macuse_observe",
    toolCallId: "call_one|fc_one",
    isError: false,
    timestamp: 123,
    content: normalized,
    details: { macuse: { originalContent: original } },
  },
};
/** @typedef {{ type: "input_text", text: string } | { type: "input_image", detail: string, image_url: string }} OutputMock */
/** @type {OutputMock[]} */
const output = [
  { type: "input_text", text: `Observed\n${formatDimensionNote(resized) ?? ""}` },
  ...normalized
    .filter((p) => p.type === "image")
    .map(
      /** @returns {OutputMock} */
      (p) => ({
        type: "input_image",
        detail: "auto",
        image_url: `data:${p.mimeType};base64,${p.data}`,
      }),
    ),
];

nodeTest(
  "Astra restores only matching retained macuse images and removes only its obsolete resize note",
  () => {
    const models = ["gpt-6-astra", "gpt-6.2-astra"].flatMap((id) =>
      ["openai-responses", "openai-codex-responses"].map((api) => ({ id, api })),
    );
    for (const model of models) {
      const { api } = model;
      for (const type of ["function_call_output", "custom_tool_call_output"]) {
        const payload = {
          input: [
            { type, call_id: "call_one", output },
            { type, call_id: "foreign", output },
          ],
        };
        const restored = restoreMacuseImages(
          payload,
          new Map([["call_one", entry.message]]),
          model,
        );
        assert.equal(
          pick(restored, "input", 0, "output", 1, "image_url"),
          `data:image/png;base64,${originalBytes}`,
        );
        assert.equal(pick(restored, "input", 0, "output", 0, "text"), "Observed");
        assert.equal(pick(restored, "input", 0, "output", 1, "detail"), "auto");
        assert.deepEqual(pick(restored, "input", 1), pick(payload, "input", 1));
        assert.equal(
          pick(payload, "input", 0, "output", 1, "image_url"),
          `data:image/png;base64,${resizedData}`,
        );
        assert.equal(
          restoreMacuseImages(payload, new Map(), model),
          undefined,
          "compacted/omitted entries stay omitted",
        );
        for (const filtered of [
          output.slice(0, 1),
          output.slice(0, 2),
          [{ type: "input_text", text: "redacted" }, ...output.slice(1)],
        ]) {
          assert.equal(
            restoreMacuseImages(
              { input: [{ type, call_id: "call_one", output: filtered }] },
              new Map([["call_one", entry.message]]),
              model,
            ),
            undefined,
          );
        }
        assert.equal(
          restoreMacuseImages(payload, new Map([["call_one", entry.message]]), {
            id: "other-model",
            api,
          }),
          undefined,
        );
        const unchanged = { ...entry, message: { ...entry.message, content: original } };
        assert.equal(
          restoreMacuseImages(payload, new Map([["call_one", unchanged.message]]), model),
          undefined,
        );
      }
    }
  },
);

nodeTest(
  "image hook does no non-target history work and reconciles only target appends across lifecycle and edits",
  mac,
  async () => {
    const f = extensionFixture();
    const rows = Array.from({ length: 43000 }, (_, i) => ({
      id: `e${i}`,
      parentId: i > 0 ? `e${i - 1}` : null,
      type: "custom",
    }));
    rows.push({ ...structuredClone(entry), id: "result", parentId: "e42999" });
    const entries = new Map(rows.map((row) => [row.id, row]));
    let leaf = "result",
      projections = 0,
      reads = 0;
    const sm = {
      getLeafId: () => leaf,
      getEntry: (/** @type {string} */ id) => {
        reads++;
        return entries.get(id);
      },
      buildContextEntries: () => {
        projections++;
        return rows;
      },
    };
    /**
     * @type {{ sessionManager: Record<string, unknown>, model: { id: string, api: string, inputLimits?: { images: { resize: { maxWidth: number } } } } }}
     */
    const ctx = { sessionManager: sm, model: { id: "other", api: "openai-responses" } };
    const payload = { input: [{ type: "function_call_output", call_id: "call_one", output }] };
    const contextHandler = f.handlers.get("context_with_system");
    const requestHandler = f.handlers.get("before_provider_request");
    if (contextHandler === undefined || requestHandler === undefined) {
      assert.fail("missing provider-request handlers");
    }
    const request = async (messages = [entry.message]) => {
      await contextHandler({ messages }, ctx);
      return requestHandler({ payload }, ctx);
    };
    const runNonTargetPass = async () => {
      for (let i = 0; i < 20; i++) {
        assert.equal(await request(), undefined);
      }
    };
    const runRepeatedPass = async () => {
      for (let i = 0; i < 20; i++) {
        assert.ok((await request()) !== undefined);
      }
    };
    const verifyMessageEndRetention = async () => {
      const ended = structuredClone(entry.message);
      ended.toolCallId = "next|fc_next";
      const messageEndHandler = f.handlers.get("message_end");
      if (messageEndHandler === undefined) {
        assert.fail("missing message_end handler");
      }
      await messageEndHandler({ message: ended }, ctx);
      const endedDetails = isRecord(ended.details) ? ended.details : undefined;
      const endedMeta =
        endedDetails !== undefined && isRecord(endedDetails.macuse)
          ? endedDetails.macuse
          : undefined;
      if (endedMeta === undefined) {
        assert.fail("missing ended macuse meta");
      }
      assert.equal(endedMeta.originalContent, undefined);
      assert.deepEqual(
        isUnknownArray(endedMeta.originalImages)
          ? endedMeta.originalImages.map((p) => (isRecord(p) ? p.data : undefined))
          : undefined,
        [originalBytes],
      );
      // The host appends only AFTER message_end; next-request suffix reconciliation
      // must not assume that entry already existed in the event callback.
      const appended = { type: "message", id: "next", parentId: leaf, message: ended };
      rows.push(appended);
      entries.set(appended.id, appended);
      leaf = appended.id;
      await request([ended]);
      assert.equal(reads, 1);
      assert.equal(projections, 1);
    };
    const verifyBranchReseed = async () => {
      ctx.model.inputLimits = { images: { resize: { maxWidth: 100 } } };
      const treeHandler = f.handlers.get("session_tree");
      if (treeHandler === undefined) {
        assert.fail("missing session_tree handler");
      }
      await treeHandler();
      assert.ok((await request()) !== undefined);
      assert.equal(projections, 2, "branch/resume invalidation reseeds the retained window");
    };
    const verifyCollisionRejection = async () => {
      const collision = structuredClone(entry.message);
      const collisionDetails = isRecord(collision.details) ? collision.details : undefined;
      const collisionMeta =
        collisionDetails !== undefined && isRecord(collisionDetails.macuse)
          ? collisionDetails.macuse
          : undefined;
      const collisionContent =
        collisionMeta !== undefined && isUnknownArray(collisionMeta.originalContent)
          ? collisionMeta.originalContent
          : undefined;
      const collisionTarget = collisionContent !== undefined ? collisionContent[1] : undefined;
      if (!isRecord(collisionTarget)) {
        assert.fail("missing collision original");
      }
      collisionTarget.data = "different-original-same-normalized-bytes";
      const repeated = { type: "message", id: "reused-id", parentId: leaf, message: collision };
      rows.push(repeated);
      entries.set(repeated.id, repeated);
      leaf = repeated.id;
      assert.equal(
        await request(),
        undefined,
        "reused wire IDs cannot prove original-image provenance",
      );
    };
    const verifyCompactionRejection = async () => {
      const compacted = { id: "compact", parentId: leaf, type: "compaction" };
      entries.set(compacted.id, compacted);
      leaf = compacted.id;
      rows.splice(0, rows.length, compacted);
      assert.equal(
        await request(),
        undefined,
        "post-handler compaction drafts cannot resurrect images",
      );
      assert.equal(projections, 3);
    };
    await runNonTargetPass();
    assert.equal(projections + reads, 0, "non-target models must not touch history");
    ctx.model.id = "gpt-6-astra";
    assert.equal(
      pick(await request(), "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
    assert.equal(projections, 1);
    await runRepeatedPass();
    assert.equal(projections, 1);
    assert.equal(reads, 0, "unchanged requests are independent of journal size");
    assert.equal(await request([]), undefined, "a filtered output cannot return via the cache");
    const edited = { ...entry.message, content: [text("redacted"), ...normalized.slice(1)] };
    assert.equal(
      await request([edited]),
      undefined,
      "edited content is never the restoration baseline",
    );
    await verifyMessageEndRetention();
    await verifyBranchReseed();
    await verifyCollisionRejection();
    await verifyCompactionRejection();
  },
);

nodeTest(
  "resized originals serialize once while unchanged originals stay solely in normalized content",
  async () => {
    const message = structuredClone(entry.message);
    await retainMacuseOriginals(message);
    const serialized = JSON.stringify(message);
    assert.equal(serialized.split(originalBytes).length - 1, 1);
    assert.equal(serialized.split(smallBytes).length - 1, 1);
    const restored = restoreMacuseImages(
      { input: [{ type: "custom_tool_call_output", call_id: "call_one", output }] },
      new Map([["call_one", message]]),
      { id: "gpt-6-astra", api: "openai-responses" },
    );
    assert.equal(pick(restored, "input", 0, "output", 0, "text"), "Observed");
    assert.equal(
      pick(restored, "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
    assert.equal(
      restoreMacuseImages(
        {
          input: [
            {
              type: "custom_tool_call_output",
              call_id: "call_one",
              output: output.map((p) => Object.assign({}, p, { untrusted: true })),
            },
          ],
        },
        new Map([["call_one", message]]),
        { id: "gpt-6-astra", api: "openai-responses" },
      ),
      undefined,
    );
  },
);

nodeTest(
  "every resized original in one result is verified and retained at its own image index",
  async () => {
    const wideBytes = png(2400, 16),
      tallBytes = png(16, 2600);
    const [wide, tall] = await Promise.all(
      [wideBytes, tallBytes].map((data) => resizeImage(Buffer.from(data, "base64"), "image/png")),
    );
    if (!wide || !tall) {
      assert.fail("resize failed");
    }
    // Pi may re-encode a resized screenshot as JPEG when that is smaller.
    const [shownWide, shownTall] = [wide, tall].map(
      /** @returns {ContentMock} */
      ({ mimeType, data }) => ({ type: "image", mimeType, data }),
    );
    if (!shownWide || !shownTall) {
      assert.fail("missing resized parts");
    }
    /** @type {ToolResultMessage} */
    const message = {
      role: "toolResult",
      toolName: "macuse_observe",
      toolCallId: "call_two|fc_two",
      isError: false,
      timestamp: 456,
      content: [
        text("Observed"),
        shownWide,
        text(formatDimensionNote(wide) ?? ""),
        image(smallBytes),
        shownTall,
        text(formatDimensionNote(tall) ?? ""),
      ],
      details: {
        macuse: {
          originalContent: [
            text("Observed"),
            image(wideBytes),
            image(smallBytes),
            image(tallBytes),
          ],
        },
      },
    };
    await retainMacuseOriginals(message);
    assert.deepEqual(pick(message, "details", "macuse", "originalImages"), [
      { index: 0, ...image(wideBytes) },
      { index: 2, ...image(tallBytes) },
    ]);
    const restored = restoreMacuseImages(
      {
        input: [
          {
            type: "function_call_output",
            call_id: "call_two",
            output: [
              {
                type: "input_text",
                text: `Observed\n${formatDimensionNote(wide) ?? ""}\n${formatDimensionNote(tall) ?? ""}`,
              },
              ...[shownWide, image(smallBytes), shownTall].map(
                /** @returns {OutputMock} */
                (part) => ({
                  type: "input_image",
                  detail: "auto",
                  image_url:
                    part.type === "image" ? `data:${part.mimeType};base64,${part.data}` : "",
                }),
              ),
            ],
          },
        ],
      },
      new Map([["call_two", message]]),
      { id: "gpt-6-astra", api: "openai-responses" },
    );
    assert.deepEqual(
      [0, 1, 2, 3].map((i) =>
        pick(restored, "input", 0, "output", i, i === 0 ? "text" : "image_url"),
      ),
      [
        "Observed",
        ...[wideBytes, smallBytes, tallBytes].map((data) => `data:image/png;base64,${data}`),
      ],
    );
  },
);
for (const toolName of ["macuse_observe", "macuse_act", "macuse_wait"]) {
  nodeTest(`Astra restores a host-resized ${toolName} image`, async () => {
    const message = { ...structuredClone(entry.message), toolName };
    await retainMacuseOriginals(message);
    const restored = restoreMacuseImages(
      { input: [{ type: "function_call_output", call_id: "call_one", output }] },
      new Map([["call_one", message]]),
      { id: "gpt-6-astra", api: "openai-responses" },
    );
    assert.equal(
      pick(restored, "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
  });
}
