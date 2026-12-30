// Child entry point. Every distribution gets its own module cache, Home, and temporary state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { dirname, join, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { satisfies } from "semver";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { primaryTools, recordingTools } from "../lib/tools.mjs";
import { screenshotData } from "./tests/native-stream-fixture.mjs";
import { expectDeepEqual } from "./validate-assert.mjs";

/** @typedef {Record<string, unknown>} Fields */

/** @param {unknown} value */
function string(value) {
  assert.ok(typeof value === "string", `Expected string, got ${String(value)}`);
  return value;
}

/** @param {unknown} value */
function record(value) {
  assert.ok(isObject(value), "Expected a host object");
  return value;
}

/** @param {unknown} value */
function records(value) {
  assert.ok(isUnknownArray(value), "Expected a host array");
  return value.map(record);
}

/** @param {unknown} value @returns {value is (...args: unknown[]) => unknown} */
function callable(value) {
  return typeof value === "function";
}

/** @param {unknown} target @param {string} key @param {...unknown} args */
function call(target, key, ...args) {
  assert.ok((typeof target === "object" && target !== null) || typeof target === "function");
  const method = /** @type {unknown} */ (Reflect.get(target, key));
  assert.ok(callable(method), `Missing host method ${key}`);
  return method.apply(target, args);
}

const repo = realpathSync(join(import.meta.dirname, ".."));
const cell = Number(process.argv[2]);
const root = string(process.argv[3]);
const ancestor = string(process.argv[4]);
const scratch = string(process.argv[5]);
const expectedVersion = string(process.argv[6]);
assert.ok(root === ancestor || root.startsWith(ancestor + sep));
const eager = primaryTools.map(({ name }) => name);
const deferred = recordingTools.map(({ name }) => name);
assert.equal(eager.length, 5);
assert.equal(deferred.length, 3);
const all = [...eager, ...deferred].sort();

globalThis.fetch = async () => {
  throw new Error("Network request during offline verification");
};

/** @param {string} path */
async function load(path) {
  assert.ok(realpathSync(path) === path, `Unexpected module redirect: ${path}`);
  const loaded = /** @type {unknown} */ (await import(pathToFileURL(path).href));
  return record(loaded);
}

/** @param {string} name */
function dependency(name) {
  const manifest = realpathSync(
    string(findPackageJSON(`@earendil-works/${name}`, join(root, "package.json"))),
  );
  assert.ok(manifest.startsWith(ancestor + sep), `Wrong distribution: ${manifest}`);
  const pkg = record(JSON.parse(readFileSync(manifest, "utf8")));
  assert.equal(pkg["name"], `@earendil-works/${name}`);
  return { realpath: dirname(manifest), version: string(pkg["version"]) };
}

// {} satisfies Pi's wire schema. Macuse's own semantic validator must reject it
// before dispatch; actions:[] would instead be rejected by the host's minItems.
const invalid = {};
const validationMessage = "macuse_act requires exactly one of action or actions.";

/**
 * @template T
 * @param {() => Promise<T>} run
 * @param {(failed: boolean) => Promise<void>} teardown
 * @returns {Promise<T>}
 */
async function runWithTeardown(run, teardown) {
  /** @type {T} */
  let result;
  try {
    result = await run();
  } catch (primaryError) {
    try {
      await teardown(true);
    } catch (teardownError) {
      throw new AggregateError(
        [primaryError, teardownError],
        "Primary failure and teardown failure",
        { cause: teardownError },
      );
    }
    throw primaryError;
  }
  await teardown(false);
  return result;
}

async function connectedMac() {
  const sdk = dependency("pi-coding-agent");
  assert.ok(sdk.version === expectedVersion, `Unexpected device Pi SDK ${sdk.version}`);
  const device = await load(join(root, "tool-host.mjs"));
  const extension = join(repo, "dist/extensions/macuse.js");
  const host = await call(
    device,
    "toolHost",
    { cwd: scratch, tools: all, extensions: [extension] },
    scratch,
  );
  return runWithTeardown(
    async () => {
      const names = records(record(host)["declarations"])
        .map((tool) => string(tool["name"]))
        .sort();
      assert.deepEqual(names, all);
      const response = record(
        await call(host, "execute", {
          id: "offline-validation",
          tool: "macuse_act",
          argsJson: JSON.stringify(invalid),
        }),
      );
      assert.equal(response["status"], "failed", JSON.stringify(response));
      const text = records(response["content"])
        .map((part) => string(part["text"]))
        .join("\n");
      assert.ok(text.includes(validationMessage), text);
      return { sdk, names, status: response["status"], text, shutdown: "closed" };
    },
    async (failed) => {
      await call(host, "close");
      if (!failed) {
        await setImmediate();
        const handles = process
          .getActiveResourcesInfo()
          .filter((name) => !["PipeWrap", "TTYWrap"].includes(name));
        assert.deepEqual(handles, [], "Connected Mac left active resources after session_shutdown");
      }
    },
  );
}

