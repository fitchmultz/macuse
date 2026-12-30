import {
  checkValue,
  type Context,
  defineFacet,
  keyed,
  method,
  obj,
  type Tx,
} from "@earendil-works/pi-roam/v1";
import {
  type Applied,
  checkLocks,
  policySnapshot,
  thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
  DEFAULT_MACUSE_SETTINGS,
  Disabled,
  fields,
  IdleTimeoutMs,
  MacuseSettingsChange,
  MacuseSettingsId,
  MacuseSettingsKind,
  MacuseSettingsState,
  normalizeDisabled,
  PermissionPrompts,
  SETTINGS_READ,
  SwitchChange,
  switched,
} from "./settings-contract.ts";
import { contributeSkills } from "./own.ts";
import { macusePlugin } from "./plugin.ts";

function defaultSettings(): MacuseSettingsState {
  return { ...DEFAULT_MACUSE_SETTINGS, disabled: [...DEFAULT_MACUSE_SETTINGS.disabled] };
}

const Stored = obj({ value: MacuseSettingsState });
const Configurations = macusePlugin.document("configuration", {
  version: 1,
  schema: Stored,
  keyed: true,
  persist: true,
  initial: () => ({ value: defaultSettings() }),
  checkpointWhen: () => true,
});
const SettingsStore = macusePlugin.local("configuration", {
  version: 1,
  params: {},
  members: {
    configurations: keyed(Stored),
    set: method(obj({ thing: MacuseSettingsId, patch: MacuseSettingsChange })),
    switchTool: method(obj({ thing: MacuseSettingsId, change: SwitchChange }), Disabled),
    clear: method(obj({ thing: MacuseSettingsId })),
  },
});
const WRITTEN: Applied = { kind: "written" };

function isDisabled(value: unknown): value is MacuseSettingsState["disabled"] {
  return checkValue(Disabled, value) === undefined;
}

function isIdleTimeoutMs(value: unknown): value is MacuseSettingsState["idleTimeoutMs"] {
  return checkValue(IdleTimeoutMs, value) === undefined;
}

function isPermissionPrompts(value: unknown): value is MacuseSettingsState["permissionPrompts"] {
  return checkValue(PermissionPrompts, value) === undefined;
}

export default defineFacet((host, facet) => {
  contributeSkills(facet);
  host.serve(SettingsStore, (_params, self) => {
    const configurations = self.document(Configurations);
    const policy = policySnapshot(self);

    async function update(
      tx: Tx,
      thing: MacuseSettingsId,
      ctx: Context,
      buildNext: (current: MacuseSettingsState) => MacuseSettingsState,
    ): Promise<MacuseSettingsState> {
      const draft = await tx.draft(configurations, thing);
      // Snapshot plain values before `tx.check` runs after the draft overlay settles.
      const current: MacuseSettingsState = {
        disabled: [...draft.value.disabled],
        idleTimeoutMs: draft.value.idleTimeoutMs,
        permissionPrompts: draft.value.permissionPrompts,
      };
      const rawNext = buildNext(current);
      const next: MacuseSettingsState = {
        ...rawNext,
        disabled: normalizeDisabled(rawNext.disabled),
      };
      const edits = SETTINGS_READ.map((field) => ({
        field,
        from: current[field],
        to: next[field],
      }));
      tx.check(() => checkLocks(policy, MacuseSettingsKind.name, thing, edits, ctx));
      draft.value = next;
      return next;
    }

    return {
      configurations,
      set: ({ thing, patch }, ctx) =>
        self.tx(async (tx) => {
          await update(tx, thing, ctx, (current) => ({ ...current, ...patch }));
          return null;
        }, ctx),
      switchTool: ({ thing, change }, ctx) =>
        self.tx(async (tx) => {
          const next = await update(tx, thing, ctx, (current) => ({
            ...current,
            disabled: switched(current.disabled, change.tool, change.on),
          }));
          return next.disabled;
        }, ctx),
      clear: async ({ thing }, ctx) => {
        await configurations.retire(thing, ctx);
        return null;
      },
    };
  });

  thingServer(host, MacuseSettingsKind, {
    implement: ({ thing, self }) => {
      const store = self.get(SettingsStore, {});
      const stored = store.configurations.at(thing);
      function field<K extends keyof typeof fields>(key: K) {
        return self.derive([stored], ([{ value }]) => value[key]);
      }
      return {
        disabled: () => field("disabled"),
        idleTimeoutMs: () => field("idleTimeoutMs"),
        permissionPrompts: () => field("permissionPrompts"),
        switchTool: (change, ctx) => store.switchTool({ thing, change }, ctx),
        configure: (patch, ctx) => store.set({ thing, patch }, ctx),
      };
    },
    making: async ({ thing, input }, ctx) => {
      await (await ctx.get(SettingsStore, {})).set({ thing, patch: input }, ctx);
    },
    deleted: async (thing, ctx) => {
      await (await ctx.get(SettingsStore, {})).clear({ thing }, ctx);
    },
    policy: {
      value: {
        fields,
        convert: async (_thing, inputs) => ({
          ...(inputs.disabled?.kind === "given" && isDisabled(inputs.disabled.value)
            ? {
                disabled: {
                  kind: "converted",
                  value: normalizeDisabled(inputs.disabled.value),
                },
              }
            : {}),
          ...(inputs.idleTimeoutMs?.kind === "given" && isIdleTimeoutMs(inputs.idleTimeoutMs.value)
            ? {
                idleTimeoutMs: {
                  kind: "converted",
                  value: inputs.idleTimeoutMs.value,
                },
              }
            : {}),
          ...(inputs.permissionPrompts?.kind === "given" &&
          isPermissionPrompts(inputs.permissionPrompts.value)
            ? {
                permissionPrompts: {
                  kind: "converted",
                  value: inputs.permissionPrompts.value,
                },
              }
            : {}),
        }),
        read: async (thing, ctx) => {
          const store = await ctx.get(SettingsStore, {});
          return (await store.configurations.get(thing, ctx))?.value ?? defaultSettings();
        },
        apply: async (thing, patch, ctx) => {
          await (await ctx.get(SettingsStore, {})).set({ thing, patch }, ctx);
          return Object.fromEntries(Object.keys(patch).map((field) => [field, WRITTEN]));
        },
      },
      lock: { withholds: ["edit"] },
    },
  });
});
