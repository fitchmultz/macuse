import { evaluate } from "./evaluate.js";
import { runPage } from "./page.js";
import {
  forgetTab,
  inDedicatedWindow,
  moveTab,
  observeFocus,
  openWindowId,
  rememberTab,
} from "./tab-windows.js";

/** @typedef {Parameters<typeof runPage>[0]} PageStep */
/** @typedef {{type:"page_open",url:string,timeoutMs:number} | {type:"page_navigate",url:string,timeoutMs:number}} Navigation */
/** @typedef {PageStep | Navigation | import("./tab-windows.js").WindowStep | {type:"page_close"} | {type:"page_eval",expression:string}} Action */

/** @type {Action["type"][]} */
const actionTypes = [
  "page_open",
  "page_navigate",
  "page_close",
  "page_show",
  "page_return",
  "page_read",
  "page_click",
  "page_fill",
  "page_enter_code",
  "page_select",
  "page_check",
  "page_press",
  "page_scroll",
  "page_upload",
  "page_wait",
  "page_eval",
];

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} url @returns {url is string} */
function webURL(url) {
  return typeof url === "string" && /^https?:$/u.test(URL.parse(url)?.protocol ?? "");
}

/** @param {unknown} value */
function validBounds(value) {
  return (
    record(value) &&
    Object.keys(value).length === 4 &&
    [value.left, value.top, value.width, value.height].every(Number.isSafeInteger) &&
    Number(value.width) > 0 &&
    Number(value.height) > 0
  );
}

/** @param {Record<string, unknown>} step @param {...string} fields */
function only(step, ...fields) {
  return Object.keys(step).every(
    (field) => field === "type" || field === "timeoutMs" || fields.includes(field),
  );
}

/** @param {unknown} value */
function trustedCodeOrigin(value) {
  if (typeof value !== "string") {
    return false;
  }
  const origin = URL.parse(value);
  if (origin === null || origin.origin !== value) {
    return false;
  }
  // URL parsing normalizes IPv4 addresses to four decimal octets.
  const host = origin.hostname.replace(/\.$/u, "");
  return (
    origin.protocol === "https:" ||
    (origin.protocol === "http:" &&
      (host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/u.test(host)))
  );
}

/** @param {Record<string,unknown>} step */
function validCode(step) {
  return (
    only(step, "origin", "target", "value") &&
    trustedCodeOrigin(step.origin) &&
    record(step.target) &&
    Object.keys(step.target).length === 1 &&
    typeof step.target.ref === "string" &&
    step.target.ref.trim() !== "" &&
    typeof step.value === "string" &&
    /^\d+$/u.test(step.value)
  );
}

