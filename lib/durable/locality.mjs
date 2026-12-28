import { randomUUID } from "node:crypto";
import { isObject, isUnknownArray } from "../guards.mjs";
import {
  createObservedHostTargets,
  extractUsedIds,
  observedHostNumericIds,
} from "../host-locality.mjs";

/** @import { ObservedHostTargets } from "../host-locality.mjs" */
/** @import { ToolSpec } from "../tools.mjs" */
/** @import { DurableContext, DurableDoc, DurableToolExecutionApi, DurableToolExecutionResult, MacuseLocalityState, MacuseStoreState } from "./types.d.mts" */

const MAX_TRACKED_HOST_IDS = 64;
const TARGET_PRODUCING_TOOLS = new Set([
  "macuse_list",
  "macuse_observe",
  "macuse_wait",
  "macuse_act",
]);

/**
 * @typedef {{
 *   observedTargets?: ObservedHostTargets | undefined;
 *   migrationKey?: string | undefined;
 * }} TrackedTargetsSlot
 */

/**
 * @typedef {{
 *   readonly fromHostId: string;
 *   readonly fromRuntimeId: string | null;
 *   readonly transitionCount: number;
 *   readonly priorHostWindowIds: readonly number[];
 *   readonly priorHostPids: readonly number[];
 *   readonly priorHostDisplayIds: readonly number[];
 *   readonly priorHostTabIds: readonly string[];
 *   readonly priorHostBrowserIds: readonly string[];
 *   readonly priorHostIdsOverflowed: boolean;
 * }} EffectiveMigration
 */

/**
 * @typedef {{
 *   readonly hostId: string;
 *   readonly runtimeId: string;
 * }} RuntimeIdentity
 */

/** @returns {MacuseLocalityState} */
export function initialLocalityState() {
  return {
    hostId: null,
    runtimeId: null,
    envId: null,
    observedOnRuntimeId: null,
    activeRecordingRuntimeId: null,
    activeRecordingSessionId: null,
    activeRecordingConversationId: null,
    activeRecordingHostId: null,
    migratedFromHostId: null,
    migratedFromRuntimeId: null,
    hostTransitionCount: 0,
    priorHostWindowIds: [],
    priorHostPids: [],
    priorHostDisplayIds: [],
    priorHostTabIds: [],
    priorHostBrowserIds: [],
    priorHostIdsOverflowed: false,
    currentHostWindowIds: [],
    currentHostPids: [],
    currentHostDisplayIds: [],
    currentHostTabIds: [],
    currentHostBrowserIds: [],
    currentHostIdsOverflowed: false,
  };
}

/** @param {unknown} value @returns {string | null} */
const nullableString = (value) => (typeof value === "string" ? value : null);

/** @param {unknown} value @returns {value is number} */
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

/** @param {unknown} value @returns {value is string} */
export const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;

/** @param {unknown} value @returns {number[]} */
const numberList = (value) => (isUnknownArray(value) ? value.filter(isFiniteNumber) : []);

/** @param {unknown} value @returns {string[]} */
const stringList = (value) => (isUnknownArray(value) ? value.filter(isNonEmptyString) : []);

/** @param {unknown} raw @returns {MacuseLocalityState | undefined} */
export function normalizeLocalityState(raw) {
  if (!isObject(raw)) {
    return;
  }
  return {
    hostId: nullableString(raw.hostId),
    runtimeId: nullableString(raw.runtimeId),
    envId: nullableString(raw.envId),
    observedOnRuntimeId: nullableString(raw.observedOnRuntimeId),
    activeRecordingRuntimeId: nullableString(raw.activeRecordingRuntimeId),
    activeRecordingSessionId: nullableString(raw.activeRecordingSessionId),
    activeRecordingConversationId: nullableString(raw.activeRecordingConversationId),
    activeRecordingHostId: nullableString(raw.activeRecordingHostId),
    migratedFromHostId: nullableString(raw.migratedFromHostId),
    migratedFromRuntimeId: nullableString(raw.migratedFromRuntimeId),
    hostTransitionCount:
      typeof raw.hostTransitionCount === "number" &&
      Number.isSafeInteger(raw.hostTransitionCount) &&
      raw.hostTransitionCount >= 0
        ? raw.hostTransitionCount
        : 0,
    priorHostWindowIds: numberList(raw.priorHostWindowIds),
    priorHostPids: numberList(raw.priorHostPids),
    priorHostDisplayIds: numberList(raw.priorHostDisplayIds),
    priorHostTabIds: stringList(raw.priorHostTabIds),
    priorHostBrowserIds: stringList(raw.priorHostBrowserIds),
    priorHostIdsOverflowed: raw.priorHostIdsOverflowed === true,
    currentHostWindowIds: numberList(raw.currentHostWindowIds),
    currentHostPids: numberList(raw.currentHostPids),
    currentHostDisplayIds: numberList(raw.currentHostDisplayIds),
    currentHostTabIds: stringList(raw.currentHostTabIds),
    currentHostBrowserIds: stringList(raw.currentHostBrowserIds),
    currentHostIdsOverflowed: raw.currentHostIdsOverflowed === true,
  };
}