function stagePlugin() {
  const stage = join(scratch, "package");
  for (const path of [
    "package.json",
    "tsconfig.json",
    "roam",
    "lib",
    "dist",
    "skills",
    "browser",
    "native",
    "tools",
  ]) {
    cpSync(join(repo, path), join(stage, path), { recursive: true });
  }
  // Keep dependencies outside the staged package, so Chord sees a single plugin region.
  const scope = join(scratch, "node_modules/@earendil-works");
  mkdirSync(scope, { recursive: true });
  symlinkSync(
    join(repo, "node_modules/@earendil-works/pi-schema"),
    join(scope, "pi-schema"),
    "dir",
  );
  const manifest = record(JSON.parse(readFileSync(join(stage, "roam/plugin.json"), "utf8")));
  assert.equal(manifest["name"], "fitchmultz.macuse");
  // chord.plugins declares roam/ relative to the package. The package is the
  // plugin root so that Chord can also bundle its sibling lib/durable/core.mjs.
  return { plugin: stage, cliCheck: runRoamCliCheck(stage) };
}

/** @param {string} stage */
function runRoamCliCheck(stage) {
  const { engines } = record(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
  const { node } = isObject(engines) ? engines : {};
  const range = typeof node === "string" ? node.trim() : "";
  if (range === "" || satisfies(process.versions.node, range)) {
    return { skipped: false, findings: checkPlugin(stage) };
  }
  return { skipped: true, reason: `Node ${process.versions.node} does not satisfy ${range}` };
}

/** @param {string} stage @returns {Fields[]} */
function checkPlugin(stage) {
  const cli = join(root, "dist/pi-roam.js");
  assert.ok(realpathSync(cli) === cli);
  const result = spawnSync(process.execPath, [cli, "plugin", "check", stage, "--json"], {
    cwd: stage,
    encoding: "utf8",
    timeout: 45_000,
  });
  const detail = [result.error?.message ?? result.signal, result.stdout, result.stderr]
    .filter((part) => typeof part === "string" && part.trim() !== "")
    .join("\n");
  assert.equal(result.status, 0, detail);
  const findings = records(JSON.parse(result.stdout));
  assert.deepEqual(findings, []);
  return findings;
}

/** @param {Fields} ai @param {string} name @param {Fields} args @param {string} id */
function toolMessage(ai, name, args, id) {
  const toolCall = call(ai, "fauxToolCall", name, args, { id });
  return call(ai, "fauxAssistantMessage", [toolCall], { stopReason: "toolUse" });
}

/** @param {Fields} ai */
function done(ai) {
  return call(ai, "fauxAssistantMessage", [call(ai, "fauxText", "done")]);
}

/** @param {unknown} conversation @param {unknown} context @param {string} id */
async function resultFor(conversation, context, id) {
  const page = record(await call(conversation, "entries", {}, 500, undefined, context));
  const matches = records(page["items"])
    .filter(({ kind }) => kind === "pi.tool-result")
    .flatMap(({ model }) => records(model))
    .filter(({ toolCallId }) => toolCallId === id);
  assert.equal(matches.length, 1, `Expected one committed result for ${id}`);
  return record(matches[0]);
}

/**
 * @param {unknown} harness
 * @param {Fields} worker
 * @param {Fields} ai
 * @param {unknown} context
 * @param {boolean} expectToolSearch
 * @param {string} id
 */
async function probeRoam(harness, worker, ai, context, expectToolSearch, id) {
  const namespace = "fitchmultz__macuse";
  const code = `const namespace = ${JSON.stringify(namespace)};
const { tools: names } = await describeNamespace(namespace);
const declarations = await api(namespace);
const matches = await searchTools("macuse_act", { namespace });
return JSON.stringify({
  names,
  declared: names.filter(name => declarations.includes(name)),
  found: matches.some(({ name }) => name === "macuse_act"),
  result: await tools.macuse_act(${JSON.stringify(invalid)}),
});`;
  /** @type {Set<string>} */
  const offered = new Set();
  // Check outside the faux response factory so a mismatch is reported as a test failure.
  const initial = { toolSearch: false };
  const searchId = `${id}-search`;
  const search = toolMessage(worker, "tool_search", { query: "macuse_act", namespace }, searchId);
  const script = toolMessage(worker, "codemode", { code }, id);
  /** @param {unknown} request */
  const captureOfferedTools = (request) => {
    for (const { name } of records(call(ai, "getCurrentTools", record(request)["messages"]))) {
      offered.add(string(name));
    }
  };
  /** @param {unknown} request */
  const first = (request) => {
    captureOfferedTools(request);
    initial.toolSearch = offered.has("tool_search");
    return expectToolSearch ? search : script;
  };
  /** @param {unknown} request */
  const afterSearch = (request) => {
    captureOfferedTools(request);
    return script;
  };
  /** @param {unknown} request */
  const answer = (request) => {
    captureOfferedTools(request);
    return done(worker);
  };
  call(harness, "respond", expectToolSearch ? [first, afterSearch, answer] : [first, answer]);
  const settled = record(await call(harness, "ask", id, context));
  const { toolSearch } = initial;
  assert.ok(
    toolSearch === expectToolSearch,
    `${id}: expected tool_search ${expectToolSearch ? "present" : "absent"} on the initial request`,
  );
  assert.equal(settled["status"], "done", JSON.stringify(settled));
  const direct = [...offered].filter((tool) => tool.startsWith("macuse_")).sort();
  assert.deepEqual(direct, []);
  assert.ok(offered.has("codemode"));
  const sections = call(harness, "sections");
  const guidance = string(call(sections, "get", "macos"));
  assert.match(guidance, /api\("fitchmultz__macuse"\)/u);
  assert.match(guidance, /No TCC edits or profile copies\./u);
  assert.doesNotMatch(guidance, /tool_search|\/macuse-setup/u);
  const skills = string(call(sections, "get", "skills") ?? "");
  if (cell === 6) {
    assert.match(skills, /<name>macuse<\/name>/u);
    assert.match(guidance, /Read the macuse skill/u);
    assert.doesNotMatch(guidance, /Never replay dispatched/u);
  } else {
    assert.doesNotMatch(skills, /<name>macuse<\/name>/u);
    assert.doesNotMatch(guidance, /Read the macuse skill/u);
    assert.match(guidance, /Never replay dispatched/u);
  }
  const opened = record(await call(harness, "harness", context));
  const conversation = await call(opened["durable"], "root", context);
  if (expectToolSearch) {
    const result = await resultFor(conversation, context, searchId);
    assert.equal(result["isError"], false, JSON.stringify(result));
    assert.match(string(records(result["content"]).at(-1)?.["text"]), /tools\.macuse_act/u);
  }
  const response = await resultFor(conversation, context, id);
  assert.equal(response["isError"], false, JSON.stringify(response));
  const { names, declared, found, result } = record(
    JSON.parse(string(records(response["content"]).at(-1)?.["text"])),
  );
  assert.ok(isUnknownArray(names));
  const codeMode = names.map(string).sort();
  assert.deepEqual(codeMode, all);
  assert.ok(isUnknownArray(declared));
  assert.deepEqual(declared.map(string).sort(), all);
  assert.equal(found, true);
  const evidence = record(result);
  assert.equal(evidence["isError"], true);
  assert.equal(record(evidence["error"])["message"], validationMessage);
  assert.equal(evidence["outcome"], "not_dispatched");
  assert.equal(evidence["dispatched"], false);
  return { direct, codeMode, toolSearch, outcome: evidence["outcome"] };
}

/** @param {string} stage @param {Fields} api */
async function verifyWebFacet(stage, api) {
  const src = join(root, "dist/src");
  const app = join(src, "app.js");
  const kinds = record((await load(app))["KINDS"]);
  const discovery = await load(join(src, "repository-discovery.js"));
  const chord = await load(join(dependency("chord").realpath, "dist/node/plugins/index.js"));
  const context = api["BACKGROUND_CONTEXT"];
  const { plugins, problems } = record(
    await call(discovery, "discoverOneRepository", stage, Object.keys(kinds), context),
  );
  assert.deepEqual(problems, []);
  const found = records(plugins);
  assert.equal(found.length, 1);
  const plugin = record(found[0]);
  assert.equal(record(plugin["facets"])["web"], join(stage, "roam/web.tsx"));
  const options = {
    ...record(kinds["web"]),
    api: (await load(join(src, "install.js")))["PLUGIN_API"],
    hostExports: (await load(join(src, "api/v1/testing/host-exports.js")))["HOST_EXPORTS"],
    plugins,
  };
  const built = record(await call(chord, "buildFacet", plugin, "web", options, context));
  assert.equal(built["kind"], "script", JSON.stringify(built["errors"]));
  const req = createRequire(app);
  const hostPackages = {
    react: await load(req.resolve("react")),
    "react/jsx-runtime": await load(req.resolve("react/jsx-runtime")),
    "@earendil-works/elanor-react": await load(
      join(dependency("elanor-react").realpath, "dist/index.js"),
    ),
    "@earendil-works/pi-roam/v1": api,
    "@earendil-works/pi-roam/v1/web": await load(join(src, "api/v1/web.js")),
  };
  const facet = call(chord, "evaluateFacet", built, { plugin, hostPackages });
  /** @type {Map<string, unknown>} */
  const registries = new Map();
  await call(
    facet,
    "setup",
    {},
    {
      /** @param {Fields} registry @param {unknown} values */
      contribute(registry, values) {
        registries.set(string(registry["name"]), values);
      },
    },
  );
  const cards = records(registries.get("pi.transcript.tool-cards"))
    .map(({ tool, card }) => {
      assert.ok(callable(record(card)["describe"]));
      return string(tool);
    })
    .sort();
  assert.deepEqual(cards, all);
  const translations = records(registries.get("chord.translations")).map(
    ({ namespace, locale, messages }) => {
      assert.equal(namespace, "fitchmultz.macuse");
      assert.ok(callable(record(messages)["headline"]));
      return { namespace, locale: string(locale) };
    },
  );
  assert.ok(translations.some(({ locale }) => locale === "en"));
  return { cards, translations };
}

/** @param {{ expectToolSearch: boolean }} options */
async function roam({ expectToolSearch }) {
  const { plugin, cliCheck } = stagePlugin();
  const api = join(root, "dist/src/api/v1");
  const ai = await load(join(dependency("pi-ai").realpath, "dist/index.js"));
  const host = await load(join(api, "index.js"));
  const { BACKGROUND_CONTEXT: context } = host;
  const web = await verifyWebFacet(plugin, host);
  const worker = await load(join(api, "worker.js"));
  const testing = await load(join(api, "testing.js"));
  const server = await call(
    testing,
    "testServer",
    { plugins: [plugin, testing["TEST_MODEL_PROVIDER"]] },
    context,
  );
  return runWithTeardown(
    async () => {
      const plugins = [
        plugin,
        ...["environments", "mentions", "prompt"].map((name) =>
          call(testing, "builtInPlugin", name),
        ),
      ];
      const harness = await call(
        testing,
        "testHarness",
        server,
        { plugins, settings: "agent thing" },
        context,
      );
      return runWithTeardown(
        async () => {
          /** @param {string} id */
          const probe = (id) => probeRoam(harness, worker, ai, context, expectToolSearch, id);
          const before = await probe("before-restart");
          await call(harness, "restart", context);
          const after = await probe("after-restart");
          assert.ok(isDeepStrictEqual(after, before), "Roam exposure changed after restart");
          return { plugin: "fitchmultz.macuse", cliCheck, web, ...before, restart: "passed" };
        },
        async (failed) => {
          await call(harness, "close", context);
          if (!failed) {
            assert.deepEqual(record(harness)["errors"], []);
          }
        },
      );
    },
    async (failed) => {
      await call(server, "close", context);
      if (!failed) {
        assert.deepEqual(record(server)["errors"], []);
      }
    },
  );
}

async function durableModules() {
  const ai = dependency("pi-ai");
  const chord = dependency("chord");
  const schema = dependency("pi-schema");
  assert.ok(ai.version === expectedVersion, `Unexpected pi-ai ${ai.version}`);
  assert.ok(schema.version === expectedVersion, `Unexpected pi-schema ${schema.version}`);
  const entry = join(repo, "dist/durable/index.js");
  const ctx = await load(join(chord.realpath, "dist/context/index.js"));
  assert.ok(ctx["BACKGROUND_CONTEXT"] !== undefined);
  return {
    graph: { ai, chord, schema, entry },
    context: ctx["BACKGROUND_CONTEXT"],
    ai: await load(join(ai.realpath, "dist/index.js")),
    durable: await load(join(root, "dist/index.js")),
    sqlite: await load(join(root, "dist/storage/sqlite/node.js")),
    node: await load(join(root, "dist/env/node.js")),
    macuse: await load(entry),
  };
}

/** @typedef {Awaited<ReturnType<typeof durableModules>>} Modules */

/** @param {string} browserId @param {string[]} tabIds */
function browser(browserId, tabIds) {
  return {
    browserId,
    browser: "Brave",
    extensionVersion: null,
    versionSkew: null,
    installation: "unknown",
    supportedActions: ["page_read"],
    tabs: tabIds.map((tabId, index) => ({
      tabId,
      index: index + 1,
      title: "Offline",
      url: "about:blank",
      selected: index === 0,
      browserWindowId: 1,
    })),
  };
}

const source = {
  windows: [{ windowId: 42 }],
  browsers: [browser("b0", ["7"])],
};
const destination = {
  windows: [{ windowId: 42 }, { windowId: 99 }],
  browsers: [browser("b1", ["7", "12"]), browser("b2", ["20"])],
};
const image = { type: "image", mimeType: "image/png", data: screenshotData };

/** @param {string} hostId @param {string} tool @param {typeof source} inventory @param {boolean} active */
function offlineResult(hostId, tool, inventory, active) {
  /** @type {Fields} */
  let targets = {};
  if (tool === "macuse_list") {
    targets = inventory;
  }
  if (tool === "macuse_observe") {
    targets = { window: { windowId: 42 }, snapshotId: `snapshot-${hostId}` };
  }
  if (tool.startsWith("macuse_record_")) {
    targets = { active, sessionId: "offline" };
  }
  const content = [{ type: "text", text: `offline ${tool}` }];
  const structuredContent = {
    tool,
    isError: false,
    dispatched: true,
    outcome: null,
    error: null,
    steps: [],
    completedCount: null,
    totalCount: null,
    savedImage: null,
    ...targets,
  };
  return {
    content: tool === "macuse_observe" ? [...content, image] : content,
    details: { macuse: { tool, ...targets } },
    structuredContent,
    isError: false,
  };
}

// Only the Macuse session is synthetic. The Harness owns execution, cancellation,
// retries, checkpoints, and the SQLite transaction that commits each result.
/** @param {string} hostId */
function fixture(hostId) {
  /** @type {string[]} */
  const calls = [];
  let inventory = hostId === "mac-1" ? source : destination;
  /** @type {Fields | undefined} */
  let lastInput;
  let stops = 0;
  let blockedTool = "";
  /** @type {PromiseWithResolvers<void>} */
  const started = Promise.withResolvers();
  const createSession = () => ({
    active: false,
    /** @param {string} tool @param {Fields} params @param {{signal: AbortSignal}} options */
    async callTool(tool, params, options) {
      calls.push(tool);
      lastInput = structuredClone(params);
      if (tool === blockedTool) {
        started.resolve();
        const { signal } = options;
        signal.throwIfAborted();
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
        signal.throwIfAborted();
      }
      if (tool === "macuse_record_start" || tool === "macuse_record_stop") {
        this.active = tool === "macuse_record_start";
      }
      return offlineResult(hostId, tool, inventory, this.active);
    },
    async stop() {
      stops += 1;
    },
  });
  return {
    calls,
    createSession,
    hostId,
    started: started.promise,
    get lastInput() {
      return lastInput;
    },
    unlinkSecondBrowser() {
      inventory = { ...inventory, browsers: inventory.browsers.slice(0, 1) };
    },
    /** @param {string} name */
    block(name) {
      blockedTool = name;
    },
    get stops() {
      return stops;
    },
  };
}
/** @typedef {ReturnType<typeof fixture>} Fixture */

/** @param {Modules} modules @param {Fields} options */
function install(modules, options) {
  const { durable, macuse } = modules;
  const registry = call(durable, "createRegistry");
  const host = record(call(macuse, "createMacuseDurableHost", durable, options));
  call(registry, "install", host["extension"]);
  const snapshot = call(registry, "snapshot");
  const tools = records(call(snapshot, "tools")).map(({ tool }) => record(tool));
  const sections = records(call(snapshot, "sections"));
  return { registry, tools, sections, controller: record(host["controller"]) };
}

/** @param {Fields[]} tools */
function registrations(tools) {
  const names = tools.map(({ name }) => string(name)).sort();
  assert.ok(isDeepStrictEqual(names, all), JSON.stringify(names));
  for (const tool of tools) {
    const name = string(tool["name"]);
    assert.ok((tool["deferred"] === true) === deferred.some((item) => item === name), name);
    assert.ok(isObject(tool["structuredOutputSchema"]), name);
    if (name === "macuse_act" || name === "macuse_list") {
      assert.equal(tool["replay"], name === "macuse_act" ? "unsafe" : "safe");
    }
  }
}

/** @param {unknown} value @returns {value is new (options: Fields) => Fields} */
function constructor(value) {
  return typeof value === "function";
}

/** @param {Modules} modules @param {Fixture} session */
function runtime(modules, session) {
  const { ai, durable } = modules;
  const { registry, tools, controller } = install(modules, {
    platform: "darwin",
    arch: "arm64",
    hostId: session.hostId,
    createSession: session.createSession,
  });
  registrations(tools);
  /** @type {Map<string, Fields>} */
  const observed = new Map();
  // Model calls keep only output and details in history. Observe structured
  // results via the host's hook and fail on the Harness's own schema reports.
  const hook = call(durable, "hook", durable["ToolTask"], {
    /** @param {Fields} request @param {Fields} result */
    afterTool(request, result) {
      observed.set(string(request["id"]), result);
    },
  });
  call(
    registry,
    "install",
    call(durable, "defineExtension", { name: "offline.observer", hooks: [hook] }),
  );
  const faux = record(call(ai, "fauxProvider", { provider: "faux", models: [{ id: "faux-1" }] }));
  call(faux, "setResponses", [done(ai)]);
  const models = call(ai, "createModels");
  call(models, "setProvider", faux["provider"]);
  const Env = modules.node["NodeExecutionEnv"];
  assert.ok(constructor(Env));
  const environment = new Env({ cwd: scratch });
  assert.equal(environment["id"], "node:local");
  /** @type {unknown[]} */
  const reports = [];
  const options = {
    models,
    registry,
    env: () => environment,
    /** @param {unknown} report */
    onReport(report) {
      reports.push(report);
    },
  };
  return {
    ai,
    tools,
    context: modules.context,
    options,
    controller,
    session,
    faux,
    environment,
    observed,
    reports,
  };
}

/** @typedef {ReturnType<typeof runtime> & {harness: unknown, conversation: unknown}} Opened */
/**
 * @param {Modules} modules
 * @param {Fixture} session
 * @param {(opened: Opened) => Promise<void>} exercise
 */
async function usingHarness(modules, session, exercise) {
  const state = runtime(modules, session);
  const { context } = modules;
  const storage = await call(
    modules.sqlite,
    "openNodeSqliteStorage",
    join(scratch, "harness.sqlite"),
  );
  try {
    const harness = await call(modules.durable["Harness"], "open", storage, state.options, context);
    try {
      const conversation = await call(harness, "root", context, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });
      await exercise({ ...state, harness, conversation });
    } finally {
      await call(harness, "close", context);
    }
  } finally {
    try {
      await call(state.controller, "stopAll");
    } finally {
      await call(storage, "close", context);
    }
  }
  assert.deepEqual(state.reports, []);
  return string(state.controller["runtimeId"]);
}

