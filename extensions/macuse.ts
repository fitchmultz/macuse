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
import { isObject } from "../lib/guards.mjs";
import { sanitizeInlineText } from "../lib/inline-text.mjs";
import { tools } from "../lib/tools.mjs";
import { MACOS_GUIDANCE, MACOS_DEFERRED_GUIDANCE, promptSnippets } from "../lib/guidance.mjs";
import {
  addBoundedSnapshot,
  compactHostProvenance,
  checkRuntimeCall,
  createRuntimeTargets,
  extractMintedSnapshotIds,
  isNativeMacosArm64,
  resolveHostId,
  targetMetadata,
  validateLocalCwd,
  type RuntimeTargets,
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
import { arrayField, booleanField, recordField, stringField } from "./macuse-render-utils.ts";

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
  if (!isObject(result)) {
    return { kind: "error", message: invalid };
  }
  const error = result["error"];
  if (error !== undefined) {
    return {
      kind: "error",
      message: typeof error === "string" && error.length > 0 ? error : invalid,
    };
  }
  const directory = validateLocalCwd(result["cwd"]);
  return directory.ok ? { kind: "ok", cwd: directory.cwd } : { kind: "error", message: invalid };
};

const contextExecutionCwd = (ctx: unknown): string | undefined =>
  isObject(ctx) ? stringField(ctx, "executionCwd") : undefined;

