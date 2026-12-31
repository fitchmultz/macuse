import assert from "node:assert/strict";
import nodeTest from "node:test";
import { runInNewContext } from "node:vm";
import { isObject } from "../../lib/guards.mjs";
import { NativeRpcError } from "../../lib/native-client.mjs";
import {
  actionDefaults,
  assertStructured,
  fixture,
  press,
  pressRequest,
} from "./macuse-session.test-support.mjs";

nodeTest(
  "primary tools dispatch structured requests and normalize single or batch actions",
  async () => {
    const { session, calls } = fixture({ snapshotId: "s", steps: [{ status: "ok" }] });
    const batch = [press, { type: "window_focus" }];
    for (const [tool, input] of /** @type {const} */ ([
      ["macuse_list", {}],
      ["macuse_observe", { windowId: 7 }],
      ["macuse_act", { ...pressRequest, allowMutating: true, safetyNote: "  Press once.  " }],
      ["macuse_act", { snapshotId: "s", actions: batch, allowFocus: true }],
      ["macuse_wait", { condition: { kind: "window_present" } }],
      ["macuse_reset", { restart: true }],
    ])) {
      const result = await session.callTool(tool, input);
      assert.equal(result.isError, false, JSON.stringify(result.content));
      assert.equal(result.details.macuse["tool"], tool);
      assert.equal(assertStructured(result).error, null);
    }
    assert.deepEqual(
      calls.map((c) => c.method),
      ["list", "observe", "act", "act", "wait", "reset"],
    );
    assert.deepEqual(calls[2]?.params, {
      ...actionDefaults,
      snapshotId: "s",
      allowMutating: true,
      safetyNote: "Press once.",
      actions: [press],
    });
    assert.deepEqual(calls[3]?.params["actions"], batch);
    assert.equal(calls[3].params["allowFocus"], true);
    assert.deepEqual(calls[5]?.params, { restart: true });
  },
);

