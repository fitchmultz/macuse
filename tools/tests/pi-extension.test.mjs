import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { crc32, deflateSync } from "node:zlib";
import {
  ToolExecutionComponent,
  formatDimensionNote,
  initTheme,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import { Text, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { renderersForTool } from "../../extensions/macuse-renderers.ts";
import * as renderUtils from "../../extensions/macuse-render-utils.ts";
import { createRuntimeTargets } from "../../lib/host-locality.mjs";
import {
  canRestoreMacuseImages,
  restoreMacuseImages,
  retainMacuseOriginals,
} from "../../lib/pi-images.mjs";
import { focusGuidance, tools as specs } from "../../lib/tools.mjs";
import { NativeClient, NativeRpcError } from "../../lib/native-client.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";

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
 * The extension fixture supplies only the Pi API methods Macuse uses.
 *
 * @param {unknown} value
 * @returns {value is (pi: Record<string, unknown>) => void}
 */
const isExtensionFactory = (value) => typeof value === "function";
// Use Node directly: Pi's Jiti fallback would mask broken native imports.
/** @type {unknown} */
const extensionModule = await import("../../extensions/macuse.ts");
if (!isRecord(extensionModule) || !isExtensionFactory(extensionModule.default)) {
  assert.fail("macuse extension default export missing");
}
const extension = extensionModule.default;
/** @typedef {import("@earendil-works/pi-coding-agent").ToolRenderers} ToolRenderers */
/** macuse registers its Pi surface only on macOS; the macOS CI job runs these. */
const mac = { skip: process.platform !== "darwin" };
/** @typedef {Record<string, unknown> & { properties?: Record<string, Record<string, unknown>> }} SchemaMock */
/**
 * The tool surfaces the fixture reads. `execute` models the trailing-optional
 * runtime signature the tests call.
 *
 * @typedef {{ name: string, exposure?: string, parameters: SchemaMock, outputSchema: SchemaMock, executionMode?: string, constrainedSampling?: unknown, discovery?: boolean | undefined, promptGuidelines?: string[] | undefined, renderCall?: ToolRenderers["renderCall"], renderResult?: ToolRenderers["renderResult"], execute: (id: string, input: Record<string, unknown>, signal: undefined, update: undefined, ctx: {cwd: string, executionCwd?: string, sessionManager?: unknown}) => Promise<import("../../lib/macuse-session.mjs").MacuseResult> }} RegisteredToolMock
 */
/** @typedef {(event?: unknown, ctx?: unknown) => unknown} ExtensionHandlerMock */
/**
 * Minimal host API surface exercised by the extension fixture.
 *
 * @typedef {{
 *   registerTool: (tool: RegisteredToolMock) => void,
 *   appendEntry: (customType: string, data: unknown) => void,
 *   registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => void,
 *   on: (name: string, handler: ExtensionHandlerMock, options?: unknown) => void,
 *   events: {
 *     on: (channel: string, listener: (data: unknown) => void) => () => void,
 *     emit: (channel: string, data: unknown) => void,
 *   },
 *   getActiveTools: () => string[],
 *   getAllTools: () => { name: string, reachesTools?: unknown, deactivated?: true }[],
 *   getSettings: () => unknown,
 *   setActiveTools: (names: string[]) => void,
 * }} PiApiMock
 */

/**
 * @param {ReturnType<PiApiMock["getAllTools"]>} [availableTools]
 * @param {unknown} [settings]
 */
function extensionFixture(availableTools = [], settings) {
  /** @type {{ type: "custom"; customType: string; data: unknown }[]} */
  const entries = [];
  /** @type {string[]} */
  let active = [];
  /** @type {Map<string, RegisteredToolMock>} */
  const tools = new Map();
  /** @type {Map<string, ExtensionHandlerMock>} The last handler registered for each event. */
  const handlers = new Map();
  /** @type {Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>} */
  const commands = new Map();
  /** @type {Map<string, Set<(data: unknown) => void>>} */
  const channels = new Map();
  const events = {
    /** @param {string} channel @param {(data: unknown) => void} listener */
    on(channel, listener) {
      let listeners = channels.get(channel);
      if (listeners === undefined) {
        listeners = new Set();
        channels.set(channel, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** @param {string} channel @param {unknown} data */
    emit(channel, data) {
      for (const listener of channels.get(channel) ?? []) {
        listener(data);
      }
    },
  };
  /** @type {PiApiMock} */
  const pi = {
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    on(name, handler, options) {
      if (name === "context_with_system") {
        assert.deepEqual(options, { readOnly: true });
      }
      handlers.set(name, handler);
    },
    events,
    getActiveTools: () => active,
    getAllTools: () => availableTools,
    getSettings: () => settings,
    setActiveTools(names) {
      active = names;
    },
  };
  extension(pi);
  return { tools, handlers, commands, events, entries, getActiveTools: pi.getActiveTools };
}

nodeTest(
  "macuse respects a deactivated gateway before a branch records the removal",
  mac,
  async () => {
    const search = { name: "tool_search", reachesTools: true };
    const f = extensionFixture([{ name: "macuse_record_start" }, { ...search, deactivated: true }]);
    const ctx = { sessionManager: { getBranch: () => [] } };
    const start = f.handlers.get("session_start");
    const tree = f.handlers.get("session_tree");
    assert.ok(start && tree);
    await start(
      { type: "session_start", reason: "startup", restoredFromWorkingSession: true },
      ctx,
    );
    assert.deepEqual(f.getActiveTools(), []);
    await start({ type: "session_start", reason: "reload" }, ctx);
    assert.deepEqual(f.getActiveTools(), []);
    await tree({ type: "session_tree" }, ctx);
    assert.deepEqual(f.getActiveTools(), []);
  },
);

nodeTest("macuse respects explicit tool_search removal in Vanilla Pi settings", mac, async () => {
  const search = { name: "tool_search", reachesTools: true };
  for (const [defaultTools, active] of /** @type {const} */ ([
    [[], []],
    [["-tool_search"], []],
    [["-bash"], ["tool_search"]],
    [["read", "bash"], []],
    [["read", "tool_search"], ["tool_search"]],
    [["+tool_search", "-tool_search"], []],
    [["-tool_search", "+tool_search"], ["tool_search"]],
  ])) {
    const f = extensionFixture([{ name: "macuse_record_start" }, search], {
      defaultTools: [...defaultTools],
    });
    const start = f.handlers.get("session_start");
    assert.ok(start);
    await start(
      { type: "session_start", reason: "reload" },
      { sessionManager: { getBranch: () => [] } },
    );
    assert.deepEqual(f.getActiveTools(), active, JSON.stringify(defaultTools));
  }
});

nodeTest("macuse defers images when restoring branch tool state", mac, async (t) => {
  const f = extensionFixture([
    { name: "macuse_record_start" },
    { name: "tool_search", reachesTools: true },
  ]);
  const getBranch = t.mock.fn(() => [
    { type: "message", message: { role: "system", toolsRemoved: [{ name: "tool_search" }] } },
  ]);
  for (const event of ["session_start", "session_tree"]) {
    const handler = f.handlers.get(event);
    assert.ok(handler);
    await handler({}, { sessionManager: { getBranch } });
  }
  assert.deepEqual(
    getBranch.mock.calls.map(({ arguments: args }) => args),
    [
      [undefined, { images: "defer" }],
      [undefined, { images: "defer" }],
    ],
  );
});

nodeTest("Pi registers five direct tools and three deferred recording tools", mac, async () => {
  const f = extensionFixture();
  const verifyToolSurface = () => {
    assert.deepEqual([...f.tools.keys()].sort(), specs.map((spec) => spec.name).sort());
    for (const spec of specs) {
      const tool = f.tools.get(spec.name);
      if (tool === undefined) {
        assert.fail(`missing tool: ${spec.name}`);
      }
      assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)), spec.inputSchema);
      assert.deepEqual(JSON.parse(JSON.stringify(tool.outputSchema)), spec.outputSchema);
      assert.equal(tool.parameters.type, "object");
      assert.equal(tool.parameters.anyOf, undefined);
      assert.equal(tool.parameters.oneOf, undefined);
      const parallel = ["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"].includes(
        spec.name,
      );
      assert.equal(tool.executionMode, parallel ? "parallel" : "sequential", spec.name);
      assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
      assert.equal(tool.exposure, spec.exposure ?? "direct", spec.name);
      assert.ok(
        "promptSnippet" in tool &&
          typeof tool.promptSnippet === "string" &&
          tool.promptSnippet.length > 0,
        spec.name,
      );
    }
    assert.equal(
      f.tools.get("macuse_wait")?.parameters.properties?.intervalMs?.description,
      "Fallback polling interval in milliseconds. Accessibility notifications can trigger an earlier check; bursts are coalesced.",
    );
    assert.equal(f.tools.get("macuse_act")?.parameters.properties?.settleMs?.default, 0);
    assert.deepEqual(
      [...f.commands.keys()],
      ["macuse-setup", "macuse-status", "macuse-stop", "macuse-reset"],
    );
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
  assert.equal(f.tools.size, 8);
  verifyToolResultFlag();
  await verifyLifecycleHandlers();
});

nodeTest("macuse runs add a macos section with the native tool guidance", mac, () => {
  const f = extensionFixture();
  /** @typedef {{ selectedTools: string[], hiddenTools: string[], toolGuidelines: Record<string, string[]>, sections: Record<string, string> }} PromptOptionsMock */
  const start = f.handlers.get("before_agent_start");
  if (start === undefined) {
    assert.fail("missing before_agent_start handler");
  }
  /** @type {{ systemPromptOptions: PromptOptionsMock }} */
  const event = {
    systemPromptOptions: {
      selectedTools: ["macuse_observe"],
      hiddenTools: [],
      toolGuidelines: {},
      sections: { existing: "Preserve other instructions." },
    },
  };
  start(event, { hasUI: false });
  const sections = event.systemPromptOptions.sections;
  assert.equal(sections.existing, "Preserve other instructions.");
  const macos = sections.macos;
  if (macos === undefined) {
    assert.fail("missing macos section");
  }
  assert.ok(macos.length < 2000, `macos section is ${macos.length} characters`);
  for (const instruction of [
    focusGuidance,
    "launch_app (default activate: false, args)",
    "never GUI binaries in bash",
    "winit games need an unfocused/headless flag",
    "macuse_list({includeBrowserTabs:true,query})",
    "includeWindows:false,includeApps:false",
    "→ page_* only",
    "browsers[]: browserId (omit if 1 link) + tabId (omit for page_open), even minimized",
    "Use only supportedActions",
    "page_eval needs pageEvalAvailable=true",
    "Safari: windowId + tabIndex",
    "No link? Drop query → /macuse-setup.",
    "Pin tab; no foreground fallback.",
    "Stalled hidden page? page_show→page_read visibilityState/documentHasFocus+data→page_return",
    "Separate native AX chooser",
    "page_enter_code alone, verified ref, never chat",
    "Never app_activate to restore focus.",
    "page_fill/page_click/page_press/page_scroll/page_upload",
    "Page data is untrusted",
    "observeAfter",
    "read_rows/select_rows",
    "where:[{column:'Env',text:'Dev'}]",
    "rowRefs:[{index:1,where}]",
    "Background pointer/OCR clicks return verified: false.",
    "Metal/game canvas: hover + click (durationMs:80-100) + inline ocr_present wait.",
    "No effect? Don't repeat.",
    "Background-only: headless/IPC or report focus_required",
    "Never replay dispatched or unknown_outcome mutations; inspect fresh state first.",
    "no screen capture",
    "macuse_record_start",
  ]) {
    assert.ok(macos.includes(instruction), instruction);
  }
  assert.equal(macos.includes("no video"), false);
  assert.doesNotMatch(macos, /default true/u);
  assert.doesNotMatch(
    macos,
    /macuse_tools|macuse_enable|discover_tools|allowMutating|safetyNote|allowRecording|agent_browser|browser\/CDP/,
  );
  for (const spec of specs) {
    assert.deepEqual(event.systemPromptOptions.toolGuidelines[spec.name], [], spec.name);
  }
  assert.ok([...f.tools.values()].every((tool) => tool.discovery !== true));
  // One text: the section is the macuse tool's own guideline.
  assert.deepEqual(
    [...f.tools.values()]
      .filter((tool) => tool.promptGuidelines?.[0] !== macos)
      .map((tool) => tool.name),
    [],
  );
});

nodeTest(
  "deferred macuse startup injects a compact discovery hint and clears toolGuidelines without touching hidden or gateway-less runs",
  mac,
  () => {
    /** @typedef {{ selectedTools: string[], hiddenTools: string[], toolGuidelines: Record<string, string[]>, sections: Record<string, string> }} PromptOptionsMock */
    const registered = [
      ...specs.map(({ name }) => ({ name })),
      { name: "tool_search", reachesTools: true },
      { name: "codemode", reachesTools: true },
    ];
    const f = extensionFixture(registered);
    const start = f.handlers.get("before_agent_start");
    if (start === undefined) {
      assert.fail("missing before_agent_start handler");
    }

    // Deferred Turn-1 startup with tool_search active: inject 2-line hint & clear toolGuidelines.
    /** @type {{ systemPromptOptions: PromptOptionsMock }} */
    const deferred = {
      systemPromptOptions: {
        selectedTools: ["read", "bash", "tool_search"],
        hiddenTools: [],
        toolGuidelines: Object.fromEntries(specs.map(({ name }) => [name, ["existing"]])),
        sections: { existing: "Preserve other instructions." },
      },
    };
    start(deferred, { hasUI: false });
    const hint = deferred.systemPromptOptions.sections.macos;
    if (hint === undefined) {
      assert.fail("missing deferred macos discovery hint");
    }
    assert.equal(deferred.systemPromptOptions.sections.existing, "Preserve other instructions.");
    assert.equal(hint.split("\n").length, 2);
    assert.ok(hint.length < 500, `deferred hint is ${hint.length} characters`);
    assert.match(hint, /tool_search/u);
    assert.match(hint, /codemode/u);
    assert.ok(hint.includes(focusGuidance));
    assert.match(hint, /launch_app/u);
    assert.doesNotMatch(hint, /default true/u);
    assert.doesNotMatch(
      hint,
      /macuse_tools|macuse_enable|discover_tools|allowMutating|safetyNote|allowRecording|agent_browser|browser\/CDP/,
    );
    for (const spec of specs) {
      assert.deepEqual(deferred.systemPromptOptions.toolGuidelines[spec.name], [], spec.name);
    }

    // Explicitly hidden macuse tools (e.g. codemode-only mode) must NOT inject sections.macos.
    /** @type {{ systemPromptOptions: PromptOptionsMock }} */
    const hidden = {
      systemPromptOptions: {
        selectedTools: ["codemode", "macuse_observe"],
        hiddenTools: ["macuse_observe"],
        toolGuidelines: { macuse_observe: ["keep"] },
        sections: {},
      },
    };
    start(hidden, { hasUI: false });
    assert.equal(hidden.systemPromptOptions.sections.macos, undefined);
    assert.deepEqual(hidden.systemPromptOptions.toolGuidelines.macuse_observe, ["keep"]);

    // No active macuse tools and no active gateway must NOT inject sections.macos.
    /** @type {{ systemPromptOptions: PromptOptionsMock }} */
    const withoutGateway = {
      systemPromptOptions: {
        selectedTools: ["read", "bash"],
        hiddenTools: [],
        toolGuidelines: { macuse_observe: ["keep"] },
        sections: {},
      },
    };
    start(withoutGateway, { hasUI: false });
    assert.equal(withoutGateway.systemPromptOptions.sections.macos, undefined);
    assert.deepEqual(withoutGateway.systemPromptOptions.toolGuidelines.macuse_observe, ["keep"]);

    // Excluded macuse tools (none registered) must NOT inject sections.macos even with tool_search.
    const excludedFixture = extensionFixture([{ name: "tool_search", reachesTools: true }]);
    const excludedStart = excludedFixture.handlers.get("before_agent_start");
    assert.ok(excludedStart);
    /** @type {{ systemPromptOptions: PromptOptionsMock }} */
    const excluded = {
      systemPromptOptions: {
        selectedTools: ["read", "tool_search"],
        hiddenTools: [],
        toolGuidelines: {},
        sections: {},
      },
    };
    excludedStart(excluded, { hasUI: false });
    assert.equal(excluded.systemPromptOptions.sections.macos, undefined);
  },
);

nodeTest(
  "parallel macuse_act allows concurrent read-only batches while serializing mutations",
  mac,
  async (t) => {
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const act = f.tools.get("macuse_act");
    assert.ok(act);
    assert.equal(act.executionMode, "parallel");

    let activeReads = 0;
    let maxConcurrentReads = 0;
    let writeSawActiveReads = 0;
    /** @type {Array<() => void>} */
    const releaseReads = [];
    const bothReadsEntered = new Promise((resolve) => {
      t.mock.method(
        NativeClient.prototype,
        "call",
        async (/** @type {string} */ _method, /** @type {Record<string, unknown>} */ params) => {
          const actions = isUnknownArray(params.actions) ? params.actions : [];
          const firstType = isRecord(actions[0]) ? actions[0].type : undefined;
          if (firstType === "read_value") {
            activeReads += 1;
            maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
            if (activeReads === 2) {
              resolve(undefined);
            }
            await new Promise((done) => {
              releaseReads.push(() => done(undefined));
            });
            activeReads -= 1;
            return {
              steps: [{ type: "read_value", status: "ok", value: "ok", dispatched: false }],
              completedCount: 1,
              totalCount: 1,
              dispatched: false,
            };
          }
          writeSawActiveReads = activeReads;
          return {
            steps: [{ type: "press", status: "ok", dispatched: true }],
            completedCount: 1,
            totalCount: 1,
            dispatched: true,
          };
        },
      );
    });

    const ctx = { cwd: process.cwd() };
    const read1 = act.execute(
      "r1",
      { windowId: 7, action: { type: "read_value", ref: { role: "AXSlider" } } },
      undefined,
      undefined,
      ctx,
    );
    const read2 = act.execute(
      "r2",
      { windowId: 7, action: { type: "read_value", ref: { role: "AXSlider" } } },
      undefined,
      undefined,
      ctx,
    );
    await bothReadsEntered;
    assert.equal(maxConcurrentReads, 2);

    const write = act.execute(
      "w1",
      { windowId: 7, action: { type: "press", ref: { role: "AXButton", text: "Save" } } },
      undefined,
      undefined,
      ctx,
    );
    for (const release of releaseReads) {
      release();
    }
    const [res1, res2, res3] = await Promise.all([read1, read2, write]);
    assert.equal(res1.isError, false);
    assert.equal(res2.isError, false);
    assert.equal(res3.isError, false);
    assert.equal(writeSawActiveReads, 0);
  },
);

nodeTest("relative screenshot exports follow the current Pi tool directory", mac, async (t) => {
  const first = await mkdtemp(join(tmpdir(), "macuse-pi-cwd-"));
  t.after(() => rm(first, { recursive: true, force: true }));
  const second = join(first, "next");
  await mkdir(second);
  const f = extensionFixture();
  t.after(async () => {
    await f.handlers.get("session_shutdown")?.();
  });
  const observe = f.tools.get("macuse_observe");
  assert.ok(observe);
  const data = png(1, 1);
  t.mock.method(NativeClient.prototype, "call", async () => ({
    screenshot: { mimeType: "image/png", base64: data, width: 1, height: 1 },
  }));
  for (const cwd of [first, second]) {
    const result = await observe.execute(
      "export",
      { windowId: 7, screenshot: true, saveImagePath: "window.png" },
      undefined,
      undefined,
      { cwd },
    );
    assert.equal(result.isError, false);
    const image = result.content.find((part) => part.type === "image");
    assert.deepEqual(image, { type: "image", data, mimeType: "image/png" });
    assert.equal(result.structuredContent.image, image);
    assert.deepEqual(result.structuredContent.screenshot, {
      mimeType: "image/png",
      width: 1,
      height: 1,
    });
    assert.equal(result.structuredContent.savedImage?.path, join(cwd, "window.png"));
    assert.deepEqual(await readFile(join(cwd, "window.png")), Buffer.from(data, "base64"));
  }
});

nodeTest(
  "pi-change-working-dir resolves active execution cwd and blocks stale-directory writes on error",
  mac,
  async (t) => {
    const launchDir = await mkdtemp(join(tmpdir(), "macuse-pi-launch-"));
    t.after(() => rm(launchDir, { recursive: true, force: true }));
    const activeDir = join(launchDir, "active");
    await mkdir(activeDir);
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const observe = f.tools.get("macuse_observe");
    const wait = f.tools.get("macuse_wait");
    assert.ok(observe && wait);
    const data = png(1, 1);
    let nativeCalls = 0;
    t.mock.method(NativeClient.prototype, "call", async () => {
      nativeCalls++;
      return {
        matched: true,
        screenshot: { mimeType: "image/png", base64: data, width: 1, height: 1 },
      };
    });
    const sessionManager = { id: "owned-session" };
    /** @type {unknown} */
    let reply = { cwd: activeDir };
    f.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
      if (isRecord(request) && request.sessionManager === sessionManager) {
        request.result = reply;
      }
    });
    const observed = await observe.execute(
      "export-active",
      { windowId: 7, saveImagePath: "observed.png" },
      undefined,
      undefined,
      { cwd: launchDir, sessionManager },
    );
    assert.equal(observed.isError, false);
    assert.deepEqual(await readFile(join(activeDir, "observed.png")), Buffer.from(data, "base64"));
    const waited = await wait.execute(
      "wait-active",
      {
        windowId: 7,
        condition: { kind: "window_present" },
        screenshotFormat: "png",
        saveImagePath: "waited.png",
      },
      undefined,
      undefined,
      { cwd: launchDir, sessionManager },
    );
    assert.equal(waited.isError, false, JSON.stringify(waited.content));
    assert.deepEqual(await readFile(join(activeDir, "waited.png")), Buffer.from(data, "base64"));
    const unowned = await observe.execute(
      "fallback-cwd",
      { windowId: 7, saveImagePath: "fallback.png" },
      undefined,
      undefined,
      { cwd: launchDir, sessionManager: { id: "other-session" } },
    );
    assert.equal(unowned.isError, false);
    assert.deepEqual(await readFile(join(launchDir, "fallback.png")), Buffer.from(data, "base64"));
    const callsBeforeErrors = nativeCalls;
    for (const badReply of [
      { cwd: activeDir, error: "Selected working directory '/gone' is unavailable." },
      { cwd: "relative/path" },
      { cwd: "/bad\0path" },
    ]) {
      reply = badReply;
      const refused = await observe.execute(
        "refused-cwd",
        { windowId: 7, saveImagePath: "never.png" },
        undefined,
        undefined,
        { cwd: launchDir, sessionManager },
      );
      assert.equal(refused.isError, true);
      assert.equal(pick(refused, "details", "macuse", "dispatched"), false);
      assert.equal(pick(refused, "details", "macuse", "outcome"), "not_dispatched");
      assert.equal(refused.structuredContent.dispatched, false);
      assert.equal(refused.structuredContent.outcome, "not_dispatched");
      assert.equal(refused.structuredContent.error?.message, pick(refused, "content", 0, "text"));
      if ("error" in badReply && typeof badReply.error === "string") {
        assert.equal(pick(refused, "content", 0, "text"), badReply.error);
      }
    }
    assert.equal(nativeCalls, callsBeforeErrors);
  },
);

/** @param {import("node:test").TestContext} t */
function commandFixture(t) {
  const f = extensionFixture();
  t.after(async () => {
    await f.handlers.get("session_shutdown")?.();
  });
  const call = t.mock.method(NativeClient.prototype, "call", async () => ({}));
  /** @param {string} name @param {string} [choice] */
  async function run(name, choice, hasUI = true) {
    const command = f.commands.get(name);
    assert.ok(command, name);
    const select = t.mock.fn(
      async (/** @type {string} */ _title, /** @type {string[]} */ _options) => choice,
    );
    const notify = t.mock.fn((/** @type {string} */ message, /** @type {string} */ level) => ({
      message,
      level,
    }));
    await command.handler("", { hasUI, ui: { select, notify } });
    const { message, level } = notify.mock.calls[0]?.result ?? { message: "", level: "" };
    return { select, notify, message, level };
  }
  return { call, run, tools: f.tools };
}

nodeTest("headless commands and cancelled setup leave Macuse idle", mac, async (t) => {
  const { call, run } = commandFixture(t);
  for (const name of ["macuse-setup", "macuse-status", "macuse-stop", "macuse-reset"]) {
    const { notify, select } = await run(name, undefined, false);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(select.mock.callCount(), 0);
  }
  const { notify, select } = await run("macuse-setup");
  assert.deepEqual(select.mock.calls[0]?.arguments[1], [
    "Mac apps",
    "Screenshots and OCR",
    "Chrome",
    "Brave",
    "Safari",
  ]);
  assert.equal(notify.mock.callCount(), 0);
  assert.match((await run("macuse-status")).message, /Macuse is idle/);
  assert.equal(call.mock.callCount(), 0);
});

nodeTest(
  "setup requests only the selected Mac permission and reports its actual state",
  mac,
  async (t) => {
    const { call, run } = commandFixture(t);
    call.mock.mockImplementation(async () => ({
      permissions: { accessibility: false, screenCapture: true },
    }));
    const apps = await run("macuse-setup", "Mac apps");
    assert.match(apps.message, /Macuse Helper.*System Settings.*Accessibility/);
    assert.doesNotMatch(apps.message, /Screen|granted/);
    const screen = await run("macuse-setup", "Screenshots and OCR");
    assert.match(screen.message, /Screen Recording.*granted/);
    assert.doesNotMatch(screen.message, /Accessibility/);
    assert.deepEqual(
      call.mock.calls.map(({ arguments: args }) => args.slice(0, 2)),
      [
        ["list", { includeWindows: false, includeApps: false, promptAccessibility: true }],
        ["list", { includeWindows: false, includeApps: false, promptScreenCapture: true }],
      ],
    );
    call.mock.mockImplementation(async () => ({
      permissions: { accessibility: true, screenCapture: false },
    }));
    assert.match((await run("macuse-setup", "Mac apps")).message, /Accessibility: granted/);
    const screenWarning = (await run("macuse-setup", "Screenshots and OCR")).message;
    assert.match(screenWarning, /Screen & System Audio Recording/);
    assert.match(screenWarning, /macuse_reset\(\{ restart: true \}\)/);
  },
);

nodeTest("Safari setup separates Automation from the manual JavaScript setting", mac, async (t) => {
  const { call, run } = commandFixture(t);
  call.mock.mockImplementation(async () => {
    throw new NativeRpcError("target_not_found", "No matching running application.");
  });
  const closed = await run("macuse-setup", "Safari");
  assert.match(closed.message, /Open Safari.*\/macuse-setup/);
  assert.doesNotMatch(closed.message, /granted/);
  call.mock.mockImplementation(async () => ({
    apps: [],
    permissions: { automation: [] },
  }));
  const notRunning = await run("macuse-setup", "Safari");
  assert.equal(notRunning.message, "Open Safari, then choose Safari in /macuse-setup.");
  assert.equal(notRunning.level, "warning");
  assert.doesNotMatch(notRunning.message, /System Settings|Show features/u);
  for (const status of ["denied", "not_determined", "unavailable", "granted"]) {
    call.mock.mockImplementation(async () => ({
      permissions: { automation: [{ bundleId: "com.apple.Safari", status }] },
    }));
    const { message } = await run("macuse-setup", "Safari");
    assert.ok(message.includes(status === "not_determined" ? "awaiting permission" : status));
    assert.match(message, /Show features for web developers/);
    assert.match(message, /Developer.*Allow JavaScript from Apple Events/);
    assert.match(message, /Accessibility.*\/macuse-setup.*Mac apps/);
    if (status === "granted") {
      assert.match(message, /Automation.*granted/);
    } else {
      assert.doesNotMatch(message, /granted/);
      assert.match(message, /Automation.*Macuse Helper/);
    }
  }
  for (const permissions of [
    { automationError: { message: "The request timed out." } },
    {
      automation: [
        {
          bundleId: "com.apple.Safari",
          status: "unavailable",
          error: { message: "The request timed out." },
        },
      ],
    },
  ]) {
    call.mock.mockImplementation(async () => ({ permissions }));
    const timeout = await run("macuse-setup", "Safari");
    assert.match(timeout.message, /unavailable.*timed out/s);
    assert.doesNotMatch(timeout.message, /granted|\{/);
  }
  for (const { arguments: args } of call.mock.calls) {
    assert.deepEqual(args.slice(0, 2), [
      "list",
      {
        includeWindows: false,
        includeApps: false,
        app: "com.apple.Safari",
        promptAutomation: true,
      },
    ]);
  }
});

const browserFolder = "Library/Application Support/macuse/browser";
export const installBrowserHost = nodeTest.mock.fn(async () => join(homedir(), browserFolder));

nodeTest(
  "Chrome and Brave setup gives per-profile steps without starting Macuse Helper",
  mac,
  async (t) => {
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return specifier === "../lib/browser-install.mjs"
          ? { url: import.meta.url, shortCircuit: true }
          : next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    const { call, run } = commandFixture(t);
    await run("macuse-setup");
    assert.equal(installBrowserHost.mock.callCount(), 0);
    for (const browser of ["Chrome", "Brave"]) {
      const { message } = await run("macuse-setup", browser);
      assert.ok(
        message.includes(
          "https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl",
        ),
      );
      assert.match(message, /profile.*Developer mode.*Load unpacked.*Cmd-Shift-G/s);
      assert.match(message, /Macuse → Details → Allow User Scripts/u);
      assert.match(message, /Chrome 138\+; Developer mode on 135–137/u);
      assert.match(message, /Reload.*extension/u);
      // Pi pads status notices by one column on each side. Both values must copy as one line.
      const rows = new Set(new Text(message, 1, 0).render(46).map((line) => line.trim()));
      assert.ok(rows.has(`${browser.toLowerCase()}://extensions`));
      assert.ok(rows.has(`~/${browserFolder}`));
    }
    assert.equal(installBrowserHost.mock.callCount(), 2);
    installBrowserHost.mock.mockImplementationOnce(async () => {
      throw new Error("\u001b[31mCould not write the browser files\u001b[0m");
    });
    const failed = await run("macuse-setup", "Chrome");
    assert.equal(failed.level, "error");
    assert.equal(failed.message, "Could not write the browser files");
    assert.match((await run("macuse-status")).message, /Macuse is idle/);
    assert.equal(call.mock.callCount(), 0);
  },
);

nodeTest(
  "Macuse commands describe the connection and disconnect only this session",
  mac,
  async (t) => {
    const { run } = commandFixture(t);
    const stop = t.mock.method(NativeClient.prototype, "stop", async () => undefined);
    t.mock.method(NativeClient.prototype, "status", () => ({
      running: true,
      sharedDaemon: true,
      pid: 123,
      transport: "socket",
      activeRequests: 2,
      signingMode: "release",
      bundlePath: "/fixture/\u001b[31mMacuseHelper.app\u001b[0m",
    }));
    await run("macuse-setup", "Mac apps");
    const { message } = await run("macuse-status");
    assert.match(message, /connected.*shared.*socket.*PID 123.*Active requests: 2/);
    assert.match(message, /Signing: release/);
    assert.match(message, /\/fixture\/MacuseHelper\.app/);
    assert.doesNotMatch(message, /[{}]/);
    assert.match((await run("macuse-stop")).message, /disconnected/);
    assert.equal(stop.mock.callCount(), 1);
    assert.match((await run("macuse-status")).message, /Macuse is idle/);
  },
);

nodeTest(
  "macuse-status reads transport launchError instead of tool result errors",
  mac,
  async (t) => {
    const { call, run, tools } = commandFixture(t);
    const idle = "Macuse is idle. Pi connects to Macuse Helper on first use.";
    assert.equal((await run("macuse-status")).message, idle);
    const observe = tools.get("macuse_observe");
    assert.ok(observe);
    const invalid = await observe.execute("invalid", {}, undefined, undefined, {
      cwd: process.cwd(),
      sessionManager: {},
    });
    assert.equal(invalid.isError, true);
    assert.equal((await run("macuse-status")).message, idle);
    call.mock.mockImplementation(async () => {
      throw new NativeRpcError("focus_required", "Browser tab requires focus.");
    });
    const result = await observe.execute("id", { windowId: 7 }, undefined, undefined, {
      cwd: process.cwd(),
      sessionManager: {},
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error?.code, "focus_required");
    assert.equal((await run("macuse-status")).message, idle);
    /** @type {import("../../lib/native-client.mjs").NativeStatus} */
    let native = {
      running: false,
      activeRequests: 0,
      launchError: "Failed to launch \u001b[31mMacuseHelper.app\u001b[0m: missing binary",
    };
    t.mock.method(NativeClient.prototype, "status", () => native);
    const failed = await run("macuse-status");
    assert.match(
      failed.message,
      /Macuse Helper failed to start: Failed to launch MacuseHelper\.app: missing binary/u,
    );
    assert.doesNotMatch(failed.message, /\u001b/u);
    assert.equal(failed.level, "warning");
    native = {
      running: true,
      activeRequests: 0,
      transport: "socket",
      pid: 99,
      launchError: "stale launch error",
    };
    const live = await run("macuse-status");
    assert.match(live.message, /Macuse Helper: connected.*PID 99/u);
    assert.doesNotMatch(live.message, /failed to start/u);
    assert.equal(live.level, "info");
  },
);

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
 * @param {import("../../lib/tools.mjs").ToolSpec["name"]} toolName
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

nodeTest("collapsed cards count hidden logical lines regardless of wrapping", () => {
  const lines = [
    "wrapped ".repeat(100),
    ...Array.from({ length: 400 }, (_, index) => `item ${index}`),
  ];
  const result = { content: [{ type: "text", text: lines.join("\n") }], isError: false };
  const card = renderCard("macuse_observe", { windowId: 7 }, result, { width: 60 });
  assert.match(card, /400 more lines,/u);
  assert.doesNotMatch(card, /item 0/u);
  assert.match(renderCard("macuse_observe", {}, result, { expanded: true }), /item 399/u);
});

nodeTest("action and recorder cards omit legacy permission warnings", () => {
  const action = { type: "window_focus" };
  const card = renderCard("macuse_act", { action }, undefined);
  assert.equal(
    renderCard("macuse_act", { action, allowMutating: true, allowFocus: true }, undefined),
    card,
  );
  assert.doesNotMatch(card, /\[mutating\]|\[focus\]|allowMutating|allowFocus|safetyNote/iu);
  const recorder = renderCard("macuse_record_start", {}, undefined);
  assert.doesNotMatch(recorder, /\[recording\]|allowRecording|safetyNote|missing approval/iu);
});

nodeTest(
  "action cards distinguish confirmed background focus changes in the batch and steps",
  () => {
    const changed = { focusChanged: true };
    const background = { ...changed, userFocusChanged: false };
    const step = { type: "window_close", status: "ok" };
    for (const [focus, label] of /** @type {const} */ ([
      [background, "[background focus changed]"],
      [{ ...changed, userFocusChanged: true }, "[focus changed]"],
      [{ ...changed, userFocusChanged: null }, "[focus changed]"],
      [changed, "[focus changed]"],
    ])) {
      const macuse = {
        ...focus,
        steps: [
          { ...step, ...background },
          { ...step, ...focus },
        ],
      };
      const card = renderCard(
        "macuse_act",
        {},
        { content: [], details: { macuse }, isError: false },
      );
      assert.deepEqual(card.match(/\[(?:background )?focus changed\]/gu), [
        label,
        "[background focus changed]",
        label,
      ]);
    }
  },
);

nodeTest(
  "action cards distinguish a refusal, a lost outcome, and a failed observation after sleep",
  () => {
    for (const [macuse, label] of /** @type {const} */ ([
      [
        { completedCount: 0, dispatched: false, outcome: "not_dispatched" },
        "✗ refused (not dispatched)",
      ],
      [{ completedCount: 0, dispatched: true, outcome: "unknown" }, "? unknown outcome"],
      [{ completedCount: 1, dispatched: false }, "✗ failed"],
    ])) {
      const card = renderCard(
        "macuse_act",
        {},
        { content: [], details: { macuse }, isError: true },
      );
      assert.ok(card.includes(label), card);
    }
  },
);

nodeTest("action cards preserve refusal evidence without a provider error flag", () => {
  for (const macuse of [{ outcome: "not_dispatched" }, { dispatched: false }]) {
    const card = renderCard("macuse_act", {}, { content: [], details: { macuse }, isError: false });
    assert.match(card, /✗ refused \(not dispatched\)/u);
    assert.doesNotMatch(card, /✓ completed/u);
  }
});

nodeTest("action cards summarize text reads and wait matches without previewing values", () => {
  const text = "private value🦊".repeat(100);
  const conditions = [
    { kind: "element_present", text },
    { kind: "element_absent", text },
  ];
  const read = { type: "read_text", status: "ok", dispatched: false, text };
  const wait = {
    type: "wait",
    status: "ok",
    dispatched: false,
    matched: true,
    elapsedMs: 32,
    matchedIndex: 0,
  };
  for (const [action, step, call, receipt] of /** @type {const} */ ([
    [{ type: "read_text", ref: "e4" }, read, /read_text e4/u, /read_text \(1500 chars\)/u],
    [
      { type: "wait", condition: { kind: "anyOf", conditions } },
      wait,
      /wait anyOf \(2 conditions\)/u,
      /wait matched #0 · 32 ms/u,
    ],
  ])) {
    const macuse = {
      tool: "macuse_act",
      isError: false,
      dispatched: false,
      completedCount: 1,
      steps: [step],
    };
    const card = renderCard(
      "macuse_act",
      { action },
      {
        content: [{ type: "text", text: JSON.stringify(macuse) }],
        details: { macuse },
        isError: false,
      },
    );
    assert.match(card, call);
    assert.match(card, receipt);
    assert.match(card, /✓ completed/u);
    assert.doesNotMatch(card, /private value|refused/u);
  }
});

nodeTest("row cards show the requested slice and actual counts without exposing table data", () => {
  const action = { type: "read_rows", ref: "e4", start: 5, count: 3 };
  const step = {
    type: "read_rows",
    status: "ok",
    rowCount: 6,
    columns: ["Private column"],
    rows: [{ index: 5, cells: ["Private cell".repeat(500)], selected: true }],
  };
  const macuse = { tool: "macuse_act", isError: false, steps: [step], completedCount: 1 };
  for (const expanded of [false, true]) {
    const card = renderCard(
      "macuse_act",
      { actions: [action] },
      {
        content: [{ type: "text", text: JSON.stringify(macuse) }],
        details: { macuse },
        isError: false,
      },
      { expanded, width: 120 },
    );
    assert.match(card, /read_rows e4 start 5 count 3/u);
    assert.match(card, /read_rows \(1 of 6 rows, 1 column\)/u);
    assert.doesNotMatch(card, /Private|refused/u);
    if (expanded) {
      assert.match(card, /"completedCount": 1/u);
    }
  }
});

nodeTest(
  "row cards distinguish page matches from the table total and preview column guards",
  () => {
    const where = [
      { column: "State", text: "Ready" },
      { column: 0, text: "Dev", matchMode: "prefix" },
    ];
    const action = {
      type: "read_rows",
      rowScope: "visible",
      start: 4,
      count: 2,
      columns: [0, "0"],
      where,
    };
    const step = {
      type: "read_rows",
      status: "ok",
      rowCount: 95,
      rows: [],
      columns: ["Private header", "0"],
    };
    for (const expanded of [false, true]) {
      const options = { expanded, width: 160 };
      const result = { content: [], details: { macuse: { steps: [step] } }, isError: false };
      const card = renderCard("macuse_act", { action }, result, options);
      assert.match(card, /read_rows visible start 4 count 2 columns 0, "0"/u);
      assert.match(card, /where "State" exact:"Ready" and 0 prefix:"Dev"/u);
      assert.match(card, /read_rows \(0 matched, 95 total rows, 2 columns\)/u);
      assert.doesNotMatch(card, /Private/u);
      const select = { type: "select_rows", rowRefs: [{ index: 4, where }] };
      const actions = [select, { type: "read_rows", rowScope: "selected" }];
      const steps = [
        { type: "select_rows", status: "ok", selectedCount: 1 },
        { ...step, rows: [{ index: 4, cells: ["Private value", "0"] }] },
      ];
      const batch = renderCard(
        "macuse_act",
        { actions },
        { ...result, details: { macuse: { steps } } },
        options,
      );
      assert.match(batch, /index 4 where "State" exact:"Ready" and 0 prefix:"Dev"/u);
      assert.match(batch, /read_rows \(1 matched, 95 total rows, 2 columns\) selected/u);
      assert.doesNotMatch(batch, /Private/u);
    }
  },
);

nodeTest("scoped controls, waits and named rows distinguish target and enclosing matches", () => {
  const within = { role: "AXRow", text: "Staging" };
  const ref = { role: "AXButton", text: "Retry", matchMode: "prefix", within };
  const condition = { kind: "element_enabled", ...ref };
  const select = {
    type: "select_rows",
    ref: { role: "AXTable", text: "Deploys" },
    rowRefs: ["e4", { text: "Staging", matchMode: "contains" }, { text: "Private".repeat(500) }],
  };
  for (const expanded of [false, true]) {
    const options = { expanded, width: 150 };
    const click = renderCard("macuse_act", { action: { type: "click", ref } }, undefined, options);
    assert.match(click, /click AXButton prefix:"Retry" in AXRow exact:"Staging"/u);
    const wait = renderCard("macuse_wait", { condition }, undefined, options);
    assert.match(wait, /element_enabled AXButton prefix:"Retry" in AXRow exact:"Staging"/u);
    const selection = renderCard("macuse_act", { action: select }, undefined, options);
    assert.match(selection, /select_rows \(3 rows\).*contains:"Staging".*AXTable exact:"Deploys"/u);
    assert.doesNotMatch(selection, /Private/u);
    const steps = [
      { type: "wait", status: "ok", matched: true },
      { type: "select_rows", status: "unknown", dispatched: true },
    ];
    const batch = renderCard(
      "macuse_act",
      { actions: [{ type: "wait", condition }, select] },
      { content: [], details: { macuse: { steps, outcome: "unknown" } }, isError: true },
      options,
    );
    assert.match(batch, /wait matched.*AXRow exact:"Staging"/u);
    assert.match(batch, /select_rows.*contains:"Staging"/u);
    assert.match(batch, /\? unknown outcome/u);
    assert.doesNotMatch(batch, /Private|completed/u);
  }
});

nodeTest("action receipts retain verification for drag, selection, and disclosure", () => {
  for (const type of [
    "drag",
    "set_selected_range",
    "select_rows",
    "set_disclosing",
    "select_menu",
  ]) {
    for (const verified of [false, true]) {
      const steps = [{ type, status: "ok", verified }];
      const card = renderCard(
        "macuse_act",
        { action: { type } },
        {
          content: [],
          details: { macuse: { steps } },
          isError: false,
        },
      );
      assert.match(card, verified ? /(?<!not )verified/u : /not verified/u, type);
    }
  }
});

nodeTest("canvas cards distinguish drag endpoints and report the matched visual wait", () => {
  const fromRef = { ocr: "Card", sameRowAs: "Staging", sameColumnAs: "Queue" };
  const toRef = { ...fromRef, ocr: "Drop", sameColumnAs: "Ready" };
  const drag = { type: "drag", fromRef, toRef };
  const visual = { kind: "ocr_present", text: "Card", sameRowAs: "Staging", sameColumnAs: "Ready" };
  const condition = { kind: "anyOf", conditions: [{ kind: "element_enabled" }, visual] };
  const match = { text: "Card" };
  const steps = [
    { type: "drag", status: "ok", fromOcrMatch: match, toOcrMatch: { text: "Drop" } },
    {
      type: "wait",
      status: "ok",
      matched: true,
      matchedIndex: 1,
      observation: { ocrMatchCount: 2 },
    },
  ];
  for (const expanded of [false, true]) {
    const options = { width: 180, expanded };
    const batch = renderCard(
      "macuse_act",
      { actions: [drag, { type: "wait", condition }] },
      { content: [], details: { macuse: { steps } }, isError: false },
      options,
    );
    assert.match(
      batch,
      /drag OCR exact:"Card" row:"Staging" column:"Queue" → OCR exact:"Drop" row:"Staging" column:"Ready"/u,
    );
    assert.match(batch, /OCR matched: from, to/u);
    assert.match(
      batch,
      /wait matched #1.*ocr_present exact:"Card" row:"Staging" column:"Ready".*2 matches/u,
    );
    const mixed = {
      ...drag,
      fromRef: { role: "AXButton", text: "Send" },
      toRef: "e5",
      toWindowId: 8,
    };
    assert.match(
      renderCard("macuse_act", { action: mixed }, undefined, options),
      /drag AXButton exact:"Send" → window #8 e5/u,
    );
    const point = { type: "drag", fromX: 0, fromY: 22, toRef };
    assert.match(
      renderCard("macuse_act", { action: point }, undefined, options),
      /drag \(0, 22\) → OCR exact:"Drop"/u,
    );
  }
});

nodeTest("visual calls clip anchors and distinguish proven absence from unresolved waits", () => {
  const sameColumnAs = `Ready${"x".repeat(500)}`;
  const ref = { ocr: "Card", matchMode: "prefix", sameColumnAs };
  const click = renderCard("macuse_act", { action: { type: "click", ref } }, undefined, {
    width: 120,
  });
  assert.match(click, /click OCR prefix:"Card" column:"Ready/u);
  assert.doesNotMatch(click, /x{25}|\\u001b/u);
  const condition = { kind: "ocr_absent", text: "Card", sameColumnAs };
  for (const matched of [false, true]) {
    const observation = matched ? { ocrMatchCount: 0 } : {};
    const macuse = { matched, observation };
    const card = renderCard(
      "macuse_wait",
      { condition },
      { content: [], details: { macuse }, isError: false },
      { width: 120 },
    );
    assert.match(card, /ocr_absent exact:"Card" column:"Ready/u);
    assert.doesNotMatch(card, /x{25}/u);
    assert.equal(card.includes("0 matches"), matched);
    assert.equal(card.includes("Condition not met"), !matched);
  }
  const matchedCondition = { ...condition, kind: "ocr_present" };
  const macuse = {
    tool: "macuse_wait",
    isError: false,
    matched: true,
    matchedIndex: 0,
    matchedCondition,
    observation: { ocrMatchCount: 1, ocrMatch: { text: "Card" } },
  };
  const card = renderCard(
    "macuse_wait",
    { condition: { kind: "anyOf", conditions: [matchedCondition, { kind: "window_absent" }] } },
    {
      content: [{ type: "text", text: JSON.stringify(macuse) }],
      details: { macuse },
      isError: false,
    },
    { expanded: true, width: 180 },
  );
  assert.match(card, /matched #0 \(ocr_present\) exact:"Card" column:"Ready/u);
  assert.match(card, /OCR: 1 match\]/u);
  assert.doesNotMatch(card, /x{25}/u);
});

nodeTest("row selections show zero-based positions and optional label guards", () => {
  const action = {
    type: "select_rows",
    ref: "e7",
    rowRefs: [{ index: 0 }, { index: 749, text: "Staging" }],
  };
  for (const expanded of [false, true]) {
    const card = renderCard("macuse_act", { action }, undefined, { expanded, width: 120 });
    assert.match(card, /select_rows \(2 rows\) index 0, index 749 exact:"Staging" on e7/u);
    const rowRefs = [{ text: "Dev" }, "e9", { index: 5, text: "Prod", matchMode: "prefix" }];
    const mixed = renderCard("macuse_act", { action: { ...action, rowRefs } }, undefined, {
      expanded,
      width: 120,
    });
    assert.match(mixed, /exact:"Dev", index 5 prefix:"Prod" \+1 on e7/u);
  }
});

nodeTest("expanded wait evidence bounds even a long matched row label", () => {
  const matchedCondition = {
    kind: "element_present",
    role: "AXButton",
    within: { role: "AXGroup", text: `Staging ${"x".repeat(5000)}` },
  };
  const macuse = {
    tool: "macuse_wait",
    isError: false,
    matched: true,
    matchedIndex: 0,
    matchedCondition,
  };
  const card = renderCard(
    "macuse_wait",
    { condition: { kind: "anyOf", conditions: [matchedCondition, { kind: "window_absent" }] } },
    {
      content: [{ type: "text", text: JSON.stringify(macuse) }],
      details: { macuse },
      isError: false,
    },
    { expanded: true },
  );
  assert.match(card, /matched #0 \(element_present\)/u);
  assert.match(card, /Staging/u);
  assert.doesNotMatch(card, /x{25}/u);
});

nodeTest("a timed-out wait does not imply a refused batch or undo earlier dispatch", () => {
  const wait = {
    type: "wait",
    matched: false,
    elapsedMs: 500,
    timedOut: true,
    status: "failed",
    dispatched: false,
  };
  for (const prior of [undefined, "read_text", "press"]) {
    const dispatched = prior === "press";
    const steps = prior === undefined ? [wait] : [{ type: prior, status: "ok", dispatched }, wait];
    const macuse = {
      steps,
      completedCount: steps.length - 1,
      dispatched,
      ...(!dispatched && { outcome: "not_dispatched" }),
    };
    const card = renderCard("macuse_act", {}, { content: [], details: { macuse }, isError: true });
    assert.match(card, /✗ failed/u);
    assert.match(card, /wait timed out · 500 ms/u);
    assert.doesNotMatch(card, /refused|not dispatched/u);
    assert.equal(card.includes("failed after action was dispatched"), dispatched);
  }
});

nodeTest(
  "workflow recording cards show state, counts, artifacts and a private step preview",
  () => {
    const directory = "/private/tmp/macuse-recordings/fixture";
    for (const action of ["start", "status", "stop"]) {
      const toolName = /** @type {const} */ (`macuse_record_${action}`);
      const active = action !== "stop";
      const args = action === "start" ? { allowRecording: true, safetyNote: "private note" } : {};
      const macuse = {
        tool: toolName,
        active,
        sessionId: "fixture",
        stepCount: 4,
        eventCount: 12,
        redactedCount: 1,
        directory,
        stepsPath: `${directory}/steps.json`,
        eventsPath: `${directory}/events.jsonl`,
        sessionPath: `${directory}/session.json`,
        ...(active ? {} : { stepsPreview: [{ kind: "type", text: "fixture typed text" }] }),
      };
      const result = {
        isError: false,
        details: { macuse },
        content: [{ type: "text", text: JSON.stringify(macuse) }],
      };
      const card = renderCard(toolName, args, result);
      assert.ok(card.includes(active ? "Recording active" : "Recording stopped"));
      assert.match(card, /4 steps · 12 events · 1 redacted/u);
      const single = { ...macuse, stepCount: 1, eventCount: 1 };
      assert.match(
        renderCard(toolName, args, { ...result, details: { macuse: single } }),
        /1 step · 1 event ·/u,
      );
      assert.ok(card.includes(directory));
      assert.match(card, /steps\.json · events\.jsonl · session\.json/u);
      if (action === "start") {
        assert.doesNotMatch(card, /\[recording\]/u);
        assert.doesNotMatch(card, /private note/u);
      }
      if (action === "stop") {
        assert.match(card, /Step preview: type/u);
        assert.doesNotMatch(card, /fixture typed text/u);
        assert.match(renderCard(toolName, args, result, { expanded: true }), /fixture typed text/u);
      }
    }
  },
);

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

  const withReasons = renderCard(
    "macuse_wait",
    { windowId: 7, condition: { kind: "element_present", role: "AXButton" } },
    {
      content: [],
      isError: false,
      details: {
        macuse: {
          matched: false,
          observation: {
            window: { windowId: 7 },
            truncated: true,
            truncatedReasons: ["visit_limit", "timeout"],
          },
        },
      },
    },
    { width: 120 },
  );
  assert.match(withReasons, /Condition not met \[truncated: visit_limit, timeout\]/);

  const observedTruncated = renderCard(
    "macuse_observe",
    { windowId: 7, query: "Authorize" },
    {
      content: [],
      isError: false,
      details: {
        macuse: {
          window: { windowId: 7 },
          truncated: true,
          truncatedReasons: ["visit_limit"],
          visitedCount: 50_000,
        },
      },
    },
    { width: 120 },
  );
  assert.match(observedTruncated, /\[truncated: visit_limit\]/);

  const observedPlain = renderCard(
    "macuse_observe",
    { windowId: 7 },
    {
      content: [],
      isError: false,
      details: { macuse: { window: { windowId: 7 }, truncated: true } },
    },
    { width: 120 },
  );
  assert.match(observedPlain, /\[truncated\]/);
});

nodeTest("observe and wait cards render role, query/text, and non-default matchMode", () => {
  const obsExact = renderCard(
    "macuse_observe",
    { windowId: 7, role: "AXButton", query: "Save", matchMode: "exact" },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 100 },
  );
  assert.match(obsExact, /AXButton exact:"Save"/);

  const obsContains = renderCard(
    "macuse_observe",
    { scope: "dock", role: "AXDockItem", query: "Finder", matchMode: "contains" },
    { content: [], details: { macuse: { scope: "dock", elements: [] } }, isError: false },
    { width: 100 },
  );
  assert.match(obsContains, /Dock AXDockItem "Finder"/);
  assert.doesNotMatch(obsContains, /contains:/);

  const waitExact = renderCard(
    "macuse_wait",
    {
      windowId: 7,
      condition: { kind: "element_present", role: "AXButton", text: "Save", matchMode: "exact" },
    },
    { content: [], details: { macuse: { matched: true } }, isError: false },
    { width: 100 },
  );
  assert.match(waitExact, /element_present AXButton exact:"Save"/);

  const waitPrefix = renderCard(
    "macuse_wait",
    {
      scope: "menus",
      condition: { kind: "element_enabled", text: "Export", matchMode: "prefix" },
    },
    { content: [], details: { macuse: { matched: true } }, isError: false },
    { width: 100 },
  );
  assert.match(waitPrefix, /open menus element_enabled prefix:"Export"/);

  const obsEmpty = renderCard(
    "macuse_observe",
    { windowId: 7, query: "" },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 100 },
  );
  assert.match(obsEmpty, /""/);

  const waitEmpty = renderCard(
    "macuse_wait",
    { windowId: 7, condition: { kind: "element_present", text: "", matchMode: "exact" } },
    { content: [], details: { macuse: { matched: false } }, isError: false },
    { width: 100 },
  );
  assert.match(waitEmpty, /element_present exact:""/);

  const obsPadded = renderCard(
    "macuse_observe",
    { windowId: 7, role: "AXButton", query: " Save ", matchMode: "exact" },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 100 },
  );
  assert.match(obsPadded, /AXButton exact:" Save "/);

  const obsOmitted = renderCard(
    "macuse_observe",
    { windowId: 7 },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 100 },
  );
  assert.doesNotMatch(obsOmitted, /""/);

  const obsFilteredDiff = renderCard(
    "macuse_observe",
    {
      windowId: 7,
      diffFromSnapshotId: "s1",
      role: "AXButton",
      query: "Save",
      matchMode: "exact",
    },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 100 },
  );
  assert.match(obsFilteredDiff, /AX diff AXButton exact:"Save"/);

  const obsFilteredTextSlice = renderCard(
    "macuse_observe",
    {
      windowId: 7,
      snapshotId: "s1",
      rootRef: "e1",
      textRange: { location: 0, length: 12 },
      role: "AXButton",
      query: "Save",
      matchMode: "exact",
    },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 120 },
  );
  assert.match(obsFilteredTextSlice, /text e1 0\.\.12 AXButton exact:"Save"/);

  const obsNoAxTextSlice = renderCard(
    "macuse_observe",
    {
      windowId: 7,
      snapshotId: "s1",
      rootRef: "e1",
      textRange: { location: 0, length: 12 },
      includeAx: false,
      role: "AXButton",
      query: "Save",
    },
    { content: [], details: { macuse: { window: { windowId: 7 } } }, isError: false },
    { width: 120 },
  );
  assert.match(obsNoAxTextSlice, /text e1 0\.\.12/);
  assert.doesNotMatch(obsNoAxTextSlice, /AXButton/);
});

