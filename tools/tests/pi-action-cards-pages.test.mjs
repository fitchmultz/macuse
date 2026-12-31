import assert from "node:assert/strict";
import nodeTest from "node:test";
import { renderCard } from "./pi-tool-cards.test-support.mjs";

nodeTest(
  "page cards identify tabs and controls while redacting inputs, expressions, and evidence",
  () => {
    const fill = {
      type: "page_fill",
      target: { role: "textbox", name: "Filter" },
      value: "Private",
    };
    const evaluate = { type: "page_eval", expression: "'Private expression'" };
    const callCards = [
      renderCard(
        "macuse_act",
        { browserId: "b1", tabId: "72", action: fill, safetyNote: fill.value },
        undefined,
        { expanded: true, width: 140 },
      ),
      renderCard(
        "macuse_act",
        { windowId: 9, tabIndex: 3, actions: [evaluate], safetyNote: evaluate.expression },
        undefined,
        { expanded: true, width: 140 },
      ),
      renderCard(
        "macuse_act",
        { tabId: "72", actions: [fill, evaluate], safetyNote: fill.value },
        undefined,
        { width: 140 },
      ),
    ];
    assert.match(callCards[0] ?? "", /browser b1.*tab 72.*page_fill textbox "Filter"/u);
    assert.match(callCards[1] ?? "", /window #9.*tab index 3.*page_eval/u);
    assert.match(callCards[2] ?? "", /tab 72.*2 actions/u);
    assert.doesNotMatch(callCards.join("\n"), /Private/u);

    const actions = [
      { type: "page_open", url: "https://example.org/" },
      { type: "page_read", format: "links", count: 1 },
      { type: "page_click", target: { ref: "r7" } },
      { type: "page_wait", text: "Ready" },
      { type: "page_eval", expression: "'Private'" },
      { type: "page_select", target: { ref: "r1" }, value: "secret-option" },
      { type: "page_upload", target: { ref: "r2" }, paths: ["/tmp/tax-return-2026.pdf"] },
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
    for (const expanded of [false, true]) {
      const card = renderCard("macuse_act", { actions }, result, { expanded, width: 160 });
      assert.match(card, /macuse_act.*7 actions.*page_open/u);
      assert.match(
        card,
        /completed.*browser b1.*tab 72.*\[tab changed\].*\[browser focus changed\]/u,
      );
      assert.match(card, /page_read links \(1 of 3, more\)/u);
      assert.match(card, /page_click not verified r7/u);
      assert.match(card, /page_wait matched/u);
      assert.doesNotMatch(
        card,
        /Private|secret-option|second-secret|tax-return-2026|passport-scan|"values"|"names"/u,
      );
      if (expanded) {
        assert.match(card, /"count": 2[\s\S]*"verified": true|"verified": true[\s\S]*"count": 2/u);
      }
    }
  },
);
