import assert from "node:assert/strict";
import nodeTest from "node:test";
import { createRuntimeTargets, targetMetadata } from "../../lib/host-locality.mjs";

nodeTest("omitted selector overrides cannot bypass window or tab verification", () => {
  const tracker = createRuntimeTargets("restarted");
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 42, pid: 100 }],
    browsers: [{ browserId: "profile", tabs: [{ tabId: "t1" }] }],
  });
  const actions = [
    { windowId: 42, action: { type: "click", x: 1, y: 2, windowId: undefined } },
    { windowId: 42, action: { type: "drag", from: { x: 1, y: 2 }, to: { x: 3, y: 4 } } },
    {
      browserId: "profile",
      tabId: "t1",
      action: { type: "page_click", target: { ref: "p1" }, tabId: undefined },
    },
  ];
  for (const args of actions) {
    const checked = tracker.checkCall("macuse_act", args);
    assert.equal("code" in checked && checked.code, "stale_snapshot", args.action.type);
  }
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 42, pid: 100 } });
  tracker.recordResult({
    tool: "macuse_act",
    browserId: "profile",
    tabId: "t1",
    steps: [{ type: "page_read", status: "ok" }],
  });
  for (const args of actions) {
    assert.ok("args" in tracker.checkCall("macuse_act", args), args.action.type);
  }
});

nodeTest(
  "recordPages preserves input < result < requested[index] < step precedence and ignores null route fields",
  () => {
    const tracker = createRuntimeTargets("restarted");
    const pageRead = { type: "page_read", status: "ok" };
    const pageClick = { type: "page_click", target: { ref: "p1" } };

    // Verify Safari tabs 1 and 2 in window 7.
    tracker.recordResult({
      tool: "macuse_list",
      windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }, { index: 2 }] } }],
    });
    tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
    for (const tabIndex of [1, 2]) {
      tracker.recordResult({
        tool: "macuse_act",
        windowId: 7,
        tabId: null,
        tabIndex,
        steps: [pageRead],
      });
    }
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: pageClick }),
    );
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: pageClick }),
    );

    // Per-step requested[index].tabIndex (2) must beat result.tabIndex (1), and result.tabId: null must not hide tabIndex.
    tracker.recordResult(
      {
        tool: "macuse_act",
        windowId: 7,
        tabId: null,
        tabIndex: 1,
        steps: [{ type: "page_close", status: "ok", tabIndex: null }],
      },
      { windowId: 7, actions: [{ type: "page_close", tabIndex: 2 }] },
    );
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: pageClick }),
    );
    assert.ok(
      "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: pageRead }),
    );

    // step route fields override requested[index], and null tabId on a browser result does not verify a bogus null tab.
    tracker.recordResult(
      {
        tool: "macuse_act",
        browserId: "profile",
        tabId: null,
        steps: [{ type: "page_open", status: "ok", tabId: "step-tab" }],
      },
      { browserId: "profile", actions: [{ type: "page_open", tabId: "req-tab" }] },
    );
    assert.ok(
      "args" in
        tracker.checkCall("macuse_act", {
          browserId: "profile",
          tabId: "step-tab",
          action: pageClick,
        }),
    );
    assert.ok(
      "code" in
        tracker.checkCall("macuse_act", {
          browserId: "profile",
          tabId: "req-tab",
          action: pageClick,
        }),
    );
  },
);

nodeTest(
  "partial browser inventory never infers a pin and revokes one when it finds another browser",
  () => {
    const chrome = { browserId: "chrome" };
    const brave = { browserId: "brave" };
    const open = { action: { type: "page_open", url: "https://example.org/" } };
    for (const request of [
      { query: "github" },
      { app: "Chrome", includeBrowserTabs: true },
      { pid: 4242, includeBrowserTabs: true },
    ]) {
      const result = { tool: "macuse_list", browsers: [chrome] };
      // Exercise both the live result and persisted target metadata without leaking a pin between them.
      for (const [inventory, input] of /** @type {const} */ ([
        [result, request],
        [{ ...result, ...targetMetadata(result, request) }, undefined],
      ])) {
        const tracker = createRuntimeTargets("restarted");
        tracker.recordResult(inventory, input);
        const checked = tracker.checkCall("macuse_act", open);
        assert.ok("args" in checked);
        assert.deepEqual(checked.args, open);
      }
    }

    const tracker = createRuntimeTargets("restarted");
    tracker.recordResult({ tool: "macuse_list", browsers: [chrome] });
    tracker.recordResult({ tool: "macuse_list", filtered: true, browsers: [] });
    const pinned = tracker.checkCall("macuse_act", open);
    assert.ok("args" in pinned);
    assert.deepEqual(pinned.args, { ...open, browserId: chrome.browserId });
    tracker.recordResult({ tool: "macuse_list", browsers: [brave] }, { app: "Brave" });
    const unpinned = tracker.checkCall("macuse_act", open);
    assert.ok("args" in unpinned);
    assert.deepEqual(unpinned.args, open);
  },
);