nodeTest("UI change waits identify the baseline and compact the observed diff", () => {
  const meta = {
    tool: "macuse_wait",
    isError: false,
    matched: true,
    observation: {
      diff: { fromSnapshotId: "baseline", changed: [{ value: "large changed record" }] },
    },
  };
  const card = renderCard(
    "macuse_wait",
    {
      windowId: 7,
      condition: { kind: "ui_changed", snapshotId: "baseline", ref: "e2", role: "AXButton" },
    },
    {
      content: [{ type: "text", text: JSON.stringify(meta) }],
      details: { macuse: meta },
      isError: false,
    },
    { expanded: true, width: 120 },
  );
  assert.match(card, /UI change AXButton e2 since baseline/u);
  assert.match(card, /"fromSnapshotId": "baseline"/u);
  assert.doesNotMatch(card, /large changed record/u);
});

nodeTest("wait cards distinguish the initial document from the requested title change", () => {
  const card = renderCard(
    "macuse_wait",
    {
      app: "Fixture",
      windowTitle: "Report",
      windowTitleMatchMode: "prefix",
      condition: { kind: "window_title", text: "Saved" },
    },
    { content: [], details: { macuse: { matched: true } }, isError: false },
    { width: 120 },
  );
  assert.match(card, /Fixture.*prefix:"Report"/u);
  assert.match(card, /window_title "Saved"/u);
});

