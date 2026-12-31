import assert from "node:assert/strict";
import nodeTest from "node:test";
import { renderCard } from "./pi-tool-cards.test-support.mjs";

/**
 * @param {Record<string, unknown>} macuse
 * @param {{ isError?: boolean, jsonFooter?: boolean, content?: Array<{ type: string, text?: string }> }} [options]
 */
const actResult = (macuse, { isError = false, jsonFooter = false, content } = {}) => ({
  content: content ?? (jsonFooter ? [{ type: "text", text: JSON.stringify(macuse) }] : []),
  details: { macuse },
  isError,
});

nodeTest("action cards distinguish confirmed background focus changes in batch and steps", () => {
  const bg = { focusChanged: true, userFocusChanged: false };
  const step = { type: "window_close", status: "ok" };
  for (const [focus, label] of /** @type {const} */ ([
    [bg, "[background focus changed]"],
    [{ focusChanged: true, userFocusChanged: true }, "[focus changed]"],
    [{ focusChanged: true, userFocusChanged: null }, "[focus changed]"],
    [{ focusChanged: true }, "[focus changed]"],
  ])) {
    const card = renderCard(
      "macuse_act",
      {},
      actResult({
        ...focus,
        steps: [
          { ...step, ...bg },
          { ...step, ...focus },
        ],
      }),
    );
    assert.deepEqual(card.match(/\[(?:background )?focus changed\]/gu), [
      label,
      "[background focus changed]",
      label,
    ]);
  }
});

nodeTest(
  "action cards distinguish refusal, lost outcome, timeout failure, and settle reasons",
  () => {
    const timedOutWait = {
      type: "wait",
      matched: false,
      elapsedMs: 500,
      timedOut: true,
      status: "failed",
      dispatched: false,
    };
    const cases = /** @type {const} */ ([
      [
        { completedCount: 0, dispatched: false, outcome: "not_dispatched" },
        true,
        /✗ refused \(not dispatched\)/u,
        /✓ completed/u,
      ],
      [{ outcome: "not_dispatched" }, false, /✗ refused \(not dispatched\)/u, /✓ completed/u],
      [{ dispatched: false }, false, /✗ refused \(not dispatched\)/u, /✓ completed/u],
      [
        { completedCount: 0, dispatched: true, outcome: "unknown" },
        true,
        /\? unknown outcome/u,
        /✓ completed/u,
      ],
      [{ completedCount: 1, dispatched: false }, true, /✗ failed/u, /refused|not dispatched/u],
      [
        {
          steps: [timedOutWait],
          completedCount: 0,
          dispatched: false,
          outcome: "not_dispatched",
        },
        true,
        /✗ failed[\s\S]*wait timed out · 500 ms/u,
        /refused|not dispatched|failed after action was dispatched/u,
      ],
      [
        {
          steps: [{ type: "press", status: "ok", dispatched: true }, timedOutWait],
          completedCount: 1,
          dispatched: true,
        },
        true,
        /✗ failed after action was dispatched[\s\S]*wait timed out · 500 ms/u,
        /refused|not dispatched/u,
      ],
    ]);
    for (const [macuse, isError, match, forbid] of cases) {
      const card = renderCard("macuse_act", {}, actResult(macuse, { isError }));
      assert.match(card, match);
      assert.doesNotMatch(card, forbid);
    }

    for (const reason of ["quiet", "deadline", "timer_only"]) {
      const card = renderCard(
        "macuse_act",
        {},
        actResult({ settle: { reason }, steps: [{ type: "press", status: "ok" }] }),
      );
      assert.match(card, /✓ completed/u);
      assert.equal(card.includes(`[settle: ${reason}]`), reason !== "quiet");
    }
  },
);

