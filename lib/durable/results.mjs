import { isObject, isUnknownArray } from "../guards.mjs";
import { isLocalExecutionEnv, listRequestsPrompt, validateLocalCwd } from "../host-locality.mjs";

/** @import { JsonObject, JsonValue } from "../json-types.d.mts" */
/** @import { MacuseResult } from "../macuse-session.mjs" */
/** @import { ToolSpec } from "../tools.mjs" */
/**
 * @import {
 *   DurableContext,
 *   DurableExecutionEnv,
 *   DurableToolExecutionResult,
 *   DurableToolOutcome,
 *   MacuseDurableOptions,
 *   MacuseToolSubject,
 * } from "./types.d.mts"
 */

export const ROAM_NAMESPACE = {
  name: "fitchmultz__macuse",
  description:
    "Operate macOS apps, windows, screenshots, and signed-in Chrome, Brave, or Safari tabs.",
};

export const SCREENSHOT_TOOLS = new Set(["macuse_observe", "macuse_act", "macuse_wait"]);
const MAX_NESTED_SUBJECT_CHARS = 1024;
export const PARALLEL_TOOLS = new Set([
  "macuse_list",
  "macuse_observe",
  "macuse_wait",
  "macuse_act",
]);
export const SAFE_REPLAY_TOOLS = new Set(["macuse_list", "macuse_record_status"]);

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
export function batchActionCount(tool, params) {
  if (tool !== "macuse_act" || !isObject(params)) {
    return null;
  }
  const actions = params["actions"];
  if (isUnknownArray(actions)) {
    return actions.length;
  }
  return isObject(params["action"]) ? 1 : null;
}

/**
 * @param {string} tool
 * @param {string} message
 * @param {string | undefined} code
 * @param {{ readonly hostId: string; readonly runtimeId: string }} identity
 * @param {number | null} [actionCount]
 * @returns {DurableToolExecutionResult}
 */
export function notDispatchedToolResult(tool, message, code, identity, actionCount = null) {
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
export function unknownOutcomeToolResult(tool, message, identity, actionCount = null) {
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
export function disconnectedRecordingResult(tool, recordingHostId, { hostId, runtimeId }) {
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

/** @param {DurableExecutionEnv} env @param {boolean} supportsRemote @returns {string} */
export function wrongTargetMessage({ id, os, arch }, supportsRemote) {
  const target = id === "node:local" ? "local machine" : `remote environment "${id}"`;
  const platform = [os, arch].filter(Boolean).join("/");
  const requirement = supportsRemote
    ? "an Apple Silicon Mac (darwin/arm64)"
    : "local Apple Silicon macOS (node:local, darwin/arm64)";
  return `Macuse requires ${requirement}. This conversation targets a ${target}${platform === "" ? "" : ` (${platform})`}.`;
}

/** @param {DurableExecutionEnv} env @param {RuntimeConfig} config @returns {string | undefined} */
export function targetHostId(env, config) {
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
export function validateEnvironmentSync(spec, api, config, actionCount) {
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

/** @param {DurableContext} context @returns {boolean} */
export const isAborted = (context) => context.abortSignal?.aborted === true;

/** @param {ToolSpec} spec @param {unknown} args @returns {boolean} */
export function needsDispatchMemo(spec, args) {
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
export function cancelledToolResult(spec, config, actionCount) {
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
export function detachedToolResult(spec, config, actionCount) {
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
export function replayUnavailableResult(spec, config, actionCount) {
  return notDispatchedToolResult(
    spec.name,
    `Macuse cannot safely dispatch ${spec.name} without Durable replay protection (api.memo).`,
    "replay_unavailable",
    config,
    actionCount,
  );
}

/**
 * @param {ToolSpec} spec
 * @param {MacuseResult} result
 * @param {RuntimeConfig} config
 * @returns {DurableToolExecutionResult}
 */
export function normalizeSessionResult(spec, result, config) {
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

/** @param {unknown} result */
function savedImagePath(result) {
  const savedImage = isObject(result) ? result["savedImage"] : undefined;
  return isObject(savedImage) ? savedImage["path"] : undefined;
}

/** @param {DurableToolOutcome | undefined} outcome @returns {MacuseToolSubject} */
export function macuseToolSubject(outcome) {
  const details = outcome?.details;
  const path =
    savedImagePath(outcome?.structuredOutput) ??
    savedImagePath(isObject(details) ? details["macuse"] : undefined);
  if (typeof path !== "string" || path === "" || path.includes("\0")) {
    return {};
  }
  const subject = { savedImagePath: path };
  return JSON.stringify(subject).length <= MAX_NESTED_SUBJECT_CHARS ? subject : {};
}
