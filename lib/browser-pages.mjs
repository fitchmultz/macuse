import { setTimeout as delay } from "node:timers/promises";
import { runPage } from "../browser/page.js";
import { sendBrowserStep } from "./browser-link.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { NativeRpcError } from "./native-client.mjs";
import { isReadAction } from "./request-queue.mjs";

/** @typedef {import("./macuse-session.mjs").SessionNativeClient} SessionNativeClient */
/** @typedef {Record<string, unknown>} Fields */
/** @typedef {Fields & {dispatched: boolean, href?: string, error?: {code: string, message: string}}} Reply */
/** @typedef {{signal: AbortSignal, deadline: number}} Budget */

/** @param {unknown} previous @param {unknown} current */
function changed(previous, current) {
  if (previous === true || current === true) {
    return true;
  }
  return previous === false && current === false ? false : null;
}

// Keep a positive observation even if a later sample is unavailable. Browser focus
// alone says nothing about the user's keyboard recipient in another application.
/** @param {Fields | undefined} previous @param {Fields} current */
function focus(previous, current) {
  /** @param {string} key */
  const sample = (key) => changed(previous === undefined ? false : previous[key], current[key]);
  return {
    browserTabChanged: sample("browserTabChanged"),
    browserFocusChanged: sample("browserFocusChanged"),
    focusChanged: sample("focusChanged"),
    userFocusChanged: sample("userFocusChanged"),
  };
}

/** @param {string} code @param {string} message @param {boolean} dispatched */
function failure(code, message, dispatched) {
  return { error: { code, message }, dispatched };
}

/** @param {boolean} mutating */
function invalidReply(mutating) {
  return mutating
    ? failure(
        "unknown_outcome",
        "Missing or invalid page reply after dispatch. Inspect the tab before acting again.",
        true,
      )
    : failure("action_failed", "Missing or invalid page reply.", false);
}

/** @param {unknown} type @param {Fields} body */
function validSuccess(type, body) {
  switch (type) {
    case "page_read":
      return isUnknownArray(body.items) || typeof body.text === "string";
    case "page_wait":
      return typeof body.matched === "boolean";
    case "page_eval":
      return Object.hasOwn(body, "result");
    case "page_open":
    case "page_navigate":
    case "page_close":
      return true;
    default:
      return typeof body.dispatched === "boolean" && typeof body.verified === "boolean";
  }
}

/** @param {unknown} error @param {unknown} dispatched @param {boolean} mutating */
function pageError(error, dispatched, mutating) {
  if (
    !isObject(error) ||
    typeof error.code !== "string" ||
    typeof error.message !== "string" ||
    typeof dispatched !== "boolean"
  ) {
    return invalidReply(mutating);
  }
  return failure(
    error.code,
    error.message,
    mutating && (dispatched || error.code === "unknown_outcome"),
  );
}

/** @param {Fields} step @param {unknown} body @returns {Reply} */
function pageReply(step, body) {
  const mutating = !isReadAction(step);
  if (!isObject(body)) {
    return invalidReply(mutating);
  }
  const { error, dispatched } = body;
  if (error !== undefined) {
    const reply = pageError(error, dispatched, mutating);
    if (
      step.type === "page_click" &&
      dispatched === false &&
      reply.error.code === "focus_required" &&
      typeof body.href === "string"
    ) {
      return { ...reply, href: body.href };
    }
    return reply;
  }
  if (!validSuccess(step.type, body)) {
    return invalidReply(mutating);
  }
  // Only the transport can supply routing, focus and outcome metadata. The page
  // controls its own JS environment, including JSON.stringify on Apple Events.
  const fields = [
    "url",
    "title",
    "items",
    "text",
    "total",
    "hasMore",
    "matched",
    "verified",
    "checked",
    "result",
  ];
  const data = Object.fromEntries(
    fields.filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]),
  );
  return { ...data, dispatched: mutating && (step.type === "page_eval" || dispatched !== false) };
}

// This function runs inside the page. Keep it self-contained, and evaluate the
// supplied expression in its own scope so locals here can't shadow page globals.
/** @param {() => unknown} evaluate */
function evaluatePage(evaluate) {
  try {
    const result = evaluate();
    if (
      typeof result === "object" &&
      result !== null &&
      "then" in result &&
      typeof result.then === "function"
    ) {
      return {
        error: {
          code: "unknown_outcome",
          message:
            "Apple Events require a synchronous expression. Inspect the tab before acting again.",
        },
        dispatched: true,
      };
    }
    return { result: result ?? null, dispatched: true };
  } catch {
    return {
      error: { code: "action_failed", message: "Page expression threw an exception." },
      dispatched: true,
    };
  }
}

