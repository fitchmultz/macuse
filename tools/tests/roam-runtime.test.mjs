import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import {
  BACKGROUND_CONTEXT as context,
  NO_THING,
  ShareList,
  until,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import {
  HarnessPlugins,
  SessionHarness,
  ThingHarnessParts,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { isObject } from "../../lib/guards.mjs";
import { probeHost } from "../../roam/execution-host.ts";
import server from "../../roam/server.ts";
import { roamCodeRequester } from "../../roam/verification-code.ts";
import worker from "../../roam/worker.ts";

const location = { machine: ids.thing("mac", Machine), folder: ids.folder("/workspace") };

nodeTest(
  "host probing bounds uname output and treats synchronous failures as inconclusive",
  async () => {
    const id = "ssh:mac";
    const env = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
      id,
      /** @type {import("@earendil-works/pi-roam/v1/worker").ExecutionEnv["exec"]} */
      async exec(_command, options, ctx) {
        options?.onOutput?.("Darwin", ctx, { stream: "stdout" });
        options?.onOutput?.(" ".repeat(300), ctx, { stream: "stdout" });
        options?.onOutput?.("arm64\n", ctx, { stream: "stdout" });
        return { ok: true, value: { exitCode: 0 } };
      },
    });
    assert.deepEqual(await probeHost({ env: async () => env }, location, undefined, context), {
      id: undefined,
      retry: true,
    });
    assert.deepEqual(await probeHost({ env: async () => env }, location, id, context), {
      id,
      retry: true,
    });
    env.exec = () => {
      throw new Error("exec unavailable");
    };
    assert.deepEqual(await probeHost({ env: async () => env }, location, id, context), {
      id,
      retry: true,
    });
    assert.deepEqual(
      await probeHost(
        {
          env: () => {
            throw new Error("SSH unavailable");
          },
        },
        location,
        id,
        context,
      ),
      { id, retry: true },
    );
  },
);

nodeTest(
  "verification codes use the effective participant allowlist and safe host labels",
  async (t) => {
    const abort = new AbortController();
    const roles = ["participant", "editor", "admin", "viewer", "none", "future-role"];
    const rows = roles.map((role) => ({
      role,
      party: { kind: "person", person: `person-${role}` },
    }));
    let shareReads = 0;
    let shareStops = 0;
    /** @type {(() => void) | undefined} */
    let onShareRead;
    const lookup = {
      root(/** @type {(ctx: object) => unknown} */ fn) {
        return fn({
          principal: { kind: "worker", session: "session" },
          get(/** @type {unknown} */ type, /** @type {unknown} */ params) {
            assert.equal(type, ShareList);
            assert.deepEqual(params, { workspace: "session", thing: NO_THING });
            shareReads += 1;
            onShareRead?.();
            return {
              list: {
                watch: async () => ({
                  value: { rows },
                  stop: async () => {
                    shareStops += 1;
                  },
                }),
              },
            };
          },
        });
      },
    };
    const scoped = { ...context, value: context.value.bind(context), telemetry: context.telemetry };
    t.mock.method(scoped, "value", () => lookup);
    const expected = roles.slice(0, 3).map((role) => `person-${role}`);
    /** @type {string[]} */
    const shown = [];
    let outcome = () => ({ kind: "answered", value: "0123" });
    const request = roamCodeRequester({
      async promptSecretAsAgents(/** @type {{ to: string[]; title: string }} */ { to, title }) {
        assert.deepEqual(to, expected);
        shown.push(title);
        return outcome();
      },
    });
    assert.ok(request);
    assert.equal(await request("a\u200bb\u2060\u00ad\u202e.test", abort.signal, scoped), "0123");
    assert.equal(await request("\u200b\u2060\u00ad", abort.signal, scoped), "0123");
    assert.equal(shown[0], "Sign-in code: ab.test");
    assert.match(String(shown[1]), /^Sign-in code: [\p{L}\p{N}]/u);

    outcome = () => ({ kind: "future-outcome", value: "0123" });
    await assert.rejects(request("example.test", abort.signal, scoped), {
      code: "code_entry_unavailable",
    });
    outcome = () => {
      throw new Error("untrusted \u202e0123\nraw secret");
    };
    const sanitized = {
      code: "code_entry_unavailable",
      message: /^(?![\s\S]*(?:0123|raw secret|\u202e))[\s\S]*verified site/u,
    };
    await assert.rejects(request("example.test", abort.signal, scoped), sanitized);
    onShareRead = () => {
      throw new Error("untrusted \u202e0123\nraw secret");
    };
    await assert.rejects(request("example.test", abort.signal, scoped), sanitized);
    onShareRead = () => abort.abort();
    const beforeAbort = shown.length;
    assert.equal(await request("example.test", abort.signal, scoped), undefined);
    assert.equal(shown.length, beforeAbort);
    const reads = shareReads;
    assert.equal(await request("example.test", abort.signal, scoped), undefined);
    assert.equal(shareReads, reads);
    assert.equal(shareStops, shareReads - 1);
  },
);

