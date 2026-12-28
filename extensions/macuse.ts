import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { relative } from "node:path";
import type {
  ExtensionAPI,
  ExtensionHandler,
  ExtensionContext,
  MessageEndEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { tools } from "../lib/tools.mjs";
import { MACOS_GUIDANCE, MACOS_DEFERRED_GUIDANCE, promptSnippets } from "../lib/guidance.mjs";
import {
  compactHostProvenance,
  createObservedHostTargets,
  extractHostHandleRefs,
  extractMintedSnapshotIds,
  extractUsedIds,
  isNativeMacosArm64,
  observedHostNumericIds,
  pinVerifiedTarget,
  resolveHostId,
  validateLocalCwd,
  type HostNumericIds,
  type ObservedHostTargets,
} from "../lib/host-locality.mjs";
import {
  MACUSE_IMAGE_TOOLS,
  type HookMessage,
  canRestoreMacuseImages,
  macuseImageIndex,
  restoreMacuseImages,
} from "../lib/pi-images.mjs";
import type { MacuseResult, MacuseSession } from "../lib/macuse-session.mjs";
import { renderersForTool } from "./macuse-renderers.ts";
import {
  arrayField,
  booleanField,
  isRecord,
  recordField,
  sanitizeInlineText,
  stringField,
} from "./macuse-render-utils.ts";

type AgentMessage = MessageEndEvent["message"];

type ImageRequestMap = Map<string, AgentMessage>;

interface MacuseRuntime {
  getSession: () => Promise<MacuseSession>;
  getExistingSession: () => Promise<MacuseSession | undefined>;
  stop: () => Promise<void>;
  status: () => ReturnType<MacuseSession["status"]> | undefined;
}

const RESOLVE_EXECUTION_CWD = "pi-change-working-dir:resolve-execution-cwd";

type ExecutionCwd =
  | { readonly kind: "ok"; readonly cwd: string }
  | { readonly kind: "error"; readonly message: string };

const parseDirectoryReply = (result: unknown): ExecutionCwd => {
  const invalid = "pi-change-working-dir returned an invalid execution directory.";
  if (!isRecord(result)) {
    return { kind: "error", message: invalid };
  }
  if (result.error !== undefined) {
    return {
      kind: "error",
      message: typeof result.error === "string" && result.error.length > 0 ? result.error : invalid,
    };
  }
  const directory = validateLocalCwd(result.cwd);
  return directory.ok ? { kind: "ok", cwd: directory.cwd } : { kind: "error", message: invalid };
};

const contextExecutionCwd = (ctx: unknown): string | undefined =>
  isRecord(ctx) ? stringField(ctx, "executionCwd") : undefined;

const resolveExecutionCwd = (pi: ExtensionAPI, ctx: ExtensionContext): ExecutionCwd => {
  const request: { sessionManager: unknown; result?: unknown } = {
    sessionManager: ctx.sessionManager,
  };
  pi.events.emit(RESOLVE_EXECUTION_CWD, request);
  if (request.result === undefined) {
    const directory = validateLocalCwd(contextExecutionCwd(ctx));
    return { kind: "ok", cwd: directory.ok ? directory.cwd : ctx.cwd };
  }
  return parseDirectoryReply(request.result);
};

const notDispatchedResult = async (
  tool: string,
  message: string,
  code?: string,
): Promise<MacuseResult> => {
  const { failureResult } = await import("../lib/macuse-session.mjs");
  return failureResult(tool, message, "not_dispatched", null, code);
};

const ownedToolNames = new Set<string>(tools.map((spec) => spec.name));
const targetTools = new Set(["macuse_act", "macuse_wait", "macuse_observe"]);
const canObserveTargets = (tool: string): boolean =>
  tool === "macuse_list" || targetTools.has(tool);

interface BranchTargets {
  liveSnapshots?: Set<string>;
  observedTargets?: ObservedHostTargets;
}

interface Locality {
  hostId: string;
  runtimeId: string;
  branch: BranchTargets;
}

const localityEntry = "macuse.locality";

type BranchResult = {
  tool: string;
  details: Record<string, unknown>;
  failed: boolean;
  used: unknown;
};

const customResult = (data: unknown, recorded: Set<string>): BranchResult | undefined => {
  if (!isRecord(data)) {
    return;
  }
  const { hostId, runtimeId, tool, provenance } = data;
  if (
    typeof hostId !== "string" ||
    typeof tool !== "string" ||
    !ownedToolNames.has(tool) ||
    !isRecord(provenance)
  ) {
    return;
  }
  if (typeof provenance.toolCallId === "string") {
    recorded.add(JSON.stringify([hostId, runtimeId, provenance.toolCallId]));
  }
  return {
    tool,
    details: { hostId, runtimeId, provenance },
    failed: data.isError === true || provenance.isError === true,
    used: provenance.usedIds,
  };
};

// appendEntry runs at tool completion, before Pi writes top-level results. Keep
// that ordering for parallel calls and replay each direct or nested call once.
const branchResults = (branch: readonly SessionEntry[]): BranchResult[] => {
  const inputs = new Map<string, unknown>();
  const recorded = new Set<string>();
  const results: BranchResult[] = [];
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === localityEntry) {
      const result = customResult(entry.data, recorded);
      if (result !== undefined) {
        results.push(result);
      }
      continue;
    }
    if (entry.type !== "message") {
      continue;
    }
    const { message } = entry;
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall" && ownedToolNames.has(part.name)) {
          inputs.set(part.id, part.arguments);
        }
      }
    }
    const details = resultDetails(message);
    if (
      message.role === "toolResult" &&
      details !== undefined &&
      !recorded.has(JSON.stringify([details.hostId, details.runtimeId, message.toolCallId]))
    ) {
      results.push({
        tool: message.toolName,
        details,
        failed: message.isError || details.isError === true,
        used: extractUsedIds(message.toolName, inputs.get(message.toolCallId)),
      });
    }
  }
  return results;
};