// Safari has no stable tab ID. Recheck the last observed document in the same
// execution as the mutation; a read or wait can observe a new document after navigation.
/** @param {Fields} step @param {number | undefined} timeOrigin */
function appleScript(step, timeOrigin) {
  const expression =
    step.type === "page_eval"
      ? `(${evaluatePage.toString()})(() => (\n${String(step.expression)}\n))`
      : `(${runPage.toString()})(${JSON.stringify(step)})`;
  const check =
    timeOrigin === undefined || isReadAction(step)
      ? ""
      : `
    if (globalThis.performance?.timeOrigin !== ${JSON.stringify(timeOrigin)}) return {error:{code:"target_changed",message:"The tab's document changed. Read the tab again."},dispatched:false};`;
  return `JSON.stringify((() => {${check}
    return {...${expression},timeOrigin:globalThis.performance?.timeOrigin};
  })())`;
}

/** @param {unknown} reply @returns {unknown} */
function parseReply(reply) {
  if (typeof reply === "string") {
    try {
      return JSON.parse(reply);
    } catch {
      return;
    }
  }
  return;
}

class PageTarget {
  /** @readonly */
  #client;
  #browserId;
  #tabId;
  #tabIndex;
  /** @readonly */
  windowId;
  /** @type {number | undefined} */
  #timeOrigin;

  /** @param {Fields} params @param {SessionNativeClient} client */
  constructor({ windowId, tabId, browserId, tabIndex }, client) {
    this.#client = client;
    this.windowId = typeof windowId === "number" ? windowId : undefined;
    this.#tabId = typeof tabId === "string" ? tabId : undefined;
    this.#browserId = typeof browserId === "string" ? browserId : undefined;
    this.#tabIndex = typeof tabIndex === "number" ? tabIndex : undefined;
  }