/** @param {Opened} opened @param {string} id @param {string} name @param {Fields} args */
async function submit(opened, id, name, args) {
  const { faux, ai, conversation, context } = opened;
  call(faux, "setResponses", [toolMessage(ai, name, args, id), done(ai)]);
  return call(conversation, "submit", { type: "input", content: id }, context);
}

/** @param {Opened} opened @param {string} id */
function observedOutput(opened, id) {
  return record(record(opened.observed.get(id))["structuredOutput"]);
}

/**
 * @param {Opened} opened
 * @param {string} id
 * @param {string} name
 * @param {Fields} args
 * @param {string} [expectedError]
 */
async function turn(opened, id, name, args, expectedError) {
  const { conversation, context, session } = opened;
  const count = session.calls.length;
  const submission = await submit(opened, id, name, args);
  const settled = record(await call(submission, "wait", context));
  assert.equal(settled["status"], "done", JSON.stringify(settled));
  const result = await resultFor(conversation, context, id);
  const evidence = JSON.stringify({ id, result });
  assert.equal(result["isError"], expectedError !== undefined, evidence);
  assert.equal(session.calls.length - count, expectedError === undefined ? 1 : 0, evidence);
  const output = observedOutput(opened, id);
  assert.equal(output["tool"], name, evidence);
  if (args["screenshot"] === true) {
    assert.deepEqual(output["image"], image, "The structured result lost its screenshot");
  }
  if (expectedError !== undefined) {
    assert.equal(record(output["error"])["code"], expectedError, evidence);
    assert.equal(output["outcome"], "not_dispatched");
    assert.equal(output["dispatched"], false);
  }
  return result;
}

