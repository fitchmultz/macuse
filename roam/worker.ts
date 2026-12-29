import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import {
  type Context,
  contribute,
  defineFacet,
  forbidden,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import type { Extension } from "@earendil-works/pi-roam/v1/worker";
import {
  againWhen,
  HarnessPlugins,
  type OpenHarness,
  SessionHarness,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { createMacuseDurableHostWithPrimitives } from "../lib/durable/core.mjs";
import type { MacuseDurableOptions, MacuseSessionLike } from "../lib/durable/types.d.mts";
import { isLocalExecutionEnv } from "../lib/host-locality.mjs";
import type { SessionOptions as MacuseSessionOptions } from "../lib/macuse-session.d.mts";
import {
  effectiveDisabledTools,
  MacuseSettingsKind,
  type MacuseSettingsState,
  normalizeDisabled,
  SETTINGS_READ,
} from "./settings-contract.ts";
import { contributeSkills } from "./own.ts";
import { macusePlugin } from "./plugin.ts";
import { roamCodeRequester } from "./verification-code.ts";

type DurableSessionOptions = Parameters<NonNullable<MacuseDurableOptions["createSession"]>>[0];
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
    "reset" in prototype &&
    typeof prototype.reset === "function" &&
    "status" in prototype &&
    typeof prototype.status === "function" &&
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
  enabledTools: ReadonlySet<string> | undefined,
  isToolAllowed: (name: string) => boolean,
  awaitPendingStop: () => Promise<void>,
): Extension {
  const baseTools = baseExtension.tools ?? [];
  if (enabledTools !== undefined && enabledTools.size === 0) {
    return { name: baseExtension.name, tools: [], sections: [] };
  }
  const filtered =
    enabledTools === undefined
      ? baseTools
      : baseTools.filter((tool) => enabledTools.has(tool.name));
  if (filtered.length === 0) {
    return { name: baseExtension.name, tools: [], sections: [] };
  }
  const guarded: (typeof filtered)[number][] = [];
  for (const tool of filtered) {
    guarded.push({
      ...tool,
      execute: async (
        args: Parameters<typeof tool.execute>[0],
        api: Parameters<typeof tool.execute>[1],
        ctx: Parameters<typeof tool.execute>[2],
      ) => {
        await awaitPendingStop();
        if (!isToolAllowed(tool.name)) {
          throw forbidden("This Macuse tool is disabled in settings.");
        }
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

function uniqueLocationsByMachine(locations: Readonly<Record<string, Location>>): Location[] {
  const unique = new Map<string, Location>();
  for (const location of Object.values(locations)) {
    if (!unique.has(location.machine)) {
      unique.set(location.machine, location);
    }
  }
  return [...unique.values()];
}

async function isHostCompatibleForLocations(
  open: OpenHarness,
  locations: Readonly<Record<string, Location>>,
  fallback: boolean,
  ctx: Context,
): Promise<boolean> {
  const targets = uniqueLocationsByMachine(locations);
  if (targets.length === 0) {
    return true;
  }
  let sawUnknown = false;
  for (const location of targets) {
    const env = await open.env(location, ctx).catch(() => undefined);
    if (ctx.abortSignal?.aborted === true) {
      return fallback;
    }
    if (env === undefined) {
      sawUnknown = true;
      continue;
    }
    if (isLocalExecutionEnv(env)) {
      return true;
    }
  }
  return sawUnknown ? fallback : false;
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
    let Session: SessionConstructor | undefined;
    let runtimeOptions: RuntimeOptions = { idleTimeoutMs: null, permissionPrompts: null };
    let allowedTools: ReadonlySet<string> | undefined;
    let disposed = false;
    const isDisposed = (): boolean => disposed;
    const isAborted = (ctx: Context): boolean => ctx.abortSignal?.aborted === true || isDisposed();

    function createMacuseSession(options: DurableSessionOptions): MacuseSessionLike {
      if (disposed) {
        throw forbidden("Macuse is no longer active in this session.");
      }
      Session ??= loadSessionConstructor();
      return new Session({
        ...options,
        ...(runtimeOptions.idleTimeoutMs === null
          ? {}
          : { idleTimeoutMs: runtimeOptions.idleTimeoutMs }),
        ...(runtimeOptions.permissionPrompts === null
          ? {}
          : { promptOnFirstUse: runtimeOptions.permissionPrompts }),
      });
    }

    const { extension: baseExtension, controller } = createMacuseDurableHostWithPrimitives(
      roamWorker,
      {
        name: macusePlugin.id("agent"),
        host: "roam",
        roamSkillAvailable,
        requireLocalEnv: true,
        requestCode: roamCodeRequester(roamWorker),
        createSession: (options) => createMacuseSession(options),
      },
    );

    let pendingStop: Promise<void> = Promise.resolve();
    let activeStops = 0;
    const queueStop = (): void => {
      const chainedWhileActive = activeStops > 0;
      activeStops += 1;
      const runStop = async (hasPriorError: boolean, priorError?: unknown): Promise<void> => {
        let stopError: unknown;
        let hasStopError = false;
        try {
          await controller.stopAll();
        } catch (error) {
          stopError = error;
          hasStopError = true;
        } finally {
          activeStops -= 1;
        }
        if (hasStopError) {
          throw toError(stopError);
        }
        if (chainedWhileActive && hasPriorError) {
          throw toError(priorError);
        }
      };
      pendingStop = pendingStop.then(
        () => runStop(false),
        (priorError: unknown) => runStop(true, priorError),
      );
      // Observe rejections so Node does not emit unhandledRejection before ready/dispatch awaits it.
      pendingStop.catch(() => undefined);
    };
    const awaitPendingStop = async (): Promise<void> => {
      let settled = pendingStop;
      while (true) {
        await settled;
        if (pendingStop === settled) {
          return;
        }
        settled = pendingStop;
      }
    };
    self.open(
      () => Promise.resolve(controller),
      async () => {
        disposed = true;
        allowedTools = new Set();
        queueStop();
        await awaitPendingStop();
      },
    );

    let hostCompatible = (baseExtension.tools?.length ?? 0) > 0;
    const probeSettled = self.writable<boolean>(!hostCompatible);
    let probeGeneration = 0;
    let activeProbe: Promise<void> | undefined;
    const emptyExtension: Extension = { name: baseExtension.name, tools: [], sections: [] };
    const isToolAllowed = (name: string): boolean =>
      !disposed && (allowedTools === undefined || allowedTools.has(name));
    const buildCurrentExtension = (): Extension =>
      hostCompatible
        ? buildExtension(baseExtension, allowedTools, isToolAllowed, awaitPendingStop)
        : emptyExtension;
    const harness = self.registry(SessionHarness);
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
      if (isAborted(ctx) || (baseExtension.tools?.length ?? 0) === 0) {
        return;
      }
      const generation = ++probeGeneration;
      probeSettled.set(false);
      const nextCompatible = await isHostCompatibleForLocations(
        open,
        locations,
        hostCompatible,
        ctx,
      );
      if (isAborted(ctx) || generation !== probeGeneration || open.locations.value !== locations) {
        return;
      }
      hostCompatible = nextCompatible;
      probeSettled.set(true);
      if (!hostCompatible) {
        queueStop();
      }
      publishWanted();
    };

    const runHostProbe = (
      open: OpenHarness,
      locations: Readonly<Record<string, Location>>,
      ctx: Context,
    ): Promise<void> => {
      const probe = syncHostCompatibility(open, locations, ctx).catch(() => undefined);
      activeProbe = probe;
      return probe;
    };

    self.on(wanted, async ({ value }, ctx) => {
      const open = await until(harness, (session) => session !== undefined, ctx);
      if (open === undefined || isAborted(ctx)) {
        return;
      }
      if (!probeSettled.value) {
        installed.set([emptyExtension]);
        return;
      }
      installed.set(hostCompatible ? value : [emptyExtension]);
    });

    self.on(harness, async ({ value: open }, ctx) => {
      if (open === undefined || (baseExtension.tools?.length ?? 0) === 0) {
        return;
      }
      if (!probeSettled.value) {
        installed.set([emptyExtension]);
      }
      while (!isAborted(ctx)) {
        const current = open.locations.value;
        const probe = runHostProbe(open, current, ctx);
        const changed = until(open.locations, (next) => next !== current, ctx);
        await Promise.race([probe, changed]);
        if (open.locations.value === current && !isAborted(ctx)) {
          await changed;
        }
      }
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
      const hadRecordStop = allowedTools === undefined || allowedTools.has("macuse_record_stop");
      if (read === undefined) {
        allowedTools = new Set();
      } else {
        const disabled = new Set<string>(effectiveDisabledTools(read.disabled.value));
        allowedTools = new Set(
          baseTools.filter((tool) => !disabled.has(tool.name)).map((tool) => tool.name),
        );
      }
      const recordStopDisabled = hadRecordStop && !allowedTools.has("macuse_record_stop");

      const configured = publishWanted();
      if (runtimeChanged || recordStopDisabled || (configured.tools?.length ?? 0) === 0) {
        queueStop();
      }

      return {
        ready: async (ctx) => {
          const open = await until(harness, (session) => session !== undefined, ctx);
          while (!isAborted(ctx)) {
            await awaitPendingStop();
            if (open !== undefined && !probeSettled.value) {
              if (activeProbe === undefined) {
                runHostProbe(open, open.locations.value, ctx).catch(() => undefined);
              }
              await until(probeSettled, (settled) => settled, ctx);
            }
            const settledTarget = wanted.value[0];
            await until(
              plugins,
              (value) =>
                probeSettled.value && value.get(configured.name)?.value === wanted.value[0],
              ctx,
            );
            await awaitPendingStop();
            if (
              probeSettled.value &&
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
