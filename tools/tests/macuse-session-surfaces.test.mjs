import assert from "node:assert/strict";
import { join } from "node:path";
import nodeTest from "node:test";
import { validatedInput } from "../../lib/session-validation.mjs";
import { screenshotData } from "./native-stream-fixture.mjs";
import {
  actionDefaults,
  assertStructured,
  clipboardRead,
  cropRect,
  fixture,
  press,
} from "./macuse-session.test-support.mjs";

nodeTest(
  "native file, shortcut and clipboard requests resolve relative paths against per-call cwd",
  async () => {
    const { session, calls } = fixture({}, "/unused");
    const cwd = join(process.cwd(), "fixture");
    const options = { cwd: "fixture" };
    await session.callTool(
      "macuse_act",
      {
        actions: [
          { type: "open_file", path: "file" },
          { type: "clipboard_write", items: [{ fileURL: "item" }] },
          { type: "run_shortcut", shortcut: "Fixture", inputPaths: ["in"], outputPath: "out" },
        ],
      },
      options,
    );
    assert.deepEqual(calls[0]?.params, {
      cwd,
      allowFocus: false,
      actions: [
        { type: "open_file", path: join(cwd, "file") },
        { type: "clipboard_write", items: [{ fileURL: join(cwd, "item") }] },
        {
          type: "run_shortcut",
          shortcut: "Fixture",
          inputPaths: [join(cwd, "in")],
          outputPath: join(cwd, "out"),
        },
      ],
    });
    await session.callTool(
      "macuse_observe",
      {
        scope: "clipboard",
        clipboard: { format: "png", outputPath: "export.png" },
        overwrite: false,
      },
      options,
    );
    assert.deepEqual(calls[1]?.params, {
      cwd,
      scope: "clipboard",
      clipboard: { format: "png", outputPath: join(cwd, "export.png") },
      overwrite: false,
    });
  },
);

nodeTest(
  "clipboard observe supports data/image formats, strips includeAx, and keeps content out of footers",
  async () => {
    for (const [format, value] of /** @type {const} */ ([
      ["types", ["public.png"]],
      ["base64", screenshotData],
      ["text", "<b>private</b>"],
      ["html", "<b>private</b>"],
      ["fileURLs", [{ path: "/tmp/private", url: "file:///tmp/private" }]],
    ])) {
      const { session, calls } = fixture({
        scope: "clipboard",
        format,
        accessBehavior: "ask",
        clipboardData: value,
      });
      const params = {
        ...clipboardRead,
        clipboard: {
          format,
          ...(format === "types" || format === "base64" ? {} : { itemIndex: 0 }),
        },
        ...(format === "text" ? { includeAx: true } : {}),
      };
      const result = await session.callTool("macuse_observe", params);
      assert.equal(result.isError, false);
      assert.deepEqual(calls, [
        {
          method: "observe",
          params: { scope: "clipboard", clipboard: params.clipboard, cwd: process.cwd() },
        },
      ]);
      assert.deepEqual(result.structuredContent["clipboardData"], value);
      assert.ok(
        result.content.some(
          (block) =>
            block.type === "text" && block.text === JSON.stringify({ clipboardData: value }),
        ),
      );
      if (format === "text" || format === "html" || format === "fileURLs") {
        assert.doesNotMatch(JSON.stringify(result.content.at(-1)), /private/u);
        assert.doesNotMatch(JSON.stringify(result.details), /private/u);
      }
    }

    const { session } = fixture({ screenshot: { mimeType: "image/png", base64: screenshotData } });
    const png = await session.callTool("macuse_observe", {
      scope: "clipboard",
      clipboard: { format: "png" },
    });
    assert.deepEqual(
      png.content.find((part) => part.type === "image"),
      { type: "image", data: screenshotData, mimeType: "image/png" },
    );
  },
);

