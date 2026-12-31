import assert from "node:assert/strict";
import { mkdtemp, mkdtempDisposable, writeFile } from "node:fs/promises";
import { findPackageJSON, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @typedef {typeof import("@earendil-works/pi-coding-agent")} PiPublic */
/** @typedef {ReturnType<PiPublic["SessionManager"]["inMemory"]>} SessionManager */
/** @typedef {NonNullable<NonNullable<ConstructorParameters<PiPublic["DefaultResourceLoader"]>[0]>["extensionFactories"]>[number]} ExtensionFactory */
/** @typedef {ReturnType<typeof fauxProvider>} ScriptedProvider */
/** @typedef {NonNullable<Parameters<PiPublic["createAgentSession"]>[0]> & { settings?: Record<string, unknown>, installed?: boolean, extensionFactories?: ExtensionFactory[], provider?: ScriptedProvider }} SessionOptions */

const piPackage = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
assert.ok(piPackage !== undefined, "pi-coding-agent package not found");
const root = process.env["MACUSE_TEST_PI_ROOT"] ?? dirname(piPackage);

/** @param {string} file @returns {Promise<PiPublic>} */
export const loadPi = (file) => import(pathToFileURL(join(root, "dist", file)).href);
const { createAgentSession } = await loadPi("core/sdk.js");
const { DefaultResourceLoader } = await loadPi("core/resource-loader.js");
const { SettingsManager } = await loadPi("core/settings-manager.js");
const { SessionManager } = await loadPi("core/session-manager.js");
const { ModelRuntime } = await loadPi("core/model-runtime.js");
const aiPackage = findPackageJSON(
  "@earendil-works/pi-ai",
  pathToFileURL(join(root, "package.json")),
);
assert.ok(aiPackage !== undefined, "pi-ai package not found");
/** @returns {Promise<typeof import("@earendil-works/pi-ai")>} */
const loadAi = () => import(pathToFileURL(join(dirname(aiPackage), "dist/index.js")).href);
export const {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemMessage,
  validateToolArguments,
} = await loadAi();

export const mac = { skip: process.platform !== "darwin" || process.arch !== "arm64" };
export const builtEntry = fileURLToPath(
  new URL("../../dist/extensions/macuse.js", import.meta.url),
);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const nativeClientPath = new URL("../../lib/native-client.mjs", import.meta.url).pathname;
const helperBundlePath = new URL("../../lib/helper-bundle.mjs", import.meta.url).pathname;

/**
 * @param {import("node:test").TestContext} t
 * @param {SessionOptions} [options]
 */
export async function fixture(t, options = {}) {
  const temp = await mkdtempDisposable(join(tmpdir(), "macuse-lifecycle-"));
  t.mock.property(process, "env", {
    ...process.env,
    HOME: temp.path,
    MACUSE_HOST_ID: "0123456789abcdef",
    MACUSE_NO_PERMISSION_PROMPT: "1",
    PI_PACKAGE_DIR: root,
    TMPDIR: temp.path,
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network in offline lifecycle test");
  });

  // Keep one transport per test while Fitch Pi reloads the client on each generation.
  const fixtureUrl = new URL("./native-stream-fixture.mjs", import.meta.url);
  fixtureUrl.searchParams.set("fixture", temp.path);
  fixtureUrl.searchParams.set("piReload", "fixture");
  /** @returns {Promise<typeof import("./native-stream-fixture.mjs")>} */
  const loadNative = () => import(fixtureUrl.href);
  const native = await loadNative();
  const transportHook = native.mockHelperBundle();
  const clientHook = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      if (!resolved.url.startsWith("file:")) {
        return resolved;
      }
      const parsed = new URL(resolved.url);
      if (parsed.pathname === helperBundlePath && context.parentURL !== fixtureUrl.href) {
        throw new Error("Unexpected unmocked helper-bundle import in offline lifecycle test");
      }
      if (parsed.pathname === nativeClientPath) {
        parsed.searchParams.set("fixture", temp.path);
        return { ...resolved, url: parsed.href };
      }
      return resolved;
    },
  });
  /** @type {Array<Awaited<ReturnType<PiPublic["createAgentSession"]>>["session"]>} */
  const sessions = [];
  /** @type {unknown[]} */
  const errors = [];
  t.after(async () => {
    try {
      const results = await Promise.allSettled(
        sessions.map(async (session) => {
          try {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          } finally {
            session.dispose();
          }
        }),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          throw new Error("Pi session teardown failed", { cause: result.reason });
        }
      }
      assert.deepEqual(errors, []);
    } finally {
      clientHook.deregister();
      transportHook.deregister();
      await temp.remove();
    }
  });

  /** @param {SessionOptions} [input] @param {SessionManager} [manager] */
  async function open(input = {}, manager) {
    const {
      settings = {},
      installed = true,
      extensionFactories = [],
      provider,
      ...sessionOptions
    } = input;
    const dir = await mkdtemp(join(temp.path, "session-"));
    await writeFile(join(dir, "settings.json"), JSON.stringify(settings));
    const settingsManager = SettingsManager.create(dir, dir);
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: installed,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: installed ? [repo] : [],
      extensionFactories,
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const scripted =
      provider ?? fauxProvider({ provider: "macuse-lifecycle", models: [{ id: "scripted" }] });
    const modelRuntime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: null,
      modelsStorePath: join(dir, "models"),
      refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(scripted.provider);
    await modelRuntime.refresh({ providers: [scripted.provider.id], allowNetwork: false });
    const sessionManager = manager ?? SessionManager.inMemory(dir);
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      resourceLoader,
      modelRuntime,
      sessionManager,
      model: scripted.getModel(),
      ...sessionOptions,
    });
    sessions.push(session);
    await session.bindExtensions({ onError: (/** @type {unknown} */ error) => errors.push(error) });
    assert.deepEqual(errors, []);
    return { session, sessionManager, resourceLoader, dir, provider: scripted };
  }

  return { ...(await open(options)), open, native };
}

