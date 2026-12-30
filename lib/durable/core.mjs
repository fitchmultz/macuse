import { randomUUID } from "node:crypto";
import { MACOS_GUIDANCE, MACOS_REMOTE_UNAVAILABLE_GUIDANCE, roamGuidance } from "../guidance.mjs";
import { isObject, isUnknownArray } from "../guards.mjs";
import {
  addBoundedSnapshot,
  checkRuntimeCall,
  createRuntimeTargets,
  extractMintedSnapshotIds,
  hasHostHandles,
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
import { createConversationRegistry, errorMessage } from "./session-registry.mjs";

/** @import { JsonObject, JsonValue } from "@earendil-works/pi-ai" */
/** @import { RuntimeTargets } from "../host-locality.mjs" */
/** @import { ConversationSlot } from "./session-registry.mjs" */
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
 *   readonly hostId: string;
 *   readonly runtimeId: string;
 *   readonly requireLocalEnv: boolean;
 *   readonly local: boolean;
 *   readonly supportsEnvironment: MacuseDurableOptions["supportsEnvironment"];
 *   readonly cwd: string | undefined;
 *   readonly requestCode: MacuseDurableOptions["requestCode"];
 * }} RuntimeConfig
 */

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
      Object.defineProperty(out, key, {
        value: converted,
        enumerable: true,
        writable: true,
        configurable: true,
      });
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
 * @param {string | null} recordingHostId
 * @param {{ readonly hostId: string; readonly runtimeId: string }} identity
 * @returns {DurableToolExecutionResult}
 */
function disconnectedRecordingResult(tool, recordingHostId, { hostId, runtimeId }) {
  const summary =
    recordingHostId !== null && recordingHostId !== hostId
      ? `Previous workflow recording on macOS host ${recordingHostId} does not carry across to host ${hostId}.`
      : "Previous workflow recording ended when the host process restarted or disconnected.";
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
        recordingHostId,
        hostId,
        runtimeId,
      },
    },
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
 * @template T
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {LocalityToken<TDoc> | undefined} localityDoc
 * @param {TContext} context
 * @param {(draft: MacuseLocalityState) => T} update
 * @returns {Promise<T | undefined>}
 */
async function commitLocality(api, localityDoc, context, update) {
  if (localityDoc === undefined || typeof api.commit !== "function") {
    return;
  }
  return api.commit(async (tx) => {
    const draft = await tx.doc(localityDoc, api.conversationId);
    return update(draft);
  }, context);
}

/** @param {DurableExecutionEnv} env @param {boolean} supportsRemote */
function wrongTargetMessage({ id, os, arch }, supportsRemote) {
  const target = id === "node:local" ? "local machine" : `remote environment "${id}"`;
  const platform = [os, arch].filter(Boolean).join("/");
  const requirement = supportsRemote
    ? "an Apple Silicon Mac (darwin/arm64)"
    : "local Apple Silicon macOS (node:local, darwin/arm64)";
  return `Macuse requires ${requirement}. This conversation targets a ${target}${platform === "" ? "" : ` (${platform})`}.`;
}

/** @param {DurableExecutionEnv} env @param {RuntimeConfig} config */
function targetHostId(env, config) {
  if (config.supportsEnvironment?.(env) === false) {
    return;
  }
  if (env.id === "node:local") {
    return isLocalExecutionEnv(env) && config.local ? config.hostId : undefined;
  }
  return config.supportsEnvironment === undefined ? undefined : env.id;
}

/**
 * @param {ToolSpec} spec
 * @param {{ readonly conversationId: unknown; readonly env?: DurableExecutionEnv | undefined }} api
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {{ readonly ok: true; readonly cwd: string; readonly hostId: string } | { readonly ok: false; readonly stopLocal: boolean; readonly result: DurableToolExecutionResult }}
 */
