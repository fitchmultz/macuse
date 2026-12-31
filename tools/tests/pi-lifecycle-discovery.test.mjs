import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MACOS_GUIDANCE } from "../../lib/guidance.mjs";
import { isObject } from "../../lib/guards.mjs";
import { fauxToolCall, loadPi, mac, scriptedFixture } from "./pi-lifecycle.test-support.mjs";

const { createCodemodeExtension } = await loadPi("extensions/codemode/index.js");
const { createMcpExtension } = await loadPi("extensions/mcp/index.js");
const run = promisify(execFile);

/** @param {string} dir @param {string} results @param {string} prefix */
async function compileDiscovery(dir, results, prefix) {
  assert.doesNotMatch(results, /Warning: truncated output/u);
  const lines = results.split("\n").map((line) => line.trim());
  const types = new Set(lines.filter((line) => line.startsWith("type ")));
  const signatures = lines
    .filter((line) => line.startsWith(`tools.${prefix}macuse_`))
    .map((line) => line.slice(`tools.${prefix}`.length));
  const data = prefix === "" ? "" : ".structuredContent!";
  const file = join(dir, "discovery.mts");
  // Compile against the signatures the model actually receives, including the MCP round trip.
  await writeFile(
    file,
    `
    ${[...types].join("\n")}
    declare const tools: { ${signatures.join("\n")} };
    type Act = Parameters<typeof tools.macuse_act>[0];
    type Action = NonNullable<Act["action"]>;
    type Condition = Parameters<typeof tools.macuse_wait>[0]["condition"];
    const target = { app: "Fixture", windowTitle: "Staging" } satisfies Act;
    const within = { role: "AXRow", text: "Ada", matchMode: "exact" } as const;
    const ref = { role: "AXTextField", text: "Name", matchMode: "prefix", within } satisfies
      Extract<Action, { type: "read_text" }>["ref"];
    const where = [
      { column: "Owner", text: "Ada" }, { column: 1, text: "QA", matchMode: "contains" }
    ] satisfies Extract<Action, { type: "read_rows" }>["where"];
    const card = { ocr: "Job", sameRowAs: "QA", sameColumnAs: "Ready" } satisfies
      Extract<Action, { type: "click" }>["ref"];
    const painted = { kind: "ocr_present", text: "Job", sameRowAs: "QA", sameColumnAs: "Ready" } satisfies Condition;
    const missing = { ...painted, kind: "ocr_absent" } as const;
    const element = { kind: "element_present", role: "AXButton", within } satisfies Condition;
    tools.macuse_act({ ...target, action: { type: "click", ref: { ...ref, childRole: "AXSheet" } } });
    const act = (await tools.macuse_act({ ...target, ocrAfter: "text", observeOptions: { cropRef: ref }, actions: [
      { type: "drag", fromRef: card, toRef: ref },
      { type: "drag", fromRef: ref, toRef: card },
      { type: "read_text", ref, range: { location: 0, length: 3 } },
      { type: "read_text", ref, selectionOnly: true },
      { type: "find_text", ref, text: "Ada", start: 1, count: 2 },
      { type: "select_text", ref, text: "Ada", occurrence: "last" },
      { type: "replace_text", ref, oldText: "Ada", newText: "Eve", occurrence: "all" },
      { type: "read_value", ref },
      { type: "set_checked", ref: { role: "AXCheckBox" }, checked: true },
      { type: "read_rows", start: 0, count: 2, rowScope: "visible", columns: ["Name", 1], where },
      { type: "select_rows", rowRefs: ["r1", { index: 2, text: "Ada" }, { where }] },
      { type: "window_tile", position: "top_left", displayId: 2 },
      { type: "wait", condition: { kind: "anyOf", conditions: [missing, element] } },
    ] }))${data};
    const step = act.steps[0];
    step.text satisfies string | undefined;
    step.ranges?.[0] satisfies { location: number; length: number } | undefined;
    step.matchCount satisfies number | undefined;
    step.hasMore satisfies boolean | undefined;
    step.selectedRange?.location satisfies number | undefined;
    step.replacedCount satisfies number | undefined;
    step.value satisfies string | number | boolean | undefined;
    step.checked satisfies boolean | undefined;
    step.verified satisfies boolean | undefined;
    step.frame?.width satisfies number | undefined;
    step.displayId satisfies number | undefined;
    step.rowCount satisfies number | undefined;
    step.columns satisfies string[] | undefined;
    step.rows?.[0] satisfies { index: number; cells: string[]; selected?: boolean } | undefined;
    step.ocrMatch?.confidence satisfies number | undefined;
    step.fromOcrMatch?.center.x satisfies number | undefined;
    step.toOcrMatch?.frame.y satisfies number | undefined;
    step.observation?.ocrMatchCount satisfies number | undefined;
    step.matchedIndex satisfies number | undefined;
    step.timedOut satisfies boolean | undefined;
    const page = (await tools.macuse_act({ browserId: "profile", tabId: "175", actions: [
      { type: "page_fill", target: { role: "textbox", name: "Filter" }, value: "Active" },
      { type: "page_wait", text: "Ready" },
      { type: "page_eval", expression: "({ title: document.title })" },
    ] }))${data};
    ({ title: "Fixture" }) satisfies typeof page.steps[number]["result"];
    tools.macuse_list({ query: "Fixture", matchMode: "contains" });
    tools.macuse_wait({ ...target, condition: painted, ocr: "text", intervalMs: 100 });
    const observed = (await tools.macuse_observe({ ...target, cropRef: ref, ocr: "text" }))${data};
    const waited = (await tools.macuse_wait({
      scope: "clipboard", condition: { kind: "clipboard_changed", changeCount: observed.changeCount }
    }))${data};
    waited.matched satisfies boolean | undefined;
    waited.elapsedMs satisfies number | undefined;
    waited.observation?.changeCount satisfies number | undefined;
    waited.observation?.ocrMatch?.text satisfies string | undefined;
    const batch = (await tools.macuse_act({
      actions: [{ type: "wait", condition: { kind: "clipboard_changed", changeCount: step.changeCount } }]
    }))${data};
    batch.steps[0].observation?.changeCount satisfies number | undefined;
  `,
  );
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
  try {
    await run(process.execPath, [
      tsc,
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--lib",
      "es2024",
      file,
    ]);
  } catch (error) {
    const diagnostics =
      isObject(error) && typeof error["stdout"] === "string" ? error["stdout"] : "";
    throw new Error(`Model-facing definitions do not compile:\n${diagnostics}`, { cause: error });
  }
}

