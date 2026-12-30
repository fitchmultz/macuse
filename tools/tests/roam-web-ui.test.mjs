import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { defineRegistry } from "@earendil-works/chord";
import { testPlugin } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT,
  createLanguage,
  NO_THING,
  Server,
  SessionId,
  ShareList,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import { compile } from "@earendil-works/pi-schema";
import { satisfies } from "semver";
import { createMacuseDurableExtensionWithPrimitives } from "../../lib/durable/core.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { tools } from "../../lib/tools.mjs";
import {
  cardDescription,
  cardLabel,
  detailOf,
  failure,
  file,
  headline,
  labelParts,
  plainHeadline,
  runSummary,
  sanitizeInline,
  usePlainHeadline,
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
import { roamCodeRequester } from "../../roam/verification-code.ts";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */
/** @typedef {import("@earendil-works/pi-roam/v1/web/transcript").ItemCall} Call */

const offline = compile(SessionId).validate("offline");
assert.ok(offline.ok);
const session = offline.value;
const recordingHostId = "studio-mac-office.fitch.local";
const currentHostId = "laptop-travel.fitch.local";
const recordingHandoffMessage = `Previous workflow recording on macOS host ${recordingHostId} does not carry across to host ${currentHostId}.`;
const germanRecordingHandoffMessage = `Die vorherige Ablaufaufzeichnung auf dem Mac ${recordingHostId} kann auf dem Mac ${currentHostId} nicht fortgesetzt werden.`;
const deMessages = messages.in(
  createLanguage("de", { catalogs: new Map(), own: new Map(), locales: ["de"] }, ({ key }) =>
    assert.fail(`Missing German translation: ${key}`),
  ),
);

/** @param {string} name @param {Args} [args] @param {Args} [result] @returns {Call} */
function call(name, args = {}, result = {}) {
  return {
    name,
    session,
    status: "done",
    args: { kind: "object", value: args },
    details: { macuse: result },
  };
}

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
    assert.equal(usePlainHeadline(input), true, status);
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
    detail.items.map(({ done, failed }) => [done, failed]),
    [
      [true, false],
      [false, true],
      [false, false],
    ],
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
    active.items.map((item) => item.pending),
    [false, true, false],
  );
  for (const queued of [
    detailOf({ ...input, status: "pending" }),
    detailOf({ ...input, status: "parked" }),
    detailOf({ ...input, status: "running", parked: true }),
  ]) {
    assert.equal(
      queued.items.some((item) => item.pending),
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
  assert.equal(detailOf(partial).items[2]?.unconfirmed, true);
});

