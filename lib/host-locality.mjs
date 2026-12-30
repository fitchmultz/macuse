import { createHash, randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { isObject, isUnknownArray } from "./guards.mjs";
import { isReadAction } from "./request-queue.mjs";

/** @import { ExecutionTarget, RuntimeTargets, TargetCheck } from "./host-locality.mjs" */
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
  let wrote = false;
  try {
    writeFileSync(temporary, id, { flag: "wx", mode: 0o600 });
    wrote = true;
    linkSync(temporary, path);
    return id;
  } catch (error) {
    if (wrote && isObject(error) && error.code === "EEXIST") {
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

/** @param {Partial<ExecutionTarget> | undefined} env @returns {boolean} */
export function isLocalExecutionEnv(env) {
  return (
    isObject(env) &&
    env.id === "node:local" &&
    (env.os === undefined || env.os === "darwin") &&
    (env.arch === undefined || env.arch === "arm64")
  );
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
/** @param {unknown} value @returns {value is string} */
const nonempty = (value) => typeof value === "string" && value.length > 0;

// native/Accessibility.swift:1127-1133: SnapshotStore evicts the oldest entry after 64.
export const SNAPSHOT_RETENTION_LIMIT = 64;

/** @param {Set<string>} snapshots @param {string} id */
export function addBoundedSnapshot(snapshots, id) {
  snapshots.add(id);
  if (snapshots.size <= SNAPSHOT_RETENTION_LIMIT) {
    return;
  }
  const oldest = snapshots.values().next();
  if (oldest.done !== true) {
    snapshots.delete(oldest.value);
  }
}

/** @param {unknown} value */
export function extractMintedSnapshotIds(value) {
  const result = fields(value);
  return [result, result.observation, result.observationAfter]
    .map((item) => fields(item).snapshotId)
    .filter(nonempty);
}

/** @param {Fields} input */
const actions = (input) => (isObject(input.action) ? [input.action] : records(input.actions));

/** @param {Fields} input */
function selectors(input) {
  const targets = [input, ...actions(input)];
  for (const step of targets.slice()) {
    if (isObject(step.condition)) {
      targets.push(step.condition, ...records(step.condition.conditions));
    }
    if (step.type === "drag") {
      targets.push({ type: "drag", windowId: step.toWindowId, snapshotId: step.toSnapshotId });
    }
  }
  if (isObject(input.observeOptions)) {
    targets.push(input.observeOptions);
  }
  return targets;
}

/** @param {unknown} args */
export function extractSnapshotIds(args) {
  return selectors(fields(args)).flatMap(({ snapshotId, diffFromSnapshotId }) =>
    [snapshotId, diffFromSnapshotId].filter(nonempty),
  );
}

/** @param {unknown} args */
export function hasHostHandles(args) {
  return selectors(fields(args)).some(
    (target) =>
      nativeKeys.some((key) => target[key] !== undefined) ||
      hasTab(target) ||
      target.browserId !== undefined ||
      target.snapshotId !== undefined ||
      target.diffFromSnapshotId !== undefined,
  );
}

/** @param {{hostId:string, runtimeId:string}} runtime @param {string} toolCallId @param {boolean} isError */
export function compactHostProvenance({ hostId, runtimeId }, toolCallId, isError) {
  return { hostId, runtimeId, toolCallId, isError };
}

/** @param {Fields} result @param {unknown} args */
export function targetMetadata(result, args) {
  const input = fields(args);
  // Native display captures omit the display ID; tab discovery includes apps by
  // default even when no windows were requested (native/Main.swift:50-54,602).
  if (
    result.tool === "macuse_observe" &&
    isObject(result.screenshot) &&
    typeof input.displayId === "number"
  ) {
    return { displayId: result.displayId ?? input.displayId };
  }
  if (result.tool === "macuse_list") {
    /** @type {Fields} */
    const metadata = {};
    if (
      input.includeWindows === false &&
      input.includeBrowserTabs === true &&
      input.includeApps !== true &&
      input.includeDisplays !== true
    ) {
      metadata.tabsOnly = true;
    }
    if (input.query !== undefined) {
      metadata.filtered = true;
    }
    if (input.query !== undefined || input.app !== undefined || input.pid !== undefined) {
      metadata.browserFiltered = true;
    }
    return metadata;
  }
  return {};
}

/** @template T @param {{liveSnapshots:Set<string>, observedTargets?: RuntimeTargets | undefined}} state @param {string} tool @param {T} args @returns {TargetCheck<T>} */
export function checkRuntimeCall(state, tool, args) {
  if (tool === "macuse_list" || tool === "macuse_reset") {
    return { args };
  }
  if (extractSnapshotIds(args).some((id) => !state.liveSnapshots.has(id))) {
    return {
      code: "stale_snapshot",
      message: "This snapshot expired. Call macuse_observe again and use the new snapshotId.",
    };
  }
  return state.observedTargets?.checkCall(tool, args) ?? { args };
}

const nativeKeys = ["windowId", "pid", "displayId"];
/** @param {Fields} target */
const hasTab = (target) => target.tabId !== undefined || target.tabIndex !== undefined;
/** @param {Fields} step */
const isPage = (step) => typeof step.type === "string" && step.type.startsWith("page_");
/** @param {Fields} step */
const needsVerification = (step) =>
  step.type !== undefined && !isReadAction(step) && step.type !== "page_open";

/** @param {Fields} target */
function tabKey({ browserId, windowId, tabId, tabIndex, index }) {
  if (typeof windowId === "number") {
    if (tabId === undefined || tabId === null) {
      return `win:${windowId}:index:${String(tabIndex ?? index)}`;
    }
    return `win:${windowId}:id:${JSON.stringify(tabId)}`;
  }
  return JSON.stringify([browserId, tabId]);
}

const routeKeys = ["windowId", "browserId", "tabId", "tabIndex"];

/** @param {Fields} base @param {Fields} override @returns {Fields} */
function mergeDefined(base, override) {
  /** @type {Fields} */
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

/** @param {Fields[]} sources @returns {Fields} */
function mergeRouteFields(...sources) {
  /** @type {Fields} */
  const route = {};
  for (const source of sources) {
    for (const key of routeKeys) {
      const value = source[key];
      if (value !== undefined && value !== null) {
        route[key] = value;
      }
    }
  }
  return route;
}

/** @param {Fields} item */
function windowOwner(item) {
  if (typeof item.pid === "number") {
    return `pid:${item.pid}`;
  }
  if (typeof item.bundleId === "string" && item.bundleId !== "") {
    return `bundle:${item.bundleId}`;
  }
  const app = item.app ?? item.appName;
  return typeof app === "string" && app !== "" ? `app:${app}` : undefined;
}

/** @param {Fields} result @param {unknown} request */
function listFilterScope(result, request) {
  if (result.tool !== "macuse_list") {
    return { filtered: false, browserFiltered: false };
  }
  const input = fields(request);
  const filtered = result.filtered === true || input.query !== undefined;
  const browserFiltered =
    filtered ||
    result.browserFiltered === true ||
    input.app !== undefined ||
    input.pid !== undefined;
  return { filtered, browserFiltered };
}

/** @param {"migrated" | "restarted"} reason @param {string | null} [fromHostId] @returns {RuntimeTargets} */
export function createRuntimeTargets(reason, fromHostId) {
  /** @type {Set<string>} */
  const listed = new Set();
  /** @type {Set<string>} */
  const verified = new Set();
  /** @type {Map<number, string>} */
  const windowOwners = new Map();
  /** @type {string | undefined} */
  let singleBrowser;
  const migrated = reason === "migrated";
  const prefix = migrated
    ? `This session moved from ${fromHostId ?? "another Mac"}.`
    : "This session restarted on this Mac. Earlier handles are invalid.";
  /** @param {string} message @returns {{code: "wrong_host" | "stale_snapshot", message:string}} */
  const refuse = (message) => ({
    code: migrated ? "wrong_host" : "stale_snapshot",
    message: `${prefix} ${message}`,
  });

  /** @param {string} key @param {boolean} confirmed */
  function remember(key, confirmed) {
    listed.add(key);
    if (confirmed) {
      verified.add(key);
    }
  }

  /** @param {Fields} item */
  function trackWindowOwner(item) {
    const owner = windowOwner(item);
    if (typeof item.windowId !== "number" || owner === undefined) {
      return;
    }
    const { windowId } = item;
    const prior = windowOwners.get(windowId);
    if (prior !== undefined && prior !== owner) {
      verified.delete(`windowId:${windowId}`);
      const start = `win:${windowId}:`;
      for (const entry of verified) {
        if (entry.startsWith(start)) {
          verified.delete(entry);
        }
      }
      for (const entry of listed) {
        if (entry.startsWith(start)) {
          listed.delete(entry);
        }
      }
    }
    windowOwners.set(windowId, owner);
  }

  /** @param {Fields} item @param {boolean} filtered */
  function reconcileWindowTabs(item, filtered) {
    const { windowId } = item;
    if (filtered || typeof windowId !== "number") {
      return;
    }
    const browser = fields(item.browser);
    if (browser.truncated !== false || !isUnknownArray(browser.tabs)) {
      return;
    }
    const windowPrefix = `win:${windowId}:`;
    const indexPrefix = `${windowPrefix}index:`;
    const fresh = new Set(records(browser.tabs).map((tab) => tabKey({ ...tab, windowId })));
    for (const entry of verified) {
      if (entry.startsWith(windowPrefix) && (entry.startsWith(indexPrefix) || !fresh.has(entry))) {
        verified.delete(entry);
      }
    }
    for (const entry of listed) {
      if (entry.startsWith(windowPrefix) && !fresh.has(entry)) {
        listed.delete(entry);
      }
    }
  }

  /** @param {Fields} result @param {unknown} request */
  function recordInventory(result, request) {
    const observed = result.tool === "macuse_observe";
    const { filtered, browserFiltered } = listFilterScope(result, request);
    const windows = observed ? [{ ...result, ...fields(result.window) }] : records(result.windows);
    for (const item of windows) {
      trackWindowOwner(item);
      reconcileWindowTabs(item, filtered);
    }
    for (const item of [...windows, ...records(result.apps), ...records(result.displays)]) {
      if (result.tabsOnly !== true) {
        for (const key of nativeKeys) {
          if (typeof item[key] === "number") {
            remember(`${key}:${item[key]}`, observed);
          }
        }
      }
      for (const tab of records(fields(item.browser).tabs)) {
        listed.add(tabKey({ ...tab, windowId: item.windowId }));
      }
    }
    recordBrowsers(result, browserFiltered);
  }

  /** @param {Fields} result @param {boolean} browserFiltered */
  function recordBrowsers(result, browserFiltered) {
    if (!isUnknownArray(result.browsers)) {
      return;
    }
    const browsers = records(result.browsers);
    if (!browserFiltered) {
      const id = browsers[0]?.browserId;
      singleBrowser = browsers.length === 1 && typeof id === "string" ? id : undefined;
    }
    for (const { browserId, tabs } of browsers) {
      if (typeof browserId !== "string") {
        continue;
      }
      if (browserFiltered && singleBrowser !== undefined && browserId !== singleBrowser) {
        singleBrowser = undefined;
      }
      listed.add(`browserId:${browserId}`);
      for (const tab of records(tabs)) {
        listed.add(tabKey({ ...tab, browserId }));
      }
    }
  }

  /** @param {Fields} target */
  function forgetTab(target) {
    const key = tabKey(target);
    listed.delete(key);
    verified.delete(key);
    // Closing a Safari tab shifts every later index in that window.
    if (typeof target.windowId === "number" && typeof target.tabIndex === "number") {
      const start = `win:${target.windowId}:index:`;
      for (const entry of listed) {
        if (entry.startsWith(start) && Number(entry.slice(start.length)) >= target.tabIndex) {
          listed.delete(entry);
          verified.delete(entry);
        }
      }
    }
  }

  /** @param {Fields} step */
  function closeMayHaveDispatched(step) {
    return (
      step.status === "unknown" ||
      (isObject(step.error) && step.error.code === "unknown_outcome") ||
      step.dispatched !== false
    );
  }

  /** @param {Fields} result @param {unknown} request */
  function recordPages(result, request) {
    const input = fields(request);
    /** @type {unknown[]} */
    let requested = [];
    if (isUnknownArray(input.actions)) {
      requested = input.actions;
    } else if (isObject(input.action)) {
      requested = [input.action];
    }
    for (const [index, step] of records(result.steps).entries()) {
      /** @type {Fields} */
      const target = {
        ...result,
        ...step,
      };
      for (const key of routeKeys) {
        delete target[key];
      }
      Object.assign(target, mergeRouteFields(input, result, fields(requested[index]), step));
      if (step.type === "page_close" || step.type === "close_tab") {
        if (closeMayHaveDispatched(step)) {
          forgetTab(target);
        }
        continue;
      }
      if (step.status !== "ok") {
        continue;
      }
      if (step.type === "page_open" || step.type === "page_read") {
        trackWindowOwner(target);
        if (typeof target.browserId === "string") {
          listed.add(`browserId:${target.browserId}`);
        }
        if (hasTab(target)) {
          remember(tabKey(target), true);
        }
      }
    }
  }

  /** @param {Fields} target @param {boolean} opened */
  function checkTarget(target, opened) {
    const page = isPage(target);
    const tab = hasTab(target);
    const pageTab = page && tab;
    const keys = nativeKeys
      .filter((key) => target[key] !== undefined && !(key === "windowId" && pageTab))
      .map((key) => `${key}:${String(target[key])}`);
    if (typeof target.browserId === "string") {
      keys.push(`browserId:${target.browserId}`);
    }
    if (tab) {
      keys.push(tabKey(target));
    }
    if (keys.some((key) => !listed.has(key))) {
      return refuse(
        "Run macuse_list on this Mac first. Use the returned windowId or browserId and tab.",
      );
    }
    if (!needsVerification(target)) {
      return;
    }
    // PageTarget pins steps after page_open to the newly created tab.
    if (page && opened && !tab) {
      return;
    }
    if (tab ? !verified.has(tabKey(target)) : page && target.windowId === undefined) {
      return refuse("Run page_read on this tab before changing it.");
    }
    if (!pageTab && keys.some((key) => !verified.has(key))) {
      return refuse("Run macuse_observe on this target before changing it.");
    }
    return;
  }

  return {
    /** @param {Fields} result @param {unknown} [request] */
    recordResult(result, request) {
      if (result.tool === "macuse_list" || result.tool === "macuse_observe") {
        if (result.isError !== true) {
          recordInventory(result, request);
        }
      } else if (result.tool === "macuse_act") {
        recordPages(result, request);
      }
    },

    checkCall(tool, args) {
      if (!isObject(args) || !["macuse_act", "macuse_wait", "macuse_observe"].includes(tool)) {
        return { args };
      }
      const first = fields(actions(args)[0]);
      const page = isPage(first);
      const pin =
        page && args.windowId === undefined && args.browserId === undefined
          ? singleBrowser
          : undefined;
      const input = pin === undefined ? args : { ...args, browserId: pin };
      for (const selector of selectors(input)) {
        // A page batch addresses a tab, not its window as a native target.
        if (page && selector === input) {
          continue;
        }
        const target = selector.type === undefined ? selector : mergeDefined(input, selector);
        const inheritsTab =
          first.type === "page_open" &&
          selector.windowId === undefined &&
          selector.browserId === undefined;
        const failure = checkTarget(target, inheritsTab);
        if (failure !== undefined) {
          return failure;
        }
      }
      return { args: input };
    },
  };
}
