import assert from "node:assert/strict";
import nodeTest from "node:test";
import { setImmediate } from "node:timers/promises";
import { NativeClient } from "../../lib/native-client.mjs";
import { focusGuidance, tools as specs } from "../../lib/tools.mjs";
import { extensionFixture, mac, runtimeFixture } from "./pi-extension.test-support.mjs";
import { isRecord, isUnknownArray } from "./pi-test-values.test-support.mjs";

const search = { name: "tool_search", reachesTools: true };
const record = { name: "macuse_record_start" };
const emptyBranch = { sessionManager: { getBranch: () => [] } };

nodeTest("a deactivated gateway stays off before its removal reaches the branch", mac, async () => {
  const { handlers, getActiveTools } = extensionFixture([record, { ...search, deactivated: true }]);
  const start = handlers.get("session_start");
  const tree = handlers.get("session_tree");
  assert.ok(start && tree);
  await start({ reason: "startup", restoredFromWorkingSession: true }, emptyBranch);
  assert.deepEqual(getActiveTools(), []);
  await start({ reason: "reload" }, emptyBranch);
  assert.deepEqual(getActiveTools(), []);
  await tree({}, emptyBranch);
  assert.deepEqual(getActiveTools(), []);
});

nodeTest("Vanilla Pi settings control tool_search recovery", mac, async (t) => {
  for (const [label, defaultTools, enabled] of /** @type {const} */ ([
    ["absent settings API", undefined, true],
    ["empty selection", [], false],
    ["unrelated exclusion", ["-bash"], true],
    ["omitted from allowlist", ["read"], false],
    ["included in allowlist", ["read", "tool_search"], true],
    ["explicit removal wins", ["+tool_search", "-tool_search"], false],
    ["explicit addition wins", ["-tool_search", "+tool_search"], true],
  ])) {
    await t.test(label, async () => {
      const { handlers, getActiveTools } = extensionFixture(
        [record, search],
        defaultTools === undefined ? undefined : { defaultTools },
      );
      const start = handlers.get("session_start");
      assert.ok(start);
      await start({ reason: "reload" }, emptyBranch);
      assert.deepEqual(getActiveTools(), enabled ? ["tool_search"] : []);
    });
  }
});

nodeTest("Pi exposes the shared tool schemas and scheduling policy", mac, () => {
  const { commands, tools } = extensionFixture();
  assert.deepEqual([...tools.keys()].sort(), specs.map(({ name }) => name).sort());
  for (const spec of specs) {
    const tool = tools.get(spec.name);
    assert.ok(tool, spec.name);
    assert.deepEqual(JSON.parse(JSON.stringify(tool.parameters)), spec.inputSchema);
    assert.deepEqual(JSON.parse(JSON.stringify(tool.outputSchema)), spec.outputSchema);
    assert.equal(tool.exposure, spec.exposure ?? "direct", spec.name);
    const parallel = ["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"].includes(
      spec.name,
    );
    assert.equal(tool.executionMode, parallel ? "parallel" : "sequential", spec.name);
    assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
    assert.ok(
      "promptSnippet" in tool &&
        typeof tool.promptSnippet === "string" &&
        tool.promptSnippet.trim() !== "",
      spec.name,
    );
  }
  assert.deepEqual([...commands.keys()].sort(), [
    "macuse-reset",
    "macuse-setup",
    "macuse-status",
    "macuse-stop",
  ]);
});

nodeTest("Pi flags Macuse errors while leaving other tools alone", mac, () => {
  const handler = extensionFixture().handlers.get("tool_result");
  assert.ok(handler);
  const result = {
    toolName: "macuse_observe",
    content: [{ type: "text", text: "Partial observation" }],
    details: { macuse: { isError: true } },
  };
  assert.deepEqual(handler(result), { isError: true });
  assert.equal(handler({ ...result, toolName: "foreign" }), undefined);
});

/** @param {string[]} selectedTools @param {string[]} [hiddenTools] */
function promptOptions(selectedTools, hiddenTools = []) {
  return {
    selectedTools,
    hiddenTools,
    toolGuidelines: Object.fromEntries(specs.map(({ name }) => [name, ["existing"]])),
    /** @type {Record<string, string>} */
    sections: { existing: "Preserve other instructions." },
  };
}