const collectPriorHostNumericIds = (
  results: readonly BranchResult[],
  hostId: string,
): HostNumericIds => {
  const ids: HostNumericIds = {
    windowIds: [],
    pids: [],
    displayIds: [],
    browserIds: [],
    tabIds: [],
  };
  for (const { details, used } of results) {
    if (details.hostId === hostId) {
      continue;
    }
    for (const item of [details, details.provenance, used]) {
      const source = observedHostNumericIds(item);
      ids.windowIds.push(...source.windowIds);
      ids.pids.push(...source.pids);
      ids.displayIds.push(...source.displayIds);
      ids.tabIds.push(...source.tabIds);
      ids.browserIds.push(...source.browserIds);
    }
  }
  return ids;
};

function resultDetails(message: AgentMessage): Record<string, unknown> | undefined {
  if (
    message.role !== "toolResult" ||
    !ownedToolNames.has(message.toolName) ||
    !isRecord(message.details)
  ) {
    return;
  }
  const details = recordField(message.details, "macuse");
  return typeof details?.hostId === "string" && details.hostId.length > 0 ? details : undefined;
}

const replayTargets = (
  tracker: ObservedHostTargets,
  { details, failed, tool }: BranchResult,
): void => {
  const provenance = recordField(details, "provenance");
  if (failed) {
    tracker.invalidateClosedTabs(provenance ?? details);
    return;
  }
  if (provenance === undefined) {
    return;
  }
  // Branch navigation preserves local discovery but closes the native snapshot store.
  const evidence = {
    ...provenance,
    snapshotTargets: [],
    pids: provenance.pids ?? details.pids,
    displayIds: provenance.displayIds ?? details.displayIds,
  };
  tracker.recordResult(evidence, {
    fromObserve: tool === "macuse_observe" || details.fromObserve === true,
    fromReadOnlyPageAct: details.fromReadOnlyPageAct === true,
  });
};

