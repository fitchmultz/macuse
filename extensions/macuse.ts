import { isAbsolute } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { tools } from "../lib/tools.mjs";
import {
  MACUSE_IMAGE_TOOLS,
  canRestoreMacuseImages,
  macuseImageIndex,
  restoreMacuseImages,
} from "../lib/pi-images.mjs";
import type { MacuseResult, MacuseSession } from "../lib/macuse-session.mjs";
import { renderersForTool } from "./macuse-renderers.ts";
import { isRecord, sanitizeInlineText, sanitizeMultilineText } from "./macuse-render-utils.ts";

type AgentMessage = MessageEndEvent["message"];

type ImageRequestMap = Map<string, AgentMessage>;

const MACOS_GUIDANCE = [
  "Use macuse for native macOS UI, desktop and browser chrome; prefer browser/CDP tools for ordinary web page DOM work. Per target, batch steps and checks in one macuse_act actions array, including {type:'wait',condition} (macuse_wait; timeout stops batch).",
  "Target app + windowTitle; title/ID rechecked without tab switches. Unknown? macuse_list query then macuse_observe. String refs require top-level snapshotId. Live ref:{role:'AXButton',text:'Save'}; scope refs and element_* waits with within:{role:'AXRow',text:'Dev'}. Verify via observeAfter.",
  "read_rows/select_rows: omit ref for one outer table/outline; set for multiple or nested. read_rows rowScope (selected/visible), columns:['ID'], where:[{column:'Env',text:'Dev'}]. Select via rowRefs:[{where}] or [{text:'Dev'}]; add known index.",
  "Read batches can overlap: read_rows, read_value, read_text (range or selectionOnly), find_text (ranges). select_text/replace_text: unique by default; occurrence 1-based or 'last', 'all' for replace only. set_checked checked:true/false; window_tile by position.",
  "Painted labels: click ref:{ocr:'Go'} or drag live AX/OCR fromRef/toRef; fresh per step, never guess coordinates. Unique exact anchors: {ocr:'Job',sameRowAs:'QA',sameColumnAs:'New'}. Verify by wait alone: {kind:'ocr_present',text:'Job',sameRowAs:'QA',sameColumnAs:'Done'} or ocr_absent. No PNG: ocr:'text'; ocrAfter:'text' only for broad reads. Live AX cropRef.",
  "Cross-app text: one codemode script, allowFocus: false per act blocks focus and session fallback (background AX/window only). Check isError, completedCount, userFocusChanged. Transform read_text steps[i].text in JS, replace_text or set_value, read back. No keys/clipboard. AX: act → result.elements, wait → observation.elements. Return only needed data.",
  "Never replay dispatched or unknown_outcome mutations; inspect fresh state first.",
  "Local AX recording (no video; passwords redacted): tool_search or codemode for macuse_record_start, macuse_record_status, macuse_record_stop.",
].join("\n\n");

const promptSnippets = new Map([
  ["macuse_list", "Find native macOS apps, windows, browser tabs, and displays"],
  [
    "macuse_observe",
    "Inspect windows, surfaces or displays via AX trees, diffs, screenshots or OCR; read clipboard",
  ],
  [
    "macuse_act",
    "Control macOS apps, windows, input and tabs; open files/URLs; use clipboard, AppleScript/JXA or Shortcuts",
  ],
  ["macuse_wait", "Wait for a window, Accessibility, or OCR condition"],
  ["macuse_reset", "Clear native snapshots or restart MacuseHelper.app"],
  ["macuse_record_start", "Start a session-scoped Accessibility workflow recording"],
  ["macuse_record_status", "Inspect the current workflow recording status"],
  ["macuse_record_stop", "Stop recording and summarize the captured workflow"],
]);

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
  if (typeof result.cwd === "string" && isAbsolute(result.cwd) && !result.cwd.includes("\0")) {
    return { kind: "ok", cwd: result.cwd };
  }
  return { kind: "error", message: invalid };
};

const resolveExecutionCwd = (pi: ExtensionAPI, ctx: ExtensionContext): ExecutionCwd => {
  const request: { sessionManager: unknown; result?: unknown } = {
    sessionManager: ctx.sessionManager,
  };
  pi.events.emit(RESOLVE_EXECUTION_CWD, request);
  if (request.result === undefined) {
    return { kind: "ok", cwd: ctx.cwd };
  }
  return parseDirectoryReply(request.result);
};

const notDispatchedResult = async (tool: string, message: string): Promise<MacuseResult> => {
  const { failureResult } = await import("../lib/macuse-session.mjs");
  return failureResult(tool, message, "not_dispatched");
};

