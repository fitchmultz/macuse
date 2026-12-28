import { randomUUID } from "node:crypto";
import { MACOS_GUIDANCE, MACOS_REMOTE_UNAVAILABLE_GUIDANCE, roamGuidance } from "../guidance.mjs";
import { isObject, isUnknownArray } from "../guards.mjs";
import {
  addBoundedSnapshot,
  checkRuntimeCall,
  createRuntimeTargets,
  extractMintedSnapshotIds,
  isLocalExecutionEnv,
  isNativeMacosArm64,
  listRequestsPrompt,
  resolveHostId,
  targetMetadata,
  validateLocalCwd,
} from "../host-locality.mjs";
import { tools } from "../tools.mjs";
import {
  applyPostDispatchLocality,
  ensureRuntimeTargets,
  initialLocalityState,
  localConversationKey,
} from "./locality.mjs";

/** @import { JsonObject, JsonValue } from "@earendil-works/pi-ai" */
/** @import { RuntimeTargets } from "../host-locality.mjs" */
/** @import { MacuseResult } from "../macuse-session.mjs" */
/** @import { ToolSpec } from "../tools.mjs" */
/**
 * @import {
 *   DurableContext,
 *   DurableDoc,
 *   DurableExecutionEnv,
 *   DurableDocumentReader,
 *   DurableToolExecutionApi,
 *   DurableToolExecutionResult,
 *   DurableToolOutcome,
 *   MacuseDurableController,
 *   MacuseDurableExtension,
 *   MacuseDurableHandle,
 *   MacuseDurableOptions,
 *   MacuseDurablePrimitives,
 *   MacuseDurableSection,
 *   MacuseDurableTool,
 *   MacuseDurableToolDefinition,
 *   MacuseLocalityState,
 *   LocalityToken,
 *   MacuseSessionKey,
 *   MacuseSessionLike,
 *   MacuseToolSubject,
 * } from "./types.d.mts"
 */

export const MACUSE_DURABLE_EXTENSION_NAME = "fitchmultz.macuse";
export const MACUSE_LOCALITY_DOC_KIND = "fitchmultz.macuse.locality";
export const MACUSE_DISPATCH_MEMO_KEY = "macuseDispatch";

const ROAM_NAMESPACE = {
  name: "fitchmultz__macuse",
  description:
    "Operate macOS apps, windows, screenshots, and signed-in Chrome, Brave, or Safari tabs.",
};

const SCREENSHOT_TOOLS = new Set(["macuse_observe", "macuse_act", "macuse_wait"]);
const MAX_NESTED_SUBJECT_CHARS = 1024;
const PARALLEL_TOOLS = new Set(["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"]);
const SAFE_REPLAY_TOOLS = new Set(["macuse_list", "macuse_record_status"]);

/**
 * @typedef {{
 *   session?: MacuseSessionLike | undefined;
 *   readonly conversationKey: string;
 *   readonly rawConversationId: string;
 *   sessionId: string;
 *   inFlight: number;
 *   pending?: Promise<MacuseSessionLike> | undefined;
 *   stopping?: Promise<void> | undefined;
 *   observedTargets?: RuntimeTargets | undefined;
 *   epoch?: string | undefined;
 *   readonly liveSnapshots: Set<string>;
 * }} ConversationSlot
 */