/** @param {unknown} value */
function validTimeout(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// The host validates the action schema. Check the routing envelope and script sources here.
/** @param {unknown} step @returns {step is Action} */
function isAction(step) {
  if (!record(step) || !actionTypes.some((type) => type === step.type)) {
    return false;
  }
  switch (step.type) {
    case "page_open":
    case "page_navigate":
      return webURL(step.url) && validTimeout(step.timeoutMs);
    case "page_show":
      return only(step, "bounds") && (step.bounds === undefined || validBounds(step.bounds));
    case "page_close":
    case "page_return":
      return only(step);
    case "page_enter_code":
      return validCode(step);
    case "page_eval":
      return (
        typeof step.expression === "string" &&
        step.expression.trim() !== "" &&
        (step.timeoutMs === undefined || validTimeout(step.timeoutMs))
      );
    default:
      return true;
  }
}

/** @param {string} code @param {string} message @param {boolean} [dispatched] */
function failure(code, message, dispatched = code === "unknown_outcome") {
  return { error: { code, message }, dispatched };
}

function currentBrowser() {
  return "brave" in navigator ? "Brave" : "Chrome";
}

/** @param {unknown} url */
function restrictedGalleryURL(url) {
  const parsed = typeof url === "string" ? URL.parse(url) : null;
  if (parsed?.protocol !== "https:") {
    return false;
  }
  // URL parsing separates query and fragment from the path and normalizes the host.
  const { hostname, pathname } = parsed;
  return (
    hostname === "chromewebstore.google.com" ||
    (hostname === "chrome.google.com" && /^\/webstore(?:\/|$)/iu.test(pathname)) ||
    (hostname === "microsoftedge.microsoft.com" && /^\/addons(?:\/|$)/iu.test(pathname))
  );
}

/** @param {unknown} step */
function isReadStep(step) {
  return (
    record(step) &&
    (step.type === "page_tabs" || step.type === "page_read" || step.type === "page_wait")
  );
}

/** @param {chrome.tabs.Tab} tab */
function displayURL(tab) {
  if (tab.url !== undefined && tab.url !== "") {
    return tab.url;
  }
  return tab.pendingUrl ?? "";
}

/** @param {boolean} capabilitiesOnly */
async function listTabs(capabilitiesOnly) {
  // The Store stub omits the probe. The unpacked build keeps it even when access is off.
  const available = evaluate.available;
  const [tabs, pageEvalAvailable] = await Promise.all([
    capabilitiesOnly ? [] : chrome.tabs.query({}),
    available?.() ?? false,
  ]);
  return {
    browser: currentBrowser(),
    extensionVersion: chrome.runtime.getManifest().version,
    installation: available === undefined ? "store" : "unpacked",
    supportedActions: actionTypes.filter((type) => type !== "page_eval" || pageEvalAvailable),
    pageEvalAvailable,
    tabs: tabs.flatMap((tab) =>
      tab.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE
        ? []
        : [
            {
              tabId: String(tab.id),
              title: tab.title ?? "",
              url: displayURL(tab),
              selected: tab.active,
              index: tab.index + 1,
              browserWindowId: tab.windowId,
              discarded: tab.discarded,
              frozen: tab.frozen,
            },
          ],
    ),
  };
}

/**
 * The tab URL can stay the same across a reload or a redirect back. The main
 * frame's documentId, unlike its frameId, distinguishes those from the old page.
 * @param {number} tabId
 * @param {boolean} waitForDOM
 */
async function navigationDocument(tabId, waitForDOM) {
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      args: [waitForDOM],
      func: async (wait) => {
        if (wait && document.readyState === "loading") {
          await new Promise((resolve) => {
            document.addEventListener("readystatechange", () => resolve(undefined), { once: true });
          });
        }
        return { state: document.readyState, timeOrigin: performance.timeOrigin };
      },
    });
    const state = frame?.result?.state;
    return {
      documentId: frame?.documentId,
      ready: state === "interactive" || state === "complete",
      timeOrigin: frame?.result?.timeOrigin,
      error: frameError(frame),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

// Chrome's scripting API exposes a message, not a structured network error.
/** @param {string} message */
function errorDocument(message) {
  return /^Frame with ID 0 is showing error page\.?$/u.test(message);
}

/** @param {number} tabId @param {chrome.tabs.Tab} tab */
async function previousDocument(tabId, tab) {
  if (tab.discarded) {
    return { absent: true };
  }
  if (tab.frozen) {
    // A frozen page retains its DOM but cannot run the pre-navigation script.
    return { frozenAt: performance.timeOrigin + performance.now() };
  }
  if (!webURL(tab.url)) {
    return {};
  }
  const probe = await navigationDocument(tabId, false);
  if (probe.error !== undefined) {
    return { absent: errorDocument(probe.error) };
  }
  return { id: probe.documentId };
}

/** @typedef {Awaited<ReturnType<typeof previousDocument>>} PreviousDocument */
/** @typedef {Awaited<ReturnType<typeof navigationDocument>>} NavigationProbe */

/** @param {NavigationProbe} probe @param {PreviousDocument|undefined} previous */
function replacedDocument(probe, previous) {
  if (probe.documentId === undefined || !previous) {
    return false;
  }
  if (previous.frozenAt !== undefined) {
    // Window timeOrigin records navigation start. Thawing the old document
    // keeps its original timestamp, even if the tab reports loading again.
    return probe.timeOrigin !== undefined && probe.timeOrigin > previous.frozenAt;
  }
  return (
    previous.absent === true || (previous.id !== undefined && previous.id !== probe.documentId)
  );
}

/** @param {string} message @param {chrome.tabs.Tab} tab @param {Navigation} step @param {string|undefined} previousURL */
function navigationError(message, tab, step, previousURL) {
  // Even a Store URL can show an error document with a complete tab status.
  if (errorDocument(message)) {
    return "error_page";
  }
  // A scripting denial can mask an error page. Report the completed tab change
  // without claiming that the requested document was verified.
  const denied =
    classifyActionError(message, step, undefined, true).error.code === "permission_denied";
  return denied && tab.status === "complete" && tab.url !== previousURL
    ? { ...transportTab(tab), verified: false }
    : undefined;
}

/**
 * @param {NavigationProbe} probe
 * @param {chrome.tabs.Tab} tab
 * @param {{step: Navigation, previousURL: string|undefined, previous: PreviousDocument|undefined}} ctx
 */
function navigationVerdict(probe, tab, { step, previousURL, previous }) {
  if (probe.error !== undefined) {
    return navigationError(probe.error, tab, step, previousURL);
  }
  if (probe.ready !== true) {
    return;
  }
  const ready = { ...transportTab(tab), verified: true };
  if (replacedDocument(probe, previous)) {
    return ready;
  }
  if (tab.url === previousURL) {
    return;
  }
  const { frozenAt, id } = previous ?? {};
  if (id !== undefined && probe.documentId === undefined) {
    return;
  }
  if (frozenAt !== undefined || (id !== undefined && probe.documentId === id)) {
    // A resumed document may change its own URL without a new navigation.
    return fragmentChange(tab, previousURL, step.url) ? ready : undefined;
  }
  return ready;
}

/** @param {chrome.tabs.Tab} tab @param {string|undefined} previous @param {string} requested */
function fragmentChange(tab, previous, requested) {
  return tab.url === new URL(requested).href && tab.url.split("#")[0] === previous?.split("#")[0];
}

/** @typedef {(ReturnType<typeof transportTab> & { verified: boolean }) | "error_page" | undefined} NavigationResult */

/** @param {number} tabId @param {Navigation} step @param {chrome.tabs.Tab|undefined} initial */
async function loaded(tabId, step, initial) {
  const previousURL = initial?.url;
  let revision = 0;
  let settled = false;
  /** @type {PromiseWithResolvers<NavigationResult>} */
  const { promise, resolve } = Promise.withResolvers();
  /** @param {NavigationResult} value */
  function finish(value) {
    settled = true;
    resolve(value);
  }
  /** @type {PreviousDocument | undefined} */
  let previous;
  /** @param {number} commit */
  const active = (commit) => !settled && commit === revision;
  /** @param {chrome.tabs.Tab} tab @param {number} commit */
  const committed = (tab, commit) =>
    active(commit) && tab.pendingUrl === undefined && !tab.discarded && webURL(tab.url);
  /** @param {chrome.tabs.Tab} tab @param {number} commit */
  async function check(tab, commit) {
    if (!committed(tab, commit) || tab.frozen) {
      return;
    }
    const probe = await navigationDocument(tabId, true);
    if (!active(commit)) {
      return;
    }
    const current = await chrome.tabs.get(tabId).catch(() => undefined);
    // Refreezing after a successful injection does not replace the document.
    if (current && current.url === tab.url && committed(current, commit)) {
      const result = navigationVerdict(probe, current, { step, previousURL, previous });
      if (result !== undefined) {
        finish(result);
      }
    }
  }
  /** @param {number} id */
  function removed(id) {
    if (id === tabId) {
      finish(undefined);
    }
  }
  /** @param {number} _id @param {number} oldId */
  const replaced = (_id, oldId) => removed(oldId);
  /** @param {number} id @param {chrome.tabs.OnUpdatedInfo} info @param {chrome.tabs.Tab} tab */
  const updated = (id, info, tab) => {
    if (
      id === tabId &&
      (info.status !== undefined ||
        info.url !== undefined ||
        info.discarded !== undefined ||
        info.frozen === false)
    ) {
      // Even a same-URL commit supersedes an outstanding DOM probe.
      revision += 1;
      check(tab, revision).catch(() => undefined);
    }
  };
  // Unlike setTimeout, a browser timeout signal accepts delays beyond signed 32-bit.
  const deadline = AbortSignal.timeout(step.timeoutMs);
  const expire = () => finish(undefined);
  chrome.tabs.onRemoved.addListener(removed);
  chrome.tabs.onReplaced.addListener(replaced);
  deadline.addEventListener("abort", expire);
  try {
    if (initial) {
      previous = await Promise.race([
        previousDocument(tabId, initial),
        promise.then(() => undefined),
      ]);
      if (previous === undefined) {
        return "not_started";
      }
    }
    chrome.tabs.onUpdated.addListener(updated);
    if (step.type === "page_navigate") {
      await chrome.tabs.update(tabId, { url: step.url });
    }
    if (revision === 0) {
      // A new tab can commit before create resolves; a fragment may not reload.
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!tab) {
        return;
      }
      if (tab.url !== previousURL) {
        check(tab, 0).catch(() => undefined);
      }
    }
    return await promise;
  } finally {
    settled = true;
    deadline.removeEventListener("abort", expire);
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.tabs.onRemoved.removeListener(removed);
    chrome.tabs.onReplaced.removeListener(replaced);
  }
}

