import assert from "node:assert/strict";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
import { tools } from "../../lib/tools.mjs";
import { cardDescription, detailOf, file } from "../../roam/macuse-card-details.ts";
import {
  cardLabel,
  failure,
  headline,
  labelParts,
  plainHeadline,
  runSummary,
  sanitizeInline,
  shouldUsePlainHeadline,
} from "../../roam/macuse-card-format.ts";
import {
  MACUSE_CONDITION_KEYS,
  MACUSE_DE_CONDITION_KEYS,
  MACUSE_DE_SURFACE_KEYS,
  MACUSE_DE_VERB_KEYS,
  MACUSE_VERB_KEYS,
  messages,
  SURFACE_SCOPES,
} from "../../roam/messages.ts";
import {
  call,
  currentHostId,
  deMessages,
  germanRecordingHandoffMessage,
  hostFunction,
  record,
  recordingHandoffMessage,
  recordingHostId,
  renderMessageWithCatalog,
  session,
} from "./roam-web-ui.test-support.mjs";
import { textProp } from "./roam-settings-ui.test-support.mjs";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */
/** @typedef {import("@earendil-works/pi-roam/v1/web/transcript").ItemCall} Call */

/** @param {Call} input */
function labels(input) {
  const { kind, object, count } = labelParts(input);
  return [headline(object, kind, true, count), headline(object, kind, false, count)];
}