for (const transport of ["native", "MCP"]) {
  nodeTest(`codemode discovers usable Macuse definitions over ${transport}`, mac, async (t) => {
    const extensions = [createCodemodeExtension({ mode: "only", models: false })];
    const prefix = transport === "native" ? "" : "mcp__fixture__";
    if (transport === "MCP") {
      const source = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));
      extensions.push(
        createMcpExtension({
          loadConfig: () => ({
            servers: [
              { name: "fixture", source, config: { command: process.execPath, args: [source] } },
            ],
            errors: [],
          }),
        }),
      );
    }
    const f = await scriptedFixture(
      t,
      [
        fauxToolCall("codemode", { code: `return await api("${prefix}macuse_act")` }),
        fauxToolCall("codemode", {
          code: `return await api("${prefix}macuse_observe", "${prefix}macuse_wait", "${prefix}macuse_list")`,
        }),
        undefined,
      ],
      extensions,
    );
    f.session.setActiveToolsByName([...f.session.getActiveToolNames(), "codemode"]);
    await f.session.prompt("Look up Macuse without calling the desktop");
    const [first, , discovered] = f.requests;
    assert.ok(first && discovered);
    assert.ok(first.tools.includes("codemode"));
    assert.equal(first.tools.includes("macuse_observe"), false);
    assert.equal(first.sections["macos"], undefined);
    assert.match(first.sections["codemode"] ?? "", /macuse_observe/u);
    assert.ok(
      Object.entries(first.sections).every(
        ([name, section]) => name === "codemode" || section?.includes(MACOS_GUIDANCE) !== true,
      ),
    );
    await compileDiscovery(f.dir, discovered.results, prefix);
  });
}

nodeTest(
  "codemode returns an image and the structured refusal without dispatch",
  mac,
  async (t) => {
    const f = await scriptedFixture(
      t,
      [
        fauxToolCall("codemode", {
          code: `
      const observed = await tools.macuse_observe({ windowId: 7, screenshot: true });
      image(observed.image);
      text(observed.snapshotId);
      const refused = await tools.macuse_observe({});
      text(refused.isError && !refused.dispatched && refused.outcome === "not_dispatched"
        ? refused.error.message : "missing structured refusal");
    `,
        }),
        undefined,
      ],
      [createCodemodeExtension({ mode: "only", models: false })],
    );
    f.session.setActiveToolsByName([...f.session.getActiveToolNames(), "codemode"]);
    await f.session.prompt("Observe the offline fixture and show its screenshot");
    const result = f.session.messages.find(
      (message) => message.role === "toolResult" && message.toolName === "codemode",
    );
    assert.ok(result?.role === "toolResult");
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.deepEqual(
      result.content.find((part) => part.type === "image"),
      {
        type: "image",
        data: f.native.screenshotData,
        mimeType: "image/png",
      },
    );
    assert.match(f.requests[1]?.results ?? "", /fixture-snapshot/u);
    assert.match(f.requests[1]?.results ?? "", /macuse_observe requires windowId/u);
    assert.deepEqual(f.native.methods, ["observe"]);
    await f.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    assert.equal(f.native.sessions.closed, 1);
  },
);
