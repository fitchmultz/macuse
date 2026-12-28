import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { isObject, isUnknownArray } from "./guards.mjs";

/** @import { HostHandleRefs, HostNumericIds, HostTargetOptions, ObservedHostTargets, VerifiedHostTarget } from "./host-locality.mjs" */
/** @typedef {Record<string, unknown>} Fields */

/** @param {string} [platform] @param {string} [arch] @returns {boolean} */
export function isNativeMacosArm64(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64";
}

/** @type {Map<string, string>} */
const hostIds = new Map();

/** @param {string} path */
function readHostId(path) {
  const id = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9]{16}$/u.test(id)) {
    throw new Error("Invalid Macuse host ID.");
  }
  return id;
}

/** @param {string} file */
function tryUnlink(file) {
  try {
    unlinkSync(file);
  } catch {
    // Cleanup must not replace the published host ID with the fallback.
  }
}

/** @param {string} directory */
function persistentHostId(directory) {
  const path = join(directory, "host-id");
  try {
    return readHostId(path);
  } catch (error) {
    if (!isObject(error) || error.code !== "ENOENT") {
      throw error;
    }
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = randomBytes(8).toString("hex");
  // Publish the complete file exclusively: another Pi starting at the same time
  // must never read an empty ID between the exclusive open and the write.
  const temporary = `${path}.${id}`;
  writeFileSync(temporary, id, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temporary, path);
    return id;
  } catch (error) {
    if (isObject(error) && error.code === "EEXIST") {
      return readHostId(path);
    }
    throw error;
  } finally {
    tryUnlink(temporary);
  }
}

/**
 * @param {{ hostId?: string | undefined; stateDir?: string | undefined }} [options]
 * @returns {string}
 */
export function resolveHostId(options) {
  for (const override of [options?.hostId, process.env.MACUSE_HOST_ID]) {
    if (typeof override === "string" && override.trim().length > 0) {
      return override.trim();
    }
  }
  const directory =
    options?.stateDir ?? join(homedir(), "Library", "Application Support", "macuse");
  let id = hostIds.get(directory);
  if (id === undefined) {
    try {
      id = persistentHostId(directory);
    } catch {
      id = createHash("sha256")
        .update(`macuse-host:${hostname()}:${homedir()}`)
        .digest("hex")
        .slice(0, 16);
    }
    hostIds.set(directory, id);
  }
  return id;
}

/** @param {{readonly id?: string | undefined} | undefined} env @returns {boolean} */
export function isLocalExecutionEnv(env) {
  return env !== undefined && env.id === "node:local";
}

/**
 * @param {unknown} cwd
 * @returns {{readonly ok: true; readonly cwd: string} | {readonly ok: false; readonly message: string}}
 */
export function validateLocalCwd(cwd) {
  if (typeof cwd === "string" && cwd.length > 0 && isAbsolute(cwd) && !cwd.includes("\0")) {
    return { ok: true, cwd };
  }
  return {
    ok: false,
    message: "Macuse requires an absolute local working directory without NUL characters.",
  };
}

/** @param {unknown} params @returns {boolean} */
export function listRequestsPrompt(params) {
  return (
    isObject(params) &&
    (params.promptAccessibility === true ||
      params.promptScreenCapture === true ||
      params.promptAutomation === true)
  );
}

/** @param {unknown} value @returns {Fields} */
const fields = (value) => (isObject(value) ? value : {});
/** @param {unknown} value */
const records = (value) => (isUnknownArray(value) ? value.filter(isObject) : []);
/** @param {unknown} value */
const text = (value) => (typeof value === "string" && value.length > 0 ? value : undefined);
/** @param {unknown} value */
const tabIdOf = (value) => (typeof value === "number" ? String(value) : text(value));
/** @param {unknown} value */
function numericId(value) {
  if (typeof value === "number") {
    return value;
  }
  return text(value) === undefined ? undefined : Number(value);
}

/** @param {Fields} input */
function actions(input) {
  const steps = records(input.actions);
  if (isObject(input.action)) {
    steps.unshift(input.action);
  }
  return steps;
}