nodeTest("Roam leaves missing step outcomes unconfirmed after a disconnect or interruption", () => {
  const args = { actions: [{ type: "click" }, { type: "type" }] };
  const disconnected = call("macuse_act", args, { outcome: "unknown", steps: [] });
  const interrupted = call("macuse_act", args);
  for (const outcome of ["unknown", "unknown_outcome"]) {
    assert.equal(failure(call("macuse_act", args, { outcome })), "unknown");
    const step = detailOf(call("macuse_act", args, { steps: [{ status: outcome }] }));
    assert.equal(step.reason, "unknown");
    assert.equal(step.items[0]?.unconfirmed, true);
  }
  for (const detail of [
    detailOf(disconnected),
    detailOf({ ...interrupted, status: "interrupted" }),
  ]) {
    assert.equal(detail.items.length, 2);
    for (const item of detail.items) {
      assert.equal(item.failed, false);
      assert.equal(item.unconfirmed, true);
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
        detail.items.map((item) => item.done),
        [true, false, false],
      );
      assert.deepEqual(
        detail.items.map((item) => item.unconfirmed),
        [false, true, true],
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
  assert.equal(usePlainHeadline(observed), true);
  assert.deepEqual(observedParts, { kind: "observe", object: "Notes", count: 1 });
  assert.equal(plainHeadline("Notes", "observe", 1), "Observe Notes");
  const waited = call(
    "macuse_wait",
    { condition: { kind: "ocr_present", text: "Done" }, saveImagePath: "/tmp/out.png" },
    { matched: false },
  );
  assert.equal(usePlainHeadline(waited), true);
  assert.equal(plainHeadline("“Done” to appear", "wait", 1), "Wait for “Done” to appear");
  assert.equal(usePlainHeadline({ ...call("macuse_list"), status: "error" }), false);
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
  assert.equal(usePlainHeadline(settled), false);
  assert.deepEqual(labelParts(settled), { kind: "macuse_act", object: "", count: 0 });
  const done = detailOf(settled);
  assert.equal(done.truncatedActions, true);
  assert.equal(done.facts, "Action details truncated");
  assert.deepEqual(done.items, []);
  assert.equal(done.reason, undefined);

  const failed = { ...settled, status: /** @type {const} */ ("error") };
  assert.equal(usePlainHeadline(failed), true);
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
    assert.equal(usePlainHeadline(refusedClick), true);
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
    assert.equal(usePlainHeadline(bareErroredClick), true);
    assert.equal(usePlainHeadline({ ...bareErroredClick, status: "done" }), false);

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

/**
 * @param {Record<string, unknown>} catalog
 * @param {unknown} message
 * @returns {string}
 */
function renderMessageWithCatalog(catalog, message) {
  if (typeof message === "string") {
    return message;
  }
  const data = record(message);
  const key = String(data.key);
  const params = isUnknownArray(data.params) ? data.params : [];
  const entry = catalog[key];
  assert.ok(entry !== undefined, `Missing catalog key: ${key}`);
  if (hostFunction(entry)) {
    return String(entry(...params));
  }
  assert.ok(typeof entry === "string", `Expected string for catalog key: ${key}`);
  return entry;
}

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

    const enHeadlineFn = enCatalog.headline;
    const deHeadlineFn = deCatalog.headline;
    const enPlainFn = enCatalog.plainHeadline;
    const dePlainFn = deCatalog.plainHeadline;
    assert.ok(
      hostFunction(enHeadlineFn) &&
        hostFunction(deHeadlineFn) &&
        hostFunction(enPlainFn) &&
        hostFunction(dePlainFn),
    );
    for (const verb of MACUSE_VERB_KEYS) {
      for (const object of ["", "Save"]) {
        for (const running of [true, false]) {
          const enText = String(enHeadlineFn(object, verb, running, 1));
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
      deCatalog.toolRecordStartNote,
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

    const deRunSummary = deCatalog.runSummary;
    assert.ok(hostFunction(deRunSummary));
    assert.equal(deRunSummary("macuse_list", 1, "first"), "Mac-Ziele geprüft");
    assert.equal(deRunSummary("macuse_observe", 2, "later"), "Mac 2-mal beobachtet");
    assert.equal(deRunSummary("macuse_wait", 1, "first"), "Auf eine Änderung gewartet");
    assert.equal(deRunSummary("macuse_wait", 2, "later"), "auf eine Änderung 2-mal gewartet");
    assert.equal(enCatalog.idleTimeoutDefaultValue, "Mac default");
    assert.equal(deCatalog.idleTimeoutDefaultValue, "Mac-Standard");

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
      partialDone.items.map(({ done, failed, unconfirmed }) => [done, failed, unconfirmed]),
      [
        [true, false, false],
        [false, false, false],
        [false, false, false],
      ],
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
      contradictedError.items.map((item) => item.unconfirmed),
      [true, true],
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
      runningFailed.items.map((item) => item.pending),
      [false, false],
    );
    const runningAheadCompleted = detailOf({
      ...call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }, { type: "press" }] },
        { completedCount: 2, steps: [{ status: "ok" }] },
      ),
      status: "running",
    });
    assert.equal(runningAheadCompleted.items[1]?.done, true);
    assert.equal(runningAheadCompleted.items[1].pending, false);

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
    assert.equal(usePlainHeadline(completedContradictionCall), true);
    assert.equal(
      messages.render(cardLabel(completedContradictionCall, false).verb),
      "Run 2 Mac actions",
    );
    assert.deepEqual(
      completedContradiction.items.map(({ done, failed, unconfirmed }) => [
        done,
        failed,
        unconfirmed,
      ]),
      [
        [true, false, false],
        [false, false, true],
      ],
    );

    const partialWithoutTotalCall = call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "type" }] },
      { completedCount: 1, steps: [] },
    );
    assert.equal(usePlainHeadline(partialWithoutTotalCall), true);
    assert.deepEqual(
      detailOf(partialWithoutTotalCall).items.map(({ done, failed, unconfirmed }) => [
        done,
        failed,
        unconfirmed,
      ]),
      [
        [true, false, false],
        [false, false, false],
      ],
    );

    const dispatchedContradictionCall = call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "type" }] },
      { outcome: "not_dispatched", dispatched: true, steps: [] },
    );
    assert.equal(usePlainHeadline(dispatchedContradictionCall), true);
    assert.deepEqual(
      detailOf(dispatchedContradictionCall).items.map(({ done, unconfirmed }) => [
        done,
        unconfirmed,
      ]),
      [
        [false, true],
        [false, true],
      ],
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
    assert.equal(stepErrUnknown.items[0]?.unconfirmed, true);
    assert.equal(stepErrUnknown.items[0].failed, false);

    const stepOutcomeUnknown = detailOf(
      call(
        "macuse_act",
        { action: { type: "click" } },
        { steps: [{ outcome: "unknown_outcome" }] },
      ),
    );
    assert.equal(stepOutcomeUnknown.reason, "unknown");
    assert.equal(stepOutcomeUnknown.items[0]?.unconfirmed, true);

    const stepIsError = detailOf(
      call(
        "macuse_act",
        { action: { type: "click" } },
        { steps: [{ isError: true, error: { code: "focus_required" } }] },
      ),
    );
    assert.equal(stepIsError.reason, "focus");
    assert.equal(stepIsError.items[0]?.failed, true);
    assert.equal(stepIsError.items[0].done, false);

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
      const actionName = textProp(action.type);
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

const repo = realpathSync(join(import.meta.dirname, "../.."));
const hosts = process.env.MACUSE_MATRIX_HOSTS_DIR ?? "/Volumes/Scratch/pi-subagents-6cell-hosts";

/** @param {unknown} value */
function record(value) {
  assert.ok(isObject(value));
  return value;
}

/** @param {string} path */
async function load(path) {
  return record(await import(pathToFileURL(path).href));
}

/** @param {unknown} fn @returns {fn is (...args: unknown[]) => unknown} */
function hostFunction(fn) {
  return typeof fn === "function";
}

/** @param {unknown[]} rows @param {AbortSignal} [signal] */
function promptScope(rows, signal, principal = { kind: "worker", session }) {
  let watching = 0;
  /** @param {unknown[]} items */
  const list = (items) => ({
    async watch() {
      watching += 1;
      return {
        value: { rows: items },
        async stop() {
          watching -= 1;
        },
      };
    },
  });
  const host = {
    /** @param {unknown} run @param {import("@earendil-works/pi-roam/v1").Context} ctx */
    async root(run, ctx) {
      assert.ok(hostFunction(run));
      return run({
        principal,
        abortSignal: ctx.abortSignal,
        /** @param {unknown} contract @param {unknown} args */
        async get(contract, args) {
          assert.equal(contract, ShareList);
          assert.deepEqual(args, { workspace: session, thing: NO_THING });
          return { list: list(rows) };
        },
      });
    },
  };
  const { withChordHost } = record(roamWorker);
  assert.ok(hostFunction(withChordHost));
  const parent =
    signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
  const context = withChordHost(host, parent);
  assert.ok(isObject(context));
  return { context, watching: () => watching };
}

/**
 * @param {() => Promise<unknown>} run
 * @param {RegExp} reason
 * @param {string} [secret]
 */
async function assertCodeUnavailable(run, reason, secret) {
  await assert.rejects(run, (/** @type {unknown} */ error) => {
    assert.ok(error instanceof Error);
    assert.equal(Reflect.get(error, "code"), "code_entry_unavailable");
    assert.match(error.message, reason);
    assert.match(
      error.message,
      /Have the user enter the code directly on the verified site, never in chat\./u,
    );
    if (secret !== undefined) {
      assert.equal(error.message.includes(secret), false);
    }
    return true;
  });
}

nodeTest(
  "Roam private entry targets listed participants without expanding groups or prompting empty audiences",
  async () => {
    assert.equal(roamCodeRequester({}), undefined);
    const direct = { party: { kind: "person", person: "direct" }, role: "participant" };
    const owner = { party: { kind: "person", person: "owner" }, role: "admin" };
    const excluded = { party: { kind: "person", person: "excluded" }, role: "viewer" };
    const group = { party: { kind: "group", group: "team" }, role: "editor" };
    const signal = new AbortController().signal;
    const scope = promptScope([direct, group, excluded, owner, direct]);
    let calls = 0;
    let kind = "answered";
    const code = "001234";
    const request = roamCodeRequester({
      /** @param {unknown} args */
      async promptSecretAsAgents(args) {
        calls += 1;
        assert.equal(scope.watching(), 0);
        assert.deepEqual(args, {
          to: ["direct", "owner"],
          title: "Sign-in code: auth.example",
          description:
            "Enter the numeric verification code here. It goes directly to the sign-in field and is never saved to the transcript.",
          inputMode: "numeric",
        });
        return { kind, value: code };
      },
    });
    assert.ok(request);
    const host = " \na\u0000uth.\u202eexample\u2069\t";
    assert.equal(await request(host, signal, scope.context), code);
    for (const [nextKind, reason] of /** @type {const} */ ([
      ["declined", /declined/u],
      ["expired", /expired/u],
      ["closed", /closed/u],
    ])) {
      kind = nextKind;
      await assertCodeUnavailable(() => request(host, signal, scope.context), reason, code);
    }
    for (const empty of [
      promptScope([group, excluded]),
      promptScope([direct], signal, { kind: "person", session }),
    ]) {
      await assertCodeUnavailable(
        () => request(host, signal, empty.context),
        /No directly shared/u,
      );
      assert.equal(empty.watching(), 0);
    }
    await assertCodeUnavailable(() => request(host, signal, undefined), /active worker context/u);
    assert.equal(calls, 4);
  },
);

nodeTest("Roam private entry closes when either Macuse or the worker cancels", async () => {
  for (const cancelWorker of [true, false]) {
    const worker = new AbortController();
    const macuse = new AbortController();
    const { context } = promptScope(
      [{ party: { kind: "person", person: "direct" }, role: "editor" }],
      worker.signal,
    );
    const request = roamCodeRequester({
      /** @param {{title:string}} args @param {import("@earendil-works/pi-roam/v1").Context} ctx */
      async promptSecretAsAgents(args, ctx) {
        assert.ok(args.title.length <= 110);
        assert.ok(args.title.endsWith(".example.test"));
        assert.equal(ctx.abortSignal?.aborted, false);
        (cancelWorker ? worker : macuse).abort();
        assert.equal(ctx.abortSignal.aborted, true);
        return { kind: "closed", why: "cancelled" };
      },
    });
    assert.ok(request);
    await assertCodeUnavailable(
      () => request(`${"x".repeat(1000)}.example.test`, macuse.signal, context),
      /closed/u,
    );
    assert.equal(worker.signal.aborted, cancelWorker);
    assert.equal(macuse.signal.aborted, !cancelWorker);
  }
});

/**
 * @param {Record<string, unknown>} en
 * @param {Record<string, unknown>} actCard
 */
function verifyFailureWords(en, actCard) {
  const description = actCard.description;
  const cardFailure = actCard.failure;
  assert.ok(hostFunction(description) && hostFunction(cardFailure));
  for (const [code, failureKey, recoveryKey] of /** @type {const} */ ([
    ["target_not_found", "targetNotFound", "recoverTargetNotFound"],
    ["ambiguous_target", "ambiguousTarget", "recoverAmbiguousTarget"],
    ["target_changed", "targetChanged", "recoverTargetChanged"],
    ["verification_failed", "verificationFailed", "recoverVerificationFailed"],
    ["already_recording", "alreadyRecording", "recoverAlreadyRecording"],
    ["invalid_argument", "invalidArgument", "recoverInvalidArgument"],
    ["session_detached", "sessionDetached", "recoverSessionDetached"],
  ])) {
    const input = {
      ...call("macuse_act", { action: { type: "click" } }, { error: { code } }),
      status: "error",
    };
    assert.equal(record(description(input)).key, recoveryKey, code);
    assert.equal(record(cardFailure(input)).key, failureKey, code);
    assert.equal(typeof en[failureKey], "string", failureKey);
    assert.equal(typeof en[recoveryKey], "string", recoveryKey);
  }
  assert.equal(en.recoverSessionDetached, "Check the Mac again before acting.");
}

/**
 * @param {unknown} SettingsComponent
 * @param {unknown} MakeComponent
 * @param {(type: unknown, props: Record<string, unknown>, ...children: unknown[]) => unknown} createElement
 * @param {(element: unknown) => string} renderToStaticMarkup
 */
function verifySettingsPageRendering(
  SettingsComponent,
  MakeComponent,
  createElement,
  renderToStaticMarkup,
) {
  assert.ok(hostFunction(SettingsComponent) && hostFunction(MakeComponent));
  const editableSettingsHtml = renderToStaticMarkup(
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: "th-1",
      readOnly: false,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: {
        data: { disabled: ["macuse_record_start"], idleTimeoutMs: null, permissionPrompts: null },
        can: {
          edit: {
            switchTool: async () => [],
            configure: async () => null,
          },
        },
      },
    }),
  );
  assert.match(
    editableSettingsHtml,
    /Macuse tools are available only when the session runs on an Apple Silicon Mac\. Settings in a closer workspace take precedence\./u,
  );
  assert.match(editableSettingsHtml, /Mac control/u);
  assert.match(editableSettingsHtml, /Workflow recording/u);
  assert.match(editableSettingsHtml, /Connection &amp; permissions/u);
  assert.match(
    editableSettingsHtml,
    /data-macuse-setting="macuse_list" data-row="switch" data-checked="true"/u,
  );
  assert.match(
    editableSettingsHtml,
    /data-macuse-setting="macuse_record_start" data-row="switch" data-checked="false"/u,
  );
  assert.match(editableSettingsHtml, /data-macuse-setting="idleTimeoutMs" data-row="input"/u);
  assert.match(
    editableSettingsHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="default" data-editable="true" data-options="default:Use Mac default\|on:On\|off:Off"/u,
  );

  // Disabling macuse_record_stop disables macuse_record_start in the UI with a clear explanation.
  const stopDisabledHtml = renderToStaticMarkup(
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: "th-2",
      readOnly: false,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: {
        data: { disabled: ["macuse_record_stop"], idleTimeoutMs: null, permissionPrompts: null },
        can: { edit: { switchTool: async () => [], configure: async () => null } },
      },
    }),
  );
  assert.match(
    stopDisabledHtml,
    /data-macuse-setting="macuse_record_start" data-row="switch" data-checked="false" data-disabled="true" data-editable="false"/u,
  );
  assert.match(
    stopDisabledHtml,
    /Turn on Stop workflow recording first so recordings can always be stopped\./u,
  );

  const readOnlySettingsHtml = renderToStaticMarkup(
    createElement(SettingsComponent, {
      workspace: "ws-1",
      thing: "th-1",
      readOnly: true,
      kept: null,
      route: { value: undefined, set: () => undefined },
      held: {
        data: { disabled: [], idleTimeoutMs: 0, permissionPrompts: false },
        can: { edit: { switchTool: async () => [], configure: async () => null } },
      },
    }),
  );
  assert.match(
    readOnlySettingsHtml,
    /data-macuse-setting="idleTimeoutMs" data-row="value" data-value="Off \(no idle disconnect\)"/u,
  );
  assert.match(
    readOnlySettingsHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="off" data-editable="false"/u,
  );

  const makeHtml = renderToStaticMarkup(
    createElement(MakeComponent, {
      workspace: "ws-1",
      blocked: false,
      onState: () => undefined,
    }),
  );
  assert.match(makeHtml, /data-macuse-setting="macuse_list" data-row="check" data-checked="true"/u);
  assert.match(
    makeHtml,
    /data-macuse-setting="permissionPrompts" data-row="pick" data-value="default"/u,
  );
}