/** @param {Opened} opened @param {string} name @param {Fields} args */
async function interrupt(opened, name, args) {
  opened.session.block(name);
  const submission = await submit(opened, `crash-${name}`, name, args);
  const outcome = await Promise.race([
    opened.session.started,
    Promise.resolve(call(submission, "wait", opened.context)),
  ]);
  assert.equal(
    outcome,
    undefined,
    `${name} settled before interruption: ${JSON.stringify(outcome)}`,
  );
}

/** @param {Opened} opened @param {string} name */
async function recover(opened, name) {
  const { harness, conversation, context } = opened;
  call(harness, "resume");
  await call(harness, "waitForIdle", context);
  const id = `crash-${name}`;
  const result = await resultFor(conversation, context, id);
  assert.equal(result["isError"], name === "macuse_act", JSON.stringify(result));
  const observed = record(opened.observed.get(id));
  if (name === "macuse_act") {
    assert.ok(records(observed["diagnostics"]).some(({ code }) => code === "interrupted"));
    assert.deepEqual(opened.session.calls, []);
  } else {
    assert.equal(record(observed["structuredOutput"])["tool"], "macuse_list");
    expectDeepEqual(opened.session.calls, ["macuse_list"]);
  }
}

const listArgs = { includeBrowserTabs: true };
const action = { type: "click", x: 10, y: 10 };
const window42 = { windowId: 42, action };
const page = { action: { type: "page_read" } };