const restoreBranchTargets = (
  branch: readonly SessionEntry[],
  locality: Locality,
): BranchTargets => {
  const { hostId, runtimeId } = locality;
  const state: BranchTargets = {};
  const results = branchResults(branch);
  const local: BranchResult[] = [];
  let migrated = false;
  for (const result of results) {
    const { details, tool } = result;
    if (details.hostId !== hostId) {
      migrated = true;
      local.length = 0;
      delete state.liveSnapshots;
    } else if (typeof details.runtimeId === "string" && details.runtimeId !== runtimeId) {
      state.liveSnapshots ??= new Set();
      local.length = 0;
    } else if (details.runtimeId === runtimeId && canObserveTargets(tool)) {
      local.push(result);
    }
  }
  if (migrated || state.liveSnapshots !== undefined) {
    state.observedTargets = createObservedHostTargets({
      priorHostNumericIds: collectPriorHostNumericIds(results, hostId),
    });
    for (const result of local) {
      replayTargets(state.observedTargets, result);
    }
  }
  return state;
};

const checkHost = (
  branch: BranchTargets,
  tool: string,
  params: Record<string, unknown>,
): { params: Record<string, unknown> } | { refused: Promise<MacuseResult> } => {
  if (branch.observedTargets === undefined || !targetTools.has(tool)) {
    return { params };
  }
  const refs = extractHostHandleRefs(tool, params);
  const { liveSnapshots } = branch;
  if (liveSnapshots !== undefined && refs.snapshotIds.some((id) => !liveSnapshots.has(id))) {
    return {
      refused: notDispatchedResult(
        tool,
        "Macuse restarted. Call macuse_observe again and use the new snapshotId.",
        "stale_snapshot",
      ),
    };
  }
  const provenance = branch.observedTargets.hasProvenanceFor(refs, {
    isObserve: tool === "macuse_observe",
  });
  if (!provenance.ok) {
    return { refused: notDispatchedResult(tool, provenance.reason, "wrong_host") };
  }
  return { params: pinVerifiedTarget(params, provenance) };
};

const recordResult = (
  pi: ExtensionAPI,
  locality: Locality,
  branch: BranchTargets,
  toolCallId: string,
  tool: string,
  params: unknown,
  result: MacuseResult,
): MacuseResult => {
  const { hostId, runtimeId } = locality;
  const ids = observedHostNumericIds(result.structuredContent);
  const provenance = compactHostProvenance(result.structuredContent);
  Object.assign(result.details.macuse, { hostId, runtimeId }, ids);
  if (result.isError && tool === "macuse_act") {
    result.details.macuse.provenance = provenance;
    branch.observedTargets?.invalidateClosedTabs(result.structuredContent);
  } else if (!result.isError && canObserveTargets(tool)) {
    const { steps } = result.structuredContent;
    const fromObserve = tool === "macuse_observe";
    const fromReadOnlyPageAct =
      tool === "macuse_act" &&
      steps.length > 0 &&
      steps.every(({ type }) => type === "page_read" || type === "page_wait");
    Object.assign(result.details.macuse, {
      provenance,
      fromObserve,
      fromReadOnlyPageAct,
    });
    branch.observedTargets?.recordResult(result.structuredContent, {
      fromObserve,
      fromReadOnlyPageAct,
    });
    if (branch.liveSnapshots !== undefined) {
      for (const id of extractMintedSnapshotIds(result.structuredContent)) {
        branch.liveSnapshots.add(id);
      }
    }
  } else if (!result.isError && tool === "macuse_reset") {
    branch.liveSnapshots?.clear();
  }
  if (typeof pi.appendEntry === "function") {
    pi.appendEntry(localityEntry, {
      hostId,
      runtimeId,
      tool,
      isError: result.isError,
      provenance: {
        ...provenance,
        ...ids,
        toolCallId,
        usedIds: extractUsedIds(tool, params),
      },
    });
  }
  return result;
};

