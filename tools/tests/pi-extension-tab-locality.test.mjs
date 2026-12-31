import assert from "node:assert/strict";
import nodeTest from "node:test";
import { createRuntimeTargets } from "../../lib/host-locality.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { mac, mockSessionResult, runtimeFixture } from "./pi-extension.test-support.mjs";
import { isRecord, pick } from "./pi-test-values.test-support.mjs";

nodeTest(
  "filtered macuse_list preserves valid tabs live and across Pi branch replay",
  mac,
  async (t) => {
    const f = runtimeFixture(t, "mac-filter-host");
    const list = f.tools.get("macuse_list");
    const observe = f.tools.get("macuse_observe");
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(list && observe && act && sessionStart);

    const priorBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: { macuse: { hostId: "mac-filter-host", runtimeId: "old-runtime" } },
        },
      },
    ];
    await sessionStart(
      { type: "session_start", reason: "resume" },
      { sessionManager: { getBranch: () => priorBranch } },
    );

    const safariTabs = [{ index: 1 }, { index: 2 }];
    const chromiumTabs = [
      { index: 1, tabId: "t0" },
      { index: 2, tabId: "t1" },
    ];
    let unfilteredSubset = false;
    t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        assert.ok(isRecord(input));
        if (tool === "macuse_list") {
          const count = unfilteredSubset || typeof input["query"] === "string" ? 1 : 2;
          return mockSessionResult(tool, {
            windows: [
              {
                windowId: 7,
                pid: 100,
                browser: { tabs: safariTabs.slice(0, count), truncated: false },
              },
              {
                windowId: 8,
                pid: 200,
                browser: { tabs: chromiumTabs.slice(0, count), truncated: false },
              },
            ],
          });
        }
        if (tool === "macuse_observe") {
          return mockSessionResult(tool, { window: { windowId: input["windowId"] } });
        }
        return mockSessionResult(tool, {
          windowId: input["windowId"],
          tabIndex: input["tabIndex"],
          tabId: input["tabId"],
          steps: [{ type: pick(input, "action", "type"), status: "ok" }],
        });
      },
    );

    const ctx = { cwd: process.cwd() };
    /** @type {Record<string, unknown>[]} */
    const recordedDetails = [];
    /** @type {Record<string, unknown>[]} */
    const recordedLocality = [];
    /** @param {string} id @param {string} name @param {Record<string, unknown>} args */
    const run = async (id, name, args) => {
      const tool = f.tools.get(name);
      assert.ok(tool);
      const result = await tool.execute(id, args, undefined, undefined, ctx);
      assert.equal(result.isError, false, `${name}:${id}`);
      const marker = f.entries.pop();
      assert.ok(marker && isRecord(marker.data));
      recordedLocality.push(marker.data);
      recordedDetails.push(result.details.macuse);
      return result;
    };

    const targets = [
      { windowId: 7, tabIndex: 1 },
      { windowId: 7, tabIndex: 2 },
      { windowId: 8, tabId: "t1" },
    ];
    await run("list-full", "macuse_list", { includeBrowserTabs: true });
    for (const windowId of [7, 8]) {
      await run(`obs-${windowId}`, "macuse_observe", { windowId });
    }
    for (const target of targets) {
      await run(JSON.stringify(target), "macuse_act", { ...target, action: { type: "page_read" } });
    }
    const filteredResult = await run("list-filtered", "macuse_list", {
      includeBrowserTabs: true,
      query: "example",
    });
    assert.equal(filteredResult.details.macuse["filtered"], true);
    assert.equal(recordedLocality.at(-1)?.["filtered"], true);

    const click = { type: "page_click", target: { ref: "p1" } };
    // Valid tabs survive live filtered macuse_list.
    for (const target of targets) {
      const res = await act.execute(
        `live-${JSON.stringify(target)}`,
        { ...target, action: click },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.isError, false, `live:${JSON.stringify(target)}`);
    }

    // Replaying persisted toolResult details or compact macuse.locality markers without request args preserves valid tabs.
    for (const [label, records] of /** @type {const} */ ([
      ["details", recordedDetails],
      ["locality", recordedLocality],
    ])) {
      const tracker = createRuntimeTargets("restarted");
      for (const record of records) {
        tracker.recordResult(record);
      }
      for (const target of targets) {
        assert.ok(
          "args" in tracker.checkCall("macuse_act", { ...target, action: click }),
          `${label}:${JSON.stringify(target)}`,
        );
      }
    }

    // An unfiltered list with truncated:false still reconciles missing tabs on replay.
    unfilteredSubset = true;
    await run("list-unfiltered", "macuse_list", { includeBrowserTabs: true });
    for (const records of [recordedDetails, recordedLocality]) {
      const tracker = createRuntimeTargets("restarted");
      for (const record of records) {
        tracker.recordResult(record);
      }
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: click }),
      );
      assert.ok(
        "code" in tracker.checkCall("macuse_act", { windowId: 8, tabId: "t1", action: click }),
      );
    }
  },
);