/** @param {Opened} opened */
async function enableRecording(opened) {
  const add = opened.tools.filter((tool) => tool["deferred"] === true);
  await call(opened.conversation, "configure", { modelTools: { add } }, opened.context);
}

/** @param {Modules} modules @param {Opened} opened */
async function verifySessionIsolation(modules, opened) {
  const { context, controller, conversation, options } = opened;
  const MemoryStorage = modules.durable["MemoryStorage"];
  assert.ok(constructor(MemoryStorage));
  const storage = new MemoryStorage({});
  try {
    const harness = await call(modules.durable["Harness"], "open", storage, options, context);
    try {
      const other = await call(harness, "root", context, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
      });
      assert.equal(record(conversation)["id"], 1);
      assert.equal(record(other)["id"], 1);
      await turn({ ...opened, harness, conversation: other }, "second-store", "macuse_list", {});
      const keys = call(controller, "activeConversationIds");
      assert.ok(isUnknownArray(keys));
      assert.equal(new Set(keys).size, 2, "Two Harnesses shared one Macuse session");
    } finally {
      await call(harness, "close", context);
    }
  } finally {
    await call(storage, "close", context);
  }

  await turn(opened, "parent-record", "macuse_record_start", {});
  const entries = record(await call(conversation, "entries", {}, 500, undefined, context));
  const at = record(records(entries["items"]).at(-1))["id"];
  const fork = await call(conversation, "fork", at, { ownership: { kind: "ownerless" } }, context);
  const child = { ...opened, conversation: fork };
  // The fork inherits the epoch, but neither the parent’s observations nor its recording.
  await turn(child, "fork-recycled-window", "macuse_act", window42, "stale_snapshot");
  await enableRecording(child);
  await turn(child, "fork-status", "macuse_record_status", {});
  assert.equal(observedOutput(opened, "fork-status")["active"], false);
  await turn(opened, "parent-status", "macuse_record_status", {});
  assert.equal(observedOutput(opened, "parent-status")["active"], true);
  await turn(opened, "parent-stop", "macuse_record_stop", {});
}