const registerOwnedTools = (pi: ExtensionAPI, runtime: MacuseRuntime, locality: Locality): void => {
  for (const spec of tools) {
    pi.registerTool({
      name: spec.name,
      label: spec.name,
      description: spec.description,
      parameters: Type.Unsafe<Record<string, unknown>>(spec.inputSchema),
      outputSchema: Type.Unsafe<Record<string, unknown>>(spec.outputSchema),
      exposure: spec.exposure ?? "direct",
      annotations: spec.annotations,
      constrainedSampling: { type: "json_schema", strict: "prefer" },
      // Let MacuseSession's RequestQueue overlap read-only inspections and read-only
      // action batches (including across codemode scripts) while keeping mutating
      // action batches, resets and workflow recordings exclusive.
      executionMode:
        spec.name === "macuse_wait" ||
        spec.name === "macuse_list" ||
        spec.name === "macuse_observe" ||
        spec.name === "macuse_act"
          ? "parallel"
          : "sequential",
      ...renderersForTool(spec.name),
      promptSnippet: promptSnippets.get(spec.name) ?? spec.description,
      promptGuidelines: [MACOS_GUIDANCE],
      async execute(...args) {
        const [toolCallId, params, signal, , ctx] = args;
        const directory = resolveExecutionCwd(pi, ctx);
        const { branch } = locality;
        const finish = (result: MacuseResult): MacuseResult =>
          recordResult(pi, locality, branch, toolCallId, spec.name, params, result);
        if (directory.kind === "error") {
          return finish(await notDispatchedResult(spec.name, directory.message));
        }
        const checked = checkHost(branch, spec.name, params);
        if ("refused" in checked) {
          return finish(await checked.refused);
        }
        const session = await runtime.getSession();
        const result = await session.callTool(spec.name, checked.params, {
          signal,
          cwd: directory.cwd,
          ...(spec.name === "macuse_act" && ctx.hasUI && ctx.mode === "tui"
            ? {
                async requestCode(host, cancel) {
                  const { requestVerificationCode } = await import("./macuse-code-input.ts");
                  return requestVerificationCode(ctx.ui, host, cancel);
                },
              }
            : {}),
        });
        if (MACUSE_IMAGE_TOOLS.has(spec.name)) {
          const image = result.content.find((part) => part.type === "image");
          if (image !== undefined) {
            result.structuredContent.image = image;
            result.details.macuse.originalContent = result.content;
          }
        }
        return finish(result);
      },
    });
  }
};

const deferredToolNames = new Set<string>(
  tools.filter((spec) => spec.exposure === "deferred").map((spec) => spec.name),
);

// Fitch Pi reports explicit removals before the next branch entry; upstream omits the field.
const isToolGateway = (tool: {
  name: string;
  reachesTools?: unknown;
  deactivated?: unknown;
}): boolean =>
  (tool.name === "tool_search" || tool.name === "codemode") &&
  tool.reachesTools !== undefined &&
  tool.deactivated !== true;

const hasDeferredMacuse = (
  pi: ExtensionAPI,
  options: { selectedTools: string[]; hiddenTools: string[] },
): boolean => {
  if (tools.some(({ name }) => options.hiddenTools.includes(name))) {
    return false;
  }
  const registered = pi.getAllTools();
  if (registered.length === 0) {
    return options.selectedTools.some(
      (name) =>
        (name === "tool_search" || name === "codemode") && !options.hiddenTools.includes(name),
    );
  }
  if (!registered.some((tool) => ownedToolNames.has(tool.name))) {
    return false;
  }
  return registered.some(
    (tool) =>
      options.selectedTools.includes(tool.name) &&
      !options.hiddenTools.includes(tool.name) &&
      isToolGateway(tool),
  );
};

const selectMacosSection = (
  pi: ExtensionAPI,
  options: { selectedTools: string[]; hiddenTools: string[] },
): string | undefined => {
  const hasActiveMacuse = tools.some(
    ({ name }) => options.selectedTools.includes(name) && !options.hiddenTools.includes(name),
  );
  if (hasActiveMacuse) {
    return MACOS_GUIDANCE;
  }
  return hasDeferredMacuse(pi, options) ? MACOS_DEFERRED_GUIDANCE : undefined;
};