/**
 * @template {number | string} T
 * @param {readonly T[]} existing
 * @param {readonly T[]} incoming
 * @param {boolean} alreadyOverflowed
 * @returns {{ values: T[]; overflowed: boolean }}
 */
function mergeBoundedIds(existing, incoming, alreadyOverflowed) {
  const seen = new Set(existing);
  const values = [...existing];
  let overflowed = alreadyOverflowed;
  for (const id of incoming) {
    if (seen.has(id)) {
      continue;
    }
    if (values.length >= MAX_TRACKED_HOST_IDS) {
      overflowed = true;
      continue;
    }
    seen.add(id);
    values.push(id);
  }
  return { values, overflowed };
}

/**
 * @param {MacuseLocalityState | undefined} prior
 * @param {string} hostId
 * @returns {EffectiveMigration | undefined}
 */
export function effectiveMigration(prior, hostId) {
  if (prior === undefined || prior.hostId === null) {
    return;
  }
  if (prior.hostId !== hostId) {
    const windowIds = mergeBoundedIds(
      prior.priorHostWindowIds,
      prior.currentHostWindowIds,
      prior.priorHostIdsOverflowed || prior.currentHostIdsOverflowed,
    );
    const pids = mergeBoundedIds(prior.priorHostPids, prior.currentHostPids, windowIds.overflowed);
    const displayIds = mergeBoundedIds(
      prior.priorHostDisplayIds,
      prior.currentHostDisplayIds,
      pids.overflowed,
    );
    const tabIds = mergeBoundedIds(
      prior.priorHostTabIds,
      prior.currentHostTabIds,
      displayIds.overflowed,
    );
    const browserIds = mergeBoundedIds(
      prior.priorHostBrowserIds,
      prior.currentHostBrowserIds,
      tabIds.overflowed,
    );
    return {
      fromHostId: prior.hostId,
      fromRuntimeId: prior.runtimeId,
      transitionCount: prior.hostTransitionCount + 1,
      priorHostWindowIds: windowIds.values,
      priorHostPids: pids.values,
      priorHostDisplayIds: displayIds.values,
      priorHostTabIds: tabIds.values,
      priorHostBrowserIds: browserIds.values,
      priorHostIdsOverflowed: browserIds.overflowed,
    };
  }
  if (prior.migratedFromHostId === null) {
    return;
  }
  return {
    fromHostId: prior.migratedFromHostId,
    fromRuntimeId: prior.migratedFromRuntimeId,
    transitionCount: prior.hostTransitionCount,
    priorHostWindowIds: prior.priorHostWindowIds,
    priorHostPids: prior.priorHostPids,
    priorHostDisplayIds: prior.priorHostDisplayIds,
    priorHostTabIds: prior.priorHostTabIds,
    priorHostBrowserIds: prior.priorHostBrowserIds,
    priorHostIdsOverflowed: prior.priorHostIdsOverflowed,
  };
}

/**
 * @param {TrackedTargetsSlot} slot
 * @param {MacuseLocalityState | undefined} prior
 * @param {RuntimeIdentity} config
 */
