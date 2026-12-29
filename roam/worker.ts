import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet, forbidden, until, withTicks } from "@earendil-works/pi-roam/v1";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import type { Extension } from "@earendil-works/pi-roam/v1/worker";
import {
  againWhen,
  HarnessPlugins,
  SessionHarness,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { createMacuseDurableHostWithPrimitives } from "../lib/durable/core.mjs";
import type { MacuseDurableOptions, MacuseSessionLike } from "../lib/durable/types.d.mts";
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
    const queueStop = (): void => {
      pendingStop = pendingStop.then(
        () => controller.stopAll(),
        () => controller.stopAll(),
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

    const isToolAllowed = (name: string): boolean =>
      !disposed && (allowedTools === undefined || allowedTools.has(name));
    const initial: readonly Extension[] = [
      buildExtension(baseExtension, undefined, isToolAllowed, awaitPendingStop),
    ];
    const wanted = self.writable<readonly Extension[]>(initial);
    const installed = self.writable<readonly Extension[]>(initial);
    self.contribute(HarnessPlugins, installed);
    const plugins = self.registry(HarnessPlugins);
    const harness = self.registry(SessionHarness);

    self.on(wanted, async ({ value }, ctx) => {
      await until(harness, (session) => session !== undefined, ctx);
      installed.set(value);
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

      const configured = buildExtension(
        baseExtension,
        allowedTools,
        isToolAllowed,
        awaitPendingStop,
      );
      if (runtimeChanged || recordStopDisabled || (configured.tools?.length ?? 0) === 0) {
        queueStop();
      }
      wanted.set([configured]);

      return {
        ready: async (ctx) => {
          await awaitPendingStop();
          await until(plugins, (value) => value.get(configured.name)?.value === configured, ctx);
        },
        again: againWhen<MacuseSettingsState[keyof MacuseSettingsState], string>(
          read === undefined ? [] : SETTINGS_READ.map((key) => read[key]),
          settingsKey,
        ),
      };
    });
  });
});