nodeTest("optional Roam skill loading tolerates filesystem errors", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "macuse-roam-skill-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = await realpath(tmp);
  const directory = join(root, "skills", "macuse");
  const file = join(directory, "SKILL.md");
  await mkdir(directory, { recursive: true });
  await symlink("SKILL.md", file);
  const own = new URL("../../roam/own.ts", import.meta.url);
  own.searchParams.set("fixture", "optional-skill");
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (ctx.parentURL === own.href && specifier === "@earendil-works/pi-roam/v1/prompt") {
        return {
          url: 'data:text/javascript,export const PluginSkills = {kind:"registry"}',
          shortCircuit: true,
        };
      }
      if (ctx.parentURL === own.href && specifier === "@earendil-works/chord/plugins") {
        return {
          url: `data:text/javascript,export const pluginFile = () => ${encodeURIComponent(JSON.stringify(join(root, "roam", "plugin.json")))}`,
          shortCircuit: true,
        };
      }
      return next(specifier, ctx);
    },
  });
  const loaded = /** @type {unknown} */ (await import(own.href).finally(() => hooks.deregister()));
  assert.ok(isObject(loaded) && typeof loaded["contributeSkills"] === "function");
  const { contributeSkills } = loaded;
  /** @type {unknown[]} */
  const contributed = [];
  const self = {
    contribute: (/** @type {unknown} */ _registry, /** @type {unknown} */ value) =>
      contributed.push(value),
  };
  assert.equal(
    /** @type {unknown} */ (Reflect.apply(contributeSkills, undefined, [self])),
    false,
    "a symlink loop fails stat even with throwIfNoEntry disabled",
  );
  assert.deepEqual(contributed, []);
  await unlink(file);
  await writeFile(file, "test skill");
  assert.equal(/** @type {unknown} */ (Reflect.apply(contributeSkills, undefined, [self])), true);
  assert.deepEqual(contributed, [[{ id: "macuse", text: "test skill" }]]);
});

/** @param {typeof server} facet */
function captureFactories(facet) {
  /** @type {Map<string, (...args: unknown[]) => unknown>} */
  const factories = new Map();
  const host = {
    serve(
      /** @type {{name: string}} */ type,
      /** @type {(...args: unknown[]) => unknown} */ factory,
    ) {
      factories.set(type.name, factory);
    },
  };
  Reflect.apply(facet.setup, facet, [host, { contribute: () => undefined }]);
  return (/** @type {string} */ name) => {
    const factory = factories.get(name);
    assert.ok(factory, `missing facet factory ${name}`);
    return factory;
  };
}

nodeTest("settings document initial values and policy fallbacks never share defaults", async () => {
  const factory = captureFactories(server);
  /** @type {(() => { disabled: string[]; idleTimeoutMs: number | null; permissionPrompts: boolean | null }) | undefined} */
  let initial;
  factory("fitchmultz.macuse.configuration")(
    {},
    {
      document(
        /** @type {{ initial: (ctx: typeof context) => { value: ReturnType<NonNullable<typeof initial>> } }} */ document,
      ) {
        initial = () => document.initial(context).value;
      },
      registry: () => undefined,
    },
  );
  /** @type {((thing: string, ctx: object) => Promise<ReturnType<NonNullable<typeof initial>>>) | undefined} */
  let read;
  factory("fitchmultz.macuse.settings.kind")(
    {},
    {
      registry: () => undefined,
      contribute(
        /** @type {{name: string}} */ registry,
        /** @type {{ policy?: { value: { read: NonNullable<typeof read> } } }} */ hooks,
      ) {
        if (registry.name === "pi.things.kind-hooks") {
          read = hooks.policy?.value.read;
        }
      },
    },
  );
  assert.ok(initial && read);
  const missing = { get: async () => ({ configurations: { get: async () => undefined } }) };
  const configured = await read("missing", missing);
  configured.disabled.push("macuse_wait");
  configured.idleTimeoutMs = 90;
  const first = initial();
  first.disabled.push("macuse_act");
  first.permissionPrompts = false;
  const defaults = { disabled: [], idleTimeoutMs: null, permissionPrompts: null };
  assert.deepEqual(await read("other", missing), defaults);
  assert.deepEqual(initial(), defaults);
});

/** @template T @param {T} initial */
function signalValue(initial) {
  let value = initial;
  /** @type {Set<(event: {kind: "value"; value: T}, ctx: typeof context) => unknown>} */
  const listeners = new Set();
  return {
    get value() {
      return value;
    },
    set(/** @type {T} */ next) {
      value = next;
      for (const listener of listeners) {
        listener({ kind: "value", value: next }, context);
      }
    },
    subscribe: (/** @type {Parameters<typeof listeners.add>[0]} */ fn) => listeners.add(fn),
    watch: async (/** @type {typeof context} */ ctx) => {
      /** @type {PromiseWithResolvers<{ kind: "aborted" | "stopped" }>} */
      const closed = Promise.withResolvers();
      /** @type {Parameters<typeof listeners.add>[0] | undefined} */
      let listener;
      const abort = () => end("aborted");
      const end = (/** @type {"aborted" | "stopped"} */ kind) => {
        if (listener !== undefined) {
          listeners.delete(listener);
        }
        ctx.abortSignal?.removeEventListener("abort", abort);
        closed.resolve({ kind });
      };
      ctx.abortSignal?.addEventListener("abort", abort, { once: true });
      return {
        get value() {
          return value;
        },
        start(/** @type {Parameters<typeof listeners.add>[0]} */ fn) {
          listener = fn;
          listeners.add(fn);
        },
        stop() {
          end("stopped");
          return closed.promise;
        },
        closed: closed.promise,
      };
    },
  };
}