/** @param {HostHandleRefs} refs @param {Fields} target */
function addTarget(refs, target) {
  const snapshotId = text(target.snapshotId);
  if (snapshotId !== undefined) {
    refs.snapshotIds.push(snapshotId);
  }
  const displayId = numericId(target.displayId);
  if (displayId !== undefined) {
    refs.displayIds.push(displayId);
  }
  const windowId = numericId(target.windowId);
  const pid = numericId(target.pid);
  const snapshot =
    snapshotId === undefined ? { hasSnapshotId: false } : { hasSnapshotId: true, snapshotId };
  if (windowId !== undefined) {
    const app = text(target.app);
    const windowTitle = text(target.windowTitle);
    refs.windowSelectors.push({
      windowId,
      ...snapshot,
      ...(pid === undefined ? {} : { pid }),
      ...(app === undefined ? {} : { app }),
      ...(windowTitle === undefined ? {} : { windowTitle }),
    });
  } else if (pid !== undefined) {
    refs.pids.push(pid);
    refs.pidSelectors.push({ pid, ...snapshot });
  }
}

/** @param {HostHandleRefs} refs @param {unknown} condition */
function addConditions(refs, condition) {
  if (isObject(condition)) {
    addTarget(refs, condition);
    for (const leaf of records(condition.conditions)) {
      addTarget(refs, leaf);
    }
  }
}

/** @param {Fields} step */
const isPageStep = (step) => typeof step.type === "string" && step.type.startsWith("page_");

/** @param {HostHandleRefs} refs @param {Fields} input @param {Fields} step */
function addPageTarget(refs, input, step) {
  const windowId = numericId(step.windowId ?? input.windowId);
  const tabId = tabIdOf(step.tabId ?? input.tabId);
  const tab = {
    ...(tabId === undefined ? {} : { tabId }),
    isReadOnlyPageStep: step.type === "page_read" || step.type === "page_wait",
  };
  if (windowId === undefined) {
    const browserId = text(step.browserId) ?? text(input.browserId);
    refs.linkedPageSelectors.push({
      ...tab,
      ...(browserId === undefined ? {} : { browserId }),
      isPageOpen: step.type === "page_open",
    });
  } else {
    const tabIndex = numericId(step.tabIndex ?? input.tabIndex);
    const snapshotId = text(step.snapshotId ?? input.snapshotId);
    refs.windowPageSelectors.push({
      windowId,
      ...tab,
      ...(snapshotId === undefined ? {} : { snapshotId }),
      ...(tabIndex === undefined ? {} : { tabIndex }),
    });
  }
}

/** @param {HostHandleRefs} refs @param {Fields} input @param {Fields} step */
function addNativeTabTarget(refs, input, step) {
  const tabId = tabIdOf(step.tabId);
  const tabIndex = numericId(step.tabIndex);
  if (numericId(step.windowId ?? input.windowId) !== undefined) {
    if (tabId !== undefined || tabIndex !== undefined) {
      addPageTarget(refs, input, step);
    }
    return;
  }
  const app = text(step.app ?? input.app);
  const pid = numericId(step.pid ?? input.pid);
  const snapshotId = text(step.snapshotId ?? input.snapshotId);
  refs.nativeTabSelectors.push({
    ...(app === undefined ? {} : { app }),
    ...(pid === undefined ? {} : { pid }),
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(tabId === undefined ? {} : { tabId }),
    ...(tabIndex === undefined ? {} : { tabIndex }),
  });
}

/** @param {string} tool @param {unknown} params @returns {HostHandleRefs} */
export function extractHostHandleRefs(tool, params) {
  const input = fields(params);
  const steps = tool === "macuse_act" ? actions(input) : [];
  /** @type {HostHandleRefs} */
  const refs = {
    isPageBatch: steps.length > 0 && steps.every(isPageStep),
    snapshotIds: [],
    windowSelectors: [],
    pids: [],
    pidSelectors: [],
    displayIds: [],
    linkedPageSelectors: [],
    windowPageSelectors: [],
    nativeTabSelectors: [],
  };
  addTarget(refs, input);
  addTarget(refs, fields(input.observeOptions));
  if (tool === "macuse_wait") {
    addConditions(refs, input.condition);
  }
  addSteps(refs, input, steps);
  const diff =
    text(input.diffFromSnapshotId) ?? text(fields(input.observeOptions).diffFromSnapshotId);
  if (diff !== undefined) {
    refs.snapshotIds.push(diff);
  }
  return refs;
}

/** @param {HostHandleRefs} refs @param {Fields} input @param {Fields[]} steps */
function addSteps(refs, input, steps) {
  for (const step of steps) {
    addTarget(refs, step);
    if (step.type === "drag") {
      addTarget(refs, { windowId: step.toWindowId, snapshotId: step.toSnapshotId });
    } else if (step.type === "wait") {
      addConditions(refs, step.condition);
    } else if (
      step.type === "close_tab" ||
      step.type === "switch_tab" ||
      step.type === "reload_tab"
    ) {
      addNativeTabTarget(refs, input, step);
    } else if (isPageStep(step)) {
      // A linked batch stays pinned to the tab created by its first step.
      if (
        steps[0]?.type === "page_open" &&
        step !== steps[0] &&
        step.tabId === undefined &&
        step.tabIndex === undefined
      ) {
        continue;
      }
      addPageTarget(refs, input, step);
    }
  }
}

