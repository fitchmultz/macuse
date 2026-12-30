import assert from "node:assert/strict";
import nodeTest from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as renderUtils from "../../extensions/macuse-render-utils.ts";
import { renderCard } from "./pi-tool-cards.test-support.mjs";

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
