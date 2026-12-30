import assert from "node:assert/strict";
import nodeTest from "node:test";
import { join } from "node:path";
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

nodeTest("new global and window actions dispatch without legacy options", async () => {
  const { session, calls } = fixture({});
  const global = [
    { type: "app_quit", app: "Fixture" },
    { type: "run_applescript", script: "return 1" },
    { type: "run_jxa", script: "1 + 1" },
    { type: "key", key: "a" },
  ];
  const pinned = [
    { type: "hover", x: 1, y: 2 },
    { type: "switch_tab", tabIndex: 2 },
    { type: "window_fullscreen", fullscreen: true },
  ];
  await session.callTool("macuse_act", { actions: global });
  await session.callTool("macuse_act", { windowId: 7, actions: pinned, allowFocus: false });
  assert.deepEqual(calls, [
    { method: "act", params: { ...actionDefaults, actions: global } },
    {
      method: "act",
      params: { ...actionDefaults, windowId: 7, actions: pinned },
    },
  ]);
});

nodeTest(
  "native file, shortcut and clipboard requests use the per-call working directory",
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

nodeTest("clipboard types, base64 and inline PNG need no note or output file", async () => {
  for (const [format, clipboardData] of /** @type {const} */ ([
    ["types", ["public.png"]],
    ["base64", screenshotData],
  ])) {
    const { session, calls } = fixture({ clipboardData });
    const result = await session.callTool("macuse_observe", {
      scope: "clipboard",
      clipboard: { format },
    });
    assert.deepEqual(calls[0]?.params["clipboard"], { format });
    assert.deepEqual(result.structuredContent["clipboardData"], clipboardData);
  }
  const { session } = fixture({ screenshot: { mimeType: "image/png", base64: screenshotData } });
  const result = await session.callTool("macuse_observe", {
    scope: "clipboard",
    clipboard: { format: "png" },
  });
  assert.deepEqual(
    result.content.find((part) => part.type === "image"),
    { type: "image", data: screenshotData, mimeType: "image/png" },
  );
});

nodeTest(
  "clipboard reads require a representation and reject window or capture parameters",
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
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "clipboard data reaches the model as inert JSON separate from the evidence footer",
  async () => {
    for (const format of ["text", "html", "fileURLs"]) {
      const value =
        format === "fileURLs"
          ? [{ path: "/tmp/private", url: "file:///tmp/private" }]
          : "<b>private</b>";
      const { session, calls } = fixture({
        scope: "clipboard",
        format,
        accessBehavior: "ask",
        clipboardData: value,
      });
      const params = { ...clipboardRead, clipboard: { format, itemIndex: 0 } };
      const result = await session.callTool("macuse_observe", params);
      assert.deepEqual(calls, [{ method: "observe", params: { ...params, cwd: process.cwd() } }]);
      assert.equal(result.isError, false);
      assert.ok(
        result.content.some(
          (block) =>
            block.type === "text" && block.text === JSON.stringify({ clipboardData: value }),
        ),
      );
      assert.doesNotMatch(JSON.stringify(result.content.at(-1)), /private/u);
      assert.doesNotMatch(JSON.stringify(result.details), /private/u);
    }
  },
);

nodeTest(
  "global actions dispatch without a window and preserve targets in mixed batches",
  async () => {
    const actions = [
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
    ];
    const { session, calls } = fixture({});
    assert.equal((await session.callTool("macuse_act", { actions })).isError, false);
    assert.deepEqual(calls[0]?.params, {
      ...actionDefaults,
      actions,
    });
    const mixed = [press, ...actions, press];
    const target = { windowId: 3, snapshotId: "pinned", observeAfter: true };
    assert.equal(
      (await session.callTool("macuse_act", { ...target, actions: mixed })).isError,
      false,
    );
    assert.deepEqual(calls[1]?.params, {
      ...actionDefaults,
      ...target,
      actions: mixed,
    });
  },
);

nodeTest(
  "global-only follow-up observation and invalid clipboard items are refused before dispatch",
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
      { action: { type: "run_shortcut", shortcut: "Fixture" }, settleMs: 100 },
      { action: { type: "open_url", url: "example:hello" }, settleMs: 100 },
      { action: { type: "open_file", path: "/tmp/doc" }, settleMs: 100 },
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
    assert.deepEqual(calls, []);
    assert.equal(
      (
        await session.callTool("macuse_act", {
          action: { type: "sleep", ms: 10 },
          settleMs: 0,
        })
      ).isError,
      false,
    );
    const launch = { type: "launch_app", app: "Fixture" };
    for (const batch of [
      [action, launch],
      [launch, { type: "sleep", ms: 10 }],
    ]) {
      assert.equal(
        (
          await session.callTool("macuse_act", {
            actions: batch,
            observeAfter: true,
          })
        ).isError,
        false,
      );
      assert.equal(
        (
          await session.callTool("macuse_act", {
            actions: batch,
            settleMs: 100,
          })
        ).isError,
        false,
      );
    }
    for (const targeted of [
      { windowId: 7, action: { type: "sleep", ms: 10 }, observeAfter: true },
      { windowId: 7, action: { type: "sleep", ms: 10 }, settleMs: 100 },
      { windowId: 7, action, settleMs: 100 },
      { snapshotId: "snap-1", action: { type: "open_url", url: "example:hello" }, settleMs: 100 },
      { windowId: 7, action, screenshotAfter: true },
      { snapshotId: "snap-1", action, ocrAfter: true },
    ]) {
      assert.equal((await session.callTool("macuse_act", { ...targeted })).isError, false);
    }
  },
);