/** @param {number} tabId @param {Navigation} step @param {chrome.tabs.Tab} [initial] */
async function navigationResult(tabId, step, initial) {
  const tab = await loaded(tabId, step, initial);
  if (tab === "not_started") {
    return failure("action_failed", "The tab closed, changed or timed out before navigation.");
  }
  if (tab === "error_page") {
    return {
      ...failure(
        "action_failed",
        "The browser displayed an error page instead of the requested page.",
        true,
      ),
      tabId: String(tabId),
      verified: false,
    };
  }
  const result = tab
    ? { dispatched: true, ...tab }
    : failure(
        "unknown_outcome",
        "Could not confirm navigation before the tab closed, changed or timed out.",
      );
  return { ...result, tabId: String(tabId) };
}

/** @param {Navigation} step */
async function open(step) {
  let windowId;
  try {
    windowId = await openWindowId();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure(
      "action_failed",
      `Could not determine target window before opening tab: ${message}`,
      false,
    );
  }
  if (windowId === undefined) {
    return failure("target_not_found", "No normal browser window is available for a new tab.");
  }
  let tab;
  try {
    tab = await chrome.tabs.create({ active: false, windowId, url: step.url });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure("action_failed", `Could not open a new tab: ${message}`, false);
  }
  if (tab.id === undefined) {
    return failure("unknown_outcome", "Browser did not return the new tab ID.");
  }
  const tabId = tab.id;
  const [reply] = await Promise.all([navigationResult(tabId, step), rememberTab(tabId, windowId)]);
  if (!(await chrome.tabs.get(tabId).catch(() => undefined))) {
    forgetTab(tabId);
  }
  return reply;
}

