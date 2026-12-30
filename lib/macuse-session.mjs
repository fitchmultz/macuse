import { resolve } from "node:path";
import { isPageAction } from "./browser-actions.mjs";
import { startFocusAction } from "./focus-actions.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { requestBudget } from "./request-budget.mjs";
import { RequestQueue, sessionRequestAccess } from "./request-queue.mjs";
import {
  batchActionCount,
  codeAction,
  errorMessage,
  finishNativeResult,
  isTimeoutSignal,
  listAbortResult,
  nativeRequestParams,
  normalizedNativePayload,
  resultError,
  rpcFailure,
  structuredResult,
} from "./session-results.mjs";
import { validatedInput, ValidatorRegistry } from "./session-validation.mjs";

/** @typedef {import("./macuse-session.mjs").MacuseResult} MacuseResult */
/** @typedef {import("./macuse-session.mjs").MacuseStructuredContent} MacuseStructuredContent */
/** @typedef {import("./macuse-session.mjs").SessionOptions} SessionOptions */
/** @typedef {import("./macuse-session.mjs").SessionCallOptions} SessionCallOptions */
/** @typedef {import("./macuse-session.mjs").SessionNativeClient} SessionNativeClient */
/** @typedef {{ signal: AbortSignal, timeoutMs?: number }} RequestOptions */

/**
 * @param {string} tool
 * @param {string} message
 * @param {NonNullable<MacuseStructuredContent["outcome"]>} outcome
 * @param {number | null} [actionCount]
 * @param {string} [code]
 * @returns {MacuseResult}
 */
export function failureResult(tool, message, outcome, actionCount = null, code) {
  const error = typeof code === "string" && code.length > 0 ? { message, code } : { message };
  const evidence = {
    tool,
    isError: true,
    outcome,
    ...(outcome === "not_dispatched" ? { dispatched: false } : {}),
  };
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    details: { macuse: evidence },
    structuredContent: structuredResult({ ...evidence, error }, actionCount),
  };
}

// Native messaging identifies a browser family, not a process. Like the helper,
// match app identities exactly (case-insensitive); matchMode applies only to query.
const linkedApps = [
  { browser: "Brave", name: "Brave Browser", bundleId: "com.brave.Browser" },
  { browser: "Chrome", name: "Google Chrome", bundleId: "com.google.Chrome" },
];

/** @param {Record<string, unknown>} params */
function browserSelector(params) {
  const rawApp = params["app"];
  const app = typeof rawApp === "string" ? rawApp.toLowerCase() : undefined;
  const family = linkedApps.find(({ browser, name, bundleId }) =>
    [browser, name, bundleId].some((identity) => identity.toLowerCase() === app),
  );
  // resolveApp accepts the full name or bundle ID, not the short family name.
  const nativeParams =
    family !== undefined && family.browser.toLowerCase() === app
      ? { ...params, app: family.name }
      : params;
  return { nativeParams, browser: family?.browser };
}

/** @param {unknown} records */
function hasLinkableApp(records) {
  return (
    isUnknownArray(records) &&
    records.some(
      (record) =>
        isObject(record) &&
        linkedApps.some(
          ({ name, bundleId }) =>
            record["bundleId"] === bundleId ||
            record["name"] === name ||
            record["appName"] === name,
        ),
    )
  );
}

const browserSetupHint =
  "No linked Chrome/Brave extension profile connected. Run /macuse-setup or 'node tools/macuse.mjs browser install' and load/enable the Macuse browser extension for background tab control without Apple Events.";

/** @param {Record<string, unknown>} params */
function linksOnly(params) {
  return (
    params["includeWindows"] === false &&
    params["includeApps"] === false &&
    params["includeDisplays"] !== true &&
    params["promptAccessibility"] !== true &&
    params["promptScreenCapture"] !== true &&
    params["promptAutomation"] !== true
  );
}

