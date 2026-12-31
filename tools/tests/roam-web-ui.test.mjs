import assert from "node:assert/strict";
import nodeTest from "node:test";
import { tools } from "../../lib/tools.mjs";
import { detailOf, file } from "../../roam/macuse-card-details.ts";
import {
  cardLabel,
  failure,
  headline,
  labelParts,
  plainHeadline,
  runSummary,
  sanitizeInline,
} from "../../roam/macuse-card-format.ts";
import { messages } from "../../roam/messages.ts";
import { call, deMessages, session } from "./roam-web-ui.test-support.mjs";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */
/** @typedef {import("@earendil-works/pi-roam/v1/web/transcript").ItemCall} Call */

/** @param {Call} input */
function labels(input) {
  const { kind, object, count } = labelParts(input);
  return [headline(object, kind, true, count), headline(object, kind, false, count)];
}

nodeTest("Roam names every Macuse tool while it runs, after it settles, and on cut args", () => {
  /** @type {[string, Args, string, string][]} */
  const cases = [
    ["macuse_list", {}, "Listing Mac targets", "Listed Mac targets"],
    ["macuse_list", { includeBrowserTabs: true }, "Listing browser tabs", "Listed browser tabs"],
    ["macuse_observe", { app: "Notes" }, "Observing Notes", "Observed Notes"],
    [
      "macuse_act",
      { action: { type: "click", ref: { text: "Save" } } },
      "Clicking Save",
      "Clicked Save",
    ],
    [
      "macuse_wait",
      { condition: { kind: "clipboard_changed" } },
      "Waiting for the clipboard to change",
      "Waited for the clipboard to change",
    ],
    ["macuse_reset", {}, "Resetting Macuse", "Reset Macuse"],
    ["macuse_reset", { restart: true }, "Restarting Macuse helper", "Restarted Macuse helper"],
    ["macuse_record_start", {}, "Starting workflow recording", "Started workflow recording"],
    ["macuse_record_status", {}, "Checking workflow recording", "Checked workflow recording"],
    ["macuse_record_stop", {}, "Stopping workflow recording", "Stopped workflow recording"],
  ];
  assert.deepEqual(new Set(cases.map(([name]) => name)), new Set(tools.map((tool) => tool.name)));
  for (const [name, args, running, done] of cases) {
    const input = call(name, args);
    assert.deepEqual(labels(input), [running, done]);
    const drawer = detailOf({ ...input, status: "running" });
    assert.ok(drawer.target !== "" || drawer.facts !== "" || drawer.items.length > 0, name);
    const cut = detailOf({
      ...input,
      status: "pending",
      args: { kind: "cut", text: "{wrong_host" },
    });
    assert.ok(cut.target !== "" || cut.facts !== "", name);
    assert.equal(failure({ ...input, status: "running" }), undefined);
    assert.equal(failure({ ...input, status: "error" }), "failed");
    assert.equal(failure({ ...input, status: "interrupted" }), "interrupted");
    assert.doesNotMatch(
      labels({ ...input, args: { kind: "cut", text: "{wrong_host" } }).join(" "),
      /wrong_host|macuse_|undefined/u,
    );
  }
  assert.equal(runSummary("macuse_list", 1, "first"), "Checked Mac targets");
  assert.equal(runSummary("macuse_observe", 2, "first"), "Observed Mac 2 times");
  assert.equal(runSummary("macuse_act", 1, "first"), "Used Mac");
  assert.equal(runSummary("macuse_act", 3, "later"), "used Mac 3 times");
  assert.equal(runSummary("macuse_wait", 2, "later"), "waited for a change 2 times");
});

nodeTest("Roam shows requested scopes, filters, and reset intent before results arrive", () => {
  /** @param {string} name @param {Args} args */
  const running = (name, args) => detailOf({ ...call(name, args), status: "running" });
  assert.equal(running("macuse_list", { includeDisplays: true }).facts, "Apps, windows, displays");
  const tabs = running("macuse_list", {
    includeApps: false,
    includeWindows: false,
    includeBrowserTabs: true,
    app: "Brave",
    query: "\x1b[1mOrder\nhistory\x1b[0m",
  });
  assert.equal(tabs.target, "Brave");
  assert.equal(tabs.facts, "Browser tabs · “Order history”");
  assert.equal(running("macuse_reset", {}).facts, "Reset session");
  assert.equal(running("macuse_reset", { restart: true }).facts, "Restart helper");
  assert.equal(running("macuse_record_status", {}).facts, "Checking workflow recording");
});