const resolveExecutionCwd = (pi: ExtensionAPI, ctx: ExtensionContext): ExecutionCwd => {
  const baseCwd = validateLocalCwd(ctx.cwd);
  const request: { sessionManager: unknown; cwd?: string; result?: unknown } = {
    sessionManager: ctx.sessionManager,
    ...(baseCwd.ok ? { cwd: baseCwd.cwd } : {}),
  };
  pi.events.emit(RESOLVE_EXECUTION_CWD, request);
  if (request.result === undefined) {
    const executionCwd = validateLocalCwd(contextExecutionCwd(ctx));
    if (executionCwd.ok) {
      return { kind: "ok", cwd: executionCwd.cwd };
    }
    return baseCwd.ok
      ? { kind: "ok", cwd: baseCwd.cwd }
      : { kind: "error", message: baseCwd.message };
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
const localityEntry = "macuse.locality";

interface BranchTargets {
  liveSnapshots: Set<string>;
  observedTargets?: RuntimeTargets;
}

interface Locality {
  hostId: string;
  runtimeId: string;
  branch: BranchTargets;
}

const recordTargets = (
  branch: BranchTargets,
  details: Record<string, unknown>,
  request?: unknown,
): void => {
  branch.observedTargets?.recordResult(details, request);
  if (details["isError"] === true) {
    return;
  }
  const tool = details["tool"];
  if (tool === "macuse_reset") {
    branch.liveSnapshots.clear();
    if (details["restarted"] === true) {
      branch.observedTargets = createRuntimeTargets("restarted");
    }
  } else if (typeof tool === "string" && MACUSE_IMAGE_TOOLS.has(tool)) {
    for (const id of extractMintedSnapshotIds(details)) {
      addBoundedSnapshot(branch.liveSnapshots, id);
    }
  }
};

const compactStep = (step: Record<string, unknown>): Record<string, unknown> => {
  const compact = compactTargets(step);
  const dispatched = booleanField(step, "dispatched");
  if (dispatched !== undefined) {
    compact["dispatched"] = dispatched;
  }
  const errorCode = stringField(recordField(step, "error"), "code");
  if (errorCode !== undefined) {
    compact["error"] = { code: errorCode };
  }
  return compact;
};

// Codemode persists only the outer toolResult. Keep handles, never app content,
// tab titles, URLs, AX trees, or images, for same-runtime tree navigation.
const compactTargets = (result: Record<string, unknown>): Record<string, unknown> => {
  const targets: Record<string, unknown> = {};
  for (const key of [
    "windowId",
    "pid",
    "displayId",
    "browserId",
    "tabId",
    "tabIndex",
    "index",
    "snapshotId",
    "tabsOnly",
    "filtered",
    "browserFiltered",
    "truncated",
    "restarted",
    "type",
    "status",
    "ok",
  ]) {
    const value = result[key];
    if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
      targets[key] = value;
    }
  }
  for (const key of ["window", "browser", "observation", "observationAfter"]) {
    const value = result[key];
    if (isObject(value)) {
      targets[key] = compactTargets(value);
    }
  }
  for (const key of ["windows", "apps", "displays", "browsers", "tabs"]) {
    if (Array.isArray(result[key])) {
      targets[key] = arrayField(result, key).filter(isObject).map(compactTargets);
    }
  }
  const steps = arrayField(result, "steps")
    .filter(isObject)
    .filter(
      ({ type }) =>
        type === "page_read" ||
        type === "page_open" ||
        type === "page_close" ||
        type === "close_tab",
    );
  if (steps.length > 0) {
    targets["steps"] = steps.map(compactStep);
  }
  return targets;
};

const branchResult = (entry: SessionEntry): Record<string, unknown> | undefined => {
  if (entry.type === "custom" && entry.customType === localityEntry && isObject(entry.data)) {
    return entry.data;
  }
  if (entry.type !== "message" || entry.message.role !== "toolResult") {
    return;
  }
  const { toolName, toolCallId, details, isError } = entry.message;
  if (!ownedToolNames.has(toolName) || !isObject(details) || !isObject(details["macuse"])) {
    return;
  }
  const macuseDetails = details["macuse"];
  return {
    ...macuseDetails,
    tool: toolName,
    toolCallId,
    isError: isError || macuseDetails["isError"] === true,
  };
};

const restoreBranchTargets = (
  entries: readonly SessionEntry[],
  locality: Locality,
): BranchTargets => {
  const branch: BranchTargets = { liveSnapshots: new Set() };
  const local = new Map<string | SessionEntry, Record<string, unknown>>();
  let previousHost: string | undefined;
  let restarted = false;
  for (const entry of entries) {
    const details = branchResult(entry);
    if (details === undefined) {
      continue;
    }
    const hostId = details["hostId"];
    if (typeof hostId !== "string") {
      continue;
    }
    if (hostId !== locality.hostId) {
      previousHost = hostId;
    } else if (details["runtimeId"] !== locality.runtimeId) {
      restarted = true;
    } else {
      // The host and runtime already match. Keep completion order when Pi
      // appends direct results later, and keep command resets without call IDs.
      const toolCallId = details["toolCallId"];
      const key = typeof toolCallId === "string" ? toolCallId : entry;
      if (entry.type === "message" || !local.has(key)) {
        local.set(key, details);
      }
    }
  }
  if (previousHost !== undefined) {
    branch.observedTargets = createRuntimeTargets("migrated", previousHost);
  } else if (restarted) {
    branch.observedTargets = createRuntimeTargets("restarted");
  }
  for (const details of local.values()) {
    recordTargets(branch, details);
  }
  return branch;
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
        const { branch, hostId, runtimeId } = locality;
        const finish = (result: MacuseResult, request: unknown = params): MacuseResult => {
          const marker = compactHostProvenance({ hostId, runtimeId }, toolCallId, result.isError);
          const details = result.details.macuse;
          Object.assign(details, marker, targetMetadata(details, request));
          recordTargets(branch, details, request);
          pi.appendEntry(localityEntry, { ...marker, tool: spec.name, ...compactTargets(details) });
          return result;
        };
        if (directory.kind === "error") {
          return finish(await notDispatchedResult(spec.name, directory.message));
        }
        const checked = checkRuntimeCall(branch, spec.name, params);
        if ("code" in checked) {
          return finish(await notDispatchedResult(spec.name, checked.message, checked.code));
        }
        const session = await runtime.getSession();
        const result = await session.callTool(spec.name, checked.args, {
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
            result.details.macuse["originalContent"] = result.content;
          }
        }
        return finish(result, checked.args);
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

// Vanilla Pi 1.12 omits ToolInfo.deactivated; settings modifiers still record an explicit removal.
const toolSearchRemovedBySettings = (pi: ExtensionAPI): boolean => {
  const host: { getSettings?: () => unknown } = pi;
  if (typeof host.getSettings !== "function") {
    return false;
  }
  const settings = host.getSettings();
  if (!isObject(settings)) {
    return false;
  }
  const raw = settings["defaultTools"];
  if (!Array.isArray(raw)) {
    return false;
  }
  const entries = raw.filter((entry): entry is string => typeof entry === "string");
  const plain = entries.filter((entry) => !entry.startsWith("+") && !entry.startsWith("-"));
  let enabled: boolean | undefined =
    plain.length > 0 || entries.length === 0 ? plain.includes("tool_search") : undefined;
  for (const entry of entries) {
    if (entry === "+tool_search") {
      enabled = true;
    } else if (entry === "-tool_search") {
      enabled = false;
    }
  }
  return enabled === false;
};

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
  if (
    search !== undefined &&
    isToolGateway(search) &&
    !toolSearchRemovedOnBranch(branch) &&
    !toolSearchRemovedBySettings(pi)
  ) {
    pi.setActiveTools([...pi.getActiveTools(), "tool_search"]);
  }
};

const attachResultMarker = (pi: ExtensionAPI, owned: ReadonlySet<string>): void => {
  pi.on("tool_result", (event) => {
    if (!owned.has(event.toolName)) {
      return;
    }
    const details: unknown = event.details;
    return isObject(details) && isObject(details["macuse"]) && details["macuse"]["isError"] === true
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

  const clearPending = (owned: Promise<MacuseSession>): void => {
    if (owned === pending) {
      pending = undefined;
      detachCleanup?.();
      detachCleanup = undefined;
    }
  };

  const resolvePending = async (owned: Promise<MacuseSession>): Promise<MacuseSession> => {
    try {
      return await owned;
    } catch (error: unknown) {
      clearPending(owned);
      throw error;
    }
  };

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
      const current = await resolvePending(owned);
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
      const current = await resolvePending(owned);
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
    .filter(isObject)
    .find((entry) => entry["bundleId"] === accessRequests.Safari.app);
  const status = safari?.["status"];
  const failures = [
    stringField(recordField(safari, "error"), "message"),
    stringField(recordField(permissions, "automationError"), "message"),
  ]
    .filter((message): message is string => message !== undefined && message.trim() !== "")
    .map(sanitizeInlineText)
    .filter((message, index, messages) => message !== "" && messages.indexOf(message) === index);
  if (safari === undefined && failures.length === 0) {
    ui.notify("Open Safari, then choose Safari in /macuse-setup.", "warning");
    return;
  }
  let state = "unavailable";
  if (status === "granted" || status === "denied") {
    state = status;
  } else if (status === "not_determined") {
    state = "awaiting permission";
  }
  const lines = [`Safari Automation: ${state}`];
  lines.push(...failures);
  const grantedCleanly = status === "granted" && failures.length === 0;
  if (!grantedCleanly) {
    lines.push(
      "Enable Safari in System Settings → Privacy & Security → Automation → Macuse Helper.",
    );
  }
  lines.push(
    "Listing Safari windows and controls also requires Accessibility (/macuse-setup → Mac apps).",
  );
  lines.push(
    "In Safari → Settings → Advanced, turn on Show features for web developers.",
    "Then in Settings → Developer, turn on Allow JavaScript from Apple Events.",
  );
  ui.notify(lines.join("\n"), grantedCleanly ? "info" : "warning");
};

const setupAccess = async (
  runtime: MacuseRuntime,
  ui: ExtensionContext["ui"],
  choice: keyof typeof accessRequests,
): Promise<void> => {
  const session = await runtime.getSession();
  const result = await session.callTool("macuse_list", {
    includeWindows: false,
    includeApps: false,
    ...accessRequests[choice],
  });
  const { structuredContent } = result;
  const { error } = structuredContent;
  if (error !== null) {
    if (choice === "Safari" && error["code"] === "target_not_found") {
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
  const instructions = `Enable Macuse Helper in System Settings → Privacy & Security → ${pane}.`;
  ui.notify(
    apps
      ? instructions
      : `${instructions} If screenshots still fail after enabling, restart the helper with macuse_reset({ restart: true }).`,
    "warning",
  );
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
          "Press Return and select the folder.\n" +
          "After loading, open Macuse → Details → Allow User Scripts (Chrome 138+; Developer mode on 135–137), then click Reload on the extension after enabling it.",
        "info",
      );
    } else if (choice === "Mac apps" || choice === "Screenshots and OCR" || choice === "Safari") {
      await setupAccess(runtime, ui, choice);
    }
  } catch (error) {
    ui.notify(sanitizeInlineText(error instanceof Error ? error.message : String(error)), "error");
  }
};

const idleStatus = "Macuse is idle. Pi connects to Macuse Helper on first use.";

const launchFailure = (status: ReturnType<MacuseRuntime["status"]>): string => {
  if (status === undefined || status.native.running) {
    return "";
  }
  const raw = status.native.launchError;
  return raw === undefined ? "" : sanitizeInlineText(raw);
};

const connectionStatus = (status: ReturnType<MacuseRuntime["status"]>): string => {
  if (status === undefined || !status.native.running) {
    const failure = launchFailure(status);
    return failure === "" ? idleStatus : `Macuse Helper failed to start: ${failure}`;
  }
  const native = status.native;
  const { activeRequests, transport, sharedDaemon, pid, signingMode, bundlePath } = native;
  const details = [];
  if (transport !== undefined) {
    details.push(`${sharedDaemon === true ? "shared" : "isolated"} ${transport}`);
  }
  if (pid !== undefined) {
    details.push(`PID ${pid}`);
  }
  const connection = details.length === 0 ? "" : ` (${details.join(", ")})`;
  const lines = [`Macuse Helper: connected${connection} · Active requests: ${activeRequests}`];
  if (signingMode !== undefined) {
    lines.push(`Signing: ${sanitizeInlineText(signingMode)}`);
  }
  if (bundlePath !== undefined) {
    lines.push(sanitizeInlineText(bundlePath));
  }
  return lines.join("\n");
};

const registerCommands = (pi: ExtensionAPI, runtime: MacuseRuntime, locality: Locality): void => {
  pi.registerCommand("macuse-setup", {
    description: "Set up Mac apps, screenshots or browser access",
    handler: (_args, ctx) => setup(runtime, ctx),
  });
  pi.registerCommand("macuse-status", {
    description: "Check this session’s connection to Macuse Helper without starting it",
    handler: async (_args, ctx) => {
      if (ctx.hasUI) {
        const status = runtime.status();
        ctx.ui.notify(connectionStatus(status), launchFailure(status) === "" ? "info" : "warning");
      }
    },
  });
  pi.registerCommand("macuse-stop", {
    description: "Disconnect this Pi session from Macuse Helper",
    handler: async (_args, ctx) => {
      try {
        await runtime.stop();
        if (ctx.hasUI) {
          ctx.ui.notify("Pi is disconnected from Macuse Helper. It reconnects as needed.", "info");
        }
      } catch (error) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            sanitizeInlineText(error instanceof Error ? error.message : String(error)),
            "error",
          );
        }
      } finally {
        locality.runtimeId = randomUUID();
        locality.branch.liveSnapshots.clear();
        locality.branch.observedTargets = createRuntimeTargets("restarted");
      }
    },
  });
  pi.registerCommand("macuse-reset", {
    description: "Clear this session’s snapshots without undoing app changes",
    handler: async (_args, ctx) => {
      try {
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
        if (error === null) {
          locality.branch.liveSnapshots.clear();
          const { hostId, runtimeId } = locality;
          pi.appendEntry(localityEntry, {
            hostId,
            runtimeId,
            tool: "macuse_reset",
            isError: false,
          });
        }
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
      } catch (error) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            sanitizeInlineText(error instanceof Error ? error.message : String(error)),
            "error",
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
  const locality: Locality = { hostId, runtimeId, branch: { liveSnapshots: new Set() } };
  const runtime = createRuntime();
  let warnedUnreachable = false;

  // Keep macOS guidance in one stable section instead of duplicating per-tool rules
  // or churning <rules> when deferred tools load mid-turn via tool_search.
  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    if (
      !isObject(options) ||
      !isObject(options.sections) ||
      !isObject(options.toolGuidelines) ||
      !Array.isArray(options.selectedTools) ||
      !Array.isArray(options.hiddenTools)
    ) {
      return;
    }
    const section = selectMacosSection(pi, options);
    if (section !== undefined) {
      event.systemPromptOptions.sections["macos"] = section;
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
  registerCommands(pi, runtime, locality);
}

export default Object.assign(macuse, { supportsLiveSteering: true as const });