/** @param {Record<string, unknown>} params @param {string | undefined} browser @param {AbortSignal} signal */
async function linkedProfiles(params, browser, signal) {
  if (params["app"] !== undefined && browser === undefined) {
    return { browsers: [], unavailable: [], connected: new Set() };
  }
  const { listBrowsers } = await import("./browser-link.mjs");
  signal.throwIfAborted();
  return listBrowsers(browser === undefined ? params : { ...params, browser }, signal);
}

/** @param {unknown} value */
const unavailableEntries = (value) => (isUnknownArray(value) ? value : []);

/** @param {Record<string, unknown>} listed @param {Awaited<ReturnType<typeof linkedProfiles>>} profiles */
function mergeInventories(listed, { browsers, unavailable: links, connected }) {
  const { unavailable: native, ...targets } = listed;
  const unavailable = [...unavailableEntries(native), ...links];
  const needsSetup =
    connected.size === 0 && (hasLinkableApp(targets["apps"]) || hasLinkableApp(targets["windows"]));
  return {
    ...targets,
    browsers,
    ...(needsSetup ? { browserSetupHint } : {}),
    ...(unavailable.length === 0 ? {} : { unavailable }),
  };
}

/** @param {Record<string, unknown>} listed */
function unavailableNativeInventory(listed) {
  const {
    summary,
    error,
    isError: _isError,
    unavailable,
    ...context
  } = normalizedNativePayload(listed);
  const failure = resultError(error) ?? {
    message:
      typeof summary === "string" && summary !== "" ? summary : "Macuse Helper reported a failure.",
  };
  return {
    summary: `Listed linked browser profiles. Native inventory unavailable: ${failure.message}`,
    unavailable: [
      { ...context, source: "native", error: { code: "action_failed", ...failure } },
      ...unavailableEntries(unavailable),
    ],
  };
}

/**
 * @param {unknown} listed
 * @param {PromiseSettledResult<Awaited<ReturnType<typeof linkedProfiles>>>} probe
 * @param {AbortSignal} signal
 */
function mergeNativeList(listed, probe, signal) {
  const dispatched = isObject(listed) && listed["dispatched"] === true;
  if (probe.status === "rejected" || signal.aborted) {
    if (dispatched && listed["isError"] === true) {
      return listed;
    }
    /** @type {unknown} */
    const error = probe.status === "rejected" ? probe.reason : signal.reason;
    let failure = listAbortResult(error, signal);
    if (failure === undefined) {
      const message = errorMessage(error);
      failure = { isError: true, summary: message, error: { code: "action_failed", message } };
    }
    return dispatched ? { ...failure, dispatched } : failure;
  }
  if (!isObject(listed)) {
    return listed;
  }
  const linked = probe.value;
  if (listed["isError"] === true) {
    // A matching link can satisfy part of the request, but cannot hide a dispatched failure.
    if (dispatched || linked.browsers.length === 0) {
      return linked.unavailable.length === 0
        ? listed
        : {
            ...listed,
            unavailable: [...unavailableEntries(listed["unavailable"]), ...linked.unavailable],
          };
    }
    return mergeInventories(unavailableNativeInventory(listed), linked);
  }
  return mergeInventories(listed, linked);
}

/**
 * @param {SessionNativeClient | undefined} client
 * @param {Record<string, unknown>} params
 * @param {RequestOptions} options
 */
async function listWithBrowsers(client, params, options) {
  const { signal, timeoutMs } = options;
  const inventoryParams =
    timeoutMs !== undefined && timeoutMs >= 1 ? { ...params, timeoutMs } : params;
  if (params["pid"] !== undefined) {
    return client === undefined
      ? { apps: [], windows: [], browsers: [] }
      : client.call("list", inventoryParams, options);
  }
  using budget = requestBudget(signal, timeoutMs);
  budget.signal.throwIfAborted();
  const { nativeParams, browser } = browserSelector(inventoryParams);
  // Reserve time to combine healthy profiles before a stalled socket exhausts the list deadline.
  const profileTimeout =
    timeoutMs === undefined
      ? 5_000
      : Math.max(1, timeoutMs - Math.min(500, Math.ceil(timeoutMs / 2)));
  const profiles = linkedProfiles({ ...params, timeoutMs: profileTimeout }, browser, budget.signal);
  // A cancelled probe may settle before the native client reports whether it dispatched.
  const [probe, native] = await Promise.allSettled([
    profiles,
    client === undefined
      ? { apps: [], windows: [] }
      : client.call("list", nativeParams, { signal: budget.signal }),
  ]);
  if (native.status === "rejected") {
    const failure = listAbortResult(native.reason, budget.signal);
    if (failure !== undefined) {
      return failure;
    }
  }
  const listed = native.status === "fulfilled" ? native.value : rpcFailure(native.reason);
  return mergeNativeList(listed, probe, budget.signal);
}

