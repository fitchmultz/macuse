import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import nodeTest from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import * as durable from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import * as esbuild from "esbuild";
import {
  MACUSE_DURABLE_EXTENSION_NAME,
  MACUSE_LOCALITY_DOC_KIND,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHostWithPrimitives,
  isDurableHost,
} from "../../lib/durable/core.mjs";
import {
  createMacuseDurableExtension,
  createMacuseDurableHost,
  loadMacuseDurableExtension,
} from "../../lib/durable/index.mjs";
import {
  MACOS_GUIDANCE,
  MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
  promptSnippets,
} from "../../lib/guidance.mjs";
import { isNativeMacosArm64 } from "../../lib/host-locality.mjs";
import { tools as toolSpecs } from "../../lib/tools.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import {
  assertNotDispatched,
  assertUnknownOutcome,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  makeSessionResult,
  repoRoot,
  requireTool,
} from "./durable-compat.test-support.mjs";

/**
 * @import {
 *   DurableDocDefinition,
 *   DurableToolExecutionResult,
 *   MacuseLocalityState,
 *   MacuseStoreState,
 * } from "../../lib/durable/types.d.mts"
 */

/**
 * Strip single-line and block comments so static import checks inspect only runtime code.
 *
 * @param {string} source
 * @returns {string}
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
}

nodeTest(
  "Chord and Durable modules keep pure bundle hygiene and bundle to CJS cleanly",
  async () => {
    const allBundledFiles = [
      "lib/durable/core.mjs",
      "lib/host-locality.mjs",
      "lib/guidance.mjs",
      "roam/own.ts",
      "roam/server.ts",
      "roam/worker.ts",
      "roam/plugin.ts",
    ];
    for (const relativePath of allBundledFiles) {
      const source = readFileSync(resolve(repoRoot, relativePath), "utf8");
      const runtimeCode = stripComments(source);
      assert.doesNotMatch(runtimeCode, /\bimport\.meta\b/u, `${relativePath} uses import.meta`);
      assert.doesNotMatch(runtimeCode, /\b__dirname\b/u, `${relativePath} uses __dirname`);
      assert.doesNotMatch(runtimeCode, /\b__filename\b/u, `${relativePath} uses __filename`);
      assert.doesNotMatch(
        runtimeCode,
        /(?<!\w)import\s*\(/u,
        `${relativePath} uses dynamic import(`,
      );
    }

    for (const relativePath of [
      "lib/durable/core.mjs",
      "lib/host-locality.mjs",
      "lib/guidance.mjs",
    ]) {
      const source = readFileSync(resolve(repoRoot, relativePath), "utf8");
      const runtimeCode = stripComments(source);
      assert.doesNotMatch(
        runtimeCode,
        /@earendil-works\//u,
        `${relativePath} must not contain runtime @earendil-works/* imports`,
      );
    }

    const built = await esbuild.build({
      absWorkingDir: repoRoot,
      entryPoints: ["roam/worker.ts"],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
      external: [
        "@earendil-works/pi-roam/v1",
        "@earendil-works/pi-roam/v1/worker",
        "@earendil-works/pi-roam/v1/worker/harness",
        "@earendil-works/chord/plugins",
      ],
    });
    assert.deepEqual(built.errors, []);
    assert.equal(built.outputFiles.length, 1);
    assert.ok((built.outputFiles[0]?.text.length ?? 0) > 0);
  },
);

nodeTest("platform and arch locality gate registers tools only on darwin/arm64", () => {
  const primitives = createMockPrimitives();
  assert.equal(isDurableHost(primitives), true);
  assert.equal(isDurableHost({}), false);

  for (const [platform, arch] of /** @type {const} */ ([
    ["linux", "x64"],
    ["linux", "arm64"],
    ["darwin", "x64"],
  ])) {
    assert.equal(isNativeMacosArm64(platform, arch), false);
    const ext = createMacuseDurableExtensionWithPrimitives(primitives, {
      platform,
      arch,
      hostId: `fixture-${platform}-${arch}`,
    });
    assert.equal(ext.name, MACUSE_DURABLE_EXTENSION_NAME);
    assert.equal(ext.tools.length, 0);
    assert.equal(ext.sections.length, 0);
  }

  assert.equal(isNativeMacosArm64("darwin", "arm64"), true);
  const darwinArm = createMacuseDurableExtensionWithPrimitives(primitives, {
    platform: "darwin",
    arch: "arm64",
    hostId: "fixture-darwin-arm64",
  });
  assert.equal(darwinArm.tools.length, 8);
  assert.equal(darwinArm.sections.length, 1);
  assert.deepEqual(
    darwinArm.tools.map((tool) => tool.name),
    toolSpecs.map((spec) => spec.name),
  );
  for (const spec of toolSpecs) {
    const tool = requireTool(darwinArm, spec.name);
    assert.deepEqual(tool.parameters, spec.inputSchema);
    assert.deepEqual(tool.structuredOutputSchema, spec.outputSchema);
    assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
    const expectedMode = ["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"].includes(
      spec.name,
    )
      ? "parallel"
      : "sequential";
    assert.equal(tool.executionMode, expectedMode, spec.name);
  }
});