const deferredToolsReachable = (pi: ExtensionAPI): boolean => {
  const active = pi.getActiveTools();
  const registered = pi.getAllTools();
  return (
    registered.every((tool) => !deferredToolNames.has(tool.name) || active.includes(tool.name)) ||
    registered.some((tool) => active.includes(tool.name) && isToolGateway(tool))
  );
};

type DeferredBranchManager = {
  getBranch: (fromId?: string, options?: { images: "defer" }) => SessionEntry[];
};

// Keep an explicit removal of tool_search on the current branch.
const toolSearchRemovedOnBranch = (branch: readonly SessionEntry[]): boolean => {
  let removed = false;
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "system") {
      continue;
    }
    if (entry.message.toolsRemoved?.some(({ name }) => name === "tool_search") === true) {
      removed = true;
    }
    if (entry.message.toolsAdded?.some(({ name }) => name === "tool_search") === true) {
      removed = false;
    }
  }
  return removed;
};

const activateToolSearch = (pi: ExtensionAPI, branch: readonly SessionEntry[]): void => {
  if (deferredToolsReachable(pi)) {
    return;
  }
  const search = pi.getAllTools().find((tool) => tool.name === "tool_search");
  if (search !== undefined && isToolGateway(search) && !toolSearchRemovedOnBranch(branch)) {
    pi.setActiveTools([...pi.getActiveTools(), "tool_search"]);
  }
};

const attachResultMarker = (pi: ExtensionAPI, owned: ReadonlySet<string>): void => {
  pi.on("tool_result", (event) => {
    if (!owned.has(event.toolName)) {
      return;
    }
    const details: unknown = event.details;
    return isRecord(details) && isRecord(details.macuse) && details.macuse.isError === true
      ? { isError: true }
      : undefined;
  });
};

interface ImageHookHandle {
  resetImages: () => void;
}

// Official Pi ignores the third argument; Fitch Pi can share its transcript with read-only listeners.
function onReadOnlyContext(
  pi: ExtensionAPI,
  handler: ExtensionHandler<{ readonly messages: readonly HookMessage[] }>,
): void {
  const host: {
    on: (
      event: "context_with_system",
      listener: typeof handler,
      options: { readOnly: true },
    ) => () => void;
  } = pi;
  host.on("context_with_system", handler, { readOnly: true });
}

/** The image request map lives here so no caller reassigns shared state. */
const attachImageHooks = (pi: ExtensionAPI): ImageHookHandle => {
  let generation = 0;
  let imageIndex = macuseImageIndex();
  let requestImages: ImageRequestMap = new Map();
  const resetImages = (): void => {
    generation++;
    imageIndex.reset();
    // A pending message_end may append a proof only to its original index.
    imageIndex = macuseImageIndex();
    requestImages.clear();
  };
  pi.on("message_end", (event, ctx) =>
    imageIndex.messageEnd(event.message, ctx.model?.inputLimits?.images?.resize),
  );
  pi.on("session_compact", resetImages);
  onReadOnlyContext(pi, (event, ctx): Promise<void> | void => {
    if (!canRestoreMacuseImages(ctx.model)) {
      requestImages.clear();
      return;
    }
    const atSelection = generation;
    const selected = imageIndex.select(
      ctx.sessionManager,
      event.messages,
      ctx.model?.inputLimits?.images?.resize,
    );
    if (selected instanceof Promise) {
      return selected.then((images) => {
        if (generation === atSelection) {
          requestImages = images;
        }
        return;
      });
    }
    requestImages = selected;
  });
  pi.on("before_provider_request", (event, ctx) =>
    restoreMacuseImages(event.payload, requestImages, ctx.model),
  );
  return { resetImages };
};

