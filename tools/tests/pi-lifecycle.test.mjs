import assert from "node:assert/strict";
import { mkdir, mkdtempDisposable, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { primaryTools, recordingTools } from "../../lib/tools.mjs";
import { buildPackage } from "../../scripts/build.mjs";
import {
  builtEntry,
  fauxToolCall,
  fixture,
  mac,
  recordLoadout,
  runCommand,
  scriptedFixture,
  validateToolArguments,
} from "./pi-lifecycle.test-support.mjs";

const entryTools = primaryTools.map(({ name }) => name).sort();
/** @type {ReadonlySet<string>} */
const toolNames = new Set([...entryTools, ...recordingTools.map(({ name }) => name)]);
const resume = /** @type {const} */ ({ type: "session_start", reason: "resume" });

/** @param {Pick<Awaited<ReturnType<typeof fixture>>, "session">} f */
const activeMacuse = (f) =>
  f.session
    .getActiveToolNames()
    .filter((name) => toolNames.has(name))
    .sort();

nodeTest(
  "the shipped build unwinds both resource types on throw and keeps the previous bundle after a failed rebuild",
  async (t) => {
    await using temp = await mkdtempDisposable(join(tmpdir(), "macuse-build-"));
    await mkdir(join(temp.path, "extensions"));
    await mkdir(join(temp.path, "lib/durable"), { recursive: true });
    const entry = join(temp.path, "extensions/entry.ts");
    await writeFile(
      entry,
      `
    using sync = { [Symbol.dispose]() { console.log("sync"); } };
    await using asyncResource = { async [Symbol.asyncDispose]() { await Promise.resolve(); console.log("async"); } };
    throw new Error("fixture failure");
  `,
    );
    await writeFile(join(temp.path, "extensions/macuse.ts"), "export {};");
    await writeFile(join(temp.path, "lib/durable/index.mjs"), "export {};");
    await buildPackage(esbuild, temp.path);
    const bundle = join(temp.path, "dist/extensions/macuse.js");
    const built = await readFile(bundle, "utf8");
    const log = t.mock.method(console, "log", () => undefined);
    await assert.rejects(import(pathToFileURL(bundle).href), /fixture failure/u);
    assert.deepEqual(
      log.mock.calls.map(({ arguments: args }) => args),
      [["async"], ["sync"]],
    );
    await rm(entry);
    await assert.rejects(buildPackage(esbuild, temp.path), /Build failed/u);
    assert.equal(await readFile(bundle, "utf8"), built);
  },
);

nodeTest(
  "the real SDK loads the installed package off Apple Silicon macOS without Macuse tools, commands, or guidance",
  { skip: !mac.skip },
  async (t) => {
    const f = await scriptedFixture(t, [undefined]);
    assert.ok(f.resourceLoader.getExtensions().extensions.some(({ path }) => path === builtEntry));
    assert.ok(f.session.getAllTools().every(({ name }) => !name.startsWith("macuse_")));
    for (const name of ["macuse-setup", "macuse-status", "macuse-stop", "macuse-reset"]) {
      assert.equal(f.session.extensionRunner.getCommand(name), undefined, name);
    }
    await f.session.prompt("Offline guidance on an unsupported platform");
    assert.ok(f.requests[0]);
    assert.equal(f.requests[0].sections["macos"], undefined);
  },
);

nodeTest(
  "the installed SDK package registers its skill, input/output tools, and idle status",
  mac,
  async (t) => {
    const f = await fixture(t);
    assert.ok(f.resourceLoader.getExtensions().extensions.some(({ path }) => path === builtEntry));
    assert.ok(f.resourceLoader.getSkills().skills.some(({ name }) => name === "macuse"));
    const tools = f.session.getAllTools().filter((tool) => tool.sourceInfo.source !== "builtin");
    assert.deepEqual(tools.map(({ name }) => name).sort(), [...toolNames].sort());
    assert.deepEqual(activeMacuse(f), entryTools);
    for (const [exposure, specs] of /** @type {const} */ ([
      ["direct", primaryTools],
      ["deferred", recordingTools],
    ])) {
      for (const spec of specs) {
        const tool = f.session.getToolDefinition(spec.name);
        assert.ok(tool);
        assert.equal(tool.exposure, exposure, spec.name);
        assert.deepEqual(tool.outputSchema, spec.outputSchema, spec.name);
      }
    }
    assert.match((await runCommand(f, "macuse-status"))[0]?.text ?? "", /Macuse is idle/u);
    assert.equal(f.native.sessions.opened, 0);
  },
);

nodeTest("Pi rejects malformed native row and text pagination before dispatch", () => {
  const act = primaryTools.find((tool) => tool.name === "macuse_act");
  assert.ok(act);
  const tool = { ...act, parameters: act.inputSchema };
  const find = { type: "find_text", ref: { role: "AXTextArea" }, text: "Ada" };
  for (const [action, field] of /** @type {const} */ ([
    [{ type: "select_rows", rowRefs: [{ index: 1.5 }] }, /rowRefs/u],
    [{ type: "read_rows", start: 1.5 }, /action\.start/u],
    [{ type: "read_rows", count: 1.5 }, /action\.count/u],
    [{ type: "read_rows", count: 0 }, /action\.count/u],
    [{ ...find, start: 0.5 }, /action\.start/u],
    [{ ...find, count: 1.5 }, /action\.count/u],
  ])) {
    assert.throws(
      () => validateToolArguments(tool, fauxToolCall(tool.name, { windowId: 7, action })),
      field,
    );
  }
  for (const action of [
    { type: "read_rows", start: 0, count: 1 },
    { ...find, count: 0 },
  ]) {
    const input = { windowId: 7, action };
    assert.deepEqual(validateToolArguments(tool, fauxToolCall(tool.name, input)), input);
  }
});

nodeTest(
  "installing Macuse into an open Pi session activates only its direct tools on reload",
  mac,
  async (t) => {
    const extensions = [
      "-builtin:mcp",
      "-builtin:llama.cpp",
      "-builtin:codemode",
      "-builtin:tool-search",
    ];
    const f = await fixture(t, { installed: false, settings: { extensions } });
    await recordLoadout(f, "Before installing Macuse");
    await writeFile(
      join(f.dir, "settings.json"),
      JSON.stringify({ extensions: [...extensions, builtEntry] }),
    );
    await f.session.reload();
    assert.deepEqual(activeMacuse(f), entryTools);
  },
);

for (const reason of /** @type {const} */ (["resume", "fork"])) {
  nodeTest(
    `first installation on ${reason} enables Macuse next to unrelated saved tools`,
    mac,
    async (t) => {
      const f = await fixture(t, { installed: false });
      const previous = f.session.getActiveToolNames().sort();
      assert.ok(previous.length > 0);
      await recordLoadout(f, "Before installing Macuse");
      const installed = await f.open(
        { sessionStartEvent: { type: "session_start", reason } },
        f.sessionManager,
      );
      assert.deepEqual(
        installed.session.getActiveToolNames().sort(),
        [...previous, ...entryTools].sort(),
      );
    },
  );
}

/** @type {Array<{ options: { tools?: string[], excludeTools?: string[], noTools?: "all" }, expected: string[] }>} */
const toolPolicies = [
  { options: { tools: ["macuse_list"] }, expected: ["macuse_list"] },
  {
    options: { excludeTools: ["macuse_reset"] },
    expected: entryTools.filter((name) => name !== "macuse_reset"),
  },
  { options: { tools: [] }, expected: [] },
  { options: { noTools: "all" }, expected: [] },
];
for (const { options, expected } of toolPolicies) {
  nodeTest(`Pi tool policy survives reload: ${JSON.stringify(options)}`, mac, async (t) => {
    const f = await fixture(t, options);
    assert.deepEqual(activeMacuse(f), expected);
    if (options.excludeTools !== undefined) {
      assert.equal(f.session.getToolDefinition("macuse_reset"), undefined);
    }
    await recordLoadout(f, "Save the CLI tool policy");
    await f.session.reload();
    assert.deepEqual(activeMacuse(f), expected);
  });
}

nodeTest(
  "Pi projects recorded removals, branch loadouts, compaction, and an empty selection",
  mac,
  async (t) => {
    const f = await fixture(t);
    const { sessionManager } = f;
    await recordLoadout(f, "Save default tools");
    const selected = ["macuse_list", "macuse_reset"];
    f.session.setActiveToolsByName(selected);
    await recordLoadout(f, "Save two selected tools");
    const branch = sessionManager.getLeafId();
    assert.ok(branch !== null);
    f.session.setActiveToolsByName(["macuse_reset"]);
    await recordLoadout(f, "Remove list from this branch");
    const resumed = await f.open({ sessionStartEvent: resume }, sessionManager);
    assert.deepEqual(activeMacuse(resumed), ["macuse_reset"]);
    await resumed.session.navigateTree(branch);
    assert.deepEqual(activeMacuse(resumed), selected);
    sessionManager.appendCompaction("Offline summary", null, 100);
    const compacted = await f.open({ sessionStartEvent: resume }, sessionManager);
    assert.deepEqual(activeMacuse(compacted), selected);
    compacted.session.setActiveToolsByName([]);
    await recordLoadout(compacted, "Remove all tools");
    assert.deepEqual(activeMacuse(await f.open({ sessionStartEvent: resume }, sessionManager)), []);
  },
);

nodeTest(
  "SDK overrides recorded selection explicitly but cannot bypass exclusions",
  mac,
  async (t) => {
    const f = await fixture(t);
    await recordLoadout(f, "Save initial tools");
    f.session.setActiveToolsByName(["macuse_observe"]);
    await recordLoadout(f, "Keep only observe");
    const selection = await f.open(
      { tools: ["macuse_reset"], sessionStartEvent: resume },
      f.sessionManager,
    );
    assert.deepEqual(selection.session.getActiveToolNames(), ["macuse_reset"]);
    selection.session.setActiveToolsByName(["macuse_list", "macuse_reset"]);
    assert.deepEqual(selection.session.getActiveToolNames(), ["macuse_reset"]);
    selection.session.setActiveToolsByName([]);
    assert.deepEqual(selection.session.getActiveToolNames(), []);

    const excluded = await f.open(
      { excludeTools: ["macuse_list"], sessionStartEvent: resume },
      f.sessionManager,
    );
    assert.deepEqual(activeMacuse(excluded), ["macuse_observe"]);
    excluded.session.setActiveToolsByName(["macuse_observe", "macuse_list"]);
    assert.deepEqual(excluded.session.getActiveToolNames(), ["macuse_observe"]);
  },
);