nodeTest(
  "Durable defers only recording tools while Roam puts all Macuse tools behind code mode",
  async () => {
    const primitives = createMockPrimitives();
    const primaryNames = new Set([
      "macuse_list",
      "macuse_observe",
      "macuse_act",
      "macuse_wait",
      "macuse_reset",
    ]);
    const recordingNames = new Set([
      "macuse_record_start",
      "macuse_record_status",
      "macuse_record_stop",
    ]);

    const expectedToolNames = [...primaryNames, ...recordingNames].sort((a, b) =>
      a.localeCompare(b),
    );

    const durableExt = createMacuseDurableExtensionWithPrimitives(primitives, {
      host: "durable",
      platform: "darwin",
      arch: "arm64",
      hostId: "fixture-exposure-durable",
    });
    assert.deepEqual(
      durableExt.tools.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
      expectedToolNames,
    );
    assert.ok(!Object.hasOwn(durableExt, "namespace"));
    assert.equal(await durableExt.sections[0]?.render({}, {}), MACOS_GUIDANCE);
    for (const tool of durableExt.tools) {
      assert.ok(!Object.hasOwn(tool, "direct"), `durable ${tool.name} must not set direct`);
      if (primaryNames.has(tool.name)) {
        assert.equal(tool.deferred, undefined, `durable ${tool.name} must be direct`);
      } else {
        assert.ok(recordingNames.has(tool.name));
        assert.equal(tool.deferred, true, `durable ${tool.name} must be deferred`);
      }
    }

    const roamExt = createMacuseDurableExtensionWithPrimitives(primitives, {
      host: "roam",
      platform: "darwin",
      arch: "arm64",
      hostId: "fixture-exposure-roam",
    });
    assert.deepEqual(
      roamExt.tools.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
      expectedToolNames,
    );
    assert.deepEqual(roamExt.namespace, {
      name: "fitchmultz__macuse",
      description:
        "Operate macOS apps, windows, screenshots, and signed-in Chrome, Brave, or Safari tabs.",
    });
    for (const tool of roamExt.tools) {
      assert.ok(!Object.hasOwn(tool, "direct"), `roam ${tool.name} must omit direct`);
      assert.ok(!Object.hasOwn(tool, "deferred"), `roam ${tool.name} must omit deferred`);
    }
  },
);