const attachSessionLifecycle = (
  pi: ExtensionAPI,
  runtime: MacuseRuntime,
  images: ImageHookHandle,
  locality: Locality,
): void => {
  const reset = (): Promise<void> => {
    images.resetImages();
    return runtime.stop();
  };
  const changedBranch = async (
    _event: unknown,
    ctx?: { sessionManager?: Partial<DeferredBranchManager> },
  ): Promise<void> => {
    await reset();
    locality.runtimeId = randomUUID();
    const branch = ctx?.sessionManager?.getBranch?.(undefined, { images: "defer" }) ?? [];
    locality.branch = restoreBranchTargets(branch, locality);
    activateToolSearch(pi, branch);
  };
  pi.on("session_start", changedBranch);
  pi.on("session_tree", changedBranch);
  pi.on("session_shutdown", reset);
};

const attachProcessCleanup = (stop: () => Promise<void>): (() => void) => {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const reportError = (error: unknown): void => {
    process.stderr.write(`macuse cleanup failed: ${sanitizeInlineText(String(error))}\n`);
  };
  const finishSignal = async (signal: NodeJS.Signals): Promise<void> => {
    // Restore normal signal behavior immediately so a second signal can interrupt a stuck stop.
    for (const name of signals) {
      process.off(name, onSignal);
    }
    if (process.listenerCount(signal) > 0) {
      await stop().catch(reportError);
      return;
    }
    const timeout = setTimeout(() => {
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal);
      }
    }, 5000).unref();
    try {
      await stop().catch(reportError);
    } finally {
      clearTimeout(timeout);
    }
    // Leave an existing Pi/host signal handler in charge of shutting down the host.
    if (process.listenerCount(signal) === 0) {
      process.kill(process.pid, signal);
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    finishSignal(signal).catch(reportError);
  };
  const beforeExit = (): void => {
    stop().catch(reportError);
  };
  for (const signal of signals) {
    process.on(signal, onSignal);
  }
  process.on("beforeExit", beforeExit);
  return () => {
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
    process.off("beforeExit", beforeExit);
  };
};

const createRuntime = (): MacuseRuntime => {
  let session: MacuseSession | undefined;
  let pending: Promise<MacuseSession> | undefined;
  let stopping: Promise<void> | undefined;
  let detachCleanup: (() => void) | undefined;

  const stop = (): Promise<void> => {
    if (stopping !== undefined) {
      return stopping;
    }
    if (pending === undefined) {
      return Promise.resolve();
    }
    const owned = pending;
    pending = undefined;
    session = undefined;
    stopping = owned
      .then((current) => current.stop())
      .finally(() => {
        detachCleanup?.();
        detachCleanup = undefined;
        stopping = undefined;
      });
    return stopping;
  };
  return {
    getSession: async () => {
      if (stopping !== undefined) {
        await stopping;
      }
      pending ??= import("../lib/macuse-session.mjs").then(
        ({ MacuseSession: Session }) => new Session(),
      );
      detachCleanup ??= attachProcessCleanup(stop);
      const owned = pending;
      const current = await owned.catch((error: unknown) => {
        if (owned === pending) {
          pending = undefined;
          detachCleanup?.();
          detachCleanup = undefined;
        }
        throw error;
      });
      if (owned !== pending) {
        throw new Error("macuse session stopped before dispatch.");
      }
      session = current;
      return current;
    },
    getExistingSession: async () => {
      if (stopping !== undefined) {
        await stopping;
      }
      if (pending === undefined) {
        return;
      }
      const owned = pending;
      const current = await owned;
      if (owned !== pending) {
        return;
      }
      session = current;
      return current;
    },
    stop,
    status: () => session?.status(),
  };
};

const accessRequests = {
  "Mac apps": { promptAccessibility: true },
  "Screenshots and OCR": { promptScreenCapture: true },
  Safari: { app: "com.apple.Safari", promptAutomation: true },
};