/** @param {unknown} value */
function textProp(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/**
 * @param {(type: unknown, props: Record<string, unknown>, ...children: unknown[]) => unknown} createElement
 * @param {{
 *   onIdleChange?: ((next: string) => void) | undefined;
 *   onIdleSubmit?: (() => void) | undefined;
 *   onPick?: ((mode: string) => void) | undefined;
 * }} [capture]
 */
function settingsRowStubs(createElement, capture) {
  /** @param {string} tag */
  const box =
    (tag) =>
    /** @param {Record<string, unknown>} props */
    (props) =>
      createElement(tag, { className: props.className, role: props.role }, props.children);
  return {
    RowHeading: box("h3"),
    RowNote:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement("p", { ...(isObject(props.data) ? props.data : {}) }, props.children),
    RowList:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement("ul", { ...(isObject(props.data) ? props.data : {}) }, props.children),
    SwitchRow:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "li",
          {
            ...(isObject(props.data) ? props.data : {}),
            "data-row": "switch",
            "data-checked": String(Boolean(props.checked)),
            "data-disabled": String(Boolean(props.disabled)),
            "data-editable": String(typeof props.onChange === "function"),
          },
          props.label,
          " — ",
          props.description,
        ),
    CheckRow:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "li",
          {
            ...(isObject(props.data) ? props.data : {}),
            "data-row": "check",
            "data-checked": String(Boolean(props.checked)),
            "data-disabled": String(Boolean(props.disabled)),
          },
          props.label,
        ),
    InputRow:
      /** @param {Record<string, unknown>} props */
      (props) => {
        if (capture !== undefined) {
          if (hostFunction(props.onChange)) {
            capture.onIdleChange = props.onChange;
          }
          capture.onIdleSubmit = hostFunction(props.onSubmit) ? props.onSubmit : undefined;
        }
        return createElement(
          "li",
          {
            ...(isObject(props.data) ? props.data : {}),
            "data-row": "input",
            "data-value": textProp(props.value),
          },
          props.label,
          props.end,
        );
      },
    ValueRow:
      /** @param {Record<string, unknown>} props */
      (props) =>
        createElement(
          "li",
          {
            ...(isObject(props.data) ? props.data : {}),
            "data-row": "value",
            "data-value": textProp(props.value),
          },
          props.label,
          ": ",
          props.value,
        ),
    PickRow:
      /** @param {Record<string, unknown>} props */
      (props) => {
        if (capture !== undefined) {
          capture.onPick = hostFunction(props.onPick) ? props.onPick : undefined;
        }
        return createElement(
          "li",
          {
            ...(isObject(props.data) ? props.data : {}),
            "data-row": "pick",
            "data-value": textProp(props.value),
            "data-editable": String(typeof props.onPick === "function"),
            "data-options": isUnknownArray(props.options)
              ? props.options
                  .map(record)
                  .map((option) => `${textProp(option.value)}:${textProp(option.label)}`)
                  .join("|")
              : "",
          },
          props.label,
          " — ",
          props.description,
        );
      },
    ErrorLine:
      /** @param {Record<string, unknown>} props */
      (props) =>
        props.text === undefined ? null : createElement("p", { role: "alert" }, props.text),
  };
}

/**
 * Mount MacuseSettingsMake with a real React 19 client root, real useMakeState, and parent useState
 * onState to prove MakeForm never enters an infinite render loop across mount or draft updates.
 * @param {Record<string, unknown>} react
 * @param {Record<string, unknown>} reactDomClient
 * @param {unknown} MakeComponent
 * @param {{ onIdleChange?: ((next: string) => void) | undefined }} capture
 */