nodeTest("only screenshot tools list confirmed paths within Durable’s subject limit", () => {
  const extension = createMacuseDurableExtensionWithPrimitives(durable, {
    platform: "darwin",
    arch: "arm64",
    hostId: "subject",
  });
  const args = { saveImagePath: "requested.png" };
  const path = "/tmp/confirmed.png";
  const details = { macuse: { savedImage: { path: "/tmp/fallback.png" } } };
  const atLimit = "a".repeat(1024 - JSON.stringify({ savedImagePath: "" }).length);
  assert.ok(extension.tools);
  for (const tool of extension.tools) {
    if (!["macuse_observe", "macuse_act", "macuse_wait"].includes(tool.name)) {
      assert.equal("subject" in tool, false, tool.name);
      continue;
    }
    assert.ok(typeof tool.subject === "function", tool.name);
    assert.deepEqual(tool.subject(args), {});
    assert.deepEqual(tool.subject(args, { structuredOutput: {}, details: undefined }), {});
    assert.deepEqual(tool.subject(args, { structuredOutput: undefined, details }), {
      savedImagePath: details.macuse.savedImage.path,
    });
    assert.deepEqual(tool.subject(args, { structuredOutput: { savedImage: { path } }, details }), {
      savedImagePath: path,
    });
    /** @param {string | number} value */
    const subjectFor = (value) =>
      tool.subject?.(args, {
        structuredOutput: { savedImage: { path: value } },
        details: undefined,
      });
    assert.deepEqual(subjectFor(atLimit), { savedImagePath: atLimit });
    for (const invalid of [42, "", "a\0b", `${atLimit}a`, "\\".repeat(512)]) {
      assert.deepEqual(subjectFor(invalid), {});
    }
  }
});