nodeTest(
  "clipboard observe rejects missing representations, window/capture options, and invalid saveImagePath",
  async () => {
    const { session, calls } = fixture({});
    for (const invalid of [
      { safetyNote: 1 },
      { clipboard: {} },
      { clipboard: undefined },
      { windowId: 3 },
      { pid: 4 },
      { app: "Fixture" },
      { displayId: 2 },
      { screenshot: true },
      { ocr: true },
      { rootRef: "e1" },
      { diffFromSnapshotId: "s" },
      { includeBrowserMetadata: false },
      { annotate: false },
      { cropRef: "e1" },
      { cropRect: { x: 0, y: 0, width: 1, height: 1 } },
      { scope: "display" },
      { clipboard: { format: "text", outputPath: "/tmp/unused" } },
      { clipboard: { format: "html", itemIndex: -1 } },
    ]) {
      const result = await session.callTool("macuse_observe", { ...clipboardRead, ...invalid });
      assert.equal(result.details.macuse["outcome"], "not_dispatched", JSON.stringify(invalid));
    }
    for (const clipboard of [
      { format: "text" },
      { format: "rtf" },
      { format: "png", outputPath: "out.png" },
      { uti: "public.png" },
    ]) {
      const result = assertStructured(
        await session.callTool("macuse_observe", {
          scope: "clipboard",
          clipboard,
          saveImagePath: "saved.png",
        }),
      );
      assert.equal(result.outcome, "not_dispatched", JSON.stringify(clipboard));
      assert.match(result.error?.message ?? "", /saveImagePath.*png/u);
    }
    assert.equal(calls.length, 0);
    const valid = validatedInput("macuse_observe", {
      scope: "clipboard",
      clipboard: { format: "png" },
      saveImagePath: "saved.png",
    });
    assert.equal(valid["saveImagePath"], "saved.png");
    assert.equal(valid["screenshot"], undefined);
  },
);

nodeTest(
  "global actions dispatch without a window and preserve targets in mixed batches",
  async () => {
    const globalActions = [
      {
        type: "clipboard_write",
        items: [{ text: "one", html: "<p>one</p>" }, { fileURL: "/tmp/two" }],
      },
      { type: "open_url", url: "example:hello" },
      { type: "open_file", path: "/tmp/document", application: "fixture.id" },
      {
        type: "run_shortcut",
        shortcut: "Fixture",
        inputPaths: ["/tmp/in"],
        outputPath: "/tmp/out",
      },
      { type: "app_quit", app: "Fixture" },
      { type: "run_applescript", script: "return 1" },
      { type: "run_jxa", script: "1 + 1" },
      { type: "key", key: "a" },
    ];
    const pinnedActions = [
      { type: "hover", x: 1, y: 2 },
      { type: "switch_tab", tabIndex: 2 },
      { type: "window_fullscreen", fullscreen: true },
    ];
    const { session, calls } = fixture({});
    assert.equal((await session.callTool("macuse_act", { actions: globalActions })).isError, false);
    const mixed = [press, ...globalActions, ...pinnedActions];
    const target = { windowId: 3, snapshotId: "pinned", observeAfter: true };
    assert.equal(
      (await session.callTool("macuse_act", { ...target, actions: mixed })).isError,
      false,
    );
    assert.deepEqual(calls, [
      { method: "act", params: { ...actionDefaults, actions: globalActions } },
      { method: "act", params: { ...actionDefaults, ...target, actions: mixed } },
    ]);
  },
);

nodeTest(
  "global-only follow-up observation and malformed global actions are refused before dispatch",
  async () => {
    const { session, calls } = fixture({});
    const action = { type: "clipboard_write", items: [{ text: "private" }] };
    for (const invalid of [
      { action, observeAfter: true },
      { action, screenshotAfter: true },
      { action, saveImagePath: "after.png" },
      { action, ocrAfter: true },
      { action, ocrAfter: "text" },
      { action, settleMs: 100 },
      { action: { type: "sleep", ms: 10 }, settleMs: 100 },
      { action, observeOptions: { interactiveOnly: true } },
      { action, observeOptions: { cropRect } },
      { action, observeOptions: { includeBrowserMetadata: true } },
      { actions: [action, { type: "clipboard_write", items: [{}] }] },
      { action: { type: "clipboard_write", items: [] } },
      { action: { type: "run_shortcut" } },
      { action: { type: "open_file" } },
      { action: { type: "open_url" } },
    ]) {
      const result = await session.callTool("macuse_act", { ...invalid });
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
      assert.doesNotMatch(JSON.stringify(result.content), /private/u);
    }
    assert.equal(calls.length, 0);

    const launch = { type: "launch_app", app: "Fixture" };
    for (const valid of [
      { action: { type: "sleep", ms: 10 }, settleMs: 0 },
      { actions: [action, launch], observeAfter: true },
      { actions: [launch, { type: "sleep", ms: 10 }], settleMs: 100 },
      { windowId: 7, action, settleMs: 100 },
      { windowId: 7, action, screenshotAfter: true },
      { snapshotId: "snap-1", action, ocrAfter: true },
      { snapshotId: "snap-1", action: { type: "open_url", url: "example:hello" }, settleMs: 100 },
    ]) {
      assert.equal((await session.callTool("macuse_act", valid)).isError, false);
    }
  },
);

