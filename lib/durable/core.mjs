import { randomUUID } from "node:crypto";
import { MACOS_GUIDANCE, MACOS_REMOTE_UNAVAILABLE_GUIDANCE } from "../guidance.mjs";
import { isObject, isUnknownArray } from "../guards.mjs";
import {
  extractHostHandleRefs,
  extractMintedSnapshotIds,
  isLocalExecutionEnv,
  isNativeMacosArm64,
  listRequestsPrompt,
  pinVerifiedTarget,
  resolveHostId,
  validateLocalCwd,
} from "../host-locality.mjs";
import { tools } from "../tools.mjs";
import {
  applyPostDispatchLocality,
  ensureObservedTargets,
  initialLocalityState,
  localConversationKey,
  normalizeLocalityState,
} from "./locality.mjs";

/** @import { JsonObject, JsonValue } from "@earendil-works/pi-ai" */
/** @import { ObservedHostTargets } from "../host-locality.mjs" */
/** @import { MacuseResult } from "../macuse-session.mjs" */
/** @import { ToolSpec } from "../tools.mjs" */
/**
 * @import {
 *   DurableContext,
 *   DurableDoc,
 *   DurableExecutionEnv,
 *   DurablePromptInput,
 *   DurableToolExecutionApi,
 *   DurableToolExecutionResult,
 *   MacuseDurableController,
 *   MacuseDurableExtension,
 *   MacuseDurableHandle,
 *   MacuseDurableOptions,
 *   MacuseDurablePrimitives,
 *   MacuseDurableSection,
 *   MacuseDurableTool,
 *   MacuseDurableToolDefinition,
 *   MacuseLocalityState,
 *   MacuseSessionLike,
 * } from "./types.d.mts"
 */

export const MACUSE_DURABLE_EXTENSION_NAME = "fitchmultz.macuse";
export const MACUSE_LOCALITY_DOC_KIND = "fitchmultz.macuse.locality";
export const MACUSE_DISPATCH_MEMO_KEY = "macuseDispatch";

const IMAGE_TOOLS = new Set(["macuse_observe", "macuse_act", "macuse_wait"]);
const PARALLEL_TOOLS = new Set(["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"]);
const SAFE_REPLAY_TOOLS = new Set(["macuse_list", "macuse_record_status"]);
const PROVENANCE_CHECKED_TOOLS = new Set(["macuse_act", "macuse_wait", "macuse_observe"]);
const TARGET_PRODUCING_TOOLS = new Set([
  "macuse_list",
  "macuse_observe",
  "macuse_wait",
  "macuse_act",
]);

/**
 * @typedef {{
 *   session?: MacuseSessionLike | undefined;
 *   readonly conversationKey: string;
 *   sessionId: string;
 *   pending?: Promise<MacuseSessionLike> | undefined;
 *   stopping?: Promise<void> | undefined;
 *   observedTargets?: ObservedHostTargets | undefined;
 *   migrationKey?: string | undefined;
 *   readonly liveSnapshots: Set<string>;
 * }} ConversationSlot
 */

/**
 * @typedef {{
 *   readonly hostId: string;
 *   readonly runtimeId: string;
 *   readonly requireLocalEnv: boolean;
 *   readonly cwd: string | undefined;
 *   readonly requestCode: MacuseDurableOptions["requestCode"];
 * }} RuntimeConfig
 */

/** @param {unknown} error @returns {string} */
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/** @param {unknown} value @returns {JsonValue | undefined} */
function toJsonValue(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (isUnknownArray(value)) {
    /** @type {JsonValue[]} */
    const items = [];
    for (const item of value) {
      const converted = toJsonValue(item);
      if (converted !== undefined) {
        items.push(converted);
      }
    }
    return items;
  }
  if (isObject(value)) {
    return toJsonObject(value);
  }
  return;
}

/** @param {Record<string, unknown>} record @returns {JsonObject} */
function toJsonObject(record) {
  /** @type {JsonObject} */
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    const converted = toJsonValue(value);
    if (converted !== undefined) {
      out[key] = converted;
    }
  }
  return out;
}

/** @param {string} tool @param {unknown} params @returns {number | null} */
function batchActionCount(tool, params) {
  if (tool !== "macuse_act" || !isObject(params)) {
    return null;
  }
  if (isUnknownArray(params.actions)) {
    return params.actions.length;
  }
  return isObject(params.action) ? 1 : null;
}