nodeTest(
  "worker readiness settles after a rejected machine probe and location watch failures recover",
  { timeout: 8_000 },
  async (t) => {
    const factory = captureFactories(worker)("fitchmultz.macuse.agent");
    const linux = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
      id: "ssh:linux",
    });
    Object.defineProperty(linux, "os", {
      get() {
        throw new Error("platform metadata failed");
      },
    });
    const mac = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
      id: "ssh:mac",
      os: "darwin",
      arch: "arm64",
    });
    /** @type {Readonly<Record<string, typeof location>>} */
    const initial = { main: location };
    const locations = signalValue(initial);
    const opened = { locations, env: async () => linux };
    const harness = signalValue(opened);
    /** @type {Map<string, { value: import("@earendil-works/pi-roam/v1/worker").Extension }>} */
    const extensions = new Map();
    const plugins = signalValue(extensions);
    /** @type {((held: readonly unknown[]) => { ready: (ctx: typeof context) => Promise<void> }) | undefined} */
    let part;
    /** @type {(() => Promise<void>) | undefined} */
    let dispose;
    const owner = new AbortController();
    const routineContext = withAbortSignal(owner.signal, context);
    /** @typedef {ReturnType<typeof signalValue<readonly import("@earendil-works/pi-roam/v1/worker").Extension[]>>} ExtensionSignal */
    factory(
      {},
      {
        writable: signalValue,
        open(/** @type {unknown} */ _start, /** @type {NonNullable<typeof dispose>} */ stop) {
          dispose = stop;
        },
        registry(/** @type {unknown} */ registry) {
          if (registry === SessionHarness) {
            return harness;
          }
          return registry === HarnessPlugins ? plugins : undefined;
        },
        /**
         * @template T
         * @param {ReturnType<typeof signalValue<T>>} source
         * @param {(event: {kind: "value"; value: T}, ctx: typeof context) => unknown} listener
         */
        on(source, listener) {
          source.subscribe((event) => listener(event, routineContext));
        },
        contribute(
          /** @type {unknown} */ registry,
          /** @type {ExtensionSignal | readonly {part: NonNullable<typeof part>}[]} */ value,
        ) {
          if (registry === HarnessPlugins && "subscribe" in value) {
            value.subscribe(({ value: next }) =>
              plugins.set(new Map(next.map((extension) => [extension.name, { value: extension }]))),
            );
          } else if (registry === ThingHarnessParts && !("subscribe" in value)) {
            part = value[0]?.part;
          }
        },
      },
    );
    assert.ok(part && dispose);
    const stop = dispose;
    /** @type {{ watchStopped?: Promise<void> }} */
    const cleanup = {};
    t.after(async () => {
      // Chord aborts the routine at the seal, before calling the native closer.
      owner.abort();
      await stop();
      await cleanup.watchStopped;
    });
    const granted = new Set(["read"]);
    const enabled = [
      {
        granted,
        ref: {
          granted,
          disabled: { value: [] },
          idleTimeoutMs: { value: null },
          permissionPrompts: { value: null },
        },
      },
    ];
    const ready = part(enabled).ready;
    const scoped = { ...context, abortSignal: AbortSignal.timeout(1_500) };
    await ready(scoped);
    const toolCount = () => plugins.value.get("fitchmultz.macuse.agent")?.value.tools?.length ?? 0;
    assert.equal(toolCount(), 0);

    // A failed locations watch must be reopened even if the harness instance and location never change.
    const nextLocations = signalValue(initial);
    const watch = nextLocations.watch;
    let attempts = 0;
    const reported = t.mock.method(console, "error", () => undefined);
    /** @type {PromiseWithResolvers<void>} */
    const stopped = Promise.withResolvers();
    nextLocations.watch = async (ctx) => {
      if (++attempts === 1) {
        throw new Error("locations watch disconnected");
      }
      const watched = await watch(ctx);
      return {
        ...watched,
        stop: () => {
          stopped.resolve(undefined);
          return watched.stop();
        },
      };
    };
    let envCalls = 0;
    harness.set({ locations: nextLocations, env: async () => (++envCalls === 1 ? linux : mac) });
    await until(plugins, () => toolCount() > 0, {
      ...context,
      abortSignal: AbortSignal.timeout(3_000),
    });
    assert.ok(attempts >= 2);
    assert.match(String(reported.mock.calls[0]?.arguments[0]), /locations watch disconnected/u);
    cleanup.watchStopped = stopped.promise;
  },
);