nodeTest("Roam names every Macuse tool while it runs and after it settles", () => {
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

nodeTest("Roam shows requested scopes, filters and reset intent before results arrive", () => {
  /** @param {string} name @param {Args} args */
  function running(name, args) {
    return detailOf({ ...call(name, args), status: "running" });
  }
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

nodeTest("Roam distinguishes a refused step from a batch that never started", () => {
  const refused = { status: "refused", error: { code: "not_dispatched" } };
  const before = call("macuse_act", {}, { dispatched: false, completedCount: 0, steps: [refused] });
  assert.equal(failure(before), "notSent");
  for (const dispatched of [false, true]) {
    const result = {
      dispatched,
      completedCount: 1,
      totalCount: 2,
      steps: [{ status: "ok" }, refused],
    };
    const detail = detailOf(call("macuse_act", {}, result));
    assert.equal(detail.reason, "failed");
    assert.equal(detail.notSent, false);
    assert.equal(detail.facts, "1 of 2 completed");
  }
  assert.equal(failure(call("macuse_act", {}, { dispatched: true, steps: [refused] })), "failed");
});

nodeTest("Roam never claims completion for failed, interrupted or cancelled Macuse batches", () => {
  const args = { actions: [{ type: "click" }, { type: "type", value: "private" }] };
  const result = {
    completedCount: 1,
    totalCount: 2,
    steps: [{ status: "ok" }, { status: "failed", error: { code: "focus_required" } }],
  };
  for (const status of /** @type {const} */ (["error", "interrupted", "cancelled"])) {
    const input = { ...call("macuse_act", args, result), status };
    assert.equal(shouldUsePlainHeadline(input), true, status);
    const parts = labelParts(input);
    assert.deepEqual(parts, { kind: "macuse_act", object: "", count: 2 });
    assert.equal(plainHeadline(parts.object, parts.kind, parts.count), "Run 2 Mac actions");
  }
});

nodeTest("Roam limits action labels to context, never typed content or URL credentials", () => {
  const url = "https://example.com/orders?token=private";
  const actions = [
    { type: "page_open", url },
    { type: "page_fill", value: "private", target: { name: "Search" } },
    { type: "page_read" },
  ];
  const args = { actions };
  assert.deepEqual(labels(call("macuse_act", args)), [
    "Running 3 Mac actions",
    "Ran 3 Mac actions",
  ]);
  assert.deepEqual(
    actions.map((action) => labels(call("macuse_act", { action }))[1]),
    ["Opened tab for example.com", "Typed in Search", "Read a browser tab"],
  );
  assert.equal(
    labels(call("macuse_act", { action: { type: "page_navigate", url } }))[0],
    "Navigating to example.com",
  );
  const result = {
    completedCount: 1,
    totalCount: 3,
    steps: [{ status: "ok" }, { status: "failed", error: { code: "focus_required" } }],
    userFocusChanged: true,
  };
  const detail = detailOf({ ...call("macuse_act", args, result), status: "error" });
  assert.equal(detail.reason, "focus");
  assert.equal(detail.focus, "focusMoved");
  assert.equal(detail.facts, "1 of 3 completed");
  assert.deepEqual(
    detail.items.map(({ status }) => status),
    ["done", "failed", "notRun"],
  );
  assert.doesNotMatch(JSON.stringify(detail), /private/u);
});

nodeTest("Roam names Accessibility actions by their advertised action and control", () => {
  const action = { type: "action", name: "AXIncrement", ref: { text: "Stepper" } };
  assert.deepEqual(labels(call("macuse_act", { action })), [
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
});

nodeTest("Roam identifies pid targets and Safari page tabs before generic windows", () => {
  assert.equal(detailOf(call("macuse_observe", { pid: 42 })).target, "PID 42");
  assert.equal(labels(call("macuse_observe", { pid: 42 }))[1], "Observed PID 42");
  for (const tab of [{ tabIndex: 2 }, { tabId: "tab-1" }]) {
    assert.equal(
      detailOf(call("macuse_act", { windowId: 5, ...tab, action: { type: "page_read" } })).target,
      "Browser tab",
    );
  }
  assert.equal(detailOf(call("macuse_act", { windowId: 5 })).target, "Window 5");
});

nodeTest("Roam only marks the current step active while the call is running and awake", () => {
  const args = { actions: [{ type: "click" }, { type: "press" }, { type: "type" }] };
  const input = call("macuse_act", args, { steps: [{ status: "ok" }] });
  const active = detailOf({ ...input, status: "running" });
  assert.deepEqual(
    active.items.map(({ status }) => status),
    ["done", "pending", "queued"],
  );
  for (const queued of [
    detailOf({ ...input, status: "pending" }),
    detailOf({ ...input, status: "parked" }),
    detailOf({ ...input, status: "running", parked: true }),
  ]) {
    assert.equal(
      queued.items.some(({ status }) => status === "pending"),
      false,
    );
  }
  const partial = call("macuse_act", args, {
    outcome: "not_dispatched",
    steps: [{ status: "failed", error: { code: "focus_required" } }, { status: "unknown_outcome" }],
  });
  assert.equal(failure(partial), "unknown");
  assert.equal(detailOf(partial).reason, "unknown");
  assert.equal(detailOf(partial).notSent, false);
  const contradicted = call("macuse_act", args, { outcome: "not_dispatched", dispatched: true });
  assert.equal(detailOf(contradicted).notSent, false);
  const interrupted = call("macuse_act", args, { outcome: "not_dispatched" });
  assert.equal(detailOf({ ...interrupted, status: "interrupted" }).notSent, false);
  assert.equal(detailOf(partial).items[2]?.status, "unconfirmed");
});

nodeTest("Roam leaves missing step outcomes unconfirmed after a disconnect or interruption", () => {
  const args = { actions: [{ type: "click" }, { type: "type" }] };
  const disconnected = call("macuse_act", args, { outcome: "unknown", steps: [] });
  const interrupted = call("macuse_act", args);
  for (const outcome of ["unknown", "unknown_outcome"]) {
    assert.equal(failure(call("macuse_act", args, { outcome })), "unknown");
    const step = detailOf(call("macuse_act", args, { steps: [{ status: outcome }] }));
    assert.equal(step.reason, "unknown");
    assert.equal(step.items[0]?.status, "unconfirmed");
  }
  for (const detail of [
    detailOf(disconnected),
    detailOf({ ...interrupted, status: "interrupted" }),
  ]) {
    assert.equal(detail.items.length, 2);
    for (const item of detail.items) {
      assert.equal(item.status, "unconfirmed");
    }
  }
});

nodeTest(
  "Roam keeps a completed prefix without guessing what happened after contact was lost",
  () => {
    const args = { actions: [{ type: "click" }, { type: "type" }, { type: "press" }] };
    const prefix = { completedCount: 1, steps: [{ status: "ok" }] };
    const interrupted = call("macuse_act", args, prefix);
    const unknown = call("macuse_act", args, { ...prefix, error: { code: "unknown_outcome" } });
    for (const detail of [detailOf(unknown), detailOf({ ...interrupted, status: "interrupted" })]) {
      assert.deepEqual(
        detail.items.map(({ status }) => status),
        ["done", "unconfirmed", "unconfirmed"],
      );
    }
  },
);

nodeTest(
  "Roam strips terminal strings and controls from targets and never shows raw errors",
  () => {
    const app =
      "\x1b[1mNotes\x1b[0m\x1b]0;bad\x07\x1bPbad\x1b\\\x98bad\x9c\x9ebad\x9c\x9fbad\x9c\x1bM\x9b33m\x00\x85\r\nWork";
    const input = call("macuse_observe", { app, windowTitle: "Plan" });
    assert.equal(labels(input)[1], "Observed Notes Work · Plan");
    assert.equal(detailOf(input).target, "Notes Work · Plan");
    for (const [scope, title] of Object.entries({
      dock: "Dock",
      menubar: "Menu bar",
      clipboard: "Clipboard",
      notifications: "Notifications",
    })) {
      assert.equal(labels(call("macuse_observe", { scope }))[1], `Observed ${title}`);
    }
    const error = { code: "wrong_host", message: "\x1b]2;bad\x07 macuse_act: internal stack" };
    const wrong = detailOf(call("macuse_act", {}, { error, outcome: "not_dispatched" }));
    assert.equal(wrong.notSent, true);
    assert.equal(wrong.reason, "wrongMac");
    assert.doesNotMatch(JSON.stringify(wrong), /stack|wrong_host|not_dispatched|bad/u);
    assert.equal(
      failure({
        ...input,
        diagnostics: [{ severity: "error", message: "timeout", code: "timeout" }],
      }),
      "timeout",
    );
    assert.equal(failure(call("macuse_act", {}, { outcome: "unknown" })), "unknown");
    assert.equal(failure(call("macuse_act", {}, { outcome: "not_dispatched" })), "notSent");
    for (const toolName of ["macuse_observe", "macuse_wait"]) {
      const failedCall = {
        ...call(toolName, {}, { outcome: "not_dispatched", dispatched: false }),
        status: /** @type {const} */ ("error"),
      };
      assert.equal(failure(failedCall), "failed", toolName);
      const failedDetail = detailOf(failedCall);
      assert.equal(failedDetail.reason, "failed", toolName);
      assert.equal(failedDetail.notSent, false, toolName);
    }
    assert.equal(
      failure(call("macuse_act", {}, { error: { code: "permission_denied" } })),
      "unavailable",
    );
    assert.equal(
      failure(
        call("macuse_act", {}, { dispatched: false, steps: [{ status: "ok", type: "page_read" }] }),
      ),
      undefined,
    );
  },
);

nodeTest("Roam localizes disconnected recordings from structured evidence", () => {
  for (const [host, en, de] of /** @type {const} */ ([
    [undefined, "Recording ended.", "Aufzeichnung beendet."],
    [
      currentHostId,
      "Previous workflow recording ended when the host process restarted or disconnected.",
      "Die vorherige Ablaufaufzeichnung endete durch einen Neustart oder eine unterbrochene Verbindung zum Mac.",
    ],
    [`\x1b[1m${recordingHostId}\x07`, recordingHandoffMessage, germanRecordingHandoffMessage],
  ])) {
    const input = call(
      "macuse_record_status",
      {},
      {
        active: false,
        stopReason: "disconnect",
        hostId: currentHostId,
        ...(host === undefined ? {} : { recordingHostId: host }),
        summary: recordingHandoffMessage,
      },
    );
    const description = cardDescription(input);
    assert.ok(isObject(description));
    assert.equal(messages.render(description), en);
    assert.equal(deMessages.render(description), de);
    assert.equal(detailOf(input).recordingNotice, en);
    assert.equal(detailOf(input, deMessages).recordingNotice, de);
  }
});

nodeTest("Roam classifies explicit structured failure codes", () => {
  for (const [code, expected] of /** @type {const} */ ([
    ["target_not_found", "targetNotFound"],
    ["ambiguous_target", "ambiguousTarget"],
    ["target_changed", "targetChanged"],
    ["verification_failed", "verificationFailed"],
    ["already_recording", "alreadyRecording"],
    ["invalid_argument", "invalidArgument"],
    ["session_detached", "sessionDetached"],
  ])) {
    const input = {
      ...call("macuse_act", { action: { type: "click" } }, { error: { code } }),
      status: /** @type {const} */ ("error"),
    };
    assert.equal(failure(input), expected, code);
    assert.equal(detailOf(input).reason, expected, code);
  }
  assert.equal(
    detailOf(
      call("macuse_act", {}, { error: { code: "session_detached" }, outcome: "not_dispatched" }),
    ).notSent,
    true,
  );
});

nodeTest("Roam uses neutral wording for failed observations and waits", () => {
  const observed = {
    ...call(
      "macuse_observe",
      { app: "Notes", saveImagePath: "/tmp/out.png" },
      { error: { code: "target_not_found", message: "No matching running application." } },
    ),
    status: /** @type {const} */ ("error"),
  };
  const observedParts = labelParts(observed);
  assert.equal(shouldUsePlainHeadline(observed), true);
  assert.deepEqual(observedParts, { kind: "observe", object: "Notes", count: 1 });
  assert.equal(plainHeadline("Notes", "observe", 1), "Observe Notes");
  const waited = call(
    "macuse_wait",
    { condition: { kind: "ocr_present", text: "Done" }, saveImagePath: "/tmp/out.png" },
    { matched: false },
  );
  assert.equal(shouldUsePlainHeadline(waited), true);
  assert.equal(plainHeadline("“Done” to appear", "wait", 1), "Wait for “Done” to appear");
  assert.equal(shouldUsePlainHeadline({ ...call("macuse_list"), status: "error" }), false);
});

nodeTest("Roam reports truncated action details without guessing outcomes", () => {
  const settled = {
    name: "macuse_act",
    session,
    status: /** @type {const} */ ("done"),
    args: { kind: /** @type {const} */ ("cut"), text: '{"actions":[{"type":"click","ref":' },
    toolCall: "tc-script/c1",
    depth: 1,
    subject: null,
  };
  assert.equal(shouldUsePlainHeadline(settled), false);
  assert.deepEqual(labelParts(settled), { kind: "macuse_act", object: "", count: 0 });
  const done = detailOf(settled);
  assert.equal(done.truncatedActions, true);
  assert.equal(done.facts, "Action details truncated");
  assert.deepEqual(done.items, []);
  assert.equal(done.reason, undefined);

  const failed = { ...settled, status: /** @type {const} */ ("error") };
  assert.equal(shouldUsePlainHeadline(failed), true);
  assert.equal(plainHeadline("", "macuse_act", 0), "Run Mac actions");
  assert.equal(detailOf(failed).reason, "failed");
  assert.equal(detailOf(failed).facts, "Action details truncated");
});

nodeTest("Roam opens only confirmed screenshot paths and reads Macuse's text footer", () => {
  const path = "/tmp/Screen 1.png";
  const savedImage = { path, width: 800, height: 600, mimeType: "image/png" };
  const input = call("macuse_observe", { displayId: 3, saveImagePath: path }, { savedImage });
  assert.equal(file(input), path);
  const unusual = "/tmp/Screen\t1\nPreview.png";
  assert.equal(sanitizeInline("Screen\t1\nPreview.png"), "Screen 1 Preview.png");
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
  assert.equal(
    detailOf(call("macuse_list", {}, { apps: [{}], windows: [{}], browsers: [{ tabs: [{}, {}] }] }))
      .facts,
    "1 app · 1 window · 2 tabs",
  );
});

nodeTest("Roam strips BiDi controls and truncates by Unicode code points", () => {
  assert.equal(sanitizeInline("Safe\u202eText\u2066Here\u2069\u200e\u200f\u061c"), "SafeTextHere");
  assert.equal(sanitizeInline("\u202e\u2066"), "");
  const emoji = `${"a".repeat(94)}😀bc`;
  const truncated = sanitizeInline(emoji);
  assert.equal(Array.from(truncated).length, 96);
  assert.equal(truncated, `${"a".repeat(94)}😀…`);
  assert.equal(truncated.isWellFormed(), true);
});

nodeTest(
  "Roam classifies wait timeouts, stale snapshots, unavailable errors, and refused clicks",
  () => {
    const singleWaitTimeout = call(
      "macuse_wait",
      { condition: { kind: "ocr_present", text: "Done" } },
      { matched: false },
    );
    assert.equal(failure(singleWaitTimeout), "timeout");
    assert.equal(detailOf(singleWaitTimeout).waitTimeout, true);

    // Unmapped diagnostics must not mask a single-condition wait timeout.
    const diagnosedWaitTimeout = {
      ...singleWaitTimeout,
      diagnostics: [
        { severity: /** @type {const} */ ("error"), message: "unmapped", code: "custom_note" },
      ],
    };
    assert.equal(failure(diagnosedWaitTimeout), "timeout");
    assert.equal(detailOf(diagnosedWaitTimeout).waitTimeout, true);

    // A known error code on macuse_wait still takes precedence over matched: false.
    const staleWait = call(
      "macuse_wait",
      { condition: { kind: "element_present" } },
      { matched: false, error: { code: "stale_snapshot" } },
    );
    assert.equal(failure(staleWait), "staleSnapshot");
    assert.equal(detailOf(staleWait).waitTimeout, false);

    const actWaitTimeout = call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "page_wait" }] },
      { steps: [{ status: "ok" }, { status: "failed", timedOut: true }] },
    );
    assert.equal(detailOf(actWaitTimeout).reason, "timeout");
    assert.equal(detailOf(actWaitTimeout).waitTimeout, true);

    const actClickTimeout = call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Save" } } },
      { error: { code: "timeout" } },
    );
    assert.equal(detailOf(actClickTimeout).reason, "timeout");
    assert.equal(detailOf(actClickTimeout).waitTimeout, false);

    for (const code of ["capture_unavailable", "clipboard_unavailable", "unsupported_action"]) {
      assert.equal(failure(call("macuse_act", {}, { error: { code } })), "unavailable", code);
    }
    assert.equal(
      failure(call("macuse_act", {}, { error: { code: "stale_snapshot" } })),
      "staleSnapshot",
    );

    const refusedClick = {
      ...call(
        "macuse_act",
        { action: { type: "click", ref: { text: "Privacy & Security" } } },
        { outcome: "not_dispatched", dispatched: false, steps: [] },
      ),
      status: /** @type {const} */ ("error"),
    };
    assert.equal(shouldUsePlainHeadline(refusedClick), true);
    const parts = labelParts(refusedClick);
    assert.equal(plainHeadline(parts.object, parts.kind, parts.count), "Click Privacy & Security");

    // Bare CardCall (StepsView strips details/output) also avoids past tense on errored single actions.
    const bareErroredClick = {
      name: "macuse_act",
      session,
      status: /** @type {const} */ ("error"),
      args: {
        kind: /** @type {const} */ ("object"),
        value: { action: { type: "click", ref: { text: "Privacy & Security" } } },
      },
    };
    assert.equal(shouldUsePlainHeadline(bareErroredClick), true);
    assert.equal(shouldUsePlainHeadline({ ...bareErroredClick, status: "done" }), false);

    // Settled codemode scripts recover saved screenshots from subject, and window_absent/window_closed report cleanly.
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

nodeTest(
  "Roam EN and DE catalogs maintain 1:1 parity, idiomatic German copy, and plain-English settings",
  () => {
    const enRow = messages.translations.find((row) => row.locale === "en");
    const deRow = messages.translations.find((row) => row.locale === "de");
    assert.ok(enRow !== undefined && deRow !== undefined);
    const enCatalog = record(enRow.messages);
    const deCatalog = record(deRow.messages);
    const enKeys = Object.keys(enCatalog).sort((a, b) => a.localeCompare(b));
    const deKeys = Object.keys(deCatalog).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(deKeys, enKeys);

    for (const key of enKeys) {
      assert.equal(typeof deCatalog[key], typeof enCatalog[key], key);
      if (typeof enCatalog[key] === "string") {
        assert.ok(enCatalog[key].trim() !== "", `Empty en.${key}`);
        assert.ok(
          typeof deCatalog[key] === "string" && deCatalog[key].trim() !== "",
          `Empty de.${key}`,
        );
        for (const text of [enCatalog[key], deCatalog[key]]) {
          assert.doesNotMatch(
            text,
            /MACUSE_IDLE_TIMEOUT_MS|MACUSE_NO_PERMISSION_PROMPT|Helper idle timeout|held snapshots|\(env\)/u,
            `Developer jargon leaked in ${key}: ${text}`,
          );
        }
      }
    }

    assert.deepEqual(
      [...MACUSE_DE_VERB_KEYS].sort((a, b) => a.localeCompare(b)),
      [...MACUSE_VERB_KEYS].sort((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(
      [...MACUSE_DE_CONDITION_KEYS].sort((a, b) => a.localeCompare(b)),
      [...MACUSE_CONDITION_KEYS].sort((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(
      [...MACUSE_DE_SURFACE_KEYS].sort((a, b) => a.localeCompare(b)),
      [...SURFACE_SCOPES].sort((a, b) => a.localeCompare(b)),
    );

    const enHeadlineFn = enCatalog["headline"];
    const deHeadlineFn = deCatalog["headline"];
    const enPlainFn = enCatalog["plainHeadline"];
    const dePlainFn = deCatalog["plainHeadline"];
    assert.ok(
      hostFunction(enHeadlineFn) &&
        hostFunction(deHeadlineFn) &&
        hostFunction(enPlainFn) &&
        hostFunction(dePlainFn),
    );
    for (const verb of MACUSE_VERB_KEYS) {
      for (const object of ["", "Save"]) {
        for (const running of [true, false]) {
          /** @type {string} */
          const enText = String(enHeadlineFn(object, verb, running, 1));
          /** @type {string} */
          const deText = String(deHeadlineFn(object, verb, running, 1));
          assert.ok(enText.trim() !== "", `Empty en headline for ${verb}`);
          assert.ok(deText.trim() !== "", `Empty de headline for ${verb}`);
          assert.doesNotMatch(deText, /undefined/u, verb);
        }
        assert.ok(String(dePlainFn(object, verb, 1)).trim() !== "", `Empty de plain for ${verb}`);
      }
    }

    // German cardLabel and cardDescription translate structured labels and combined collapsed descriptions.
    const surfaceLabel = cardLabel(call("macuse_observe", { scope: "menubar" }), false);
    assert.equal(renderMessageWithCatalog(enCatalog, surfaceLabel.verb), "Observed Menu bar");
    assert.equal(renderMessageWithCatalog(deCatalog, surfaceLabel.verb), "Menüleiste beobachtet");

    const waitLabel = cardLabel(
      call("macuse_wait", { condition: { kind: "ocr_present", text: "Done" } }),
      false,
    );
    assert.equal(waitLabel.object, "Done");
    assert.equal(
      renderMessageWithCatalog(enCatalog, waitLabel.verb),
      "Waited for “Done” to appear",
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, waitLabel.verb),
      "Auf das Erscheinen von „Done“ gewartet",
    );

    const hostLabel = cardLabel(
      call("macuse_act", { action: { type: "page_open", url: "https://example.com/a" } }),
      false,
    );
    assert.equal(hostLabel.object, "example.com");
    assert.equal(renderMessageWithCatalog(enCatalog, hostLabel.verb), "Opened tab for example.com");
    assert.equal(
      renderMessageWithCatalog(deCatalog, hostLabel.verb),
      "Tab für example.com geöffnet",
    );

    // Structured targets (browser tab / window id) are preserved in localized headlines for type, paste, and actions.
    const tabFillLabel = cardLabel(
      call("macuse_act", { tabId: "tab-1", action: { type: "page_fill", value: "secret" } }),
      false,
    );
    assert.equal(tabFillLabel.object, undefined);
    assert.equal(renderMessageWithCatalog(enCatalog, tabFillLabel.verb), "Typed in Browser tab");
    assert.equal(
      renderMessageWithCatalog(deCatalog, tabFillLabel.verb),
      "Text im Browser-Tab eingegeben",
    );

    const windowPasteLabel = cardLabel(
      call("macuse_act", { windowId: 7, action: { type: "paste" } }),
      true,
    );
    assert.equal(renderMessageWithCatalog(enCatalog, windowPasteLabel.verb), "Pasting in Window 7");
    assert.equal(
      renderMessageWithCatalog(deCatalog, windowPasteLabel.verb),
      "Text wird in das Fenster 7 eingefügt",
    );

    const windowActionLabel = cardLabel(
      call("macuse_act", { windowId: 7, action: { type: "action", name: "AXIncrement" } }),
      false,
    );
    assert.equal(
      renderMessageWithCatalog(enCatalog, windowActionLabel.verb),
      "Performed AXIncrement on Window 7",
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, windowActionLabel.verb),
      "AXIncrement im Fenster 7 ausgeführt",
    );

    const tabActionLabel = cardLabel(
      call("macuse_act", { tabId: "tab-1", action: { type: "action", name: "AXPress" } }),
      false,
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, tabActionLabel.verb),
      "AXPress im Browser-Tab ausgeführt",
    );

    const rawActionLabel = cardLabel(
      call("macuse_act", {
        action: { type: "action", name: "AXIncrement", ref: { text: "Stepper" } },
      }),
      false,
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, rawActionLabel.verb),
      "AXIncrement auf Stepper ausgeführt",
    );

    const rawFillLabel = cardLabel(
      call("macuse_act", {
        action: { type: "page_fill", target: { name: "Search" }, value: "secret" },
      }),
      false,
    );
    assert.equal(rawFillLabel.object, "Search");
    assert.equal(renderMessageWithCatalog(enCatalog, rawFillLabel.verb), "Typed in Search");
    assert.equal(
      renderMessageWithCatalog(deCatalog, rawFillLabel.verb),
      "Text in Search eingegeben",
    );

    // App-supplied control name literally named "Browser-Tab" stays intact ("in Browser-Tab").
    const rawBrowserTabLabel = cardLabel(
      call("macuse_act", {
        action: { type: "page_fill", target: { name: "Browser-Tab" }, value: "secret" },
      }),
      false,
    );
    assert.equal(rawBrowserTabLabel.object, "Browser-Tab");
    assert.equal(
      renderMessageWithCatalog(deCatalog, rawBrowserTabLabel.verb),
      "Text in Browser-Tab eingegeben",
    );

    assert.equal(
      deCatalog["toolRecordStartNote"],
      "Einen Desktop-Ablauf mit Zeitstempeln zur Prüfung oder Wiedergabe aufzeichnen.",
    );

    const menubarPasteLabel = cardLabel(
      call("macuse_act", { scope: "menubar", action: { type: "paste" } }),
      false,
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, menubarPasteLabel.verb),
      "Text in der Menüleiste eingefügt",
    );

    const recordingWithCounts = call(
      "macuse_record_status",
      {},
      {
        active: true,
        windows: [{}],
        stepCount: 0,
      },
    );
    const recordingWithCountsDesc = cardDescription(recordingWithCounts);
    assert.ok(isObject(recordingWithCountsDesc));
    for (const [t, expected] of /** @type {const} */ ([
      [messages, "Recording · 1 window · 0 steps"],
      [deMessages, "Aufzeichnung läuft · 1 Fenster · 0 Schritte"],
    ])) {
      assert.equal(t.render(recordingWithCountsDesc), expected);
      assert.equal(detailOf(recordingWithCounts, t).facts, expected);
    }

    // Combined collapsed descriptions stay translatable in both EN and DE, including truncated args + partial completion.
    const truncatedPartial = call(
      "macuse_act",
      {},
      {
        completedCount: 1,
        totalCount: 3,
        observationSkipped: "window_closed",
        savedImage: { path: "/tmp/a.png", width: 800, height: 600, mimeType: "image/png" },
      },
    );
    const truncatedPartialCut = {
      ...truncatedPartial,
      args: { kind: /** @type {const} */ ("cut"), text: '{"actions":[' },
    };
    const cutDesc = cardDescription(truncatedPartialCut);
    assert.ok(
      isObject(cutDesc),
      "Combined collapsed description must be a translatable MessageData",
    );
    assert.equal(
      renderMessageWithCatalog(enCatalog, cutDesc),
      "1 of 3 completed · Window closed · Action details truncated · 800 × 600 · PNG",
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, cutDesc),
      "1 von 3 abgeschlossen · Fenster geschlossen · Aktionsdetails gekürzt · 800 × 600 · PNG",
    );

    const targetlessTruncatedPartial = {
      name: "macuse_act",
      session,
      status: /** @type {const} */ ("done"),
      args: { kind: /** @type {const} */ ("cut"), text: '{"actions":[' },
      details: { macuse: { completedCount: 2, totalCount: 4 } },
    };
    const targetlessDesc = cardDescription(targetlessTruncatedPartial);
    assert.ok(isObject(targetlessDesc));
    assert.equal(
      renderMessageWithCatalog(enCatalog, targetlessDesc),
      "2 of 4 completed · Action details truncated",
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, targetlessDesc),
      "2 von 4 abgeschlossen · Aktionsdetails gekürzt",
    );

    const displayObserveDesc = cardDescription(
      call(
        "macuse_observe",
        { displayId: 2 },
        {
          elements: [{}, {}],
          savedImage: { path: "/tmp/d.png", width: 1200, height: 800, mimeType: "image/png" },
        },
      ),
    );
    assert.ok(isObject(displayObserveDesc));
    assert.equal(
      renderMessageWithCatalog(enCatalog, displayObserveDesc),
      "Display 2 · 2 elements · 1200 × 800 · PNG",
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, displayObserveDesc),
      "Bildschirm 2 · 2 Elemente · 1200 × 800 · PNG",
    );

    const listWithContextDesc = cardDescription({
      ...call(
        "macuse_list",
        { app: "Brave" },
        {
          apps: [{}],
          windows: [{}, {}],
          observationSkipped: "window_closed",
          savedImage: { path: "/tmp/l.png", width: 640, height: 480, mimeType: "image/png" },
        },
      ),
    });
    assert.ok(isObject(listWithContextDesc));
    assert.equal(
      renderMessageWithCatalog(enCatalog, listWithContextDesc),
      "Brave · 1 app · 2 windows · Window closed · 640 × 480 · PNG",
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, listWithContextDesc),
      "Brave · 1 App · 2 Fenster · Fenster geschlossen · 640 × 480 · PNG",
    );

    const deRunSummary = deCatalog["runSummary"];
    assert.ok(hostFunction(deRunSummary));
    assert.equal(deRunSummary("macuse_list", 1, "first"), "Mac-Ziele geprüft");
    assert.equal(deRunSummary("macuse_observe", 2, "later"), "Mac 2-mal beobachtet");
    assert.equal(deRunSummary("macuse_wait", 1, "first"), "Auf eine Änderung gewartet");
    assert.equal(deRunSummary("macuse_wait", 2, "later"), "auf eine Änderung 2-mal gewartet");
    assert.equal(enCatalog["idleTimeoutDefaultValue"], "Mac default");
    assert.equal(deCatalog["idleTimeoutDefaultValue"], "Mac-Standard");

    // Plural German surface nouns use "werden" while running; hover uses V2 word order; surfaces use locatives.
    for (const [scope, expectedDe] of /** @type {const} */ ([
      ["extras", "Menüleistenobjekte werden beobachtet"],
      ["menus", "Menüs werden beobachtet"],
      ["notifications", "Mitteilungen werden beobachtet"],
      ["menubar", "Menüleiste wird beobachtet"],
      ["dock", "Dock wird beobachtet"],
      ["clipboard", "Zwischenablage wird beobachtet"],
    ])) {
      const runningLabel = cardLabel(call("macuse_observe", { scope }), true);
      assert.equal(renderMessageWithCatalog(deCatalog, runningLabel.verb), expectedDe, scope);
    }
    const hoverRun = cardLabel(
      call("macuse_act", { action: { type: "hover", ref: { text: "Save" } } }),
      true,
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, hoverRun.verb),
      "Mauszeiger wird über Save bewegt",
    );
    assert.equal(deHeadlineFn("", "hover", true, 1), "Mauszeiger wird über Steuerelement bewegt");
    const dockAction = cardLabel(
      call("macuse_act", { scope: "dock", action: { type: "action", name: "AXPress" } }),
      false,
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, dockAction.verb),
      "AXPress im Dock ausgeführt",
    );
    const clipboardAction = cardLabel(
      call("macuse_act", { scope: "clipboard", action: { type: "action", name: "AXPress" } }),
      false,
    );
    assert.equal(
      renderMessageWithCatalog(deCatalog, clipboardAction.verb),
      "AXPress in der Zwischenablage ausgeführt",
    );

    // Running macuse_list localizes pid, windowId, displayId, surface scopes, and tabId in EN & DE.
    for (const [args, enExpected, deExpected] of /** @type {const} */ ([
      [{ pid: 42 }, "PID 42 · Apps, windows", "PID 42 · Apps, Fenster"],
      [{ windowId: 5 }, "Window 5 · Apps, windows", "Fenster 5 · Apps, Fenster"],
      [{ displayId: 2 }, "Display 2 · Apps, windows", "Bildschirm 2 · Apps, Fenster"],
      [{ scope: "menubar" }, "Menu bar · Apps, windows", "Menüleiste · Apps, Fenster"],
      [{ tabId: "tab-1" }, "Browser tab · Apps, windows", "Browser-Tab · Apps, Fenster"],
    ])) {
      const desc = cardDescription({ ...call("macuse_list", args), status: "running" });
      assert.ok(isObject(desc));
      assert.equal(renderMessageWithCatalog(enCatalog, desc), enExpected);
      assert.equal(renderMessageWithCatalog(deCatalog, desc), deExpected);
    }
  },
);