nodeTest(
  "select_menu forwards exact path titles and refuses malformed paths before dispatch",
  async () => {
    const { session, calls } = fixture({ steps: [{ status: "ok" }] });
    for (const path of [["File"], ["File", ""], ["File", 7], "File › Export"]) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        snapshotId: "s",
        actions: [press, { type: "select_menu", path }],
      });
      assert.equal(result.isError, true, JSON.stringify(path));
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }
    assert.equal(calls.length, 0);

    const action = { type: "select_menu", path: ["File", "Export", "PDF..."] };
    const ok = await session.callTool("macuse_act", { windowId: 7, action });
    assert.equal(ok.isError, false, JSON.stringify(ok.content));
    assert.deepEqual(calls, [
      { method: "act", params: { windowId: 7, ...actionDefaults, actions: [action] } },
    ]);
  },
);

nodeTest(
  "clipboard waits validate standalone and in-batch targets and reject mixed options",
  async () => {
    const condition = { kind: "clipboard_changed" };
    const previous = { ...condition, changeCount: 0 };
    const present = { kind: "window_present" };
    const observation = { scope: "clipboard", changeCount: 1 };
    const { session, calls } = fixture({ matched: true, observation });

    for (const invalid of [
      { ...condition, changeCount: 1.5 },
      { ...condition, ref: "e1" },
      { ...condition, text: "secret" },
      { ...present, changeCount: 0 },
      { kind: "anyOf", conditions: [present, condition] },
    ]) {
      const result = await session.callTool("macuse_act", {
        windowId: 7,
        actions: [
          { type: "sleep", ms: 0 },
          { type: "wait", condition: invalid },
        ],
      });
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }
    for (const invalid of [
      { scope: "clipboard", condition: present },
      { scope: "window" },
      { windowId: 7 },
      { app: "Fixture" },
      { snapshotId: "s" },
      { includeAx: true },
      { screenshot: true },
      { ocr: true },
      { saveImagePath: "unused.png" },
    ]) {
      const result = await session.callTool("macuse_wait", { condition, ...invalid });
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
    }
    assert.equal(calls.length, 0);

    for (const input of [
      { condition },
      { scope: "clipboard", condition: previous, timeoutMs: 500 },
    ]) {
      const result = assertStructured(await session.callTool("macuse_wait", input));
      assert.deepEqual(result["observation"], observation);
      assert.deepEqual(calls.at(-1), { method: "wait", params: input });
    }

    const wait = { type: "wait", condition: previous };
    const sleep = { type: "sleep", ms: 0 };
    const pin = { type: "wait", condition: { kind: "window_present", snapshotId: "s" } };
    const read = { type: "read_text", ref: { role: "AXTextArea" } };
    for (const input of [
      { actions: [sleep, wait] },
      { app: "Fixture", windowTitle: "Draft", actions: [wait, read] },
      { actions: [pin, wait, read] },
    ]) {
      assert.deepEqual(validatedInput("macuse_act", input), { ...input, allowFocus: false });
    }
    for (const input of [
      { actions: [wait, read] },
      { actions: [wait, { type: "wait", condition: present }] },
      { action: wait, observeAfter: true },
    ]) {
      assert.throws(() => validatedInput("macuse_act", input), /windowId/u);
    }
  },
);