/**
 * @typedef {{
 *   readonly rawConversationId: string;
 *   readonly keyPromise: Promise<string>;
 *   readonly stopKeys: Set<string>;
 *   stopped: boolean;
 *   readonly reviews: Set<Promise<void>>;
 * }} ConversationOperation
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
    const hasOtherHandler = process.listenerCount(signal) > 1;
    await runAllStops();
    detach();
    if (!hasOtherHandler && process.listenerCount(signal) === 0) {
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
    process.prependListener(signal, onSignal);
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
  /** @type {Set<ConversationOperation>} */
  const operations = new Set();
  /** @type {Map<string, Set<Promise<void>>>} */
  const activeReviews = new Map();
  /** @type {(() => void) | undefined} */
  let detachCleanup;
  let drainingAll = 0;

  /** @param {ConversationSlot} slot @returns {boolean} */
  const hasSession = (slot) => Boolean(slot.session || slot.pending || slot.stopping);
  /** @returns {boolean} */
  const hasActiveSessions = () => [...slots.values()].some(hasSession);

  const maybeDetachCleanup = () => {
    if (drainingAll === 0 && !hasActiveSessions() && detachCleanup !== undefined) {
      detachCleanup();
      detachCleanup = undefined;
    }
  };

  /** @param {string} rawConversationId @returns {ConversationOperation[]} */
  const pendingConversations = (rawConversationId) =>
    [...operations].filter(
      (operation) => operation.rawConversationId === rawConversationId && !operation.stopped,
    );

  /**
   * @template T
   * @param {string} rawConversationId
   * @param {(keys: string[]) => Promise<T>} work
   * @returns {Promise<T>}
   */
  const withPendingConversation = async (rawConversationId, work) => {
    const pending = pendingConversations(rawConversationId);
    /** @type {PromiseWithResolvers<void>} */
    const review = Promise.withResolvers();
    // Also fence requests that arrive while the scoped reader is resolving the store.
    const reviews = activeReviews.get(rawConversationId) ?? new Set();
    activeReviews.set(rawConversationId, reviews);
    reviews.add(review.promise);
    for (const operation of pending) {
      operation.reviews.add(review.promise);
    }
    try {
      const settled = await Promise.allSettled(pending.map((operation) => operation.keyPromise));
      return await work(
        settled.flatMap((item) => (item.status === "fulfilled" ? [item.value] : [])),
      );
    } finally {
      for (const operation of pending) {
        operation.reviews.delete(review.promise);
      }
      reviews.delete(review.promise);
      if (reviews.size === 0) {
        activeReviews.delete(rawConversationId);
      }
      review.resolve(undefined);
    }
  };

  /** @param {string} rawConversationId @param {Promise<string>} keyPromise */
  const acquireSlot = async (rawConversationId, keyPromise) => {
    /** @type {ConversationOperation} */
    const operation = {
      rawConversationId,
      keyPromise,
      stopKeys: new Set(),
      stopped: false,
      reviews: activeReviews.get(rawConversationId) ?? new Set(),
    };
    operations.add(operation);
    let key;
    try {
      key = await keyPromise;
      while (operation.reviews.size > 0) {
        await Promise.all(operation.reviews);
      }
    } finally {
      operations.delete(operation);
    }
    if (operation.stopped || operation.stopKeys.has(key)) {
      return;
    }
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = {
        conversationKey: key,
        rawConversationId,
        sessionId: randomUUID(),
        inFlight: 0,
        liveSnapshots: new Set(),
      };
      slots.set(key, slot);
    }
    slot.inFlight += 1;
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

  /** @param {string} key @param {string} [rawConversationId] @returns {Promise<void>} */
  const stopKey = (key, rawConversationId) => {
    const slot = slots.get(key);
    const rawId = rawConversationId ?? slot?.rawConversationId;
    if (rawId !== undefined) {
      for (const operation of operations) {
        if (operation.rawConversationId === rawId) {
          operation.stopKeys.add(key);
        }
      }
    }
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

  /** @param {string} key @returns {key is MacuseSessionKey} */
  const isActiveSessionKey = (key) => {
    const slot = slots.get(key);
    return slot?.session !== undefined || slot?.pending !== undefined;
  };
  /** @param {string} key @returns {boolean} */
  const isStoppableSessionKey = (key) => {
    const slot = slots.get(key);
    return slot !== undefined && (hasSession(slot) || slot.inFlight > 0);
  };
  const activeSessionKeys = () => [...slots.keys()].filter(isActiveSessionKey);

  /** @param {ConversationSlot} slot */
  const discardIdleSlot = (slot) => {
    if (slot.inFlight > 0 || hasSession(slot) || slots.get(slot.conversationKey) !== slot) {
      return;
    }
    slots.delete(slot.conversationKey);
    maybeDetachCleanup();
  };

  /** @param {unknown} conversationId @returns {Promise<void>} */
  const stopConversation = async (conversationId) => {
    const id = String(conversationId);
    if (slots.has(id)) {
      return stopKey(id);
    }
    const matches = [...slots.keys()].filter(
      (key) => isStoppableSessionKey(key) && slots.get(key)?.rawConversationId === id,
    );
    if (matches.length > 1) {
      throw new Error(
        `Conversation ${id} is ambiguous across stores. Pass { read, context } to stopConversation or call stopSession(key) with a key from activeSessionKeys().`,
      );
    }
    const pending = pendingConversations(id);
    if (pending.length === 0) {
      if (matches[0] !== undefined) {
        await stopKey(matches[0]);
      }
      return;
    }
    if (pending.length === 1 && matches.length === 0) {
      const [operation] = pending;
      if (operation !== undefined) {
        operation.stopped = true;
      }
      return;
    }
    await withPendingConversation(id, async (resolved) => {
      const keys = new Set([...matches, ...resolved]);
      if (keys.size > 1) {
        throw new Error(
          `Conversation ${id} is ambiguous across stores. Pass { read, context } to stopConversation or call stopSession(key) with a key from activeSessionKeys().`,
        );
      }
      const [key] = keys;
      if (key !== undefined) {
        await stopKey(key, id);
      }
    });
  };

  /** @returns {Promise<void>} */
  const stopAll = async () => {
    /** @type {unknown} */
    let firstRejection;
    let hasRejection = false;
    drainingAll += 1;
    try {
      while (true) {
        for (const operation of operations) {
          operation.stopped = true;
        }
        if (slots.size === 0) {
          break;
        }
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

  return {
    activeReviews,
    acquireSlot,
    withPendingConversation,
    isSlotCurrent,
    getOrCreateSession,
    stopKey,
    stopConversation,
    stopAll,
    activeSessionKeys,
    discardIdleSlot,
  };
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {LocalityToken<TDoc> | undefined} localityDoc
 * @param {TContext} context
 * @returns {Promise<MacuseLocalityState | undefined>}
 */
async function readLocality(api, localityDoc, context) {
  if (localityDoc === undefined || typeof api.snapshot !== "function") {
    return;
  }
  return api.snapshot(localityDoc, api.conversationId, context);
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {LocalityToken<TDoc> | undefined} localityDoc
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

/** @param {DurableExecutionEnv} env */
function wrongTargetMessage({ id, os, arch }) {
  const target = id === "node:local" ? "local machine" : `remote environment "${id}"`;
  const platform = [os, arch].filter(Boolean).join("/");
  return `Macuse requires local Apple Silicon macOS (node:local, darwin/arm64). This conversation targets a ${target}${platform === "" ? "" : ` (${platform})`}.`;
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
        wrongTargetMessage(api.env),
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
 * @param {LocalityToken<TDoc> | undefined} localityDoc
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
 * @param {ConversationSlot} slot
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {DurableToolExecutionResult} result
 */
function recordSlotPostDispatchState(slot, spec, args, result) {
  const output = result.structuredOutput;
  if (output === undefined) {
    return;
  }
  if (result.isError !== true) {
    if (spec.name === "macuse_reset") {
      slot.liveSnapshots.clear();
      if (isObject(args) && args.restart === true) {
        slot.sessionId = randomUUID();
        slot.observedTargets = createRuntimeTargets("restarted");
      }
    } else if (SCREENSHOT_TOOLS.has(spec.name)) {
      for (const id of extractMintedSnapshotIds(output)) {
        addBoundedSnapshot(slot.liveSnapshots, id);
      }
    }
  }
  slot.observedTargets?.recordResult({ ...output, ...targetMetadata(output, args) }, args);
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
  const image = SCREENSHOT_TOOLS.has(spec.name)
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
 *   readonly checkedTracker: RuntimeTargets | undefined;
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
        registry.isSlotCurrent(slot, checkedSessionId) ? "session_init_failed" : "session_detached",
        config,
        actionCount,
      ),
      dispatchedSessionId: undefined,
    };
  }
  // A scoped stop may have begun during locality checks or session creation.
  while (true) {
    const reviews = registry.activeReviews.get(slot.rawConversationId);
    if (reviews === undefined) {
      break;
    }
    await Promise.all(reviews);
  }
  if (!registry.isSlotCurrent(slot, checkedSessionId) || checkedTracker !== slot.observedTargets) {
    return {
      result: notDispatchedToolResult(
        spec.name,
        "Macuse local session was detached or restarted before dispatch.",
        "session_detached",
        config,
        actionCount,
      ),
      dispatchedSessionId: undefined,
    };
  }
  const checked = checkRuntimeCall(slot, spec.name, args);
  if ("code" in checked) {
    return {
      result: notDispatchedToolResult(
        spec.name,
        checked.message,
        checked.code,
        config,
        actionCount,
      ),
      dispatchedSessionId: undefined,
    };
  }
  const dispatchedSessionId = slot.sessionId;
  try {
    const { requestCode } = config;
    const rawResult = await session.callTool(spec.name, checked.args, {
      cwd,
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      ...(spec.name === "macuse_act" && requestCode !== undefined
        ? { requestCode: (host, signal) => requestCode(host, signal, context) }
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

/** @param {unknown} result */
function savedImagePath(result) {
  return isObject(result) && isObject(result.savedImage) ? result.savedImage.path : undefined;
}

/** @param {DurableToolOutcome | undefined} outcome @returns {MacuseToolSubject} */
function macuseToolSubject(outcome) {
  const path =
    savedImagePath(outcome?.structuredOutput) ??
    savedImagePath(isObject(outcome?.details) ? outcome.details.macuse : undefined);
  if (typeof path !== "string" || path === "" || path.includes("\0")) {
    return {};
  }
  const subject = { savedImagePath: path };
  return JSON.stringify(subject).length <= MAX_NESTED_SUBJECT_CHARS ? subject : {};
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
 * @template [TDoc=DurableDoc]
 * @param {MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>} primitives
 * @param {MacuseDurableOptions} [options]
 * @returns {MacuseDurableHandle<TExtension, TContext, TDoc>}
 */
export function createMacuseDurableHostWithPrimitives(primitives, options = {}) {
  const hostId = resolveHostId({ hostId: options.hostId });
  const runtimeId = randomUUID();
  const name = options.name ?? MACUSE_DURABLE_EXTENSION_NAME;
  const hostKind = options.host ?? "durable";
  const requireLocalEnv = options.requireLocalEnv ?? hostKind === "roam";
  const registry = createConversationRegistry(options.createSession);

  const native = isNativeMacosArm64(options.platform, options.arch);
  const storeDoc = native
    ? primitives.defineDoc?.({
        kind: "fitchmultz.macuse.store",
        version: 1,
        scope: "session",
        initial: () => ({ storeId: null }),
        checkpointWhen: () => true,
      })
    : undefined;

  /**
   * @template {DurableContext | undefined} TReadContext
   * @param {unknown} conversationId
   * @param {Partial<DurableDocumentReader<TReadContext, TDoc>> | undefined} read
   * @param {TReadContext} context
   */
  const stopLocal = async (conversationId, read, context) => {
    if (typeof conversationId !== "string" && typeof conversationId !== "number") {
      return;
    }
    const id = String(conversationId);
    if (storeDoc === undefined) {
      await registry.stopKey(id, id);
      return;
    }
    const matched = await registry.withPendingConversation(id, async () => {
      const committed = await read?.snapshot?.(storeDoc, context);
      if (typeof committed?.storeId === "string") {
        return { stopping: registry.stopKey(`${committed.storeId}:${id}`, id) };
      }
      return;
    });
    await matched?.stopping;
  };

  /** @type {MacuseDurableController<TContext, TDoc>} */
  const controller = {
    hostId,
    runtimeId,
    activeConversationIds: registry.activeSessionKeys,
    activeSessionKeys: registry.activeSessionKeys,
    stopSession: registry.stopKey,
    stopConversation: (id, scope) => {
      if (scope?.read === undefined) {
        return registry.stopConversation(id);
      }
      return "context" in scope
        ? stopLocal(id, scope.read, scope.context)
        : stopLocal(id, scope.read, undefined);
    },
    stopAll: registry.stopAll,
  };

  if (!native) {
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
    ...(hostKind === "durable" && spec.exposure === "deferred" ? { deferred: true } : {}),
    ...(SCREENSHOT_TOOLS.has(spec.name)
      ? { subject: (_args, outcome) => macuseToolSubject(outcome) }
      : {}),
    execute: async (args, api, context) => {
      const actionCount = batchActionCount(spec.name, args);
      const envCheck = validateEnvironmentSync(spec, api, config, actionCount);
      if (!envCheck.ok) {
        if (envCheck.stopLocal) {
          await stopLocal(api.conversationId, api, context);
        }
        return envCheck.result;
      }
      const keyPromise = localConversationKey(api, storeDoc, context);
      const slot = await registry.acquireSlot(String(api.conversationId), keyPromise);
      if (slot === undefined) {
        return notDispatchedToolResult(
          spec.name,
          "Macuse local session was detached or restarted before dispatch.",
          "session_detached",
          config,
          actionCount,
        );
      }
      try {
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
          ensureRuntimeTargets(slot, prior, config);
        }
        const checkedTracker = slot.observedTargets;
        const checked = checkRuntimeCall(slot, spec.name, args);
        if ("code" in checked) {
          return notDispatchedToolResult(
            spec.name,
            checked.message,
            checked.code,
            config,
            actionCount,
          );
        }
        const memoFailure = await checkDispatchMemo(spec, args, api, context, config, actionCount);
        if (memoFailure !== undefined) {
          return memoFailure;
        }
        if (!registry.isSlotCurrent(slot, checkedSessionId)) {
          return notDispatchedToolResult(
            spec.name,
            "Macuse local session was detached or restarted before dispatch.",
            "session_detached",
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
          cwd: envCheck.cwd,
          context,
          config,
          registry,
          actionCount,
        });
        if (
          dispatchedSessionId !== undefined &&
          registry.isSlotCurrent(slot, dispatchedSessionId) &&
          slot.observedTargets === checkedTracker
        ) {
          if (normalized.isError !== true) {
            slot.epoch = config.runtimeId;
          }
          recordSlotPostDispatchState(slot, spec, args, normalized);
        }
        if (normalized.isError !== true) {
          await commitLocality(api, localityDoc, context, (draft) => {
            applyPostDispatchLocality(draft, spec, checked.args, normalized, {
              config,
              prior,
              sessionId: dispatchedSessionId,
              conversationKey: slot.conversationKey,
            });
          });
        }
        return normalized;
      } finally {
        slot.inFlight -= 1;
        registry.discardIdleSlot(slot);
      }
    },
  });

  const durableTools = tools.map((spec) => primitives.defineTool(buildTool(spec)));
  const guidance =
    hostKind === "roam"
      ? roamGuidance(ROAM_NAMESPACE.name, options.roamSkillAvailable === true)
      : MACOS_GUIDANCE;
  const macosSection = primitives.section("macos", async (input, context) => {
    if (
      (input.env !== undefined && !isLocalExecutionEnv(input.env)) ||
      (input.env === undefined && requireLocalEnv)
    ) {
      try {
        await stopLocal(input.conversationId, input.read, context);
      } catch (error) {
        process.stderr.write(`macuse cleanup failed: ${errorMessage(error)}\n`);
      }
      return input.env?.id === "node:local"
        ? wrongTargetMessage(input.env)
        : MACOS_REMOTE_UNAVAILABLE_GUIDANCE;
    }
    return guidance;
  });

  return {
    extension: primitives.defineExtension({
      name,
      ...(hostKind === "roam" ? { namespace: ROAM_NAMESPACE } : {}),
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
 * @template [TDoc=DurableDoc]
 * @param {MacuseDurablePrimitives<TTool, TSection, TExtension, TContext, TConversationId, TDoc>} primitives
 * @param {MacuseDurableOptions} [options]
 * @returns {TExtension}
 */
export function createMacuseDurableExtensionWithPrimitives(primitives, options = {}) {
  return createMacuseDurableHostWithPrimitives(primitives, options).extension;
}
