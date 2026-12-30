#!/usr/bin/env node
// Credential-free probes of the installed host's real hooks, image normalizer and Responses adapters.
import assert from "node:assert/strict";
import { findPackageJSON } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { crc32, deflateSync, zstdDecompressSync } from "node:zlib";
import { withCleanup } from "./macuse-utils.mjs";
import { primaryTools, recordingTools } from "../lib/tools.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node tools/validate-pi-host.mjs [PI_PACKAGE_DIR] [MACUSE_PACKAGE_DIR]\nOffline SDK, image-normalization and Responses-adapter checks.\nExample: node tools/validate-pi-host.mjs /tmp/pi/node_modules/@earendil-works/pi-coding-agent /tmp/packed/package\nExit: 0 checks passed; 1 validation failure.",
  );
  process.exit(0);
}
/** @typedef {typeof import("@earendil-works/pi-coding-agent")} PiPublic */
/** @typedef {typeof import("@earendil-works/pi-ai")} PiAiPublic */
/** @typedef {import("@earendil-works/pi-coding-agent").ToolDefinition} ToolDefinition */
/** @typedef {PiSession["messages"][number]} AgentMessage */
/** @typedef {Extract<AgentMessage, { role: "toolResult" }>["content"][number]} ContentBlock */
/** @typedef {Awaited<ReturnType<PiPublic["createAgentSession"]>>["session"]} PiSession */
/** @typedef {import("@earendil-works/pi-ai").FauxContentBlock} FauxContentBlock */
/** @typedef {Extract<FauxContentBlock, { type: "toolCall" }>} FauxToolCall */
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
/** @param {unknown} value @returns {value is unknown[]} */
const isUnknownArray = (value) => Array.isArray(value);
/** @param {ContentBlock} block @returns {block is Extract<ContentBlock, {type: "image"}>} */
const isImageBlock = (block) => block.type === "image";

/**
 * @template T
 * @param {T} actual
 * @param {T} expected
 */
function expectSame(actual, expected) {
  if (!Object.is(actual, expected)) {
    throw new assert.AssertionError({
      actual,
      expected,
      operator: "strictEqual",
      stackStartFn: expectSame,
    });
  }
}

/**
 * @template T
 * @param {T} actual
 * @param {T} expected
 */
function expectDeepSame(actual, expected) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new assert.AssertionError({
      actual,
      expected,
      operator: "deepStrictEqual",
      stackStartFn: expectDeepSame,
    });
  }
}

/**
 * A minimal base64 PNG fixture.
 * @param {number} width
 * @param {number} height
 * @returns {string}
 */