/** @param {string} tool @param {unknown} params @returns {{hasSnapshotRef: boolean; hasHostNumericRef: boolean; omitsBrowserIdOnPageAct: boolean}} */
export function inspectHostHandleRefs(tool, params) {
  const refs = extractHostHandleRefs(tool, params);
  const input = fields(params);
  const targets = tool === "macuse_act" ? [input, ...actions(input)] : [input];
  return {
    hasSnapshotRef: refs.snapshotIds.length > 0,
    hasHostNumericRef:
      refs.windowSelectors.length > 0 ||
      refs.pids.length > 0 ||
      refs.displayIds.length > 0 ||
      targets.some(
        ({ tabId, tabIndex }) => tabIdOf(tabId) !== undefined || numericId(tabIndex) !== undefined,
      ),
    omitsBrowserIdOnPageAct: refs.linkedPageSelectors.some(
      ({ isPageOpen, browserId }) => !isPageOpen && browserId === undefined,
    ),
  };
}

/** @param {unknown} value */
function hostEvidence(value) {
  const result = fields(value);
  const observations = [result, result.observation, result.observationAfter].filter(isObject);
  const windows = [
    ...records(result.windows),
    ...observations.map((item) => item.window).filter(isObject),
  ];
  const browsers = records(result.browsers);
  const steps = records(result.steps);
  return { result, observations, windows, browsers, steps };
}

/** @param {unknown[]} values */
const numbers = (values) => [...new Set(values.filter((value) => typeof value === "number"))];
/** @param {unknown[]} values */
const strings = (values) => [...new Set(values.map(text).filter((value) => value !== undefined))];
/** @param {unknown} value */
const array = (value) => (isUnknownArray(value) ? value : []);

/** @param {ReturnType<typeof hostEvidence>} evidence @returns {HostNumericIds} */
function numericIds({ result, observations, windows, browsers, steps }) {
  const targets = [...observations, ...windows, ...steps];
  const inventories = [...browsers, ...windows.map((window) => fields(window.browser))];
  const tabs = inventories.flatMap((item) => records(item.tabs));
  return {
    windowIds: numbers([...array(result.windowIds), ...targets.map((item) => item.windowId)]),
    pids: numbers([
      ...array(result.pids),
      ...[...targets, ...records(result.apps)].map((item) => item.pid),
    ]),
    displayIds: numbers([
      ...array(result.displayIds),
      ...[...targets, ...records(result.displays)].map((item) => item.displayId),
    ]),
    browserIds: strings([
      ...array(result.browserIds),
      ...[result, ...steps, ...browsers].map((item) => item.browserId),
    ]),
    tabIds: strings([
      ...array(result.tabIds),
      ...[result, ...steps, ...tabs].map((item) => tabIdOf(item.tabId)),
    ]),
  };
}

/** @param {unknown} structuredContent @returns {HostNumericIds} */
export function observedHostNumericIds(structuredContent) {
  return numericIds(hostEvidence(structuredContent));
}

/** @param {unknown} structuredContent @returns {string[]} */
export function extractMintedSnapshotIds(structuredContent) {
  return strings(hostEvidence(structuredContent).observations.map((item) => item.snapshotId));
}

/** @param {string} tool @param {unknown} args @returns {HostNumericIds} */
export function extractUsedIds(tool, args) {
  const {
    windowSelectors,
    pids,
    displayIds,
    linkedPageSelectors,
    windowPageSelectors,
    nativeTabSelectors,
  } = extractHostHandleRefs(tool, args);
  return {
    windowIds: numbers(
      [...windowSelectors, ...windowPageSelectors].map(({ windowId }) => windowId),
    ),
    pids: numbers([...pids, ...windowSelectors.map(({ pid }) => pid)]),
    displayIds,
    browserIds: strings(linkedPageSelectors.map(({ browserId }) => browserId)),
    tabIds: strings(
      [...linkedPageSelectors, ...windowPageSelectors, ...nativeTabSelectors].map(
        ({ tabId }) => tabId,
      ),
    ),
  };
}

/** @param {Fields} source */
function tabIdentity(source) {
  return { tabId: source.tabId, tabIndex: source.tabIndex ?? source.index };
}