nodeTest("inventory reporting a new window owner revokes window and tab verification", () => {
  const tracker = createRuntimeTargets("restarted");
  const click = { type: "click", x: 10, y: 20 };
  const pageRead = { type: "page_read", status: "ok" };
  const pageClick = { type: "page_click", target: { ref: "p1" } };
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 42, pid: 100, browser: { tabs: [{ index: 1 }, { tabId: "t9" }] } }],
  });
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 42, pid: 100 } });
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabIndex: 1, steps: [pageRead] });
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabId: "t9", steps: [pageRead] });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 42, action: click }));
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageClick }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageClick }),
  );
  // A later list sees window 42 now owned by PID 200 (another app).
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 42, pid: 200, browser: { tabs: [{ index: 1 }, { tabId: "t9" }] } }],
  });
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 42, action: click }));
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageClick }),
  );
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageClick }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageRead }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageRead }),
  );
  // Re-observing window 42 and re-reading tabs under PID 200 restores mutations.
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 42, pid: 200 } });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 42, action: click }));
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabIndex: 1, steps: [pageRead] });
  tracker.recordResult({ tool: "macuse_act", windowId: 42, tabId: "t9", steps: [pageRead] });
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabIndex: 1, action: pageClick }),
  );
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 42, tabId: "t9", action: pageClick }),
  );
});

nodeTest("closing a Safari tab invalidates shifted indices only in its window", () => {
  const tracker = createRuntimeTargets("restarted");
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  assert.ok("code" in tracker.checkCall("macuse_act", { action: click }));
  for (const windowId of [7, 8]) {
    for (const tabIndex of [1, 2, 3]) {
      tracker.recordResult({ tool: "macuse_act", windowId, tabIndex, steps: [read] });
    }
  }
  tracker.recordResult({
    tool: "macuse_act",
    windowId: 7,
    tabIndex: 2,
    steps: [{ type: "page_close", status: "ok" }],
  });
  for (const action of [read, click]) {
    for (const windowId of [7, 8]) {
      for (const tabIndex of [1, 2, 3]) {
        const checked = tracker.checkCall("macuse_act", { windowId, tabIndex, action });
        assert.equal("args" in checked, windowId === 8 || tabIndex < 2);
      }
    }
  }
  assert.ok("code" in tracker.checkCall("macuse_observe", { windowId: 7 }));
  assert.ok(
    "args" in tracker.checkCall("macuse_act", { windowId: 7, action: { ...read, tabIndex: 1 } }),
  );
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { windowId: 7, action: { ...read, tabIndex: 2 } }),
  );
  tracker.recordResult({ tool: "macuse_list", windows: [{ windowId: 7 }, { windowId: 8 }] });
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, action: click }));
  const open = { type: "page_open", url: "https://example.org/" };
  assert.ok("args" in tracker.checkCall("macuse_act", { actions: [open, click] }));
  assert.ok(
    "code" in tracker.checkCall("macuse_act", { actions: [open, { ...click, windowId: 7 }] }),
  );
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 8 } });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 8, action: click }));
  const actions = [
    { type: "read_text", windowId: 7 },
    { type: "click", windowId: 8 },
  ];
  assert.ok("args" in tracker.checkCall("macuse_act", { actions }));
  assert.ok(
    "code" in
      tracker.checkCall("macuse_act", { actions: [...actions, { type: "click", windowId: 7 }] }),
  );
});

nodeTest("fresh window tab inventory drops unstable Safari indices and closed tabs", () => {
  const tracker = createRuntimeTargets("restarted");
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  const tabs = [{ index: 1 }, { index: 2 }, { tabId: "t1" }, { tabId: "t2" }];
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 7, pid: 100, browser: { tabs, truncated: false } }],
  });
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
  for (const target of [{ tabIndex: 1 }, { tabIndex: 2 }, { tabId: "t1" }, { tabId: "t2" }]) {
    tracker.recordResult({ tool: "macuse_act", windowId: 7, ...target, steps: [read] });
    assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, ...target, action: click }));
  }
  tracker.recordResult(
    {
      tool: "macuse_list",
      windows: [
        {
          windowId: 7,
          pid: 100,
          browser: { tabs: [{ index: 1 }, { tabId: "t1" }], truncated: false },
        },
      ],
    },
    { app: "Safari", includeBrowserTabs: true },
  );
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: read }));
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t1", action: click }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t2", action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t2", action: click }));
});

