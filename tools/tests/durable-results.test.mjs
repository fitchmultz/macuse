import assert from "node:assert/strict";
import nodeTest from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import * as durable from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import {
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHostWithPrimitives,
} from "../../lib/durable/core.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { tools as toolSpecs } from "../../lib/tools.mjs";
import {
  assertNotDispatched,
  assertUnknownOutcome,
  createFakeSession,
  createMockDurableStore,
  createMockPrimitives,
  isRecord,
  makeSessionResult,
  requireTool,
} from "./durable-compat.test-support.mjs";
/** @import { DurableToolExecutionResult } from "../../lib/durable/types.d.mts" */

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
  "Durable normal and refusal results conform to the published output schemas",
  async (t) => {
    const primitives = createMockPrimitives();
    const store = createMockDurableStore();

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

    t.after(() => roamHost.controller.stopAll());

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
    t.after(() => restartedHost.controller.stopAll());
    const staleSnap = await requireTool(restartedHost.extension, "macuse_act").execute(
      { snapshotId: "snap-1", action: { type: "press", ref: "e1" } },
      store.createApi({ conversationId: "conv-schema", taskId: "schema-stale", env: localEnv }),
      {},
    );
    assertNotDispatched(staleSnap, "stale_snapshot");
    assertValidOutput("macuse_act", staleSnap);

    const recording = await requireTool(roamHost.extension, "macuse_record_start").execute(
      {},
      store.createApi({
        conversationId: "conv-schema",
        taskId: "restart-recording",
        env: localEnv,
      }),
      {},
    );
    assert.equal(recording.structuredOutput?.["active"], true);
    const disconnected = await requireTool(restartedHost.extension, "macuse_record_status").execute(
      {},
      store.createApi({ conversationId: "conv-schema", taskId: "schema-disc", env: localEnv }),
      {},
    );
    assert.equal(disconnected.isError, false);
    assert.equal(disconnected.structuredOutput?.["stopReason"], "disconnect");
    assertValidOutput("macuse_record_status", disconnected);
  },
);

nodeTest("Durable treats __proto__ keys in session results as data", async (t) => {
  const store = createMockDurableStore();
  /** @type {unknown} */
  const untrusted = JSON.parse('{"__proto__":{"polluted":true},"nested":{"__proto__":{"deep":1}}}');
  assert.ok(isRecord(untrusted));
  const fake = createFakeSession((tool) => ({
    ...makeSessionResult(tool),
    details: { macuse: { tool, ...untrusted } },
  }));
  const { extension, controller } = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    platform: "darwin",
    arch: "arm64",
    hostId: "mac-proto",
    createSession: () => fake.session,
  });
  t.after(() => controller.stopAll());

  const result = await requireTool(extension, "macuse_list").execute(
    {},
    store.createApi({ conversationId: 1 }),
    {},
  );
  assert.equal(result.isError, false);
  const macuse = result.details?.macuse;
  assert.ok(macuse !== undefined);
  assert.equal(Object.getPrototypeOf(macuse), Object.prototype);
  assert.equal(Reflect.get(macuse, "polluted"), undefined);
  assert.equal(Object.hasOwn(macuse, "__proto__"), true);
  assert.ok(isRecord(macuse["nested"]));
  assert.equal(Object.getPrototypeOf(macuse["nested"]), Object.prototype);
  assert.equal(Reflect.get(macuse["nested"], "deep"), undefined);
  assert.equal(Object.hasOwn(macuse["nested"], "__proto__"), true);
});

nodeTest("Roam forwards the original Durable context to the credential callback", async (t) => {
  const primitives = createMockPrimitives();
  const store = createMockDurableStore();
  const localEnv = { id: "node:local", cwd: "/tmp" };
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
  t.after(() => requestCodeHost.controller.stopAll());
  const codeActResult = await requireTool(requestCodeHost.extension, "macuse_act").execute(
    { action: { type: "sleep", ms: 1 } },
    store.createApi({ conversationId: "conv-code", taskId: "code-act", env: localEnv }),
    codeContext,
  );
  assert.equal(codeActResult.isError, false);
  const lastCodeOptions = fakeCodeSession.getLastOptions();
  assert.ok(lastCodeOptions?.requestCode);
  assert.equal(await lastCodeOptions.requestCode("login.example", sessionSignal), "123456");
});

nodeTest("Roam without its skill includes safety guidance in the prompt", async () => {
  const roamHost = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
    host: "roam",
    platform: "darwin",
    arch: "arm64",
    hostId: "prompt",
  });
  const macosSection = roamHost.extension.sections.find((item) => item.key === "macos");
  assert.ok(macosSection);
  const guidance = await macosSection.render({ env: { id: "node:local", cwd: "/tmp" } }, {});
  assert.ok(guidance !== undefined);
  assert.match(guidance, /api\("fitchmultz__macuse"\)/u);
  assert.match(guidance, /Never replay dispatched/u);
  assert.match(guidance, /No TCC edits or profile copies\./u);
  assert.doesNotMatch(guidance, /tool_search|\/macuse-setup|Read the macuse skill/u);
});