const registerOwnedTools = (pi: ExtensionAPI, runtime: MacuseRuntime): void => {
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
      // Let the session schedule inspections during a wait, including across
      // codemode scripts. Keep desktop mutations exclusive in Pi.
      executionMode:
        spec.name === "macuse_wait" || spec.name === "macuse_list" || spec.name === "macuse_observe"
          ? "parallel"
          : "sequential",
      ...renderersForTool(spec.name),
      promptSnippet: promptSnippets.get(spec.name) ?? spec.description,
      promptGuidelines: [MACOS_GUIDANCE],
      async execute(...args) {
        const [, params, signal, , ctx] = args;
        const directory = resolveExecutionCwd(pi, ctx);
        if (directory.kind === "error") {
          return notDispatchedResult(spec.name, directory.message);
        }
        const session = await runtime.getSession();
        const result = await session.callTool(spec.name, params, { signal, cwd: directory.cwd });
        if (MACUSE_IMAGE_TOOLS.has(spec.name)) {
          const image = result.content.find((part) => part.type === "image");
          if (image !== undefined) {
            result.structuredContent.image = image;
            result.details.macuse.originalContent = result.content;
          }
        }
        return result;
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
const toolSearchRemovedOnBranch = (manager: DeferredBranchManager): boolean => {
  let removed = false;
  for (const entry of manager.getBranch(undefined, { images: "defer" })) {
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

const activateToolSearch = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
  if (deferredToolsReachable(pi)) {
    return;
  }
  const search = pi.getAllTools().find((tool) => tool.name === "tool_search");
  if (
    search !== undefined &&
    isToolGateway(search) &&
    !toolSearchRemovedOnBranch(ctx.sessionManager)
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
    return isRecord(details) && isRecord(details.macuse) && details.macuse.isError === true
      ? { isError: true }
      : undefined;
  });
};

interface ImageHookHandle {
  resetImages: () => void;
}

/** The image request map lives here so no caller reassigns shared state. */
const attachImageHooks = (
  pi: ExtensionAPI,
  imageIndex: ReturnType<typeof macuseImageIndex>,
): ImageHookHandle => {
  let requestImages: ImageRequestMap = new Map();
  const resetImages = (): void => {
    imageIndex.reset();
    requestImages.clear();
  };
  const setRequestImages = (images: ImageRequestMap): void => {
    requestImages = images;
  };
  pi.on("message_end", (event, ctx) =>
    imageIndex.messageEnd(event.message, ctx.model?.inputLimits?.images?.resize),
  );
  pi.on("session_compact", resetImages);
  pi.on("context_with_system", (event, ctx): Promise<void> | void => {
    if (!canRestoreMacuseImages(ctx.model)) {
      requestImages.clear();
      return;
    }
    const selected = imageIndex.select(
      ctx.sessionManager,
      event.messages,
      ctx.model?.inputLimits?.images?.resize,
    );
    if (selected instanceof Promise) {
      return selected.then(setRequestImages);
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
): void => {
  const reset = (): Promise<void> => {
    images.resetImages();
    return runtime.stop();
  };
  const changedBranch = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
    await reset();
    activateToolSearch(pi, ctx);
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
    await stop().catch(reportError);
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
      const current = await owned;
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

const registerCommands = (pi: ExtensionAPI, runtime: MacuseRuntime): void => {
  pi.registerCommand("macuse-status", {
    description: "Show the Macuse Helper status without starting it",
    handler: async (_args, ctx) => {
      if (ctx.hasUI) {
        const status = runtime.status();
        const text =
          status === undefined
            ? "macuse is stopped; starts on first tool call."
            : sanitizeInlineText(JSON.stringify(status));
        ctx.ui.notify(text, "info");
      }
    },
  });
  pi.registerCommand("macuse-stop", {
    description: "Stop this session’s Macuse Helper; application state is unchanged",
    handler: async (_args, ctx) => {
      await runtime.stop();
      if (ctx.hasUI) {
        ctx.ui.notify("macuse stopped. The next tool call starts a fresh helper.", "info");
      }
    },
  });
  pi.registerCommand("macuse-reset", {
    description: "Clear held snapshots without undoing GUI actions",
    handler: async (_args, ctx) => {
      const current = await runtime.getExistingSession();
      if (current === undefined) {
        if (ctx.hasUI) {
          ctx.ui.notify("macuse is stopped; no snapshots to clear.", "info");
        }
        return;
      }
      const result = await current.reset();
      if (ctx.hasUI) {
        ctx.ui.notify(
          sanitizeMultilineText(
            result.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n"),
          ),
          result.isError ? "error" : "info",
        );
      }
    },
  });
};

export default function macuse(pi: ExtensionAPI): void {
  if (process.platform !== "darwin") {
    return;
  }
  const runtime = createRuntime();
  let warnedUnreachable = false;

  // When a native tool starts declared, use one section instead of duplicate tool rules.
  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    if (
      tools.some(
        ({ name }) => options.selectedTools.includes(name) && !options.hiddenTools.includes(name),
      )
    ) {
      options.sections.macos = MACOS_GUIDANCE;
      for (const { name } of tools) {
        options.toolGuidelines[name] = [];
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

  registerOwnedTools(pi, runtime);
  attachResultMarker(pi, new Set(tools.map((tool) => tool.name)));
  const images = attachImageHooks(pi, macuseImageIndex());
  attachSessionLifecycle(pi, runtime, images);
  registerCommands(pi, runtime);
}