/** @param {Modules} modules @param {Opened} opened */
async function crossHost(modules, opened) {
  /** @param {string} id @param {Fields} args @param {string} [error] */
  const act = (id, args, error) => turn(opened, id, "macuse_act", args, error);
  await act("before-list-window", window42, "wrong_host");
  await act("before-list-tab", { ...page, tabId: "7" }, "wrong_host");
  await turn(opened, "inventory-2", "macuse_list", listArgs);
  await act("recycled-window", window42, "wrong_host");
  await act("mismatched-tab", { ...page, browserId: "b1", tabId: "20" }, "wrong_host");
  await act(
    "recycled-tab",
    { browserId: "b1", tabId: "7", action: { type: "page_click", target: { ref: "p1" } } },
    "wrong_host",
  );
  await turn(opened, "fresh-window", "macuse_observe", { windowId: 99 });
  await act("matched-tab", { ...page, browserId: "b1", tabId: "12" });
  const implicit = { ...page, tabId: "12" };
  await act("missing-browser", implicit, "wrong_host");
  const refusal = observedOutput(opened, "missing-browser");
  assert.match(string(record(refusal["error"])["message"]), /browserId/u);
  opened.session.unlinkSecondBrowser();
  await turn(opened, "single-browser", "macuse_list", listArgs);
  await act("unique-tab", implicit);
  assert.deepEqual(opened.session.lastInput, { ...implicit, browserId: "b1" });
  assert.ok(!Object.hasOwn(implicit, "browserId"));
  await turn(opened, "rediscover", "macuse_observe", { windowId: 42 });
  await act("rediscovered-window", window42);
  await verifySessionIsolation(modules, opened);
  const stops = opened.session.stops;
  opened.environment["id"] = "pi.ssh:remote-box";
  await turn(opened, "remote", "macuse_list", {}, "wrong_host");
  assert.ok(opened.session.stops === stops + 1, "Remote execution left the local session open");
}