nodeTest(
  "invalid envelopes, mistyped options, and malformed steps refuse the batch before dispatch",
  async () => {
    const { session, calls } = fixture({});
    for (const input of [
      null,
      [],
      { ...pressRequest, allowMutating: 1 },
      { ...pressRequest, safetyNote: false },
      { snapshotId: "s", actions: [press, { type: "unknown" }] },
      { ...pressRequest, screenshotAfter: true, maxImageDimension: 0 },
      { ...pressRequest, actions: [press] },
      {},
    ]) {
      const result = await session.callTool("macuse_act", input);
      assert.equal(result.isError, true);
      const structured = assertStructured(result);
      assert.equal(structured.dispatched, false);
      assert.equal(structured.outcome, "not_dispatched");
      assert.equal(structured.completedCount, 0);
      assert.deepEqual(structured.steps, []);
      assert.match(structured.error?.message ?? "", /\S/u);
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("act validates settleMs bounds and retains helper settle evidence", async () => {
  const settle = { reason: "deadline", elapsedMs: 10000 };
  const { session, calls } = fixture({ settle });
  for (const settleMs of [-1, Number.MAX_SAFE_INTEGER + 1, 1.5, "50", null, true]) {
    const invalid = await session.callTool("macuse_act", { ...pressRequest, settleMs });
    assert.equal(invalid.details.macuse["outcome"], "not_dispatched");
  }
  assert.equal(calls.length, 0);
  for (const settleMs of [0, 30_001, Number.MAX_SAFE_INTEGER]) {
    const result = await session.callTool("macuse_act", {
      ...pressRequest,
      settleMs,
      observeAfter: true,
    });
    assert.equal(result.isError, false);
    assert.equal(calls.at(-1)?.params["settleMs"], settleMs);
    assert.deepEqual(result.details.macuse["settle"], settle);
  }
  const settleOnly = await session.callTool("macuse_act", {
    windowId: 7,
    ...pressRequest,
    settleMs: 150,
  });
  assert.equal(settleOnly.isError, false);
  assert.equal(calls.at(-1)?.params["settleMs"], 150);
  assert.equal(calls.at(-1)?.params["observeAfter"], undefined);
  assert.deepEqual(settleOnly.details.macuse["settle"], settle);
});

nodeTest(
  "recording tools validate inputs, route to helper, and format status summaries",
  async () => {
    const { session, calls } = fixture({});
    for (const input of [
      { allowRecording: 1 },
      { safetyNote: false },
      ...[0, 9_223_372_037, 1.5, "1"].map((maxDurationSec) => ({ maxDurationSec })),
    ]) {
      const result = await session.callTool("macuse_record_start", input);
      assert.equal(result.isError, true);
      assert.equal(result.details.macuse["dispatched"], false);
    }
    assert.deepEqual(calls, []);
    const long = { maxDurationSec: 30 * 24 * 60 * 60 };
    assert.equal((await session.callTool("macuse_record_start")).isError, false);
    assert.equal((await session.callTool("macuse_record_start", long)).isError, false);
    assert.deepEqual(calls, [
      { method: "record_start", params: {} },
      { method: "record_start", params: long },
    ]);

    const safetyNote = "Record the fixture workflow until I finish.";
    const started = fixture({ active: true, sessionId: "recording", maxDurationSec: 1800 });
    const start = await started.session.callTool("macuse_record_start", {
      allowRecording: true,
      safetyNote,
    });
    assert.equal(assertStructured(start)["sessionId"], "recording");
    assert.deepEqual(start.content[0], {
      type: "text",
      text: "Workflow recording started (up to 1800 seconds).",
    });
    assert.deepEqual(started.calls, [
      { method: "record_start", params: { allowRecording: true, safetyNote } },
    ]);

    const stopped = fixture({
      active: false,
      sessionId: "recording",
      stepsPath: "/private/steps.json",
      stepCount: 2,
      redactedCount: 1,
      stepsPreview: [{ kind: "redacted_input", reason: "secure_field" }],
      previewTruncated: true,
    });
    for (const name of ["macuse_record_status", "macuse_record_stop"]) {
      const result = await stopped.session.callTool(name);
      assert.equal(result.isError, false);
      assert.equal(assertStructured(result)["stepsPath"], "/private/steps.json");
      assert.equal(result.details.macuse["previewTruncated"], true);
      assert.match(JSON.stringify(result.content), /steps 2, redacted inputs 1/u);
    }
    assert.deepEqual(stopped.calls, [
      { method: "record_status", params: {} },
      { method: "record_stop", params: {} },
    ]);

    for (const [reply, summary] of [
      [{ active: false }, "No workflow recording in this helper session."],
      [{ active: true, sessionId: "r1", stepCount: 1 }, "Workflow recording active."],
      [{ active: false, sessionId: "r1", redactedCount: 1 }, "Workflow recording stopped."],
    ]) {
      assert.deepEqual((await fixture(reply).session.callTool("macuse_record_status")).content[0], {
        type: "text",
        text: summary,
      });
    }
  },
);

nodeTest(
  "partial, transport, and pre-dispatch failures preserve evidence without replay",
  async () => {
    const steps = [{ status: "ok" }, { status: "failed", dispatched: true, outcome: "unknown" }];
    const batch = fixture({ steps, completedCount: 1 });
    const partial = assertStructured(
      await batch.session.callTool("macuse_act", { snapshotId: "s", actions: [press, press] }),
    );
    assert.equal(partial.isError, true);
    assert.deepEqual(partial.steps, steps);
    assert.equal(partial.dispatched, true);
    assert.equal(partial.outcome, "unknown");
    assert.equal(partial.completedCount, 1);
    assert.equal(partial.totalCount, 2);
    assert.equal(batch.calls.length, 1);

    const lost = fixture(
      new NativeRpcError("unknown_outcome", "Lost reply after timeout", {
        dispatched: true,
        outcome: "unknown",
      }),
    );
    const lostResult = await lost.session.callTool("macuse_act", pressRequest);
    const lostReply = assertStructured(lostResult);
    assert.deepEqual(lostReply.error, {
      code: "unknown_outcome",
      message: "Lost reply after timeout",
    });
    assert.equal(lostReply.dispatched, true);
    assert.equal(lostReply.outcome, "unknown");
    assert.deepEqual(lostReply.steps, []);
    assert.equal(lostReply.completedCount, null);
    assert.equal(lostReply.totalCount, 1);
    assert.match(JSON.stringify(lostResult.content), /unknown_outcome/u);
    assert.equal(lost.calls.length, 1);

    for (const [code, message, input] of /** @type {const} */ ([
      ["stale_snapshot", "Unknown snapshotId.", pressRequest],
      [
        "target_changed",
        "Diff window, process or menu bar changed.",
        {
          windowId: 7,
          snapshotId: "snap-a",
          action: { type: "sleep", ms: 1 },
          observeOptions: { diffFromSnapshotId: "snap-b" },
        },
      ],
    ])) {
      const preDispatch = await fixture(new NativeRpcError(code, message)).session.callTool(
        "macuse_act",
        input,
      );
      assert.equal(preDispatch.isError, true);
      assert.deepEqual(preDispatch.details.macuse["error"], { code, message });
      assert.equal(preDispatch.details.macuse["dispatched"], false);
      assert.equal(preDispatch.details.macuse["outcome"], "not_dispatched");
      assert.equal(
        preDispatch.content.some(
          (p) => p.type === "text" && p.text.includes("Never automatically replay"),
        ),
        false,
      );
    }

    const waited = await fixture({
      matched: true,
      elapsedMs: 12,
      isError: true,
      error: { code: "permission_denied", message: "Screen Recording is not granted." },
      observation: { window: { windowId: 7 } },
    }).session.callTool("macuse_wait", {
      windowId: 7,
      condition: { kind: "window_present" },
      screenshot: true,
    });
    assert.equal(waited.isError, true);
    assert.equal(waited.details.macuse["matched"], true);
    assert.deepEqual(waited.details.macuse["error"], {
      code: "permission_denied",
      message: "Screen Recording is not granted.",
    });
  },
);

nodeTest(
  "RPC errors normalize dispatch evidence, valid JSON details, and empty codes",
  async () => {
    const contradictory = assertStructured(
      await fixture(
        new NativeRpcError("action_failed", "The reply was lost.", {
          outcome: "not_dispatched",
          dispatched: true,
          completedCount: 1,
          invalid: 1n,
          date: new Date(),
        }),
      ).session.callTool("macuse_act", pressRequest),
    );
    assert.deepEqual(contradictory.error, {
      code: "action_failed",
      message: "The reply was lost.",
    });
    assert.equal(contradictory.outcome, "unknown");
    assert.equal(contradictory.dispatched, true);
    assert.equal(contradictory.completedCount, 1);
    assert.equal(contradictory["invalid"], undefined);
    assert.equal(contradictory["date"], undefined);

    const uncertain = assertStructured(
      await fixture(
        new NativeRpcError("action_failed", "No completion evidence.", { outcome: "unknown" }),
      ).session.callTool("macuse_act", pressRequest),
    );
    assert.equal(uncertain.outcome, "unknown");
    assert.equal(uncertain.dispatched, null);

    for (const { error, code, details } of [
      { error: new NativeRpcError("", "Empty code.") },
      {
        error: new NativeRpcError("timeout", "Timed out.", false),
        code: "timeout",
        details: false,
      },
      {
        error: new NativeRpcError("timeout", "Timed out.", [1, null]),
        code: "timeout",
        details: [1, null],
      },
      { error: new NativeRpcError("timeout", "Timed out.", 1n), code: "timeout" },
      { error: new Error("The transport broke.") },
    ]) {
      const result = assertStructured(
        await fixture(error).session.callTool("macuse_act", pressRequest),
      );
      assert.equal(result.error?.message, error.message);
      assert.equal(result.error["code"], code);
      assert.deepEqual(result["errorDetails"], details);
      assert.equal(result.outcome, code === undefined ? "unknown" : "not_dispatched");
    }
  },
);

nodeTest(
  "helper replies enforce acyclic JSON, filter steps, validate counts, and fall back on empty errors",
  async () => {
    /** @type {unknown[]} */
    const payload = [];
    const cycle = { payload };
    payload.push(cycle);
    for (const reply of [cycle, { payload: new Map() }, { payload: new Date() }]) {
      const result = assertStructured(await fixture(reply).session.callTool("macuse_list"));
      assert.equal(result.error?.message, "Macuse Helper returned an invalid result.");
      assert.equal(result.outcome, "unknown");
    }
    const shared = { value: true };
    const plainFromAnotherRealm = /** @type {unknown} */ (runInNewContext("({ ready: true })"));
    assert.equal(
      (
        await fixture({ payload: [shared, shared, plainFromAnotherRealm] }).session.callTool(
          "macuse_list",
        )
      ).isError,
      false,
    );

    const step = { status: "ok", evidence: { rowCount: 1 } };
    const filtered = assertStructured(
      await fixture({ steps: [step, "ignored", null, []] }).session.callTool(
        "macuse_act",
        pressRequest,
      ),
    );
    assert.deepEqual(filtered.steps, [step]);

    for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const result = assertStructured(
        await fixture({ totalCount: count, completedCount: count }).session.callTool(
          "macuse_act",
          pressRequest,
        ),
      );
      assert.equal(result.totalCount, 1);
      assert.equal(result.completedCount, null);
    }

    for (const [reply, message] of [
      [
        {
          error: { message: "" },
          steps: [{ status: "failed", error: { message: "Step failed." } }],
        },
        "Step failed.",
      ],
      [{ error: { message: "" }, summary: "Action failed." }, "Action failed."],
      [{ error: { message: "" }, summary: "" }, "Macuse Helper reported a failure."],
      [{ summary: "" }, "Macuse Helper reported a failure."],
    ]) {
      assert.ok(isObject(reply));
      assert.equal(
        assertStructured(
          await fixture({ ...reply, isError: true }).session.callTool("macuse_act", pressRequest),
        ).error?.message,
        message,
      );
    }
  },
);
