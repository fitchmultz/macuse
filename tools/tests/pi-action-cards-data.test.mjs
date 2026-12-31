import assert from "node:assert/strict";
import nodeTest from "node:test";
import { renderCard } from "./pi-tool-cards.test-support.mjs";

/**
 * @param {Record<string, unknown>} macuse
 * @param {{ isError?: boolean, jsonFooter?: boolean }} [options]
 */
const actResult = (macuse, { isError = false, jsonFooter = false } = {}) => ({
  content: jsonFooter ? [{ type: "text", text: JSON.stringify(macuse) }] : [],
  details: { macuse },
  isError,
});

nodeTest(
  "action cards summarize text reads, waits, find pages, and edits without leaking data",
  () => {
    const draft = "private draft";
    const range = { location: 8, length: 13 };
    const longText = "private draft🦊".repeat(100);
    const waitMacuse = {
      tool: "macuse_act",
      isError: false,
      dispatched: false,
      completedCount: 1,
      steps: [
        {
          type: "wait",
          status: "ok",
          dispatched: false,
          matched: true,
          elapsedMs: 32,
          matchedIndex: 0,
        },
      ],
    };
    const waitCard = renderCard(
      "macuse_act",
      {
        action: {
          type: "wait",
          condition: {
            kind: "anyOf",
            conditions: [
              { kind: "element_present", text: longText },
              { kind: "element_absent", text: longText },
            ],
          },
        },
      },
      actResult(waitMacuse, { jsonFooter: true }),
    );
    assert.match(
      waitCard,
      /wait anyOf \(2 conditions\)[\s\S]*✓ completed[\s\S]*wait matched #0 · 32 ms/u,
    );
    assert.doesNotMatch(waitCard, /private draft|refused/u);

    const cases = /** @type {const} */ ([
      [
        { type: "read_text", ref: "e4" },
        { text: longText, dispatched: false },
        /read_text e4/u,
        /read_text \(1500 chars\)/u,
        true,
      ],
      [
        { type: "read_text", ref: "e2", range },
        { text: draft },
        /read_text e2 8\.\.21/u,
        /read_text \(13 chars\)/u,
        true,
      ],
      [
        { type: "read_text", ref: "e2", selectionOnly: true },
        { text: draft },
        /read_text e2 selection/u,
        /read_text \(13 chars\)/u,
        false,
      ],
      [
        { type: "read_value", ref: "e2" },
        { value: draft },
        /read_value e2/u,
        /read_value \(13 chars\)/u,
        true,
      ],
      [
        { type: "find_text", ref: "e2", text: draft },
        { matchCount: 0, ranges: [] },
        /find_text e2/u,
        /find_text \(0 matches\)/u,
        false,
      ],
      [
        { type: "find_text", ref: "e2", text: draft },
        { matchCount: 1, ranges: [range] },
        /find_text e2/u,
        /find_text \(1 match\)/u,
        true,
      ],
      [
        { type: "find_text", ref: "e2", text: draft, start: 2, count: 1 },
        { matchCount: 5, ranges: [{ location: 171, length: 13 }], hasMore: true },
        /find_text e2 start 2 count 1/u,
        /find_text \(1 of 5 matches, more\)/u,
        true,
      ],
      [
        { type: "find_text", ref: "e2", text: draft, count: 0 },
        { matchCount: 0, ranges: [], hasMore: false },
        /find_text e2 count 0/u,
        /find_text \(0 of 0 matches\)/u,
        true,
      ],
      [
        { type: "select_text", ref: "e2", text: draft, occurrence: 2 },
        { selectedRange: range, verified: true },
        /select_text #2/u,
        /select_text 8\.\.21 verified/u,
        false,
      ],
      [
        { type: "replace_text", ref: "e2", oldText: draft, newText: "", occurrence: "last" },
        { replacedRange: range, verified: true },
        /replace_text last/u,
        /replace_text \(1 replaced\) verified/u,
        false,
      ],
      [
        { type: "replace_text", ref: "e2", oldText: draft, newText: "", occurrence: "all" },
        { replacedCount: 3, verified: true },
        /replace_text all/u,
        /replace_text \(3 replaced\) verified/u,
        false,
      ],
    ]);
    for (const [action, receipt, call, outcome, checkExpanded] of cases) {
      const macuse = {
        tool: "macuse_act",
        isError: false,
        dispatched: false,
        completedCount: 1,
        steps: [{ type: action.type, status: "ok", ...receipt }],
      };
      const result = actResult(macuse, { jsonFooter: true });
      for (const expanded of checkExpanded ? [false, true] : [false]) {
        const card = renderCard("macuse_act", { action }, result, { expanded });
        assert.match(card, call);
        assert.match(card, outcome);
        assert.match(card, /✓ completed/u);
        assert.doesNotMatch(card, /private draft|"ranges"|171|refused/u);
      }
    }

    const partialError = {
      message: "Selection changed",
      details: { matchCount: 4, replacedCount: 2 },
    };
    const partial = renderCard(
      "macuse_act",
      {
        action: {
          type: "replace_text",
          ref: "e2",
          oldText: "red",
          newText: "blue",
          occurrence: "all",
        },
      },
      actResult(
        {
          steps: [{ type: "replace_text", status: "failed", error: partialError }],
          error: partialError,
        },
        { isError: true },
      ),
    );
    assert.match(partial, /replace_text \(2 of 4 replaced\)[\s\S]*Selection changed/u);
    assert.doesNotMatch(partial, /verified|completed/u);
  },
);