nodeTest("Roam resolves target precedence and ignores malformed numeric targets and counts", () => {
  assert.equal(detailOf(call("macuse_observe", { pid: 42 })).target, "PID 42");
  assert.equal(labels(call("macuse_observe", { pid: 42 }))[1], "Observed PID 42");
  for (const tab of [{ tabIndex: 2 }, { tabId: "tab-1" }]) {
    assert.equal(
      detailOf(call("macuse_act", { windowId: 5, ...tab, action: { type: "page_read" } })).target,
      "Browser tab",
    );
  }
  assert.equal(detailOf(call("macuse_act", { windowId: 5 })).target, "Window 5");
  assert.equal(
    detailOf(call("macuse_act", {}, { steps: [{ status: "ok", title: "Docs" }] })).target,
    "Docs",
  );
  assert.equal(
    detailOf(
      call(
        "macuse_act",
        {},
        { steps: [{ status: "ok" }, { status: "ok", tab: { title: "Cart" } }] },
      ),
    ).target,
    "Cart",
  );

  // Non-finite, non-integer, or non-positive numbers never render as targets, counts, or dimensions.
  for (const args of [
    { displayId: Number.NaN },
    { windowId: Number.POSITIVE_INFINITY },
    { pid: 1.5 },
  ]) {
    assert.equal(detailOf(call("macuse_observe", args)).target, "");
  }
  for (const elementCount of [-1, 1.5]) {
    assert.equal(detailOf(call("macuse_observe", { app: "Notes" }, { elementCount })).facts, "");
  }
  assert.equal(
    detailOf(call("macuse_record_status", {}, { active: true, stepCount: 2.5 })).facts,
    "Recording",
  );
  for (const width of [0, Number.NaN]) {
    assert.equal(
      detailOf(
        call(
          "macuse_observe",
          {},
          { savedImage: { path: "/tmp/a.png", width, height: 600, mimeType: "image/png" } },
        ),
      ).image?.metadata,
      "PNG",
    );
  }
});