nodeTest(
  "Durable retains the saved path on a nested observation without diagnostics",
  async (t) => {
    const savedImage = {
      path: "/tmp/confirmed.png",
      bytes: 123,
      sha256: "a".repeat(64),
      mimeType: "image/png",
      width: 1,
      height: 1,
    };
    const host = createMacuseDurableHostWithPrimitives(durable, {
      platform: "darwin",
      arch: "arm64",
      hostId: "nested",
      createSession: () =>
        createFakeSession((tool) => makeSessionResult(tool, { savedImage })).session,
    });
    t.after(() => host.controller.stopAll());
    /** @type {durable.NestedToolExecutionResult | undefined} */
    let nested;
    const registry = durable.createRegistry();
    registry.install(host.extension);
    registry.install({
      name: "fixture",
      tools: [
        durable.defineTool({
          name: "capture",
          description: "Observe Notes",
          parameters: { type: "object", properties: {} },
          async execute(_args, api, context) {
            nested = await api.executeTool(
              "macuse_observe",
              { app: "Notes", saveImagePath: "requested.png" },
              context,
            );
            return {};
          },
        }),
      ],
    });
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("capture", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    const context = BACKGROUND_CONTEXT;
    const harness = await durable.Harness.open(
      new durable.MemoryStorage(),
      { models, registry },
      context,
    );
    t.after(() => harness.close(context));
    const { provider, id: modelId } = faux.getModel();
    const root = await harness.root(context, { agent: { model: { provider, modelId } } });
    const submission = await root.submit({ type: "input", content: "Capture Notes" }, context);
    assert.equal((await submission.wait(context)).status, "done");
    assert.ok(nested);
    assert.deepEqual(nested.diagnostics, []);
    assert.equal(nested.isError, false);
    assert.deepEqual(nested.subject, { savedImagePath: savedImage.path });
  },
);

nodeTest(
  "prompt section, requestCode pass-through, and strict outputSchema validation hold across all result shapes",
  async () => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();
    assert.equal(promptSnippets.size, 8);

    const image = /** @type {const} */ ({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    });
    /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
    const stubNativeClient = {
      async call(method) {
        if (method === "list") {
          return {
            permissions: { accessibility: true, screenCapture: false },
            apps: [],
            windows: [],
            displays: [],
          };
        }
        if (method === "observe") {
          return {
            snapshotId: "snap-1",
            screenshot: { mimeType: image.mimeType, base64: image.data, width: 1, height: 1 },
          };
        }
        if (method === "act") {
          return {
            steps: [{ type: "sleep", status: "ok", dispatched: false }],
            completedCount: 1,
            totalCount: 1,
            dispatched: false,
          };
        }
        if (method === "wait") {
          return { matched: true, elapsedMs: 5, timedOut: false };
        }
        if (method === "record_start") {
          return {
            active: true,
            state: "active",
            sessionId: "rec-1",
            maxDurationSec: 1800,
            eventCount: 0,
            stepCount: 0,
            redactedCount: 0,
          };
        }
        if (method === "record_status") {
          return {
            active: true,
            state: "active",
            sessionId: "rec-1",
            eventCount: 1,
            stepCount: 1,
            redactedCount: 0,
          };
        }
        if (method === "record_stop") {
          return {
            active: false,
            state: "stopped",
            sessionId: "rec-1",
            stopReason: "stopped",
            eventCount: 1,
            stepCount: 1,
            redactedCount: 0,
            stepsPreview: [],
            previewTruncated: false,
          };
        }
        throw new Error(`Unexpected native method: ${method}`);
      },
      reset: async () => ({ cleared: 1, restarted: false }),
      stop: async () => {},
      status: () => ({ running: false, activeRequests: 0 }),
    };

    const roamHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-schema",
      createSession: ({ cwd }) => new MacuseSession({ cwd, nativeClient: stubNativeClient }),
    });

    const macosSection = roamHost.extension.sections.find((item) => item.key === "macos");
    assert.ok(macosSection);
    const guidance = await macosSection.render({ env: { id: "node:local", cwd: "/tmp" } }, {});
    assert.ok(guidance !== undefined);
    assert.match(guidance, /api\("fitchmultz__macuse"\)/u);
    assert.match(guidance, /Never replay dispatched/u);
    assert.match(guidance, /No TCC edits or profile copies\./u);
    assert.doesNotMatch(guidance, /tool_search|\/macuse-setup|Read the macuse skill/u);
    assert.equal(
      await macosSection.render({ env: { id: "pi.ssh:box", cwd: "/home/dev" } }, {}),
      MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
    );
    assert.equal(
      await macosSection.render({ env: undefined }, {}),
      MACOS_REMOTE_UNAVAILABLE_GUIDANCE,
    );

    // Compile every tool's outputSchema with @earendil-works/pi-schema draft 7.
    const validators = new Map(
      toolSpecs.map((spec) => [spec.name, compile(spec.outputSchema, { draft: "7" })]),
    );
    /** @param {import("../../lib/tools.mjs").ToolSpec["name"]} toolName @param {DurableToolExecutionResult} result */
    const assertValidOutput = (toolName, result) => {
      const validator = validators.get(toolName);
      assert.ok(validator, `Missing validator for ${toolName}`);
      assert.equal(
        validator.check(result.structuredOutput),
        true,
        `${toolName} structuredOutput failed outputSchema: ${JSON.stringify(validator.errors(result.structuredOutput))}`,
      );
    };

    const localEnv = { id: "node:local", cwd: "/tmp" };
    /** @type {Readonly<Record<import("../../lib/tools.mjs").ToolSpec["name"], Record<string, unknown>>>} */
    const validInputs = {
      macuse_list: {},
      macuse_observe: { windowId: 1, screenshot: true },
      macuse_act: { windowId: 1, action: { type: "sleep", ms: 1 } },
      macuse_wait: { windowId: 1, condition: { kind: "window_present" } },
      macuse_reset: {},
      macuse_record_start: {},
      macuse_record_status: {},
      macuse_record_stop: {},
    };
    // Normal results across all 8 tools through a real MacuseSession (input validation + result shaping).
    for (const spec of toolSpecs) {
      const tool = requireTool(roamHost.extension, spec.name);
      const api = store.createApi({
        conversationId: "conv-schema",
        taskId: `schema-${spec.name}`,
        env: localEnv,
      });
      const result = await tool.execute(validInputs[spec.name], api, {});
      assert.equal(result.isError, false, spec.name);
      assertValidOutput(spec.name, result);
      if (spec.name === "macuse_observe") {
        assert.deepEqual(result.structuredOutput?.image, image);
      }
    }

    // The worker needs the original Durable context, not just its signal.
    const codeContext = { abortSignal: new AbortController().signal };
    const sessionSignal = new AbortController().signal;
    const fakeCodeSession = createFakeSession();
    const requestCodeHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-request-code",
      requestCode: async (host, signal, context) => {
        assert.equal(host, "login.example");
        assert.equal(signal, sessionSignal);
        assert.equal(context, codeContext);
        return "123456";
      },
      createSession: () => fakeCodeSession.session,
    });
    const codeActResult = await requireTool(requestCodeHost.extension, "macuse_act").execute(
      validInputs["macuse_act"],
      store.createApi({ conversationId: "conv-code", taskId: "code-act", env: localEnv }),
      codeContext,
    );
    assert.equal(codeActResult.isError, false);
    const lastCodeOptions = fakeCodeSession.getLastOptions();
    assert.ok(lastCodeOptions?.requestCode);
    assert.equal(await lastCodeOptions.requestCode("login.example", sessionSignal), "123456");
    await requestCodeHost.controller.stopAll();

    // Validate wrong_host refusal against outputSchema.
    const act = requireTool(roamHost.extension, "macuse_act");
    const wrongHost = await act.execute(
      { windowId: 1, action: { type: "press", ref: "e1" } },
      store.createApi({ conversationId: "conv-wrong-host", env: { id: "pi.ssh:x", cwd: "/tmp" } }),
      {},
    );
    assertNotDispatched(wrongHost, "wrong_host");
    assertValidOutput("macuse_act", wrongHost);

    // Validate unknown_outcome replay refusal against outputSchema.
    const replayApi = store.createApi({
      conversationId: "conv-schema",
      taskId: "schema-macuse_act",
      env: localEnv,
    });
    const unknownOutcome = await act.execute(validInputs["macuse_act"], replayApi, {});
    assertUnknownOutcome(unknownOutcome);
    assertValidOutput("macuse_act", unknownOutcome);

    // Validate stale_snapshot refusal and disconnected recording result against outputSchema.
    const restartedHost = createMacuseDurableHostWithPrimitives(primitives, {
      host: "roam",
      requireLocalEnv: true,
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-schema",
      createSession: ({ cwd }) => new MacuseSession({ cwd, nativeClient: stubNativeClient }),
    });
    const staleSnap = await requireTool(restartedHost.extension, "macuse_act").execute(
      { snapshotId: "snap-1", action: { type: "press", ref: "e1" } },
      store.createApi({ conversationId: "conv-schema", taskId: "schema-stale", env: localEnv }),
      {},
    );
    assertNotDispatched(staleSnap, "stale_snapshot");
    assertValidOutput("macuse_act", staleSnap);

    // Seed activeRecordingRuntimeId on prior runtime to validate disconnected recording schema.
    await store.commit(async (tx) => {
      const draft = await tx.doc(
        {
          kind: MACUSE_LOCALITY_DOC_KIND,
          definition: /** @satisfies {DurableDocDefinition<MacuseLocalityState>} */ ({
            kind: MACUSE_LOCALITY_DOC_KIND,
            version: 1,
            scope: "conversation",
            history: "latest",
            fork: "current",
            initial: () => {
              throw new Error("unexpected initial");
            },
            checkpointWhen: () => true,
          }),
        },
        "conv-schema",
      );
      draft.activeRecordingRuntimeId = roamHost.controller.runtimeId;
      draft.runtimeId = roamHost.controller.runtimeId;
    });
    const disconnected = await requireTool(restartedHost.extension, "macuse_record_status").execute(
      {},
      store.createApi({ conversationId: "conv-schema", taskId: "schema-disc", env: localEnv }),
      {},
    );
    assert.equal(disconnected.isError, false);
    assert.equal(disconnected.structuredOutput?.["stopReason"], "disconnect");
    assertValidOutput("macuse_record_status", disconnected);

    await roamHost.controller.stopAll();
    await restartedHost.controller.stopAll();
  },
);