nodeTest(
  "Roam card formatting handles wait objects, partial/running steps, failure precedence, counts, titles, and action labels",
  () => {
    // Z11-01: Only attach object to cardLabel for condition kinds that interpolate text.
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

    // Z11-03: status: "done" partial batches do not mark missing trailing steps done.
    const partialDone = detailOf(
      call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }, { type: "press" }] },
        { completedCount: 1, totalCount: 3, steps: [{ status: "ok" }] },
      ),
    );
    assert.deepEqual(
      partialDone.items.map(({ status }) => status),
      ["done", "notRun", "notRun"],
    );

    // Z11-04: dispatched: true prevents not_dispatched from suppressing unconfirmed step status.
    const contradictedError = detailOf({
      ...call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }] },
        { outcome: "not_dispatched", dispatched: true, steps: [] },
      ),
      status: "error",
    });
    assert.equal(contradictedError.notSent, false);
    assert.deepEqual(
      contradictedError.items.map(({ status }) => status),
      ["unconfirmed", "unconfirmed"],
    );

    // Z11-05: pending is guarded by reason === undefined, !done, and !unconfirmed.
    const runningFailed = detailOf({
      ...call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }] },
        { steps: [{ status: "failed", error: { code: "focus_required" } }] },
      ),
      status: "running",
    });
    assert.deepEqual(
      runningFailed.items.map(({ status }) => status),
      ["failed", "notRun"],
    );
    const runningAheadCompleted = detailOf({
      ...call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }, { type: "press" }] },
        { completedCount: 2, steps: [{ status: "ok" }] },
      ),
      status: "running",
    });
    assert.equal(runningAheadCompleted.items[1]?.status, "done");

    // Z11-06: notDispatched / showNotSent require zero succeeded steps and completedCount === 0.
    const partialRefused = detailOf(
      call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }] },
        {
          outcome: "not_dispatched",
          steps: [{ status: "ok" }, { status: "refused", error: { code: "not_dispatched" } }],
        },
      ),
    );
    assert.equal(partialRefused.notSent, false);
    assert.equal(partialRefused.reason, "failed");
    const completedContradictionCall = call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "type" }] },
      { outcome: "not_dispatched", completedCount: 1, steps: [] },
    );
    const completedContradiction = detailOf(completedContradictionCall);
    assert.equal(completedContradiction.notSent, false);
    assert.equal(shouldUsePlainHeadline(completedContradictionCall), true);
    assert.equal(
      messages.render(cardLabel(completedContradictionCall, false).verb),
      "Run 2 Mac actions",
    );
    assert.deepEqual(
      completedContradiction.items.map(({ status }) => status),
      ["done", "unconfirmed"],
    );

    const partialWithoutTotalCall = call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "type" }] },
      { completedCount: 1, steps: [] },
    );
    assert.equal(shouldUsePlainHeadline(partialWithoutTotalCall), true);
    assert.deepEqual(
      detailOf(partialWithoutTotalCall).items.map(({ status }) => status),
      ["done", "notRun"],
    );

    const dispatchedContradictionCall = call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "type" }] },
      { outcome: "not_dispatched", dispatched: true, steps: [] },
    );
    assert.equal(shouldUsePlainHeadline(dispatchedContradictionCall), true);
    assert.deepEqual(
      detailOf(dispatchedContradictionCall).items.map(({ status }) => status),
      ["unconfirmed", "unconfirmed"],
    );

    // Z11-07: unknown_outcome precedes timedOut, and unmapped error codes do not shadow mapped ones.
    assert.equal(
      failure(call("macuse_act", {}, { timedOut: true, error: { code: "unknown_outcome" } })),
      "unknown",
    );
    assert.equal(
      failure({
        ...call("macuse_act", {}, { timedOut: true }),
        diagnostics: [{ severity: "error", message: "unknown", code: "unknown_outcome" }],
      }),
      "unknown",
    );
    assert.equal(
      failure(
        call(
          "macuse_act",
          {},
          {
            error: { code: "action_failed" },
            steps: [{ status: "failed", error: { code: "focus_required" } }],
          },
        ),
      ),
      "focus",
    );

    // Z11-08: stepUnknown and stepFailed handle step.outcome, step.error.code, and step.isError.
    const stepErrUnknown = detailOf(
      call(
        "macuse_act",
        { action: { type: "click" } },
        { steps: [{ status: "failed", error: { code: "unknown_outcome" } }] },
      ),
    );
    assert.equal(stepErrUnknown.reason, "unknown");
    assert.equal(stepErrUnknown.items[0]?.status, "unconfirmed");

    const stepOutcomeUnknown = detailOf(
      call(
        "macuse_act",
        { action: { type: "click" } },
        { steps: [{ outcome: "unknown_outcome" }] },
      ),
    );
    assert.equal(stepOutcomeUnknown.reason, "unknown");
    assert.equal(stepOutcomeUnknown.items[0]?.status, "unconfirmed");

    const stepIsError = detailOf(
      call(
        "macuse_act",
        { action: { type: "click" } },
        { steps: [{ isError: true, error: { code: "focus_required" } }] },
      ),
    );
    assert.equal(stepIsError.reason, "focus");
    assert.equal(stepIsError.items[0]?.status, "failed");

    // Z11-09: elementCount fallback on footer-only macuse_observe.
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
      detailOf(call("macuse_observe", { app: "Notes" }, { elementCount: -1 })).facts,
      "",
    );
    assert.equal(
      detailOf(call("macuse_observe", { app: "Notes" }, { elementCount: 1.5 })).facts,
      "",
    );

    // Z11-10: Flattened step.title and later-step tab titles.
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

    // Z11-16: Safe integer & positive finite guards, plus macuse_reset error suppression.
    assert.equal(detailOf(call("macuse_observe", { displayId: Number.NaN })).target, "");
    assert.equal(
      detailOf(call("macuse_observe", { windowId: Number.POSITIVE_INFINITY })).target,
      "",
    );
    assert.equal(detailOf(call("macuse_observe", { pid: 1.5 })).target, "");
    assert.equal(
      detailOf(call("macuse_record_status", {}, { active: true, stepCount: 2.5 })).facts,
      "Recording",
    );
    assert.equal(
      detailOf(
        call(
          "macuse_observe",
          {},
          { savedImage: { path: "/tmp/a.png", width: 0, height: 600, mimeType: "image/png" } },
        ),
      ).image?.metadata,
      "PNG",
    );
    assert.equal(
      detailOf(
        call(
          "macuse_observe",
          {},
          {
            savedImage: {
              path: "/tmp/a.png",
              width: Number.NaN,
              height: 600,
              mimeType: "image/png",
            },
          },
        ),
      ).image?.metadata,
      "PNG",
    );
    assert.equal(detailOf(call("macuse_reset", {}, {})).facts, "Cleared saved references");
    assert.notEqual(
      detailOf(call("macuse_reset", {}, { isError: true, error: { code: "unavailable" } })).facts,
      "Cleared saved references",
    );

    // Z11-17: key preference, unknown app_* suppression, and safe control/host labels.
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
    const unknownAppLabel = cardLabel(
      call("macuse_act", { action: { type: "app_unknown", app: "Safari" } }),
      false,
    );
    assert.equal(unknownAppLabel.object, undefined);
    assert.equal(messages.render(unknownAppLabel.verb), "Ran a Mac action");
    assert.equal(
      labels(call("macuse_act", { action: { type: "app_activate", app: "Safari" } }))[1],
      "Activated Safari",
    );
    /** @type {[Args, string, string][]} */
    const safeActionCases = [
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
      const actionCall = call("macuse_act", { action });
      const label = cardLabel(actionCall, false);
      const renderedEn = messages.render(label.verb);
      const renderedDe = deMessages.render(label.verb);
      const actionName = textProp(action["type"]);
      assert.equal(renderedEn, expectedEn, actionName);
      assert.equal(renderedDe, expectedDe, actionName);
      assert.doesNotMatch(renderedEn, /secret/u, actionName);
      assert.doesNotMatch(renderedDe, /secret/u, actionName);
    }

    // Z11-20: Bounded code-point truncation in sanitizeInline.
    const exact96 = `${"a".repeat(95)}😀`;
    assert.equal(sanitizeInline(exact96), exact96);
    assert.equal(sanitizeInline(`${exact96}b`), `${"a".repeat(95)}…`);
    const huge = "x".repeat(100_000);
    assert.equal(sanitizeInline(huge), `${"x".repeat(95)}…`);
  },
);