/** @param {Fields} tab */
function urlFingerprint(tab) {
  return typeof tab.url === "string"
    ? createHash("sha256").update(tab.url).digest("hex")
    : text(tab.urlHash);
}

/** @param {Fields} step */
const failedStep = (step) =>
  step.ok === false || step.status === "failed" || step.status === "refused";

/** @param {Fields} step */
const completedClose = (step) =>
  step.type === "page_close" && (step.ok === true || step.status === "ok");

/** @param {Fields} source */
function pageIdentity(source) {
  return {
    type: source.type,
    ...(failedStep(source) ? { ok: false } : {}),
    ...(completedClose(source) ? { ok: true } : {}),
    browserId: source.browserId,
    windowId: source.windowId,
    ...tabIdentity(source),
  };
}

/** @param {Fields} tab */
function windowTabIdentity(tab) {
  return { ...tabIdentity(tab), urlHash: urlFingerprint(tab) };
}

/** @param {Fields} source */
function windowIdentity({ windowId, pid, appName, bundleId, title, browser }) {
  return {
    windowId,
    pid,
    appName,
    bundleId,
    title,
    ...(isObject(browser) && isUnknownArray(browser.tabs)
      ? {
          browser: {
            tabs: records(browser.tabs).map(windowTabIdentity),
          },
        }
      : {}),
  };
}

/** @param {Fields[]} observations */
function snapshotTargets(observations) {
  return observations.flatMap(({ snapshotId, window }) => {
    if (typeof snapshotId !== "string" || snapshotId.length === 0) {
      return [];
    }
    const { windowId, pid } = fields(window);
    return [{ snapshotId, windowId, pid }];
  });
}

// Persist only bound identities. In particular, never copy URLs, page content,
// screenshots, or action arguments into the branch's provenance record.
/** @param {unknown} structuredContent @returns {Fields} */
export function compactHostProvenance(structuredContent) {
  const { result, observations, windows, browsers, steps } = hostEvidence(structuredContent);
  if (result.isError === true) {
    return {
      ...pageIdentity(result),
      isError: true,
      steps: steps.filter(completedClose).map(pageIdentity),
    };
  }
  return {
    ...pageIdentity(result),
    snapshotTargets: snapshotTargets(observations),
    windows: windows.map(windowIdentity),
    browsers: isUnknownArray(result.browsers)
      ? browsers.map(({ browserId, tabs }) => ({
          browserId,
          tabs: records(tabs).map(tabIdentity),
        }))
      : undefined,
    steps: steps.filter(isPageStep).map(pageIdentity),
  };
}

/** @typedef {{tabIds: Set<string>, tabIndices: Set<number>, tabPairs: Set<string>, urlByIndex: Map<number, string>}} WindowTabs */
/**
 * @typedef {{
 *   overflowed: boolean,
 *   priorWindows: Set<number>, priorPids: Set<number>,
 *   priorBrowsers: Set<string>, priorTabs: Set<string>,
 *   snapshotTargets: Map<string, {windowId?: number, pid?: number}>, windows: Map<number, Fields>,
 *   pids: Set<number>, displayIds: Set<number>,
 *   observedDirectlyWindowIds: Set<number>, observedDirectlyPids: Set<number>,
 *   linkedBrowsers: Map<string, Set<string>>, confirmedLinkedTabs: Map<string, Set<string>>,
 *   windowTabs: Map<number, WindowTabs>, confirmedWindowTabs: Map<number, WindowTabs>
 * }} TargetState
 */
/** @param {HostTargetOptions} options @returns {TargetState} */
function targetState(options) {
  const prior = options.priorHostNumericIds;
  return {
    overflowed: options.priorHostIdsOverflowed === true,
    priorWindows: new Set(prior?.windowIds),
    priorPids: new Set(prior?.pids),
    priorBrowsers: new Set(options.priorHostBrowserIds ?? prior?.browserIds),
    priorTabs: new Set(options.priorHostTabIds ?? prior?.tabIds),
    snapshotTargets: new Map(),
    windows: new Map(),
    pids: new Set(),
    displayIds: new Set(),
    observedDirectlyWindowIds: new Set(),
    observedDirectlyPids: new Set(),
    linkedBrowsers: new Map(),
    confirmedLinkedTabs: new Map(),
    windowTabs: new Map(),
    confirmedWindowTabs: new Map(),
  };
}