function validateEnvironmentSync(spec, api, config, actionCount) {
  const hostId = api.env === undefined ? config.hostId : targetHostId(api.env, config);
  if (hostId === undefined && api.env !== undefined) {
    return {
      ok: false,
      stopLocal: true,
      result: notDispatchedToolResult(
        spec.name,
        wrongTargetMessage(api.env, config.supportsEnvironment !== undefined),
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
        config.supportsEnvironment === undefined
          ? "Macuse requires a local Apple Silicon macOS machine with work access (node:local)."
          : "Macuse requires an Apple Silicon Mac with work access.",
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
  return { ok: true, cwd: validated.cwd, hostId: hostId ?? config.hostId };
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
 * @param {{ config: RuntimeConfig; isCurrent: () => boolean }} dispatch
 * @returns {Promise<DurableToolExecutionResult | undefined>}
 */
async function checkDisconnectedRecording(
  spec,
  prior,
  slot,
  api,
  localityDoc,
  context,
  { config, isCurrent },
) {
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
  const cleared = await commitLocality(api, localityDoc, context, (draft) => {
    if (
      isCurrent() &&
      draft.activeRecordingRuntimeId === prior.activeRecordingRuntimeId &&
      draft.activeRecordingSessionId === prior.activeRecordingSessionId
    ) {
      draft.activeRecordingRuntimeId = null;
      draft.activeRecordingSessionId = null;
      draft.activeRecordingConversationId = null;
      draft.activeRecordingHostId = null;
      return true;
    }
    return false;
  });
  if (cleared === false) {
    return;
  }
  return disconnectedRecordingResult(spec.name, recordingHostId, config);
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {ToolSpec} spec
 * @param {ConversationSlot} slot
 * @param {DurableToolExecutionApi<TContext, TConversationId, TDoc>} api
 * @param {LocalityToken<TDoc> | undefined} localityDoc
 * @param {TContext} context
 * @param {RuntimeConfig} config
 * @param {() => boolean} isCurrent
 */
async function readDispatchLocality(spec, slot, api, localityDoc, context, config, isCurrent) {
  const prior = await readLocality(api, localityDoc, context);
  if (prior === undefined || !isCurrent()) {
    return { prior, recordingReply: undefined };
  }
  const recordingReply = await checkDisconnectedRecording(
    spec,
    prior,
    slot,
    api,
    localityDoc,
    context,
    { config, isCurrent },
  );
  if (recordingReply === undefined && isCurrent()) {
    ensureRuntimeTargets(slot, prior, config);
  }
  return { prior, recordingReply };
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
  if (spec.name === "macuse_reset") {
    const unknownOutcome = result.isError === true && output.outcome === "unknown";
    if (result.isError !== true || unknownOutcome) {
      slot.liveSnapshots.clear();
      if (
        isObject(args) &&
        args.restart === true &&
        (unknownOutcome || output.restarted !== false)
      ) {
        slot.sessionId = randomUUID();
        slot.observedTargets = createRuntimeTargets("restarted");
      }
    }
  } else if (result.isError !== true && SCREENSHOT_TOOLS.has(spec.name)) {
    for (const id of extractMintedSnapshotIds(output)) {
      addBoundedSnapshot(slot.liveSnapshots, id);
    }
  }
  slot.observedTargets?.recordResult({ ...output, ...targetMetadata(output, args) }, args);
}

/**
 * @param {ReturnType<typeof createConversationRegistry>} registry
 * @param {ConversationSlot} slot
 * @param {{ sessionId: string | undefined; tracker: RuntimeTargets | undefined }} target
 * @param {string} runtimeId
 * @param {ToolSpec} spec
 * @param {unknown} args
 * @param {DurableToolExecutionResult} result
 * @returns {string | undefined}
 */
function recordLiveDispatch(registry, slot, { sessionId, tracker }, runtimeId, spec, args, result) {
  if (
    sessionId === undefined ||
    !registry.isSlotCurrent(slot, sessionId) ||
    slot.observedTargets !== tracker
  ) {
    return;
  }
  if (result.isError !== true) {
    slot.epoch = runtimeId;
  }
  recordSlotPostDispatchState(slot, spec, args, result);
  return slot.sessionId;
}

/** @param {DurableContext} context @returns {boolean} */
const isAborted = (context) => context.abortSignal?.aborted === true;

/** @param {ToolSpec} spec @param {unknown} args @returns {boolean} */
function needsDispatchMemo(spec, args) {
  return (
    !SAFE_REPLAY_TOOLS.has(spec.name) || (spec.name === "macuse_list" && listRequestsPrompt(args))
  );
}

/**
 * @param {ToolSpec} spec
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {DurableToolExecutionResult}
 */
function cancelledToolResult(spec, config, actionCount) {
  return notDispatchedToolResult(
    spec.name,
    "Cancelled before dispatch.",
    undefined,
    config,
    actionCount,
  );
}

/**
 * @param {ToolSpec} spec
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {DurableToolExecutionResult}
 */
function detachedToolResult(spec, config, actionCount) {
  return notDispatchedToolResult(
    spec.name,
    "Macuse local session was detached or restarted before dispatch.",
    "session_detached",
    config,
    actionCount,
  );
}

/**
 * @param {ToolSpec} spec
 * @param {RuntimeConfig} config
 * @param {number | null} actionCount
 * @returns {DurableToolExecutionResult}
 */
function replayUnavailableResult(spec, config, actionCount) {
  return notDispatchedToolResult(
    spec.name,
    `Macuse cannot safely dispatch ${spec.name} without Durable replay protection (api.memo).`,
    "replay_unavailable",
    config,
    actionCount,
  );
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
async function claimDispatchMemo(spec, args, api, context, config, actionCount) {
  if (!needsDispatchMemo(spec, args)) {
    return;
  }
  if (typeof api.memo !== "function") {
    return replayUnavailableResult(spec, config, actionCount);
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
 * @param {ReturnType<typeof createConversationRegistry>} registry
 * @param {string} rawConversationId
 * @returns {Promise<void>}
 */
async function waitForActiveReviews(registry, rawConversationId) {
  while (true) {
    const reviews = registry.activeReviews.get(rawConversationId);
    if (reviews === undefined) {
      break;
    }
    await Promise.all(reviews);
  }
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
 *   readonly env: DurableExecutionEnv | undefined;
 *   readonly context: DurableContext;
 *   readonly config: RuntimeConfig;
 *   readonly registry: ReturnType<typeof createConversationRegistry>;
 *   readonly actionCount: number | null;
 * }} input
 * @returns {Promise<
 *   | { readonly ok: true; readonly session: import("./types.d.mts").MacuseSessionLike; readonly args: unknown }
 *   | { readonly ok: false; readonly result: DurableToolExecutionResult }
 * >}
 */
async function acquireReadySession({
  spec,
  args,
  slot,
  checkedSessionId,
  checkedTracker,
  cwd,
  env,
  context,
  config,
  registry,
  actionCount,
}) {
  const isStillValid = () =>
    registry.isSlotCurrent(slot, checkedSessionId) && checkedTracker === slot.observedTargets;
  if (isAborted(context)) {
    return { ok: false, result: cancelledToolResult(spec, config, actionCount) };
  }
  await waitForActiveReviews(registry, slot.rawConversationId);
  if (!isStillValid()) {
    return { ok: false, result: detachedToolResult(spec, config, actionCount) };
  }
  if (isAborted(context)) {
    return { ok: false, result: cancelledToolResult(spec, config, actionCount) };
  }
  let session;
  try {
    session = await registry.getOrCreateSession(cwd, env, slot, checkedSessionId);
  } catch (error) {
    return {
      ok: false,
      result: notDispatchedToolResult(
        spec.name,
        errorMessage(error),
        registry.isSlotCurrent(slot, checkedSessionId) ? "session_init_failed" : "session_detached",
        config,
        actionCount,
      ),
    };
  }
  // A scoped stop may have begun during locality checks or session creation.
  await waitForActiveReviews(registry, slot.rawConversationId);
  if (!isStillValid()) {
    return { ok: false, result: detachedToolResult(spec, config, actionCount) };
  }
  const checked = checkRuntimeCall(slot, spec.name, args);
  if ("code" in checked) {
    return {
      ok: false,
      result: notDispatchedToolResult(
        spec.name,
        checked.message,
        checked.code,
        config,
        actionCount,
      ),
    };
  }
  return { ok: true, session, args: checked.args };
}

/**
 * @template {DurableContext} TContext
 * @template TConversationId
 * @template TDoc
 * @param {{
 *   readonly spec: ToolSpec;
 *   readonly args: unknown;
 *   readonly slot: ConversationSlot;
 *   readonly checkedSessionId: string;
 *   readonly checkedTracker: RuntimeTargets | undefined;
 *   readonly cwd: string;
 *   readonly env: DurableExecutionEnv | undefined;
 *   readonly api: DurableToolExecutionApi<TContext, TConversationId, TDoc>;
 *   readonly context: TContext;
 *   readonly config: RuntimeConfig;
 *   readonly registry: ReturnType<typeof createConversationRegistry>;
 *   readonly actionCount: number | null;
 * }} input
 * @returns {Promise<{
 *   readonly result: DurableToolExecutionResult;
 *   readonly dispatchedSessionId: string | undefined;
 *   readonly dispatchedArgs: unknown;
 * }>}
 */
async function dispatchToSession({
  spec,
  args,
  slot,
  checkedSessionId,
  checkedTracker,
  cwd,
  env,
  api,
  context,
  config,
  registry,
  actionCount,
}) {
  const ready = await acquireReadySession({
    spec,
    args,
    slot,
    checkedSessionId,
    checkedTracker,
    cwd,
    env,
    context,
    config,
    registry,
    actionCount,
  });
  if (!ready.ok) {
    return { result: ready.result, dispatchedSessionId: undefined, dispatchedArgs: args };
  }
  if (isAborted(context)) {
    return {
      result: cancelledToolResult(spec, config, actionCount),
      dispatchedSessionId: undefined,
      dispatchedArgs: ready.args,
    };
  }
  const memoFailure = await claimDispatchMemo(spec, ready.args, api, context, config, actionCount);
  if (memoFailure !== undefined) {
    return { result: memoFailure, dispatchedSessionId: undefined, dispatchedArgs: ready.args };
  }
  await waitForActiveReviews(registry, slot.rawConversationId);
  if (!registry.isSlotCurrent(slot, checkedSessionId) || checkedTracker !== slot.observedTargets) {
    return {
      result: detachedToolResult(spec, config, actionCount),
      dispatchedSessionId: undefined,
      dispatchedArgs: ready.args,
    };
  }
  if (isAborted(context)) {
    return {
      result: cancelledToolResult(spec, config, actionCount),
      dispatchedSessionId: undefined,
      dispatchedArgs: ready.args,
    };
  }
  const rechecked = checkRuntimeCall(slot, spec.name, ready.args);
  if ("code" in rechecked) {
    return {
      result: notDispatchedToolResult(
        spec.name,
        rechecked.message,
        rechecked.code,
        config,
        actionCount,
      ),
      dispatchedSessionId: undefined,
      dispatchedArgs: ready.args,
    };
  }
  const dispatchedSessionId = slot.sessionId;
  try {
    const { requestCode } = config;
    const rawResult = await ready.session.callTool(spec.name, rechecked.args, {
      cwd,
      ...(env === undefined ? {} : { env }),
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      ...(spec.name === "macuse_act" && requestCode !== undefined
        ? { requestCode: (host, signal) => requestCode(host, signal, context) }
        : {}),
    });
    return {
      result: normalizeSessionResult(spec, rawResult, config),
      dispatchedSessionId,
      dispatchedArgs: rechecked.args,
    };
  } catch (error) {
    return {
      result: unknownOutcomeToolResult(spec.name, errorMessage(error), config, actionCount),
      dispatchedSessionId,
      dispatchedArgs: rechecked.args,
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
    typeof value.section === "function" &&
    (value.defineDoc === undefined || typeof value.defineDoc === "function")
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

  const local = isNativeMacosArm64(options.platform, options.arch);
  const native = local || options.supportsEnvironment !== undefined;
  const rawDefineDoc = native ? primitives.defineDoc : undefined;
  const defineDoc = typeof rawDefineDoc === "function" ? rawDefineDoc.bind(primitives) : undefined;
  const storeDoc = defineDoc?.({
    kind: "fitchmultz.macuse.store",
    version: 1,
    scope: "session",
    initial: () => ({ storeId: null }),
    checkpointWhen: () => true,
  });

  /**
   * @template {DurableContext | undefined} TReadContext
   * @param {unknown} conversationId
   * @param {Partial<DurableDocumentReader<TReadContext, TDoc>> | undefined} read
   * @param {TReadContext} context
   */
  const stopLocal = async (conversationId, read, context) => {
    const id = String(conversationId);
    if (conversationId === undefined || conversationId === null) {
      return;
    }
    if (storeDoc === undefined) {
      await registry.stopKey(id, id);
      return;
    }
    const matched = await registry.withPendingConversation(id, async () => {
      const committed = await read?.snapshot?.(storeDoc, context);
      if (typeof committed?.storeId === "string" && committed.storeId.length > 0) {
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
  const baseConfig = {
    hostId,
    runtimeId,
    requireLocalEnv,
    local,
    supportsEnvironment: options.supportsEnvironment,
    cwd: options.cwd,
    requestCode: options.requestCode,
  };

  const localityDoc = defineDoc?.({
    kind: MACUSE_LOCALITY_DOC_KIND,
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: initialLocalityState,
    checkpointWhen: () => true,
  });

  /**
   * @param {{
   *   readonly spec: ToolSpec;
   *   readonly args: unknown;
   *   readonly slot: ConversationSlot;
   *   readonly movedFrom: string | undefined;
   *   readonly cwd: string;
   *   readonly targetId: string | undefined;
   *   readonly api: DurableToolExecutionApi<TContext, TConversationId, TDoc>;
   *   readonly context: TContext;
   *   readonly config: RuntimeConfig;
   *   readonly actionCount: number | null;
   * }} input
   * @returns {Promise<DurableToolExecutionResult>}
   */
  const executeInSlot = async ({
    spec,
    args,
    slot,
    movedFrom,
    cwd,
    targetId,
    api,
    context,
    config,
    actionCount,
  }) => {
    if (movedFrom !== undefined && hasHostHandles(args)) {
      return notDispatchedToolResult(
        spec.name,
        "This conversation changed Macs. Run macuse_list on the new Mac before acting.",
        "wrong_host",
        config,
        actionCount,
      );
    }
    const checkedSessionId = slot.sessionId;
    const isCurrent = () => registry.isSlotCurrent(slot, checkedSessionId);
    const { prior, recordingReply } = await readDispatchLocality(
      spec,
      slot,
      api,
      localityDoc,
      context,
      config,
      isCurrent,
    );
    if (!isCurrent()) {
      return detachedToolResult(spec, config, actionCount);
    }
    if (recordingReply !== undefined) {
      return recordingReply;
    }
    const checkedTracker = slot.observedTargets;
    const checked = checkRuntimeCall(slot, spec.name, args);
    if ("code" in checked) {
      return notDispatchedToolResult(spec.name, checked.message, checked.code, config, actionCount);
    }
    if (needsDispatchMemo(spec, checked.args) && typeof api.memo !== "function") {
      return replayUnavailableResult(spec, config, actionCount);
    }
    const {
      result: normalized,
      dispatchedSessionId,
      dispatchedArgs,
    } = await dispatchToSession({
      spec,
      args: checked.args,
      slot,
      checkedSessionId,
      checkedTracker,
      cwd,
      env: targetId === undefined ? undefined : api.env,
      api,
      context,
      config,
      registry,
      actionCount,
    });
    const commitSessionId = recordLiveDispatch(
      registry,
      slot,
      { sessionId: dispatchedSessionId, tracker: checkedTracker },
      config.runtimeId,
      spec,
      dispatchedArgs,
      normalized,
    );
    if (
      normalized.isError !== true &&
      commitSessionId !== undefined &&
      registry.isSlotCurrent(slot, commitSessionId)
    ) {
      await commitLocality(api, localityDoc, context, (draft) => {
        if (!registry.isSlotCurrent(slot, commitSessionId)) {
          return;
        }
        applyPostDispatchLocality(draft, spec, dispatchedArgs, normalized, {
          config,
          prior,
          sessionId: dispatchedSessionId,
          conversationKey: slot.conversationKey,
        });
      });
    }
    return normalized;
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
    ...(hostKind === "durable" && spec.exposure === "deferred" ? { deferred: true } : {}),
    ...(SCREENSHOT_TOOLS.has(spec.name)
      ? { subject: (_args, outcome) => macuseToolSubject(outcome) }
      : {}),
    execute: async (args, api, context) => {
      const actionCount = batchActionCount(spec.name, args);
      const envCheck = validateEnvironmentSync(spec, api, baseConfig, actionCount);
      if (!envCheck.ok) {
        if (envCheck.stopLocal) {
          await stopLocal(api.conversationId, api, context);
        }
        return envCheck.result;
      }
      const config = { ...baseConfig, hostId: envCheck.hostId };
      if (isAborted(context)) {
        return cancelledToolResult(spec, config, actionCount);
      }
      const targetId =
        baseConfig.supportsEnvironment === undefined ? undefined : (api.env?.id ?? "node:local");
      let acquired;
      try {
        const keyPromise = localConversationKey(api, storeDoc, context);
        acquired = await registry.acquireSlot(String(api.conversationId), keyPromise, targetId);
      } catch (error) {
        return notDispatchedToolResult(
          spec.name,
          errorMessage(error),
          "session_init_failed",
          config,
          actionCount,
        );
      }
      if (acquired === undefined) {
        return detachedToolResult(spec, config, actionCount);
      }
      const { slot, movedFrom } = acquired;
      try {
        return await executeInSlot({
          spec,
          args,
          slot,
          movedFrom,
          cwd: envCheck.cwd,
          targetId,
          api,
          context,
          config,
          actionCount,
        });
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
      (input.env !== undefined && targetHostId(input.env, baseConfig) === undefined) ||
      (input.env === undefined && requireLocalEnv)
    ) {
      try {
        await stopLocal(input.conversationId, input.read, context);
      } catch (error) {
        process.stderr.write(`macuse cleanup failed: ${errorMessage(error)}\n`);
      }
      if (
        input.env !== undefined &&
        (input.env.id === "node:local" || baseConfig.supportsEnvironment !== undefined)
      ) {
        return wrongTargetMessage(input.env, baseConfig.supportsEnvironment !== undefined);
      }
      return baseConfig.supportsEnvironment === undefined
        ? MACOS_REMOTE_UNAVAILABLE_GUIDANCE
        : "Macuse tools are available only when the session runs on an Apple Silicon Mac.";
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
