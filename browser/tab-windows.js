/** @typedef {{left:number,top:number,width:number,height:number}} Bounds */
/** @typedef {{type:"page_show",bounds?:Bounds} | {type:"page_return"}} WindowStep */
/** @typedef {{windowId:number, shown?:{windowId:number,index:number}}} Home */

// Tab and window IDs, like storage.session, are scoped to this browser session.
// Save no page data. Only page_open establishes ownership; never follow a replacement.
/** @param {number} tabId */
const key = (tabId) => `tab:${tabId}`;

// Native host connections can have independent callers moving the same tab.
/** @type {Set<number>} */
const moving = new Set();
const closedWhileMoving = "The tab closed or changed while moving.";

/** @param {number} tabId */
export function forgetTab(tabId) {
  // A tab can close while windows.create or tabs.move is still resolving.
  moving.delete(tabId);
  void chrome.storage.session.remove(key(tabId)).catch(() => undefined);
}

/** @param {number} tabId @param {number} windowId */
export function rememberTab(tabId, windowId) {
  // Storage failure must not turn a successful page_open into a failed navigation.
  return chrome.storage.session.set({ [key(tabId)]: { windowId } }).catch(() => undefined);
}

/** @param {unknown} value */
function nonnegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} home @returns {home is Home} */
function isHome(home) {
  if (typeof home !== "object" || home === null) {
    return false;
  }
  return (
    "windowId" in home &&
    Object.hasOwn(home, "windowId") &&
    nonnegativeInteger(home.windowId) &&
    (!("shown" in home) ||
      (Object.hasOwn(home, "shown") &&
        isShown(home.shown) &&
        home.shown.windowId !== home.windowId))
  );
}

/** @param {unknown} shown @returns {shown is NonNullable<Home["shown"]>} */
function isShown(shown) {
  return (
    typeof shown === "object" &&
    shown !== null &&
    "windowId" in shown &&
    "index" in shown &&
    Object.hasOwn(shown, "windowId") &&
    Object.hasOwn(shown, "index") &&
    nonnegativeInteger(shown.windowId) &&
    nonnegativeInteger(shown.index)
  );
}

/** @param {string} message @param {string} [code] */
function blocked(message, code = "target_changed") {
  return { dispatched: false, error: { code, message } };
}

/** @param {string} [message] */
function uncertain(
  message = "Could not confirm the tab move. List browser tabs before continuing.",
) {
  return {
    dispatched: true,
    verified: false,
    error: { code: "unknown_outcome", message },
  };
}

/** @param {number} tabId @param {Home} home */
async function saveHome(tabId, home) {
  try {
    await chrome.storage.session.set({ [key(tabId)]: home });
    return true;
  } catch {
    return false;
  }
}

/** @param {number} windowId */
function tabsIn(windowId) {
  return chrome.tabs.query({ windowId });
}

/** @param {unknown} error @returns {boolean} */
function isMissingWindow(error) {
  return error instanceof Error && /No window with id/iu.test(error.message);
}

/** @param {chrome.tabs.Tab[]} tabs @param {number} tabId */
function dedicated(tabs, tabId) {
  return tabs.length === 1 && tabs[0]?.id === tabId && tabs[0].active;
}

/** @param {chrome.tabs.Tab[]} tabs */
function selection(tabs) {
  return tabs.find((item) => item.active)?.id;
}

/** @param {number} tabId */
async function homeFor(tabId) {
  const name = key(tabId);
  const home = (await chrome.storage.session.get(name))[name];
  return isHome(home) ? home : undefined;
}

export async function openWindowId() {
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"], populate: true });
  const tabs = window.tabs ?? [];
  const tabId = tabs[0]?.id;
  if (window.id === undefined || tabId === undefined || !dedicated(tabs, tabId)) {
    return window.id;
  }
  // Native focus can make a page_show window last-focused. Keep it single-tab for page_return.
  const home = await homeFor(tabId);
  if (home?.shown?.windowId !== window.id) {
    return window.id;
  }
  // If the original window closed, there is no return path left to preserve.
  const original = await tabsIn(home.windowId).catch((/** @type {unknown} */ error) => {
    if (isMissingWindow(error)) {
      return [];
    }
    throw error;
  });
  return original.length > 0 ? home.windowId : window.id;
}

/** @param {number} tabId @param {Home} home @param {Bounds | undefined} bounds */
async function show(tabId, home, bounds) {
  const tabs = await tabsIn(home.windowId);
  const tab = tabs.find((item) => item.id === tabId);
  if (!tab) {
    return blocked("The tab left its original window.");
  }
  if (tab.active) {
    return blocked("Cannot detach the selected tab.", "focus_required");
  }
  const selected = selection(tabs);
  if (selected === undefined) {
    return blocked("Could not identify the selected tab in the original window.");
  }
  return detach(tabId, tab, selected, bounds);
}