/** @param {string} tool @param {unknown} params @returns {boolean} */
function isReadOnlyPageAct(tool, params) {
  if (tool !== "macuse_act" || !isObject(params)) {
    return false;
  }
  /** @type {unknown[]} */
  let steps = [];
  if (isUnknownArray(params.actions)) {
    steps = params.actions;
  } else if (isObject(params.action)) {
    steps = [params.action];
  }
  return (
    steps.length > 0 &&
    steps.every(
      (step) => isObject(step) && (step.type === "page_read" || step.type === "page_wait"),
    )
  );
}

/**
 * @param {string} tool
 * @param {string} message
 * @param {string | undefined} code
 * @param {{ readonly hostId: string; readonly runtimeId: string }} identity
 * @param {number | null} [actionCount]
 * @returns {DurableToolExecutionResult}
 */
function notDispatchedToolResult(tool, message, code, identity, actionCount = null) {
  const error = code === undefined ? { message } : { message, code };
  return {
    output: [{ type: "text", text: message }],
    isError: true,
    structuredOutput: {
      tool,
      isError: true,
      error,
      dispatched: false,
      outcome: "not_dispatched",
      steps: [],
      completedCount: tool === "macuse_act" ? 0 : null,
      totalCount: actionCount,
      savedImage: null,
      summary: message,
    },
    details: {
      macuse: {
        tool,
        isError: true,
        outcome: "not_dispatched",
        dispatched: false,
        error,
        hostId: identity.hostId,
        runtimeId: identity.runtimeId,
      },
    },
  };
}

/**
 * @param {string} tool
 * @param {string} message
 * @param {{ readonly hostId: string; readonly runtimeId: string }} identity
 * @param {number | null} [actionCount]
 * @returns {DurableToolExecutionResult}
 */
function unknownOutcomeToolResult(tool, message, identity, actionCount = null) {
  const error = { message, code: "unknown_outcome" };
  return {
    output: [{ type: "text", text: message }],
    isError: true,
    structuredOutput: {
      tool,
      isError: true,
      error,
      dispatched: true,
      outcome: "unknown",
      steps: [],
      completedCount: null,
      totalCount: actionCount,
      savedImage: null,
      summary: message,
    },
    details: {
      macuse: {
        tool,
        isError: true,
        outcome: "unknown",
        dispatched: true,
        error,
        hostId: identity.hostId,
        runtimeId: identity.runtimeId,
      },
    },
  };
}

/**
 * @param {string} tool
 * @param {string} summary
 * @param {{ readonly hostId: string; readonly runtimeId: string }} identity
 * @returns {DurableToolExecutionResult}
 */
function disconnectedRecordingResult(tool, summary, identity) {
  const stopExtras =
    tool === "macuse_record_stop" ? { stepsPreview: [], previewTruncated: false } : {};
  return {
    output: [{ type: "text", text: summary }],
    isError: false,
    structuredOutput: {
      tool,
      isError: false,
      error: null,
      dispatched: false,
      outcome: null,
      steps: [],
      completedCount: null,
      totalCount: null,
      savedImage: null,
      active: false,
      state: "stopped",
      stopReason: "disconnect",
      summary,
      ...stopExtras,
    },
    details: {
      macuse: {
        tool,
        isError: false,
        active: false,
        state: "stopped",
        stopReason: "disconnect",
        summary,
        hostId: identity.hostId,
        runtimeId: identity.runtimeId,
      },
    },
  };
}

/** @type {Set<() => Promise<void>>} */
const activeCleanupStops = new Set();
/** @type {(() => void) | undefined} */
let detachSharedCleanup;
/** @type {Promise<void> | undefined} */
let inFlightCleanup;