nodeTest(
  "row, range, and disclosure cards show slices, guards, and counts without table data",
  () => {
    const readRowsMacuse = {
      tool: "macuse_act",
      isError: false,
      completedCount: 1,
      steps: [
        {
          type: "read_rows",
          status: "ok",
          rowCount: 6,
          columns: ["Private column"],
          rows: [{ index: 5, cells: ["Private cell".repeat(500)], selected: true }],
        },
      ],
    };
    for (const expanded of [false, true]) {
      const card = renderCard(
        "macuse_act",
        { actions: [{ type: "read_rows", ref: "e4", start: 5, count: 3 }] },
        actResult(readRowsMacuse, { jsonFooter: true }),
        { expanded, width: 120 },
      );
      assert.match(card, /read_rows e4 start 5 count 3/u);
      assert.match(card, /read_rows \(1 of 6 rows, 1 column\)/u);
      assert.doesNotMatch(card, /Private|refused/u);
      if (expanded) {
        assert.match(card, /"completedCount": 1/u);
      }
    }

    const where = [
      { column: "State", text: "Ready" },
      { column: 0, text: "Dev", matchMode: "prefix" },
    ];
    const filteredStep = {
      type: "read_rows",
      status: "ok",
      rowCount: 95,
      rows: [],
      columns: ["Private header", "0"],
    };
    const filtered = renderCard(
      "macuse_act",
      {
        action: {
          type: "read_rows",
          rowScope: "visible",
          start: 4,
          count: 2,
          columns: [0, "0"],
          where,
        },
      },
      actResult({ steps: [filteredStep] }),
      { width: 160 },
    );
    assert.match(filtered, /read_rows visible start 4 count 2 columns 0, "0"/u);
    assert.match(filtered, /where "State" exact:"Ready" and 0 prefix:"Dev"/u);
    assert.match(filtered, /read_rows \(0 matched, 95 total rows, 2 columns\)/u);
    assert.doesNotMatch(filtered, /Private/u);

    const selectedBatch = renderCard(
      "macuse_act",
      {
        actions: [
          { type: "select_rows", rowRefs: [{ index: 4, where }] },
          { type: "read_rows", rowScope: "selected" },
        ],
      },
      actResult({
        steps: [
          { type: "select_rows", status: "ok", selectedCount: 1 },
          { ...filteredStep, rows: [{ index: 4, cells: ["Private value", "0"] }] },
        ],
      }),
      { width: 160 },
    );
    assert.match(selectedBatch, /index 4 where "State" exact:"Ready" and 0 prefix:"Dev"/u);
    assert.match(selectedBatch, /read_rows \(1 matched, 95 total rows, 2 columns\) selected/u);
    assert.doesNotMatch(selectedBatch, /Private/u);

    const richCases = /** @type {const} */ ([
      [
        {
          type: "select_rows",
          ref: "e7",
          rowRefs: [{ index: 0 }, { index: 749, text: "Staging" }],
        },
        { type: "select_rows", status: "ok", selectedCount: 2 },
        /select_rows \(2 rows\) index 0, index 749 exact:"Staging" on e7[\s\S]*select_rows \(2 rows\)/u,
      ],
      [
        {
          type: "select_rows",
          ref: "e7",
          rowRefs: [{ text: "Dev" }, "e9", { index: 5, text: "Prod", matchMode: "prefix" }],
        },
        { type: "select_rows", status: "ok", selectedCount: 3 },
        /exact:"Dev", index 5 prefix:"Prod" \+1 on e7[\s\S]*select_rows \(3 rows\)/u,
      ],
      [
        { type: "select_rows", ref: "e10", rowRefs: [] },
        { type: "select_rows", status: "ok", selectedCount: 0 },
        /select_rows \(0 rows\)[\s\S]*select_rows \(0 rows\)/u,
      ],
      [
        { type: "set_selected_range", ref: "e4", location: 6, length: 2 },
        { type: "set_selected_range", status: "ok", selectedRange: { location: 6, length: 2 } },
        /set_selected_range 6\.\.8[\s\S]*set_selected_range 6\.\.8/u,
      ],
      [
        { type: "set_disclosing", ref: "e11", disclosing: true },
        { type: "set_disclosing", status: "ok", disclosing: true },
        /set_disclosing expand[\s\S]*set_disclosing expand/u,
      ],
      [
        { type: "set_disclosing", ref: "e11", disclosing: false },
        { type: "set_disclosing", status: "ok", disclosing: false },
        /set_disclosing collapse[\s\S]*set_disclosing collapse/u,
      ],
    ]);
    for (const [action, step, pattern] of richCases) {
      const card = renderCard("macuse_act", { windowId: 7, action }, actResult({ steps: [step] }), {
        width: 140,
      });
      assert.match(card, pattern);
    }

    const failedSelect = renderCard(
      "macuse_act",
      { windowId: 7, action: { type: "select_rows", ref: "e10", rowRefs: ["e11", "e12"] } },
      actResult(
        {
          steps: [
            {
              type: "select_rows",
              status: "failed",
              error: { message: "AXSelectedRows readback mismatch" },
            },
          ],
        },
        { isError: true },
      ),
      { width: 100 },
    );
    assert.match(failedSelect, /select_rows \(2 rows\)/u);
    assert.match(failedSelect, /select_rows(?:\x1b\[[0-9;]*m)* (?:\x1b\[[0-9;]*m)*failed/u);
    assert.doesNotMatch(failedSelect, /select_rows \(0 rows\)/u);
  },
);

nodeTest("scoped controls, verification receipts, and canvas/OCR actions render accurately", () => {
  const ref = {
    role: "AXButton",
    text: "Retry",
    matchMode: "prefix",
    within: { role: "AXRow", text: "Staging" },
  };
  assert.match(
    renderCard("macuse_act", { action: { type: "click", ref } }, undefined, { width: 150 }),
    /click AXButton prefix:"Retry" in AXRow exact:"Staging"/u,
  );

  const select = {
    type: "select_rows",
    ref: { role: "AXTable", text: "Deploys" },
    rowRefs: ["e4", { text: "Staging", matchMode: "contains" }, { text: "Private".repeat(500) }],
  };
  const selectCall = renderCard("macuse_act", { action: select }, undefined, { width: 150 });
  assert.match(selectCall, /select_rows \(3 rows\).*contains:"Staging".*AXTable exact:"Deploys"/u);
  assert.doesNotMatch(selectCall, /Private/u);

  const unknownBatch = renderCard(
    "macuse_act",
    { actions: [{ type: "wait", condition: { kind: "element_enabled", ...ref } }, select] },
    actResult(
      {
        outcome: "unknown",
        steps: [
          { type: "wait", status: "ok", matched: true },
          { type: "select_rows", status: "unknown", dispatched: true },
        ],
      },
      { isError: true },
    ),
    { width: 150 },
  );
  assert.match(unknownBatch, /wait matched.*AXRow exact:"Staging"/u);
  assert.match(unknownBatch, /select_rows.*contains:"Staging"/u);
  assert.match(unknownBatch, /\? unknown outcome/u);
  assert.doesNotMatch(unknownBatch, /Private|completed/u);

  for (const type of ["drag", "select_menu"]) {
    for (const verified of [false, true]) {
      const card = renderCard(
        "macuse_act",
        { action: { type } },
        actResult({ steps: [{ type, status: "ok", verified }] }),
      );
      assert.match(card, verified ? /(?<!not )verified/u : /not verified/u, type);
    }
  }

  const fromRef = { ocr: "Card", sameRowAs: "Staging", sameColumnAs: "Queue" };
  const toRef = { ...fromRef, ocr: "Drop", sameColumnAs: "Ready" };
  const canvasBatch = renderCard(
    "macuse_act",
    {
      actions: [
        { type: "drag", fromRef, toRef },
        {
          type: "wait",
          condition: {
            kind: "anyOf",
            conditions: [
              { kind: "element_enabled" },
              { kind: "ocr_present", text: "Card", sameRowAs: "Staging", sameColumnAs: "Ready" },
            ],
          },
        },
      ],
    },
    actResult({
      steps: [
        {
          type: "drag",
          status: "ok",
          fromOcrMatch: { text: "Card" },
          toOcrMatch: { text: "Drop" },
        },
        {
          type: "wait",
          status: "ok",
          matched: true,
          matchedIndex: 1,
          observation: { ocrMatchCount: 2 },
        },
      ],
    }),
    { width: 180 },
  );
  assert.match(
    canvasBatch,
    /drag OCR exact:"Card" row:"Staging" column:"Queue" → OCR exact:"Drop" row:"Staging" column:"Ready"/u,
  );
  assert.match(canvasBatch, /OCR matched: from, to/u);
  assert.match(
    canvasBatch,
    /wait matched #1.*ocr_present exact:"Card" row:"Staging" column:"Ready".*2 matches/u,
  );

  assert.match(
    renderCard(
      "macuse_act",
      {
        action: {
          type: "drag",
          fromRef: { role: "AXButton", text: "Send" },
          toRef: "e5",
          toWindowId: 8,
        },
      },
      undefined,
      { width: 180 },
    ),
    /drag AXButton exact:"Send" → window #8 e5/u,
  );
  assert.match(
    renderCard("macuse_act", { action: { type: "drag", fromX: 0, fromY: 22, toRef } }, undefined, {
      width: 180,
    }),
    /drag \(0, 22\) → OCR exact:"Drop"/u,
  );

  const ocrClick = renderCard(
    "macuse_act",
    {
      action: {
        type: "click",
        ref: { ocr: "Card", matchMode: "prefix", sameColumnAs: `Ready${"x".repeat(500)}` },
      },
    },
    undefined,
    { width: 120 },
  );
  assert.match(ocrClick, /click OCR prefix:"Card" column:"Ready/u);
  assert.doesNotMatch(ocrClick, /x{25}/u);
});