/** @param {number} tabId @param {chrome.tabs.Tab} tab @param {number} selected */
async function rollbackDetach(tabId, tab, selected) {
  const unconfirmed =
    "Moved the tab, but could not save its return window or confirm rollback. List browser tabs before continuing.";
  if (!moving.has(tabId)) {
    return uncertain(unconfirmed);
  }
  try {
    await chrome.tabs.move(tabId, { windowId: tab.windowId, index: tab.index });
    const restored = await tabsIn(tab.windowId);
    if (
      moving.has(tabId) &&
      restored.some((item) => item.id === tabId && !item.active) &&
      selection(restored) === selected
    ) {
      return {
        dispatched: true,
        verified: false,
        error: {
          code: "action_failed",
          message:
            "Could not save the dedicated window state. Returned the tab to its original window.",
        },
      };
    }
  } catch {
    // Fall through to unknown_outcome because the rollback could not be confirmed.
  }
  return uncertain(unconfirmed);
}

/** @param {number} tabId @param {number} windowId */
export async function inDedicatedWindow(tabId, windowId) {
  try {
    const home = await homeFor(tabId);
    if (home?.shown?.windowId !== windowId) {
      return false;
    }
    return dedicated(await tabsIn(windowId), tabId);
  } catch {
    return false;
  }
}

/** @param {number} tabId @param {chrome.tabs.Tab} tab @param {number} selected @param {Bounds | undefined} bounds */
async function detach(tabId, tab, selected, bounds) {
  if (!moving.has(tabId)) {
    return blocked(closedWhileMoving);
  }
  try {
    const created = await chrome.windows.create({ ...bounds, tabId, focused: false });
    const windowId = created?.id;
    if (windowId === undefined || windowId === tab.windowId || !moving.has(tabId)) {
      return uncertain();
    }
    const saved = await saveHome(tabId, {
      windowId: tab.windowId,
      shown: { windowId, index: tab.index },
    });
    if (!saved) {
      return await rollbackDetach(tabId, tab, selected);
    }
    const [original, shown] = await Promise.all([tabsIn(tab.windowId), tabsIn(windowId)]);
    if (!dedicated(shown, tabId) || selection(original) !== selected) {
      return uncertain();
    }
    return { browserWindowId: windowId, verified: true, dispatched: true };
  } catch {
    return uncertain();
  }
}

/** @param {number} tabId @param {Home} home */
async function putBack(tabId, home) {
  const { windowId, shown } = home;
  if (!shown) {
    return blocked("Use page_show before returning this tab.");
  }
  const current = await chrome.tabs.get(tabId);
  if (!moving.has(tabId)) {
    return blocked(closedWhileMoving);
  }
  if (current.windowId === windowId) {
    await saveHome(tabId, { windowId });
    return { browserWindowId: windowId, verified: true, dispatched: false };
  }
  if (current.windowId !== shown.windowId) {
    return blocked("The tab left its dedicated window.");
  }
  const [destination, source] = await Promise.all([
    tabsIn(windowId).catch((/** @type {unknown} */ error) => {
      if (isMissingWindow(error)) {
        return [];
      }
      throw error;
    }),
    tabsIn(shown.windowId),
  ]);
  if (!moving.has(tabId)) {
    return blocked(closedWhileMoving);
  }
  if (destination.length === 0) {
    await saveHome(tabId, { windowId: shown.windowId });
    return blocked(
      "The original window closed. The tab remains in its dedicated window.",
      "target_not_found",
    );
  }
  if (!dedicated(source, tabId)) {
    return blocked("The dedicated window or its tabs changed.");
  }
  // Respect the current selection, even if the user changed it while the tab was away.
  const selected = selection(destination);
  if (selected === undefined) {
    return blocked("The original window or its selected tab is no longer available.");
  }
  try {
    // Chromium inserts cross-window moves with ADD_NONE. Never activate a tab to undo a switch.
    await chrome.tabs.move(tabId, { windowId, index: shown.index });
    const tabs = await tabsIn(windowId);
    if (
      !moving.has(tabId) ||
      !tabs.some((item) => item.id === tabId && !item.active) ||
      selection(tabs) !== selected
    ) {
      return uncertain();
    }
    await rememberTab(tabId, windowId);
    return { browserWindowId: windowId, verified: true, dispatched: true };
  } catch {
    return uncertain();
  }
}

