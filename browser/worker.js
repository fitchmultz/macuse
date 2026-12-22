import { evaluate } from "./evaluate.js";
import { runPage } from "./page.js";

/** @typedef {Parameters<typeof runPage>[0]} PageStep */
/** @typedef {{type:"page_open",url:string,timeoutMs:number} | {type:"page_navigate",url:string,timeoutMs:number}} Navigation */
/** @typedef {PageStep | Navigation | {type:"page_close"} | {type:"page_eval",expression:string}} Action */

/** @type {Action["type"][]} */
const actionTypes = [
  "page_open",
  "page_navigate",
  "page_close",
  "page_read",
  "page_click",
  "page_fill",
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

// The host validates the action schema. Check the routing envelope and script sources here.
/** @param {unknown} step @returns {step is Action} */
function isAction(step) {
  if (!record(step) || !actionTypes.some((type) => type === step.type)) {
    return false;
  }
  switch (step.type) {
    case "page_open":
    case "page_navigate":
      return webURL(step.url) && typeof step.timeoutMs === "number" && step.timeoutMs > 0;
    case "page_eval":
      return typeof step.expression === "string" && step.expression.trim() !== "";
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
  return (
    typeof url === "string" &&
    /^https:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)(?:\/|$)/iu.test(
      url,
    )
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

/** @param {number | undefined} tabId */
async function sample(tabId) {
  const [windows, selected, tab] = await Promise.allSettled([
    chrome.windows.getAll(),
    chrome.tabs.query({ active: true }),
    tabId === undefined ? Promise.resolve(undefined) : chrome.tabs.get(tabId),
  ]);
  const activeTabIds =
    selected.status === "fulfilled"
      ? new Set(selected.value.map((entry) => entry.id).filter((id) => id !== undefined))
      : undefined;
  const focusedWindowId =
    windows.status === "fulfilled"
      ? (windows.value.find((window) => window.focused)?.id ?? chrome.windows.WINDOW_ID_NONE)
      : undefined;
  const windowId = tab.status === "fulfilled" ? tab.value?.windowId : undefined;
  const windowIds =
    windows.status === "fulfilled" ? new Set(windows.value.map((entry) => entry.id)) : undefined;
  return { focusedWindowId, activeTabIds, windowId, windowIds };
}

/** @typedef {Awaited<ReturnType<typeof sample>>} FocusSample */
/** @typedef {{activatedTabs:Set<number>, childTabs:Set<number>, focusedWindows:Set<number>}} FocusEvents */

/** @param {FocusSample} before @param {FocusSample} after @param {Set<number>} focusedWindows */
function focusedAway(before, after, focusedWindows) {
  const elsewhere = (/** @type {number} */ id) =>
    id !== chrome.windows.WINDOW_ID_NONE && id !== before.windowId && id !== before.focusedWindowId;
  return (
    [...focusedWindows].some(elsewhere) ||
    (after.focusedWindowId !== undefined && elsewhere(after.focusedWindowId))
  );
}

/** @param {FocusSample} before @param {FocusSample} after @param {number | undefined} targetTabId @param {FocusEvents} events */
function tabFocusChanged(before, after, targetTabId, events) {
  if (targetTabId === undefined) {
    return false;
  }
  const activated = (/** @type {number} */ id) =>
    events.activatedTabs.has(id) ||
    (before.activeTabIds !== undefined && after.activeTabIds?.has(id) === true);
  if ([...events.childTabs].some(activated)) {
    return true;
  }
  if (before.activeTabIds?.has(targetTabId) === true) {
    if (focusedAway(before, after, events.focusedWindows)) {
      return true;
    }
    return after.activeTabIds === undefined ? null : !after.activeTabIds.has(targetTabId);
  }
  if (activated(targetTabId)) {
    return true;
  }
  if (before.activeTabIds === undefined || after.activeTabIds === undefined) {
    return null;
  }
  return false;
}

/** @param {FocusSample} before @param {FocusSample} after @param {number | undefined} targetWindowId @param {Set<number>} focusedWindows */
function windowFocusChanged(before, after, targetWindowId, focusedWindows) {
  if (targetWindowId === undefined) {
    return false;
  }
  if (before.focusedWindowId === undefined || after.focusedWindowId === undefined) {
    return focusedWindows.has(targetWindowId) ? true : null;
  }
  return [...focusedWindows, after.focusedWindowId].some(
    (id) =>
      id !== chrome.windows.WINDOW_ID_NONE &&
      id !== before.focusedWindowId &&
      (id === targetWindowId || before.windowIds?.has(id) === false),
  );
}

// Observe transient switches affecting only the target tab/window so unrelated user navigation
// never produces false browserTabChanged or browserFocusChanged reports.
/** @param {() => Promise<Record<string, unknown>>} act @param {number | undefined} knownTabId */
async function observeFocus(act, knownTabId) {
  /** @type {Set<number>} */
  const activatedTabs = new Set();
  /** @type {Set<number>} */
  const childTabs = new Set();
  /** @type {Set<number>} */
  const focusedWindows = new Set();
  /** @param {chrome.tabs.OnActivatedInfo} info */
  const onTab = (info) => {
    activatedTabs.add(info.tabId);
  };
  /** @param {chrome.tabs.Tab} tab */
  const onCreated = (tab) => {
    if (tab.id !== undefined && knownTabId !== undefined && tab.openerTabId === knownTabId) {
      childTabs.add(tab.id);
      if (tab.active) {
        activatedTabs.add(tab.id);
      }
    }
  };
  /** @param {number} windowId */
  const onWindow = (windowId) => {
    if (windowId !== chrome.windows.WINDOW_ID_NONE) {
      focusedWindows.add(windowId);
    }
  };
  chrome.tabs.onActivated.addListener(onTab);
  chrome.tabs.onCreated.addListener(onCreated);
  chrome.windows.onFocusChanged.addListener(onWindow);
  try {
    const before = await sample(knownTabId);
    const reply = await act();
    const replyTabId = typeof reply.tabId === "string" ? Number(reply.tabId) : NaN;
    const targetTabId =
      knownTabId ?? (Number.isSafeInteger(replyTabId) && replyTabId >= 0 ? replyTabId : undefined);
    const after = await sample(targetTabId);
    const targetWindowId = before.windowId ?? after.windowId;
    return {
      ...reply,
      browserTabChanged: tabFocusChanged(before, after, targetTabId, {
        activatedTabs,
        childTabs,
        focusedWindows,
      }),
      browserFocusChanged: windowFocusChanged(before, after, targetWindowId, focusedWindows),
    };
  } finally {
    chrome.tabs.onActivated.removeListener(onTab);
    chrome.tabs.onCreated.removeListener(onCreated);
    chrome.windows.onFocusChanged.removeListener(onWindow);
  }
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
    classifyScriptError(new Error(message), step, undefined).error.code === "permission_denied";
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
  chrome.tabs.onRemoved.addListener(removed);
  chrome.tabs.onReplaced.addListener(replaced);
  const timer = setTimeout(() => finish(undefined), step.timeoutMs);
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
    clearTimeout(timer);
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
  const window = await chrome.windows
    .getLastFocused({ windowTypes: ["normal"] })
    .catch(() => undefined);
  if (window?.id === undefined) {
    return failure("target_not_found", "No normal browser window is open.");
  }
  const tab = await chrome.tabs.create({ active: false, windowId: window.id, url: step.url });
  if (tab.id === undefined) {
    return failure("unknown_outcome", "Browser did not return the new tab ID.");
  }
  return navigationResult(tab.id, step);
}

/** @param {number} tabId @param {Exclude<Action,{type:"page_open"}>} step */
async function run(tabId, step) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    return failure("target_not_found", "Tab not found. List browser tabs again.");
  }
  if (step.type === "page_close") {
    if (tab.active) {
      return failure(
        "focus_required",
        "Closing the selected tab changes selection. Use close_tab for that action.",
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
      "This tab is discarded or frozen and cannot run page actions.",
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
    return classifyScriptError(new Error(errorMessage), step, tab.url);
  }
  if (!record(frame?.result)) {
    return missingReply(step);
  }
  if (step.type === "page_read" || step.type === "page_wait") {
    return { ...frame.result, tab: meta };
  }
  return frame.result;
}

/** @param {unknown} step */
function missingReply(step) {
  return isReadStep(step)
    ? failure("action_failed", "Browser did not return a page result.")
    : failure(
        "unknown_outcome",
        "Browser did not confirm the action. Inspect the tab before continuing.",
      );
}

/** @param {unknown} error @param {Action} step @param {string | undefined} tabURL */
function classifyScriptError(error, step, tabURL) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    restrictedGalleryURL(tabURL) ||
    /extensions gallery cannot be scripted|Cannot access a chrome|chrome-extension:\/\/|edge:\/\/|brave:\/\/|about:/iu.test(
      message,
    )
  ) {
    return failure(
      "permission_denied",
      "Browser restricts extension scripting on Web Store or internal pages; use native macuse_observe/macuse_act on windowId.",
    );
  }
  if (
    /frame (?:with id \d+ )?was removed|No tab with id|No frame with id|Cannot find context|tab was closed|navigat|BFCache|back\/forward cache|context invalidated|document.*destroyed/iu.test(
      message,
    )
  ) {
    return failure(
      "target_changed",
      "The tab navigated before the page script finished. Wait or retry.",
    );
  }
  if (/Cannot access|permission|not allowed|Host permission/iu.test(message)) {
    return failure(
      "permission_denied",
      "Check Macuse site access. Browser-protected pages cannot run scripts.",
    );
  }
  if (message !== "") {
    return failure(isReadStep(step) ? "action_failed" : "unknown_outcome", message);
  }
  return missingReply(step);
}

/** @param {Action} step @param {unknown} tabId */
async function dispatch(step, tabId) {
  const id = typeof tabId === "string" ? Number(tabId) : NaN;
  if (
    step.type === "page_open"
      ? tabId !== undefined
      : !Number.isSafeInteger(id) || id < 0 || String(id) !== tabId
  ) {
    return failure("invalid_argument", "Supply a valid tab ID except when opening a new tab.");
  }
  /** @type {string | undefined} */
  let tabURL;
  try {
    if (step.type === "page_open") {
      return await open(step);
    }
    const existing = await chrome.tabs.get(id).catch(() => undefined);
    tabURL = existing?.url;
    return { ...(await run(id, step)), tabId };
  } catch (error) {
    return { ...classifyScriptError(error, step, tabURL), tabId };
  }
}

/** @param {unknown} tabId */
function parseTabId(tabId) {
  const parsed = typeof tabId === "string" ? Number(tabId) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** @param {Record<string,unknown>} message */
async function respond({ step, tabId }) {
  const browser = currentBrowser();
  const isTabList = record(step) && step.type === "page_tabs";
  if (isTabList && typeof step.browser === "string" && step.browser !== browser) {
    return { browser, skipped: true };
  }
  if ((await chrome.storage.local.get("enabled")).enabled === false) {
    return failure(
      "permission_denied",
      "Macuse is paused in this profile. Open the Macuse popup and turn on “Allow Macuse in this profile”.",
    );
  }
  if (isTabList) {
    return listTabs(step.capabilitiesOnly === true);
  }
  if (!isAction(step)) {
    return failure("invalid_argument", "Invalid browser step.");
  }
  const knownTabId = step.type === "page_open" ? undefined : parseTabId(tabId);
  return observeFocus(() => dispatch(step, tabId), knownTabId);
}

const chunkMaxAgeMs = 60_000;
const chunkMaxTotal = 256;
const reconnectDelaysMs = [0, 250, 1_000, 3_000];
const stableConnectionMs = 5_000;

/** @type {chrome.runtime.Port | undefined} */
let connection;
/** @type {Set<chrome.runtime.Port>} */
const popups = new Set();
let connected = false;
let retryAttempt = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let reconnectTimer;

/** @param {boolean} ready */
function updateConnection(ready) {
  connected = ready;
  for (const port of popups) {
    port.postMessage(ready);
  }
}

/** @param {Map<string, {parts:(string|undefined)[], received:number, total:number, updatedAt:number}>} chunks @param {number} now */
function pruneChunks(chunks, now) {
  for (const [id, entry] of chunks) {
    if (now - entry.updatedAt > chunkMaxAgeMs) {
      chunks.delete(id);
    }
  }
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

/** @param {Map<string, {parts:(string|undefined)[], received:number, total:number, updatedAt:number}>} chunks @param {Record<string, unknown>} frame */
function consumeChunk(chunks, frame) {
  const parsed = parseChunkFrame(frame);
  if (parsed === undefined) {
    return;
  }
  const { id, index, total, slice } = parsed;
  const now = Date.now();
  pruneChunks(chunks, now);
  let entry = chunks.get(id);
  if (entry === undefined) {
    entry = { parts: Array.from({ length: total }), received: 0, total, updatedAt: now };
    chunks.set(id, entry);
  } else if (entry.total !== total) {
    chunks.delete(id);
    return;
  }
  entry.updatedAt = now;
  if (entry.parts[index] === undefined) {
    entry.parts[index] = slice;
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
  const port = chrome.runtime.connectNative("com.fitchmultz.macuse");
  connection = port;
  /** @type {Map<string, {parts:(string|undefined)[], received:number, total:number, updatedAt:number}>} */
  const chunks = new Map();
  let received = false;
  let connectedAt = 0;

  /** @param {Record<string, unknown>} message */
  function handleMessage(message) {
    if (typeof message.id !== "string") {
      return;
    }
    if (!connected) {
      updateConnection(true);
    }
    if (!received) {
      received = true;
      connectedAt = Date.now();
    }
    if (message.id === "") {
      return;
    }
    retryAttempt = 0;
    void respond(message)
      .then((reply) => {
        if (connection === port) {
          port.postMessage({ ...reply, id: message.id });
        }
      })
      .catch(() => {
        if (connection === port) {
          port.postMessage({ ...missingReply(message.step), id: message.id });
        }
      });
  }

  /** @param {unknown} message */
  function receive(message) {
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
    updateConnection(false);
    if (received && Date.now() - connectedAt >= stableConnectionMs) {
      retryAttempt = 0;
    }
    // Reconnect after a working link drops (including handshake-only idle host exits),
    // not when setup failed before the first message.
    if (received || (!reconnecting && (!error || error.message === "Native host has exited."))) {
      scheduleReconnect();
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  popups.add(port);
  port.onDisconnect.addListener(() => popups.delete(port));
  connect();
  port.postMessage(connected);
});
chrome.runtime.onStartup.addListener(() => connect());
if (typeof chrome.runtime.onInstalled === "object") {
  chrome.runtime.onInstalled.addListener(() => connect());
}
connect();
