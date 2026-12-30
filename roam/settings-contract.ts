import {
  admin,
  arr,
  bool,
  type IdOf,
  int,
  method,
  nul,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
  viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools } from "@earendil-works/pi-roam/v1/harness";
import { MAX_TIMEOUT_MS } from "../lib/request-budget.mjs";
import { messages } from "./messages.ts";
import { macusePlugin } from "./plugin.ts";

export const MACUSE_DIRECT_TOOLS = [
  "macuse_list",
  "macuse_observe",
  "macuse_act",
  "macuse_wait",
  "macuse_reset",
] as const;

export const MACUSE_RECORDING_TOOLS = [
  "macuse_record_start",
  "macuse_record_status",
  "macuse_record_stop",
] as const;

export const MACUSE_TOOLS = [...MACUSE_DIRECT_TOOLS, ...MACUSE_RECORDING_TOOLS] as const;
export type MacuseToolName = (typeof MACUSE_TOOLS)[number];
const MacuseTool = oneOf(...MACUSE_TOOLS);
export const Disabled = arr(MacuseTool);

export const MAX_IDLE_TIMEOUT_MS = MAX_TIMEOUT_MS;
export const IdleTimeoutMs = union([int({ min: 0, max: MAX_IDLE_TIMEOUT_MS }), nul()]);
export const PermissionPrompts = union([bool(), nul()]);

export const fields = {
  disabled: Disabled,
  idleTimeoutMs: IdleTimeoutMs,
  permissionPrompts: PermissionPrompts,
};

export const MacuseSettingsState = obj(fields);
export type MacuseSettingsState = Static<typeof MacuseSettingsState>;

export const DEFAULT_MACUSE_SETTINGS: MacuseSettingsState = {
  disabled: [],
  idleTimeoutMs: null,
  permissionPrompts: null,
};

export const MacuseSettingsChange = obj({
  disabled: opt(fields.disabled),
  idleTimeoutMs: opt(fields.idleTimeoutMs),
  permissionPrompts: opt(fields.permissionPrompts),
});
export type MacuseSettingsChange = Static<typeof MacuseSettingsChange>;

export const SwitchChange = obj({ tool: MacuseTool, on: bool() });
export type SwitchChange = Static<typeof SwitchChange>;

export const SETTINGS_READ = ["disabled", "idleTimeoutMs", "permissionPrompts"] as const;

export const MacuseSettingsKind = macusePlugin.thing("settings", {
  implements: AgentTools,
  version: 1,
  make: { atLeast: admin },
  placeAtLeast: admin,
  override: true,
  state: fields,
  methods: {
    switchTool: method(SwitchChange, Disabled),
    configure: method(MacuseSettingsChange),
  },
  ticks: {
    read: {
      label: messages.message("tickRead"),
      gives: SETTINGS_READ,
      atLeast: viewer,
    },
    edit: {
      label: messages.message("tickEdit"),
      for: "people",
      gives: ["read", "switchTool", "configure"],
      atLeast: admin,
    },
  },
  input: MacuseSettingsChange,
  seed: { name: "Macuse", input: {} },
});

export type MacuseSettingsId = IdOf<typeof MacuseSettingsKind>;
export const MacuseSettingsId = str<MacuseSettingsId>();

export function normalizeDisabled(off: readonly MacuseToolName[]): MacuseToolName[] {
  return MACUSE_TOOLS.filter((name) => off.includes(name));
}

export function effectiveDisabledTools(off: readonly MacuseToolName[]): MacuseToolName[] {
  const stopOff = off.includes("macuse_record_stop");
  return MACUSE_TOOLS.filter(
    (name) => off.includes(name) || (stopOff && name === "macuse_record_start"),
  );
}

export function switched(
  off: readonly MacuseToolName[],
  tool: MacuseToolName,
  on: boolean,
): MacuseToolName[] {
  return MACUSE_TOOLS.filter((name) => (name === tool ? !on : off.includes(name)));
}

type IdleTimeoutParseResult =
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false };

export function parseIdleTimeoutInput(raw: string): IdleTimeoutParseResult {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: true, value: null };
  }
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_IDLE_TIMEOUT_MS) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

export function formatIdleTimeoutInput(value: number | null): string {
  return value === null ? "" : String(value);
}

const PERMISSION_PROMPT_MODES = ["default", "on", "off"] as const;
export type PermissionPromptMode = (typeof PERMISSION_PROMPT_MODES)[number];

export function permissionPromptsToMode(value: boolean | null): PermissionPromptMode {
  if (value === true) {
    return "on";
  }
  if (value === false) {
    return "off";
  }
  return "default";
}

export function modeToPermissionPrompts(mode: PermissionPromptMode): boolean | null {
  if (mode === "on") {
    return true;
  }
  if (mode === "off") {
    return false;
  }
  return null;
}

export type SettingsUpdate = SwitchChange | MacuseSettingsChange;

export function applySettingsChange(
  state: MacuseSettingsState,
  change: SettingsUpdate,
): MacuseSettingsState {
  if ("tool" in change) {
    return { ...state, disabled: switched(state.disabled, change.tool, change.on) };
  }
  return {
    disabled: normalizeDisabled(change.disabled ?? state.disabled),
    idleTimeoutMs: change.idleTimeoutMs === undefined ? state.idleTimeoutMs : change.idleTimeoutMs,
    permissionPrompts:
      change.permissionPrompts === undefined ? state.permissionPrompts : change.permissionPrompts,
  };
}

export function editIdleTimeoutDraft(
  next: string,
  committedText: string,
  pending: boolean,
): string | undefined {
  return pending || next !== committedText ? next : undefined;
}

export function settleIdleTimeoutDraft(
  current: string | undefined,
  submitted: string,
): string | undefined {
  return current === submitted ? undefined : current;
}