/** @param {Map<number, WindowTabs>} map @param {number} windowId @param {Fields[]} tabs @returns {WindowTabs} */
function recordWindowTabs(map, windowId, tabs) {
  const known = map.get(windowId) ?? {
    tabIds: new Set(),
    tabIndices: new Set(),
    tabPairs: new Set(),
    urlByIndex: new Map(),
  };
  for (const tab of tabs) {
    const id = tabIdOf(tab.tabId);
    // Safari's inventory calls the 1-based tabIndex "index".
    const index = tab.tabIndex ?? tab.index;
    if (id !== undefined) {
      known.tabIds.add(id);
    }
    if (typeof index === "number") {
      known.tabIndices.add(index);
      const fingerprint = urlFingerprint(tab);
      if (fingerprint !== undefined) {
        known.urlByIndex.set(index, fingerprint);
      }
      if (id !== undefined) {
        known.tabPairs.add(`${id}:${index}`);
      }
    }
  }
  map.set(windowId, known);
  return known;
}

/** @template T @param {Set<T>} confirmed @param {Set<T>} fresh */
function retained(confirmed, fresh) {
  return new Set([...confirmed].filter((id) => fresh.has(id)));
}

/** @param {TargetState} state @param {number} windowId @param {Fields[]} tabs */
function replaceWindowTabs(state, windowId, tabs) {
  state.windowTabs.delete(windowId);
  const fresh = recordWindowTabs(state.windowTabs, windowId, tabs);
  const confirmed = state.confirmedWindowTabs.get(windowId);
  if (confirmed !== undefined) {
    const tabIndices = retained(confirmed.tabIndices, fresh.tabIndices);
    /** @type {Map<number, string>} */
    const urlByIndex = new Map();
    for (const tab of tabs) {
      const id = tabIdOf(tab.tabId);
      const index = tab.tabIndex ?? tab.index;
      if (
        id !== undefined &&
        typeof index === "number" &&
        !confirmed.tabPairs.has(`${id}:${index}`)
      ) {
        tabIndices.delete(index);
      }
    }
    for (const index of tabIndices) {
      const oldUrl = confirmed.urlByIndex.get(index);
      const newUrl = fresh.urlByIndex.get(index);
      if (oldUrl !== undefined && newUrl !== undefined && oldUrl !== newUrl) {
        tabIndices.delete(index);
      } else if (newUrl !== undefined) {
        urlByIndex.set(index, newUrl);
      } else if (oldUrl !== undefined) {
        urlByIndex.set(index, oldUrl);
      }
    }
    state.confirmedWindowTabs.set(windowId, {
      tabIds: retained(confirmed.tabIds, fresh.tabIds),
      tabIndices,
      urlByIndex,
      tabPairs: retained(confirmed.tabPairs, fresh.tabPairs),
    });
  }
}

/** @param {Map<string, Set<string>>} map @param {string} browserId @param {Fields[]} tabs */
function recordLinkedTabs(map, browserId, tabs) {
  const known = map.get(browserId) ?? new Set();
  for (const tab of tabs) {
    const id = tabIdOf(tab.tabId);
    if (id !== undefined) {
      known.add(id);
    }
  }
  map.set(browserId, known);
}

/** @param {TargetState} state @param {Fields[]} browsers */
function replaceBrowserInventory(state, browsers) {
  state.linkedBrowsers.clear();
  for (const { browserId, tabs } of browsers) {
    if (typeof browserId === "string") {
      recordLinkedTabs(state.linkedBrowsers, browserId, records(tabs));
    }
  }
  for (const [browserId, confirmed] of state.confirmedLinkedTabs) {
    const fresh = state.linkedBrowsers.get(browserId);
    if (fresh === undefined) {
      state.confirmedLinkedTabs.delete(browserId);
    } else {
      state.confirmedLinkedTabs.set(browserId, retained(confirmed, fresh));
    }
  }
}

/** @param {TargetState} state @param {unknown} windowId @param {string | undefined} browserId @param {string | undefined} tabId */
function forgetClosedTab(state, windowId, browserId, tabId) {
  if (typeof windowId === "number") {
    // Closing one tab can renumber every subsequent tab in this window.
    state.windowTabs.delete(windowId);
    state.confirmedWindowTabs.delete(windowId);
  } else if (browserId !== undefined && tabId !== undefined) {
    state.linkedBrowsers.get(browserId)?.delete(tabId);
    state.confirmedLinkedTabs.get(browserId)?.delete(tabId);
  }
}