function png(width, height) {
  /**
   * @param {string} name
   * @param {Buffer} bytes
   * @returns {Buffer}
   */
  const chunk = (name, bytes) => {
    const data = Buffer.concat([Buffer.from(name), bytes]);
    const length = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    crc.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 4 + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

/** @type {ContentBlock[]} */
const content = [
  { type: "text", text: "Controlled synthetic image" },
  { type: "image", mimeType: "image/png", data: png(4000, 3000) },
  { type: "text", text: "Observation footer" },
];

const details = {
  macuse: {
    isError: true,
    originalContent: content,
    actions: [{ dispatched: true, outcome: "unknown" }],
  },
};

/** @type {FauxToolCall} */
const call = {
  type: "toolCall",
  name: "macuse_observe",
  id: "call_image|fc_image",
  arguments: { windowId: 42, screenshot: true },
};

/** @type {ContentBlock[]} */
const redacted = [
  { type: "text", text: "Redacted screenshot" },
  { type: "image", mimeType: "image/png", data: png(64, 64) },
];

const image = content[1];
if (image === undefined || image.type !== "image") {
  assert.fail("Fixture content must include the oversized image");
}
const originalImage = image;

/** @param {ToolDefinition[]} registeredTools */
function checkRegisteredTools(registeredTools) {
  for (const tool of registeredTools) {
    const spec = [...primaryTools, ...recordingTools].find(({ name }) => name === tool.name);
    assert.ok(spec, tool.name);
    assert.deepEqual(tool.parameters, spec.inputSchema, tool.name);
    assert.deepEqual(
      tool.constrainedSampling,
      { type: "json_schema", strict: "prefer" },
      tool.name,
    );
  }
  assert.deepEqual(
    registeredTools
      .filter((t) => t.exposure === "direct")
      .map((t) => t.name)
      .sort(),
    primaryTools.map((t) => t.name).sort(),
  );
  assert.deepEqual(
    registeredTools
      .filter((t) => t.exposure === "deferred")
      .map((t) => t.name)
      .sort(),
    recordingTools.map((t) => t.name).sort(),
  );
}

/**
 * @param {Record<string, unknown>} payload
 * @param {string} api
 * @param {boolean} usesAdditionalTools
 */
function checkResponsesTools(payload, api, usesAdditionalTools) {
  let toolsPayload = payload.tools;
  if (usesAdditionalTools) {
    assert.equal(toolsPayload, undefined, "Incremental declarations must not use top-level tools");
    assert.ok(isUnknownArray(payload.input));
    const initial = payload.input.find(
      (item) => isRecord(item) && item.type === "additional_tools",
    );
    assert.ok(isRecord(initial), "Missing initial additional_tools declaration");
    toolsPayload = initial.tools;
  }
  assert.ok(isUnknownArray(toolsPayload) && toolsPayload.every(isRecord));
  // @earendil-works/pi-ai/dist/api/constrained-sampling.js:66–70 (both 1.10.0 hosts)
  // rejects cropRef's string/object anyOf for strict sampling, not ocr's scalar union.
  // With strict: "prefer", observe must retain its full schema just like act and wait.
  expectSame(toolsPayload.length, primaryTools.length);
  for (const spec of primaryTools) {
    /** @type {Record<string, unknown> | undefined} */
    const wire = toolsPayload.find((t) => t.name === spec.name);
    assert.ok(wire !== undefined, `Missing Responses definition for ${spec.name}`);
    const strict = ["macuse_list", "macuse_reset"].includes(spec.name);
    const nonStrict = api === "openai-codex-responses" ? null : false;
    assert.equal(wire.strict, strict ? true : nonStrict, spec.name);
    if (!strict) {
      assert.deepEqual(wire.parameters, spec.inputSchema, spec.name);
    }
  }
  assert.equal(
    JSON.stringify(toolsPayload).includes("uniqueItems"),
    false,
    "OpenAI rejects uniqueItems in strict tool schemas",
  );
}
/**
 * Tool definitions exposed by every loaded extension.
 * @param {ReturnType<import("@earendil-works/pi-coding-agent").DefaultResourceLoader["getExtensions"]>["extensions"]} extensions
 * @returns {ToolDefinition[]}
 */
const collectHostTools = (extensions) => {
  const collected = [];
  for (const extension of extensions) {
    for (const { definition: tool } of extension.tools.values()) {
      collected.push(tool);
    }
  }
  return collected;
};

/**
 * @param {unknown} value
 * @returns {value is string | ArrayBuffer | NodeJS.ArrayBufferView}
 */
const isRequestBody = (value) =>
  typeof value === "string" || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
const originalFetch = globalThis.fetch;
const originalPiRoot = process.env.PI_PACKAGE_DIR;
using _environment = {
  [Symbol.dispose]() {
    globalThis.fetch = originalFetch;
    if (originalPiRoot === undefined) {
      delete process.env.PI_PACKAGE_DIR;
    } else {
      process.env.PI_PACKAGE_DIR = originalPiRoot;
    }
  },
};
globalThis.fetch = async () => {
  throw new Error("Unexpected network in offline Pi probe");
};
/**
 * Shut down the host session, if one was created.
 * @param {PiSession | undefined} session
 * @returns {Promise<void>}
 */
const shutdownSession = async (session) => {
  if (session) {
    await withCleanup(
      async () => {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      },
      () => session.dispose(),
    );
  }
};

/** @param {string} pkg @param {string} from */
function packageDirectory(pkg, from) {
  const manifest = findPackageJSON(pkg, from);
  if (manifest === undefined) {
    throw new Error(`Cannot locate ${pkg} from ${from}.`);
  }
  return dirname(manifest);
}

const root =
  process.argv[2] !== undefined && process.argv[2] !== ""
    ? resolve(process.argv[2])
    : packageDirectory("@earendil-works/pi-coding-agent", import.meta.url);
const hostPackage = /** @type {unknown} */ (
  JSON.parse(await readFile(join(root, "package.json"), "utf8"))
);
assert.ok(isRecord(hostPackage), "Host package.json must be an object");
assert.ok(typeof hostPackage.version === "string", "Host package.json version must be a string");
process.env.PI_PACKAGE_DIR = root;
const ai = packageDirectory(
  "@earendil-works/pi-ai",
  pathToFileURL(join(root, "package.json")).href,
);
/**
 * @param {string} file
 * @returns {Promise<PiPublic>}
 */
const loadPi = (file) => import(pathToFileURL(join(root, file)).href);
/**
 * @param {string} file
 * @returns {Promise<PiAiPublic>}
 */
const loadAi = (file) => import(pathToFileURL(join(ai, file)).href);
const {
  createAgentSession,
  convertToLlm,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} = await loadPi("dist/index.js");
const {
  fauxProvider,
  fauxAssistantMessage,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  normalizeContext,
} = await loadAi("dist/index.js");
/**
 * @returns {Promise<typeof import("@earendil-works/pi-ai/providers/openai")>}
 */
const loadOpenAiProvider = () => import(pathToFileURL(join(ai, "dist/providers/openai.js")).href);
/**
 * @returns {Promise<typeof import("@earendil-works/pi-ai/providers/openai-codex")>}
 */
const loadOpenAiCodexProvider = () =>
  import(pathToFileURL(join(ai, "dist/providers/openai-codex.js")).href);
const { openaiProvider } = await loadOpenAiProvider();
const { openaiCodexProvider } = await loadOpenAiCodexProvider();
const packageRoot =
  process.argv[3] !== undefined && process.argv[3] !== ""
    ? resolve(process.argv[3])
    : fileURLToPath(new URL("../", import.meta.url));

const scratch = await mkdtemp(join(tmpdir(), "macuse-host-"));
/** @type {PiSession | undefined} */
let session;
let probeSucceeded = false;
try {
  // Native ESM helpers resolve physical peers, not the host loader's TS aliases.
  // Copy unchanged sources into a disposable selected-host consumer; never
  // replace dependencies in the source checkout or selected host.
  for (const path of ["dist", "lib", "package.json"]) {
    await cp(join(packageRoot, path), join(scratch, path), { recursive: true });
  }
  /** @param {string} pkg */
  const resolveHostPkg = (pkg) =>
    packageDirectory(pkg, pathToFileURL(join(root, "package.json")).href);
  /** @type {[string, string][]} */
  const links = [
    ["@earendil-works/pi-coding-agent", root],
    ["@earendil-works/pi-ai", ai],
    ["@earendil-works/pi-tui", resolveHostPkg("@earendil-works/pi-tui")],
    // Leave typebox to the host loader, as on a Git install without development peers.
  ];
  for (const [name, target] of links) {
    const link = join(scratch, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(target, link, "dir");
  }
  const faux = fauxProvider({
    provider: "macuse-image-probe",
    tokensPerSecond: 1000000,
    models: [{ id: "fixture", input: ["text", "image"] }],
  });
  faux.setResponses([
    fauxAssistantMessage(
      [
        call,
        { ...call, id: "call_redacted|fc_redacted" },
        { ...call, id: "call_text_redacted|fc_text_redacted" },
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Observed synthetic image"),
  ]);
  const credentials = new InMemoryCredentialStore();
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.refresh({ providers: [faux.provider.id], allowNetwork: false });
  /** @type {ToolDefinition[]} */
  const tools = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: scratch,
    agentDir: scratch,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    additionalExtensionPaths: [join(scratch, "dist/extensions/macuse.js")],
    extensionFactories: [
      (pi) => {
        pi.on("tool_result", (event) => {
          if (event.toolCallId === "call_redacted|fc_redacted") {
            return { content: redacted };
          }
          if (event.toolCallId === "call_text_redacted|fc_text_redacted") {
            /** @type {ContentBlock[]} */
            const replaced = [{ type: "text", text: "Redacted text" }, originalImage];
            return { content: replaced };
          }
          return;
        });
      },
    ],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  for (const tool of collectHostTools(resourceLoader.getExtensions().extensions)) {
    tools.push(tool);
    // Replace only desktop execution; the selected host loads real hooks and image helpers.
    if (tool.name === "macuse_observe") {
      tool.execute = async () => structuredClone({ content, details });
    }
  }
  checkRegisteredTools(tools);
  const sm = SessionManager.create(scratch, scratch);
  ({ session } = await createAgentSession({
    cwd: scratch,
    agentDir: scratch,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    sessionManager: sm,
    tools: ["macuse_observe"],
    settingsManager: SettingsManager.inMemory({
      images: { autoResize: true },
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
  }));
  await session.bindExtensions({
    onError: (error) => {
      throw new Error(error.error);
    },
  });
  await session.prompt("Return the controlled synthetic image.");
  const normalized = session.messages.find(
    (message) => message.role === "toolResult" && message.toolName === "macuse_observe",
  );
  assert.ok(normalized !== undefined, "Native tool execution must produce a result");
  assert.ok(
    normalized.role === "toolResult",
    "Native tool execution must produce a toolResult message",
  );
  assert.equal(normalized.isError, true, "Actual host did not apply macuse partial-failure hook");
  const resizedImage = normalized.content.find(isImageBlock);
  if (resizedImage === undefined) {
    assert.fail("Resized image block expected");
  }
  const normalizedImageData = resizedImage.data;
  assert.notEqual(
    resizedImage.data,
    originalImage.data,
    "Fixture must exercise actual host resizing",
  );
  const normalizedDetails = normalized.details;
  assert.ok(isRecord(normalizedDetails), "Normalized tool result must carry macuse details");
  const normalizedMacuse = normalizedDetails.macuse;
  assert.ok(isRecord(normalizedMacuse), "Normalized macuse details missing");
  assert.equal(normalizedMacuse.originalContent, undefined);
  const originalImages = normalizedMacuse.originalImages;
  assert.ok(isUnknownArray(originalImages), "Normalized macuse originalImages missing");
  const firstOriginal = originalImages[0];
  assert.ok(isRecord(firstOriginal), "Normalized macuse originalImages[0] missing");
  assert.equal(firstOriginal.data, originalImage.data);
  assert.equal(
    JSON.stringify(normalized).split(originalImage.data).length - 1,
    1,
    "Original bytes must serialize once",
  );
  for (const result of session.messages.filter(
    (message) => message.role === "toolResult" && message.toolCallId.includes("redacted"),
  )) {
    assert.ok(result.role === "toolResult", "Redaction filter must keep toolResult messages");
    const redactedDetails = result.details;
    assert.ok(isRecord(redactedDetails), "Redacted result must carry details");
    const redactedMacuse = redactedDetails.macuse;
    assert.ok(isRecord(redactedMacuse), "Redacted result must carry macuse details");
    assert.equal(redactedMacuse.originalContent, undefined);
    assert.equal(
      redactedMacuse.originalImages,
      undefined,
      "A later tool_result redaction is not attributable to Pi resizing",
    );
  }
  const runner = session.extensionRunner;
  /** @type {Record<string, unknown>[]} */
  const requests = [];
  /** @type {typeof fetch} */
  const fakeFetch = async (_url, init) => {
    const raw = init?.body;
    assert.ok(isRequestBody(raw), "Fixture request body must be a string, ArrayBuffer, or view");
    let body;
    if (new Headers(init?.headers).get("content-encoding") === "zstd") {
      body = zstdDecompressSync(raw).toString();
    } else if (typeof raw === "string") {
      body = raw;
    } else {
      assert.fail("Fixture request body must be a string when not zstd-compressed");
    }
    const parsedBody = /** @type {unknown} */ (JSON.parse(body));
    assert.ok(isRecord(parsedBody), "Fixture request body must be a JSON object");
    requests.push(parsedBody);
    const event = {
      type: "response.completed",
      response: {
        id: "resp_fixture",
        status: "completed",
        output: [],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    };
    return new Response(
      `event: response.completed\ndata: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const fakeJwt = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline-fixture" } })).toString("base64url")}.fake`;
  /**
   * @param {Record<string, unknown> | undefined} request
   * @param {string} [callId]
   * @returns {Record<string, unknown>}
   */
  const callOutputItem = (request, callId) => {
    if (request === undefined) {
      assert.fail("Fixture request missing");
    }
    const input = isUnknownArray(request.input) ? request.input : [];
    const item = input.find(
      (candidate) =>
        isRecord(candidate) &&
        candidate.type === "function_call_output" &&
        (callId === undefined || candidate.call_id === callId),
    );
    if (item === undefined || !isRecord(item)) {
      assert.fail(`function_call_output ${callId ?? "(first)"} missing`);
    }
    return item;
  };
  /**
   * @param {Record<string, unknown>} item
   * @returns {Record<string, unknown>[]}
   */
  const itemBlocks = (item) => {
    if (!Array.isArray(item.output)) {
      assert.fail("function_call_output output missing");
    }
    return item.output.filter(isRecord);
  };
  const messages = sm.buildSessionContext().messages;
  /**
   * @template {string} TApi
   * @param {import("@earendil-works/pi-ai").Provider<TApi>} adapter
   * @param {import("@earendil-works/pi-ai").Model<TApi>} current
   * @param {string} auth
   * @param {AgentMessage[]} baseMessages
   * @returns {Promise<Record<string, unknown> | undefined>}
   */
  const send = async (adapter, current, auth, baseMessages) => {
    const contextMessages = await runner.emitContext(baseMessages);
    const response = await adapter
      .streamSimple(
        current,
        normalizeContext({
          systemPrompt: "Offline test",
          tools: tools.filter((t) => t.exposure === "direct"),
          messages: convertToLlm(contextMessages),
        }),
        {
          apiKey: auth,
          transport: "sse",
          maxRetries: 0,
          fetch: fakeFetch,
          reasoning: "low",
          onPayload: (payload) => runner.emitBeforeProviderRequest(payload),
        },
      )
      .result();
    assert.equal(response.stopReason, "stop", response.errorMessage);
    return requests.at(-1);
  };
  const openai = openaiProvider();
  const topLevelModel = openai.getModels().find((model) => model.id === "gpt-4.1");
  assert.ok(topLevelModel !== undefined, "Installed host has no GPT-4.1 catalog model");
  await modelRuntime.setRuntimeApiKey(topLevelModel.provider, "offline-only");
  await session.setModel(topLevelModel);
  const topLevelPayload = await send(openai, topLevelModel, "offline-only", messages);
  assert.ok(topLevelPayload !== undefined, "Missing GPT-4.1 fixture request");
  checkResponsesTools(topLevelPayload, topLevelModel.api, false);

  const responsesApis = new Set(["openai-responses", "openai-codex-responses"]);
  /** @type {Record<string, unknown> | undefined} */
  let payload;
  for (const adapter of [openai, openaiCodexProvider()]) {
    const visionModels = adapter
      .getModels()
      .filter((model) => responsesApis.has(model.api) && model.input.includes("image"));
    // Prefer Astra when present; otherwise use the first Responses image model in the catalog.
    const current = visionModels.find((model) => model.id === "gpt-6.3-astra") ?? visionModels[0];
    assert.ok(current !== undefined, `Installed host has no ${adapter.id} Responses image model`);
    const { api, provider } = current;
    const auth = api === "openai-responses" ? "offline-only" : fakeJwt;
    if (api === "openai-responses") {
      await modelRuntime.setRuntimeApiKey(provider, auth);
    } else {
      await credentials.modify(provider, async () => ({
        type: "oauth",
        access: fakeJwt,
        refresh: "offline-only",
        expires: Date.now() + 3600000,
      }));
    }
    await session.setModel(current);
    payload = await send(adapter, current, auth, messages);
    if (payload === undefined) {
      assert.fail("Fixture request missing");
    }
    checkResponsesTools(
      payload,
      api,
      current.compat?.supportsAdditionalTools === true &&
        current.compat.supportsMidConvoSystemMessages === true,
    );
    const output = callOutputItem(payload);
    const outputImage = itemBlocks(output).find((p) => p.type === "input_image");
    if (outputImage === undefined) {
      assert.fail("input_image part missing");
    }
    assert.equal(outputImage.image_url, `data:image/png;base64,${originalImage.data}`);
    assert.equal(outputImage.detail, "auto");
    assert.equal(JSON.stringify(output).includes("displayed at"), false);
    const signature = fauxAssistantMessage({
      type: "thinking",
      thinking: "",
      thinkingSignature: JSON.stringify({
        type: "reasoning",
        id: "rs_fixture",
        summary: [],
        encrypted_content: "signed",
      }),
    });
    // A signed history comes from this adapter. Foreign calls get new item IDs.
    const identity = { api, provider, model: current.id };
    const history = messages.map((message) =>
      message.role === "assistant" ? { ...message, ...identity } : message,
    );
    const signed = { ...signature, ...identity };
    const grouped = await send(adapter, current, auth, [...history, signed]);
    expectDeepSame(itemBlocks(callOutputItem(grouped)), [
      { type: "input_text", text: "Controlled synthetic image\nObservation footer" },
      outputImage,
    ]);
    const ordered = {
      ...signed,
      openaiResponsesReplay: {
        contentLength: 1,
        timingItems: [],
        interleavedToolOutputs: [call.id],
      },
    };
    const replay = await send(adapter, current, auth, [...history, ordered]);
    expectDeepSame(itemBlocks(callOutputItem(replay)), itemBlocks(output));
    const redactedItem = callOutputItem(payload, "call_redacted");
    const redactedImage = itemBlocks(redactedItem).find((part) => part.type === "input_image");
    if (redactedImage === undefined) {
      assert.fail("Redacted input_image part missing");
    }
    const redactedImageBlock = redacted[1];
    if (redactedImageBlock === undefined || redactedImageBlock.type !== "image") {
      assert.fail("Redacted fixture image missing");
    }
    assert.equal(redactedImage.image_url, `data:image/png;base64,${redactedImageBlock.data}`);
    const redactedText = itemBlocks(redactedItem).find((part) => part.type === "input_text");
    if (redactedText === undefined) {
      assert.fail("Redacted input_text part missing");
    }
    assert.equal(redactedText.text, "Redacted screenshot");
    const textRedactedItem = callOutputItem(payload, "call_text_redacted");
    const textRedactedText = itemBlocks(textRedactedItem).find(
      (part) => part.type === "input_text",
    );
    if (textRedactedText === undefined) {
      assert.fail("Redacted text input_text part missing");
    }
    assert.equal(
      typeof textRedactedText.text === "string" &&
        textRedactedText.text.startsWith("Redacted text"),
      true,
    );
    /**
     * A different wire identity for the same result must not restore originals.
     * @param {{ timestamp: number } | { toolCallId: string }} replacement
     * @returns {Promise<void>}
     */
    const verifyChangedIdentity = async (replacement) => {
      const changedIdentity = await send(
        adapter,
        current,
        auth,
        messages.map((message) =>
          message.role === "toolResult" && message.toolCallId === normalized.toolCallId
            ? { ...message, ...replacement }
            : message,
        ),
      );
      const changedItem = callOutputItem(changedIdentity, "call_image");
      const changedImage = itemBlocks(changedItem).find((part) => part.type === "input_image");
      if (changedImage === undefined) {
        assert.fail("Changed-identity input_image part missing");
      }
      assert.equal(
        changedImage.image_url,
        `data:${resizedImage.mimeType};base64,${normalizedImageData}`,
        "Different full result identity must not restore originals",
      );
    };
    for (const replacement of [
      { timestamp: normalized.timestamp + 1 },
      { toolCallId: "call_image|fc_other" },
    ]) {
      await verifyChangedIdentity(replacement);
    }
    const filtered = await send(
      adapter,
      current,
      auth,
      messages.map((message) =>
        message.role === "toolResult"
          ? Object.assign({}, message, {
              content: [{ type: "text", text: "Image removed by host policy" }],
            })
          : message,
      ),
    );
    assert.equal(JSON.stringify(filtered).includes("input_image"), false);
    const originalLeaf = sm.getLeafId();
    if (originalLeaf === null) {
      assert.fail("Session leaf missing before branch");
    }
    const resultEntry = sm
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "toolResult");
    if (resultEntry === undefined) {
      assert.fail("toolResult session entry missing");
    }
    sm.appendContextEdit(resultEntry.id, {
      content: [{ type: "text", text: "Image removed by persisted context edit" }],
    });
    const edited = await send(adapter, current, auth, sm.buildSessionContext().messages);
    assert.equal(
      JSON.stringify(callOutputItem(edited, "call_image")).includes("input_image"),
      false,
    );
    const editedLeaf = sm.getLeafId();
    sm.branch(originalLeaf);
    await runner.emit({ type: "session_tree", oldLeafId: editedLeaf, newLeafId: originalLeaf });
    const branched = await send(adapter, current, auth, sm.buildSessionContext().messages);
    const branchedImage = itemBlocks(callOutputItem(branched)).find(
      (p) => p.type === "input_image",
    );
    if (branchedImage === undefined) {
      assert.fail("Branched input_image part missing");
    }
    assert.equal(branchedImage.image_url, `data:image/png;base64,${originalImage.data}`);
    await runner.emit({ type: "session_start", reason: "resume" });
    const resumed = await send(adapter, current, auth, sm.buildSessionContext().messages);
    const resumedImage = itemBlocks(callOutputItem(resumed)).find((p) => p.type === "input_image");
    if (resumedImage === undefined) {
      assert.fail("Resumed input_image part missing");
    }
    assert.equal(resumedImage.image_url, `data:image/png;base64,${originalImage.data}`);
  }
  sm.appendCompaction("Synthetic retained-none boundary", null, 100);
  await runner.emitContext(sm.buildSessionContext().messages);
  assert.equal(
    await runner.emitBeforeProviderRequest(requests.at(-1)),
    requests.at(-1),
    "A post-handler retain-none draft cannot restore old images",
  );
  console.log(
    JSON.stringify({
      host: root,
      version: hostPackage.version,
      ok: true,
      checks: [
        "actual tool execution and tool_result error flag",
        "actual oversized-image normalization and single-copy originals",
        "later tool_result image/text redactions preserved",
        "full call ID and timestamp correlation",
        "both Responses adapters restore matching original bytes",
        "five direct tool schemas preserved with provider-supported strict sampling",
        "image-removal policy and persisted edit honored",
        "branch/resume exact-byte restoration",
        "post-handler retain-none compaction",
      ],
      mockRequests: requests.length,
    }),
  );
  probeSucceeded = true;
} finally {
  const cleanup = withCleanup(
    () => shutdownSession(session),
    () => rm(scratch, { recursive: true, force: true }),
  );
  if (probeSucceeded) {
    await cleanup;
  } else {
    await cleanup.catch((/** @type {unknown} */ error) => console.error(error));
  }
}
