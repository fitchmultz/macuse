import assert from "node:assert/strict";
import nodeTest from "node:test";
import { detailOf } from "../../roam/macuse-card-details.ts";
import {
  cardLabel,
  failure,
  labelParts,
  plainHeadline,
  shouldUsePlainHeadline,
} from "../../roam/macuse-card-format.ts";
import { messages } from "../../roam/messages.ts";
import { call, session } from "./roam-web-ui.test-support.mjs";

nodeTest("Roam classifies structured failure codes and suppresses raw error internals", () => {
  for (const [code, expected] of /** @type {const} */ ([
    ["target_not_found", "targetNotFound"],
    ["ambiguous_target", "ambiguousTarget"],
    ["target_changed", "targetChanged"],
    ["verification_failed", "verificationFailed"],
    ["already_recording", "alreadyRecording"],
    ["invalid_argument", "invalidArgument"],
    ["session_detached", "sessionDetached"],
    ["stale_snapshot", "staleSnapshot"],
    ["permission_denied", "unavailable"],
    ["capture_unavailable", "unavailable"],
    ["clipboard_unavailable", "unavailable"],
    ["unsupported_action", "unavailable"],
  ])) {
    const input = {
      ...call("macuse_act", { action: { type: "click" } }, { error: { code } }),
      status: /** @type {const} */ ("error"),
    };
    assert.equal(failure(input), expected, code);
    assert.equal(detailOf(input).reason, expected, code);
  }

  const wrong = detailOf(
    call(
      "macuse_act",
      {},
      {
        error: { code: "wrong_host", message: "\x1b]2;bad\x07 macuse_act: internal stack" },
        outcome: "not_dispatched",
      },
    ),
  );
  assert.equal(wrong.notSent, true);
  assert.equal(wrong.reason, "wrongMac");
  assert.doesNotMatch(JSON.stringify(wrong), /stack|wrong_host|not_dispatched|bad/u);

  assert.equal(
    failure({
      ...call("macuse_observe", { app: "Notes" }),
      diagnostics: [{ severity: "error", message: "timeout", code: "timeout" }],
    }),
    "timeout",
  );
  assert.equal(
    detailOf(
      call("macuse_act", {}, { error: { code: "session_detached" }, outcome: "not_dispatched" }),
    ).notSent,
    true,
  );
});

nodeTest(
  "Roam enforces failure precedence and distinguishes wait timeouts from action timeouts",
  () => {
    const singleWaitTimeout = call(
      "macuse_wait",
      { condition: { kind: "ocr_present", text: "Done" } },
      { matched: false },
    );
    assert.equal(failure(singleWaitTimeout), "timeout");
    assert.equal(detailOf(singleWaitTimeout).waitTimeout, true);

    // Unmapped diagnostics must not mask a single-condition wait timeout.
    const diagnosedWait = {
      ...singleWaitTimeout,
      diagnostics: [
        { severity: /** @type {const} */ ("error"), message: "unmapped", code: "custom_note" },
      ],
    };
    assert.equal(failure(diagnosedWait), "timeout");
    assert.equal(detailOf(diagnosedWait).waitTimeout, true);

    // Known error codes still take precedence over matched: false.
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

    // unknown_outcome precedes timedOut; unmapped errors never shadow mapped step errors.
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
  },
);

nodeTest(
  "Roam never uses completed past-tense headlines for failed, partial, or interrupted calls",
  () => {
    const batchArgs = { actions: [{ type: "click" }, { type: "type", value: "private" }] };
    const batchResult = {
      completedCount: 1,
      totalCount: 2,
      steps: [{ status: "ok" }, { status: "failed", error: { code: "focus_required" } }],
    };
    for (const status of /** @type {const} */ (["error", "interrupted", "cancelled"])) {
      const input = { ...call("macuse_act", batchArgs, batchResult), status };
      assert.equal(shouldUsePlainHeadline(input), true, status);
      const parts = labelParts(input);
      assert.deepEqual(parts, { kind: "macuse_act", object: "", count: 2 });
      assert.equal(plainHeadline(parts.object, parts.kind, parts.count), "Run 2 Mac actions");
    }

    const failedObserve = {
      ...call(
        "macuse_observe",
        { app: "Notes", saveImagePath: "/tmp/out.png" },
        { error: { code: "target_not_found" } },
      ),
      status: /** @type {const} */ ("error"),
    };
    assert.equal(shouldUsePlainHeadline(failedObserve), true);
    assert.deepEqual(labelParts(failedObserve), { kind: "observe", object: "Notes", count: 1 });
    assert.equal(plainHeadline("Notes", "observe", 1), "Observe Notes");

    const timedOutWait = call(
      "macuse_wait",
      { condition: { kind: "ocr_present", text: "Done" }, saveImagePath: "/tmp/out.png" },
      { matched: false },
    );
    assert.equal(shouldUsePlainHeadline(timedOutWait), true);
    assert.equal(plainHeadline("“Done” to appear", "wait", 1), "Wait for “Done” to appear");

    const refusedClick = {
      ...call(
        "macuse_act",
        { action: { type: "click", ref: { text: "Privacy & Security" } } },
        { outcome: "not_dispatched", dispatched: false, steps: [] },
      ),
      status: /** @type {const} */ ("error"),
    };
    assert.equal(shouldUsePlainHeadline(refusedClick), true);
    const clickParts = labelParts(refusedClick);
    assert.equal(
      plainHeadline(clickParts.object, clickParts.kind, clickParts.count),
      "Click Privacy & Security",
    );

    // Bare CardCall (StepsView strips details/output) also avoids past tense on errored single actions.
    const bareClick = {
      name: "macuse_act",
      session,
      status: /** @type {const} */ ("error"),
      args: {
        kind: /** @type {const} */ ("object"),
        value: { action: { type: "click", ref: { text: "Privacy & Security" } } },
      },
    };
    assert.equal(shouldUsePlainHeadline(bareClick), true);
    assert.equal(shouldUsePlainHeadline({ ...bareClick, status: "done" }), false);
    assert.equal(shouldUsePlainHeadline({ ...call("macuse_list"), status: "error" }), false);
  },
);