/** @param {number} tabId @param {Exclude<Action,{type:"page_open"}>} step @param {chrome.tabs.Tab} tab */
async function run(tabId, step, tab) {
  if (step.type === "page_show" || step.type === "page_return") {
    return moveTab(tabId, step);
  }
  if (step.type === "page_close") {
    if (tab.active) {
      const detached = await inDedicatedWindow(tabId, tab.windowId);
      return failure(
        "focus_required",
        detached
          ? "Closing the selected tab changes selection. Use page_return to move it back to its original window first, or close_tab for that action."
          : "Closing the selected tab changes selection. Use close_tab for that action.",
      );
    }
    await chrome.tabs.remove(tabId);
    return { dispatched: true, verified: true };
  }
  if (step.type === "page_navigate") {
    return navigationResult(tabId, step, tab);
  }
  return inject(tab, tabId, step);
}

/** @param {Awaited<ReturnType<typeof evaluate>>} reply */
function formatEvalReply(reply) {
  if (reply.error !== undefined) {
    return failure(reply.error.code, reply.error.message);
  }
  if (
    record(reply.value) &&
    reply.value.ok === false &&
    typeof reply.value.code === "string" &&
    typeof reply.value.message === "string"
  ) {
    return failure(reply.value.code, reply.value.message, true);
  }
  if (!record(reply.value) || !Object.hasOwn(reply.value, "result")) {
    return failure("unknown_outcome", "The expression failed or did not return a JSON value.");
  }
  return { dispatched: true, result: reply.value.result };
}