const setupSafari = (
  ui: ExtensionContext["ui"],
  permissions: Record<string, unknown> | undefined,
): void => {
  const safari = arrayField(permissions, "automation")
    .filter(isRecord)
    .find((entry) => entry.bundleId === accessRequests.Safari.app);
  const status = safari?.status;
  const failure = stringField(recordField(permissions, "automationError"), "message");
  let state = "unavailable";
  if (status === "granted" || status === "denied") {
    state = status;
  } else if (status === "not_determined") {
    state = "awaiting permission";
  }
  const lines = [`Safari Automation: ${state}`];
  if (failure !== undefined) {
    lines.push(sanitizeInlineText(failure));
  }
  if (status !== "granted") {
    lines.push(
      "Enable Safari in System Settings → Privacy & Security → Automation → Macuse Helper.",
    );
  }
  lines.push(
    "In Safari → Settings → Advanced, turn on Show features for web developers.",
    "Then in Settings → Developer, turn on Allow JavaScript from Apple Events.",
  );
  ui.notify(lines.join("\n"), status === "granted" ? "info" : "warning");
};

const setupAccess = async (
  session: MacuseSession,
  ui: ExtensionContext["ui"],
  choice: keyof typeof accessRequests,
): Promise<void> => {
  const { structuredContent } = await session.callTool("macuse_list", {
    includeWindows: false,
    includeApps: false,
    ...accessRequests[choice],
  });
  const { error } = structuredContent;
  if (error !== null) {
    if (choice === "Safari" && error.code === "target_not_found") {
      ui.notify("Open Safari, then choose Safari in /macuse-setup.", "warning");
    } else {
      ui.notify(sanitizeInlineText(error.message), "error");
    }
    return;
  }
  const permissions = recordField(structuredContent, "permissions");
  if (choice === "Safari") {
    setupSafari(ui, permissions);
    return;
  }
  const apps = choice === "Mac apps";
  const name = apps ? "Accessibility" : "Screen Recording";
  if (booleanField(permissions, apps ? "accessibility" : "screenCapture") === true) {
    ui.notify(`${name}: granted`, "info");
    return;
  }
  const pane = apps ? name : "Screen & System Audio Recording";
  ui.notify(`Enable Macuse Helper in System Settings → Privacy & Security → ${pane}.`, "warning");
};

const setup = async (runtime: MacuseRuntime, ctx: ExtensionContext): Promise<void> => {
  if (!ctx.hasUI) {
    return;
  }
  const { ui } = ctx;
  const choice = await ui.select("What would you like to set up in Macuse?", [
    "Mac apps",
    "Screenshots and OCR",
    "Chrome",
    "Brave",
    "Safari",
  ]);
  if (choice === undefined) {
    return;
  }
  try {
    if (choice === "Chrome" || choice === "Brave") {
      const { installBrowserHost } = await import("../lib/browser-install.mjs");
      const directory = await installBrowserHost();
      ui.notify(
        `Once per ${choice} profile, click Add to ${choice} at:\n` +
          "https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl\n\n" +
          "Or for custom page_eval, open:\n" +
          `${choice.toLowerCase()}://extensions\n` +
          "Enable Developer mode. Choose Load unpacked.\n" +
          "Press Cmd-Shift-G, then paste this path:\n" +
          `~/${sanitizeInlineText(relative(homedir(), directory))}\n` +
          "Press Return and select the folder.",
        "info",
      );
    } else if (choice === "Mac apps" || choice === "Screenshots and OCR" || choice === "Safari") {
      await setupAccess(await runtime.getSession(), ui, choice);
    }
  } catch (error) {
    ui.notify(sanitizeInlineText(error instanceof Error ? error.message : String(error)), "error");
  }
};