nodeTest(
  "non-window AX scopes forward valid observations and refuse window, geometry, or invalid owner options",
  async () => {
    const { session, calls } = fixture({
      scope: "menus",
      elements: [],
      snapshotId: "surface-snapshot",
    });
    for (const scope of ["extras", "dock", "notifications", "menus"]) {
      const invalidList = [
        { windowId: 7 },
        { displayId: 1 },
        { cropRect },
        { cropRef: "e1", snapshotId: "s" },
        { annotate: true },
        { diffFromSnapshotId: "baseline" },
        { includeBrowserMetadata: true },
        ...(scope === "dock" || scope === "notifications" ? [{ app: "Finder" }, { pid: 42 }] : []),
      ];
      for (const invalid of invalidList) {
        const result = await session.callTool("macuse_observe", { scope, ...invalid });
        assert.equal(result.isError, true, `${scope} ${JSON.stringify(invalid)}`);
        assert.equal(result.details.macuse["dispatched"], false);
        assert.equal(result.details.macuse["outcome"], "not_dispatched");
        if (scope === "dock" || scope === "notifications") {
          if ("app" in invalid || "pid" in invalid) {
            assert.match(
              result.content[0]?.type === "text" ? result.content[0].text : "",
              /does not take pid or app/u,
            );
          }
        }
      }
    }
    assert.equal(calls.length, 0);

    const validInputs = [
      { scope: "extras", screenshot: false, ocr: false },
      { scope: "extras", app: "Fixture" },
      { scope: "extras", pid: 42 },
      { scope: "dock", includeBounds: true, query: "Finder" },
      { scope: "notifications", compact: true, maxDepth: 12 },
      { scope: "menus", screenshot: false, ocr: false },
      { scope: "menus", app: "Fixture" },
      { scope: "menus", pid: 42 },
    ];
    for (const input of validInputs) {
      const result = await session.callTool("macuse_observe", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.equal(result.details.macuse["snapshotId"], "surface-snapshot");
    }
    assert.deepEqual(
      calls,
      validInputs.map((params) => ({ method: "observe", params })),
    );
  },
);

nodeTest(
  "wait forwards child-window selectors and surface element conditions and refuses invalid targets",
  async () => {
    const { session, calls } = fixture({ matched: true });
    const condition = { kind: "element_present" };
    for (const scope of ["extras", "menus", "dock", "notifications"]) {
      for (const invalid of [
        ...["window_present", "window_absent", "title_contains", "document_contains"].map(
          (kind) => ({ condition: { kind, text: "Fixture" } }),
        ),
        { windowId: 7 },
        ...(scope === "dock" || scope === "notifications" ? [{ pid: 42 }, { app: "Fixture" }] : []),
      ]) {
        const result = await session.callTool("macuse_wait", { scope, condition, ...invalid });
        assert.equal(result.details.macuse["outcome"], "not_dispatched", JSON.stringify(invalid));
      }
    }
    assert.equal(calls.length, 0);

    const validInputs = [
      { windowId: 42, condition: { kind: "window_present", role: "AXSheet", title: "Save" } },
      { pid: 42, condition: { kind: "window_absent", role: "AXPopover" } },
      { scope: "extras", app: "Fixture", condition: { kind: "element_enabled" } },
      { scope: "menus", pid: 42, condition: { kind: "element_absent", title: "Copy" } },
      { scope: "dock", condition: { kind: "element_present", role: "AXDockItem" } },
      { scope: "notifications", condition: { kind: "element_value", value: "Ready" } },
      { condition: { kind: "element_absent", ref: "e2", snapshotId: "surface-snapshot" } },
    ];
    for (const input of validInputs) {
      assert.equal((await session.callTool("macuse_wait", input)).isError, false);
    }
    assert.deepEqual(
      calls,
      validInputs.map((params) => ({ method: "wait", params })),
    );
  },
);

nodeTest(
  "surface actions and settle sleep forward snapshotId without windowId and preserve settle evidence",
  async () => {
    const settle = { reason: "quiet", elapsedMs: 105 };
    const { session, calls } = fixture({ steps: [{ status: "ok" }], settle });
    const surfaceBatches = [
      [press, { type: "sleep", ms: 25 }],
      [
        { type: "key", ref: "e3", key: "return" },
        { type: "set_value", ref: "e3", value: "Reply text" },
        { type: "set_selected_text", ref: "e3", text: "!" },
        { type: "focus_element", ref: "e3" },
        { type: "scroll_to_visible", ref: "e3" },
        { type: "action", ref: "e4", name: "AXPress" },
      ],
    ];
    for (const actions of surfaceBatches) {
      const result = await session.callTool("macuse_act", {
        snapshotId: "surface-snapshot",
        actions,
      });
      assert.equal(result.isError, false, JSON.stringify(result.content));
    }
    const settled = await session.callTool("macuse_act", {
      snapshotId: "dock-snapshot",
      action: { type: "sleep", ms: 1 },
      settleMs: 100,
    });
    assert.equal(settled.isError, false, JSON.stringify(settled.content));
    assert.deepEqual(settled.details.macuse["settle"], settle);
    assert.deepEqual(calls, [
      {
        method: "act",
        params: { ...actionDefaults, snapshotId: "surface-snapshot", actions: surfaceBatches[0] },
      },
      {
        method: "act",
        params: { ...actionDefaults, snapshotId: "surface-snapshot", actions: surfaceBatches[1] },
      },
      {
        method: "act",
        params: {
          ...actionDefaults,
          snapshotId: "dock-snapshot",
          actions: [{ type: "sleep", ms: 1 }],
          settleMs: 100,
        },
      },
    ]);
  },
);
