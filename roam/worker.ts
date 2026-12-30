import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pluginFile } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT,
  type Context,
  contribute,
  defineFacet,
  forbidden,
  reportError,
  until,
  withAbortSignal,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import {
  conversationKey,
  type ConversationKey,
  type Location,
} from "@earendil-works/pi-roam/v1/harness";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import type { ExecutionEnv, Extension } from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses } from "@earendil-works/pi-roam/v1/worker/environments";
import {
  againWhen,
  HarnessPlugins,
  type OpenHarness,
  SessionHarness,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { createMacuseDurableHostWithPrimitives } from "../lib/durable/core.mjs";
import type {
  DurableExecutionEnv,
  MacuseDurableOptions,
  MacuseSessionLike,
} from "../lib/durable/types.d.mts";
import { isNativeMacosArm64 } from "../lib/host-locality.mjs";
import type { SessionOptions as MacuseSessionOptions } from "../lib/macuse-session.d.mts";
import {
  type ConversationTarget,
  includeInheritedLocations,
  probeHost,
  targetMacPlatform,
} from "./execution-host.ts";
import {
  effectiveDisabledTools,
  MacuseSettingsKind,
  type MacuseSettingsState,
  normalizeDisabled,
  SETTINGS_READ,
} from "./settings-contract.ts";
import { contributeSkills } from "./own.ts";
import { macusePlugin } from "./plugin.ts";
import { RemoteMacuseSession } from "./remote-session.ts";
import { roamCodeRequester } from "./verification-code.ts";

type DurableSessionOptions = Parameters<NonNullable<MacuseDurableOptions["createSession"]>>[0];
type ToolApi = Parameters<NonNullable<Extension["tools"]>[number]["execute"]>[1];
type SessionConstructor = new (options: MacuseSessionOptions) => MacuseSessionLike;
type RuntimeOptions = {
  readonly idleTimeoutMs: number | null;
  readonly permissionPrompts: boolean | null;
};

function hasSessionConstructor(loaded: unknown): loaded is { MacuseSession: SessionConstructor } {
  if (
    typeof loaded !== "object" ||
    loaded === null ||
    !("MacuseSession" in loaded) ||
    typeof loaded.MacuseSession !== "function"
  ) {
    return false;
  }
  const prototype: unknown = loaded.MacuseSession.prototype;
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    "callTool" in prototype &&
    typeof prototype.callTool === "function" &&
    "stop" in prototype &&
    typeof prototype.stop === "function"
  );
}

function loadSessionConstructor(): SessionConstructor {
  const manifestPath = pluginFile("plugin.json");
  const sessionModulePath = resolve(dirname(manifestPath), "..", "lib", "macuse-session.mjs");
  if (!existsSync(sessionModulePath)) {
    throw new Error(
      "Install the full @fitchmultz/macuse package so lib/macuse-session.mjs is available to the fitchmultz.macuse Pi Roam worker.",
    );
  }
  const req = createRequire(manifestPath);
  const loaded: unknown = req(sessionModulePath);
  if (!hasSessionConstructor(loaded)) {
    throw new Error("lib/macuse-session.mjs does not export a MacuseSession constructor.");
  }
  return loaded.MacuseSession;
}