nodeTest("the session forwards select_menu without rewriting path titles", async () => {
  const { session, calls } = fixture({ steps: [{ status: "ok" }] });
  const action = { type: "select_menu", path: ["File", "Export", "PDF..."] };
  const result = await session.callTool("macuse_act", {
    windowId: 7,

    action,
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls, [
    {
      method: "act",
      params: {
        windowId: 7,
        ...actionDefaults,
        actions: [action],
      },
    },
  ]);
});

nodeTest("an invalid select_menu path refuses the whole batch before dispatch", async () => {
  const { session, calls } = fixture({});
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
  assert.deepEqual(calls, []);
});

nodeTest(
  "the session forwards extras observations without a target or with an owner filter",
  async () => {
    const { session, calls } = fixture({
      scope: "extras",
      elements: [],
      snapshotId: "extras-snapshot",
    });
    const inputs = [
      { scope: "extras", screenshot: false, ocr: false },
      { scope: "extras", app: "Fixture" },
      { scope: "extras", pid: 42 },
    ];
    for (const input of inputs) {
      const result = await session.callTool("macuse_observe", input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.equal(result.details.macuse["snapshotId"], "extras-snapshot");
    }
    assert.deepEqual(
      calls,
      inputs.map((params) => ({ method: "observe", params })),
    );
  },
);

nodeTest(
  "extras observations refuse a window, display, or geometry request before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const [field, value] of /** @type {const} */ ([
      ["windowId", 7],
      ["displayId", 1],

      ["cropRect", cropRect],
      ["annotate", true],
    ])) {
      const result = await session.callTool("macuse_observe", { scope: "extras", [field]: value });
      assert.equal(result.isError, true, field);
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
      assert.ok(result.content.some((line) => line.type === "text" && line.text.includes(field)));
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest(
  "the session forwards extras press and action without window or owner arguments",
  async () => {
    const { session, calls } = fixture({ steps: [{ status: "ok" }] });
    const actions = [press, { type: "action", ref: "e2", name: "AXPress" }];
    const params = { snapshotId: "extras-snapshot", actions };
    const result = await session.callTool("macuse_act", params);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(calls, [
      {
        method: "act",
        params: { ...actionDefaults, ...params },
      },
    ]);
  },
);

nodeTest("clipboard waits take an optional count without targeting a window", async () => {
  const condition = { kind: "clipboard_changed" };
  const previous = { ...condition, changeCount: 0 };
  const observation = { scope: "clipboard", changeCount: 1 };
  const { session, calls } = fixture({ matched: true, observation });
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
    { actions: [wait, { type: "wait", condition: { kind: "window_present" } }] },
    { action: wait, observeAfter: true },
  ]) {
    assert.throws(() => validatedInput("macuse_act", input), /windowId/u);
  }
});

