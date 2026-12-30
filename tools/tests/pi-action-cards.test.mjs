import assert from "node:assert/strict";
import nodeTest from "node:test";
import { renderCard } from "./pi-tool-cards.test-support.mjs";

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