/** @param {chrome.tabs.Tab} tab */
function transportTab(tab) {
  return { url: displayURL(tab), title: tab.title ?? "" };
}

/** @param {chrome.tabs.Tab} tab @param {PageStep | {type:"page_eval", expression:string}} step */
function preflightReply(tab, step) {
  if (tab.discarded || tab.frozen) {
    return failure(
      "target_changed",
      "This tab is discarded or frozen and cannot run page actions. Select or reload the tab in the browser, then re-run macuse_list.",
    );
  }
  if (tab.pendingUrl !== undefined) {
    return step.type === "page_wait"
      ? { matched: false, url: displayURL(tab), title: tab.title ?? "", tab: transportTab(tab) }
      : failure("target_changed", "The tab is navigating. Wait for the new page.");
  }
  if (!webURL(tab.url)) {
    return failure("permission_denied", "Page actions require an http or https page.");
  }
  if (step.type === "page_enter_code" && new URL(tab.url).origin !== step.origin) {
    return failure("target_changed", "The tab origin changed before code entry.");
  }
  if (restrictedGalleryURL(tab.url)) {
    return failure(
      "permission_denied",
      "Browser restricts extension scripting on Web Store or internal pages; use native macuse_observe/macuse_act on windowId.",
    );
  }
  return;
}

/** @param {unknown} step */
function stepTimeout(step) {
  return record(step) && typeof step.timeoutMs === "number" ? step.timeoutMs : undefined;
}

/** @param {unknown} frame @returns {string | undefined} */
function frameError(frame) {
  if (record(frame) && typeof frame.error === "string" && frame.error !== "") {
    return frame.error;
  }
  return;
}

/** @param {Record<string, unknown>} result @param {string} value */
function codeReply(result, value) {
  const { dispatched, verified, unmounted, error } = result;
  if (typeof dispatched === "boolean") {
    if (error === undefined && typeof verified === "boolean") {
      return { dispatched, verified, ...(unmounted === true ? { unmounted } : {}) };
    }
    if (
      record(error) &&
      typeof error.code === "string" &&
      typeof error.message === "string" &&
      !error.code.includes(value) &&
      !error.message.includes(value)
    ) {
      return { ...failure(error.code, error.message, dispatched), verified: false };
    }
  }
  return missingReply({ type: "page_enter_code" });
}

/** @param {chrome.tabs.Tab} tab @param {number} tabId @param {PageStep | {type:"page_eval", expression:string}} step */
async function inject(tab, tabId, step) {
  const blocked = preflightReply(tab, step);
  if (blocked !== undefined) {
    return blocked;
  }
  if (step.type === "page_eval") {
    return formatEvalReply(await evaluate(tabId, step.expression, stepTimeout(step)));
  }
  const meta = transportTab(tab);
  let request = step;
  if (step.type === "page_read" && typeof step.replyBytes === "number") {
    const extraBytes = new TextEncoder().encode(`,"tab":${JSON.stringify(meta)}`).byteLength;
    request = { ...step, replyBytes: Math.max(1, step.replyBytes - extraBytes) };
  }
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: runPage,
    args: [request],
  });
  const errorMessage = frameError(frame);
  if (errorMessage !== undefined) {
    return classifyActionError(errorMessage, step, tab.url, true);
  }
  if (!record(frame?.result)) {
    return missingReply(step);
  }
  if (step.type === "page_enter_code") {
    return codeReply(frame.result, step.value);
  }
  return isReadStep(step) ? { ...frame.result, tab: meta } : frame.result;
}