nodeTest(
  "failed non-dispatched close steps preserve open tabs on branch replay while unknown_outcome invalidates them",
  mac,
  async (t) => {
    const f = runtimeFixture(t, "mac-close-replay");
    const act = f.tools.get("macuse_act");
    const sessionStart = f.handlers.get("session_start");
    assert.ok(act && sessionStart);

    /** @type {unknown[]} */
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "prior-runtime",
          toolName: "macuse_observe",
          isError: false,
          details: { macuse: { hostId: "mac-close-replay", runtimeId: "old-runtime" } },
        },
      },
    ];
    const branchCtx = { sessionManager: { getBranch: () => branch } };
    await sessionStart({ type: "session_start", reason: "resume" }, branchCtx);

    /** @type {"protected" | "unknown_outcome"} */
    let closeMode = "protected";
    t.mock.method(
      MacuseSession.prototype,
      "callTool",
      async (/** @type {string} */ tool, /** @type {unknown} */ input) => {
        if (tool === "macuse_list") {
          return mockSessionResult(tool, {
            browsers: [{ browserId: "b1", tabs: [{ tabId: "t1" }] }],
            windows: [
              { windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } },
            ],
          });
        }
        if (tool === "macuse_observe") {
          return mockSessionResult(tool, { window: { windowId: 7, pid: 100 } });
        }
        assert.ok(isRecord(input));
        const step = isRecord(input["action"]) ? input["action"] : undefined;
        const stepType = typeof step?.["type"] === "string" ? step["type"] : "page_read";
        const route =
          typeof input["windowId"] === "number"
            ? { windowId: input["windowId"], tabIndex: input["tabIndex"] }
            : { browserId: input["browserId"], tabId: input["tabId"] };
        if (stepType === "page_close" || stepType === "close_tab") {
          const isUnknown = closeMode === "unknown_outcome";
          const refused = stepType === "page_close" ? "selected_tab_protected" : "target_changed";
          return {
            ...mockSessionResult(tool, {
              ...route,
              isError: true,
              dispatched: isUnknown,
              steps: [
                {
                  type: stepType,
                  status: "error",
                  dispatched: isUnknown,
                  error: {
                    code: isUnknown ? "unknown_outcome" : refused,
                    message: "Private tab title must not enter locality marker",
                  },
                },
              ],
            }),
            isError: true,
          };
        }
        return mockSessionResult(tool, {
          ...route,
          steps: [{ type: stepType, status: "ok" }],
        });
      },
    );

    const ctx = { cwd: process.cwd() };
    /** @type {Record<string, unknown>[]} */
    const recordedLocality = [];
    /** @param {string} id @param {string} name @param {Record<string, unknown>} args */
    const execAndRecord = async (id, name, args) => {
      const tool = f.tools.get(name);
      assert.ok(tool);
      const res = await tool.execute(id, args, undefined, undefined, ctx);
      const marker = f.entries.pop();
      assert.ok(marker !== undefined && isRecord(marker.data));
      recordedLocality.push(marker.data);
      return { res, marker };
    };

    await execAndRecord("list-1", "macuse_list", { includeBrowserTabs: true });
    await execAndRecord("obs-7", "macuse_observe", { windowId: 7 });
    await execAndRecord("read-linked", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_read" },
    });
    await execAndRecord("read-safari", "macuse_act", {
      windowId: 7,
      tabIndex: 1,
      action: { type: "page_read" },
    });

    const failedLinked = await execAndRecord("close-linked-fail", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_close" },
    });
    const failedSafari = await execAndRecord("close-safari-fail", "macuse_act", {
      windowId: 7,
      tabIndex: 1,
      action: { type: "close_tab" },
    });
    for (const [marker, code] of /** @type {const} */ ([
      [failedLinked.marker, "selected_tab_protected"],
      [failedSafari.marker, "target_changed"],
    ])) {
      const step = pick(marker.data, "steps", 0);
      assert.equal(pick(step, "dispatched"), false);
      assert.deepEqual(pick(step, "error"), { code });
      assert.doesNotMatch(JSON.stringify(marker.data), /Private tab title/u);
    }

    // Both tabs still accept live actions after non-dispatched close failures.
    const click = { type: "page_click", target: { ref: "r1" } };
    const liveLinked = await act.execute(
      "live-linked",
      { browserId: "b1", tabId: "t1", action: click },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(liveLinked.isError, false);
    const liveSafari = await act.execute(
      "live-safari",
      { windowId: 7, tabIndex: 1, action: click },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(liveSafari.isError, false);

    // Replaying compact locality markers preserves both still-open tabs after non-dispatched close failures.
    const replayedProtected = createRuntimeTargets("restarted");
    for (const record of recordedLocality) {
      replayedProtected.recordResult(record);
    }
    assert.ok(
      "args" in
        replayedProtected.checkCall("macuse_act", { browserId: "b1", tabId: "t1", action: click }),
    );
    assert.ok(
      "args" in
        replayedProtected.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );

    // A dispatched close with unknown outcome invalidates the tab on compact marker replay.
    closeMode = "unknown_outcome";
    const unknownClose = await execAndRecord("close-linked-unknown", "macuse_act", {
      browserId: "b1",
      tabId: "t1",
      action: { type: "page_close" },
    });
    assert.deepEqual(pick(unknownClose.marker.data, "steps", 0, "error"), {
      code: "unknown_outcome",
    });
    const replayedUnknown = createRuntimeTargets("restarted");
    for (const record of recordedLocality) {
      replayedUnknown.recordResult(record);
    }
    assert.equal(
      "code" in
        replayedUnknown.checkCall("macuse_act", { browserId: "b1", tabId: "t1", action: click }),
      true,
    );
    assert.ok(
      "args" in
        replayedUnknown.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );
  },
);