nodeTest("clipboard waits reject mixed scopes and content options before dispatch", async () => {
  const { session, calls } = fixture({});
  const condition = { kind: "clipboard_changed" };
  const present = { kind: "window_present" };
  for (const invalid of [
    { ...condition, changeCount: 1.5 },
    { ...condition, ref: "e1" },
    { ...condition, text: "secret" },
    { ...present, changeCount: 0 },
    { kind: "anyOf", conditions: [present, condition] },
  ]) {
    const actions = [
      { type: "sleep", ms: 0 },
      { type: "wait", condition: invalid },
    ];
    const result = await session.callTool("macuse_act", { windowId: 7, actions });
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
  assert.deepEqual(calls, []);
});

nodeTest("wait forwards child-window selectors and surface element conditions", async () => {
  const { session, calls } = fixture({ matched: true });
  const inputs = [
    { windowId: 42, condition: { kind: "window_present", role: "AXSheet", title: "Save" } },
    { pid: 42, condition: { kind: "window_absent", role: "AXPopover" } },
    { scope: "extras", app: "Fixture", condition: { kind: "element_enabled" } },
    { scope: "menus", pid: 42, condition: { kind: "element_absent", title: "Copy" } },
    { scope: "dock", condition: { kind: "element_present", role: "AXDockItem" } },
    { scope: "notifications", condition: { kind: "element_value", value: "Ready" } },
    { condition: { kind: "element_absent", ref: "e2", snapshotId: "surface-snapshot" } },
  ];
  for (const input of inputs) {
    assert.equal((await session.callTool("macuse_wait", input)).isError, false);
  }
  assert.deepEqual(
    calls,
    inputs.map((params) => ({ method: "wait", params })),
  );
});

nodeTest("surface waits refuse window conditions and invalid targets before dispatch", async () => {
  const { session, calls } = fixture({});
  const condition = { kind: "element_present" };
  for (const scope of ["extras", "menus", "dock", "notifications"]) {
    for (const invalid of [
      ...["window_present", "window_absent", "title_contains", "document_contains"].map((kind) => ({
        condition: { kind, text: "Fixture" },
      })),
      { windowId: 7 },
      ...(scope === "dock" || scope === "notifications" ? [{ pid: 42 }, { app: "Fixture" }] : []),
    ]) {
      const result = await session.callTool("macuse_wait", { scope, condition, ...invalid });
      assert.equal(result.details.macuse["outcome"], "not_dispatched", JSON.stringify(invalid));
    }
  }
  assert.deepEqual(calls, []);
});

nodeTest("the session forwards dock, notifications, and menus surface observations", async () => {
  const { session, calls } = fixture({
    scope: "menus",
    elements: [],
    snapshotId: "surface-snapshot",
  });
  const inputs = [
    { scope: "dock", includeBounds: true, query: "Finder" },
    { scope: "notifications", compact: true, maxDepth: 12 },
    { scope: "menus", screenshot: false, ocr: false },
    { scope: "menus", app: "Fixture" },
    { scope: "menus", pid: 42 },
  ];
  for (const input of inputs) {
    const result = await session.callTool("macuse_observe", input);
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(result.details.macuse["snapshotId"], "surface-snapshot");
  }
  assert.deepEqual(
    calls,
    inputs.map((params) => ({ method: "observe", params })),
  );
});

nodeTest(
  "all four non-window AX scopes refuse window, display, geometry, diff, and browser options",
  async () => {
    const { session, calls } = fixture({});
    for (const scope of ["extras", "dock", "notifications", "menus"]) {
      for (const invalid of [
        { windowId: 7 },
        { displayId: 1 },
        { cropRect },
        { cropRef: "e1", snapshotId: "s" },
        { annotate: true },
        { diffFromSnapshotId: "baseline" },
        { includeBrowserMetadata: true },
      ]) {
        const result = await session.callTool("macuse_observe", { scope, ...invalid });
        assert.equal(result.isError, true, `${scope} ${JSON.stringify(invalid)}`);
        assert.equal(result.details.macuse["dispatched"], false);
        assert.equal(result.details.macuse["outcome"], "not_dispatched");
      }
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("dock and notifications refuse app and pid owner filters before dispatch", async () => {
  const { session, calls } = fixture({});
  for (const scope of ["dock", "notifications"]) {
    for (const filter of [{ app: "Finder" }, { pid: 42 }]) {
      const result = await session.callTool("macuse_observe", { scope, ...filter });
      assert.equal(result.isError, true, `${scope} ${JSON.stringify(filter)}`);
      assert.equal(result.details.macuse["dispatched"], false);
      assert.equal(result.details.macuse["outcome"], "not_dispatched");
      assert.match(
        result.content[0]?.type === "text" ? result.content[0].text : "",
        /does not take pid or app/,
      );
    }
  }
  assert.deepEqual(calls, []);
});

nodeTest("the session forwards surface actions with snapshotId without windowId", async () => {
  const { session, calls } = fixture({ steps: [{ status: "ok" }] });
  const surfaceActions = [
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
  for (const actions of surfaceActions) {
    const result = await session.callTool("macuse_act", {
      snapshotId: "surface-snapshot",
      actions,
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.params["actions"], surfaceActions[0]);
  assert.deepEqual(calls[1]?.params["actions"], surfaceActions[1]);
});

nodeTest(
  "surface sleep with settleMs forwards snapshotId without windowId and preserves settle evidence",
  async () => {
    const settle = { reason: "quiet", elapsedMs: 105 };
    const { session, calls } = fixture({ steps: [{ type: "sleep", status: "ok" }], settle });
    const result = await session.callTool("macuse_act", {
      snapshotId: "dock-snapshot",
      action: { type: "sleep", ms: 1 },
      settleMs: 100,
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.params, {
      snapshotId: "dock-snapshot",
      ...actionDefaults,
      actions: [{ type: "sleep", ms: 1 }],
      settleMs: 100,
    });
    assert.deepEqual(result.details.macuse["settle"], settle);
  },
);

nodeTest(
  "clipboard observation rejects saveImagePath unless format is png without outputPath",
  async () => {
    const { session, calls } = fixture({});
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
    assert.deepEqual(calls, []);
    const valid = validatedInput("macuse_observe", {
      scope: "clipboard",
      clipboard: { format: "png" },
      saveImagePath: "saved.png",
    });
    assert.equal(valid["saveImagePath"], "saved.png");
    assert.equal(valid["screenshot"], undefined);
  },
);

nodeTest("clipboard observe accepts includeAx: true without forwarding it", async () => {
  const { session, calls } = fixture({ clipboardData: "hello" });
  const result = await session.callTool("macuse_observe", {
    scope: "clipboard",
    clipboard: { format: "text" },
    includeAx: true,
  });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.deepEqual(calls, [
    {
      method: "observe",
      params: { scope: "clipboard", clipboard: { format: "text" }, cwd: process.cwd() },
    },
  ]);
});