/** @param {Opened} opened */
async function remainingTools(opened) {
  await turn(opened, "restarted-window", "macuse_act", window42, "stale_snapshot");
  await turn(opened, "reobserve", "macuse_observe", { windowId: 42 });
  await turn(opened, "verified-window", "macuse_act", window42);
  await turn(opened, "wait", "macuse_wait", {
    windowId: 42,
    condition: { kind: "window_present" },
  });
  await turn(opened, "reset", "macuse_reset", {});
  await enableRecording(opened);
  for (const tool of deferred) {
    await turn(opened, `check-${tool}`, tool, {});
  }
}

async function verifyDurable() {
  const modules = await durableModules();
  const linux = install(modules, { platform: "linux", arch: "arm64", hostId: "linux" });
  assert.deepEqual(linux.tools, []);
  assert.deepEqual(linux.sections, []);
  const first = fixture("mac-1");
  const second = fixture("mac-1");
  const third = fixture("mac-1");
  const one = await usingHarness(modules, first, async (opened) => {
    await turn(opened, "inventory-1", "macuse_list", listArgs);
    const observation = await turn(opened, "observe", "macuse_observe", {
      windowId: 42,
      screenshot: true,
    });
    assert.ok(records(observation["content"]).some((part) => isDeepStrictEqual(part, image)));
    await interrupt(opened, "macuse_act", {
      windowId: 42,
      snapshotId: "snapshot-mac-1",
      action: { type: "click", ref: "e1" },
    });
  });
  expectDeepEqual(first.calls, ["macuse_list", "macuse_observe", "macuse_act"]);
  const two = await usingHarness(modules, second, async (opened) => {
    await recover(opened, "macuse_act");
    await turn(
      opened,
      "stale",
      "macuse_act",
      { action, snapshotId: "snapshot-mac-1" },
      "stale_snapshot",
    );
    await interrupt(opened, "macuse_list", listArgs);
  });
  expectDeepEqual(second.calls, ["macuse_list"]);
  const three = await usingHarness(modules, third, async (opened) => {
    await recover(opened, "macuse_list");
    await remainingTools(opened);
  });
  const destinationSession = fixture("mac-2");
  const four = await usingHarness(modules, destinationSession, (opened) =>
    crossHost(modules, opened),
  );
  const exercised = [...new Set([...third.calls, ...destinationSession.calls])].sort();
  assert.ok(isDeepStrictEqual(exercised, all), JSON.stringify(exercised));
  const runtimeIds = [one, two, three, four];
  assert.equal(new Set(runtimeIds).size, 4);
  return {
    graph: modules.graph,
    runtimeIds,
    eager,
    deferred,
    exercised,
    image: "image/png",
    schemaReports: 0,
    interrupted: {
      macuse_act: { dispatches: 1, replays: 0 },
      macuse_list: { dispatches: 2, replays: 1 },
    },
    staleSnapshot: "stale_snapshot",
    remote: "wrong_host",
    isolation: { sharedRegistryStores: 2, fork: "passed" },
    linux: { tools: 0, sections: 0 },
    wrongHost: [
      "before-list-window",
      "before-list-tab",
      "recycled-window",
      "mismatched-tab",
      "recycled-tab",
      "missing-browser",
    ],
    allowed: ["fresh-window", "matched-tab", "unique-tab", "rediscover", "rediscovered-window"],
  };
}

async function main() {
  if (cell === 7) {
    return connectedMac();
  }
  if (cell === 5 || cell === 6) {
    return roam({ expectToolSearch: cell === 6 });
  }
  if (cell === 3 || cell === 4) {
    return verifyDurable();
  }
  throw new Error(`Unexpected cell: ${cell}`);
}

console.log(JSON.stringify(await main()));