function buildExtension(
  baseExtension: Extension,
  enabledTools: ReadonlySet<string>,
  assertToolDispatchable: (name: string) => void,
  prepareDispatch: (api: ToolApi, ctx: Context) => Promise<void>,
): Extension {
  const filtered = (baseExtension.tools ?? []).filter((tool) => enabledTools.has(tool.name));
  if (filtered.length === 0) {
    return { name: baseExtension.name, tools: [], sections: [] };
  }
  const guarded: (typeof filtered)[number][] = [];
  for (const tool of filtered) {
    guarded.push({
      ...tool,
      callers: ["tools"],
      execute: async (
        args: Parameters<typeof tool.execute>[0],
        api: Parameters<typeof tool.execute>[1],
        ctx: Parameters<typeof tool.execute>[2],
      ) => {
        assertToolDispatchable(tool.name);
        await prepareDispatch(api, ctx);
        assertToolDispatchable(tool.name);
        return tool.execute(args, api, ctx);
      },
    });
  }
  return {
    ...baseExtension,
    tools: guarded,
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function canStartProcess(env: DurableExecutionEnv): env is ExecutionEnv & DurableExecutionEnv {
  // MachineProcesses authorizes the full environment by identity, not by its fields.
  return "exec" in env && typeof env.exec === "function";
}

function settingsKey(value: MacuseSettingsState[keyof MacuseSettingsState]): string {
  if (Array.isArray(value)) {
    return normalizeDisabled(value).join(",");
  }
  return String(value);
}

export default defineFacet((host, facet) => {
  const roamSkillAvailable = contributeSkills(facet);
  contribute(host, macusePlugin.id("agent"), (self) => {
    const processes = self.registry(MachineProcesses);
    let Session: SessionConstructor | undefined;
    let runtimeOptions: RuntimeOptions = { idleTimeoutMs: null, permissionPrompts: null };
    let allowedTools: ReadonlySet<string> = new Set();
    let disposed = false;
    const isDisposed = (): boolean => disposed;
    const isAborted = (ctx: Context): boolean => ctx.abortSignal?.aborted === true || isDisposed();
    let verifiedHosts = new Map<Location["machine"], string>();
    let localDefault = false;
    const targets = new Map<ConversationKey, ConversationTarget>();

    const hasLocalTarget = () =>
      [...targets.values()].some(({ location }) => location === undefined);
    function supportsEnvironment(env: DurableExecutionEnv): boolean {
      return (
        targetMacPlatform(env) !== false &&
        ((env.id === "node:local" && (localDefault || hasLocalTarget())) ||
          [...verifiedHosts.values()].includes(env.id))
      );
    }

    function createMacuseSession(
      { cwd, env }: DurableSessionOptions,
      onDisconnect: () => void,
    ): MacuseSessionLike {
      if (disposed) {
        throw forbidden("Macuse is no longer active in this session.");
      }
      const settings = {
        ...(runtimeOptions.idleTimeoutMs === null
          ? {}
          : { idleTimeoutMs: runtimeOptions.idleTimeoutMs }),
        ...(runtimeOptions.permissionPrompts === null
          ? {}
          : { promptOnFirstUse: runtimeOptions.permissionPrompts }),
      };
      if (env !== undefined && env.id !== "node:local") {
        const targetId = env.id;
        return new RemoteMacuseSession((handlers, ctx, currentEnv) => {
          if (currentEnv?.id !== targetId || !canStartProcess(currentEnv)) {
            throw forbidden("Macuse needs work access to the target Mac.");
          }
          const source = readFileSync(pluginFile("remote-bridge.mjs"), "utf8");
          return processes.value.start(
            currentEnv,
            {
              argv: [
                "node",
                "--input-type=module",
                "--eval",
                source,
                "--",
                JSON.stringify(settings),
              ],
              ...handlers,
            },
            ctx,
          );
        }, onDisconnect);
      }
      Session ??= loadSessionConstructor();
      return new Session({ cwd, ...settings });
    }

    const { extension: baseExtension, controller } = createMacuseDurableHostWithPrimitives(
      roamWorker,
      {
        name: macusePlugin.id("agent"),
        host: "roam",
        roamSkillAvailable,
        requireLocalEnv: true,
        supportsEnvironment,
        requestCode: roamCodeRequester(roamWorker),
        createSession: createMacuseSession,
      },
    );

    const targetStops = new Map<ConversationKey, Promise<void>>();
    const stopConversation = (key: ConversationKey): void => {
      targets.delete(key);
      const stopping = controller.stopConversation(key);
      targetStops.set(key, stopping);
      void stopping.then(
        () => {
          if (targetStops.get(key) === stopping) {
            targetStops.delete(key);
          }
        },
        () => undefined, // The next call in this conversation will surface a failed stop.
      );
    };
    const awaitConversationStop = async (key: ConversationKey): Promise<void> => {
      const stopping = targetStops.get(key);
      if (stopping !== undefined) {
        try {
          await stopping;
        } finally {
          if (targetStops.get(key) === stopping) {
            targetStops.delete(key);
          }
        }
      }
    };
    let pendingStop: Promise<void> = Promise.resolve();
    let activeStops = 0;
    let pendingStopFailed = false;
    let stopFailureSurfaced = false;
    const queueStop = (): void => {
      targets.clear();
      const chainedWhileActive = activeStops > 0;
      activeStops += 1;
      const runStop = async (hasPriorError: boolean, priorError?: unknown): Promise<void> => {
        let stopError: unknown;
        let hasStopError = false;
        try {
          await controller.stopAll();
          targetStops.clear();
        } catch (error) {
          stopError = error;
          hasStopError = true;
        } finally {
          activeStops -= 1;
        }
        if (hasStopError) {
          pendingStopFailed = true;
          stopFailureSurfaced = false;
          throw toError(stopError);
        }
        if (chainedWhileActive && hasPriorError) {
          pendingStopFailed = true;
          stopFailureSurfaced = false;
          throw toError(priorError);
        }
        pendingStopFailed = false;
        stopFailureSurfaced = false;
      };
      pendingStop = pendingStop.then(
        () => runStop(false),
        (priorError: unknown) => runStop(true, priorError),
      );
      // Observe rejections so Node does not emit unhandledRejection before ready/dispatch awaits it.
      pendingStop.catch(() => undefined);
    };
    const awaitPendingStop = async (retryIfSurfaced = false): Promise<void> => {
      if (retryIfSurfaced && pendingStopFailed && stopFailureSurfaced && activeStops === 0) {
        queueStop();
      }
      let settled = pendingStop;
      while (true) {
        try {
          await settled;
        } catch (error) {
          stopFailureSurfaced = true;
          throw toError(error);
        }
        if (pendingStop === settled) {
          return;
        }
        settled = pendingStop;
      }
    };
    let locationWatch: { open: OpenHarness; controller: AbortController } | undefined;
    let locationWatchSettled = Promise.resolve();
    const stopLocationWatch = (): Promise<void> => {
      const watch = locationWatch;
      locationWatch = undefined;
      watch?.controller.abort();
      return locationWatchSettled;
    };
    self.open(
      () => Promise.resolve(controller),
      async () => {
        disposed = true;
        const watchStopped = stopLocationWatch();
        allowedTools = new Set();
        queueStop();
        await watchStopped;
        await awaitPendingStop();
      },
    );

    let hostCompatible = false;
    const hostReady = self.writable<boolean>(true);
    let probeGeneration = 0;
    const emptyExtension: Extension = { name: baseExtension.name, tools: [], sections: [] };
    const assertToolDispatchable = (name: string): void => {
      if (disposed) {
        throw forbidden("Macuse is no longer active in this session.");
      }
      if (!allowedTools.has(name)) {
        throw forbidden("This Macuse tool is disabled in settings.");
      }
    };
    const harness = self.registry(SessionHarness);
    const unavailable = () =>
      forbidden("Macuse tools are available only when the session runs on an Apple Silicon Mac.");
    const bindTarget = (
      key: ConversationKey,
      location: Location | undefined,
      env: ExecutionEnv,
    ) => {
      if (targetMacPlatform(env) === false) {
        throw unavailable();
      }
      if (location === undefined) {
        const prior = targets.get(key);
        const wasLocalDefault = prior?.envId === "node:local" && prior.location === undefined;
        if (env.id !== "node:local" || (!localDefault && !wasLocalDefault)) {
          throw unavailable();
        }
        targets.set(key, { location, envId: env.id });
        return;
      }
      if (verifiedHosts.get(location.machine) !== env.id) {
        throw unavailable();
      }
      targets.set(key, { location, envId: env.id });
    };
    const prepareDispatch = async (
      { conversationId, env }: ToolApi,
      ctx: Context,
    ): Promise<void> => {
      const key = conversationKey(conversationId);
      await awaitPendingStop(true);
      await awaitConversationStop(key);
      if (isDisposed() || env === undefined) {
        return;
      }
      const open = harness.value;
      if (open === undefined) {
        throw unavailable();
      }
      while (true) {
        ctx.abortSignal?.throwIfAborted();
        const locations = open.locations.value;
        const location = locations[key] ?? (await open.location(key, ctx));
        if (isDisposed()) {
          return;
        }
        if (open !== harness.value) {
          throw forbidden("The conversation's Mac changed before dispatch.");
        }
        // Only inherited locations need an asynchronous lookup. Retry it if its inputs changed.
        if (locations === open.locations.value) {
          bindTarget(key, location, env);
          return;
        }
      }
    };
    const buildCurrentExtension = (): Extension =>
      hostCompatible
        ? buildExtension(baseExtension, allowedTools, assertToolDispatchable, prepareDispatch)
        : emptyExtension;
    const initial: readonly Extension[] = [buildCurrentExtension()];
    const wanted = self.writable<readonly Extension[]>(initial);
    const installed = self.writable<readonly Extension[]>([emptyExtension]);
    self.contribute(HarnessPlugins, installed);
    const plugins = self.registry(HarnessPlugins);

    const publishWanted = (): Extension => {
      const configured = buildCurrentExtension();
      wanted.set([configured]);
      return configured;
    };

    const syncHostCompatibility = async (
      open: OpenHarness,
      locations: Readonly<Record<string, Location>>,
      ctx: Context,
    ): Promise<void> => {
      if (isAborted(ctx) || allowedTools.size === 0 || open !== harness.value) {
        return;
      }
      const generation = ++probeGeneration;
      hostReady.set(false);
      const current = () =>
        !isAborted(ctx) &&
        open === harness.value &&
        generation === probeGeneration &&
        open.locations.value === locations;
      const bindings = new Map(targets);
      const effective = await includeInheritedLocations(open, locations, bindings, ctx);
      if (!current()) {
        return;
      }
      for (const [key, target] of bindings) {
        if (targets.get(key) === target && effective[key]?.machine !== target.location?.machine) {
          stopConversation(key);
        }
      }
      const machines = new Map(
        Object.values(effective).map((location) => [location.machine, location]),
      );
      // A conversation can bind an inherited location while the snapshot above is resolving.
      for (const [key, target] of targets) {
        if (target.location !== undefined && bindings.get(key) !== target) {
          machines.set(target.location.machine, target.location);
        }
      }
      const verified = new Map([...verifiedHosts].filter(([machine]) => machines.has(machine)));
      verifiedHosts = verified;
      localDefault = machines.size === 0 && isNativeMacosArm64();
      let firstProbes = machines.size;
      const publishCompatibility = (initialComplete: boolean) => {
        const compatible = verified.size > 0 || localDefault || hasLocalTarget();
        if (hostCompatible !== compatible || initialComplete) {
          hostCompatible = compatible;
          publishWanted();
        }
        hostReady.set(compatible || firstProbes === 0);
      };
      publishCompatibility(firstProbes === 0);
      await Promise.allSettled(
        [...machines].map(async ([machine, location]) => {
          const probe = async (first: boolean): Promise<boolean> => {
            try {
              const { id, retry } = await probeHost(open, location, verified.get(machine), ctx);
              if (!current()) {
                return false;
              }
              if (id === undefined) {
                verified.delete(machine);
              } else {
                verified.set(machine, id);
              }
              for (const [key, target] of targets) {
                if (target.location?.machine === machine && target.envId !== id) {
                  stopConversation(key);
                }
              }
              return retry;
            } finally {
              if (first) {
                firstProbes -= 1;
              }
              if (current()) {
                publishCompatibility(first && firstProbes === 0);
              }
            }
          };
          let first = true;
          for (let backoff = 500; current(); backoff = Math.min(backoff * 2, 30_000)) {
            if (!(await probe(first))) {
              return;
            }
            first = false;
            await delay(backoff, undefined, { signal: ctx.abortSignal, ref: false });
          }
        }),
      );
    };

    const watchHarnessLocations = async (open: OpenHarness, signal: AbortSignal): Promise<void> => {
      const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const pending = new Set<Promise<boolean>>();
      const watchLocationChange = async (): Promise<void> => {
        const attempt = new AbortController();
        const attemptCtx = withAbortSignal(attempt.signal, ctx);
        const current = open.locations.value;
        const changed = until(open.locations, (next) => next !== current, attemptCtx);
        const probe = syncHostCompatibility(open, current, attemptCtx);
        const settled: Promise<boolean> = Promise.allSettled([changed, probe]).then(() =>
          pending.delete(settled),
        );
        pending.add(settled);
        try {
          await Promise.race([probe, changed]);
          if (open.locations.value === current && !isAborted(ctx)) {
            await changed;
          }
        } finally {
          // A new location can be probed while a stale lookup finishes cancelling.
          attempt.abort();
        }
      };
      let backoff = 500;
      try {
        while (!isAborted(ctx)) {
          const failure = await watchLocationChange().catch((error: unknown) => ({ error }));
          if (failure === undefined) {
            backoff = 500;
            continue;
          }
          if (isAborted(ctx)) {
            return;
          }
          reportError("Macuse could not watch Roam conversation locations", failure.error, ctx);
          hostReady.set(true);
          // Keep the same supervisor so a harness change or disposal can cancel the retry.
          await delay(backoff, undefined, { signal, ref: false });
          backoff = Math.min(backoff * 2, 30_000);
        }
      } finally {
        await Promise.all(pending);
      }
    };

    self.on(wanted, ({ value }, ctx) => {
      if (!isAborted(ctx)) {
        installed.set(hostCompatible && harness.value !== undefined ? value : [emptyExtension]);
      }
    });

    const reconcileLocationWatch = (open: OpenHarness | undefined): void => {
      const previous = stopLocationWatch();
      verifiedHosts = new Map();
      localDefault = false;
      hostCompatible = false;
      const enabled = allowedTools.size > 0;
      hostReady.set(!enabled);
      installed.set([emptyExtension]);
      if (enabled && open !== undefined) {
        const watchController = new AbortController();
        locationWatch = { open, controller: watchController };
        locationWatchSettled = previous
          .then(() =>
            watchController.signal.aborted
              ? undefined
              : watchHarnessLocations(open, watchController.signal),
          )
          .catch((error: unknown) => {
            if (locationWatch?.controller === watchController) {
              locationWatch = undefined;
              hostReady.set(true);
              reportError("Macuse location tracking stopped", error);
            }
          });
      }
    };

    self.on(harness, ({ value: open }) => {
      if (disposed || (locationWatch !== undefined && locationWatch.open === open)) {
        return;
      }
      if (locationWatch !== undefined) {
        queueStop();
      }
      reconcileLocationWatch(open);
      publishWanted();
    });

    thingHarness(self, MacuseSettingsKind, (held) => {
      const thing = held.findLast(({ granted }) => granted.has("read"));
      const read = thing === undefined ? undefined : withTicks(thing.ref, "read");
      const nextRuntime: RuntimeOptions =
        read === undefined
          ? { idleTimeoutMs: null, permissionPrompts: null }
          : {
              idleTimeoutMs: read.idleTimeoutMs.value,
              permissionPrompts: read.permissionPrompts.value,
            };
      const runtimeChanged =
        nextRuntime.idleTimeoutMs !== runtimeOptions.idleTimeoutMs ||
        nextRuntime.permissionPrompts !== runtimeOptions.permissionPrompts;
      runtimeOptions = nextRuntime;

      const baseTools = baseExtension.tools ?? [];
      const wasEnabled = allowedTools.size > 0;
      const hadRecordStop = allowedTools.has("macuse_record_stop");
      if (read === undefined) {
        allowedTools = new Set();
      } else {
        const disabled = new Set<string>(effectiveDisabledTools(read.disabled.value));
        allowedTools = new Set(
          baseTools.filter((tool) => !disabled.has(tool.name)).map((tool) => tool.name),
        );
      }
      const enabled = allowedTools.size > 0;
      const recordStopDisabled = hadRecordStop && !allowedTools.has("macuse_record_stop");

      if (wasEnabled !== enabled) {
        reconcileLocationWatch(harness.value);
      }
      const configured = publishWanted();
      if (
        runtimeChanged ||
        recordStopDisabled ||
        pendingStopFailed ||
        (configured.tools?.length ?? 0) === 0
      ) {
        queueStop();
      }

      return {
        ready: async (ctx) => {
          while (!isAborted(ctx)) {
            const open = harness.value;
            if (!hostReady.value) {
              await until(hostReady, (ready) => ready, ctx);
            }
            const settledTarget = wanted.value[0];
            await until(
              plugins,
              (value) => hostReady.value && value.get(configured.name)?.value === wanted.value[0],
              ctx,
            );
            await awaitPendingStop(true);
            if (
              harness.value === open &&
              hostReady.value &&
              plugins.value.get(configured.name)?.value === wanted.value[0] &&
              settledTarget === wanted.value[0]
            ) {
              return;
            }
          }
        },
        again: againWhen<MacuseSettingsState[keyof MacuseSettingsState], string>(
          read === undefined ? [] : SETTINGS_READ.map((key) => read[key]),
          settingsKey,
        ),
      };
    });
  });
});