const connectionStatus = (status: ReturnType<MacuseRuntime["status"]>): string => {
  if (status === undefined) {
    return "Macuse is idle. Pi connects to Macuse Helper on first use.";
  }
  const { running, activeRequests, transport, sharedDaemon, pid, signingMode, bundlePath } =
    status.native;
  const details = [];
  if (transport !== undefined) {
    details.push(`${sharedDaemon === true ? "shared" : "isolated"} ${transport}`);
  }
  if (pid !== undefined) {
    details.push(`PID ${pid}`);
  }
  const connection = details.length === 0 ? "" : ` (${details.join(", ")})`;
  const lines = [
    `Macuse Helper: ${running ? "connected" : "disconnected"}${connection} · Active requests: ${activeRequests}`,
  ];
  if (signingMode !== undefined) {
    lines.push(`Signing: ${sanitizeInlineText(signingMode)}`);
  }
  if (bundlePath !== undefined) {
    lines.push(sanitizeInlineText(bundlePath));
  }
  return lines.join("\n");
};

const registerCommands = (pi: ExtensionAPI, runtime: MacuseRuntime): void => {
  pi.registerCommand("macuse-setup", {
    description: "Set up Mac apps, screenshots or browser access",
    handler: (_args, ctx) => setup(runtime, ctx),
  });
  pi.registerCommand("macuse-status", {
    description: "Check this session’s connection to Macuse Helper without starting it",
    handler: async (_args, ctx) => {
      if (ctx.hasUI) {
        ctx.ui.notify(connectionStatus(runtime.status()), "info");
      }
    },
  });
  pi.registerCommand("macuse-stop", {
    description: "Disconnect this Pi session from Macuse Helper",
    handler: async (_args, ctx) => {
      await runtime.stop();
      if (ctx.hasUI) {
        ctx.ui.notify("Pi is disconnected from Macuse Helper. It reconnects as needed.", "info");
      }
    },
  });
  pi.registerCommand("macuse-reset", {
    description: "Clear this session’s snapshots without undoing app changes",
    handler: async (_args, ctx) => {
      const current = await runtime.getExistingSession();
      if (current === undefined) {
        if (ctx.hasUI) {
          ctx.ui.notify("No snapshots to clear", "info");
        }
        return;
      }
      const {
        structuredContent: { error, cleared },
      } = await current.reset();
      if (ctx.hasUI) {
        if (error !== null) {
          ctx.ui.notify(sanitizeInlineText(error.message), "error");
        } else {
          ctx.ui.notify(
            typeof cleared === "number" ? `Snapshots cleared: ${cleared}` : "Snapshots cleared",
            "info",
          );
        }
      }
    },
  });
};

function macuse(pi: ExtensionAPI): void {
  if (!isNativeMacosArm64()) {
    return;
  }
  const runtimeId = randomUUID();
  const hostId = resolveHostId();
  const locality: Locality = { hostId, runtimeId, branch: {} };
  const runtime = createRuntime();
  let warnedUnreachable = false;

  // Keep macOS guidance in one stable section instead of duplicating per-tool rules
  // or churning <rules> when deferred tools load mid-turn via tool_search.
  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    if (
      !isRecord(options) ||
      !isRecord(options.sections) ||
      !isRecord(options.toolGuidelines) ||
      !Array.isArray(options.selectedTools) ||
      !Array.isArray(options.hiddenTools)
    ) {
      return;
    }
    const section = selectMacosSection(pi, options);
    if (section !== undefined) {
      event.systemPromptOptions.sections.macos = section;
      for (const { name } of tools) {
        event.systemPromptOptions.toolGuidelines[name] = [];
      }
    }
    if (ctx.hasUI && !warnedUnreachable && !deferredToolsReachable(pi)) {
      warnedUnreachable = true;
      ctx.ui.notify(
        "Macuse workflow recording tools are inactive. Select them directly or enable tool_search or codemode to reach them.",
        "warning",
      );
    }
  });

  registerOwnedTools(pi, runtime, locality);
  attachResultMarker(pi, ownedToolNames);
  const images = attachImageHooks(pi);
  attachSessionLifecycle(pi, runtime, images, locality);
  registerCommands(pi, runtime);
}

export default Object.assign(macuse, { supportsLiveSteering: true as const });