/** @param {unknown} step @param {unknown} [error] */
function missingReply(step, error) {
  let reason = "";
  if (!record(step) || step.type !== "page_enter_code") {
    const message = error instanceof Error ? error.message : error;
    if (typeof message === "string") {
      const detail = message.trim().split(/\r?\n/u, 1)[0]?.slice(0, 200) ?? "";
      if (detail !== "") {
        reason = ` ${detail}`;
      }
    }
  }
  return isReadStep(step)
    ? failure("action_failed", `Browser did not return a page result.${reason}`)
    : failure(
        "unknown_outcome",
        `Browser did not confirm the action. Inspect the tab before continuing.${reason}`,
      );
}

/** @param {unknown} error @param {Action} step @param {string | undefined} tabURL @param {boolean} scripting */
function classifyActionError(error, step, tabURL, scripting) {
  if (step.type === "page_enter_code") {
    // A rejected injection or frame error can include script arguments.
    return missingReply(step);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    scripting &&
    (restrictedGalleryURL(tabURL) ||
      /extensions gallery cannot be scripted|Cannot access a chrome|chrome-extension:\/\/|edge:\/\/|brave:\/\/|about:/iu.test(
        message,
      ))
  ) {
    return failure(
      "permission_denied",
      "Browser restricts extension scripting on Web Store or internal pages; use native macuse_observe/macuse_act on windowId.",
    );
  }
  if (
    /No tab with id|tab was closed/iu.test(message) ||
    (scripting &&
      /frame (?:with id \d+ )?was removed|No frame with id|Cannot find context|navigat|BFCache|back\/forward cache|context invalidated|document.*destroyed/iu.test(
        message,
      ))
  ) {
    return failure(
      "target_changed",
      scripting
        ? "The tab navigated before the page script finished. Wait or retry."
        : "The tab closed or changed before the action finished.",
    );
  }
  if (/Cannot access|permission|not allowed|Host permission/iu.test(message)) {
    return failure(
      "permission_denied",
      scripting ? "Check Macuse site access. Browser-protected pages cannot run scripts." : message,
    );
  }
  if (message !== "") {
    return failure(isReadStep(step) ? "action_failed" : "unknown_outcome", message);
  }
  return missingReply(step);
}

/** @param {Exclude<Action,{type:"page_open"}>} step @param {number} id */
async function dispatch(step, id) {
  const tabId = String(id);
  /** @type {chrome.tabs.Tab | undefined} */
  let tab;
  try {
    tab = await chrome.tabs.get(id).catch(() => undefined);
    if (!tab) {
      return { ...failure("target_not_found", "Tab not found. List browser tabs again."), tabId };
    }
    return { ...(await run(id, step, tab)), tabId };
  } catch (error) {
    const scripting =
      step.type !== "page_close" &&
      step.type !== "page_navigate" &&
      step.type !== "page_show" &&
      step.type !== "page_return";
    return { ...classifyActionError(error, step, tab?.url, scripting), tabId };
  }
}

/** @param {unknown} tabId */
function parseTabId(tabId) {
  const parsed = typeof tabId === "string" ? Number(tabId) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 && String(parsed) === tabId
    ? parsed
    : undefined;
}