/** @param {TargetState} state @param {Fields} result @param {Fields} step @param {boolean} confirmed */
function recordPage(state, result, step, confirmed) {
  if (failedStep(step)) {
    return;
  }
  const windowId = step.windowId ?? result.windowId;
  const browserId = text(step.browserId ?? result.browserId);
  const tab = { tabId: step.tabId ?? result.tabId, tabIndex: step.tabIndex ?? result.tabIndex };
  if (step.type === "page_close") {
    forgetClosedTab(state, windowId, browserId, tabIdOf(tab.tabId));
    return;
  }
  const verified = confirmed || step.type === "page_read" || step.type === "page_wait";
  if (typeof windowId === "number") {
    const inventory = recordWindowTabs(state.windowTabs, windowId, [tab]);
    if (verified) {
      const urlHash =
        typeof tab.tabIndex === "number" ? inventory.urlByIndex.get(tab.tabIndex) : undefined;
      recordWindowTabs(state.confirmedWindowTabs, windowId, [{ ...tab, urlHash }]);
    }
  } else if (browserId !== undefined) {
    recordLinkedTabs(state.linkedBrowsers, browserId, [tab]);
    if (verified || step.type === "page_open") {
      recordLinkedTabs(state.confirmedLinkedTabs, browserId, [tab]);
    }
  }
}

/** @param {TargetState} state @param {ReturnType<typeof hostEvidence>} evidence */
function recordSnapshots(state, { observations, result }) {
  const targets = [...snapshotTargets(observations), ...records(result.snapshotTargets)];
  for (const { snapshotId, windowId, pid } of targets) {
    if (typeof snapshotId === "string" && snapshotId.length > 0) {
      state.snapshotTargets.set(snapshotId, {
        ...(typeof windowId === "number" ? { windowId } : {}),
        ...(typeof pid === "number" ? { pid } : {}),
      });
    }
  }
}

/** @param {Fields | undefined} previous @param {Fields} window */
function windowOwnerChanged(previous, window) {
  return (
    (typeof previous?.pid === "number" &&
      typeof window.pid === "number" &&
      previous.pid !== window.pid) ||
    (typeof previous?.appName === "string" &&
      typeof window.appName === "string" &&
      previous.appName !== window.appName)
  );
}

/** @param {TargetState} state @param {number} id */
function forgetWindowOwner(state, id) {
  state.observedDirectlyWindowIds.delete(id);
  state.windowTabs.delete(id);
  state.confirmedWindowTabs.delete(id);
  for (const [snapshotId, target] of state.snapshotTargets) {
    if (target.windowId === id) {
      state.snapshotTargets.delete(snapshotId);
    }
  }
}

/** @param {TargetState} state @param {number} id @param {Fields} window */
function recordWindowOwner(state, id, window) {
  let existing = state.windows.get(id);
  if (windowOwnerChanged(existing, window)) {
    forgetWindowOwner(state, id);
    existing = undefined;
  }
  state.windows.set(id, {
    pid: window.pid ?? existing?.pid,
    appName: window.appName ?? existing?.appName,
    bundleId: window.bundleId ?? existing?.bundleId,
    title: window.title ?? existing?.title,
  });
}

/** @param {TargetState} state @param {ReturnType<typeof hostEvidence>} evidence @param {boolean} direct */
function recordNative(state, evidence, direct) {
  const ids = numericIds(evidence);
  for (const pid of ids.pids) {
    state.pids.add(pid);
    if (direct) {
      state.observedDirectlyPids.add(pid);
    }
  }
  for (const id of ids.displayIds) {
    state.displayIds.add(id);
  }
  for (const window of evidence.windows) {
    const id = window.windowId;
    if (typeof id !== "number") {
      continue;
    }
    recordWindowOwner(state, id, window);
    if (direct) {
      state.observedDirectlyWindowIds.add(id);
    }
    if (isObject(window.browser) && isUnknownArray(window.browser.tabs)) {
      replaceWindowTabs(state, id, records(window.browser.tabs));
    }
  }
  recordSnapshots(state, evidence);
}

/** @param {TargetState} state @param {string | undefined} tabId */
function checkImplicitBrowser(state, tabId) {
  if (state.linkedBrowsers.size > 1) {
    return "Multiple browsers are linked. Pass the browserId from macuse_list on this Mac.";
  }
  const [tabs] = state.linkedBrowsers.values();
  if (tabId === undefined || tabs?.has(tabId) !== true) {
    return "List browser tabs on this Mac and use a current tabId.";
  }
  if (state.overflowed || state.priorTabs.has(tabId)) {
    return "This tabId may refer to another browser. Pass the browserId from macuse_list on this Mac.";
  }
  return;
}