/** @returns {() => void} */
function installSharedProcessCleanup() {
  /** @type {readonly NodeJS.Signals[]} */
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const reportError = (/** @type {unknown} */ error) => {
    process.stderr.write(`macuse cleanup failed: ${errorMessage(error)}\n`);
  };
  const detach = () => {
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
    process.off("beforeExit", beforeExit);
    if (detachSharedCleanup === detach) {
      detachSharedCleanup = undefined;
    }
  };
  const runAllStops = () => {
    if (inFlightCleanup !== undefined) {
      return inFlightCleanup;
    }
    const task = (async () => {
      try {
        while (activeCleanupStops.size > 0) {
          const stops = [...activeCleanupStops];
          activeCleanupStops.clear();
          const settled = await Promise.allSettled(stops.map((fn) => fn()));
          for (const item of settled) {
            if (item.status === "rejected") {
              reportError(item.reason);
            }
          }
        }
      } finally {
        inFlightCleanup = undefined;
        if (activeCleanupStops.size === 0) {
          detach();
        }
      }
    })();
    inFlightCleanup = task;
    return task;
  };
  /** @param {NodeJS.Signals} signal */
  const finishSignal = async (signal) => {
    await runAllStops();
    detach();
    if (process.listenerCount(signal) === 0) {
      process.kill(process.pid, signal);
    }
  };
  /** @param {NodeJS.Signals} signal */
  const onSignal = (signal) => {
    finishSignal(signal).catch(reportError);
  };
  const beforeExit = () => {
    runAllStops().catch(reportError);
  };
  for (const signal of signals) {
    process.on(signal, onSignal);
  }
  process.on("beforeExit", beforeExit);
  return detach;
}

/** @param {() => Promise<void>} stop @returns {() => void} */
function registerProcessCleanup(stop) {
  activeCleanupStops.add(stop);
  detachSharedCleanup ??= installSharedProcessCleanup();
  return () => {
    activeCleanupStops.delete(stop);
    if (
      activeCleanupStops.size === 0 &&
      inFlightCleanup === undefined &&
      detachSharedCleanup !== undefined
    ) {
      detachSharedCleanup();
    }
  };
}

/**
 * @param {MacuseDurableOptions["createSession"]} createSession
 */
function createConversationRegistry(createSession) {
  /** @type {Map<string, ConversationSlot>} */
  const slots = new Map();
  /** @type {(() => void) | undefined} */
  let detachCleanup;
  let drainingAll = 0;

  /** @returns {boolean} */
  const hasActiveSessions = () => {
    for (const slot of slots.values()) {
      if (slot.session !== undefined || slot.pending !== undefined || slot.stopping !== undefined) {
        return true;
      }
    }
    return false;
  };

  const maybeDetachCleanup = () => {
    if (drainingAll === 0 && !hasActiveSessions() && detachCleanup !== undefined) {
      detachCleanup();
      detachCleanup = undefined;
    }
  };

  /** @param {string} key @returns {ConversationSlot} */
  const getOrCreateSlot = (key) => {
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = { conversationKey: key, sessionId: randomUUID(), liveSnapshots: new Set() };
      slots.set(key, slot);
    }
    return slot;
  };

  /**
   * @param {ConversationSlot} slot
   * @param {string} checkedSessionId
   * @returns {boolean}
   */
  const isSlotCurrent = (slot, checkedSessionId) =>
    slots.get(slot.conversationKey) === slot &&
    slot.stopping === undefined &&
    slot.sessionId === checkedSessionId;

  /** @param {string} key @returns {Promise<void>} */
  const stopKey = (key) => {
    const slot = slots.get(key);
    if (slot === undefined) {
      return Promise.resolve();
    }
    if (slot.stopping !== undefined) {
      return slot.stopping;
    }
    const owned = slot.pending;
    slot.pending = undefined;
    slot.session = undefined;
    slot.sessionId = randomUUID();
    slot.observedTargets = undefined;
    slot.migrationKey = undefined;
    slot.liveSnapshots.clear();
    if (owned === undefined) {
      slots.delete(key);
      maybeDetachCleanup();
      return Promise.resolve();
    }
    slot.stopping = owned
      .then(
        (current) => current.stop(),
        () => undefined,
      )
      .finally(() => {
        slot.stopping = undefined;
        if (slots.get(key) === slot && slot.pending === undefined) {
          slots.delete(key);
        }
        maybeDetachCleanup();
      });
    return slot.stopping;
  };

  /** @param {unknown} conversationId @returns {Promise<void>} */
  const stopConversation = (conversationId) => stopKey(String(conversationId));

  /** @returns {Promise<void>} */
  const stopAll = async () => {
    /** @type {unknown} */
    let firstRejection;
    let hasRejection = false;
    drainingAll += 1;
    try {
      while (slots.size > 0) {
        const keys = [...slots.keys()];
        const settled = await Promise.allSettled(keys.map((key) => stopKey(key)));
        if (!hasRejection) {
          const rejected = settled.find((item) => item.status === "rejected");
          if (rejected !== undefined) {
            hasRejection = true;
            firstRejection = rejected.reason;
          }
        }
      }
      if (hasRejection) {
        throw firstRejection instanceof Error ? firstRejection : new Error(String(firstRejection));
      }
    } finally {
      drainingAll -= 1;
      maybeDetachCleanup();
    }
  };

  /**
   * @param {string} cwd
   * @param {ConversationSlot} expectedSlot
   * @param {string} checkedSessionId
   * @returns {Promise<MacuseSessionLike>}
   */
  const getOrCreateSession = async (cwd, expectedSlot, checkedSessionId) => {
    if (createSession === undefined) {
      throw new Error("Macuse session factory is not configured.");
    }
    if (!isSlotCurrent(expectedSlot, checkedSessionId)) {
      throw new Error("Macuse local session was detached or restarted before dispatch.");
    }
    if (expectedSlot.session !== undefined) {
      return expectedSlot.session;
    }
    expectedSlot.pending ??= Promise.resolve().then(() => createSession({ cwd }));
    detachCleanup ??= registerProcessCleanup(stopAll);
    const owned = expectedSlot.pending;
    const current = await owned.catch((/** @type {unknown} */ error) => {
      if (expectedSlot.pending === owned) {
        expectedSlot.pending = undefined;
        maybeDetachCleanup();
      }
      throw error;
    });
    if (expectedSlot.pending !== owned || !isSlotCurrent(expectedSlot, checkedSessionId)) {
      throw new Error("Macuse session stopped or restarted before dispatch.");
    }
    expectedSlot.session = current;
    return current;
  };

  /** @returns {string[]} */
  const activeConversationIds = () => {
    /** @type {string[]} */
    const active = [];
    for (const [key, slot] of slots.entries()) {
      if (slot.session !== undefined || slot.pending !== undefined) {
        active.push(key);
      }
    }
    return active;
  };

  return {
    getOrCreateSlot,
    isSlotCurrent,
    getOrCreateSession,
    stopConversation,
    stopAll,
    activeConversationIds,
  };
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {TDoc | undefined} localityDoc
 * @param {TContext} context
 * @returns {Promise<MacuseLocalityState | undefined>}
 */