nodeTest("filtered or truncated browser inventory preserves valid tab targets", () => {
  const tracker = createRuntimeTargets("restarted");
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  const targets = [{ tabIndex: 1 }, { tabIndex: 2 }, { tabId: "t1" }];
  const assertTargetsValid = () => {
    for (const target of targets) {
      assert.ok(
        "args" in tracker.checkCall("macuse_act", { windowId: 7, ...target, action: click }),
        JSON.stringify(target),
      );
    }
  };
  tracker.recordResult({
    tool: "macuse_list",
    windows: [
      {
        windowId: 7,
        pid: 100,
        browser: { tabs: [{ index: 1 }, { index: 2 }, { tabId: "t1" }], truncated: false },
      },
    ],
  });
  tracker.recordResult({ tool: "macuse_observe", window: { windowId: 7, pid: 100 } });
  for (const target of targets) {
    tracker.recordResult({ tool: "macuse_act", windowId: 7, ...target, steps: [read] });
  }
  tracker.recordResult({ tool: "macuse_list", windows: [{ windowId: 7, pid: 100 }] });
  assertTargetsValid();
  tracker.recordResult(
    {
      tool: "macuse_list",
      windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } }],
    },
    { query: "example" },
  );
  assertTargetsValid();
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: true } }],
  });
  assertTargetsValid();
  tracker.recordResult({
    tool: "macuse_list",
    windows: [{ windowId: 7, pid: 100, browser: { tabs: [{ index: 1 }], truncated: false } }],
  });
  assert.ok("args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: read }));
  assert.ok("code" in tracker.checkCall("macuse_act", { windowId: 7, tabId: "t1", action: click }));
});

nodeTest("a possible close invalidates shifted Safari indices; a refused close does not", () => {
  const read = { type: "page_read", status: "ok" };
  const click = { type: "page_click", target: { ref: "p1" } };
  for (const [step, invalidates] of /** @type {const} */ ([
    [{ type: "page_close", status: "unknown", dispatched: true }, true],
    [{ type: "close_tab", status: "failed", dispatched: true }, true],
    [{ type: "page_close", status: "failed", dispatched: false }, false],
    [{ type: "close_tab", status: "refused", dispatched: false }, false],
  ])) {
    const tracker = createRuntimeTargets("restarted");
    for (const tabIndex of [1, 2, 3]) {
      tracker.recordResult({ tool: "macuse_act", windowId: 7, tabIndex, steps: [read] });
    }
    tracker.recordResult(
      { tool: "macuse_act", isError: true, steps: [step] },
      { windowId: 7, action: { type: step.type, tabIndex: 2 } },
    );
    assert.ok(
      "args" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 1, action: click }),
    );
    assert.equal(
      "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 2, action: read }),
      invalidates,
    );
    assert.equal(
      "code" in tracker.checkCall("macuse_act", { windowId: 7, tabIndex: 3, action: click }),
      invalidates,
    );
  }
});

nodeTest("successful page_open and page_read steps verify targets despite batch errors", () => {
  const tracker = createRuntimeTargets("restarted");
  tracker.recordResult({
    tool: "macuse_act",
    browserId: "profile",
    tabId: "new",
    isError: true,
    steps: [
      { type: "page_open", status: "ok" },
      { type: "page_click", status: "failed", dispatched: true },
    ],
  });
  assert.ok(
    "args" in
      tracker.checkCall("macuse_act", {
        browserId: "profile",
        tabId: "new",
        action: { type: "page_click", target: { ref: "p1" } },
      }),
  );
  tracker.recordResult({
    tool: "macuse_act",
    windowId: 7,
    tabIndex: 2,
    isError: true,
    steps: [
      { type: "page_read", status: "ok" },
      { type: "page_click", status: "failed", dispatched: true },
    ],
  });
  assert.ok(
    "args" in
      tracker.checkCall("macuse_act", {
        windowId: 7,
        tabIndex: 2,
        action: { type: "page_click", target: { ref: "p1" } },
      }),
  );
  const failed = createRuntimeTargets("restarted");
  failed.recordResult({
    tool: "macuse_act",
    windowId: 7,
    tabIndex: 2,
    isError: true,
    steps: [
      {
        type: "page_read",
        status: "failed",
        dispatched: true,
        error: { code: "action_failed", message: "boom" },
      },
      { type: "page_click", status: "failed", dispatched: true },
    ],
  });
  assert.ok(
    "code" in
      failed.checkCall("macuse_act", {
        windowId: 7,
        tabIndex: 2,
        action: { type: "page_click", target: { ref: "p1" } },
      }),
  );
});