/** @param {TargetState} state @param {HostHandleRefs["linkedPageSelectors"][number]} selector */
function checkLinkedTab(state, { browserId, tabId, isPageOpen, isReadOnlyPageStep }) {
  if (isPageOpen && browserId === undefined) {
    return;
  }
  if (browserId === undefined) {
    return checkImplicitBrowser(state, tabId);
  }
  const tabs = state.linkedBrowsers.get(browserId);
  if (tabs === undefined || (tabId !== undefined && !tabs.has(tabId))) {
    return "Use a matching browserId and tabId from macuse_list on this Mac.";
  }
  if (
    tabId !== undefined &&
    !isReadOnlyPageStep &&
    (state.overflowed || (state.priorBrowsers.has(browserId) && state.priorTabs.has(tabId))) &&
    state.confirmedLinkedTabs.get(browserId)?.has(tabId) !== true
  ) {
    return "This browserId and tabId may be recycled. Verify the tab with page_read on this Mac first.";
  }
  return;
}

/** @param {Fields} window @param {string} app */
function matchesApp(window, app) {
  return [window.appName, window.bundleId].some(
    (name) => typeof name === "string" && name.toLowerCase() === app.toLowerCase(),
  );
}

/** @param {TargetState} state @param {HostHandleRefs["windowSelectors"][number]} selector @param {boolean} observe */
function checkWindow(state, { windowId, pid, app, snapshotId }, observe) {
  const window = state.windows.get(windowId);
  if (window === undefined) {
    return `List windows on this Mac before using windowId ${windowId}.`;
  }
  if (pid !== undefined && typeof window.pid === "number" && window.pid !== pid) {
    return `The pid does not match windowId ${windowId} on this Mac.`;
  }
  if (
    app !== undefined &&
    [window.appName, window.bundleId].some((name) => typeof name === "string") &&
    !matchesApp(window, app)
  ) {
    return `The app does not match windowId ${windowId} on this Mac.`;
  }
  if (
    !observe &&
    (snapshotId === undefined || state.snapshotTargets.get(snapshotId)?.windowId !== windowId) &&
    !state.observedDirectlyWindowIds.has(windowId) &&
    (state.overflowed || state.priorWindows.has(windowId))
  ) {
    return `Window ID ${windowId} may collide with an ID from the previous host. Call macuse_observe on this Mac first.`;
  }
  return;
}

/** @param {TargetState} state @param {HostHandleRefs} refs @param {boolean} observe */
function checkNative(state, refs, observe) {
  if (refs.snapshotIds.some((id) => !state.snapshotTargets.has(id))) {
    return "Call macuse_observe on this Mac and use its snapshotId.";
  }
  if (refs.displayIds.some((id) => !state.displayIds.has(id))) {
    return "List displays on this Mac and use a current displayId.";
  }
  for (const { pid, snapshotId } of refs.pidSelectors) {
    if (!state.pids.has(pid)) {
      return `List apps on this Mac before using pid ${pid}.`;
    }
    if (
      !observe &&
      (snapshotId === undefined || state.snapshotTargets.get(snapshotId)?.pid !== pid) &&
      !state.observedDirectlyPids.has(pid) &&
      (state.overflowed || state.priorPids.has(pid))
    ) {
      return `Process ID ${pid} may be recycled. Call macuse_observe on this Mac first.`;
    }
  }
  for (const selector of refs.windowSelectors) {
    // Page actions have a stricter window-and-tab check below.
    const reason = checkWindow(state, selector, observe || refs.isPageBatch);
    if (reason !== undefined) {
      return reason;
    }
  }
  return;
}

/** @param {WindowTabs | undefined} tabs @param {{ tabId?: string; tabIndex?: number }} selector */
function hasWindowTab(tabs, { tabId, tabIndex }) {
  if (tabs === undefined) {
    return false;
  }
  if (tabId !== undefined && tabIndex !== undefined) {
    return tabs.tabPairs.has(`${tabId}:${tabIndex}`);
  }
  return tabId === undefined
    ? tabIndex !== undefined && tabs.tabIndices.has(tabIndex)
    : tabs.tabIds.has(tabId);
}

/** @param {TargetState} state @param {HostHandleRefs} refs */
function checkPages(state, refs) {
  for (const selector of refs.linkedPageSelectors) {
    const reason = checkLinkedTab(state, selector);
    if (reason !== undefined) {
      return reason;
    }
  }
  for (const selector of refs.windowPageSelectors) {
    const { windowId, snapshotId, isReadOnlyPageStep } = selector;
    if (!hasWindowTab(state.windowTabs.get(windowId), selector)) {
      return "Use a windowId and tab from the same window in macuse_list on this Mac.";
    }
    if (
      !isReadOnlyPageStep &&
      (state.overflowed || state.priorWindows.has(windowId)) &&
      (snapshotId === undefined || state.snapshotTargets.get(snapshotId)?.windowId !== windowId) &&
      !hasWindowTab(state.confirmedWindowTabs.get(windowId), selector)
    ) {
      return "This windowId may be recycled. Verify this tab with page_read on this Mac first.";
    }
  }
  return;
}