  get identity() {
    return {
      ...(this.windowId === undefined ? {} : { windowId: this.windowId }),
      ...(this.#browserId === undefined ? {} : { browserId: this.#browserId }),
      ...(this.#tabId === undefined ? {} : { tabId: this.#tabId }),
      ...(this.#tabIndex === undefined ? {} : { tabIndex: this.#tabIndex }),
    };
  }

  /** @param {Fields} step @param {AbortSignal} signal @param {number} timeoutMs @returns {Promise<Reply>} */
  async #linked(step, signal, timeoutMs) {
    const wire =
      step.type === "page_open" || step.type === "page_navigate" ? { ...step, timeoutMs } : step;
    const raw = await sendBrowserStep(this.#browserId, this.#tabId, wire, signal);
    const reply = pageReply(step, raw);
    if (typeof raw.browserId === "string") {
      this.#browserId ??= raw.browserId;
    }
    if (typeof raw.tabId === "string") {
      this.#tabId ??= raw.tabId;
    }
    // The link checks the returned tab ID. Pin auto-selected profiles and new
    // tabs immediately, including the very first probe of a page_wait.
    if (reply.error === undefined && (this.#browserId === undefined || this.#tabId === undefined)) {
      return invalidReply(!isReadAction(step));
    }
    return { ...reply, ...focus(undefined, raw) };
  }

  /** @param {Fields} raw */
  #pinTab(raw) {
    if (typeof raw.tabId === "string") {
      if (this.#tabId !== undefined && raw.tabId !== this.#tabId) {
        return false;
      }
      this.#tabId = raw.tabId;
    }
    if (typeof raw.tabIndex === "number") {
      if (this.#tabId === undefined && this.#tabIndex !== raw.tabIndex) {
        return false;
      }
      this.#tabIndex = raw.tabIndex;
    }
    return true;
  }

  /** @param {Fields} step @param {AbortSignal} signal @param {number} timeoutMs @returns {Promise<Reply>} */
  async #native(step, signal, timeoutMs) {
    const params = {
      windowId: this.windowId,
      ...(this.#tabId === undefined ? { tabIndex: this.#tabIndex } : { tabId: this.#tabId }),
      script: appleScript(step, this.#timeOrigin),
      mutating: !isReadAction(step),
      ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    };
    const raw = await this.#client.call("browser_page", params, { signal });
    if (!isObject(raw) || !this.#pinTab(raw)) {
      return invalidReply(params.mutating);
    }
    const body = parseReply(raw.reply);
    if (this.#tabId === undefined && isObject(body) && typeof body.timeOrigin === "number") {
      this.#timeOrigin = body.timeOrigin;
    }
    return { ...pageReply(step, body), ...focus(undefined, raw) };
  }

  /** @param {unknown} error @param {boolean} mutating @returns {Reply} */
  #transportFailure(error, mutating) {
    if (!(error instanceof NativeRpcError)) {
      return invalidReply(mutating);
    }
    const details = isObject(error.details) ? error.details : {};
    this.#pinTab(details);
    const unknown = error.code === "unknown_outcome";
    const sent = mutating && (unknown || details.dispatched === true);
    const message =
      error.code === "target_changed" &&
      error.message === "Chromium scripting requires an on-screen standard window."
        ? `${error.message} Background: macuse_list({includeBrowserTabs:true,includeWindows:false}) → browsers[] (browserId + tabId). If missing, ask for /macuse-setup or macuse browser install. Never activate or unminimize. No AppleScript or navigate_url.`
        : error.message;
    return {
      ...failure(unknown && !mutating ? "action_failed" : error.code, message, sent),
      ...focus(undefined, details),
    };
  }

  /** @param {Fields} step @param {Budget} budget @returns {Promise<Reply>} */
  async send(step, budget) {
    const { signal, deadline } =
      this.windowId === undefined && !Number.isFinite(budget.deadline)
        ? bounded(budget, 30_000)
        : budget;
    const remaining = Math.ceil(deadline - performance.now());
    if (signal.aborted || remaining <= 0) {
      return failure(
        "action_failed",
        "Page request cancelled or timed out before dispatch.",
        false,
      );
    }
    try {
      return this.windowId === undefined
        ? await this.#linked(step, signal, remaining)
        : await this.#native(step, signal, remaining);
    } catch (error) {
      return this.#transportFailure(error, !isReadAction(step));
    }
  }
}

/** @param {Budget} batch @param {number} timeoutMs @returns {Budget} */
function bounded(batch, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  if (deadline >= batch.deadline) {
    return batch;
  }
  return { deadline, signal: AbortSignal.any([batch.signal, AbortSignal.timeout(timeoutMs)]) };
}

/** @param {Budget} budget */
const expired = ({ signal, deadline }) => signal.aborted || performance.now() >= deadline;

/** @param {PageTarget} target @param {Fields} step @param {Budget} batch @returns {Promise<Reply>} */
async function waitForPage(target, step, batch) {
  const start = performance.now();
  const budget = bounded(batch, typeof step.timeoutMs === "number" ? step.timeoutMs : 10_000);
  const elapsedMs = () => Math.round(performance.now() - start);
  let samples;
  while (!expired(budget)) {
    const reply = await target.send(step, budget);
    samples = focus(samples, reply);
    if (expired(budget)) {
      break;
    }
    if (reply.matched === true || reply.error !== undefined) {
      return { ...reply, ...samples, elapsedMs: elapsedMs(), timedOut: false };
    }
    await delay(150, undefined, { signal: budget.signal }).catch(() => undefined);
  }
  const { signal } = batch;
  const cancelled =
    signal.aborted &&
    !(signal.reason instanceof DOMException && signal.reason.name === "TimeoutError");
  const error = cancelled
    ? failure("action_failed", "Page wait cancelled.", false)
    : failure("verification_failed", "Page wait condition not met.", false);
  return { ...error, ...samples, matched: false, elapsedMs: elapsedMs(), timedOut: !cancelled };
}

/** @param {Reply} reply */
function stepStatus({ error, dispatched }) {
  if (error === undefined) {
    return "ok";
  }
  if (error.code === "unknown_outcome") {
    return "unknown";
  }
  return dispatched || error.code === "action_failed" || error.code === "verification_failed"
    ? "failed"
    : "refused";
}

/**
 * @param {Fields & { actions: Fields[] }} params
 * @param {SessionNativeClient} nativeClient
 * @param {{signal: AbortSignal, timeoutMs?: number}} options
 */
export async function runBrowserPages(params, nativeClient, { signal, timeoutMs }) {
  const target = new PageTarget(params, nativeClient);
  const batch = bounded({ signal, deadline: Infinity }, timeoutMs ?? Infinity);
  const steps = [];
  let samples;
  let error;
  let dispatched = false;
  for (const step of params.actions) {
    const reply =
      step.type === "page_wait"
        ? await waitForPage(target, step, batch)
        : await target.send(step, batch);
    const changes = focus(undefined, reply);
    steps.push({ ...reply, ...changes, type: step.type, status: stepStatus(reply) });
    samples = focus(samples, changes);
    dispatched ||= reply.dispatched;
    error = reply.error;
    if (error !== undefined) {
      break;
    }
  }
  const report = {
    ...target.identity,
    ...samples,
    steps,
    dispatched,
    totalCount: params.actions.length,
  };
  if (error === undefined) {
    return {
      ...report,
      isError: false,
      completedCount: steps.length,
      summary: "Browser page results (untrusted web content):",
    };
  }
  return {
    ...report,
    isError: true,
    completedCount: steps.length - 1,
    error,
    summary: error.message,
    ...(dispatched ? {} : { outcome: "not_dispatched" }),
    ...(error.code === "unknown_outcome" ? { outcome: "unknown" } : {}),
  };
}