nodeTest("Roam tracks active, failed, unconfirmed, and trailing step statuses accurately", () => {
  const threeArgs = { actions: [{ type: "click" }, { type: "press" }, { type: "type" }] };
  const runningInput = call("macuse_act", threeArgs, { steps: [{ status: "ok" }] });
  assert.deepEqual(
    detailOf({ ...runningInput, status: "running" }).items.map(({ status }) => status),
    ["done", "pending", "queued"],
  );
  for (const inactive of [
    detailOf({ ...runningInput, status: "pending" }),
    detailOf({ ...runningInput, status: "parked" }),
    detailOf({ ...runningInput, status: "running", parked: true }),
  ]) {
    assert.equal(
      inactive.items.some(({ status }) => status === "pending"),
      false,
    );
  }

  // Running call with a failed step marks trailing steps notRun; completedCount ahead marks done.
  assert.deepEqual(
    detailOf({
      ...call(
        "macuse_act",
        { actions: [{ type: "click" }, { type: "type" }] },
        { steps: [{ status: "failed", error: { code: "focus_required" } }] },
      ),
      status: "running",
    }).items.map(({ status }) => status),
    ["failed", "notRun"],
  );
  assert.equal(
    detailOf({
      ...call("macuse_act", threeArgs, { completedCount: 2, steps: [{ status: "ok" }] }),
      status: "running",
    }).items[1]?.status,
    "done",
  );

  // Partial done batch (with or without totalCount) never marks missing trailing steps done.
  assert.deepEqual(
    detailOf(
      call("macuse_act", threeArgs, {
        completedCount: 1,
        totalCount: 3,
        steps: [{ status: "ok" }],
      }),
    ).items.map(({ status }) => status),
    ["done", "notRun", "notRun"],
  );
  const partialNoTotal = call(
    "macuse_act",
    { actions: [{ type: "click" }, { type: "type" }] },
    { completedCount: 1, steps: [] },
  );
  assert.equal(shouldUsePlainHeadline(partialNoTotal), true);
  assert.deepEqual(
    detailOf(partialNoTotal).items.map(({ status }) => status),
    ["done", "notRun"],
  );

  // Step-level unknown_outcome (via error.code or outcome) and isError flags.
  for (const [step, expectedReason, expectedStatus] of /** @type {const} */ ([
    [{ status: "failed", error: { code: "unknown_outcome" } }, "unknown", "unconfirmed"],
    [{ outcome: "unknown_outcome" }, "unknown", "unconfirmed"],
    [{ isError: true, error: { code: "focus_required" } }, "focus", "failed"],
  ])) {
    const detail = detailOf(call("macuse_act", { action: { type: "click" } }, { steps: [step] }));
    assert.equal(detail.reason, expectedReason);
    assert.equal(detail.items[0]?.status, expectedStatus);
  }
});