/** @typedef {Awaited<ReturnType<typeof fixture>>} Fixture */

/** @param {Pick<Fixture, "session" | "provider">} f @param {string} prompt */
export async function recordLoadout(f, prompt) {
  f.provider.setResponses([fauxAssistantMessage("Done.")]);
  await f.session.prompt(prompt);
}

/** @param {Pick<Fixture, "session">} f @param {string} name */
export async function runCommand(f, name) {
  const command = f.session.extensionRunner.getCommand(name);
  assert.ok(command, `missing /${name}`);
  /** @type {{ text: string, level: string }[]} */
  const notices = [];
  const context = f.session.extensionRunner.createCommandContext();
  await command.handler("", {
    ...context,
    hasUI: true,
    ui: {
      ...context.ui,
      notify: (text, level) => notices.push({ text, level: level ?? "info" }),
    },
  });
  return notices;
}

/**
 * @param {import("node:test").TestContext} t
 * @param {(ReturnType<typeof fauxToolCall> | undefined)[]} turns
 * @param {ExtensionFactory[]} [extensionFactories]
 */
export async function scriptedFixture(t, turns, extensionFactories = []) {
  const provider = fauxProvider({ provider: "macuse-lifecycle", models: [{ id: "scripted" }] });
  /** @type {{ sections: Record<string, string | null>, tools: string[], results: string }[]} */
  const requests = [];
  provider.setResponses(
    turns.map((toolCall) => ({ messages }) => {
      const current = getCurrentSystemMessage(messages);
      requests.push({
        sections: current?.sections ?? {},
        tools: (current?.toolsAdded ?? []).map((tool) => tool.name),
        results: messages
          .flatMap((message) => (message.role === "toolResult" ? message.content : []))
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n"),
      });
      return toolCall === undefined
        ? fauxAssistantMessage("Done.")
        : fauxAssistantMessage([toolCall], { stopReason: "toolUse" });
    }),
  );
  return { ...(await fixture(t, { provider, extensionFactories })), requests };
}