async function verifyMakeFormStability(react, reactDomClient, MakeComponent, capture) {
  const { act, createElement, useState } = react;
  const { createRoot } = reactDomClient;
  assert.ok(
    hostFunction(act) &&
      hostFunction(createElement) &&
      hostFunction(useState) &&
      hostFunction(createRoot) &&
      hostFunction(MakeComponent),
  );

  const happyWindow = new Window();
  /** @type {Array<[string, unknown]>} */
  const prevGlobals = [
    ["window", Reflect.get(globalThis, "window")],
    ["document", Reflect.get(globalThis, "document")],
    ["Node", Reflect.get(globalThis, "Node")],
    ["HTMLElement", Reflect.get(globalThis, "HTMLElement")],
    ["IS_REACT_ACT_ENVIRONMENT", Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT")],
  ];
  Reflect.set(globalThis, "window", happyWindow);
  Reflect.set(globalThis, "document", happyWindow.document);
  Reflect.set(globalThis, "Node", happyWindow.Node);
  Reflect.set(globalThis, "HTMLElement", happyWindow.HTMLElement);
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  let parentRenders = 0;
  /** @type {unknown} */
  let reportedState;
  const Parent = () => {
    parentRenders += 1;
    const statePair = useState(null);
    assert.ok(isUnknownArray(statePair) && hostFunction(statePair[1]));
    reportedState = statePair[0];
    return createElement(MakeComponent, {
      workspace: "ws-1",
      blocked: false,
      onState: statePair[1],
    });
  };

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.append(container);
  const root = record(createRoot(container));
  const { render, unmount } = root;
  assert.ok(hostFunction(render) && hostFunction(unmount));
  try {
    await act(async () => {
      render.call(root, createElement(Parent, {}));
    });
    assert.ok(parentRenders <= 4, `MakeForm render count exploded on mount: ${parentRenders}`);
    assert.deepEqual(reportedState, {
      kind: "ready",
      input: { disabled: [], idleTimeoutMs: null, permissionPrompts: null },
    });
    assert.ok(typeof capture.onIdleChange === "function");

    const beforeInvalid = parentRenders;
    await act(async () => {
      capture.onIdleChange?.("not-a-number");
    });
    assert.ok(parentRenders - beforeInvalid <= 4);
    assert.equal(record(reportedState).kind, "missing");
    // Z11-19: IdleTimeoutRow renders validation error via RowError.
    assert.match(container.innerHTML, /role="alert"/u);

    const beforeValid = parentRenders;
    await act(async () => {
      capture.onIdleChange?.("5000");
    });
    assert.ok(parentRenders - beforeValid <= 4);
    assert.deepEqual(reportedState, {
      kind: "ready",
      input: { disabled: [], idleTimeoutMs: 5000, permissionPrompts: null },
    });
  } finally {
    await act(async () => {
      unmount.call(root);
    });
    await happyWindow.happyDOM.close();
    for (const [key, value] of prevGlobals) {
      if (value === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Reflect.set(globalThis, key, value);
      }
    }
  }
}

/**
 * Exercise Happy DOM interactive behaviors for Z11-13 (override switching) and Z11-14 (same-tick draft guard).
 * @param {Record<string, unknown>} react
 * @param {Record<string, unknown>} reactDomClient
 * @param {unknown} SettingsComponent
 * @param {unknown} MakeComponent
 * @param {{
 *   onIdleChange?: ((next: string) => void) | undefined;
 *   onIdleSubmit?: (() => void) | undefined;
 * }} capture
 */
async function verifySettingsInteractiveFixes(
  react,
  reactDomClient,
  SettingsComponent,
  MakeComponent,
  capture,
) {
  const { act, createElement, useState } = react;
  const { createRoot } = reactDomClient;
  assert.ok(
    hostFunction(act) &&
      hostFunction(createElement) &&
      hostFunction(useState) &&
      hostFunction(createRoot) &&
      hostFunction(SettingsComponent) &&
      hostFunction(MakeComponent),
  );

  const happyWindow = new Window();
  /** @type {Array<[string, unknown]>} */
  const prevGlobals = [
    ["window", Reflect.get(globalThis, "window")],
    ["document", Reflect.get(globalThis, "document")],
    ["Node", Reflect.get(globalThis, "Node")],
    ["HTMLElement", Reflect.get(globalThis, "HTMLElement")],
    ["IS_REACT_ACT_ENVIRONMENT", Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT")],
  ];
  Reflect.set(globalThis, "window", happyWindow);
  Reflect.set(globalThis, "document", happyWindow.document);
  Reflect.set(globalThis, "Node", happyWindow.Node);
  Reflect.set(globalThis, "HTMLElement", happyWindow.HTMLElement);
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.append(container);
  const root = record(createRoot(container));
  const { render, unmount } = root;
  assert.ok(hostFunction(render) && hostFunction(unmount));
  try {
    // Z11-13: Switching overrides resets useOverriddenStart and MakeForm state via key={overrides}.
    /** @type {unknown} */
    let makeState;
    const MakeHost = (/** @type {{ overrides: string }} */ props) => {
      const statePair = useState(null);
      assert.ok(isUnknownArray(statePair) && hostFunction(statePair[1]));
      makeState = statePair[0];
      return createElement(MakeComponent, {
        workspace: "ws-1",
        overrides: props.overrides,
        blocked: false,
        onState: statePair[1],
      });
    };
    await act(async () => {
      render.call(root, createElement(MakeHost, { overrides: "th-a" }));
    });
    assert.deepEqual(makeState, {
      kind: "ready",
      input: { disabled: ["macuse_act"], idleTimeoutMs: 1000, permissionPrompts: true },
    });
    await act(async () => {
      render.call(root, createElement(MakeHost, { overrides: "th-b" }));
    });
    assert.deepEqual(makeState, {
      kind: "ready",
      input: { disabled: [], idleTimeoutMs: 9000, permissionPrompts: false },
    });

    // Z11-14: Typing committedText back while an idleTimeoutMs save is in flight (before pending flips) preserves the draft.
    /** @type {PromiseWithResolvers<void>} */
    const saveGate = Promise.withResolvers();
    /** @type {Array<Record<string, unknown>>} */
    const configured = [];
    const edit = {
      switchTool: async () => [],
      configure: async (/** @type {Record<string, unknown>} */ change) => {
        configured.push(change);
        await saveGate.promise;
        return null;
      },
    };
    const renderLive = (/** @type {number | null} */ idleTimeoutMs) =>
      createElement(SettingsComponent, {
        workspace: "ws-1",
        thing: "th-live",
        readOnly: false,
        kept: null,
        route: { value: undefined, set: () => undefined },
        held: {
          data: { disabled: [], idleTimeoutMs, permissionPrompts: null },
          can: { edit },
        },
      });
    await act(async () => {
      render.call(root, renderLive(60_000));
    });
    await act(async () => {
      capture.onIdleChange?.("90000");
    });
    await act(async () => {
      // Submit and type the prior committed value back in the same tick while pending is still false.
      capture.onIdleSubmit?.();
      capture.onIdleChange?.("60000");
    });
    assert.deepEqual(configured, [{ idleTimeoutMs: 90_000 }]);
    await act(async () => {
      saveGate.resolve();
      await saveGate.promise;
    });
    await act(async () => {
      render.call(root, renderLive(90_000));
    });
    const idleInput = container.querySelector('[data-macuse-setting="idleTimeoutMs"]');
    assert.equal(idleInput?.getAttribute("data-value"), "60000");
  } finally {
    await act(async () => {
      unmount.call(root);
    });
    await happyWindow.happyDOM.close();
    for (const [key, value] of prevGlobals) {
      if (value === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Reflect.set(globalThis, key, value);
      }
    }
  }
}

/** @param {Map<string, unknown[]>} registries */
function verifySettingsRegistration(registries) {
  const pages = registries.get("pi.things.pages")?.map(record);
  assert.equal(pages?.length, 1);
  const settingsPage = record(pages[0]);
  assert.equal(settingsPage.kind, "fitchmultz.macuse.settings");
  assert.equal(settingsPage.configuration, true);
  assert.deepEqual(settingsPage.views, []);
  assert.ok(hostFunction(settingsPage.settings));
  assert.ok(hostFunction(settingsPage.make));
  assert.equal(record(settingsPage.title).key, "kindTitle");
  assert.equal(record(settingsPage.hiddenLine).key, "hiddenLine");

  const english = record(
    registries.get("chord.translations")?.find((row) => record(row).locale === "en"),
  );
  const german = record(
    registries.get("chord.translations")?.find((row) => record(row).locale === "de"),
  );
  const en = record(english.messages);
  const de = record(german.messages);
  assert.deepEqual(
    Object.keys(de).sort((a, b) => a.localeCompare(b)),
    Object.keys(en).sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(en.kindTitle, "Macuse");
  assert.equal(de.kindTitle, "Macuse");
  assert.equal(en.permissionPromptsDefault, "Use Mac default");
  assert.equal(de.permissionPromptsDefault, "Standard des Macs");
  return { en, de };
}

/**
 * @param {string} root
 * @param {unknown} evaluate
 * @param {unknown} built
 * @param {unknown} plugin
 */
async function verifyWeb(root, evaluate, built, plugin) {
  const entry = realpathSync(join(root, "src/app.js"));
  const req = createRequire(entry);
  const elanor = findPackageJSON("@earendil-works/elanor-react", entry);
  assert.ok(elanor !== undefined);
  const react = await load(req.resolve("react"));
  const jsxRuntime = await load(req.resolve("react/jsx-runtime"));
  const reactDomServer = await load(req.resolve("react-dom/server"));
  const { renderToStaticMarkup } = reactDomServer;
  const { createElement } = react;
  assert.ok(hostFunction(renderToStaticMarkup) && hostFunction(createElement));
  const piV1 = await load(join(root, "src/api/v1/index.js"));
  const piWeb = await load(join(root, "src/api/v1/web.js"));
  const piHarness = await load(join(root, "plugins/harness/contract.js"));
  const realHostPackages = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "@earendil-works/elanor-react": await load(join(dirname(elanor), "dist/index.js")),
    "@earendil-works/pi-roam/v1": piV1,
    "@earendil-works/pi-roam/v1/harness": piHarness,
    "@earendil-works/pi-roam/v1/web": piWeb,
  };
  assert.ok(hostFunction(evaluate));
  const { setup } = record(evaluate(built, { plugin, hostPackages: realHostPackages }));
  assert.ok(hostFunction(setup));
  /** @type {Map<string, unknown[]>} */
  const registries = new Map();
  /** @param {unknown} registry @param {unknown} values */
  function contribute(registry, values) {
    assert.ok(isUnknownArray(values));
    registries.set(String(record(registry).name), values);
  }
  setup({}, { contribute });
  const { en, de } = verifySettingsRegistration(registries);
  const cards = registries.get("pi.transcript.tool-cards")?.map(record);
  assert.deepEqual(
    cards?.map((row) => row.tool),
    tools.map((tool) => tool.name),
  );
  const cardByTool = new Map(cards.map((row) => [String(row.tool), record(row.card)]));
  // macuse_observe and macuse_wait omit detail so Roam's native CallParts renders CallImages + StepFile.
  assert.equal(cardByTool.get("macuse_observe")?.detail, undefined);
  assert.equal(cardByTool.get("macuse_wait")?.detail, undefined);
  assert.ok(hostFunction(cardByTool.get("macuse_observe")?.callDetail));
  assert.ok(hostFunction(cardByTool.get("macuse_wait")?.callDetail));
  assert.ok(hostFunction(cardByTool.get("macuse_act")?.detail));

  const observeCard = record(cardByTool.get("macuse_observe"));
  const actCard = record(cardByTool.get("macuse_act"));
  const waitCard = record(cardByTool.get("macuse_wait"));
  const { describe, standalone } = observeCard;
  assert.ok(hostFunction(standalone));
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath" : "/tmp/scr' }), true);
  assert.equal(standalone({ kind: "cut", text: '{"query":"saveImagePath' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"   ",' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"",' }), false);
  // Z11-18: Exclude whitespace-only JSON escapes in cut-JSON saveImagePath detection.
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\n\\t\\r"}' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\n\\t' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\u0020\\u000a"}' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\' }), false);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\n\\t/tmp/scr' }), true);
  assert.equal(standalone({ kind: "cut", text: '{"saveImagePath":"\\\\tmp\\\\a.png"' }), true);
  assert.equal(standalone({ kind: "object", value: { saveImagePath: "  " } }), false);
  assert.equal(standalone({ kind: "object", value: { saveImagePath: "Screen.png" } }), true);
  assert.ok(hostFunction(describe) && hostFunction(en.headline) && hostFunction(en.plainHeadline));
  assert.ok(hostFunction(en.stepFailed) && hostFunction(en.incomplete));
  assert.equal(en.stepFailed("Clicking Save"), "Failed: Clicking Save");
  assert.equal(en.incomplete("Clicking Save"), "Not confirmed: Clicking Save");
  // Roam's placedObject marks the first matching parameter, even when a title equals the verb key.
  const label = record(describe(call("macuse_observe", { windowTitle: "observe" })));
  const { params } = record(label.verb);
  assert.ok(isUnknownArray(params));
  const at = params.indexOf(label.object);
  assert.equal(at, 0);
  assert.equal(en.headline(...params.with(at, "\uE000")), "Observed \uE000");

  // Refused not_dispatched single-action macuse_act uses plain non-past headline with placedObject support.
  assert.ok(hostFunction(actCard.describe));
  const refusedCall = {
    ...call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Privacy & Security" } } },
      { outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  };
  const refusedLabel = record(actCard.describe(refusedCall));
  const refusedVerb = record(refusedLabel.verb);
  assert.equal(refusedVerb.key, "plainHeadline");
  assert.ok(isUnknownArray(refusedVerb.params));
  assert.equal(refusedVerb.params.indexOf(refusedLabel.object), 0);
  assert.equal(en.plainHeadline(...refusedVerb.params.with(0, "\uE000")), "Click \uE000");

  // Action-accurate timeout descriptions and stale_snapshot copy.
  assert.ok(hostFunction(waitCard.description) && hostFunction(actCard.description));
  assert.equal(
    record(waitCard.description(call("macuse_wait", {}, { matched: false }))).key,
    "recoverWaitTimeout",
  );
  assert.equal(
    record(
      actCard.description(
        call("macuse_act", { action: { type: "click" } }, { error: { code: "timeout" } }),
      ),
    ).key,
    "recoverTimeout",
  );
  assert.equal(
    record(
      actCard.description(
        call("macuse_act", { action: { type: "click" } }, { error: { code: "stale_snapshot" } }),
      ),
    ).key,
    "recoverStaleSnapshot",
  );
  verifyFailureWords(en, actCard);

  const recordCard = record(cardByTool.get("macuse_record_status"));
  assert.ok(hostFunction(recordCard.description));
  const summaryCall = call(
    "macuse_record_status",
    {},
    {
      active: false,
      stopReason: "disconnect",
      hostId: currentHostId,
      recordingHostId,
      summary: recordingHandoffMessage,
    },
  );
  assert.equal(
    renderMessageWithCatalog(de, recordCard.description(summaryCall)),
    germanRecordingHandoffMessage,
  );
  assert.equal(
    record(
      recordCard.description(
        call("macuse_record_status", {}, { active: false, stopReason: "disconnect" }),
      ),
    ).key,
    "disconnected",
  );
  assert.equal(en.disconnected, "Recording ended.");

  // Render components via react-dom/server with lightweight web stubs to verify DOM structure and icons.
  /** @param {string} name */
  const iconStub = (name) => () => createElement("svg", { "data-icon": name });
  /** @param {string} tag */
  const boxStub =
    (tag) =>
    /** @param {Record<string, unknown>} props */
    (props) =>
      createElement(tag, { className: props.className, role: props.role }, props.children);
  /** @param {Record<string, unknown>} props */
  const stackStub = (props) =>
    createElement(
      "div",
      { className: props.className, role: props.role, "data-gap": props.gap },
      props.children,
    );
  /** @type {Record<string, unknown> | undefined} */
  let renderedSettingsParts;
  /** @type {{ onIdleChange?: ((next: string) => void) | undefined; onIdleSubmit?: (() => void) | undefined; onPick?: ((mode: string) => void) | undefined }} */
  const rowCapture = {};
  const overriddenStarts = new Map([
    ["th-a", { disabled: ["macuse_act"], idleTimeoutMs: 1000, permissionPrompts: true }],
    ["th-b", { disabled: [], idleTimeoutMs: 9000, permissionPrompts: false }],
  ]);
  let activeMessages = { t: messages.in(undefined), locale: "en" };
  const renderPackages = {
    ...realHostPackages,
    "@earendil-works/elanor-react": {
      Button: boxStub("button"),
      FileCard: {
        Root: boxStub("article"),
        Icon: boxStub("span"),
        Title: boxStub("span"),
        Description: boxStub("span"),
      },
      Stack: stackStub,
      Text: boxStub("span"),
    },
    "@earendil-works/pi-roam/v1/web": {
      ...piWeb,
      /** @param {unknown} _self @param {unknown} _kind @param {unknown} parts */
      thingPage: (_self, _kind, parts) => {
        renderedSettingsParts = record(parts);
      },
      useMessages: () => activeMessages,
      useAction: () => ({
        pending: false,
        error: undefined,
        run: async (/** @type {unknown} */ fn) => {
          if (hostFunction(fn)) {
            await fn({});
          }
          return { kind: "done" };
        },
      }),
      useOverriddenStart: (
        /** @type {unknown} */ _kind,
        /** @type {unknown} */ _workspace,
        /** @type {unknown} */ thing,
      ) => ({ start: overriddenStarts.get(String(thing)) }),
      ...settingsRowStubs(createElement, rowCapture),
      CheckIcon: iconStub("check"),
      ComputerIcon: iconStub("computer"),
      ErrorIcon: iconStub("error"),
      ImageIcon: iconStub("image"),
      WarningIcon: iconStub("warning"),
      /** @param {string} name */
      plugin: (name) => {
        const base = hostFunction(piWeb.plugin) ? record(piWeb.plugin(name)) : {};
        return {
          ...base,
          /** @param {string} short */
          component:
            (short) =>
            /** @param {{ path?: string; label?: string }} props */
            ({ path = "", label: chipLabel }) =>
              createElement(
                "button",
                { "data-component": `${name}.${short}`, "data-path-chip": path },
                chipLabel ?? path,
              ),
        };
      },
    },
  };
  const renderedSetup = record(evaluate(built, { plugin, hostPackages: renderPackages })).setup;
  assert.ok(hostFunction(renderedSetup));
  /** @type {unknown[]} */
  let renderedList = [];
  renderedSetup(
    {},
    {
      /** @param {unknown} registry @param {unknown} values */
      contribute(registry, values) {
        if (
          String(record(registry).name) === "pi.transcript.tool-cards" &&
          isUnknownArray(values)
        ) {
          renderedList = values;
        }
      },
    },
  );
  assert.ok(renderedSettingsParts !== undefined);
  verifySettingsPageRendering(
    record(renderedSettingsParts.settings).component,
    record(renderedSettingsParts.make).component,
    createElement,
    (element) => String(renderToStaticMarkup(element)),
  );
  const reactDomClient = await load(req.resolve("react-dom/client"));
  await verifyMakeFormStability(
    react,
    reactDomClient,
    record(renderedSettingsParts.make).component,
    rowCapture,
  );
  await verifySettingsInteractiveFixes(
    react,
    reactDomClient,
    record(renderedSettingsParts.settings).component,
    record(renderedSettingsParts.make).component,
    rowCapture,
  );
  const renderedCards = new Map(
    renderedList.map(record).map((row) => [String(row.tool), record(row.card)]),
  );
  const ArtifactCard = renderedCards.get("macuse_wait")?.item;
  const ActDetail = renderedCards.get("macuse_act")?.detail;
  assert.ok(hostFunction(ArtifactCard) && hostFunction(ActDetail));
  /** @param {unknown} input */
  const artifactHtml = (input) =>
    String(renderToStaticMarkup(createElement(ArtifactCard, { call: input })));

  // MacuseArtifactCard never returns null on wait timeout / window_absent / window_closed / stripped script.
  const timeoutHtml = String(
    renderToStaticMarkup(
      createElement(ArtifactCard, {
        call: call(
          "macuse_wait",
          {
            saveImagePath: "/tmp/out.png",
            app: "Notes",
            condition: { kind: "ocr_present", text: "Done" },
          },
          { matched: false },
        ),
      }),
    ),
  );
  assert.match(timeoutHtml, /data-icon="computer"/u);
  assert.match(timeoutHtml, /Timed out · Notes/u);
  assert.match(timeoutHtml, /Wait for “Done” to appear/u);
  assert.doesNotMatch(timeoutHtml, /Waited for/u);
  assert.match(timeoutHtml, /The wait ended before the condition was met\./u);
  assert.match(timeoutHtml, /data-gap="small"/u);

  const closedHtml = String(
    renderToStaticMarkup(
      createElement(ArtifactCard, {
        call: call(
          "macuse_wait",
          { saveImagePath: "/tmp/out.png", app: "Notes" },
          { matched: true, matchedCondition: { kind: "window_absent" } },
        ),
      }),
    ),
  );
  assert.match(closedHtml, /data-icon="computer"/u);
  assert.match(closedHtml, /Window closed/u);

  const nonImageFocusHtml = artifactHtml(
    call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Save" } }, saveImagePath: "/tmp/out.png" },
      { userFocusChanged: true },
    ),
  );
  assert.match(nonImageFocusHtml, /data-icon="computer"/u);
  assert.match(nonImageFocusHtml, /Focus moved on the Mac\./u);
  assert.match(nonImageFocusHtml, /data-gap="small"/u);

  const failedObserveHtml = artifactHtml({
    ...call(
      "macuse_observe",
      { app: "Notes", saveImagePath: "/tmp/out.png" },
      {
        error: { code: "target_not_found", message: "No matching running application." },
        outcome: "not_dispatched",
        dispatched: false,
      },
    ),
    status: "error",
  });
  assert.match(failedObserveHtml, /Observe Notes/u);
  assert.doesNotMatch(failedObserveHtml, /Observed Notes/u);
  assert.match(failedObserveHtml, /Find the target again before continuing\./u);
  assert.doesNotMatch(failedObserveHtml, /Macuse didn’t send the action\./u);

  const unmappedObserveHtml = artifactHtml({
    ...call(
      "macuse_observe",
      { scope: "menubar", saveImagePath: "/tmp/out.png" },
      { outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  });
  assert.doesNotMatch(unmappedObserveHtml, /Macuse didn’t send the action\./u);

  const nonImageRefusedHtml = artifactHtml({
    ...call(
      "macuse_act",
      { action: { type: "click", ref: { text: "Save" } }, saveImagePath: "/tmp/out.png" },
      { error: { code: "focus_required" }, outcome: "not_dispatched", dispatched: false },
    ),
    status: "error",
  });
  assert.match(nonImageRefusedHtml, /This action needs the app in the foreground\./u);
  assert.match(nonImageRefusedHtml, /Macuse didn’t send the action\./u);

  const extension = createMacuseDurableExtensionWithPrimitives(roamWorker, {
    host: "roam",
    platform: "darwin",
    arch: "arm64",
    hostId: "web-fixture",
  });
  const tool = extension.tools?.find(({ name }) => name === "macuse_observe");
  assert.ok(typeof tool?.subject === "function");
  const args = { saveImagePath: "/tmp/req.png", app: "Safari" };
  const savedImage = { path: "/tmp/settled-shot.png" };
  /** @type {Call} */
  const settled = {
    name: tool.name,
    session,
    status: "done",
    args: { kind: "object", value: args },
    subject: tool.subject(args, { structuredOutput: { savedImage }, details: undefined }),
  };
  assert.equal(file(settled), savedImage.path);
  const settledHtml = String(renderToStaticMarkup(createElement(ArtifactCard, { call: settled })));
  assert.match(settledHtml, /data-icon="image"/u);
  assert.match(settledHtml, /data-path-chip="\/tmp\/settled-shot\.png"/u);
  assert.doesNotMatch(settledHtml, /data-icon="(?:warning|error)"/u);

  /** @param {Args} result @param {Call["status"]} status */
  const screenshotHtml = (result, status) => {
    const input = call("macuse_act", args, { savedImage, ...result });
    const html = String(
      renderToStaticMarkup(createElement(ArtifactCard, { call: { ...input, status } })),
    );
    assert.match(html, /data-path-chip="\/tmp\/settled-shot\.png"/u);
    return html;
  };
  assert.match(screenshotHtml({ userFocusChanged: true }, "done"), /Focus moved on the Mac\./u);
  assert.match(screenshotHtml({}, "interrupted"), /The request was interrupted\./u);
  const refusedHtml = screenshotHtml(
    { error: { code: "focus_required" }, outcome: "not_dispatched" },
    "error",
  );
  assert.match(refusedHtml, /This action needs the app in the foreground\./u);
  assert.match(refusedHtml, /Macuse didn’t send the action\./u);

  // Z11-18: recordingNotice renders beside both savedImage and reason, and is not duplicated otherwise.
  const shotWithRecording = screenshotHtml({ stopReason: "disconnect" }, "done");
  assert.match(shotWithRecording, /Recording ended\./u);
  const errorWithRecording = artifactHtml({
    ...call(
      "macuse_record_status",
      {},
      { stopReason: "disconnect", error: { code: "session_detached" } },
    ),
    status: "error",
  });
  assert.match(errorWithRecording, /Session disconnected/u);
  assert.match(errorWithRecording, /Recording ended\./u);
  const plainRecording = artifactHtml(
    call("macuse_record_status", {}, { active: false, stopReason: "disconnect" }),
  );
  assert.equal(plainRecording.match(/Recording ended\./gu)?.length, 1);

  const strippedHtml = String(
    renderToStaticMarkup(
      createElement(ArtifactCard, {
        call: {
          name: "macuse_observe",
          session,
          status: "done",
          args: { kind: "cut", text: '{"saveImagePath":"/tmp/s.png"' },
          subject: null,
        },
      }),
    ),
  );
  assert.notEqual(strippedHtml, "");
  assert.match(strippedHtml, /data-icon="computer"/u);

  // MacuseDetail omits duplicate PathChip/Screenshot, puts image metadata in context, and uses WarningIcon + muted classes.
  const detailHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            {
              app: "Notes",
              actions: [{ type: "click" }, { type: "type" }, { type: "press" }, { type: "scroll" }],
            },
            {
              completedCount: 1,
              totalCount: 4,
              savedImage: { path: "/tmp/act.png", width: 1440, height: 900, mimeType: "image/png" },
              steps: [
                { status: "ok" },
                { status: "failed", error: { code: "focus_required" } },
                { status: "unknown_outcome" },
              ],
            },
          ),
          toolCall: "tc-1",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.doesNotMatch(detailHtml, /data-path-chip/u);
  assert.match(detailHtml, /1440 × 900 · PNG/u);
  assert.match(detailHtml, /data-icon="check"/u);
  assert.match(detailHtml, /data-icon="error"/u);
  assert.match(detailHtml, /data-icon="warning"/u);
  assert.match(detailHtml, /Failed: Type text/u);
  assert.doesNotMatch(detailHtml, /Failed: Typing text|Failed: Typed text/u);
  assert.match(detailHtml, /Not confirmed: Press a control/u);
  assert.doesNotMatch(detailHtml, /Not confirmed: Pressing|Not confirmed: Pressed/u);
  assert.doesNotMatch(detailHtml, /data-gap="xSmall"/u);
  assert.match(detailHtml, /data-gap="small"/u);

  // Muted step check for notRun step (refused before dispatch).
  const notRunHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            { action: { type: "click", ref: { text: "Save" } } },
            { outcome: "not_dispatched", dispatched: false, steps: [] },
          ),
          status: "error",
          toolCall: "tc-2",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.match(notRunHtml, /Not run: Click Save/u);
  assert.doesNotMatch(notRunHtml, /Clicking Save|Clicked Save/u);
  assert.match(notRunHtml, /muted/u);

  const running = {
    ...call(
      "macuse_act",
      { actions: [{ type: "click" }, { type: "press" }, { type: "type" }] },
      { steps: [{ status: "ok" }] },
    ),
    status: "running",
    toolCall: "tc-3",
    output: "",
    diagnostics: [],
  };
  const runningHtml = String(renderToStaticMarkup(createElement(ActDetail, { call: running })));
  assert.match(runningHtml, /2\. Pressing a control/u);
  assert.doesNotMatch(runningHtml, /2\. Pressed a control/u);
  assert.match(runningHtml, /3\. Type text · Queued/u);

  // A running call that already hit a terminal step failure must label later muted steps "Not run", not "Queued".
  const runningFailedHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            { actions: [{ type: "click" }, { type: "type" }] },
            { steps: [{ status: "failed", error: { code: "focus_required" } }] },
          ),
          status: "running",
          toolCall: "tc-3b",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.match(runningFailedHtml, /1\. Failed: Click a control/u);
  assert.match(runningFailedHtml, /2\. Not run: Type text/u);
  assert.doesNotMatch(runningFailedHtml, /Queued/u);

  // Switch active locale to German and verify settings + tool cards render localized German copy.
  activeMessages = { t: deMessages, locale: "de" };
  const renderedRecording = renderedCards.get("macuse_record_status");
  assert.ok(renderedRecording !== undefined);
  assert.ok(hostFunction(renderedRecording.item));
  assert.ok(hostFunction(renderedRecording.detail));
  for (const RecordingCard of [renderedRecording.item, renderedRecording.detail]) {
    const html = String(renderToStaticMarkup(createElement(RecordingCard, { call: summaryCall })));
    assert.ok(html.includes(germanRecordingHandoffMessage));
  }

  const SettingsComponent = record(renderedSettingsParts.settings).component;
  assert.ok(hostFunction(SettingsComponent));
  const deSettingsHtml = String(
    renderToStaticMarkup(
      createElement(SettingsComponent, {
        workspace: "ws-1",
        thing: "th-de",
        readOnly: true,
        kept: null,
        route: { value: undefined, set: () => undefined },
        held: {
          data: { disabled: ["macuse_record_stop"], idleTimeoutMs: null, permissionPrompts: null },
          can: { edit: { switchTool: async () => [], configure: async () => null } },
        },
      }),
    ),
  );
  assert.match(deSettingsHtml, /Mac-Steuerung/u);
  assert.match(deSettingsHtml, /Ablaufaufzeichnung/u);
  assert.match(deSettingsHtml, /Verbindung &amp; Berechtigungen/u);
  assert.match(deSettingsHtml, /Zeitlimit bei Inaktivität/u);
  assert.match(deSettingsHtml, /data-value="Mac-Standard"/u);
  assert.match(deSettingsHtml, /Standard des Macs/u);
  assert.match(
    deSettingsHtml,
    /Aktiviere zuerst „Ablaufaufzeichnung stoppen“, damit laufende Aufzeichnungen jederzeit beendet werden können\./u,
  );

  const deArtifactHtml = artifactHtml(
    call(
      "macuse_wait",
      {
        saveImagePath: "/tmp/out.png",
        scope: "menubar",
        condition: { kind: "ocr_present", text: "Fertig" },
      },
      { matched: false },
    ),
  );
  assert.match(deArtifactHtml, /Auf das Erscheinen von „Fertig“ warten/u);
  assert.match(deArtifactHtml, /Zeit abgelaufen · Menüleiste/u);
  assert.match(deArtifactHtml, /Das Warten endete, bevor die Bedingung erfüllt war\./u);

  const deDetailHtml = String(
    renderToStaticMarkup(
      createElement(ActDetail, {
        call: {
          ...call(
            "macuse_act",
            {
              displayId: 2,
              actions: [{ type: "click", ref: { text: "Speichern" } }, { type: "type" }],
            },
            {
              completedCount: 1,
              totalCount: 2,
              steps: [{ status: "ok" }, { status: "failed", error: { code: "focus_required" } }],
            },
          ),
          toolCall: "tc-de",
          output: "",
          diagnostics: [],
        },
      }),
    ),
  );
  assert.match(deDetailHtml, /Bildschirm 2 · 1 von 2 abgeschlossen/u);
  assert.match(deDetailHtml, /1\. Speichern angeklickt/u);
  assert.match(deDetailHtml, /2\. Fehlgeschlagen: Text eingeben/u);
  assert.match(deDetailHtml, /Für diese Aktion muss die App im Vordergrund sein\./u);
}