export function ensureObservedTargets(slot, prior, config) {
  const migration = effectiveMigration(prior, config.hostId);
  if (migration === undefined) {
    if (
      prior?.hostId === config.hostId &&
      prior.runtimeId !== null &&
      prior.runtimeId !== config.runtimeId
    ) {
      slot.observedTargets ??= createObservedHostTargets();
    }
    return;
  }
  const key = JSON.stringify([
    migration.fromHostId,
    migration.transitionCount,
    migration.fromRuntimeId,
    migration.priorHostWindowIds,
    migration.priorHostPids,
    migration.priorHostDisplayIds,
    migration.priorHostTabIds,
    migration.priorHostBrowserIds,
    migration.priorHostIdsOverflowed,
  ]);
  if (slot.observedTargets === undefined || slot.migrationKey !== key) {
    slot.migrationKey = key;
    slot.observedTargets = createObservedHostTargets({
      priorHostNumericIds: {
        windowIds: migration.priorHostWindowIds,
        pids: migration.priorHostPids,
        displayIds: migration.priorHostDisplayIds,
        tabIds: migration.priorHostTabIds,
        browserIds: migration.priorHostBrowserIds,
      },
      priorHostBrowserIds: migration.priorHostBrowserIds,
      priorHostTabIds: migration.priorHostTabIds,
      priorHostIdsOverflowed: migration.priorHostIdsOverflowed,
    });
  }
}

/**
 * @param {MacuseLocalityState} draft
 * @param {string} hostId
 */
export function applyHostTransition(draft, hostId) {
  if (draft.hostId === null || draft.hostId === hostId) {
    return;
  }
  const baseOverflow = draft.priorHostIdsOverflowed || draft.currentHostIdsOverflowed;
  const windows = mergeBoundedIds(
    numberList(draft.priorHostWindowIds),
    numberList(draft.currentHostWindowIds),
    baseOverflow,
  );
  const pids = mergeBoundedIds(
    numberList(draft.priorHostPids),
    numberList(draft.currentHostPids),
    windows.overflowed,
  );
  const displays = mergeBoundedIds(
    numberList(draft.priorHostDisplayIds),
    numberList(draft.currentHostDisplayIds),
    pids.overflowed,
  );
  const tabs = mergeBoundedIds(
    stringList(draft.priorHostTabIds),
    stringList(draft.currentHostTabIds),
    displays.overflowed,
  );
  const browsers = mergeBoundedIds(
    stringList(draft.priorHostBrowserIds),
    stringList(draft.currentHostBrowserIds),
    tabs.overflowed,
  );
  draft.migratedFromHostId = draft.hostId;
  draft.migratedFromRuntimeId = draft.runtimeId;
  draft.hostTransitionCount =
    typeof draft.hostTransitionCount === "number" &&
    Number.isSafeInteger(draft.hostTransitionCount) &&
    draft.hostTransitionCount >= 0
      ? draft.hostTransitionCount + 1
      : 1;
  draft.priorHostWindowIds = windows.values;
  draft.priorHostPids = pids.values;
  draft.priorHostDisplayIds = displays.values;
  draft.priorHostTabIds = tabs.values;
  draft.priorHostBrowserIds = browsers.values;
  draft.priorHostIdsOverflowed = browsers.overflowed;
  draft.currentHostWindowIds = [];
  draft.currentHostPids = [];
  draft.currentHostDisplayIds = [];
  draft.currentHostTabIds = [];
  draft.currentHostBrowserIds = [];
  draft.currentHostIdsOverflowed = false;
}

/**
 * @param {MacuseLocalityState} draft
 * @param {string} tool
 * @param {unknown} args
 * @param {unknown} structuredOutput
 */
function recordCurrentHostIds(draft, tool, args, structuredOutput) {
  const observed = observedHostNumericIds(structuredOutput);
  const used = extractUsedIds(tool, args);
  const windows = mergeBoundedIds(
    numberList(draft.currentHostWindowIds),
    [...observed.windowIds, ...used.windowIds],
    draft.currentHostIdsOverflowed,
  );
  const pids = mergeBoundedIds(
    numberList(draft.currentHostPids),
    [...observed.pids, ...used.pids],
    windows.overflowed,
  );
  const displays = mergeBoundedIds(
    numberList(draft.currentHostDisplayIds),
    [...observed.displayIds, ...used.displayIds],
    pids.overflowed,
  );
  const tabs = mergeBoundedIds(
    stringList(draft.currentHostTabIds),
    [...observed.tabIds, ...used.tabIds],
    displays.overflowed,
  );
  const browsers = mergeBoundedIds(
    stringList(draft.currentHostBrowserIds),
    [...observed.browserIds, ...used.browserIds],
    tabs.overflowed,
  );
  draft.currentHostWindowIds = windows.values;
  draft.currentHostPids = pids.values;
  draft.currentHostDisplayIds = displays.values;
  draft.currentHostTabIds = tabs.values;
  draft.currentHostBrowserIds = browsers.values;
  draft.currentHostIdsOverflowed = browsers.overflowed;
}

