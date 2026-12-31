import assert from "node:assert/strict";
import nodeTest from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { clipLiteralInline } from "../../extensions/macuse-render-utils.ts";
import { renderCard } from "./pi-tool-cards.test-support.mjs";

/**
 * @param {Record<string, unknown>} macuse
 * @param {{ isError?: boolean, jsonFooter?: boolean, content?: Array<{ type: string, text?: string }> }} [options]
 */
const cardResult = (macuse, { isError = false, jsonFooter = false, content } = {}) => ({
  content: content ?? (jsonFooter ? [{ type: "text", text: JSON.stringify(macuse) }] : []),
  details: { macuse },
  isError,
});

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

nodeTest("observe and wait call cards render role, query/text, matchMode, and filters", () => {
  const cases = /** @type {const} */ ([
    [
      "macuse_observe",
      { windowId: 7, role: "AXButton", query: " Save ", matchMode: "exact" },
      /AXButton exact:" Save "/u,
      undefined,
    ],
    [
      "macuse_observe",
      { scope: "dock", role: "AXDockItem", query: "Finder", matchMode: "contains" },
      /Dock AXDockItem "Finder"/u,
      /contains:/u,
    ],
    ["macuse_observe", { windowId: 7, query: "" }, /""/u, undefined],
    ["macuse_observe", { windowId: 7 }, /window #7/u, /""/u],
    [
      "macuse_observe",
      {
        windowId: 7,
        diffFromSnapshotId: "s1",
        role: "AXButton",
        query: "Save",
        matchMode: "exact",
      },
      /AX diff AXButton exact:"Save"/u,
      undefined,
    ],
    [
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
      /text e1 0\.\.12 AXButton exact:"Save"/u,
      undefined,
    ],
    [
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
      /text e1 0\.\.12/u,
      /AXButton/u,
    ],
    [
      "macuse_wait",
      {
        windowId: 7,
        condition: { kind: "element_present", role: "AXButton", text: "Save", matchMode: "exact" },
      },
      /element_present AXButton exact:"Save"/u,
      undefined,
    ],
    [
      "macuse_wait",
      {
        scope: "menus",
        condition: { kind: "element_enabled", text: "Export", matchMode: "prefix" },
      },
      /open menus element_enabled prefix:"Export"/u,
      undefined,
    ],
    [
      "macuse_wait",
      {
        condition: {
          kind: "element_enabled",
          role: "AXButton",
          text: "Retry",
          matchMode: "prefix",
          within: { role: "AXRow", text: "Staging" },
        },
      },
      /element_enabled AXButton prefix:"Retry" in AXRow exact:"Staging"/u,
      undefined,
    ],
  ]);
  for (const [tool, args, match, forbid] of cases) {
    const card = renderCard(tool, args, undefined, { width: 150 });
    assert.match(card, match);
    if (forbid !== undefined) {
      assert.doesNotMatch(card, forbid);
    }
  }
});

nodeTest("wait and observe cards flag truncation, condition matches, and bounded evidence", () => {
  const statusCases = /** @type {const} */ ([
    [
      "macuse_wait",
      { scope: "menus", condition: { kind: "element_absent" } },
      { matched: false, observation: { truncated: true } },
      /open menus[\s\S]*Condition not met \[truncated\]/u,
      undefined,
    ],
    [
      "macuse_wait",
      { windowId: 7, condition: { kind: "window_present", role: "AXSheet" } },
      { matched: true, observation: { truncated: true } },
      /window_present AXSheet/u,
      /\[truncated\]/u,
    ],
    [
      "macuse_wait",
      { windowId: 7, condition: { kind: "element_present", role: "AXButton" } },
      {
        matched: false,
        observation: {
          window: { windowId: 7 },
          truncated: true,
          truncatedReasons: ["visit_limit", "timeout"],
        },
      },
      /Condition not met \[truncated: visit_limit, timeout\]/u,
      undefined,
    ],
    [
      "macuse_observe",
      { windowId: 7, query: "Authorize" },
      { window: { windowId: 7 }, truncated: true, truncatedReasons: ["visit_limit"] },
      /\[truncated: visit_limit\]/u,
      undefined,
    ],
    [
      "macuse_observe",
      { windowId: 7 },
      { window: { windowId: 7 }, truncated: true },
      /\[truncated\]/u,
      undefined,
    ],
    [
      "macuse_wait",
      {
        app: "Fixture",
        windowTitle: "Report",
        windowTitleMatchMode: "prefix",
        condition: { kind: "window_title", text: "Saved" },
      },
      { matched: true },
      /Fixture.*prefix:"Report".*window_title "Saved"[\s\S]*✓ condition met/u,
      /matched #/u,
    ],
    [
      "macuse_wait",
      {
        windowId: 7,
        condition: { kind: "window_url", text: "https://app.example/", matchMode: "prefix" },
      },
      { matched: true },
      /window_url prefix:"https:\/\/app\.example\/"/u,
      undefined,
    ],
    [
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
        matched: true,
        matchedIndex: 1,
        matchedCondition: { kind: "window_url", text: "/complete" },
        observation: { window: { windowId: 7 } },
      },
      /anyOf \(3 conditions\)[\s\S]*✓ condition met · matched #1 \(window_url\)/u,
      undefined,
    ],
  ]);
  for (const [tool, args, macuse, match, forbid] of statusCases) {
    const card = renderCard(tool, args, cardResult(macuse), { width: 120 });
    assert.match(card, match);
    if (forbid !== undefined) {
      assert.doesNotMatch(card, forbid);
    }
  }

  const uiChanged = renderCard(
    "macuse_wait",
    {
      windowId: 7,
      condition: { kind: "ui_changed", snapshotId: "baseline", ref: "e2", role: "AXButton" },
    },
    cardResult(
      {
        tool: "macuse_wait",
        isError: false,
        matched: true,
        observation: {
          diff: { fromSnapshotId: "baseline", changed: [{ value: "large changed record" }] },
        },
      },
      { jsonFooter: true },
    ),
    { expanded: true, width: 120 },
  );
  assert.match(
    uiChanged,
    /UI change AXButton e2 since baseline[\s\S]*"fromSnapshotId": "baseline"/u,
  );
  assert.doesNotMatch(uiChanged, /large changed record/u);

  const longAnchor = `Ready${"x".repeat(500)}`;
  const ocrCondition = { kind: "ocr_absent", text: "Card", sameColumnAs: longAnchor };
  for (const matched of [false, true]) {
    const card = renderCard(
      "macuse_wait",
      { condition: ocrCondition },
      cardResult({ matched, observation: matched ? { ocrMatchCount: 0 } : {} }),
      { width: 120 },
    );
    assert.match(card, /ocr_absent exact:"Card" column:"Ready/u);
    assert.doesNotMatch(card, /x{25}/u);
    assert.equal(card.includes("0 matches"), matched);
    assert.equal(card.includes("Condition not met"), !matched);
  }

  const matchedOcr = { ...ocrCondition, kind: "ocr_present" };
  const expandedOcr = renderCard(
    "macuse_wait",
    { condition: { kind: "anyOf", conditions: [matchedOcr, { kind: "window_absent" }] } },
    cardResult(
      {
        tool: "macuse_wait",
        isError: false,
        matched: true,
        matchedIndex: 0,
        matchedCondition: matchedOcr,
        observation: { ocrMatchCount: 1, ocrMatch: { text: "Card" } },
      },
      { jsonFooter: true },
    ),
    { expanded: true, width: 180 },
  );
  assert.match(
    expandedOcr,
    /matched #0 \(ocr_present\) exact:"Card" column:"Ready[\s\S]*OCR: 1 match\]/u,
  );
  assert.doesNotMatch(expandedOcr, /x{25}/u);

  const longWithin = {
    kind: "element_present",
    role: "AXButton",
    within: { role: "AXGroup", text: `Staging ${"x".repeat(5000)}` },
  };
  const expandedWithin = renderCard(
    "macuse_wait",
    { condition: { kind: "anyOf", conditions: [longWithin, { kind: "window_absent" }] } },
    cardResult(
      {
        tool: "macuse_wait",
        isError: false,
        matched: true,
        matchedIndex: 0,
        matchedCondition: longWithin,
      },
      { jsonFooter: true },
    ),
    { expanded: true },
  );
  assert.match(expandedWithin, /matched #0 \(element_present\)[\s\S]*Staging/u);
  assert.doesNotMatch(expandedWithin, /x{25}/u);
});

nodeTest(
  "non-window surface cards identify scopes, counts, and owners without duplicate labels",
  () => {
    const owner = { appName: "Fixture", pid: 42 };
    const surfaceCases = [
      {
        scope: "extras",
        call: /menu bar extras/u,
        elements: [
          { ...owner, ref: "e1", title: "First" },
          { ...owner, ref: "e2", title: "Second" },
        ],
        summary: /2 menu bar extras · Fixture · PID 42/u,
      },
      {
        scope: "dock",
        call: /Dock/u,
        elements: [{ ref: "e1", role: "AXDockItem", title: "Finder" }],
        summary: /1 Dock item/u,
      },
      {
        scope: "notifications",
        call: /Notification Center/u,
        elements: [],
        summary: /0 notification elements/u,
      },
      {
        scope: "menus",
        call: /open menus/u,
        elements: [
          { ...owner, ref: "e1", role: "AXMenu" },
          { ...owner, ref: "e2", role: "AXMenuItem", title: "Copy" },
        ],
        summary: /2 menu elements · Fixture · PID 42/u,
      },
    ];
    for (const item of surfaceCases) {
      const card = renderCard(
        "macuse_observe",
        { scope: item.scope },
        cardResult({ scope: item.scope, elements: item.elements }),
      );
      assert.match(card, item.call, item.scope);
      assert.match(card, item.summary, item.scope);
      assert.doesNotMatch(card, /window #/u, item.scope);
    }

    const menubar = renderCard(
      "macuse_observe",
      { scope: "menubar", windowId: 7, app: "Fixture", pid: 42 },
      cardResult({
        window: { ...owner, windowId: 7, title: "Main" },
        elements: [{ role: "AXMenuBarItem", ref: "e1" }],
      }),
    );
    assert.match(menubar, /menu bar · Fixture · PID 42[\s\S]*1 menu bar element/u);
    assert.doesNotMatch(menubar, /window #7/u);

    const display = renderCard(
      "macuse_observe",
      { scope: "display", displayId: 5, query: "Save" },
      cardResult({ scope: "display", displayId: 5 }),
    );
    assert.match(
      display,
      /macuse_observe[^\n]*display #5[^\n]*"Save"[\s\S]*✓ completed.*display #5/u,
    );
    assert.doesNotMatch(display, /macuse_observe[^\n]*display #5[^\n]*display/u);
  },
);

nodeTest("macuse_list cards format browsers, truncated scans, badges, role tags, and hints", () => {
  const discovery = renderCard(
    "macuse_list",
    { includeBrowserTabs: true, query: "Doc", matchMode: "prefix" },
    cardResult({
      browsers: [
        {
          browserId: "b1",
          browser: "Brave",
          tabs: [{ tabId: "72", index: 5, selected: true, title: "Project" }],
        },
      ],
      windows: [
        {
          appName: "Safari",
          windowId: 9,
          title: "Inbox",
          browser: { truncated: true, tabs: [{ index: 3, selected: false, title: "Notes" }] },
        },
      ],
      apps: [{}],
      displays: [{}],
      browserSetupHint: "No linked Chrome/Brave extension profile connected.",
      unavailable: [{ pid: 1 }],
    }),
    { width: 140 },
  );
  assert.match(discovery, /browser tabs.*prefix:"Doc"/u);
  assert.match(discovery, /1 browser · 1 window · 1 app · 1 display/u);
  assert.match(discovery, /Brave.*browser b1[\s\S]*tab 72 \[selected\] — Project/u);
  assert.match(
    discovery,
    /Safari.*window #9 — Inbox \[1 tab shown; scan incomplete\][\s\S]*tab index 3 — Notes/u,
  );
  assert.doesNotMatch(discovery, /tab index 5/u);
  assert.match(discovery, /No linked Chrome\/Brave extension profile connected/u);
  assert.match(discovery, /1 unavailable target/u);

  const states = renderCard(
    "macuse_list",
    {},
    cardResult({
      windows: [
        {
          windowId: 1,
          title: "Main",
          visibility: "on_screen",
          isFullScreen: false,
          axAccessible: true,
          browser: { truncated: false, tabs: [{ index: 1, selected: true, title: "API" }] },
        },
        { windowId: 2, title: "Small", visibility: "minimized" },
        { windowId: 3, title: "Background", visibility: "app_hidden" },
        { windowId: 4, title: "Other", visibility: "off_space", axAccessible: false },
        { windowId: 5, title: "Full", visibility: "on_screen", isFullScreen: true },
        { windowId: 101, role: "AXWindow", parentWindowId: null, title: "Host" },
        { windowId: 102, role: "AXSheet", parentWindowId: 101, title: "Save" },
        { windowId: 103, role: "AXPopover", parentWindowId: 101, title: "Info" },
        { windowId: 104, role: "AXPopover", parentWindowId: null, title: "Wi-Fi" },
      ],
    }),
    { expanded: true, width: 140 },
  );
  assert.match(states, /window #1 — Main/u);
  assert.doesNotMatch(states, /window #1[^\n]*scan incomplete/u);
  assert.match(states, /window #2 \[minimized\] — Small/u);
  assert.match(states, /window #3 \[hidden\] — Background/u);
  assert.match(states, /window #4 \[off-Space\] \[CG-only\] — Other/u);
  assert.match(states, /window #5 \[full-screen\] — Full/u);
  assert.match(states, /window #101 — Host/u);
  assert.match(states, /window #102 \[sheet of #101\] — Save/u);
  assert.match(states, /window #103 \[popover of #101\] — Info/u);
  assert.match(states, /window #104 \[popover\] — Wi-Fi/u);
});

nodeTest(
  "observe cards preview browser metadata, AX diffs, and text slices without raw records",
  () => {
    const browserMeta = {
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
    const browserArgs = { windowId: 7, includeAx: false, includeBrowserMetadata: true };
    const browserResult = cardResult(browserMeta, { jsonFooter: true });
    const browserCollapsed = renderCard("macuse_observe", browserArgs, browserResult);
    assert.match(browserCollapsed, /https:\/\/example\.com\/[\s\S]*1 tab shown; scan incomplete/u);
    assert.doesNotMatch(browserCollapsed, /Background tab/u);
    assert.match(
      renderCard("macuse_observe", browserArgs, browserResult, { expanded: true }),
      /Background tab[\s\S]*"url": null/u,
    );

    const baselineDiff = {
      fromSnapshotId: "baseline",
      baselineTruncated: false,
      added: [],
      removed: [],
      changed: [{ element: { ref: "e5", value: "a large element record" } }],
    };
    const diffMeta = { tool: "macuse_observe", isError: false, diff: baselineDiff };
    const diffSummary = "AX diff: 0 added, 0 removed, 1 changed\nChanged refs: e5";
    const diffResult = cardResult(diffMeta, {
      content: [
        { type: "text", text: diffSummary },
        { type: "text", text: JSON.stringify(diffMeta) },
      ],
    });
    for (const expanded of [false, true]) {
      const card = renderCard(
        "macuse_observe",
        { windowId: 7, diffFromSnapshotId: "baseline" },
        diffResult,
        { expanded },
      );
      assert.match(card, /0 added, 0 removed, 1 changed[\s\S]*Changed refs: e5/u);
      assert.doesNotMatch(card, /large element record|removalsUnknown/u);
    }

    const actDiffMeta = {
      tool: "macuse_act",
      isError: false,
      steps: [{ type: "press", status: "ok" }],
      diff: baselineDiff,
      observationAfter: { diff: baselineDiff },
    };
    const actDiff = renderCard(
      "macuse_act",
      {
        windowId: 7,
        action: { type: "press", ref: "e2" },
        observeOptions: { diffFromSnapshotId: "baseline" },
      },
      cardResult(actDiffMeta, {
        content: [
          { type: "text", text: diffSummary },
          { type: "text", text: JSON.stringify(actDiffMeta) },
        ],
      }),
      { expanded: true },
    );
    assert.match(actDiff, /0 added, 0 removed, 1 changed/u);
    assert.doesNotMatch(actDiff, /large element record/u);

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
    const timedOutResult = cardResult(timedOutMeta, {
      content: [
        { type: "text", text: "AX diff: 1 added, removals unknown (timed out), 0 changed" },
        { type: "text", text: JSON.stringify(timedOutMeta) },
      ],
    });
    for (const expanded of [false, true]) {
      const card = renderCard(
        "macuse_observe",
        { windowId: 7, diffFromSnapshotId: "baseline" },
        timedOutResult,
        { expanded, width: 120 },
      );
      assert.match(
        card,
        /\[truncated: timeout\][\s\S]*1 added, removals unknown \(timed out\), 0 changed/u,
      );
      assert.doesNotMatch(card, /large added record/u);
      assert.equal(card.includes('"additionsUnknown": true'), expanded);
      assert.equal(card.includes('"removalsUnknown": true'), expanded);
    }

    const sliceMeta = {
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
    const sliceCard = renderCard(
      "macuse_observe",
      { windowId: 7, snapshotId: "snap-1", rootRef: "e4", textRange: { location: 6, length: 7 } },
      cardResult(sliceMeta, {
        content: [
          { type: "text", text: "[e4] AXTextArea slice=6..13 chars=28 sel=6..8\n🦊 Beta" },
          { type: "text", text: JSON.stringify(sliceMeta) },
        ],
      }),
      { width: 100 },
    );
    assert.match(sliceCard, /text e4 6\.\.13[\s\S]*\[slice 6\.\.13 \/ 28 chars\][\s\S]*🦊 Beta/u);
  },
);

nodeTest(
  "collapsed clipboard and OCR cards redact payloads while preserving failures and artifacts",
  () => {
    const html = "<script>private clipboard text</script>";
    const clipArgs = {
      scope: "clipboard",
      clipboard: { format: "html" },
      safetyNote: `Read only ${html}`,
    };
    const clipMeta = { tool: "macuse_observe", scope: "clipboard", format: "html", isError: false };
    const clipResult = cardResult(clipMeta, {
      content: [
        { type: "text", text: JSON.stringify({ clipboardData: html }) },
        { type: "text", text: JSON.stringify(clipMeta) },
      ],
    });
    const clipCollapsed = renderCard("macuse_observe", clipArgs, clipResult);
    assert.match(clipCollapsed, /clipboard · html/iu);
    assert.doesNotMatch(clipCollapsed, /private clipboard/u);
    assert.doesNotMatch(
      renderCard("macuse_observe", clipArgs, { ...clipResult, details: undefined }),
      /private clipboard/u,
    );
    assert.match(
      renderCard("macuse_observe", clipArgs, clipResult, { expanded: true }),
      /private clipboard/u,
    );
    assert.match(
      renderCard(
        "macuse_observe",
        clipArgs,
        cardResult(
          { ...clipMeta, isError: true },
          { isError: true, content: [{ type: "text", text: "Cannot retrieve clipboard items." }] },
        ),
      ),
      /Cannot retrieve clipboard items/u,
    );

    const utiClip = renderCard(
      "macuse_observe",
      { scope: "clipboard", clipboard: { format: "uti", uti: "public.png" } },
      cardResult(
        {
          scope: "clipboard",
          format: "uti",
          uti: "public.png",
          artifact: { path: "/tmp/out.png" },
        },
        { content: [{ type: "text", text: '{"clipboardData":"private bytes"}' }] },
      ),
    );
    assert.match(utiClip, /Clipboard · public\.png[\s\S]*saved: \/tmp\/out\.png/u);
    assert.doesNotMatch(utiClip, /private bytes/u);

    const cropRef = { role: "AXGroup", within: { text: "Draft" } };
    const ocrCases = /** @type {const} */ ([
      ["macuse_observe", { cropRef, ocr: "text" }, true, true],
      [
        "macuse_act",
        { action: { type: "press", ref: "e1" }, observeOptions: { cropRef }, ocrAfter: "text" },
        true,
        true,
      ],
      ["macuse_wait", { condition: { kind: "window_present" }, ocr: "text" }, false, true],
      ["macuse_observe", { windowId: 7, ocr: true }, false, false],
      [
        "macuse_act",
        { windowId: 7, action: { type: "press", ref: "e1" }, ocrAfter: true },
        false,
        false,
      ],
    ]);
    for (const [tool, args, hasCrop, textOnly] of ocrCases) {
      const result = cardResult(
        { ocr: [{ text: "private ocr text" }] },
        { content: [{ type: "text", text: "OCR:\nprivate ocr text" }] },
      );
      const collapsed = renderCard(tool, args, result, { width: 120 });
      assert.match(collapsed, /\[OCR: 1 line\]/u);
      assert.doesNotMatch(collapsed, /private ocr text/u);
      if (textOnly) {
        assert.match(collapsed, /OCR text/u);
        assert.doesNotMatch(collapsed, /screenshot/u);
      }
      if (hasCrop) {
        assert.match(collapsed, /crop AXGroup in exact:"Draft"/u);
      }
      assert.match(renderCard(tool, args, result, { expanded: true }), /private ocr text/u);
    }
  },
);

nodeTest(
  "card labels strip terminal/BiDi controls, clip wide graphemes, and widen when expanded",
  () => {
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

    const dirtyMode = "\u001b[31mprefix\n\u202einjected_mode_exceeding_twenty_four_chars\u001b[0m";
    const dirtyCard = renderCard(
      "macuse_observe",
      { windowId: 7, windowTitle: "Main", windowTitleMatchMode: dirtyMode },
      undefined,
      { width: 120 },
    );
    assert.doesNotMatch(dirtyCard, /\u001b\[31m|\u202e|\ninjected/u);
    assert.match(dirtyCard, /window prefix injected_mode_\.\.\.:"Main"/u);
    assert.match(
      renderCard(
        "macuse_observe",
        { windowId: 7, windowTitle: "Main", windowTitleMatchMode: "\u001b[31m   \u001b[0m" },
        undefined,
        { width: 120 },
      ),
      /window exact:"Main"/u,
    );

    const longRole = "AXCustomRole".repeat(30);
    const args = { windowId: 7, role: longRole };
    assert.ok(!renderCard("macuse_observe", args, undefined, { width: 1000 }).includes(longRole));
    assert.ok(
      renderCard("macuse_observe", args, undefined, { width: 1000, expanded: true }).includes(
        longRole,
      ),
    );

    for (const [width, expected] of /** @type {const} */ ([
      [-1, ""],
      [0, ""],
      [1, "."],
      [2, ".."],
      [3, "..."],
      [4, "a..."],
    ])) {
      const out = clipLiteralInline("abcdef", width);
      assert.equal(out, expected, `ascii width ${width}`);
      assert.ok(visibleWidth(out) <= Math.max(0, width));
    }
    for (const width of [-1, 0, 1, 2, 3, 4]) {
      const out = clipLiteralInline("😀界", width);
      assert.ok(visibleWidth(out) <= Math.max(0, width), `wide width ${width}: ${out}`);
    }
    assert.equal(clipLiteralInline("ab", 2), "ab");
  },
);