nodeTest(
  "public Durable factories use MacuseSession validation without a session override",
  async (t) => {
    const options = { platform: "darwin", arch: "arm64", hostId: "factory" };
    const primitives = createMockPrimitives();
    const host = createMacuseDurableHost(primitives, options);
    t.after(() => host.controller.stopAll());
    for (const extension of [host.extension, createMacuseDurableExtension(primitives, options)]) {
      const store = createMockDurableStore();
      const act = requireTool(extension, "macuse_act");
      // This passes the wire schema but is rejected by MacuseSession before any native call.
      const result = await act.execute({}, store.createApi({ conversationId: 1 }), {});
      assert.equal(result.isError, true);
      assert.equal(result.structuredOutput?.dispatched, false);
      assert.match(
        result.structuredOutput.error?.message ?? "",
        /requires exactly one of action or actions/u,
      );
      await act.execute(
        {},
        store.createApi({ conversationId: 1, env: { id: "pi.ssh:box", cwd: "/tmp" } }),
        {},
      );
    }
    assert.deepEqual(host.controller.activeConversationIds(), []);
  },
);

const hostsDir =
  process.env["MACUSE_MATRIX_HOSTS_DIR"] ?? "/Volumes/Scratch/pi-subagents-6cell-hosts";

const durableEntry = resolve(
  hostsDir,
  "official/node_modules/@earendil-works/pi-durable/dist/index.js",
);