/** @param {Record<string,unknown>} message */
async function respond({ step, tabId }) {
  const browser = currentBrowser();
  const isTabList = record(step) && step.type === "page_tabs";
  if (isTabList && typeof step.browser === "string" && step.browser !== browser) {
    return { browser, skipped: true };
  }
  let enabled;
  try {
    enabled = (await chrome.storage.local.get("enabled")).enabled;
  } catch {
    return failure("action_failed", "Could not read Macuse profile access setting.", false);
  }
  if (enabled === false) {
    return failure(
      "permission_denied",
      "Macuse is paused in this profile. Open the Macuse popup and turn on “Allow Macuse in this profile”.",
      false,
    );
  }
  if (isTabList) {
    return listTabs(step.capabilitiesOnly === true);
  }
  if (!isAction(step)) {
    return failure("invalid_argument", "Invalid browser step.");
  }
  const validTabId = "Supply a valid tab ID except when opening a new tab.";
  if (step.type === "page_open") {
    return tabId === undefined
      ? observeFocus(() => open(step), undefined)
      : failure("invalid_argument", validTabId);
  }
  const id = parseTabId(tabId);
  return id === undefined
    ? failure("invalid_argument", validTabId)
    : observeFocus(() => dispatch(step, id), id);
}

const chunkMaxAgeMs = 60_000;
const chunkMaxTotal = 256; // Matches lib/browser-wire.mjs.
const chunkMaxEntries = 8;
const chunkMaxChars = 64 * 1024 * 1024;
const reconnectDelaysMs = [0, 250, 1_000, 3_000];
const stableConnectionMs = 5_000;

/** @type {chrome.runtime.Port | undefined} */
let connection;
/** @type {Set<chrome.runtime.Port>} */
const popups = new Set();
/** @typedef {"connecting" | "connected" | "unavailable"} ConnectionStatus */
/** @type {ConnectionStatus} */
let connectionStatus = "connecting";
let retryAttempt = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let reconnectTimer;

/** @typedef {{status: ConnectionStatus}} PopupMessage */

/** @param {chrome.runtime.Port} port @param {PopupMessage} message */
function postPopup(port, message) {
  try {
    port.postMessage(message);
  } catch {
    popups.delete(port);
  }
}

/** @param {ConnectionStatus} status */
function updateConnection(status) {
  connectionStatus = status;
  for (const port of popups) {
    postPopup(port, { status });
  }
}

/** @typedef {{parts:(string|undefined)[], received:number, total:number, updatedAt:number, chars:number}} ChunkEntry */

/** @param {Map<string, ChunkEntry>} chunks @param {number} now */
function pruneChunks(chunks, now) {
  for (const [id, entry] of chunks) {
    if (now - entry.updatedAt > chunkMaxAgeMs) {
      chunks.delete(id);
    }
  }
}

/** @param {Map<string, ChunkEntry>} chunks */
function bufferedChars(chunks) {
  let total = 0;
  for (const entry of chunks.values()) {
    total += entry.chars;
  }
  return total;
}

/** @param {unknown} index @param {unknown} total @returns {{index:number, total:number} | undefined} */
function parseChunkBounds(index, total) {
  if (typeof index !== "number" || typeof total !== "number") {
    return;
  }
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total)) {
    return;
  }
  if (total <= 0 || total > chunkMaxTotal || index < 0 || index >= total) {
    return;
  }
  return { index, total };
}

/** @param {Record<string, unknown>} frame @returns {{id:string, index:number, total:number, slice:string} | undefined} */
function parseChunkFrame(frame) {
  const { __macuseChunk: id, index, total, slice } = frame;
  if (typeof id !== "string" || id === "" || typeof slice !== "string") {
    return;
  }
  const bounds = parseChunkBounds(index, total);
  if (bounds === undefined) {
    return;
  }
  return { id, index: bounds.index, total: bounds.total, slice };
}