/**
 * @param {MacuseLocalityState} draft
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {unknown} active
 * @param {RuntimeIdentity} config
 * @param {string | undefined} sessionId
 * @param {string} conversationKey
 */
function updateRecordingLocality(draft, spec, args, active, config, sessionId, conversationKey) {
  if (
    active === true &&
    (spec.name === "macuse_record_start" ||
      (spec.name === "macuse_record_status" && draft.activeRecordingRuntimeId === null))
  ) {
    draft.activeRecordingRuntimeId = config.runtimeId;
    draft.activeRecordingSessionId = sessionId ?? null;
    draft.activeRecordingConversationId = conversationKey;
    draft.activeRecordingHostId = config.hostId;
    return;
  }
  const clearsRecording =
    spec.name === "macuse_record_stop" ||
    (spec.name === "macuse_record_start" && active === false) ||
    (spec.name === "macuse_reset" && isObject(args) && args.restart === true) ||
    (spec.name === "macuse_record_status" && active === false);
  if (clearsRecording) {
    draft.activeRecordingRuntimeId = null;
    draft.activeRecordingSessionId = null;
    draft.activeRecordingConversationId = null;
    draft.activeRecordingHostId = null;
  }
}

/**
 * @param {MacuseLocalityState} draft
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {DurableToolExecutionResult} normalized
 * @param {{
 *   readonly envId: string;
 *   readonly config: RuntimeIdentity;
 *   readonly sessionId: string | undefined;
 *   readonly conversationKey: string;
 *   readonly priorTransitionCount: number;
 * }} context
 */
export function applyPostDispatchLocality(
  draft,
  spec,
  args,
  normalized,
  { envId, config, sessionId, conversationKey, priorTransitionCount },
) {
  if (normalized.isError === true) {
    return;
  }
  const active = normalized.structuredOutput?.active;
  if (draft.hostTransitionCount > priorTransitionCount && draft.hostId !== config.hostId) {
    if (
      spec.name === "macuse_record_start" &&
      active === true &&
      draft.activeRecordingRuntimeId === null
    ) {
      updateRecordingLocality(draft, spec, args, active, config, sessionId, conversationKey);
    }
    return;
  }
  applyHostTransition(draft, config.hostId);
  draft.hostId = config.hostId;
  draft.runtimeId = config.runtimeId;
  draft.envId = envId;
  if (TARGET_PRODUCING_TOOLS.has(spec.name)) {
    recordCurrentHostIds(draft, spec.name, args, normalized.structuredOutput);
  }
  if (spec.name === "macuse_list" || spec.name === "macuse_observe") {
    draft.observedOnRuntimeId = config.runtimeId;
  }
  updateRecordingLocality(draft, spec, args, active, config, sessionId, conversationKey);
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {DurableDoc<MacuseStoreState> | undefined} storeDoc
 * @param {TContext} context
 * @returns {Promise<string>}
 */
export async function localConversationKey(api, storeDoc, context) {
  const id = String(api.conversationId);
  if (storeDoc === undefined) {
    return id;
  }
  const snapshot = await api.snapshot?.(storeDoc, context);
  if (isNonEmptyString(snapshot?.storeId)) {
    return `${snapshot.storeId}:${id}`;
  }
  if (api.commit === undefined) {
    throw new Error("Macuse needs Durable document storage to isolate local sessions.");
  }
  const storeId = await api.commit(async (tx) => {
    const draft = await tx.doc(storeDoc);
    draft.storeId ??= randomUUID();
    return draft.storeId;
  }, context);
  return `${storeId}:${id}`;
}