nodeTest(
  "loadMacuseDurableExtension resolves the official Durable runtime",
  {
    skip: process.env["MACUSE_MATRIX_HOSTS_DIR"] === undefined && !existsSync(durableEntry),
  },
  async (t) => {
    const url = pathToFileURL(durableEntry).href;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return specifier === "@earendil-works/pi-durable"
          ? { url, shortCircuit: true }
          : next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    const runtime = /** @type {unknown} */ (await import(url));
    assert.ok(isDurableHost(runtime));
    const extension = await loadMacuseDurableExtension({
      platform: "darwin",
      arch: "arm64",
      hostId: "official",
    });
    assert.equal(extension.name, MACUSE_DURABLE_EXTENSION_NAME);
    assert.deepEqual(
      extension.tools.map(({ name }) => name),
      toolSpecs.map(({ name }) => name),
    );
    assert.equal(extension.sections[0]?.key, "macos");
  },
);

nodeTest("loadMacuseDurableExtension rejects host roam cleanly", async () => {
  await assert.rejects(
    loadMacuseDurableExtension({ host: "roam" }),
    /Roam plugins must inject their worker primitives via createMacuseDurableExtensionWithPrimitives/u,
  );
});

nodeTest("isDurableHost checks defineDoc and host binds defineDoc safely once", () => {
  const base = {
    defineExtension: (/** @type {unknown} */ definition) => definition,
    defineTool: (/** @type {unknown} */ definition) => definition,
    section: (/** @type {string} */ key, /** @type {unknown} */ render) => ({ key, render }),
  };
  assert.equal(isDurableHost(base), true);
  assert.equal(isDurableHost({ ...base, defineDoc: undefined }), true);
  assert.equal(isDurableHost({ ...base, defineDoc: null }), false);
  assert.equal(isDurableHost({ ...base, defineDoc: "not-a-function" }), false);

  let getterReads = 0;
  let boundCalls = 0;
  const mock = createMockPrimitives();
  const hostWithGetter = {
    defineExtension: mock.defineExtension,
    defineTool: mock.defineTool,
    section: mock.section,
    get defineDoc() {
      getterReads += 1;
      /**
       * @template {DurableDocDefinition<MacuseStoreState | MacuseLocalityState>} T
       * @this {unknown}
       * @param {T} definition
       */
      return function defineDoc(definition) {
        assert.equal(this, hostWithGetter);
        boundCalls += 1;
        return { definition, kind: definition.kind };
      };
    },
  };
  assert.ok(isDurableHost(hostWithGetter));
  getterReads = 0;
  createMacuseDurableHostWithPrimitives(hostWithGetter, {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-bind",
  });
  assert.equal(getterReads, 1);
  assert.equal(boundCalls, 2);

  // Minimal host without defineDoc constructs cleanly.
  const minimal = createMacuseDurableHostWithPrimitives(
    {
      defineExtension: mock.defineExtension,
      defineTool: mock.defineTool,
      section: mock.section,
    },
    { platform: "darwin", arch: "arm64", hostId: "mac-minimal" },
  );
  assert.equal(minimal.extension.tools.length, toolSpecs.length);
});