async function readLocality(api, localityDoc, context) {
  if (localityDoc === undefined || typeof api.snapshot !== "function") {
    return;
  }
  const raw = await api.snapshot(localityDoc, api.conversationId, context);
  return normalizeLocalityState(raw);
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {TDoc | undefined} localityDoc
 * @param {TContext} context
 * @param {(draft: MacuseLocalityState) => void} update
 * @returns {Promise<void>}
 */
async function commitLocality(api, localityDoc, context, update) {
  if (localityDoc === undefined || typeof api.commit !== "function") {
    return;
  }
  await api.commit(async (tx) => {
    const draft = await tx.doc(localityDoc, api.conversationId);
    update(draft);
  }, context);
}

/**
 * @param {ToolSpec} spec
 * @param {{ readonly conversationId: unknown; readonly env?: DurableExecutionEnv | undefined }} api
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {{ readonly ok: true; readonly cwd: string } | { readonly ok: false; readonly stopLocal: boolean; readonly result: DurableToolExecutionResult }}
 */
function validateEnvironmentSync(spec, api, config, actionCount) {
  if (api.env !== undefined && !isLocalExecutionEnv(api.env)) {
    return {
      ok: false,
      stopLocal: true,
      result: notDispatchedToolResult(
        spec.name,
        `Macuse runs locally on Apple Silicon macOS (node:local) and will not target the local host while this conversation uses remote environment "${api.env.id}".`,
        "wrong_host",
        config,
        actionCount,
      ),
    };
  }
  if (api.env === undefined && config.requireLocalEnv) {
    return {
      ok: false,
      stopLocal: true,
      result: notDispatchedToolResult(
        spec.name,
        "Macuse requires a local Apple Silicon macOS machine with work access (node:local).",
        "wrong_host",
        config,
        actionCount,
      ),
    };
  }
  const cwdCandidate = api.env?.cwd ?? config.cwd ?? process.cwd();
  const validated = validateLocalCwd(cwdCandidate);
  if (!validated.ok) {
    return {
      ok: false,
      stopLocal: false,
      result: notDispatchedToolResult(
        spec.name,
        validated.message,
        "invalid_argument",
        config,
        actionCount,
      ),
    };
  }
  return { ok: true, cwd: validated.cwd };
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {ToolSpec} spec
 * @param {MacuseLocalityState} prior
 * @param {ConversationSlot} slot
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {TDoc | undefined} localityDoc
 * @param {TContext} context
 * @param {RuntimeConfig} config
 * @returns {Promise<DurableToolExecutionResult | undefined>}
 */
async function checkDisconnectedRecording(spec, prior, slot, api, localityDoc, context, config) {
  if (spec.name !== "macuse_record_status" && spec.name !== "macuse_record_stop") {
    return;
  }
  if (
    prior.activeRecordingRuntimeId === null ||
    (prior.activeRecordingConversationId !== null &&
      prior.activeRecordingConversationId !== slot.conversationKey)
  ) {
    return;
  }
  const sameSession =
    prior.activeRecordingRuntimeId === config.runtimeId &&
    prior.activeRecordingSessionId !== null &&
    prior.activeRecordingSessionId === slot.sessionId;
  if (sameSession) {
    return;
  }
  const recordingHostId = prior.activeRecordingHostId ?? prior.hostId;
  const crossHost = recordingHostId !== null && recordingHostId !== config.hostId;
  await commitLocality(api, localityDoc, context, (draft) => {
    if (
      draft.activeRecordingRuntimeId === prior.activeRecordingRuntimeId &&
      draft.activeRecordingSessionId === prior.activeRecordingSessionId
    ) {
      draft.activeRecordingRuntimeId = null;
      draft.activeRecordingSessionId = null;
      draft.activeRecordingConversationId = null;
      draft.activeRecordingHostId = null;
    }
  });
  const summary = crossHost
    ? `Previous workflow recording on macOS host ${recordingHostId} does not carry across to host ${config.hostId}.`
    : "Previous workflow recording ended when the host process restarted or disconnected.";
  return disconnectedRecordingResult(spec.name, summary, config);
}

/**
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {MacuseLocalityState | undefined} prior
 * @param {ConversationSlot} slot
 * @param {ObservedHostTargets | undefined} checkedTracker
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {{ args: unknown } | { failure: DurableToolExecutionResult }}
 */
function checkTargetProvenance(spec, args, prior, slot, checkedTracker, config, actionCount) {
  /** @param {string} message @param {string} [code] */
  const refuse = (message, code = "wrong_host") => ({
    failure: notDispatchedToolResult(spec.name, message, code, config, actionCount),
  });
  if (slot.observedTargets !== checkedTracker) {
    return refuse(
      "Macuse host locality changed before dispatch; list or observe targets on this Mac again.",
    );
  }
  if (!PROVENANCE_CHECKED_TOOLS.has(spec.name) || prior === undefined) {
    return { args };
  }
  const refs = extractHostHandleRefs(spec.name, args);
  const stale =
    prior.runtimeId !== null && refs.snapshotIds.some((id) => !slot.liveSnapshots.has(id));
  const fromHost = prior.hostId === config.hostId ? prior.migratedFromHostId : prior.hostId;
  const check = checkedTracker?.hasProvenanceFor(refs, {
    isObserve: spec.name === "macuse_observe",
  });
  if (stale && (fromHost === null || check?.ok === true)) {
    return refuse(
      "Macuse reconnected after a process restart; prior AX snapshots were invalidated. Observe again.",
      "stale_snapshot",
    );
  }
  if (check !== undefined && !check.ok) {
    return refuse(
      fromHost === null
        ? check.reason
        : `This conversation moved from macOS host ${fromHost} to ${config.hostId}. ${check.reason}`,
    );
  }
  return { args: pinVerifiedTarget(args, check) };
}

/**
 * @param {ConversationSlot} slot
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {DurableToolExecutionResult} normalized
 * @param {ObservedHostTargets | undefined} checkedTracker
 */
function recordSlotPostDispatchState(slot, spec, args, normalized, checkedTracker) {
  const trackerCurrent =
    slot.observedTargets !== undefined && slot.observedTargets === checkedTracker;
  if (normalized.isError === true) {
    if (spec.name === "macuse_act" && trackerCurrent && slot.observedTargets !== undefined) {
      slot.observedTargets.invalidateClosedTabs(normalized.structuredOutput);
    }
    return;
  }
  if (spec.name === "macuse_reset") {
    slot.liveSnapshots.clear();
    if (isObject(args) && args.restart === true) {
      slot.sessionId = randomUUID();
      slot.observedTargets = undefined;
    }
    return;
  }
  if (IMAGE_TOOLS.has(spec.name)) {
    for (const id of extractMintedSnapshotIds(normalized.structuredOutput)) {
      slot.liveSnapshots.add(id);
    }
  }
  if (
    trackerCurrent &&
    slot.observedTargets !== undefined &&
    TARGET_PRODUCING_TOOLS.has(spec.name)
  ) {
    slot.observedTargets.recordResult(normalized.structuredOutput, {
      fromObserve: spec.name === "macuse_observe",
      fromReadOnlyPageAct: isReadOnlyPageAct(spec.name, args),
    });
  }
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {TContext} context
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {Promise<DurableToolExecutionResult | undefined>}
 */
async function checkDispatchMemo(spec, args, api, context, config, actionCount) {
  const needsMemo =
    !SAFE_REPLAY_TOOLS.has(spec.name) || (spec.name === "macuse_list" && listRequestsPrompt(args));
  if (!needsMemo) {
    return;
  }
  if (typeof api.memo !== "function") {
    return notDispatchedToolResult(
      spec.name,
      `Macuse cannot safely dispatch ${spec.name} without Durable replay protection (api.memo).`,
      "replay_unavailable",
      config,
      actionCount,
    );
  }
  const attemptId = randomUUID();
  const claimed = await api.memo(
    MACUSE_DISPATCH_MEMO_KEY,
    {
      attemptId,
      tool: spec.name,
      hostId: config.hostId,
      runtimeId: config.runtimeId,
    },
    context,
  );
  if (!isObject(claimed) || claimed.attemptId !== attemptId) {
    return unknownOutcomeToolResult(
      spec.name,
      `Refused to replay ${spec.name} after an earlier dispatch attempt; inspect fresh state before acting again.`,
      config,
      actionCount,
    );
  }
  return;
}

/**
 * @param {ToolSpec} spec
 * @param {MacuseResult} result
 * @param {RuntimeConfig} config
 * @returns {DurableToolExecutionResult}
 */
function normalizeSessionResult(spec, result, config) {
  const image = IMAGE_TOOLS.has(spec.name)
    ? result.content.find((part) => part.type === "image")
    : undefined;
  const structuredOutput =
    image === undefined ? result.structuredContent : { ...result.structuredContent, image };
  const details = {
    macuse: {
      ...toJsonObject(result.details.macuse),
      hostId: config.hostId,
      runtimeId: config.runtimeId,
    },
  };
  return {
    output: result.content,
    isError: result.isError,
    structuredOutput,
    details,
  };
}

/**
 * @param {{
 *   readonly spec: ToolSpec;
 *   readonly args: unknown;
 *   readonly slot: ConversationSlot;
 *   readonly checkedSessionId: string;
 *   readonly checkedTracker: ObservedHostTargets | undefined;
 *   readonly prior: MacuseLocalityState | undefined;
 *   readonly cwd: string;
 *   readonly context: DurableContext;
 *   readonly config: RuntimeConfig;
 *   readonly registry: ReturnType<typeof createConversationRegistry>;
 *   readonly actionCount: number | null;
 * }} input
 * @returns {Promise<{ readonly result: DurableToolExecutionResult; readonly dispatchedSessionId: string | undefined }>}
 */
async function dispatchToSession({
  spec,
  args,
  slot,
  checkedSessionId,
  checkedTracker,
  prior,
  cwd,
  context,
  config,
  registry,
  actionCount,
}) {
  let session;
  try {
    session = await registry.getOrCreateSession(cwd, slot, checkedSessionId);
  } catch (error) {
    return {
      result: notDispatchedToolResult(
        spec.name,
        errorMessage(error),
        registry.isSlotCurrent(slot, checkedSessionId) ? "session_init_failed" : "wrong_host",
        config,
        actionCount,
      ),
      dispatchedSessionId: undefined,
    };
  }
  if (!registry.isSlotCurrent(slot, checkedSessionId)) {
    return {
      result: notDispatchedToolResult(
        spec.name,
        "Macuse local session was detached or restarted before dispatch.",
        "wrong_host",
        config,
        actionCount,
      ),
      dispatchedSessionId: undefined,
    };
  }
  const checked = checkTargetProvenance(
    spec,
    args,
    prior,
    slot,
    checkedTracker,
    config,
    actionCount,
  );
  if ("failure" in checked) {
    return { result: checked.failure, dispatchedSessionId: undefined };
  }
  const dispatchedSessionId = slot.sessionId;
  try {
    const rawResult = await session.callTool(spec.name, checked.args, {
      cwd,
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      ...(spec.name === "macuse_act" && config.requestCode !== undefined
        ? { requestCode: config.requestCode }
        : {}),
    });
    return { result: normalizeSessionResult(spec, rawResult, config), dispatchedSessionId };
  } catch (error) {
    return {
      result: unknownOutcomeToolResult(spec.name, errorMessage(error), config, actionCount),
      dispatchedSessionId,
    };
  }
}

/**
 * @param {ToolSpec} spec
 * @param {"durable" | "roam"} hostKind
 * @returns {{ readonly deferred?: true; readonly direct?: true }}
 */
function exposureFields(spec, hostKind) {
  if (hostKind === "roam") {
    return spec.exposure === "deferred" ? {} : { direct: true };
  }
  return spec.exposure === "deferred" ? { deferred: true } : {};
}

/**
 * @param {unknown} value
 * @returns {value is MacuseDurablePrimitives}
 */
export function isDurableHost(value) {
  return (
    isObject(value) &&
    typeof value.defineExtension === "function" &&
    typeof value.defineTool === "function" &&
    typeof value.section === "function"
  );
}

/**
 * @template [TTool=MacuseDurableTool]
 * @template [TSection=MacuseDurableSection]
 * @template [TExtension=MacuseDurableExtension<TTool, TSection>]
 * @template {DurableContext} [TContext=DurableContext]
 * @template [TConversationId=unknown]
 * @template [TDoc=DurableDoc<MacuseLocalityState>]
 * @param {MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>} primitives
 * @param {MacuseDurableOptions} [options]
 * @returns {MacuseDurableHandle<TExtension>}
 */
export function createMacuseDurableHostWithPrimitives(primitives, options = {}) {
  const hostId = resolveHostId({ hostId: options.hostId });
  const runtimeId = randomUUID();
  const name = options.name ?? MACUSE_DURABLE_EXTENSION_NAME;
  const hostKind = options.host ?? "durable";
  const requireLocalEnv = options.requireLocalEnv ?? hostKind === "roam";
  const registry = createConversationRegistry(options.createSession);

  /** @type {MacuseDurableController} */
  const controller = {
    hostId,
    runtimeId,
    activeConversationIds: registry.activeConversationIds,
    stopConversation: registry.stopConversation,
    stopAll: registry.stopAll,
  };

  if (!isNativeMacosArm64(options.platform, options.arch)) {
    return {
      extension: primitives.defineExtension({ name, tools: [], sections: [] }),
      controller,
    };
  }

  /** @type {RuntimeConfig} */
  const config = {
    hostId,
    runtimeId,
    requireLocalEnv,
    cwd: options.cwd,
    requestCode: options.requestCode,
  };

  const localityDoc =
    typeof primitives.defineDoc === "function"
      ? primitives.defineDoc({
          kind: MACUSE_LOCALITY_DOC_KIND,
          version: 1,
          scope: "conversation",
          history: "latest",
          fork: "current",
          initial: initialLocalityState,
          checkpointWhen: () => true,
        })
      : undefined;

  const storeDoc = primitives.defineDoc?.({
    kind: "fitchmultz.macuse.store",
    version: 1,
    scope: "session",
    initial: () => ({ storeId: null }),
    checkpointWhen: () => true,
  });

  /**
   * @param {unknown} conversationId
   * @param {DurablePromptInput<TContext>["read"] | DurableToolExecutionApi<TContext, TConversationId, TDoc>} read
   * @param {TContext} context
   */
  const stopLocal = async (conversationId, read, context) => {
    if (typeof conversationId !== "string" && typeof conversationId !== "number") {
      return;
    }
    const id = String(conversationId);
    if (storeDoc === undefined) {
      await registry.stopConversation(id);
      return;
    }
    const snapshot = await read?.snapshot?.(storeDoc, context);
    if (typeof snapshot?.storeId === "string") {
      await registry.stopConversation(`${snapshot.storeId}:${id}`);
    }
  };

  /**
   * @param {ToolSpec} spec
   * @returns {MacuseDurableToolDefinition<TContext, TConversationId, TDoc>}
   */
  const buildTool = (spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.inputSchema,
    structuredOutputSchema: spec.outputSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: PARALLEL_TOOLS.has(spec.name) ? "parallel" : "sequential",
    replay: SAFE_REPLAY_TOOLS.has(spec.name) ? "safe" : "unsafe",
    ...exposureFields(spec, hostKind),
    execute: async (args, api, context) => {
      const actionCount = batchActionCount(spec.name, args);
      const envCheck = validateEnvironmentSync(spec, api, config, actionCount);
      if (!envCheck.ok) {
        if (envCheck.stopLocal) {
          await stopLocal(api.conversationId, api, context);
        }
        return envCheck.result;
      }
      const key = await localConversationKey(api, storeDoc, context);
      const slot = registry.getOrCreateSlot(key);
      const checkedSessionId = slot.sessionId;
      const prior = await readLocality(api, localityDoc, context);
      if (prior !== undefined) {
        const recordingReply = await checkDisconnectedRecording(
          spec,
          prior,
          slot,
          api,
          localityDoc,
          context,
          config,
        );
        if (recordingReply !== undefined) {
          return recordingReply;
        }
        ensureObservedTargets(slot, prior, config);
      }
      const checkedTracker = slot.observedTargets;
      const checked = checkTargetProvenance(
        spec,
        args,
        prior,
        slot,
        checkedTracker,
        config,
        actionCount,
      );
      if ("failure" in checked) {
        return checked.failure;
      }
      const memoFailure = await checkDispatchMemo(spec, args, api, context, config, actionCount);
      if (memoFailure !== undefined) {
        return memoFailure;
      }
      if (!registry.isSlotCurrent(slot, checkedSessionId)) {
        return notDispatchedToolResult(
          spec.name,
          "Macuse local session was detached or restarted before dispatch.",
          "wrong_host",
          config,
          actionCount,
        );
      }
      const { result: normalized, dispatchedSessionId } = await dispatchToSession({
        spec,
        args: checked.args,
        slot,
        checkedSessionId,
        checkedTracker,
        prior,
        cwd: envCheck.cwd,
        context,
        config,
        registry,
        actionCount,
      });
      const slotStillCurrent =
        dispatchedSessionId !== undefined && registry.isSlotCurrent(slot, dispatchedSessionId);
      if (slotStillCurrent) {
        recordSlotPostDispatchState(slot, spec, args, normalized, checkedTracker);
      }
      if (normalized.isError !== true) {
        const envId = api.env?.id ?? "node:local";
        const priorTransitionCount = prior?.hostTransitionCount ?? 0;
        await commitLocality(api, localityDoc, context, (draft) => {
          applyPostDispatchLocality(draft, spec, checked.args, normalized, {
            envId,
            config,
            sessionId: dispatchedSessionId,
            conversationKey: key,
            priorTransitionCount,
          });
        });
      }
      return normalized;
    },
  });

  const durableTools = tools.map((spec) => primitives.defineTool(buildTool(spec)));
  const macosSection = primitives.section("macos", (input, context) => {
    if (
      (input.env !== undefined && !isLocalExecutionEnv(input.env)) ||
      (input.env === undefined && requireLocalEnv)
    ) {
      void stopLocal(input.conversationId, input.read, context).catch(
        (/** @type {unknown} */ error) => {
          process.stderr.write(`macuse cleanup failed: ${errorMessage(error)}\n`);
        },
      );
      return MACOS_REMOTE_UNAVAILABLE_GUIDANCE;
    }
    return MACOS_GUIDANCE;
  });

  return {
    extension: primitives.defineExtension({
      name,
      tools: durableTools,
      sections: [macosSection],
    }),
    controller,
  };
}

/**
 * @template [TTool=MacuseDurableTool]
 * @template [TSection=MacuseDurableSection]
 * @template [TExtension=MacuseDurableExtension<TTool, TSection>]
 * @template {DurableContext} [TContext=DurableContext]
 * @template [TConversationId=unknown]
 * @template [TDoc=DurableDoc<MacuseLocalityState>]
 * @param {MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>} primitives
 * @param {MacuseDurableOptions} [options]
 * @returns {TExtension}
 */
export function createMacuseDurableExtensionWithPrimitives(primitives, options = {}) {
  return createMacuseDurableHostWithPrimitives(primitives, options).extension;
}