nodeTest(
  "Roam guards dispatch contradictions, contact-loss unconfirmed prefixes, cut actions, and reset errors",
  () => {
    const refused = { status: "refused", error: { code: "not_dispatched" } };
    const twoArgs = { actions: [{ type: "click" }, { type: "type" }] };
    const threeArgs = { actions: [{ type: "click" }, { type: "type" }, { type: "press" }] };

    // Refused before start vs after a completed step or with dispatched: true.
    assert.equal(
      failure(call("macuse_act", {}, { dispatched: false, completedCount: 0, steps: [refused] })),
      "notSent",
    );
    assert.equal(failure(call("macuse_act", {}, { outcome: "not_dispatched" })), "notSent");
    assert.equal(failure(call("macuse_act", {}, { dispatched: true, steps: [refused] })), "failed");
    for (const dispatched of [false, true]) {
      const detail = detailOf(
        call("macuse_act", twoArgs, {
          dispatched,
          outcome: "not_dispatched",
          completedCount: 1,
          totalCount: 2,
          steps: [{ status: "ok" }, refused],
        }),
      );
      assert.equal(detail.reason, "failed");
      assert.equal(detail.notSent, false);
      assert.equal(detail.facts, "1 of 2 completed");
    }

    // Contradicted not_dispatched (dispatched: true, completedCount > 0, interrupted, or unknown step) never claims notSent.
    const completedContradiction = call("macuse_act", twoArgs, {
      outcome: "not_dispatched",
      completedCount: 1,
      steps: [],
    });
    assert.equal(shouldUsePlainHeadline(completedContradiction), true);
    assert.equal(
      messages.render(cardLabel(completedContradiction, false).verb),
      "Run 2 Mac actions",
    );
    assert.equal(detailOf(completedContradiction).notSent, false);
    assert.deepEqual(
      detailOf(completedContradiction).items.map(({ status }) => status),
      ["done", "unconfirmed"],
    );

    const dispatchedContradiction = {
      ...call("macuse_act", twoArgs, { outcome: "not_dispatched", dispatched: true, steps: [] }),
      status: /** @type {const} */ ("error"),
    };
    assert.equal(shouldUsePlainHeadline(dispatchedContradiction), true);
    assert.equal(detailOf(dispatchedContradiction).notSent, false);
    assert.deepEqual(
      detailOf(dispatchedContradiction).items.map(({ status }) => status),
      ["unconfirmed", "unconfirmed"],
    );
    assert.equal(
      detailOf({
        ...call("macuse_act", twoArgs, { outcome: "not_dispatched" }),
        status: "interrupted",
      }).notSent,
      false,
    );
    const partialUnknown = call("macuse_act", threeArgs, {
      outcome: "not_dispatched",
      steps: [
        { status: "failed", error: { code: "focus_required" } },
        { status: "unknown_outcome" },
      ],
    });
    assert.equal(failure(partialUnknown), "unknown");
    assert.equal(detailOf(partialUnknown).notSent, false);
    assert.equal(detailOf(partialUnknown).items[2]?.status, "unconfirmed");

    // Non-act tools never report notSent; read-only dispatched: false with ok step is not a failure.
    for (const toolName of ["macuse_observe", "macuse_wait"]) {
      const failedCall = {
        ...call(toolName, {}, { outcome: "not_dispatched", dispatched: false }),
        status: /** @type {const} */ ("error"),
      };
      assert.equal(failure(failedCall), "failed", toolName);
      assert.equal(detailOf(failedCall).notSent, false, toolName);
    }
    assert.equal(
      failure(
        call("macuse_act", {}, { dispatched: false, steps: [{ status: "ok", type: "page_read" }] }),
      ),
      undefined,
    );

    // Contact loss leaves missing steps unconfirmed while preserving completed prefixes.
    for (const outcome of ["unknown", "unknown_outcome"]) {
      assert.equal(failure(call("macuse_act", twoArgs, { outcome })), "unknown");
      const step = detailOf(call("macuse_act", twoArgs, { steps: [{ status: outcome }] }));
      assert.equal(step.reason, "unknown");
      assert.equal(step.items[0]?.status, "unconfirmed");
    }
    for (const detail of [
      detailOf(call("macuse_act", twoArgs, { outcome: "unknown", steps: [] })),
      detailOf({ ...call("macuse_act", twoArgs), status: "interrupted" }),
    ]) {
      assert.deepEqual(
        detail.items.map(({ status }) => status),
        ["unconfirmed", "unconfirmed"],
      );
    }
    const prefix = { completedCount: 1, steps: [{ status: "ok" }] };
    for (const detail of [
      detailOf(call("macuse_act", threeArgs, { ...prefix, error: { code: "unknown_outcome" } })),
      detailOf({ ...call("macuse_act", threeArgs, prefix), status: "interrupted" }),
    ]) {
      assert.deepEqual(
        detail.items.map(({ status }) => status),
        ["done", "unconfirmed", "unconfirmed"],
      );
    }

    // Truncated action args and macuse_reset error suppression.
    const cutSettled = {
      name: "macuse_act",
      session,
      status: /** @type {const} */ ("done"),
      args: { kind: /** @type {const} */ ("cut"), text: '{"actions":[{"type":"click","ref":' },
      toolCall: "tc-script/c1",
      depth: 1,
      subject: null,
    };
    assert.equal(shouldUsePlainHeadline(cutSettled), false);
    assert.deepEqual(labelParts(cutSettled), { kind: "macuse_act", object: "", count: 0 });
    assert.equal(detailOf(cutSettled).truncatedActions, true);
    assert.equal(detailOf(cutSettled).facts, "Action details truncated");
    assert.deepEqual(detailOf(cutSettled).items, []);
    const cutFailed = { ...cutSettled, status: /** @type {const} */ ("error") };
    assert.equal(shouldUsePlainHeadline(cutFailed), true);
    assert.equal(plainHeadline("", "macuse_act", 0), "Run Mac actions");
    assert.equal(detailOf(cutFailed).reason, "failed");

    assert.equal(detailOf(call("macuse_reset", {}, {})).facts, "Cleared saved references");
    assert.notEqual(
      detailOf(call("macuse_reset", {}, { isError: true, error: { code: "unavailable" } })).facts,
      "Cleared saved references",
    );
  },
);
