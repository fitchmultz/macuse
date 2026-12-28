import { randomUUID } from "node:crypto";
import { isObject } from "../guards.mjs";
import { createRuntimeTargets } from "../host-locality.mjs";

/** @import { RuntimeTargets } from "../host-locality.mjs" */
/** @import { ToolSpec } from "../tools.mjs" */
/** @import { DurableContext, DurableToolExecutionApi, DurableToolExecutionResult, MacuseLocalityState, StoreToken } from "./types.d.mts" */

/** @typedef {{hostId: string; runtimeId: string}} RuntimeIdentity */

/** @returns {MacuseLocalityState} */
export function initialLocalityState() {
  return {
    hostId: null,
    runtimeId: null,
    activeRecordingRuntimeId: null,
    activeRecordingSessionId: null,
    activeRecordingConversationId: null,
    activeRecordingHostId: null,
  };
}

/**
 * @param {{observedTargets?: RuntimeTargets | undefined; epoch?: string | undefined; liveSnapshots:Set<string>}} slot
 * @param {MacuseLocalityState} prior
 * @param {RuntimeIdentity} config
 */
export function ensureRuntimeTargets(slot, prior, config) {
  // Concurrent reads may still see the previous epoch while discovery commits.
  if (
    slot.observedTargets !== undefined ||
    prior.runtimeId === null ||
    slot.epoch === prior.runtimeId
  ) {
    return;
  }
  // A fork or reopened slot inherits the document, not the live native session.
  if (
    prior.hostId !== config.hostId ||
    prior.runtimeId !== config.runtimeId ||
    slot.epoch === undefined
  ) {
    slot.liveSnapshots.clear();
    slot.observedTargets =
      prior.hostId !== config.hostId
        ? createRuntimeTargets("migrated", prior.hostId)
        : createRuntimeTargets("restarted");
  }
  slot.epoch = prior.runtimeId;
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
 * @param {DurableToolExecutionResult} result
 * @param {{config:RuntimeIdentity; prior:MacuseLocalityState | undefined; sessionId:string | undefined; conversationKey:string}} context
 */
export function applyPostDispatchLocality(
  draft,
  spec,
  args,
  result,
  { config, prior, sessionId, conversationKey },
) {
  if (result.isError === true) {
    return;
  }
  const active = result.structuredOutput?.active;
  // A late completion must not take the conversation back from a newer runtime.
  if (draft.runtimeId !== (prior?.runtimeId ?? null) && draft.runtimeId !== config.runtimeId) {
    if (
      spec.name === "macuse_record_start" &&
      active === true &&
      draft.activeRecordingRuntimeId === null
    ) {
      updateRecordingLocality(draft, spec, args, active, config, sessionId, conversationKey);
    }
    return;
  }
  draft.hostId = config.hostId;
  draft.runtimeId = config.runtimeId;
  updateRecordingLocality(draft, spec, args, active, config, sessionId, conversationKey);
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {StoreToken<TDoc> | undefined} storeDoc
 * @param {TContext} context
 * @returns {Promise<string>}
 */
export async function localConversationKey(api, storeDoc, context) {
  const id = String(api.conversationId);
  if (storeDoc === undefined) {
    return id;
  }
  const snapshot = await api.snapshot?.(storeDoc, context);
  if (typeof snapshot?.storeId === "string" && snapshot.storeId.length > 0) {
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