/** @param {TargetState} state @param {HostHandleRefs} refs @returns {ReturnType<ObservedHostTargets["hasProvenanceFor"]>} */
function resolveNativeTabs(state, refs) {
  const matches = [...state.windows].filter(([id, window]) =>
    refs.nativeTabSelectors.every(
      (selector) =>
        (selector.app === undefined || matchesApp(window, selector.app)) &&
        (selector.pid === undefined || selector.pid === window.pid) &&
        (selector.tabId === undefined && selector.tabIndex === undefined
          ? state.windowTabs.has(id)
          : hasWindowTab(state.windowTabs.get(id), selector)),
    ),
  );
  const windowId = matches[0]?.[0];
  if (windowId === undefined) {
    return {
      ok: false,
      reason:
        "No matching destination window or tab was found. Run macuse_list({ includeBrowserTabs: true }) on this Mac.",
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: "Multiple windows match. Pass the destination windowId from macuse_list on this Mac.",
    };
  }
  // Apply the same collision checks as an explicitly addressed native action.
  const pinned = {
    ...refs,
    windowSelectors: [...refs.windowSelectors],
    windowPageSelectors: [...refs.windowPageSelectors],
  };
  for (const selector of refs.nativeTabSelectors) {
    pinned.windowSelectors.push({
      ...selector,
      windowId,
      hasSnapshotId: selector.snapshotId !== undefined,
    });
    if (selector.tabId !== undefined || selector.tabIndex !== undefined) {
      pinned.windowPageSelectors.push({ ...selector, windowId, isReadOnlyPageStep: false });
    }
  }
  const reason = checkNative(state, pinned, false) ?? checkPages(state, pinned);
  return reason === undefined ? { ok: true, resolvedWindowId: windowId } : { ok: false, reason };
}

/** @template T @param {T} args @param {VerifiedHostTarget | undefined} target @returns {T} */
export function pinVerifiedTarget(args, target) {
  if (!isObject(args) || target === undefined) {
    return args;
  }
  if (target.resolvedWindowId !== undefined) {
    return { ...args, windowId: target.resolvedWindowId };
  }
  return target.resolvedBrowserId === undefined
    ? args
    : { ...args, browserId: target.resolvedBrowserId };
}

/** @param {HostTargetOptions} [options] @returns {ObservedHostTargets} */
export function createObservedHostTargets(options = {}) {
  const state = targetState(options);
  /** @param {unknown} structuredContent */
  function invalidateClosedTabs(structuredContent) {
    const result = fields(structuredContent);
    for (const step of records(result.steps)) {
      if (completedClose(step)) {
        recordPage(state, result, step, false);
      }
    }
  }
  return {
    invalidateClosedTabs,
    recordResult(structuredContent, flags = {}) {
      const evidence = hostEvidence(structuredContent);
      const { result, browsers, steps } = evidence;
      if (result.isError === true) {
        invalidateClosedTabs(result);
        return;
      }
      recordNative(
        state,
        evidence,
        flags.isObserve === true || flags.fromObserve === true || result.tool === "macuse_observe",
      );
      if (isUnknownArray(result.browsers)) {
        replaceBrowserInventory(state, browsers);
      }
      const confirmed = flags.fromReadOnlyPageAct === true || flags.createdLinkedTab === true;
      recordPage(state, result, result, confirmed && steps.length === 0);
      for (const step of steps) {
        recordPage(state, result, step, confirmed);
      }
    },
    hasProvenanceFor(refs, settings) {
      if (refs.nativeTabSelectors.length > 0) {
        return resolveNativeTabs(state, refs);
      }
      const reason =
        checkNative(state, refs, settings?.isObserve === true) ?? checkPages(state, refs);
      if (reason !== undefined) {
        return { ok: false, reason };
      }
      if (
        state.linkedBrowsers.size === 1 &&
        refs.linkedPageSelectors.some(({ browserId }) => browserId === undefined)
      ) {
        const [resolvedBrowserId] = state.linkedBrowsers.keys();
        if (resolvedBrowserId !== undefined) {
          return { ok: true, resolvedBrowserId };
        }
      }
      return { ok: true };
    },
  };
}