/**
 * Verify hot-reload, plugin disable, and host close invoke controller.stopAll() on a real Chord host.
 * @param {string} modules
 * @param {string} root
 * @param {unknown} evaluate
 * @param {unknown} built
 * @param {unknown} plugin
 */
async function verifyWorkerTeardown(modules, root, evaluate, built, plugin) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    return;
  }
  const chord = await load(join(modules, "chord/dist/index.js"));
  const { BACKGROUND_CONTEXT: context } = await load(join(modules, "chord/dist/context/index.js"));
  const piV1 = await load(join(root, "src/api/v1/index.js"));
  const piHarnessCommon = await load(join(root, "plugins/harness/contract.js"));
  const piWorker = await load(join(root, "src/api/v1/worker.js"));
  const piEnvironments = await load(join(root, "plugins/environments/contract.worker.js"));
  const piHarness = await load(join(root, "plugins/harness/contract.worker.js"));
  const { PluginSkills } = await load(join(root, "plugins/prompt/contract.js"));
  const { createHost } = chord;
  const { defineFacet, contribute } = piV1;
  const { HarnessPlugins, SessionHarness, ThingHarnessParts } = piHarness;
  assert.ok(
    hostFunction(createHost) &&
      hostFunction(defineFacet) &&
      hostFunction(contribute) &&
      hostFunction(evaluate),
  );

  const spyKey = Symbol.for(`macuse.roam.teardown.${process.pid}.${Date.now()}.${Math.random()}`);
  /** @type {(() => void)[]} */
  const stopWaiters = [];
  const spy = {
    created: 0,
    called: 0,
    stopped: 0,
    requestCode: false,
    onStop() {
      spy.stopped += 1;
      for (const resolve of stopWaiters.splice(0)) {
        resolve();
      }
    },
  };
  /** @param {number} expected */
  const waitForStops = async (expected) => {
    const deadline = Date.now() + 5_000;
    while (spy.stopped < expected) {
      const remaining = deadline - Date.now();
      assert.ok(remaining > 0, `Timed out waiting for stop #${expected} (got ${spy.stopped})`);
      await new Promise((resolve, reject) => {
        const onStop = () => {
          clearTimeout(timer);
          resolve(undefined);
        };
        const timer = setTimeout(() => {
          const index = stopWaiters.indexOf(onStop);
          if (index !== -1) {
            stopWaiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for stop #${expected} (got ${spy.stopped})`));
        }, remaining);
        stopWaiters.push(onStop);
      });
    }
  };
  Reflect.set(globalThis, spyKey, spy);
  const tempDir = mkdtempSync(join(tmpdir(), "macuse-roam-teardown-"));
  const baselineSigint = process.listenerCount("SIGINT");
  /** @type {Record<string, unknown> | undefined} */
  let host;
  try {
    mkdirSync(join(tempDir, "roam"), { recursive: true });
    mkdirSync(join(tempDir, "lib"), { recursive: true });
    cpSync(join(repo, "skills"), join(tempDir, "skills"), { recursive: true });
    writeFileSync(join(tempDir, "roam/plugin.json"), "{}\n");
    writeFileSync(
      join(tempDir, "lib/macuse-session.mjs"),
      `const spy = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(spyKey))})];
export class MacuseSession {
  constructor() { spy.created += 1; }
  async callTool(tool, _args, options) {
    spy.called += 1;
    spy.requestCode = "requestCode" in options;
    return {
      content: [{ type: "text", text: "ok" }],
      details: { macuse: { tool, apps: [], windows: [] } },
      structuredContent: {
        tool, isError: false, dispatched: true, outcome: null, error: null,
        steps: [], completedCount: null, totalCount: null, savedImage: null,
      },
      isError: false,
    };
  }
  async reset() {}
  async status() { return { ok: true }; }
  async stop() { spy.onStop(); }
}
`,
    );

    const stagedPlugin = { ...record(plugin), dir: join(tempDir, "roam") };
    const hostPackages = {
      "@earendil-works/pi-roam/v1": piV1,
      "@earendil-works/pi-roam/v1/harness": piHarnessCommon,
      "@earendil-works/pi-roam/v1/worker": piWorker,
      "@earendil-works/pi-roam/v1/worker/environments": piEnvironments,
      "@earendil-works/pi-roam/v1/worker/harness": piHarness,
    };
    const evaluateWorker = () => record(evaluate(built, { plugin: stagedPlugin, hostPackages }));

    /** @type {unknown[]} */
    const hostErrors = [];
    host = record(
      createHost({
        /** @param {unknown} error */
        onError(error) {
          hostErrors.push(error);
        },
      }),
    );
    const harnessFacet = {
      name: "pi.harness",
      facet: defineFacet(
        /** @param {Record<string, unknown>} h */
        (h) => {
          assert.ok(hostFunction(h.serve));
          if (PluginSkills !== undefined) {
            h.serve(PluginSkills, { compose: () => new Map() });
          }
          h.serve(ThingHarnessParts, {
            /** @param {unknown[]} table */
            compose: (table) => {
              const map = new Map();
              for (const entry of table) {
                const row = record(entry);
                const list = isUnknownArray(row.value) ? row.value.map(record) : [];
                for (const item of list) {
                  map.set(String(item.kind), { ...row, value: item });
                }
              }
              return map;
            },
          });
          h.serve(SessionHarness, {
            /** @param {unknown[]} table */
            compose: (table) => (table.length === 0 ? undefined : record(table[0]).value),
          });
          h.serve(piEnvironments.MachineProcesses, {
            compose: () => ({ start: () => assert.fail("local Macuse must not start a bridge") }),
          });
          contribute(
            h,
            "test.session",
            /** @param {Record<string, unknown>} self */
            (self) => {
              assert.ok(
                hostFunction(self.writable) &&
                  hostFunction(self.contribute) &&
                  hostFunction(self.registry) &&
                  hostFunction(self.on),
              );
              const locations = self.writable({});
              self.contribute(SessionHarness, {
                locations,
                location: async () => undefined,
                env: async () => undefined,
              });
              const defaultRef = {
                granted: new Set(["read"]),
                disabled: self.writable([]),
                idleTimeoutMs: self.writable(null),
                permissionPrompts: self.writable(null),
              };
              const parts = self.registry(ThingHarnessParts);
              /** @type {unknown} */
              let appliedPart;
              self.on(
                parts,
                /** @param {{ value: unknown }} change */
                ({ value }) => {
                  if (!(value instanceof Map)) {
                    return;
                  }
                  /** @type {unknown} */
                  const entry = value.get("fitchmultz.macuse.settings");
                  const part =
                    isObject(entry) && isObject(entry.value) ? entry.value.part : undefined;
                  if (hostFunction(part) && part !== appliedPart) {
                    appliedPart = part;
                    part([{ granted: defaultRef.granted, ref: defaultRef }]);
                  }
                },
              );
            },
          );
          h.serve(HarnessPlugins, {
            /** @param {unknown[]} table */
            compose: (table) =>
              new Map(
                table.flatMap((entry) => {
                  const row = record(entry);
                  const list = isUnknownArray(row.value) ? row.value.map(record) : [];
                  return list.map((value) => [String(value.name), { ...row, value }]);
                }),
              ),
          });
        },
      ),
    };

    /** @param {Record<string, unknown>} extension @param {string} name */
    const findScriptTool = (extension, name) => {
      const { namespace, tools: registered } = extension;
      assert.equal(record(namespace).name, "fitchmultz__macuse");
      assert.ok(isUnknownArray(registered));
      assert.equal(registered.length, tools.length);
      const registrations = registered.map(record);
      for (const tool of registrations) {
        assert.notEqual(tool.direct, true);
        assert.deepEqual(tool.callers, ["tools"]);
      }
      return record(registrations.find((tool) => tool.name === name));
    };

    const getTool = async (name = "macuse_list") => {
      assert.ok(host !== undefined && hostFunction(host.registry));
      const reg = record(await host.registry(HarnessPlugins, context));
      assert.ok(reg.value instanceof Map);
      /** @type {unknown} */
      let entry = reg.value.get("fitchmultz.macuse.agent");
      if (entry === undefined) {
        return;
      }
      // Wait briefly for the initial host-compatibility probe to publish the extension tools.
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        entry = reg.value.get("fitchmultz.macuse.agent");
        if (entry === undefined) {
          return;
        }
        const current = record(record(entry).value);
        if (isUnknownArray(current.tools) && current.tools.length === tools.length) {
          return findScriptTool(current, name);
        }
        await nextTick();
      }
      return findScriptTool(record(record(entry).value), name);
    };

    /** @type {Map<string, Record<string, unknown>>} */
    const docs = new Map();
    /** @param {unknown} id */
    const docState = (id) => {
      const key = String(id);
      let state = docs.get(key);
      if (state === undefined) {
        state = {};
        docs.set(key, state);
      }
      return state;
    };

    const runTool = async (/** @type {string} */ conversationId, name = "macuse_list") => {
      const tool = await getTool(name);
      assert.ok(tool !== undefined && hostFunction(tool.execute));
      const result = record(
        await tool.execute(
          {},
          {
            conversationId,
            env: { id: "node:local", cwd: tempDir },
            memo: async (/** @type {unknown} */ _key, /** @type {unknown} */ value) => value,
            snapshot: async (/** @type {unknown} */ _doc, /** @type {unknown} */ id) => ({
              ...docState(id),
            }),
            commit: async (
              /** @type {(tx: { doc: (doc: unknown, id: unknown) => Promise<Record<string, unknown>> }) => Promise<void>} */ fn,
            ) => {
              await fn({ doc: async (_doc, id) => docState(id) });
            },
          },
          context,
        ),
      );
      assert.equal(result.isError, false);
    };

    assert.ok(hostFunction(host.load) && hostFunction(host.reload) && hostFunction(host.close));
    await host.load(
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await runTool("conv-1", "macuse_act");
    assert.equal(spy.requestCode, typeof piWorker.promptSecretAsAgents === "function");
    assert.equal(spy.created, 1);
    assert.equal(spy.stopped, 0);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);

    // Hot-reload restarts the local object and runs controller.stopAll() on the old attempt.
    await host.reload(
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await waitForStops(1);
    assert.equal(spy.stopped, 1);
    // Allow stopAll().finally() to detach the shared process signal listener.
    await nextTick();
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Reloaded extension is live and creates a fresh session.
    await runTool("conv-2");
    assert.equal(spy.created, 2);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);

    // Disabling the plugin withdraws HarnessPlugins and stops all active sessions + signal listeners.
    await host.reload([harnessFacet], context);
    await waitForStops(2);
    assert.equal(spy.stopped, 2);
    assert.equal(await getTool(), undefined);
    await nextTick();
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Re-enabling and closing the host also invokes controller.stopAll().
    await host.reload(
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await runTool("conv-3");
    assert.equal(spy.created, 3);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);
    await host.close(context);
    host = undefined;
    assert.equal(spy.stopped, 3);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);
    assert.deepEqual(hostErrors, []);
  } finally {
    if (host !== undefined && hostFunction(host.close)) {
      await host.close(context);
    }
    Reflect.deleteProperty(globalThis, spyKey);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** @param {string} modules */
function supportsRoamCli(modules) {
  const pkg = record(JSON.parse(readFileSync(join(modules, "pi-roam/package.json"), "utf8")));
  const range =
    isObject(pkg.engines) && typeof pkg.engines.node === "string" ? pkg.engines.node : "";
  return range.trim() === "" || satisfies(process.versions.node, range);
}

/** @param {string} modules */
async function verifyRoam(modules) {
  // Keep the host's node_modules outside Chord's plugin source region.
  using stage = mkdtempDisposableSync(join(tmpdir(), "macuse-roam-plugin-"));
  for (const part of ["package.json", "roam", "lib", "skills"]) {
    cpSync(join(repo, part), join(stage.path, part), { recursive: true });
  }
  const root = join(modules, "pi-roam/dist");
  if (supportsRoamCli(modules)) {
    const cli = join(root, "pi-roam.js");
    const findings = /** @type {unknown} */ (
      JSON.parse(
        execFileSync(process.execPath, [cli, "plugin", "check", repo, "--json"], {
          cwd: repo,
          encoding: "utf8",
        }),
      )
    );
    assert.deepEqual(findings, []);
  }
  const { KINDS } = await load(join(root, "src/app.js"));
  const { PLUGIN_API } = await load(join(root, "src/install.js"));
  const { HOST_EXPORTS } = await load(join(root, "src/api/v1/testing/host-exports.js"));
  const { discoverOneRepository } = await load(join(root, "src/repository-discovery.js"));
  const { buildFacet, evaluateFacet } = await load(
    join(modules, "chord/dist/node/plugins/index.js"),
  );
  const { BACKGROUND_CONTEXT: context } = await load(join(modules, "chord/dist/context/index.js"));
  assert.ok(hostFunction(discoverOneRepository) && hostFunction(buildFacet));
  const kinds = record(KINDS);
  const { plugins, problems } = record(
    await discoverOneRepository(stage.path, Object.keys(kinds), context),
  );
  assert.deepEqual(problems, []);
  assert.ok(isUnknownArray(plugins) && plugins.length === 1);
  const plugin = record(plugins[0]);
  for (const [kind, filename] of Object.entries({
    server: "server.ts",
    worker: "worker.ts",
    web: "web.tsx",
  })) {
    assert.equal(record(plugin.facets)[kind], join(realpathSync(stage.path), "roam", filename));
    const options = { ...record(kinds[kind]), api: PLUGIN_API, hostExports: HOST_EXPORTS, plugins };
    const built = record(await buildFacet(plugin, kind, options, context));
    assert.equal(built.kind, "script", JSON.stringify(built.errors));
    if (kind === "worker") {
      await verifyWorkerTeardown(modules, root, evaluateFacet, built, plugin);
    }
    if (kind === "web") {
      const { text } = record(built.css);
      assert.ok(typeof text === "string");
      assert.match(text, /--semantic-color-background-fill-secondary-warning/u);
      assert.match(text, /--semantic-color-text-warning/u);
      assert.match(text, /max-inline-size:100%/u);
      assert.doesNotMatch(text, /padding-inline:var\(--semantic-dimension-space-gap-x-small\)/u);
      assert.match(text, /overflow-wrap:anywhere/u);
      assert.match(text, /padding:var\(--semantic-dimension-space-padding-(?:small|medium)\)/u);
      assert.doesNotMatch(text, /padding:var\(--semantic-dimension-space-gap-small\)/u);
      assert.match(text, /@media\s*\(forced-colors:\s*active\)/u);
      assert.match(
        text,
        /border:var\(--semantic-dimension-border-width-default\)\s+solid\s+CanvasText/u,
      );
      assert.doesNotMatch(text, /width\s*<\s*48rem/u);
      await verifyWeb(root, evaluateFacet, built, plugin);
    }
  }
}

nodeTest("Roam contributes only the Macuse skill before and during a session", async (t) => {
  const PluginSkills = defineRegistry("pi.prompt.plugin-skills", { version: 1 });
  const modules = {
    "@earendil-works/pi-roam/v1": await import("@earendil-works/pi-roam/v1"),
    "@earendil-works/pi-roam/v1/harness": await import("@earendil-works/pi-roam/v1/harness"),
    "@earendil-works/pi-roam/v1/prompt": { PluginSkills },
    "@earendil-works/pi-roam/v1/server": await import("@earendil-works/pi-roam/v1/server"),
    "@earendil-works/pi-roam/v1/worker": roamWorker,
    "@earendil-works/pi-roam/v1/worker/environments":
      await import("@earendil-works/pi-roam/v1/worker/environments"),
    "@earendil-works/pi-roam/v1/worker/harness":
      await import("@earendil-works/pi-roam/v1/worker/harness"),
  };
  const api = { name: "@earendil-works/pi-roam", versions: ["v1"] };
  const text = readFileSync(join(repo, "skills/macuse/SKILL.md"), "utf8");
  for (const kind of ["server", "worker"]) {
    const facet = await testPlugin(
      join(repo, "roam"),
      { kind, modules, api, principal: { kind: "server" }, address: Server() },
      BACKGROUND_CONTEXT,
    );
    t.after(() => facet.close(BACKGROUND_CONTEXT));
    const entries = facet.contributions(PluginSkills);
    assert.equal(entries.length, 1, kind);
    assert.deepEqual(entries[0]?.value, [{ id: "macuse", text }], kind);
  }
});

for (const host of ["official", "fitch-fork"]) {
  const modules =
    host === "official" && process.env.MACUSE_MATRIX_HOSTS_DIR === undefined
      ? join(repo, "node_modules/@earendil-works")
      : join(hosts, host, "node_modules/@earendil-works");
  // A sibling checkout may have workspace links before its packages are built.
  // Explicit matrix runs must still fail on an incomplete installation.
  const skip =
    host === "fitch-fork" &&
    process.env.MACUSE_MATRIX_HOSTS_DIR === undefined &&
    (!existsSync(join(modules, "pi-roam/dist/pi-roam.js")) ||
      !existsSync(join(modules, "pi-roam/dist/src/api/v1/worker.js")) ||
      [
        "chord",
        "pi-ai",
        "pi-codemode",
        "pi-durable",
        "pi-env",
        "pi-mcp",
        "pi-schema",
        "pi-telemetry",
      ].some((name) => !existsSync(join(modules, name, "dist/index.js"))));
  nodeTest(
    `Roam ${host}: validate the plugin and build all facets with Chord`,
    { skip },
    async () => {
      await verifyRoam(modules);
    },
  );
}