nodeTest(
  "Roam limits action and wait labels to safe context, never typed values, paths, or URL credentials",
  () => {
    const url = "https://example.com/orders?token=secret";
    const batch = [
      { type: "page_open", url },
      { type: "page_fill", value: "secret", target: { name: "Search" } },
      { type: "page_read" },
    ];
    assert.deepEqual(labels(call("macuse_act", { actions: batch })), [
      "Running 3 Mac actions",
      "Ran 3 Mac actions",
    ]);
    assert.equal(
      labels(call("macuse_act", { action: { type: "page_navigate", url } }))[0],
      "Navigating to example.com",
    );
    const batchDetail = detailOf({
      ...call(
        "macuse_act",
        { actions: batch },
        {
          completedCount: 1,
          totalCount: 3,
          steps: [{ status: "ok" }, { status: "failed", error: { code: "focus_required" } }],
          userFocusChanged: true,
        },
      ),
      status: "error",
    });
    assert.equal(batchDetail.reason, "focus");
    assert.equal(batchDetail.focus, "focusMoved");
    assert.equal(batchDetail.facts, "1 of 3 completed");
    assert.deepEqual(
      batchDetail.items.map(({ status }) => status),
      ["done", "failed", "notRun"],
    );
    assert.doesNotMatch(JSON.stringify(batchDetail), /secret/u);

    // Every action kind that takes sensitive input omits secrets in both EN and DE labels.
    /** @type {[Args & { type: string }, string, string][]} */
    const safeActionCases = [
      [{ type: "page_open", url }, "Opened tab for example.com", "Tab für example.com geöffnet"],
      [
        { type: "page_fill", value: "secret", target: { name: "Search" } },
        "Typed in Search",
        "Text in Search eingegeben",
      ],
      [{ type: "page_read" }, "Read a browser tab", "Browser-Tab gelesen"],
      [
        { type: "set_value", ref: { name: "Email" }, value: "secret@example.com" },
        "Updated Email",
        "Email aktualisiert",
      ],
      [
        { type: "replace_text", ref: { name: "Editor" }, oldText: "a", newText: "secret" },
        "Replaced text in Editor",
        "Text in Editor ersetzt",
      ],
      [
        { type: "select_text", ref: { name: "Editor" }, text: "secret" },
        "Selected text in Editor",
        "Text in Editor ausgewählt",
      ],
      [
        { type: "find_text", ref: { name: "Document" }, text: "secret" },
        "Looked for text in Document",
        "Nach Text in Document gesucht",
      ],
      [{ type: "focus_element", ref: { name: "Search" } }, "Focused Search", "Search fokussiert"],
      [
        { type: "set_disclosing", ref: { name: "Advanced" } },
        "Toggled Advanced",
        "Advanced umgeschaltet",
      ],
      [
        { type: "page_select", target: { name: "Country" }, value: "secret-opt" },
        "Selected an option in Country",
        "Option in Country ausgewählt",
      ],
      [
        { type: "page_upload", target: { name: "Resume" }, path: "/Users/me/secret.pdf" },
        "Uploaded a file in Resume",
        "Datei in Resume hochgeladen",
      ],
      [
        { type: "page_enter_code", target: { name: "2FA code" } },
        "Entered a private code in 2FA code",
        "Anmeldecode in 2FA code eingegeben",
      ],
      [
        { type: "open_url", url: "https://example.com/private?token=secret" },
        "Opened example.com",
        "example.com geöffnet",
      ],
    ];
    for (const [action, expectedEn, expectedDe] of safeActionCases) {
      const label = cardLabel(call("macuse_act", { action }), false);
      const renderedEn = messages.render(label.verb);
      const renderedDe = deMessages.render(label.verb);
      const kind = action.type;
      assert.equal(renderedEn, expectedEn, kind);
      assert.equal(renderedDe, expectedDe, kind);
      assert.doesNotMatch(renderedEn, /secret/u, kind);
      assert.doesNotMatch(renderedDe, /secret/u, kind);
    }

    // Advertised AX actions, key/page_press preference, and unknown app_* suppression.
    const axAction = { type: "action", name: "AXIncrement", ref: { text: "Stepper" } };
    assert.deepEqual(labels(call("macuse_act", { action: axAction })), [
      "Performing AXIncrement on Stepper",
      "Performed AXIncrement on Stepper",
    ]);
    assert.equal(
      plainHeadline("AXIncrement on Stepper", "action", 1),
      "Perform AXIncrement on Stepper",
    );
    assert.equal(
      labels(call("macuse_act", { action: { type: "action", name: "AXIncrement" } }))[1],
      "Performed AXIncrement",
    );
    assert.equal(
      labels(
        call("macuse_act", { action: { type: "key", key: "Return", ref: { name: "Editor" } } }),
      )[1],
      "Pressed Return",
    );
    assert.equal(
      labels(
        call("macuse_act", {
          action: { type: "page_press", key: "Enter", target: { name: "Search" } },
        }),
      )[1],
      "Pressed Enter",
    );
    const unknownApp = cardLabel(
      call("macuse_act", { action: { type: "app_unknown", app: "Safari" } }),
      false,
    );
    assert.equal(unknownApp.object, undefined);
    assert.equal(messages.render(unknownApp.verb), "Ran a Mac action");
    assert.equal(
      labels(call("macuse_act", { action: { type: "app_activate", app: "Safari" } }))[1],
      "Activated Safari",
    );

    // Wait conditions only attach condition.text when the kind interpolates text.
    for (const kind of ["window_title", "window_url", "title_contains", "document_contains"]) {
      const label = cardLabel(
        call("macuse_wait", { condition: { kind, text: "Private Title" } }),
        false,
      );
      assert.equal(label.object, undefined, kind);
      assert.doesNotMatch(messages.render(label.verb), /Private Title/u, kind);
    }
    for (const kind of ["element_present", "element_absent", "ocr_present", "ocr_absent"]) {
      const label = cardLabel(call("macuse_wait", { condition: { kind, text: "Ready" } }), false);
      assert.equal(label.object, "Ready", kind);
      assert.match(messages.render(label.verb), /Ready/u, kind);
    }
  },
);

