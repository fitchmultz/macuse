import assert from "node:assert/strict";
import nodeTest from "node:test";
import { Type } from "typebox";
import { MACOS_DEFERRED_GUIDANCE, MACOS_GUIDANCE } from "../../lib/guidance.mjs";
import { primaryTools } from "../../lib/tools.mjs";
import {
  fauxToolCall,
  fixture,
  loadPi,
  mac,
  recordLoadout,
  scriptedFixture,
} from "./pi-lifecycle.test-support.mjs";

const { createToolSearchExtension } = await loadPi("extensions/tool-search/index.js");
/** @type {ReadonlySet<string>} */
const direct = new Set(primaryTools.map(({ name }) => name));
const resume = /** @type {const} */ ({ type: "session_start", reason: "resume" });

/** @param {Pick<Awaited<ReturnType<typeof fixture>>, "session">} f */
function deselectDirect(f) {
  f.session.setActiveToolsByName(
    f.session.getActiveToolNames().filter((name) => !direct.has(name)),
  );
}

/** @param {Record<string, string | null>} sections @param {string} key */
function assertFullGuidance(sections, key) {
  assert.match(sections[key] ?? "", /allowFocus: false/u);
  assert.deepEqual(
    Object.entries(sections)
      .filter(([, section]) => section?.includes(MACOS_GUIDANCE) === true)
      .map(([name]) => name),
    [key],
  );
}

nodeTest(
  "a run with active Macuse sends descriptions and one dedicated guidance section",
  mac,
  async (t) => {
    const f = await scriptedFixture(t, [undefined]);
    await f.session.prompt("Use Macuse in this run");
    const [request] = f.requests;
    assert.ok(request?.tools.includes("macuse_observe") === true);
    assert.match(
      request.sections["tools"] ?? "",
      /macuse_act: [^\n]*signed-in tabs in the background by default/u,
    );
    assert.match(request.sections["tools"] ?? "", /macuse_wait: [^\n]*OCR/u);
    assertFullGuidance(request.sections, "macos");
  },
);

nodeTest(
  "activating a direct tool mid-run adds guidance once, then moves it to the dedicated section",
  mac,
  async (t) => {
    /** @type {import("@earendil-works/pi-coding-agent").ExtensionFactory} */
    const activate = (pi) => {
      pi.registerTool({
        name: "activate_macuse",
        label: "Activate Macuse",
        description: "Select Macuse Observe in Pi.",
        parameters: Type.Object({}),
        execute: async () => {
          pi.setActiveTools([...pi.getActiveTools(), "macuse_observe"]);
          return { content: [{ type: "text", text: "Selected Macuse Observe." }], details: {} };
        },
      });
    };
    const f = await scriptedFixture(
      t,
      [fauxToolCall("activate_macuse", {}), undefined, undefined],
      [activate],
    );
    deselectDirect(f);
    await f.session.prompt("Activate Macuse during the run");
    await f.session.prompt("Use the newly selected tool");
    const [before, activated, next] = f.requests;
    assert.ok(before && activated && next);
    assert.equal(before.tools.includes("macuse_observe"), false);
    assert.equal(before.sections["macos"], undefined);
    assert.ok(
      Object.values(before.sections).every((section) => section?.includes(MACOS_GUIDANCE) !== true),
    );
    assert.ok(activated.tools.includes("macuse_observe"));
    assert.equal(activated.sections["macos"], undefined);
    assertFullGuidance(activated.sections, "rules");
    assert.ok(next.tools.includes("macuse_observe"));
    assertFullGuidance(next.sections, "macos");
  },
);

nodeTest(
  "tool_search shows the deferred hint through the current run and full guidance in the next",
  mac,
  async (t) => {
    const recorder = "macuse_record_stop";
    const f = await scriptedFixture(
      t,
      [fauxToolCall("tool_search", { query: recorder, limit: 1 }), undefined, undefined],
      [createToolSearchExtension()],
    );
    deselectDirect(f);
    await f.session.prompt("Find the workflow recording stop tool without invoking it");
    await f.session.prompt("Continue with the loaded Macuse tool");
    const [before, discovered, next] = f.requests;
    assert.ok(before && discovered && next);
    assert.ok(before.tools.includes("tool_search"));
    assert.equal(before.tools.includes(recorder), false);
    assert.ok(discovered.tools.includes(recorder) && next.tools.includes(recorder));
    for (const request of [before, discovered]) {
      assert.ok(request.sections["macos"]?.includes(MACOS_DEFERRED_GUIDANCE) === true);
      assert.ok(
        Object.values(request.sections).every(
          (section) => section?.includes(MACOS_GUIDANCE) !== true,
        ),
      );
    }
    assertFullGuidance(next.sections, "macos");
  },
);

nodeTest(
  "Pi activates tool_search on an older branch but respects explicit deselection",
  mac,
  async (t) => {
    const f = await fixture(t);
    await recordLoadout(f, "Save a branch that predates tool discovery");
    const oldBranch = f.sessionManager.getLeafId();
    assert.ok(oldBranch !== null);
    const withSearch = {
      extensionFactories: [createToolSearchExtension()],
      sessionStartEvent: resume,
    };
    const added = await f.open(withSearch, f.sessionManager);
    assert.ok(added.session.getActiveToolNames().includes("tool_search"));
    await recordLoadout(added, "Save the tool_search selection");
    added.session.setActiveToolsByName(
      added.session.getActiveToolNames().filter((name) => name !== "tool_search"),
    );
    await recordLoadout(added, "Save the explicit tool_search removal");
    const restored = await f.open(withSearch, f.sessionManager);
    assert.equal(restored.session.getActiveToolNames().includes("tool_search"), false);
    await restored.session.navigateTree(oldBranch);
    assert.ok(restored.session.getActiveToolNames().includes("tool_search"));
  },
);

nodeTest("Pi recovers tool_search when startup restores a working session", mac, async (t) => {
  const sessionStartEvent = /** @type {const} */ ({
    type: "session_start",
    reason: "startup",
    restoredFromWorkingSession: true,
  });
  const f = await fixture(t, {
    extensionFactories: [createToolSearchExtension()],
    sessionStartEvent,
  });
  assert.ok(f.session.getActiveToolNames().includes("tool_search"));
  await f.session.reload();
  assert.ok(f.session.getActiveToolNames().includes("tool_search"));
});