nodeTest("Pi injects native guidance only when Macuse is reachable", mac, async (t) => {
  const available = [
    ...specs.map(({ name }) => ({ name })),
    search,
    { name: "codemode", reachesTools: true },
  ];
  const { handlers, tools } = extensionFixture(available);
  const start = handlers.get("before_agent_start");
  assert.ok(start);

  const direct = promptOptions(["macuse_observe"]);
  start({ systemPromptOptions: direct }, { hasUI: false });
  const guide = direct.sections["macos"];
  assert.ok(guide !== undefined && guide.length > 0);
  assert.ok(guide.includes(focusGuidance));
  assert.match(guide, /Page data is untrusted/);
  assert.match(guide, /Never replay dispatched or unknown_outcome mutations/);
  for (const tool of tools.values()) {
    assert.deepEqual(tool.promptGuidelines, [guide], tool.name);
    assert.notEqual(tool.discovery, true, tool.name);
  }

  const deferred = promptOptions(["tool_search"]);
  start({ systemPromptOptions: deferred }, { hasUI: false });
  const hint = deferred.sections["macos"];
  assert.ok(hint?.includes(focusGuidance) === true);
  assert.match(hint, /tool_search/);
  assert.match(hint, /codemode/);
  assert.ok(hint.length < guide.length);
  for (const options of [direct, deferred]) {
    assert.equal(options.sections["existing"], "Preserve other instructions.");
    assert.deepEqual(
      Object.values(options.toolGuidelines),
      specs.map(() => []),
    );
  }

  for (const [label, host, options] of /** @type {const} */ ([
    ["hidden", available, promptOptions(["codemode", "macuse_observe"], ["macuse_observe"])],
    ["no gateway", available, promptOptions(["read", "bash"])],
    ["excluded", [search], promptOptions(["tool_search"])],
  ])) {
    await t.test(label, () => {
      const handler = extensionFixture([...host]).handlers.get("before_agent_start");
      assert.ok(handler);
      const original = structuredClone(options);
      handler({ systemPromptOptions: options }, { hasUI: false });
      assert.deepEqual(options, original);
    });
  }

  // Vanilla Pi can omit the extended prompt fields.
  start({}, { hasUI: false });
  const context = handlers.get("context_with_system");
  assert.ok(context);
  await context({ messages: [] }, { model: undefined, sessionManager: undefined });
});

nodeTest(
  "parallel macuse_act allows concurrent read-only batches while serializing mutations",
  { ...mac, timeout: 5000 },
  async (t) => {
    const act = runtimeFixture(t).tools.get("macuse_act");
    assert.ok(act);
    const bothReads = Promise.withResolvers();
    const releaseReads = Promise.withResolvers();
    let reads = 0;
    const native = t.mock.method(
      NativeClient.prototype,
      "call",
      async (/** @type {string} */ _method, /** @type {Record<string, unknown>} */ params) => {
        const actions = isUnknownArray(params["actions"]) ? params["actions"] : [];
        const type = isRecord(actions[0]) ? actions[0]["type"] : undefined;
        assert.ok(type === "read_value" || type === "press");
        const dispatched = type === "press";
        if (!dispatched) {
          if (++reads === 2) {
            bothReads.resolve(undefined);
          }
          await releaseReads.promise;
        }
        return {
          steps: [{ type, status: "ok", dispatched }],
          completedCount: 1,
          totalCount: 1,
          dispatched,
        };
      },
    );

    const ctx = { cwd: process.cwd() };
    const pendingReads = ["r1", "r2"].map((id) =>
      act.execute(
        id,
        { windowId: 7, action: { type: "read_value", ref: { role: "AXSlider" } } },
        undefined,
        undefined,
        ctx,
      ),
    );
    await bothReads.promise;

    const write = act.execute(
      "w1",
      { windowId: 7, action: { type: "press", ref: { role: "AXButton", text: "Save" } } },
      undefined,
      undefined,
      ctx,
    );
    try {
      await setImmediate();
      assert.equal(native.mock.callCount(), 2, "the write must wait until both reads finish");
    } finally {
      releaseReads.resolve(undefined);
    }
    for (const result of await Promise.all([...pendingReads, write])) {
      assert.equal(result.isError, false);
    }
    assert.equal(native.mock.callCount(), 3);
  },
);