nodeTest(
  "Roam strips terminal controls and BiDi overrides and truncates safely by Unicode code points",
  () => {
    const app =
      "\x1b[1mNotes\x1b[0m\x1b]0;bad\x07\x1bPbad\x1b\\\x98bad\x9c\x9ebad\x9c\x9fbad\x9c\x1bM\x9b33m\x00\x85\r\nWork";
    const input = call("macuse_observe", { app, windowTitle: "Plan" });
    assert.equal(labels(input)[1], "Observed Notes Work · Plan");
    assert.equal(detailOf(input).target, "Notes Work · Plan");
    assert.equal(sanitizeInline("Screen\t1\nPreview.png"), "Screen 1 Preview.png");
    assert.equal(
      sanitizeInline("Safe\u202eText\u2066Here\u2069\u200e\u200f\u061c"),
      "SafeTextHere",
    );
    assert.equal(sanitizeInline("\u202e\u2066"), "");

    const exact96 = `${"a".repeat(95)}😀`;
    assert.equal(sanitizeInline(exact96), exact96);
    assert.equal(sanitizeInline(`${exact96}b`), `${"a".repeat(95)}…`);
    const emojiTruncated = sanitizeInline(`${"a".repeat(94)}😀bc`);
    assert.equal(Array.from(emojiTruncated).length, 96);
    assert.equal(emojiTruncated, `${"a".repeat(94)}😀…`);
    assert.equal(emojiTruncated.isWellFormed(), true);
    assert.equal(sanitizeInline("x".repeat(100_000)), `${"x".repeat(95)}…`);
  },
);

nodeTest(
  "Roam opens only confirmed screenshot paths, reads JSON footers safely, and formats facts",
  () => {
    const path = "/tmp/Screen 1.png";
    const savedImage = { path, width: 800, height: 600, mimeType: "image/png" };
    const input = call("macuse_observe", { displayId: 3, saveImagePath: path }, { savedImage });
    assert.equal(file(input), path);
    const unusual = "/tmp/Screen\t1\nPreview.png";
    assert.equal(file(call("macuse_observe", {}, { savedImage: { path: unusual } })), unusual);
    assert.equal(file(call("macuse_observe", {}, { savedImage: { path: "a\0b" } })), undefined);
    assert.equal(detailOf(input).target, "Display 3");
    assert.equal(detailOf(input).image?.metadata, "800 × 600 · PNG");

    const { details: _details, ...bare } = input;
    assert.equal(file(bare), undefined);
    assert.equal(
      file({ ...bare, output: `Window text\n${JSON.stringify({ tool: input.name, savedImage })}` }),
      path,
    );
    assert.equal(file({ ...bare, output: JSON.stringify({ savedImage }) }), undefined);
    assert.equal(file({ ...bare, output: "{partial" }), undefined);

    // Settled codemode subject fallbacks and footer-only elementCount.
    const settledSubject = {
      name: "macuse_observe",
      session,
      status: /** @type {const} */ ("done"),
      args: { kind: /** @type {const} */ ("object"), value: { saveImagePath: "/tmp/req.png" } },
      subject: { savedImagePath: "/tmp/settled.png" },
    };
    assert.equal(file(settledSubject), "/tmp/settled.png");
    assert.equal(detailOf(settledSubject).image?.path, "/tmp/settled.png");
    assert.equal(
      file({ ...settledSubject, subject: { path: "/tmp/alt-settled.png" } }),
      "/tmp/alt-settled.png",
    );
    const footerObserve = {
      name: "macuse_observe",
      session,
      status: /** @type {const} */ ("done"),
      args: { kind: /** @type {const} */ ("object"), value: { app: "Notes" } },
      output: `Preview\n${JSON.stringify({ tool: "macuse_observe", elementCount: 7 })}`,
    };
    assert.equal(detailOf(footerObserve).facts, "7 elements");
    assert.equal(detailOf(footerObserve, deMessages).facts, "7 Elemente");

    assert.equal(
      detailOf(
        call("macuse_list", {}, { apps: [{}], windows: [{}], browsers: [{ tabs: [{}, {}] }] }),
      ).facts,
      "1 app · 1 window · 2 tabs",
    );
    assert.equal(
      detailOf(
        call(
          "macuse_wait",
          { saveImagePath: "/tmp/w.png" },
          { matched: true, matchedCondition: { kind: "window_absent" } },
        ),
      ).facts,
      "Window closed",
    );
    assert.equal(
      detailOf(
        call(
          "macuse_act",
          { saveImagePath: "/tmp/w.png" },
          { completedCount: 1, totalCount: 1, observationSkipped: "window_closed" },
        ),
      ).facts,
      "1 of 1 completed · Window closed",
    );
  },
);