nodeTest("action call, menu, control, and tile cards format parameters and clip ANSI text", () => {
  const menuAction = { type: "select_menu", path: ["File", "Export", "PDF..."] };
  for (const input of [{ action: menuAction }, { actions: [menuAction] }]) {
    const card = renderCard(
      "macuse_act",
      { windowId: 7, ...input },
      actResult({
        steps: [{ type: "select_menu", status: "ok", matchedPath: ["File", "Export", "PDF…"] }],
      }),
    );
    assert.match(
      card,
      /select_menu File › Export › PDF\.\.\.[\s\S]*select_menu File › Export › PDF…/u,
    );
  }

  const controlCard = renderCard(
    "macuse_act",
    {
      actions: [
        { type: "read_value", ref: "e4" },
        { type: "set_checked", ref: "e5", checked: false },
        { type: "window_tile", position: "top_left", displayId: 5 },
      ],
    },
    actResult({
      steps: [
        { type: "read_value", status: "ok", value: 0 },
        { type: "set_checked", status: "ok", checked: false, verified: true, dispatched: false },
        {
          type: "window_tile",
          status: "ok",
          frame: { x: 0, y: 0, width: 720, height: 450 },
          displayId: 5,
          verified: true,
        },
      ],
    }),
  );
  assert.match(
    controlCard,
    /read_value 0[\s\S]*set_checked unchecked verified[\s\S]*window_tile display #5 720×450 verified/u,
  );

  const dedupTile = renderCard(
    "macuse_act",
    { displayId: 5, action: { type: "window_tile", position: "top_left", displayId: 5 } },
    undefined,
  );
  assert.match(dedupTile, /macuse_act[^\n]*display #5[^\n]*window_tile top left/u);
  assert.doesNotMatch(dedupTile, /window_tile top left display #5/u);

  const longActionName = `\u001b[31mAXCustomAction_${"X".repeat(40)}\u001b[0m`;
  /** @type {Array<[Record<string, unknown>, RegExp]>} */
  const callCases = [
    [{ type: "click", ref: "e4" }, /click e4/u],
    [{ type: "type", ref: "e4", text: "private" }, /type e4/u],
    [
      { type: "set_value", ref: { role: "AXTextField", text: "Name" } },
      /set_value AXTextField exact:"Name"/u,
    ],
    [{ type: "set_checked", ref: "e5", checked: false }, /set_checked unchecked e5/u],
    [
      { type: "window_tile", position: "top_left", displayId: 5 },
      /window_tile top left display #5/u,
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
      { type: "clipboard_write", items: [{ text: "secret-one" }, { html: "secret-two" }] },
      /clipboard_write \(2 items\)/u,
    ],
    [
      { type: "wait", condition: { kind: "element_present", role: "AXButton", text: "Continue" } },
      /wait element_present AXButton "Continue"/u,
    ],
    [
      {
        type: "page_wait",
        target: { role: "button", name: "Submit" },
        text: "Ready",
        url: "/dashboard",
        state: "absent",
      },
      /page_wait button "Submit" text:"Ready" url:"\/dashboard" state:absent/u,
    ],
    [
      { type: "page_wait", url: "file:///tmp/page.html" },
      /page_wait url:"file:\/\/\/tmp\/page\.html"/u,
    ],
    [{ type: "action", ref: "e4", name: "AXShowMenu" }, /action AXShowMenu e4/u],
    [{ type: "action", ref: "e4", name: longActionName }, /action AXCustomAction_X+\.\.\. e4/u],
    [{ type: "window_minimize", minimized: true }, /window_minimize minimize/u],
    [{ type: "window_minimize", minimized: false }, /window_minimize restore/u],
    [{ type: "window_fullscreen", fullscreen: true }, /window_fullscreen enter/u],
    [{ type: "window_fullscreen", fullscreen: false }, /window_fullscreen exit/u],
  ];
  for (const [action, pattern] of callCases) {
    const card = renderCard("macuse_act", { windowId: 7, action }, undefined, { width: 120 });
    assert.match(card, pattern);
    assert.doesNotMatch(card, /private|secret-one|\u001b\[31m/u);
  }
});

nodeTest(
  "collapsed cards suppress safetyNote for sensitive native actions and reveal it when expanded",
  () => {
    const secretNote = "Contains SecretToken123";
    const sensitiveActions = [
      { type: "type", ref: "e1", text: "x" },
      { type: "paste", ref: "e1", text: "x" },
      { type: "set_value", ref: "e1", value: "x" },
      { type: "replace_text", ref: "e1", oldText: "a", newText: "b" },
      { type: "clipboard_write", items: [{ text: "secret", html: "<p>secret</p>" }] },
    ];
    for (const action of sensitiveActions) {
      assert.doesNotMatch(
        renderCard("macuse_act", { windowId: 7, action, safetyNote: secretNote }, undefined),
        /SecretToken123/u,
        action.type,
      );
    }
    const batchArgs = {
      windowId: 7,
      actions: [{ type: "click", ref: "e1" }, sensitiveActions[0]],
      safetyNote: secretNote,
    };
    assert.doesNotMatch(renderCard("macuse_act", batchArgs, undefined), /SecretToken123/u);
    assert.match(
      renderCard("macuse_act", batchArgs, undefined, { expanded: true }),
      /SecretToken123/u,
    );
    assert.match(
      renderCard(
        "macuse_act",
        { windowId: 7, action: { type: "press", ref: "e1" }, safetyNote: "Click Save button" },
        undefined,
      ),
      /note: Click Save button/u,
    );
  },
);

nodeTest(
  "workflow recording cards show active, stopping, stopped, and error states with private previews",
  () => {
    const directory = "/private/tmp/macuse-recordings/fixture";
    const base = {
      sessionId: "fixture",
      directory,
      stepsPath: `${directory}/steps.json`,
      eventsPath: `${directory}/events.jsonl`,
      sessionPath: `${directory}/session.json`,
    };
    for (const [action, counts, countPattern] of /** @type {const} */ ([
      [
        "start",
        { stepCount: 4, eventCount: 12, redactedCount: 1 },
        /4 steps · 12 events · 1 redacted/u,
      ],
      [
        "status",
        { stepCount: 1, eventCount: 1, redactedCount: 0 },
        /1 step · 1 event · 0 redacted/u,
      ],
      [
        "stop",
        { stepCount: 4, eventCount: 12, redactedCount: 1 },
        /4 steps · 12 events · 1 redacted/u,
      ],
    ])) {
      const toolName = /** @type {const} */ (`macuse_record_${action}`);
      const active = action !== "stop";
      const args = action === "start" ? { allowRecording: true, safetyNote: "private note" } : {};
      const macuse = {
        tool: toolName,
        active,
        ...base,
        ...counts,
        ...(active ? {} : { stepsPreview: [{ kind: "type", text: "fixture typed text" }] }),
      };
      const result = actResult(macuse, { jsonFooter: true });
      const card = renderCard(toolName, args, result);
      assert.ok(card.includes(active ? "Recording active" : "Recording stopped"));
      assert.match(card, countPattern);
      assert.ok(card.includes(directory));
      assert.match(card, /steps\.json · events\.jsonl · session\.json/u);
      if (action === "start") {
        assert.doesNotMatch(card, /private note/u);
      }
      if (action === "stop") {
        assert.match(card, /Step preview: type/u);
        assert.doesNotMatch(card, /fixture typed text/u);
        assert.match(renderCard(toolName, args, result, { expanded: true }), /fixture typed text/u);
      }
    }

    const stopping = renderCard(
      "macuse_record_stop",
      {},
      actResult({
        ...base,
        tool: "macuse_record_stop",
        isError: false,
        active: false,
        state: "stopping",
        stepCount: 1,
        eventCount: 2,
        redactedCount: 0,
        stopReason: "max duration",
        elapsedMs: 1234,
      }),
    );
    assert.match(stopping, /Recording stopping[\s\S]*1234 ms[\s\S]*Stop reason: max duration/u);

    const failed = renderCard(
      "macuse_record_stop",
      {},
      actResult(
        {
          ...base,
          tool: "macuse_record_stop",
          isError: true,
          active: false,
          error: { message: "Stopping failed" },
        },
        { isError: true, content: [{ type: "text", text: "Stopping failed" }] },
      ),
    );
    assert.match(failed, /✗ failed[\s\S]*Stopping failed/u);
  },
);