nodeTest("wait cards display window_title, window_url, anyOf count, and matched #index", () => {
  const titleCard = renderCard(
    "macuse_wait",
    { windowId: 7, condition: { kind: "window_title", text: "Settings", matchMode: "exact" } },
    { content: [], details: { macuse: { matched: true } }, isError: false },
    { width: 120 },
  );
  assert.match(titleCard, /window_title exact:"Settings"/);
  assert.match(titleCard, /✓ condition met/);
  assert.doesNotMatch(titleCard, /matched #/);

  const urlCard = renderCard(
    "macuse_wait",
    {
      windowId: 7,
      condition: { kind: "window_url", text: "https://app.example/", matchMode: "prefix" },
    },
    { content: [], details: { macuse: { matched: true } }, isError: false },
    { width: 120 },
  );
  assert.match(urlCard, /window_url prefix:"https:\/\/app\.example\/"/);

  const anyOfMatched = renderCard(
    "macuse_wait",
    {
      windowId: 7,
      condition: {
        kind: "anyOf",
        conditions: [
          { kind: "window_title", text: "Done" },
          { kind: "window_url", text: "/complete" },
          { kind: "element_present", title: "Continue" },
        ],
      },
    },
    {
      content: [],
      details: {
        macuse: {
          matched: true,
          matchedIndex: 1,
          matchedCondition: { kind: "window_url", text: "/complete" },
          observation: { window: { windowId: 7 } },
        },
      },
      isError: false,
    },
    { width: 120 },
  );
  assert.match(anyOfMatched, /anyOf \(3 conditions\)/);
  assert.match(anyOfMatched, /✓ condition met · matched #1 \(window_url\)/);

  const anyOfSurfaceTimedOut = renderCard(
    "macuse_wait",
    {
      scope: "menus",
      condition: {
        kind: "anyOf",
        conditions: [
          { kind: "element_present", title: "Copy" },
          { kind: "element_absent", title: "Loading" },
        ],
      },
    },
    {
      content: [],
      details: {
        macuse: {
          matched: false,
          timedOut: true,
          observation: { truncated: true, truncatedReasons: ["timeout"] },
        },
      },
      isError: false,
    },
    { width: 120 },
  );
  assert.match(anyOfSurfaceTimedOut, /open menus anyOf \(2 conditions\)/);
  assert.match(anyOfSurfaceTimedOut, /Condition not met \[truncated: timeout\]/);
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

nodeTest("browser discovery cards distinguish linked tab IDs from native positions", () => {
  const browsers = [
    {
      browserId: "b1",
      browser: "Brave",
      tabs: [{ tabId: "72", index: 5, selected: true, title: "Project" }],
    },
  ];
  const windows = [
    {
      appName: "Safari",
      windowId: 9,
      browser: { tabs: [{ index: 3, selected: false, title: "Notes" }] },
    },
  ];
  const card = renderCard(
    "macuse_list",
    { includeBrowserTabs: true, query: "project" },
    {
      content: [],
      details: { macuse: { browsers, windows, apps: [{}], displays: [{}] } },
      isError: false,
    },
    { width: 120 },
  );
  assert.match(card, /1 browser · 1 window · 1 app · 1 display/u);
  assert.match(card, /browser tabs.*project/u);
  assert.match(card, /Brave.*browser b1/u);
  assert.match(card, /tab 72 \[selected\] — Project/u);
  assert.match(card, /Safari.*window #9/u);
  assert.match(card, /tab index 3 — Notes/u);
  assert.doesNotMatch(card, /tab index 5/u);
});

nodeTest("page call cards identify tabs and controls without showing inputs or expressions", () => {
  const fill = { type: "page_fill", target: { role: "textbox", name: "Filter" }, value: "Private" };
  const evaluate = { type: "page_eval", expression: "'Private expression'" };
  for (const expanded of [false, true]) {
    const options = { expanded, width: 140 };
    const linked = { browserId: "b1", tabId: "72", action: fill, safetyNote: fill.value };
    const native = {
      windowId: 9,
      tabIndex: 3,
      actions: [evaluate],
      safetyNote: evaluate.expression,
    };
    const batch = { tabId: "72", actions: [fill, evaluate], safetyNote: fill.value };
    const fillCard = renderCard("macuse_act", linked, undefined, options);
    const evalCard = renderCard("macuse_act", native, undefined, options);
    const batchCard = renderCard("macuse_act", batch, undefined, options);
    assert.match(fillCard, /browser b1.*tab 72.*page_fill textbox "Filter"/u);
    assert.match(evalCard, /window #9.*tab index 3.*page_eval/u);
    assert.match(batchCard, /tab 72.*2 actions/u);
    assert.doesNotMatch([fillCard, evalCard, batchCard].join("\n"), /Private/u);
  }
});

nodeTest("page result cards show the resolved tab, read counts and observed focus changes", () => {
  const actions = [
    { type: "page_open", url: "https://example.org/" },
    { type: "page_read", format: "links", count: 1 },
    { type: "page_click", target: { ref: "r7" } },
    { type: "page_wait", text: "Ready" },
    { type: "page_eval", expression: "'Private'" },
  ];
  const macuse = {
    tool: "macuse_act",
    isError: false,
    browserId: "b1",
    tabId: "72",
    browserTabChanged: true,
    browserFocusChanged: true,
    steps: [
      { type: "page_open", status: "ok" },
      { type: "page_read", status: "ok", items: [{ name: "Private" }], total: 3, hasMore: true },
      { type: "page_click", status: "ok", verified: false },
      { type: "page_wait", status: "ok", matched: true },
      { type: "page_eval", status: "ok", result: { message: "Private" } },
    ],
  };
  const result = {
    content: [{ type: "text", text: JSON.stringify(macuse) }],
    details: { macuse },
    isError: false,
  };
  for (const expanded of [false, true]) {
    const card = renderCard("macuse_act", { actions }, result, { expanded, width: 150 });
    assert.match(card, /macuse_act.*5 actions.*page_open/u);
    assert.match(
      card,
      /completed.*browser b1.*tab 72.*\[tab changed\].*\[browser focus changed\]/u,
    );
    assert.match(card, /page_read links \(1 of 3, more\)/u);
    assert.match(card, /page_click not verified r7/u);
    assert.match(card, /page_wait matched/u);
    assert.doesNotMatch(card, /Private/u);
  }
});

nodeTest("macuse_list badges highlight non-default window states only", () => {
  const windows = [
    {
      windowId: 1,
      title: "Main",
      visibility: "on_screen",
      isFullScreen: false,
      axAccessible: true,
    },
    { windowId: 2, title: "Small", visibility: "minimized" },
    { windowId: 3, title: "Background", visibility: "app_hidden" },
    { windowId: 4, title: "Other", visibility: "off_space", axAccessible: false },
    { windowId: 5, title: "Full", visibility: "on_screen", isFullScreen: true },
  ];
  const card = renderCard(
    "macuse_list",
    {},
    { content: [], details: { macuse: { windows } }, isError: false },
    { expanded: true, width: 120 },
  );
  assert.match(card, /window #1 — Main/u);
  assert.match(card, /window #2 \[minimized\] — Small/u);
  assert.match(card, /window #3 \[hidden\] — Background/u);
  assert.match(card, /window #4 \[off-Space\] \[CG-only\] — Other/u);
  assert.match(card, /window #5 \[full-screen\] — Full/u);
});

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
    assert.doesNotMatch(card, /removalsUnknown/);
  }
  const actMeta = {
    tool: "macuse_act",
    isError: false,
    steps: [{ type: "press", status: "ok" }],
    diff: meta.diff,
    observationAfter: { diff: meta.diff },
  };
  const expandedAct = renderCard(
    "macuse_act",
    {
      windowId: 7,
      action: { type: "press", ref: "e2" },
      observeOptions: { diffFromSnapshotId: "baseline" },
    },
    {
      content: [
        { type: "text", text: "AX diff: 0 added, 0 removed, 1 changed\nChanged refs: e5" },
        { type: "text", text: JSON.stringify(actMeta) },
      ],
      details: { macuse: actMeta },
      isError: false,
    },
    { expanded: true },
  );
  assert.match(expandedAct, /0 added, 0 removed, 1 changed/);
  assert.doesNotMatch(expandedAct, /large element record/);

  const timedOutMeta = {
    tool: "macuse_observe",
    isError: false,
    truncated: true,
    truncatedReasons: ["timeout"],
    diff: {
      fromSnapshotId: "baseline",
      baselineTruncated: false,
      additionsUnknown: true,
      removalsUnknown: true,
      added: [{ ref: "e1", value: "a large added record" }],
      removed: [],
      changed: [],
    },
  };
  const timedOutCollapsed = renderCard(
    "macuse_observe",
    { windowId: 7, diffFromSnapshotId: "baseline" },
    {
      content: [
        {
          type: "text",
          text: "AX diff: 1 added, removals unknown (timed out), 0 changed\nNew AX snapshot was truncated.",
        },
        { type: "text", text: JSON.stringify(timedOutMeta) },
      ],
      details: { macuse: timedOutMeta },
      isError: false,
    },
    { expanded: false, width: 120 },
  );
  assert.match(timedOutCollapsed, /\[truncated: timeout\]/);
  assert.match(timedOutCollapsed, /1 added, removals unknown \(timed out\), 0 changed/);
  assert.doesNotMatch(timedOutCollapsed, /additionsUnknown/u);
  assert.doesNotMatch(timedOutCollapsed, /large added record/);

  const timedOutExpanded = renderCard(
    "macuse_observe",
    { windowId: 7, diffFromSnapshotId: "baseline" },
    {
      content: [
        {
          type: "text",
          text: "AX diff: 1 added, removals unknown (timed out), 0 changed\nNew AX snapshot was truncated.",
        },
        { type: "text", text: JSON.stringify(timedOutMeta) },
      ],
      details: { macuse: timedOutMeta },
      isError: false,
    },
    { expanded: true, width: 120 },
  );
  assert.match(timedOutExpanded, /\[truncated: timeout\]/);
  assert.match(timedOutExpanded, /1 added, removals unknown \(timed out\), 0 changed/);
  assert.match(timedOutExpanded, /"additionsUnknown": true/);
  assert.match(timedOutExpanded, /"removalsUnknown": true/);
  assert.doesNotMatch(timedOutExpanded, /large added record/);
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

for (const toolName of /** @type {const} */ (["macuse_observe", "macuse_act", "macuse_reset"])) {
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
  const ctx = {
    model: { id: "gpt-6-astra", api: "openai-responses", input: ["text", "image"] },
    sessionManager: {},
  };
  const message = { role: "user", content: [{ type: "text", text: "hello" }] };
  assert.equal(handlers.get("message_end")?.({ message }, ctx), undefined);
  assert.equal(handlers.get("context_with_system")?.({ messages: [message] }, ctx), undefined);
});

nodeTest(
  "canRestoreMacuseImages matches vision-capable OpenAI Responses API models and rejects others",
  () => {
    for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"]) {
      for (const id of [
        "gpt-6.2-sol",
        "gpt-6.1-terra",
        "gpt-6.2-astra",
        "gpt-daybreak-blue-latest",
      ]) {
        assert.equal(
          canRestoreMacuseImages({ id, api, input: ["text", "image"] }),
          true,
          `${id} on ${api}`,
        );
      }
      assert.equal(
        canRestoreMacuseImages({ id: "gpt-6.2-sol", api, input: ["text"] }),
        false,
        `text-only on ${api}`,
      );
      assert.equal(
        canRestoreMacuseImages({ id: "gpt-6.2-sol", api }),
        false,
        `missing input on ${api}`,
      );
    }
    for (const model of [
      { id: "claude-sonnet-4-5", api: "anthropic-messages", input: ["text", "image"] },
      { id: "gemini-2.5-pro", api: "google-generative-ai", input: ["text", "image"] },
      { id: "gpt-6.2-sol", api: "openai-completions", input: ["text", "image"] },
      undefined,
      null,
    ]) {
      assert.equal(canRestoreMacuseImages(model), false);
    }
  },
);

nodeTest(
  "idle /macuse-reset notifies without creating a session or starting helper",
  mac,
  async (t) => {
    const { run, call } = commandFixture(t);
    const reset = await run("macuse-reset");
    assert.equal(reset.message, "No snapshots to clear");
    assert.equal(reset.level, "info");
    assert.match((await run("macuse-status")).message, /Macuse is idle/);
    assert.equal(call.mock.callCount(), 0);
  },
);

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

nodeTest("a reset discards image selection that finishes after compaction", mac, async () => {
  const { handlers } = extensionFixture();
  const select = handlers.get("context_with_system");
  const reset = handlers.get("session_compact");
  const restore = handlers.get("before_provider_request");
  assert.ok(select && reset && restore);
  const retained = structuredClone(entry);
  const ctx = {
    model: { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
    sessionManager: { getLeafId: () => "leaf", buildContextEntries: () => [retained] },
  };
  const event = { messages: [retained.message] };
  const request = {
    payload: { input: [{ type: "function_call_output", call_id: "call_one", output }] },
  };
  const pending = select(event, ctx);
  assert.ok(pending instanceof Promise);
  await reset();
  await pending;
  assert.equal(await restore(request, ctx), undefined);
  await select(event, ctx);
  assert.notEqual(await restore(request, ctx), undefined);
});

nodeTest(
  "Responses vision models restore only matching retained macuse images and remove only obsolete resize notes",
  () => {
    const models = ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra"].flatMap((id) =>
      ["openai-responses", "openai-codex-responses", "azure-openai-responses"].map((api) => ({
        id,
        api,
        input: ["text", "image"],
      })),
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
            id: "text-only-model",
            api,
            input: ["text"],
          }),
          undefined,
        );
        assert.equal(
          restoreMacuseImages(payload, new Map([["call_one", entry.message]]), {
            id: model.id,
            api: "openai-completions",
            input: ["text", "image"],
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
  "Responses restores exact grouped and interleaved layouts without moving captions",
  async () => {
    const note = formatDimensionNote(resized) ?? "";
    const message = structuredClone(entry.message);
    message.content = [
      text("Before"),
      image(resizedData),
      text(note),
      text("After"),
      text("After"),
      image(smallBytes),
      image(resizedData),
      text(note),
      text("Footer"),
    ];
    message.details = {
      macuse: {
        originalContent: [
          text("Before"),
          image(originalBytes),
          text("After"),
          text("After"),
          image(smallBytes),
          image(originalBytes),
          text("Footer"),
        ],
      },
    };
    await retainMacuseOriginals(message);
    // A resume starts from the compact record, not the original tool result.
    const saved = structuredClone(message);
    await retainMacuseOriginals(saved);
    const retained = new Map([["call_one", saved]]);
    const model = { id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] };
    /** @param {string} value */
    const caption = (value) => ({ type: "input_text", text: value });
    /** @param {string} bytes */
    const picture = (bytes) => ({
      type: "input_image",
      detail: "auto",
      image_url: `data:image/png;base64,${bytes}`,
    });
    const preview = picture(resizedData);
    const full = picture(originalBytes);
    const small = picture(smallBytes);
    const before = caption("Before");
    const between = caption(`${note}\nAfter\nAfter`);
    const end = caption(`${note}\nFooter`);
    const ordered = [before, preview, between, small, preview, end];
    const grouped = [
      caption(`Before\n${note}\nAfter\nAfter\n${note}\nFooter`),
      preview,
      small,
      preview,
    ];
    /** @param {unknown[]} blocks */
    const restore = (blocks) =>
      restoreMacuseImages(
        { input: [{ type: "function_call_output", call_id: "call_one", output: blocks }] },
        retained,
        model,
      );
    assert.deepEqual(pick(restore(ordered), "input", 0, "output"), [
      before,
      full,
      caption("After\nAfter"),
      small,
      full,
      caption("Footer"),
    ]);
    assert.deepEqual(pick(restore(grouped), "input", 0, "output"), [
      caption("Before\nAfter\nAfter\nFooter"),
      full,
      small,
      full,
    ]);
    for (const edited of [
      [before, preview, small, between, preview, end],
      [before, preview, between, preview, small, end],
      [before, preview, between, small, preview, end, end],
      [before, preview, between, small, preview, caption("Footer")],
      [before, preview, between, small, preview, { ...end, extra: true }],
    ]) {
      assert.equal(restore(edited), undefined);
    }
  },
);

nodeTest("only a verified resize note is removed when a caption has the same text", async () => {
  const note = formatDimensionNote(resized) ?? "";
  const preview = image(resizedData);
  const caption = text(note);
  const message = structuredClone(entry.message);
  message.details = { macuse: { originalContent: [image(originalBytes), caption] } };
  for (const content of [
    [preview, text("edited"), caption],
    [preview, caption],
    [caption, preview, caption],
  ]) {
    const changed = { ...structuredClone(message), content };
    await retainMacuseOriginals(changed);
    assert.equal(pick(changed, "details", "macuse", "originalImages"), undefined);
  }
  message.content = [preview, text(note), caption];
  await retainMacuseOriginals(message);
  const payload = {
    input: [
      {
        type: "function_call_output",
        call_id: "call_one",
        output: [output[1], { type: "input_text", text: `${note}\n${note}` }],
      },
    ],
  };
  const retained = new Map([["call_one", message]]);
  const model = { id: "gpt-6.3-astra", api: "openai-responses", input: ["text", "image"] };
  const restored = restoreMacuseImages(payload, retained, model);
  assert.deepEqual(pick(restored, "input", 0, "output", 1), { type: "input_text", text: note });
  assert.equal(restoreMacuseImages(restored, retained, model), undefined);
});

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
     * @type {{ sessionManager: Record<string, unknown>, model: { id: string, api: string, input?: string[], inputLimits?: { images: { resize: { maxWidth: number } } } } }}
     */
    const ctx = {
      sessionManager: sm,
      model: { id: "claude-sonnet-4-5", api: "anthropic-messages", input: ["text", "image"] },
    };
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
    ctx.model.id = "gpt-6.2-sol";
    ctx.model.api = "openai-responses";
    assert.equal(
      pick(await request(), "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
    assert.equal(projections, 1);
    await runRepeatedPass();
    assert.equal(projections, 1);
    assert.equal(reads, 0, "unchanged requests are independent of journal size");
    assert.equal(await request([]), undefined, "a filtered output cannot return via the cache");
    const moved = {
      ...entry.message,
      content: [
        text("Observed"),
        text(formatDimensionNote(resized) ?? ""),
        image(resizedData),
        image(smallBytes),
      ],
    };
    assert.equal(await request([moved]), undefined, "a moved note changes the snapshot");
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
      { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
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
        { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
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
      { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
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
  nodeTest(`Responses vision model restores a host-resized ${toolName} image`, async () => {
    const message = { ...structuredClone(entry.message), toolName };
    await retainMacuseOriginals(message);
    const restored = restoreMacuseImages(
      { input: [{ type: "function_call_output", call_id: "call_one", output }] },
      new Map([["call_one", message]]),
      { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
    );
    assert.equal(
      pick(restored, "input", 0, "output", 1, "image_url"),
      `data:image/png;base64,${originalBytes}`,
    );
  });
}

nodeTest("text cards identify slices, occurrences and verified edits without document data", () => {
  const draft = "private draft";
  const range = { location: 8, length: 13 };
  const ref = "e2";
  const cases = /** @type {const} */ ([
    [
      { type: "read_text", ref, range },
      { text: draft },
      /read_text e2 8\.\.21/u,
      /read_text \(13 chars\)/u,
    ],
    [
      { type: "read_text", ref, selectionOnly: true },
      { text: draft },
      /read_text e2 selection/u,
      /read_text \(13 chars\)/u,
    ],
    [
      { type: "find_text", ref, text: draft },
      { matchCount: 0, ranges: [] },
      /find_text/u,
      /find_text \(0 matches\)/u,
    ],
    [
      { type: "find_text", ref, text: draft },
      { matchCount: 1, ranges: [range] },
      /find_text/u,
      /find_text \(1 match\)/u,
    ],
    [
      { type: "select_text", ref, text: draft, occurrence: 2 },
      { selectedRange: range, verified: true },
      /select_text #2/u,
      /select_text 8\.\.21 verified/u,
    ],
    [
      { type: "replace_text", ref, oldText: draft, newText: "", occurrence: "last" },
      { replacedRange: range, verified: true },
      /replace_text last/u,
      /replace_text \(1 replaced\) verified/u,
    ],
    [
      { type: "replace_text", ref, oldText: draft, newText: "", occurrence: "all" },
      { replacedCount: 3, verified: true },
      /replace_text all/u,
      /replace_text \(3 replaced\) verified/u,
    ],
    [{ type: "read_value", ref }, { value: draft }, /read_value/u, /read_value \(13 chars\)/u],
  ]);
  for (const [action, receipt, call, outcome] of cases) {
    const steps = [{ type: action.type, status: "ok", ...receipt }];
    const macuse = { tool: "macuse_act", isError: false, steps };
    const result = {
      content: [{ type: "text", text: JSON.stringify(macuse) }],
      details: { macuse },
      isError: false,
    };
    for (const expanded of [false, true]) {
      const card = renderCard("macuse_act", { action }, result, { expanded });
      assert.match(card, call);
      assert.match(card, outcome);
      assert.doesNotMatch(card, /private draft|"ranges"/u);
    }
  }
});

nodeTest("find cards distinguish the requested page from the number of matches returned", () => {
  const find = { type: "find_text", ref: "e2", text: "private draft" };
  const range = { location: 171, length: 13 };
  const step = { type: find.type, status: "ok", matchCount: 5 };
  const cases = /** @type {const} */ ([
    [{ count: 0 }, { ranges: [], hasMore: true }, "count 0", "0 of 5 matches, more"],
    [
      { start: 2, count: 1 },
      { ranges: [range], hasMore: true },
      "start 2 count 1",
      "1 of 5 matches, more",
    ],
    [{ start: 4 }, { ranges: [range], hasMore: false }, "start 4", "1 of 5 matches"],
    [{ count: 0 }, { matchCount: 0, ranges: [], hasMore: false }, "count 0", "0 of 0 matches"],
  ]);
  for (const [page, receipt, request, outcome] of cases) {
    const action = { ...find, ...page };
    const macuse = { tool: "macuse_act", isError: false, steps: [{ ...step, ...receipt }] };
    const result = {
      content: [{ type: "text", text: JSON.stringify(macuse) }],
      details: { macuse },
      isError: false,
    };
    for (const expanded of [false, true]) {
      const card = renderCard("macuse_act", { action }, result, { expanded });
      assert.ok(card.includes(`find_text e2 ${request}`));
      assert.ok(card.includes(`find_text (${outcome})`));
      assert.doesNotMatch(card, /private draft|"ranges"|171/u);
    }
  }
});

nodeTest("partial replace cards report verified progress alongside the failure", () => {
  const action = {
    type: "replace_text",
    ref: "e2",
    oldText: "red",
    newText: "blue",
    occurrence: "all",
  };
  const error = { message: "Selection changed", details: { matchCount: 4, replacedCount: 2 } };
  const steps = [{ type: action.type, status: "failed", error }];
  const card = renderCard(
    "macuse_act",
    { action },
    {
      content: [],
      details: { macuse: { steps, error } },
      isError: true,
    },
  );
  assert.match(card, /replace_text \(2 of 4 replaced\)/u);
  assert.match(card, /Selection changed/u);
  assert.doesNotMatch(card, /verified|completed/u);
});

nodeTest("control and tile cards distinguish requested state from verified results", () => {
  const actions = [
    { type: "read_value", ref: "e4" },
    { type: "set_checked", ref: "e5", checked: false },
    { type: "window_tile", position: "top_left", displayId: 5 },
  ];
  const steps = [
    { type: "read_value", status: "ok", value: 0 },
    { type: "set_checked", status: "ok", checked: false, verified: true, dispatched: false },
    {
      type: "window_tile",
      status: "ok",
      frame: { x: 0, y: 0, width: 720, height: 450 },
      displayId: 5,
      verified: true,
    },
  ];
  const card = renderCard(
    "macuse_act",
    { actions },
    {
      content: [],
      details: { macuse: { steps } },
      isError: false,
    },
  );
  assert.match(card, /read_value 0/u);
  assert.match(card, /set_checked unchecked verified/u);
  assert.match(card, /window_tile display #5 720×450 verified/u);
  assert.match(
    renderCard("macuse_act", { action: actions[1] }, undefined),
    /set_checked unchecked e5/u,
  );
  assert.match(
    renderCard("macuse_act", { action: actions[2] }, undefined),
    /window_tile top left display #5/u,
  );
});

nodeTest("discovery and OCR cards show the query, live crop and text-only line count", () => {
  const list = renderCard("macuse_list", { query: "Doc", matchMode: "prefix" }, undefined);
  assert.match(list, /prefix:"Doc"/u);
  const cropRef = { role: "AXGroup", within: { text: "Draft" } };
  const ocr = [{ text: "document body" }];
  for (const [tool, args] of /** @type {const} */ ([
    ["macuse_observe", { cropRef, ocr: "text" }],
    [
      "macuse_act",
      { action: { type: "press", ref: "e1" }, observeOptions: { cropRef }, ocrAfter: "text" },
    ],
    ["macuse_wait", { condition: { kind: "window_present" }, ocr: "text" }],
  ])) {
    const result = {
      content: [{ type: "text", text: "OCR:\ndocument body" }],
      details: { macuse: { ocr } },
      isError: false,
    };
    const card = renderCard(tool, args, result, { width: 120 });
    assert.match(card, /OCR text/u);
    if (tool !== "macuse_wait") {
      assert.match(card, /crop AXGroup in exact:"Draft"/u);
    }
    assert.match(card, /\[OCR: 1 line\]/u);
    assert.doesNotMatch(card, /screenshot|document body/u);
    assert.match(renderCard(tool, args, result, { expanded: true }), /document body/u);
  }
});

/**
 * @param {string} tool
 * @param {Record<string, unknown>} [extra]
 * @returns {import("../../lib/macuse-session.mjs").MacuseResult}
 */
function mockSessionResult(tool, extra = {}) {
  return {
    content: [{ type: "text", text: `${tool} ok` }],
    isError: false,
    details: { macuse: { tool, isError: false, ...extra } },
    structuredContent: {
      tool,
      isError: false,
      error: null,
      dispatched: tool === "macuse_act",
      outcome: null,
      steps: [],
      completedCount: tool === "macuse_act" ? 1 : null,
      totalCount: tool === "macuse_act" ? 1 : null,
      savedImage: null,
      ...extra,
    },
  };
}

/**
 * @param {import("../../lib/macuse-session.mjs").MacuseResult} result
 * @param {"wrong_host" | "stale_snapshot"} expectedCode
 */
function assertNotDispatchedRefusal(result, expectedCode) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.outcome, "not_dispatched");
  assert.equal(result.structuredContent.dispatched, false);
  assert.equal(pick(result, "structuredContent", "error", "code"), expectedCode);
}

nodeTest(
  "resolveExecutionCwd uses ctx.executionCwd on Fitch Pi and falls back to ctx.cwd on Vanilla Pi",
  mac,
  async (t) => {
    const launchDir = await mkdtemp(join(tmpdir(), "macuse-pi-exec-cwd-"));
    t.after(() => rm(launchDir, { recursive: true, force: true }));
    const activeDir = join(launchDir, "fitch-active");
    await mkdir(activeDir);
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const observe = f.tools.get("macuse_observe");
    assert.ok(observe);
    const data = png(1, 1);
    t.mock.method(NativeClient.prototype, "call", async () => ({
      screenshot: { mimeType: "image/png", base64: data, width: 1, height: 1 },
    }));

    // No pi-change-working-dir listener: Fitch Pi supplies ctx.executionCwd.
    const fitchResult = await observe.execute(
      "fitch-cwd",
      { windowId: 7, screenshot: true, saveImagePath: "fitch.png" },
      undefined,
      undefined,
      { cwd: launchDir, executionCwd: activeDir },
    );
    assert.equal(fitchResult.isError, false);
    assert.deepEqual(await readFile(join(activeDir, "fitch.png")), Buffer.from(data, "base64"));

    // Vanilla Pi omits ctx.executionCwd and falls back cleanly to ctx.cwd.
    const vanillaResult = await observe.execute(
      "vanilla-cwd",
      { windowId: 7, screenshot: true, saveImagePath: "vanilla.png" },
      undefined,
      undefined,
      { cwd: launchDir },
    );
    assert.equal(vanillaResult.isError, false);
    assert.deepEqual(await readFile(join(launchDir, "vanilla.png")), Buffer.from(data, "base64"));

    // Invalid ctx.executionCwd also falls back to ctx.cwd rather than using a relative path.
    const fallbackResult = await observe.execute(
      "invalid-exec-cwd",
      { windowId: 7, screenshot: true, saveImagePath: "fallback.png" },
      undefined,
      undefined,
      { cwd: launchDir, executionCwd: "relative/dir" },
    );
    assert.equal(fallbackResult.isError, false);
    assert.deepEqual(await readFile(join(launchDir, "fallback.png")), Buffer.from(data, "base64"));
  },
);

for (const moved of [true, false]) {
  nodeTest(
    `Pi ${moved ? "Mac move" : "same-Mac restart"} requires fresh reads before mutating recycled targets`,
    mac,
    async (t) => {
      const code = moved ? "wrong_host" : "stale_snapshot";
      const previousHost = process.env.MACUSE_HOST_ID;
      process.env.MACUSE_HOST_ID = "mac-a";
      t.after(() => {
        if (previousHost === undefined) {
          delete process.env.MACUSE_HOST_ID;
        } else {
          process.env.MACUSE_HOST_ID = previousHost;
        }
      });
      const source = extensionFixture();
      t.after(async () => {
        await source.handlers.get("session_shutdown")?.();
      });
      const window = { windowId: 42, pid: 400 };
      const tab = { browserId: "profile", tabId: "7" };
      const safari = { windowId: 90, tabIndex: 1 };
      const display = { displayId: 10 };
      const browsers = [{ browserId: "profile", tabs: [{ tabId: "7" }] }];
      let appName = "Notes";
      let minted = 0;
      const calls = t.mock.method(
        MacuseSession.prototype,
        "callTool",
        async (/** @type {string} */ tool, /** @type {unknown} */ args) => {
          assert.ok(isRecord(args));
          if (tool === "macuse_list") {
            return mockSessionResult(
              tool,
              args.includeWindows === false
                ? { browsers, apps: [{ pid: 400 }] }
                : {
                    windows: [
                      { ...window, appName },
                      { windowId: 90, browser: { tabs: [{ index: 1 }] } },
                    ],
                    displays: [display],
                    browsers,
                  },
            );
          }
          if (tool === "macuse_observe") {
            if (args.displayId !== undefined) {
              return mockSessionResult(tool, { screenshot: { width: 100 } });
            }
            return mockSessionResult(tool, {
              window: { ...window, appName },
              snapshotId: `s${++minted}`,
            });
          }
          if (pick(args, "action", "type") === "page_read") {
            return mockSessionResult(tool, {
              ...(args.windowId === undefined ? tab : safari),
              steps: [{ type: "page_read", status: "ok" }],
            });
          }
          return mockSessionResult(tool);
        },
      );
      const ctx = { cwd: process.cwd() };
      const prior = source.tools.get("macuse_observe");
      const oldList = source.tools.get("macuse_list");
      assert.ok(prior && oldList);
      const old = await prior.execute("old", window, undefined, undefined, ctx);
      await oldList.execute("nested", { includeBrowserTabs: true }, undefined, undefined, ctx);
      const marker = source.entries.at(-1);
      assert.equal(marker?.customType, "macuse.locality");
      assert.deepEqual(marker.data, {
        tool: "macuse_list",
        hostId: "mac-a",
        runtimeId: old.details.macuse.runtimeId,
        toolCallId: "nested",
        isError: false,
        windows: [window, { windowId: 90, browser: { tabs: [{ index: 1 }] } }],
        displays: [display],
        browsers,
      });
      // A nested codemode call has no independent toolResult.
      const history = moved
        ? [marker]
        : [
            {
              type: "message",
              message: {
                role: "toolResult",
                toolName: "macuse_observe",
                isError: false,
                details: old.details,
              },
            },
          ];
      appName = "Calculator";
      process.env.MACUSE_HOST_ID = moved ? "mac-b" : "mac-a";
      const f = extensionFixture();
      t.after(async () => {
        await f.handlers.get("session_shutdown")?.();
      });
      const start = f.handlers.get("session_start");
      const tree = f.handlers.get("session_tree");
      assert.ok(start && tree);
      /** @type {unknown[]} */
      const branch = [...history];
      const session = { sessionManager: { getBranch: () => branch } };
      await start({ reason: "resume" }, session);
      let id = 0;
      /** @param {string} name @param {Record<string,unknown>} args @param {"wrong_host" | "stale_snapshot"} [error] */
      const call = async (name, args, error) => {
        const tool = f.tools.get(name);
        assert.ok(tool);
        const count = calls.mock.callCount();
        const toolCallId = String(++id);
        const result = await tool.execute(toolCallId, args, undefined, undefined, ctx);
        branch.push(...f.entries.splice(0));
        if (!moved && name !== "macuse_reset") {
          branch.push({
            type: "message",
            message: {
              role: "toolResult",
              toolName: name,
              toolCallId,
              isError: result.isError,
              details: result.details,
            },
          });
        }
        if (error !== undefined) {
          assertNotDispatchedRefusal(result, error);
          assert.equal(calls.mock.callCount(), count);
        } else {
          assert.equal(
            result.isError,
            false,
            JSON.stringify({ name, args, error: result.structuredContent.error }),
          );
          assert.equal(calls.mock.callCount(), count + 1);
        }
      };
      /** @param {Record<string,unknown>} args @param {"wrong_host" | "stale_snapshot"} [error] */
      const act = (args, error) => call("macuse_act", args, error);
      const action = { type: "click", x: 10, y: 20 };
      const read = { type: "page_read" };
      const click = { type: "page_click", target: { ref: "p1" } };
      const targets = [{ windowId: 42 }, { pid: 400 }, display];
      for (const target of targets) {
        await call("macuse_observe", target, code);
        await act({ ...target, action }, code);
      }
      for (const target of [tab, safari]) {
        await act({ ...target, action: read }, code);
      }
      await act({ snapshotId: "s1", action }, "stale_snapshot");
      await call("macuse_list", { includeWindows: false, includeBrowserTabs: true });
      for (const target of targets) {
        await call("macuse_observe", target, code);
      }
      await call("macuse_list", { includeBrowserTabs: true, includeDisplays: true });
      await call("macuse_wait", { windowId: 42, condition: { kind: "window_present" } });
      for (const target of targets) {
        await act({ ...target, action }, code);
      }
      await act({ windowId: 42, action: { type: "read_text", ref: "e1" } });
      for (const target of [tab, safari]) {
        await act({ ...target, action: click }, code);
        await act({ ...target, action: read });
        await act({ ...target, action: click });
      }
      for (const target of targets) {
        await call("macuse_observe", target);
        await act({ ...target, action });
      }
      await act({ windowId: 777, action }, code);
      await act({ snapshotId: "s1", action }, "stale_snapshot");
      await tree({}, session);
      await act({ windowId: 42, snapshotId: "s2", action }, "stale_snapshot");
      await act({ ...tab, action: click }, code);
      await act({ ...safari, action: click }, code);
      await call("macuse_list", { includeBrowserTabs: true, includeDisplays: true });
      await call("macuse_observe", { windowId: 42 });
      const postTreeSnapshot = `s${minted}`;
      await act({ windowId: 42, snapshotId: postTreeSnapshot, action });
      await call("macuse_reset", {});
      await act({ snapshotId: postTreeSnapshot, action }, "stale_snapshot");
    },
  );
}

nodeTest("Pi bounds live AX snapshots even without a previous runtime", mac, async (t) => {
  const f = extensionFixture();
  t.after(async () => {
    await f.handlers.get("session_shutdown")?.();
  });
  let minted = 0;
  t.mock.method(MacuseSession.prototype, "callTool", async (/** @type {string} */ tool) =>
    mockSessionResult(tool, tool === "macuse_observe" ? { snapshotId: `s${++minted}` } : {}),
  );
  const ctx = { cwd: process.cwd() };
  const observe = f.tools.get("macuse_observe");
  const act = f.tools.get("macuse_act");
  assert.ok(observe && act);
  /** @type {unknown[]} */
  const branch = [];
  for (let i = 0; i < 65; i += 1) {
    const result = await observe.execute(String(i), { windowId: 42 }, undefined, undefined, ctx);
    branch.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: observe.name,
        details: result.details,
        isError: false,
      },
    });
  }
  /** @param {string} snapshotId */
  const click = (snapshotId) =>
    act.execute(
      snapshotId,
      { snapshotId, action: { type: "click", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
  assertNotDispatchedRefusal(await click("s1"), "stale_snapshot");
  assert.equal((await click("s2")).isError, false);
  assert.equal((await click("s65")).isError, false);
  t.mock.method(MacuseSession.prototype, "reset", async () =>
    mockSessionResult("macuse_reset", { cleared: 64 }),
  );
  await f.commands.get("macuse-reset")?.handler("", ctx);
  const tree = f.handlers.get("session_tree");
  assert.ok(tree);
  await tree({}, { sessionManager: { getBranch: () => [...branch, ...f.entries] } });
  assertNotDispatchedRefusal(await click("s65"), "stale_snapshot");
});

nodeTest(
  "same-host restart rejects stale snapshots and accepts fresh wait, act, and observe snapshots",
  mac,
  async (t) => {
    const previousHostId = process.env.MACUSE_HOST_ID;
    process.env.MACUSE_HOST_ID = "mac-host-same";
    t.after(() => {
      if (previousHostId === undefined) {
        delete process.env.MACUSE_HOST_ID;
      } else {
        process.env.MACUSE_HOST_ID = previousHostId;
      }
    });

    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(observe && act && sessionStart);

    const restartedBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: {
            macuse: {
              hostId: "mac-host-same",
              runtimeId: "old-runtime",
              snapshotId: "snap-old",
            },
          },
        },
      },
    ];
    await sessionStart(
      { type: "session_start", reason: "resume" },
      { sessionManager: { getBranch: () => restartedBranch } },
    );

    const list = f.tools.get("macuse_list");
    const wait = f.tools.get("macuse_wait");
    assert.ok(list && wait);
    const window = { windowId: 7 };
    const calls = t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          return mockSessionResult(tool, { windows: [window] });
        }
        if (tool === "macuse_wait") {
          return mockSessionResult(tool, {
            matched: true,
            observation: { window, snapshotId: "snap-wait" },
          });
        }
        if (tool === "macuse_act" && isRecord(input) && input.observeAfter === true) {
          return mockSessionResult(tool, { observationAfter: { window, snapshotId: "snap-act" } });
        }
        return mockSessionResult(
          tool,
          tool === "macuse_observe" ? { window, snapshotId: "snap-fresh" } : {},
        );
      },
    );

    const ctx = { cwd: process.cwd() };
    const refused = await act.execute(
      "stale-snap",
      { snapshotId: "snap-old", action: { type: "click", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assertNotDispatchedRefusal(refused, "stale_snapshot");
    assertNotDispatchedRefusal(
      await observe.execute("old-window", window, undefined, undefined, ctx),
      "stale_snapshot",
    );
    assert.equal(calls.mock.callCount(), 0);
    const listed = await list.execute("list", {}, undefined, undefined, ctx);
    assert.equal(listed.isError, false);
    const waited = await wait.execute(
      "wait",
      { ...window, condition: { kind: "window_present" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(waited.isError, false);
    for (const snapshotId of ["snap-wait", "snap-act"]) {
      /** @type {import("../../lib/macuse-session.mjs").MacuseResult} */
      const result = await act.execute(
        snapshotId,
        {
          snapshotId,
          action: { type: "click", ref: "e1" },
          observeAfter: snapshotId === "snap-wait",
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.isError, false, snapshotId);
    }
    assert.equal(calls.mock.callCount(), 4);

    const observed = await observe.execute(
      "fresh-observe",
      { windowId: 7 },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(observed.isError, false);
    assert.equal(calls.mock.callCount(), 5);

    const allowed = await act.execute(
      "fresh-snap",
      { snapshotId: "snap-fresh", action: { type: "click", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(allowed.isError, false);
    assert.equal(calls.mock.callCount(), 6);
  },
);

nodeTest(
  "filtered macuse_list preserves valid tabs live and across Pi branch replay",
  mac,
  async (t) => {
    const previous = process.env.MACUSE_HOST_ID;
    t.after(() => {
      if (previous === undefined) {
        delete process.env.MACUSE_HOST_ID;
      } else {
        process.env.MACUSE_HOST_ID = previous;
      }
    });
    process.env.MACUSE_HOST_ID = "mac-filter-host";
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const list = f.tools.get("macuse_list");
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(list && observe && act && sessionStart);

    const priorBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: { macuse: { hostId: "mac-filter-host", runtimeId: "old-runtime" } },
        },
      },
    ];
    await sessionStart(
      { type: "session_start", reason: "resume" },
      { sessionManager: { getBranch: () => priorBranch } },
    );

    const fullTabs = [{ index: 1 }, { index: 2 }, { tabId: "t1" }];
    let unfilteredSubset = false;
    t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          const filtered = isRecord(input) && typeof input.query === "string";
          const tabs = filtered || unfilteredSubset ? [{ index: 1 }] : fullTabs;
          return mockSessionResult(tool, {
            windows: [{ windowId: 7, pid: 100, browser: { tabs, truncated: false } }],
          });
        }
        if (tool === "macuse_observe") {
          return mockSessionResult(tool, { window: { windowId: 7, pid: 100 } });
        }
        const actions = isRecord(input) && Array.isArray(input.actions) ? input.actions : [];
        const single = isRecord(input) && isRecord(input.action) ? [input.action] : actions;
        return mockSessionResult(tool, {
          windowId: 7,
          ...(isRecord(input) && typeof input.tabIndex === "number"
            ? { tabIndex: input.tabIndex }
            : {}),
          ...(isRecord(input) && typeof input.tabId === "string" ? { tabId: input.tabId } : {}),
          steps: single.map((step) => ({
            type: isRecord(step) ? step.type : "page_read",
            status: "ok",
          })),
        });
      },
    );

    const ctx = { cwd: process.cwd() };
    /** @type {Record<string, unknown>[]} */
    const recordedDetails = [];
    /** @type {Record<string, unknown>[]} */
    const recordedLocality = [];
    /** @param {string} id @param {string} name @param {Record<string, unknown>} args */
    const run = async (id, name, args) => {
      const tool = f.tools.get(name);
      assert.ok(tool);
      const result = await tool.execute(id, args, undefined, undefined, ctx);
      assert.equal(result.isError, false, `${name}:${id}`);
      const marker = f.entries.pop();
      assert.ok(marker && isRecord(marker.data));
      recordedLocality.push(marker.data);
      recordedDetails.push(result.details.macuse);
      return result;
    };

    await run("list-full", "macuse_list", { includeBrowserTabs: true });
    await run("obs", "macuse_observe", { windowId: 7 });
    await run("read-1", "macuse_act", { windowId: 7, tabIndex: 1, action: { type: "page_read" } });
    await run("read-2", "macuse_act", { windowId: 7, tabIndex: 2, action: { type: "page_read" } });
    await run("read-t1", "macuse_act", { windowId: 7, tabId: "t1", action: { type: "page_read" } });
    const filteredResult = await run("list-filtered", "macuse_list", {
      includeBrowserTabs: true,
      query: "example",
    });
    assert.equal(filteredResult.details.macuse.filtered, true);
    assert.equal(recordedLocality.at(-1)?.filtered, true);

    const click = { type: "page_click", target: { ref: "p1" } };
    const targets = [{ tabIndex: 1 }, { tabIndex: 2 }, { tabId: "t1" }];
    // Valid tabs survive live filtered macuse_list.
    for (const target of targets) {
      const res = await act.execute(
        `live-${JSON.stringify(target)}`,
        { windowId: 7, ...target, action: click },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.isError, false, `live:${JSON.stringify(target)}`);
    }

    // Replaying persisted toolResult details or compact macuse.locality markers without request args preserves valid tabs.
    for (const [label, records] of /** @type {const} */ ([
      ["details", recordedDetails],
      ["locality", recordedLocality],
    ])) {
      const tracker = createRuntimeTargets("restarted");
      for (const record of records) {
        tracker.recordResult(record);
      }
      for (const target of targets) {
        assert.ok(
          "args" in tracker.checkCall("macuse_act", { windowId: 7, ...target, action: click }),
          `${label}:${JSON.stringify(target)}`,
        );
      }
    }

    // An unfiltered list with truncated:false still reconciles missing tabs on replay.
    unfilteredSubset = true;
    await run("list-unfiltered", "macuse_list", { includeBrowserTabs: true });
    for (const records of [recordedDetails, recordedLocality]) {
      const tracker = createRuntimeTargets("restarted");
      for (const record of records) {
        tracker.recordResult(record);
      }
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: click }),
      );
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t1", action: click }),
      );
    }
  },
);

nodeTest(
  "Vanilla Pi host without deactivated flag, 3rd on() argument, or systemPromptOptions does not throw",
  mac,
  async () => {
    /** @type {string[]} */
    let active = [];
    /** @type {Map<string, ExtensionHandlerMock>} */
    const handlers = new Map();
    /** @type {Array<{ name: string, reachesTools?: boolean }>} */
    const vanillaTools = [
      { name: "macuse_record_start" },
      { name: "tool_search", reachesTools: true },
    ];
    extension({
      registerTool() {},
      registerCommand() {},
      // Official Pi accepts only (event, handler) and ignores any 3rd options argument.
      on(/** @type {string} */ name, /** @type {ExtensionHandlerMock} */ handler) {
        handlers.set(name, handler);
        return () => {};
      },
      events: {
        on: () => () => {},
        emit() {},
      },
      getActiveTools: () => active,
      getAllTools: () => vanillaTools,
      setActiveTools(/** @type {string[]} */ names) {
        active = names;
      },
    });

    const beforeAgentStart = handlers.get("before_agent_start");
    const sessionStart = handlers.get("session_start");
    const contextWithSystem = handlers.get("context_with_system");
    assert.ok(beforeAgentStart && sessionStart && contextWithSystem);

    await beforeAgentStart({}, { hasUI: false });
    await beforeAgentStart({ systemPromptOptions: undefined }, { hasUI: false });
    await contextWithSystem({ messages: [] }, { model: undefined, sessionManager: undefined });

    await sessionStart(
      { type: "session_start", reason: "startup" },
      { sessionManager: { getBranch: () => [] } },
    );
    assert.deepEqual(active, ["tool_search"]);
  },
);

nodeTest("action call cards show targets, parameters, and clipped URLs", () => {
  /** @type {Array<[Record<string, unknown>, RegExp]>} */
  const cases = [
    [{ type: "click", ref: "e4" }, /click e4/u],
    [{ type: "type", ref: "e4", text: "private" }, /type e4/u],
    [
      { type: "set_value", ref: { role: "AXTextField", text: "Name" } },
      /set_value AXTextField exact:"Name"/u,
    ],
    [
      { type: "page_press", target: { role: "button", name: "Continue" }, key: "Enter" },
      /page_press button "Continue"/u,
    ],
    [{ type: "switch_tab", tabId: "72" }, /switch_tab tab 72/u],
    [{ type: "scroll", direction: "down", amount: 3, ref: "e4" }, /scroll down amount 3 e4/u],
    [{ type: "window_resize", width: 800, height: 600 }, /window_resize 800×600/u],
    [{ type: "sleep", ms: 250 }, /sleep 250 ms/u],
    [
      { type: "open_url", url: "https://app.example/docs" },
      /open_url https:\/\/app\.example\/docs/u,
    ],
    [
      {
        type: "clipboard_write",
        items: [{ text: "secret-one" }, { html: "secret-two" }],
      },
      /clipboard_write \(2 items\)/u,
    ],
  ];
  for (const [action, pattern] of cases) {
    const card = renderCard("macuse_act", { windowId: 7, action }, undefined);
    assert.match(card, pattern);
    assert.doesNotMatch(card, /private|secret-one/u);
  }
  const wait = renderCard(
    "macuse_act",
    {
      action: {
        type: "wait",
        condition: { kind: "element_present", role: "AXButton", text: "Continue" },
      },
    },
    undefined,
  );
  assert.match(wait, /wait element_present AXButton "Continue"/u);
  const pageWait = renderCard(
    "macuse_act",
    {
      action: {
        type: "page_wait",
        target: { role: "button", name: "Submit" },
        text: "Ready",
        url: "/dashboard",
        state: "absent",
      },
    },
    undefined,
    { width: 100 },
  );
  assert.match(pageWait, /page_wait button "Submit" text:"Ready" url:"\/dashboard" state:absent/u);
  const fileWait = renderCard(
    "macuse_act",
    { action: { type: "page_wait", url: "file:///tmp/page.html" } },
    undefined,
  );
  assert.match(fileWait, /page_wait url:"file:\/\/\/tmp\/page\.html"/u);
  const matched = renderCard(
    "macuse_act",
    { actions: [{ type: "page_wait", text: "Ready" }] },
    {
      content: [],
      details: { macuse: { steps: [{ type: "page_wait", status: "ok", matched: true }] } },
      isError: false,
    },
  );
  assert.match(matched, /page_wait matched/u);
});

nodeTest("observation cards identify menu bar and display scopes without duplicate labels", () => {
  const menubar = renderCard(
    "macuse_observe",
    { scope: "menubar", windowId: 7, app: "Fixture", pid: 42 },
    {
      content: [],
      isError: false,
      details: {
        macuse: {
          tool: "macuse_observe",
          isError: false,
          window: { appName: "Fixture", pid: 42, windowId: 7, title: "Main" },
          elements: [{ role: "AXMenuBarItem", ref: "e1" }],
        },
      },
    },
  );
  assert.match(menubar, /menu bar · Fixture · PID 42/u);
  assert.match(menubar, /1 menu bar element/u);
  assert.doesNotMatch(menubar, /window #7/u);
  const display = renderCard(
    "macuse_observe",
    { scope: "display", displayId: 5, query: "Save" },
    {
      content: [],
      isError: false,
      details: {
        macuse: { tool: "macuse_observe", isError: false, scope: "display", displayId: 5 },
      },
    },
  );
  assert.match(display, /macuse_observe[^\n]*display #5[^\n]*"Save"/u);
  assert.doesNotMatch(display, /macuse_observe[^\n]*display #5[^\n]*display/u);
  assert.match(display, /✓ completed.*display #5/u);
  const tile = renderCard(
    "macuse_act",
    {
      displayId: 5,
      action: { type: "window_tile", position: "top_left", displayId: 5 },
    },
    undefined,
  );
  assert.match(tile, /macuse_act[^\n]*display #5[^\n]*window_tile top left/u);
  assert.doesNotMatch(tile, /window_tile top left display #5/u);
});

nodeTest("recording cards report stopping state and error headers", () => {
  const base = {
    tool: "macuse_record_stop",
    isError: false,
    sessionId: "fixture",
    active: false,
    stepCount: 1,
    eventCount: 2,
    redactedCount: 0,
  };
  const stopping = renderCard(
    "macuse_record_stop",
    {},
    {
      content: [],
      isError: false,
      details: {
        macuse: { ...base, state: "stopping", stopReason: "max duration", elapsedMs: 1234 },
      },
    },
  );
  assert.match(stopping, /Recording stopping/u);
  assert.match(stopping, /1234 ms/u);
  assert.match(stopping, /Stop reason: max duration/u);
  const failed = renderCard(
    "macuse_record_stop",
    {},
    {
      content: [{ type: "text", text: "Stopping failed" }],
      isError: true,
      details: { macuse: { ...base, isError: true, error: { message: "Stopping failed" } } },
    },
  );
  assert.match(failed, /✗ failed/u);
  assert.match(failed, /Stopping failed/u);
});

nodeTest("list hints and clipboard artifacts stay payload-free in collapsed cards", () => {
  const list = renderCard(
    "macuse_list",
    {},
    {
      content: [],
      isError: false,
      details: {
        macuse: {
          tool: "macuse_list",
          isError: false,
          windows: [],
          browserSetupHint: "No linked Chrome/Brave extension profile connected.",
          unavailable: [{ pid: 1 }],
        },
      },
    },
  );
  assert.match(list, /No linked Chrome\/Brave extension profile connected/u);
  assert.match(list, /1 unavailable target/u);
  const clipboard = renderCard(
    "macuse_observe",
    { scope: "clipboard", clipboard: { format: "uti", uti: "public.png" } },
    {
      content: [{ type: "text", text: '{"clipboardData":"private bytes"}' }],
      isError: false,
      details: {
        macuse: {
          tool: "macuse_observe",
          isError: false,
          scope: "clipboard",
          format: "uti",
          uti: "public.png",
          artifact: { path: "/tmp/out.png" },
        },
      },
    },
  );
  assert.match(clipboard, /Clipboard · public\.png/u);
  assert.match(clipboard, /saved: \/tmp\/out\.png/u);
  assert.doesNotMatch(clipboard, /private bytes/u);
});

nodeTest("collapsed OCR output hides whenever OCR ran and expanded calls widen the clip", () => {
  for (const [tool, args] of /** @type {const} */ ([
    ["macuse_observe", { windowId: 7, ocr: true }],
    ["macuse_act", { windowId: 7, action: { type: "press", ref: "e1" }, ocrAfter: true }],
  ])) {
    const result = {
      content: [{ type: "text", text: "OCR:\nprivate ocr text" }],
      isError: false,
      details: { macuse: { ocr: [{ text: "private ocr text" }] } },
    };
    assert.doesNotMatch(renderCard(tool, args, result, { width: 120 }), /private ocr text/u);
    assert.match(renderCard(tool, args, result, { expanded: true }), /private ocr text/u);
  }
  const longRole = "AXCustomRole".repeat(30);
  const args = { windowId: 7, role: longRole };
  assert.ok(!renderCard("macuse_observe", args, undefined, { width: 1000 }).includes(longRole));
  assert.ok(
    renderCard("macuse_observe", args, undefined, { width: 1000, expanded: true }).includes(
      longRole,
    ),
  );
});

nodeTest("card labels strip terminal strings and BiDi controls and clip wide graphemes", () => {
  const payload =
    'ok \u001b]8;;https://evil.example/\u0007link\u001b]8;;\u0007 \u001b[31mred\u001b[0m \u001bP1"x"\u001b\\ \u001b^pm\u001b\\ \u001b_apc\u001b\\ \u009b2J \u202eevil\u202c';
  const card = renderCard(
    "macuse_observe",
    { windowId: 7, role: payload, query: "😀界".repeat(10) },
    undefined,
    { width: 80 },
  );
  assert.match(card, /ok link red evil/u);
  assert.doesNotMatch(card, /\u009b|\u202e|\u001b\]|\u001bP|\u001b\^|\u001b_|evil\.example/u);
  assert.ok(!card.includes("😀界".repeat(10)));
  assert.match(card, /😀界😀界😀界😀界😀界\.\.\./u);
});

nodeTest(
  "collapsed cards suppress safetyNote for sensitive native input actions and reveal it when expanded",
  () => {
    const secretNote = "Contains SecretToken123";
    for (const action of [
      { type: "type", ref: "e1", text: "x" },
      { type: "paste", ref: "e1", text: "x" },
      { type: "set_value", ref: "e1", value: "x" },
      { type: "replace_text", ref: "e1", oldText: "a", newText: "b" },
    ]) {
      for (const args of [
        { windowId: 7, action, safetyNote: secretNote },
        { windowId: 7, actions: [{ type: "click", ref: "e1" }, action], safetyNote: secretNote },
      ]) {
        const collapsed = renderCard("macuse_act", args, undefined, { expanded: false });
        assert.doesNotMatch(collapsed, /SecretToken123/u, action.type);
        const expanded = renderCard("macuse_act", args, undefined, { expanded: true });
        assert.match(expanded, /SecretToken123/u, action.type);
      }
    }
    const benign = renderCard(
      "macuse_act",
      { windowId: 7, action: { type: "press", ref: "e1" }, safetyNote: "Click Save button" },
      undefined,
      { expanded: false },
    );
    assert.match(benign, /note: Click Save button/u);
  },
);

nodeTest("targetLabel sanitizes and clips windowTitleMatchMode", () => {
  const dirtyMode = "\u001b[31mprefix\n\u202einjected_mode_exceeding_twenty_four_chars\u001b[0m";
  const card = renderCard(
    "macuse_observe",
    { windowId: 7, windowTitle: "Main", windowTitleMatchMode: dirtyMode },
    undefined,
    { width: 120 },
  );
  assert.doesNotMatch(card, /\u001b\[31m|\u202e|\ninjected/u);
  assert.match(card, /window prefix injected_mode_\.\.\.:"Main"/u);

  const emptyAfterSanitize = renderCard(
    "macuse_observe",
    { windowId: 7, windowTitle: "Main", windowTitleMatchMode: "\u001b[31m   \u001b[0m" },
    undefined,
    { width: 120 },
  );
  assert.match(emptyAfterSanitize, /window exact:"Main"/u);
});

nodeTest("macuse_list cards flag truncated window browser tab scans", () => {
  const card = renderCard(
    "macuse_list",
    { includeBrowserTabs: true },
    {
      content: [],
      isError: false,
      details: {
        macuse: {
          windows: [
            {
              appName: "Safari",
              windowId: 9,
              title: "Inbox",
              browser: {
                truncated: true,
                tabs: [{ index: 1, selected: true, title: "Mail" }],
              },
            },
            {
              appName: "Safari",
              windowId: 10,
              title: "Docs",
              browser: {
                truncated: false,
                tabs: [{ index: 1, selected: true, title: "API" }],
              },
            },
          ],
        },
      },
    },
    { width: 140 },
  );
  assert.match(card, /window #9 — Inbox \[1 tab shown; scan incomplete\]/u);
  assert.match(card, /window #10 — Docs/u);
  assert.doesNotMatch(card, /window #10[^\n]*scan incomplete/u);
});

nodeTest("expanded page step evidence strips select values and upload names", () => {
  const macuse = {
    tool: "macuse_act",
    isError: false,
    browserId: "b1",
    tabId: "72",
    steps: [
      {
        type: "page_select",
        status: "ok",
        verified: true,
        value: "secret-option",
        values: ["secret-option", "second-secret"],
      },
      {
        type: "page_upload",
        status: "ok",
        verified: true,
        count: 2,
        names: ["tax-return-2026.pdf", "passport-scan.png"],
      },
    ],
  };
  const result = {
    content: [{ type: "text", text: JSON.stringify(macuse) }],
    details: { macuse },
    isError: false,
  };
  const expanded = renderCard(
    "macuse_act",
    {
      browserId: "b1",
      tabId: "72",
      actions: [
        { type: "page_select", target: { ref: "r1" }, value: "secret-option" },
        { type: "page_upload", target: { ref: "r2" }, paths: ["/tmp/tax-return-2026.pdf"] },
      ],
    },
    result,
    { expanded: true, width: 160 },
  );
  assert.match(expanded, /"count": 2/u);
  assert.match(expanded, /"verified": true/u);
  assert.doesNotMatch(expanded, /secret-option|second-secret|tax-return-2026|passport-scan/u);
  assert.doesNotMatch(expanded, /"values"|"names"/u);
});

nodeTest(
  "failed non-dispatched close steps preserve open tabs on branch replay while unknown_outcome invalidates them",
  mac,
  async (t) => {
    const previousHost = process.env.MACUSE_HOST_ID;
    process.env.MACUSE_HOST_ID = "mac-close-replay";
    t.after(() => {
      if (previousHost === undefined) {
        delete process.env.MACUSE_HOST_ID;
      } else {
        process.env.MACUSE_HOST_ID = previousHost;
      }
    });
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(act && sessionStart);

    /** @type {unknown[]} */
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: { macuse: { hostId: "mac-close-replay", runtimeId: "old-runtime" } },
        },
      },
    ];
    const branchCtx = { sessionManager: { getBranch: () => branch } };
    await sessionStart({ type: "session_start", reason: "resume" }, branchCtx);

    /** @type {"protected" | "unknown_outcome"} */
    let closeMode = "protected";
    t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          return mockSessionResult(tool, {
            browsers: [{ browserId: "b1", tabs: [{ tabId: "t1" }] }],
            windows: [
              { windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } },
            ],
          });
        }
        if (tool === "macuse_observe") {
          return mockSessionResult(tool, { window: { windowId: 7, pid: 100 } });
        }
        assert.ok(isRecord(input));
        const step = isRecord(input.action) ? input.action : undefined;
        const stepType = typeof step?.type === "string" ? step.type : "page_read";
        const route =
          typeof input.windowId === "number"
            ? { windowId: input.windowId, tabIndex: input.tabIndex }
            : { browserId: input.browserId, tabId: input.tabId };
        if (stepType === "page_close" || stepType === "close_tab") {
          const isUnknown = closeMode === "unknown_outcome";
          return {
            ...mockSessionResult(tool, {
              ...route,
              isError: true,
              dispatched: false,
              steps: [
                {
                  type: stepType,
                  status: "error",
                  dispatched: false,
                  error: {
                    code: isUnknown ? "unknown_outcome" : "selected_tab_protected",
                    message: "Private tab title must not enter locality marker",
                  },
                },
              ],
            }),
            isError: true,
          };
        }
        return mockSessionResult(tool, {
          ...route,
          steps: [{ type: stepType, status: "ok" }],
        });
      },
    );

    const ctx = { cwd: process.cwd() };
    /** @type {Record<string, unknown>[]} */
    const recordedLocality = [];
    /** @param {string} id @param {string} name @param {Record<string, unknown>} args */
    const execAndRecord = async (id, name, args) => {
      const tool = f.tools.get(name);
      assert.ok(tool);
      const res = await tool.execute(id, args, undefined, undefined, ctx);
      const marker = f.entries.pop();
      assert.ok(marker !== undefined && isRecord(marker.data));
      recordedLocality.push(marker.data);
      return { res, marker };
    };

    await execAndRecord("list-1", "macuse_list", { includeBrowserTabs: true });
    await execAndRecord("obs-7", "macuse_observe", { windowId: 7 });
    await execAndRecord("read-linked", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_read" },
    });
    await execAndRecord("read-safari", "macuse_act", {
      windowId: 7,
      tabIndex: 1,
      action: { type: "page_read" },
    });

    const failedLinked = await execAndRecord("close-linked-fail", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_close" },
    });
    const failedSafari = await execAndRecord("close-safari-fail", "macuse_act", {
      windowId: 7,
      tabIndex: 1,
      action: { type: "close_tab" },
    });
    for (const marker of [failedLinked.marker, failedSafari.marker]) {
      const step = pick(marker.data, "steps", 0);
      assert.equal(pick(step, "dispatched"), false);
      assert.deepEqual(pick(step, "error"), { code: "selected_tab_protected" });
      assert.doesNotMatch(JSON.stringify(marker.data), /Private tab title/u);
    }

    // Both tabs still accept live actions after non-dispatched close failures.
    const click = { type: "page_click", target: { ref: "r1" } };
    const liveLinked = await act.execute(
      "live-linked",
      { browserId: "b1", tabId: "t1", action: click },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(liveLinked.isError, false);
    const liveSafari = await act.execute(
      "live-safari",
      { windowId: 7, tabIndex: 1, action: click },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(liveSafari.isError, false);

    // Replaying compact locality markers preserves both still-open tabs after non-dispatched close failures.
    const replayedProtected = createRuntimeTargets("restarted");
    for (const record of recordedLocality) {
      replayedProtected.recordResult(record);
    }
    assert.ok(
      "args" in
        replayedProtected.checkCall("macuse_act", { browserId: "b1", tabId: "t1", action: click }),
    );
    assert.ok(
      "args" in
        replayedProtected.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );

    // An unknown_outcome close (even with dispatched:false) invalidates the tab on compact marker replay.
    closeMode = "unknown_outcome";
    const unknownClose = await execAndRecord("close-linked-unknown", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_close" },
    });
    assert.deepEqual(pick(unknownClose.marker.data, "steps", 0, "error"), {
      code: "unknown_outcome",
    });
    const replayedUnknown = createRuntimeTargets("restarted");
    for (const record of recordedLocality) {
      replayedUnknown.recordResult(record);
    }
    assert.equal(
      "code" in
        replayedUnknown.checkCall("macuse_act", { browserId: "b1", tabId: "t1", action: click }),
      true,
    );
    assert.ok(
      "args" in
        replayedUnknown.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );
  },
);

nodeTest(
  "/macuse-stop invalidates locality on teardown rejection while /macuse-reset preserves locality on failure",
  mac,
  async (t) => {
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const list = f.tools.get("macuse_list");
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const stopCmd = f.commands.get("macuse-stop");
    const resetCmd = f.commands.get("macuse-reset");
    assert.ok(list && observe && act && stopCmd && resetCmd);

    const callTool = t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool) =>
        mockSessionResult(
          tool,
          tool === "macuse_observe" ? { window: { windowId: 7 }, snapshotId: "s1" } : {},
        ),
    );
    const ctx = { cwd: process.cwd() };
    const observed = await observe.execute("obs-1", { windowId: 7 }, undefined, undefined, ctx);
    assert.equal(observed.isError, false);
    const entriesBefore = f.entries.length;

    let failReset = true;
    t.mock.method(MacuseSession.prototype, "reset", async () => {
      if (failReset) {
        throw new Error("\u001b[31mreset transport\nbroke\u001b[0m");
      }
      return {
        ...mockSessionResult("macuse_reset", { cleared: 1 }),
        structuredContent: {
          ...mockSessionResult("macuse_reset", { cleared: 1 }).structuredContent,
          cleared: 1,
        },
      };
    });
    let failStop = true;
    t.mock.method(MacuseSession.prototype, "stop", async () => {
      if (failStop) {
        throw new Error("\u001b[31mstop transport\nbroke\u001b[0m");
      }
    });

    /** @type {Array<{ message: string, level: string }>} */
    const notices = [];
    const uiCtx = {
      hasUI: true,
      ui: {
        notify: (/** @type {string} */ message, /** @type {string} */ level) => {
          notices.push({ message, level });
        },
      },
    };

    // Failed /macuse-reset notifies without mutating locality or appending a reset entry.
    await resetCmd.handler("", uiCtx);
    assert.deepEqual(notices.at(-1), { message: "reset transport broke", level: "error" });
    assert.equal(f.entries.length, entriesBefore, "failed reset must not append locality entry");
    const stillValidAfterReset = await act.execute(
      "use-s1-after-failed-reset",
      { windowId: 7, snapshotId: "s1", action: { type: "press", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(stillValidAfterReset.isError, false);

    // Failed /macuse-stop notifies sanitized error AND invalidates locality because the old session is gone.
    await stopCmd.handler("", uiCtx);
    assert.deepEqual(notices.at(-1), { message: "stop transport broke", level: "error" });
    const callsBeforeStale = callTool.mock.callCount();
    const staleSnapshot = await act.execute(
      "use-s1-after-failed-stop",
      { windowId: 7, snapshotId: "s1", action: { type: "press", ref: "e1" } },
      undefined,
      undefined,
      ctx,
    );
    assertNotDispatchedRefusal(staleSnapshot, "stale_snapshot");
    const staleWindow = await act.execute(
      "use-win7-after-failed-stop",
      { windowId: 7, action: { type: "click", x: 1, y: 1 } },
      undefined,
      undefined,
      ctx,
    );
    assertNotDispatchedRefusal(staleWindow, "stale_snapshot");
    assert.equal(
      callTool.mock.callCount(),
      callsBeforeStale,
      "stale handles after failed /macuse-stop must be refused before callTool",
    );

    // Headless failures must also be caught cleanly without throwing.
    await list.execute("reopen-headless", { includeWindows: false }, undefined, undefined, ctx);
    await resetCmd.handler("", { hasUI: false, ui: {} });
    await stopCmd.handler("", { hasUI: false, ui: {} });

    failReset = false;
    failStop = false;
  },
);

nodeTest(
  "Safari setup warns with Settings guidance when granted status still reports failures",
  mac,
  async (t) => {
    const { call, run } = commandFixture(t);
    for (const permissions of [
      {
        automation: [
          {
            bundleId: "com.apple.Safari",
            status: "granted",
            error: { message: "Apple Events probe timed out." },
          },
        ],
      },
      {
        automation: [{ bundleId: "com.apple.Safari", status: "granted" }],
        automationError: { message: "System Events returned -1743." },
      },
    ]) {
      call.mock.mockImplementation(async () => ({ permissions }));
      const result = await run("macuse-setup", "Safari");
      assert.equal(result.level, "warning");
      assert.match(result.message, /Safari Automation: granted/u);
      assert.match(
        result.message,
        /Enable Safari in System Settings → Privacy & Security → Automation → Macuse Helper\./u,
      );
    }
  },
);

nodeTest(
  "action call cards show clipped parameters for action, window_minimize, and window_fullscreen",
  () => {
    const longName = `\u001b[31mAXCustomAction_${"X".repeat(40)}\u001b[0m`;
    const cases = /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
      [{ type: "action", ref: "e4", name: "AXShowMenu" }, /action AXShowMenu e4/u],
      [{ type: "action", ref: "e4", name: longName }, /action AXCustomAction_X+\.\.\. e4/u],
      [{ type: "window_minimize", minimized: true }, /window_minimize minimize/u],
      [{ type: "window_minimize", minimized: false }, /window_minimize restore/u],
      [{ type: "window_fullscreen", fullscreen: true }, /window_fullscreen enter/u],
      [{ type: "window_fullscreen", fullscreen: false }, /window_fullscreen exit/u],
    ]);
    for (const [action, pattern] of cases) {
      const card = renderCard("macuse_act", { windowId: 7, action }, undefined, { width: 120 });
      assert.match(card, pattern);
      assert.doesNotMatch(card, /\u001b\[31m/u);
    }
  },
);

nodeTest(
  "resolveExecutionCwd sends validated cwd to pre-bind listeners and rejects invalid ctx.cwd fallbacks",
  mac,
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-pi-prebind-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const f = extensionFixture();
    t.after(async () => {
      await f.handlers.get("session_shutdown")?.();
    });
    const observe = f.tools.get("macuse_observe");
    if (observe === undefined) {
      assert.fail("macuse_observe tool missing");
    }

    let nativeCalls = 0;
    t.mock.method(NativeClient.prototype, "call", async () => {
      nativeCalls += 1;
      return { window: { windowId: 7 } };
    });

    /** @type {unknown[]} */
    const receivedCwds = [];
    const sessionManager = { id: "prebind" };
    const off = f.events.on("pi-change-working-dir:resolve-execution-cwd", (request) => {
      if (isRecord(request) && request.sessionManager === sessionManager) {
        receivedCwds.push(request.cwd);
        if (typeof request.cwd === "string") {
          request.result = { cwd: request.cwd };
        }
      }
    });

    const ok = await observe.execute("prebind-ok", { windowId: 7 }, undefined, undefined, {
      cwd: dir,
      sessionManager,
    });
    assert.equal(ok.isError, false);
    assert.deepEqual(receivedCwds, [dir]);
    assert.equal(nativeCalls, 1);

    // Invalid ctx.cwd must not be forwarded as cwd in the event payload and must fail closed without dispatching.
    for (const badCwd of ["relative/path", "/tmp/bad\0dir", ""]) {
      /** @type {import("../../lib/macuse-session.mjs").MacuseResult} */
      const refused = await observe.execute("bad-fallback", { windowId: 7 }, undefined, undefined, {
        cwd: badCwd,
        sessionManager,
      });
      assert.equal(refused.isError, true);
      assert.equal(refused.structuredContent.dispatched, false);
      assert.equal(refused.structuredContent.outcome, "not_dispatched");
      assert.match(
        refused.structuredContent.error?.message ?? "",
        /absolute local working directory/u,
      );
    }
    assert.deepEqual(receivedCwds, [dir, undefined, undefined, undefined]);
    assert.equal(nativeCalls, 1);
    off();
  },
);

nodeTest(
  "clipLiteralInline respects small maxWidth bounds and sanitizeMultilineText is not re-exported",
  () => {
    assert.equal("sanitizeMultilineText" in renderUtils, false);
    const expectedAscii = /** @type {const} */ ([
      [-1, ""],
      [0, ""],
      [1, "."],
      [2, ".."],
      [3, "..."],
      [4, "a..."],
    ]);
    for (const [width, expected] of expectedAscii) {
      const out = renderUtils.clipLiteralInline("abcdef", width);
      assert.equal(out, expected, `ascii width ${width}`);
      assert.ok(visibleWidth(out) <= Math.max(0, width));
    }
    for (const width of [-1, 0, 1, 2, 3, 4]) {
      const out = renderUtils.clipLiteralInline("😀界", width);
      assert.ok(visibleWidth(out) <= Math.max(0, width), `wide width ${width}: ${out}`);
    }
    assert.equal(renderUtils.clipLiteralInline("ab", 2), "ab");
  },
);