/** @param {Map<string, ChunkEntry>} chunks @param {Record<string, unknown>} frame */
function consumeChunk(chunks, frame) {
  const parsed = parseChunkFrame(frame);
  if (parsed === undefined) {
    return;
  }
  const { id, index, total, slice } = parsed;
  const now = Date.now();
  let entry = chunks.get(id);
  if (entry === undefined) {
    if (chunks.size >= chunkMaxEntries) {
      return;
    }
    entry = { parts: Array.from({ length: total }), received: 0, total, updatedAt: now, chars: 0 };
    chunks.set(id, entry);
  } else if (entry.total !== total) {
    chunks.delete(id);
    return;
  }
  entry.updatedAt = now;
  if (entry.parts[index] === undefined) {
    if (bufferedChars(chunks) + slice.length > chunkMaxChars) {
      chunks.delete(id);
      return;
    }
    entry.parts[index] = slice;
    entry.chars += slice.length;
    entry.received += 1;
  }
  if (entry.received < entry.total) {
    return;
  }
  chunks.delete(id);
  try {
    return /** @type {unknown} */ (JSON.parse(entry.parts.join("")));
  } catch {
    return;
  }
}

/** @param {chrome.runtime.Port} port @param {Record<string, unknown>} payload */
function safePostNative(port, payload) {
  try {
    port.postMessage(payload);
  } catch {
    // Port closed or rejected the fallback error frame.
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== undefined) {
    return;
  }
  const delayMs = reconnectDelaysMs[Math.min(retryAttempt, reconnectDelaysMs.length - 1)] ?? 3_000;
  retryAttempt += 1;
  if (delayMs === 0) {
    connect(true);
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect(true);
  }, delayMs);
  if (typeof reconnectTimer === "object") {
    reconnectTimer.unref();
  }
}

function connect(reconnecting = false) {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (connection) {
    return;
  }
  if (connectionStatus !== "connecting") {
    updateConnection("connecting");
  }
  /** @type {chrome.runtime.Port} */
  let port;
  try {
    port = chrome.runtime.connectNative("com.fitchmultz.macuse");
  } catch {
    updateConnection("unavailable");
    // Avoid retrying synchronously on the same stack when connectNative throws immediately.
    retryAttempt = Math.max(retryAttempt, 1);
    scheduleReconnect();
    return;
  }
  connection = port;
  /** @type {Map<string, ChunkEntry>} */
  const chunks = new Map();
  let received = false;
  let connectedAt = 0;

  /** @param {Record<string, unknown>} message */
  function handleMessage(message) {
    if (typeof message.id !== "string") {
      return;
    }
    if (connectionStatus !== "connected") {
      updateConnection("connected");
    }
    if (!received) {
      received = true;
      connectedAt = Date.now();
    }
    if (message.id === "") {
      return;
    }
    void respond(message)
      .then((reply) => {
        if (connection === port) {
          port.postMessage({ ...reply, id: message.id });
        }
      })
      .catch((/** @type {unknown} */ error) => {
        if (connection === port) {
          safePostNative(port, { ...missingReply(message.step, error), id: message.id });
        }
      });
  }

  /** @param {unknown} message */
  function receive(message) {
    pruneChunks(chunks, Date.now());
    if (!record(message)) {
      return;
    }
    if (Object.hasOwn(message, "__macuseChunk")) {
      const assembled = consumeChunk(chunks, message);
      if (record(assembled)) {
        handleMessage(assembled);
      }
      return;
    }
    handleMessage(message);
  }
  port.onMessage.addListener(receive);
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError;
    chunks.clear();
    connection = undefined;
    if (received && Date.now() - connectedAt >= stableConnectionMs) {
      retryAttempt = 0;
    }
    // Reconnect after a working link drops (including handshake-only idle host exits),
    // not when setup failed before the first message.
    if (received || (!reconnecting && (!error || error.message === "Native host has exited."))) {
      updateConnection("connecting");
      scheduleReconnect();
    } else {
      updateConnection("unavailable");
    }
  });
}

chrome.tabs.onRemoved.addListener(forgetTab);
chrome.tabs.onReplaced.addListener((_id, oldId) => forgetTab(oldId));
chrome.runtime.onConnect.addListener((port) => {
  port.onDisconnect.addListener(() => popups.delete(port));
  connect();
  popups.add(port);
  postPopup(port, { status: connectionStatus });
});
chrome.runtime.onStartup.addListener(() => connect());
if (typeof chrome.runtime.onInstalled === "object") {
  chrome.runtime.onInstalled.addListener(() => connect());
}
connect();
