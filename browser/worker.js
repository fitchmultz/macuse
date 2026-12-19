import { evaluate } from "./evaluate.js";
import { runPage } from "./page.js";

/** @typedef {Parameters<typeof runPage>[0]} PageStep */
/** @typedef {{type:"page_open",url:string,timeoutMs:number} | {type:"page_navigate",url:string,timeoutMs:number}} Navigation */
/** @typedef {PageStep | Navigation | {type:"page_close"} | {type:"page_eval",expression:string}} Action */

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
  if (!record(step)) {
    return false;
  }
  switch (step.type) {
    case "page_open":
    case "page_navigate":
      return webURL(step.url) && typeof step.timeoutMs === "number" && step.timeoutMs > 0;
    case "page_eval":
      return typeof step.expression === "string" && step.expression.trim() !== "";
    case "page_read":
    case "page_wait":
    case "page_click":
    case "page_fill":
    case "page_check":
    case "page_select":
    case "page_close":
      return true;
    default:
      return false;
  }
}

/** @param {string} code @param {string} message */
function failure(code, message) {
  return { error: { code, message }, dispatched: code === "unknown_outcome" };
}

function currentBrowser() {
  return "brave" in navigator ? "Brave" : "Chrome";
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return {
    browser: currentBrowser(),
    tabs: tabs.flatMap((tab) =>
      tab.id === undefined || tab.id === chrome.tabs.TAB_ID_NONE
        ? []
        : [
            {
              tabId: String(tab.id),
              title: tab.title ?? "",
              url: tab.url ?? tab.pendingUrl ?? "",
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

async function sample() {
  const [windows, selected] = await Promise.allSettled([
    chrome.windows.getAll(),
    chrome.tabs.query({ active: true }),
  ]);
  return {
    focused:
      windows.status === "fulfilled"
        ? (windows.value.find((window) => window.focused)?.id ?? chrome.windows.WINDOW_ID_NONE)
        : undefined,
    selected:
      selected.status === "fulfilled"
        ? selected.value
            .map((tab) => `${String(tab.windowId)}:${String(tab.id)}`)
            .sort()
            .join(",")
        : undefined,
  };
}

/** @param {number|string|undefined} before @param {number|string|undefined} after */
function changed(before, after) {
  return before === undefined || after === undefined ? null : before !== after;
}

// Observe transient switches too: a popup can steal focus and close before the second sample.
/** @param {() => Promise<object>} act */
async function observeFocus(act) {
  const events = { activated: false, focused: false };
  const onTab = () => {
    events.activated = true;
  };
  const onWindow = () => {
    events.focused = true;
  };
  chrome.tabs.onActivated.addListener(onTab);
  chrome.windows.onFocusChanged.addListener(onWindow);
  try {
    const before = await sample();
    const reply = await act();
    const after = await sample();
    return {
      ...reply,
      browserTabChanged: events.activated || changed(before.selected, after.selected),
      browserFocusChanged: events.focused || changed(before.focused, after.focused),
    };
  } finally {
    chrome.tabs.onActivated.removeListener(onTab);
    chrome.windows.onFocusChanged.removeListener(onWindow);
  }
}

/** @param {number} tabId @param {Navigation} step @param {string|undefined} previousURL */
async function loaded(tabId, step, previousURL) {
  const sameURL = previousURL === new URL(step.url).href;
  /** @type {PromiseWithResolvers<chrome.tabs.Tab | undefined>} */
  const { promise, resolve } = Promise.withResolvers();
  /** @param {chrome.tabs.Tab} tab */
  function check(tab) {
    if (
      tab.id === tabId &&
      tab.status === "complete" &&
      tab.pendingUrl === undefined &&
      (sameURL || tab.url !== previousURL) &&
      webURL(tab.url)
    ) {
      resolve(tab);
    }
  }
  /** @param {number} id */
  function removed(id) {
    if (id === tabId) {
      resolve(undefined);
    }
  }
  /** @param {number} _id @param {number} oldId */
  const replaced = (_id, oldId) => removed(oldId);
  /** @param {number} _id @param {chrome.tabs.OnUpdatedInfo} info @param {chrome.tabs.Tab} tab */
  const updated = (_id, info, tab) => {
    if (!sameURL || info.status === "complete") {
      check(tab);
    }
  };
  chrome.tabs.onUpdated.addListener(updated);
  chrome.tabs.onRemoved.addListener(removed);
  chrome.tabs.onReplaced.addListener(replaced);
  const timer = setTimeout(() => resolve(undefined), step.timeoutMs);
  try {
    if (step.type === "page_navigate") {
      // Subscribe before dispatch. A snapshot of a same-URL reload can still be the old page.
      await chrome.tabs.update(tabId, { url: step.url });
    }
    if (!sameURL) {
      // A new tab can finish before create resolves; a fragment change may not reload.
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!tab) {
        return;
      }
      check(tab);
    }
    return await promise;
  } finally {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.tabs.onRemoved.removeListener(removed);
    chrome.tabs.onReplaced.removeListener(replaced);
  }
}

/** @param {number} tabId @param {Navigation} step @param {string} [previousURL] */
async function navigationResult(tabId, step, previousURL) {
  const tab = await loaded(tabId, step, previousURL);
  const result = tab
    ? { dispatched: true, verified: true, url: tab.url, title: tab.title ?? "" }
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
    return navigationResult(tabId, step, tab.url);
  }
  return inject(tab, tabId, step);
}

/** @param {number} tabId @param {string} expression */
async function evaluationResult(tabId, expression) {
  const reply = await evaluate(tabId, expression);
  if (reply.error !== undefined) {
    return failure(reply.error.code, reply.error.message);
  }
  if (!record(reply.value) || !Object.hasOwn(reply.value, "result")) {
    return failure("unknown_outcome", "The expression failed or did not return a JSON value.");
  }
  return { dispatched: true, result: reply.value.result };
}

/** @param {chrome.tabs.Tab} tab @param {number} tabId @param {PageStep | {type:"page_eval", expression:string}} step */
async function inject(tab, tabId, step) {
  if (tab.discarded || tab.frozen) {
    return failure(
      "target_changed",
      "This tab is discarded or frozen and cannot run page actions.",
    );
  }
  if (tab.pendingUrl !== undefined) {
    return step.type === "page_wait"
      ? { matched: false }
      : failure("target_changed", "The tab is navigating. Wait for the new page.");
  }
  if (!webURL(tab.url)) {
    return failure("permission_denied", "Page actions require an http or https page.");
  }
  if (step.type === "page_eval") {
    return evaluationResult(tabId, step.expression);
  }
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: runPage,
    args: [step],
  });
  if (!record(frame?.result)) {
    return missingReply(step);
  }
  return frame.result;
}

/** @param {unknown} step */
function missingReply(step) {
  return record(step) &&
    (step.type === "page_tabs" || step.type === "page_read" || step.type === "page_wait")
    ? failure("action_failed", "Browser did not return a page result.")
    : failure(
        "unknown_outcome",
        "Browser did not confirm the action. Inspect the tab before continuing.",
      );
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
  try {
    return step.type === "page_open" ? await open(step) : { ...(await run(id, step)), tabId };
  } catch (error) {
    const reply =
      error instanceof Error && /Cannot access|permission|not allowed/iu.test(error.message)
        ? failure(
            "permission_denied",
            "Check Macuse site access. Browser-protected pages cannot run scripts.",
          )
        : missingReply(step);
    return { ...reply, tabId };
  }
}

/** @param {Record<string,unknown>} message */
async function respond({ step, tabId }) {
  const browser = currentBrowser();
  if (
    record(step) &&
    step.type === "page_tabs" &&
    typeof step.browser === "string" &&
    step.browser !== browser
  ) {
    return { browser, skipped: true };
  }
  if ((await chrome.storage.local.get("enabled")).enabled === false) {
    return failure(
      "permission_denied",
      "Macuse is paused in this profile. Open the Macuse popup and turn on “Allow Macuse in this profile”.",
    );
  }
  if (record(step) && step.type === "page_tabs") {
    return listTabs();
  }
  if (!isAction(step)) {
    return failure("invalid_argument", "Invalid browser step.");
  }
  return observeFocus(() => dispatch(step, tabId));
}

/** @type {chrome.runtime.Port | undefined} */
let connection;
/** @type {Set<chrome.runtime.Port>} */
const popups = new Set();
let connected = false;

/** @param {boolean} ready */
function updateConnection(ready) {
  connected = ready;
  for (const port of popups) {
    port.postMessage(ready);
  }
}

function connect(reconnecting = false) {
  if (connection) {
    return;
  }
  const port = chrome.runtime.connectNative("com.fitchmultz.macuse");
  connection = port;
  let received = false;
  /** @param {unknown} message */
  function receive(message) {
    if (!record(message) || typeof message.id !== "string") {
      return;
    }
    if (!connected) {
      updateConnection(true);
    }
    if (message.id === "") {
      return;
    }
    received = true;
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
  port.onMessage.addListener(receive);
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError;
    connection = undefined;
    updateConnection(false);
    // Reconnect after a working link drops, not when setup failed before the first message.
    if (received || (!reconnecting && (!error || error.message === "Native host has exited."))) {
      connect(true);
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  popups.add(port);
  port.onDisconnect.addListener(() => popups.delete(port));
  connect();
  port.postMessage(connected);
});
chrome.runtime.onStartup.addListener(connect);
connect();