// Pi, CLI and stdio MCP all use the Mac's GUI session, not necessarily a TTY.
function defaultPromptOnFirstUse() {
  return (
    (process.env["CI"] ?? "") === "" &&
    (process.env["NODE_TEST_CONTEXT"] ?? "") === "" &&
    process.env["MACUSE_NO_PERMISSION_PROMPT"] !== "1"
  );
}

export class MacuseSession {
  /** @type {SessionNativeClient | undefined} */
  #nativeClient;
  /** @readonly @type {number | undefined} */
  #idleTimeoutMs;
  /** @readonly @type {boolean | undefined} */
  #promptOnFirstUse;
  /** @readonly */
  #queue = new RequestQueue();
  /** @readonly */
  #validators = new ValidatorRegistry();
  #generation = new AbortController();
  #codeEntryActive = false;
  #stopped = false;
  /** @type {Promise<void> | undefined} */
  #stopPromise;

  /** @param {SessionOptions} [options] */
  constructor({ cwd = process.cwd(), nativeClient, idleTimeoutMs, promptOnFirstUse } = {}) {
    this.cwd = cwd;
    this.#nativeClient = nativeClient;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#promptOnFirstUse = promptOnFirstUse;
  }

  /** @param {string} tool @param {AbortSignal | undefined} callerSignal */
  #callSignal(tool, callerSignal) {
    if (tool === "macuse_reset") {
      this.#cancelPending();
      if (this.#stopped) {
        return;
      }
    }
    return callerSignal === undefined
      ? this.#generation.signal
      : AbortSignal.any([callerSignal, this.#generation.signal]);
  }

  /**
   * @param {string} tool
   * @param {unknown} [input]
   * @param {SessionCallOptions} [options]
   * @returns {Promise<MacuseResult>}
   */
  async callTool(tool, input = {}, options = {}) {
    if (this.#stopped) {
      return failureResult(tool, "Macuse session is stopped.", "not_dispatched");
    }
    const cwd = resolve(options.cwd ?? this.cwd);
    let params;
    try {
      params = validatedInput(tool, input, cwd, this.#validators);
    } catch (error) {
      return failureResult(tool, errorMessage(error), "not_dispatched");
    }
    const actionCount = batchActionCount(tool, params);
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
      return failureResult(
        tool,
        "timeoutMs must be a nonnegative safe integer.",
        "not_dispatched",
        actionCount,
        "invalid_argument",
      );
    }
    if (options.signal?.aborted === true) {
      return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
    }
    const signal = this.#callSignal(tool, options.signal);
    if (signal === undefined) {
      return failureResult(tool, "Macuse session is stopped.", "not_dispatched", actionCount);
    }
    return this.#dispatchCall(tool, params, { cwd, actionCount, options, signal });
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} params
   * @param {{ cwd: string, actionCount: number | null, options: SessionCallOptions, signal: AbortSignal }} context
   */
  async #dispatchCall(tool, params, { cwd, actionCount, options, signal }) {
    let resolved = params;
    const step = codeAction(resolved);
    if (step !== undefined) {
      const entry = await this.#requestCode(resolved, step, options, signal);
      if (typeof entry === "string") {
        return failureResult(tool, entry, "not_dispatched", actionCount);
      }
      if (signal.aborted) {
        return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
      }
      resolved = { ...resolved, actions: [{ ...step, ...entry }] };
    }
    const queued = await this.#runQueued(
      tool,
      nativeRequestParams(tool, resolved, cwd),
      options.timeoutMs,
      signal,
    );
    if (queued.cancelled) {
      return failureResult(tool, "Cancelled before dispatch.", "not_dispatched", actionCount);
    }
    // Queue slot is released before screenshot export and result formatting.
    return finishNativeResult(tool, normalizedNativePayload(queued.raw), {
      cwd,
      saveImagePath: resolved["saveImagePath"],
      overwrite: resolved["overwrite"] !== false,
      actionCount,
    });
  }

  /**
   * @param {Record<string, unknown>} params
   * @param {Record<string, unknown>} step
   * @param {SessionCallOptions} options
   * @param {AbortSignal} signal
   */
  async #requestCode(params, step, options, signal) {
    if (this.#codeEntryActive) {
      return "Private code entry is already in progress.";
    }
    if (options.requestCode === undefined) {
      return "Private code entry requires interactive Pi or Roam with private prompts. Have the user enter the code directly on the verified site, never in chat.";
    }
    this.#codeEntryActive = true;
    try {
      return await this.#performCodeEntry(
        params,
        step,
        { requestCode: options.requestCode, timeoutMs: options.timeoutMs },
        signal,
      );
    } finally {
      this.#codeEntryActive = false;
    }
  }

  /**
   * @param {Record<string, unknown>} params
   * @param {Record<string, unknown>} step
   * @param {{ requestCode: NonNullable<SessionCallOptions["requestCode"]>, timeoutMs: number | undefined }} entryOptions
   * @param {AbortSignal} signal
   */
  async #performCodeEntry(params, step, entryOptions, signal) {
    const cancelled = "Private code entry cancelled before dispatch.";
    try {
      // Load the dispatch chunk before prompting: an update can replace it during entry.
      const { preflightCodeEntry } = await import("./browser-pages.mjs");
      const page = await this.#queue.enqueue(
        "shared",
        () => preflightCodeEntry(params, step, signal, entryOptions.timeoutMs),
        signal,
      );
      if (typeof page === "string" && isTimeoutSignal(signal)) {
        return page;
      }
      signal.throwIfAborted();
      if (typeof page === "string") {
        return page;
      }
      // Keep the reset signal alive, but never hold a queue slot while waiting for a person.
      const value = await entryOptions.requestCode(page.host, signal);
      if (signal.aborted || value === undefined) {
        return cancelled;
      }
      if (typeof value !== "string" || !/^[0-9]+$/u.test(value)) {
        return "Private entry accepts only a numeric verification code.";
      }
      return { origin: page.origin, value };
    } catch (error) {
      if (
        !signal.aborted &&
        error instanceof Error &&
        "code" in error &&
        error.code === "code_entry_unavailable" &&
        error.message.trim() !== ""
      ) {
        return error.message;
      }
      return signal.aborted ? cancelled : "Private code entry unavailable. Nothing was filled.";
    }
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} params
   * @param {number | undefined} explicitTimeoutMs
   * @param {AbortSignal} signal
   * @returns {Promise<{ cancelled: true } | { cancelled: false, raw: unknown }>}
   */
  async #runQueued(tool, params, explicitTimeoutMs, signal) {
    const state = { entered: false };
    /** @type {ReturnType<typeof startFocusAction> | undefined} */
    let finishFocus;
    try {
      return await this.#queue.enqueue(
        sessionRequestAccess(tool.slice("macuse_".length), params),
        async () => {
          state.entered = true;
          if (signal.aborted) {
            return { cancelled: true };
          }
          // Wait has a separate native condition deadline; allow it to return the final observation.
          const rawTimeoutMs = params["timeoutMs"];
          const timeoutMs =
            explicitTimeoutMs ??
            (tool !== "macuse_wait" && typeof rawTimeoutMs === "number" ? rawTimeoutMs : undefined);
          if (tool === "macuse_act") {
            finishFocus = startFocusAction(params);
          }
          const reply = await this.#callNative(tool, params, {
            signal,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
          });
          finishFocus?.(reply.cancelled ? { dispatched: false } : reply.raw);
          return reply;
        },
        signal,
      );
    } catch (error) {
      if (!state.entered && signal.aborted) {
        return { cancelled: true };
      }
      if (codeAction(params) !== undefined) {
        // Never copy a transport exception or its details into a tool result.
        finishFocus?.(undefined);
        return {
          cancelled: false,
          raw: {
            isError: true,
            outcome: "unknown",
            summary: "Unknown code entry outcome. Inspect the tab before acting again.",
          },
        };
      }
      const raw =
        (tool === "macuse_list" && params["includeBrowserTabs"] === true
          ? listAbortResult(error, signal)
          : undefined) ?? rpcFailure(error);
      finishFocus?.(raw);
      return { cancelled: false, raw };
    }
  }

  #nativeClientOptions() {
    return {
      promptOnFirstUse: this.#promptOnFirstUse ?? defaultPromptOnFirstUse(),
      ...(this.#idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.#idleTimeoutMs }),
    };
  }

  /**
   * @param {string} tool
   * @param {Record<string, unknown>} params
   * @param {RequestOptions} options
   * @returns {Promise<{ cancelled: true } | { cancelled: false, raw: unknown }>}
   */
  async #callNative(tool, params, options) {
    const browserList = tool === "macuse_list" && params["includeBrowserTabs"] === true;
    if (browserList && linksOnly(params)) {
      return { cancelled: false, raw: await listWithBrowsers(undefined, params, options) };
    }
    if (this.#nativeClient === undefined) {
      const { NativeClient } = await import("./native-client.mjs");
      if (options.signal.aborted) {
        return { cancelled: true };
      }
      this.#nativeClient ??= new NativeClient(this.#nativeClientOptions());
    }
    const { actions } = params;
    if (tool === "macuse_act" && isUnknownArray(actions) && actions.every(isPageAction)) {
      const { runBrowserPages } = await import("./browser-pages.mjs");
      if (options.signal.aborted) {
        return { cancelled: true };
      }
      const raw = await runBrowserPages({ ...params, actions }, this.#nativeClient, options);
      return { cancelled: false, raw };
    }
    if (options.signal.aborted) {
      return { cancelled: true };
    }
    if (browserList) {
      return { cancelled: false, raw: await listWithBrowsers(this.#nativeClient, params, options) };
    }
    const reply =
      tool === "macuse_reset"
        ? this.#nativeClient.reset({ restart: params["restart"] === true })
        : this.#nativeClient.call(tool.slice("macuse_".length), params, options);
    return { cancelled: false, raw: await reply };
  }

  #cancelPending() {
    this.#generation.abort();
    if (!this.#stopped) {
      this.#generation = new AbortController();
    }
  }

  /**
   * @param {{ restart?: boolean | undefined }} [input]
   * @returns {Promise<MacuseResult>}
   */
  reset(input = {}) {
    return this.callTool("macuse_reset", input);
  }

  /** @returns {{ native: ReturnType<SessionNativeClient["status"]> }} */
  status() {
    return {
      native: this.#nativeClient?.status() ?? { running: false, activeRequests: 0 },
    };
  }

  /** @returns {Promise<void>} */
  stop() {
    if (this.#stopPromise !== undefined) {
      return this.#stopPromise;
    }
    this.#stopped = true;
    /** @type {PromiseWithResolvers<void>} */
    const teardown = Promise.withResolvers();
    this.#stopPromise = teardown.promise;
    this.#generation.abort();
    // Do not await an external requestCode callback; it or its abort handler may await stop().
    void this.#queue
      .enqueue("exclusive", async () => {
        await this.#nativeClient?.stop();
      })
      .then(teardown.resolve, teardown.reject);
    return this.#stopPromise;
  }

  /** @returns {Promise<void>} */
  async [Symbol.asyncDispose]() {
    await this.stop();
  }
}