/** @param {number} tabId @param {WindowStep} step */
export async function moveTab(tabId, step) {
  if (moving.has(tabId)) {
    return blocked("The tab is already moving.");
  }
  moving.add(tabId);
  try {
    const home = await homeFor(tabId);
    if (!home) {
      return blocked("Use a tab opened by page_open in this browser session.");
    }
    if (step.type === "page_return") {
      return await putBack(tabId, home);
    }
    if (home.shown) {
      const current = await chrome.tabs.get(tabId);
      if (!moving.has(tabId)) {
        return blocked(closedWhileMoving);
      }
      if (current.windowId === home.shown.windowId) {
        return blocked("The tab already has a dedicated window.");
      }
      if (current.windowId !== home.windowId) {
        return blocked("The tab left its original window.");
      }
      await saveHome(tabId, { windowId: home.windowId });
      if (!moving.has(tabId)) {
        return blocked(closedWhileMoving);
      }
      return await show(tabId, { windowId: home.windowId }, step.bounds);
    }
    return await show(tabId, home, step.bounds);
  } catch (error) {
    const detail = error instanceof Error && error.message !== "" ? ` ${error.message}` : "";
    return blocked(`Could not verify the original tab and window.${detail}`);
  } finally {
    moving.delete(tabId);
  }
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
/** @typedef {{activatedTabs:Map<number, number | undefined>, childTabs:Set<number> | undefined, focusedWindows:Set<number>}} FocusEvents */

/** @param {FocusSample} before @param {FocusSample} after @param {Set<number>} focusedWindows */
function focusedAway(before, after, focusedWindows) {
  if (
    before.windowId === undefined ||
    before.focusedWindowId === undefined ||
    before.focusedWindowId !== before.windowId
  ) {
    return false;
  }
  const elsewhere = (/** @type {number} */ id) =>
    id !== chrome.windows.WINDOW_ID_NONE && id !== before.windowId;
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
  if (events.childTabs && [...events.childTabs].some(activated)) {
    return true;
  }
  if (before.activeTabIds?.has(targetTabId) === true) {
    const targetWindow = before.windowId;
    const deactivated =
      targetWindow !== undefined &&
      [...events.activatedTabs].some(
        ([tabId, windowId]) => tabId !== targetTabId && windowId === targetWindow,
      );
    if (deactivated || focusedAway(before, after, events.focusedWindows)) {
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
  if (
    before.windowId === before.focusedWindowId &&
    after.windowId !== undefined &&
    after.windowId !== before.windowId &&
    after.focusedWindowId !== before.focusedWindowId
  ) {
    // Returning the only tab closes the dedicated window, which may have been focused natively.
    return true;
  }
  return [...focusedWindows, after.focusedWindowId].some(
    (id) =>
      id !== chrome.windows.WINDOW_ID_NONE &&
      id !== before.focusedWindowId &&
      (id === targetWindowId || id === after.windowId || before.windowIds?.has(id) === false),
  );
}

// Observe transient switches affecting only the target tab/window so unrelated user navigation
// never produces false browserTabChanged or browserFocusChanged reports.
/** @param {() => Promise<Record<string, unknown>>} act @param {number | undefined} knownTabId */
export async function observeFocus(act, knownTabId) {
  /** @type {Map<number, number | undefined>} */
  const activatedTabs = new Map();
  // During page_open we won't know which opener to check until the action returns.
  /** @type {Map<number, Set<number>>} */
  const childrenByOpener = new Map();
  /** @type {Set<number>} */
  const focusedWindows = new Set();
  /** @param {chrome.tabs.OnActivatedInfo} info */
  const onTab = (info) => {
    activatedTabs.set(info.tabId, info.windowId);
  };
  /** @param {chrome.tabs.Tab} tab */
  const onCreated = (tab) => {
    const { id, openerTabId } = tab;
    if (
      id !== undefined &&
      openerTabId !== undefined &&
      (knownTabId === undefined || openerTabId === knownTabId)
    ) {
      let children = childrenByOpener.get(openerTabId);
      if (children === undefined) {
        children = new Set();
        childrenByOpener.set(openerTabId, children);
      }
      children.add(id);
      if (tab.active) {
        activatedTabs.set(id, tab.windowId);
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
    const rawTabId = reply["tabId"];
    const replyTabId = typeof rawTabId === "string" ? Number(rawTabId) : NaN;
    const targetTabId =
      knownTabId ?? (Number.isSafeInteger(replyTabId) && replyTabId >= 0 ? replyTabId : undefined);
    const after = await sample(targetTabId);
    // A newly opened tab can close before page_open saves ownership.
    if (knownTabId === undefined && targetTabId !== undefined && after.windowId === undefined) {
      forgetTab(targetTabId);
    }
    const targetWindowId = before.windowId ?? after.windowId;
    return {
      ...reply,
      browserTabChanged: tabFocusChanged(before, after, targetTabId, {
        activatedTabs,
        childTabs: targetTabId === undefined ? undefined : childrenByOpener.get(targetTabId),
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
