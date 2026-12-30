import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, readdir, stat } from "node:fs/promises";
import { Socket } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import manifest from "../browser/manifest.json" with { type: "json" };
import { pageActionNames } from "./browser-actions.mjs";
import { refreshBrowserHost, storeVersion } from "./browser-install.mjs";
import {
  fromBrowser,
  linkDirectory,
  manifestVersion,
  readFrames,
  toBrowser,
} from "./browser-wire.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { requestBudget } from "./request-budget.mjs";
import { isReadAction } from "./request-queue.mjs";

/** @typedef {Record<string,unknown>} Message */
/** @typedef {{browserId: string, path: string}} Endpoint */
/** @typedef {Endpoint & {socket: Socket}} Link */
/** @typedef {{code:string, message:string}} LinkError */
/** @typedef {{browserId:string, error:LinkError}} Unavailable */

/** @param {Endpoint} endpoint @param {AbortSignal} signal @returns {Promise<Link | Unavailable | undefined>} */
async function connect({ browserId, path }, signal) {
  /** @type {Socket | undefined} */
  let socket;
  try {
    signal.throwIfAborted();
    const link = new Socket();
    socket = link;
    link.on("error", () => link.destroy());
    await once(link.connect(path), "connect", { signal });
    return { browserId, path, socket: link };
  } catch (error) {
    socket?.destroy();
    // Only the host removes its socket. Darwin may refuse a live host's full backlog.
    // https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/uipc_usrreq.c
    const code = isObject(error) && typeof error["code"] === "string" ? error["code"] : undefined;
    if (!signal.aborted && (code === "ECONNREFUSED" || code === "ENOENT")) {
      return;
    }
    if (!signal.aborted && code !== undefined) {
      return {
        browserId,
        error: { code: "action_failed", message: `Browser connection failed (${code}).` },
      };
    }
    return { browserId, error: failure(signal, false).error };
  }
}

/** @param {NodeJS.ErrnoException} error */
function ignoreMissing(error) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}

/** @param {Promise<void> | undefined} work @param {AbortSignal} signal */
async function raceAbort(work, signal) {
  if (work === undefined) {
    return;
  }
  signal.throwIfAborted();
  /** @type {PromiseWithResolvers<never>} */
  const aborted = Promise.withResolvers();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** @param {string | undefined} wanted @param {AbortSignal} signal @param {boolean} [refresh] */
async function endpoints(wanted, signal, refresh = true) {
  signal.throwIfAborted();
  if (refresh) {
    await raceAbort(refreshBrowserHost(), signal);
    signal.throwIfAborted();
  }
  const directory = await linkDirectory(false).catch(ignoreMissing);
  if (directory === undefined) {
    return [];
  }
  if (wanted !== undefined) {
    if (typeof wanted !== "string" || !/^[a-f0-9]{16}$/u.test(wanted)) {
      return [];
    }
    const path = join(directory, `${wanted}.sock`);
    // Preserve Dirent.isSocket(): don't follow a symlink to a different profile.
    const entry = await lstat(path).catch(ignoreMissing);
    return entry?.isSocket() === true ? [{ browserId: wanted, path }] : [];
  }
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isSocket() && /^[a-f0-9]{16}\.sock$/u.test(entry.name))
    .map(({ name }) => ({ browserId: name.slice(0, -5), path: join(directory, name) }));
}

/** @param {string | undefined} wanted @param {AbortSignal} signal @param {boolean} refresh */
async function connections(wanted, signal, refresh) {
  const profiles = await endpoints(wanted, signal, refresh);
  const results = await Promise.all(profiles.map((profile) => connect(profile, signal)));
  return {
    links: results.flatMap((result) =>
      result !== undefined && "socket" in result ? [result] : [],
    ),
    unavailable: results.flatMap((result) =>
      result !== undefined && "error" in result ? [result] : [],
    ),
  };
}

/** @param {Socket} socket @param {string} id @param {AbortSignal} signal @returns {Promise<Message>} */
function receive(socket, id, signal) {
  const abort = () => socket.destroy();
  signal.addEventListener("abort", abort, { once: true });
  return new Promise((resolve, reject) => {
    socket.once("close", () => {
      reject(new Error("Browser disconnected."));
    });
    readFrames(socket, fromBrowser, (replyId, { id: _id, ...reply }) => {
      if (replyId === id) {
        resolve(reply);
      } else {
        socket.destroy();
      }
    });
  }).finally(() => {
    signal.removeEventListener("abort", abort);
  });
}

/** @param {unknown} value @returns {value is string} */
function nonempty(value) {
  return typeof value === "string" && value.length > 0;
}

/** @param {unknown} error @returns {error is LinkError} */
function isLinkError(error) {
  return isObject(error) && nonempty(error["code"]) && nonempty(error["message"]);
}

/** @param {Message} reply @param {string | undefined} tabId */
function validReply(reply, tabId) {
  if (
    reply["tabId"] !== undefined &&
    (!nonempty(reply["tabId"]) || (tabId !== undefined && reply["tabId"] !== tabId))
  ) {
    return false;
  }
  const { error } = reply;
  if (error !== undefined) {
    return isLinkError(error) && typeof reply["dispatched"] === "boolean";
  }
  return nonempty(reply["tabId"]);
}

/** @param {AbortSignal} signal */
function timedOut(signal) {
  return (
    signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
  );
}

/** @type {WeakSet<object>} */
const transportDeadlineErrors = new WeakSet();

/** @param {unknown} error */
export function isTransportDeadlineError(error) {
  return isObject(error) && transportDeadlineErrors.has(error);
}

/** @param {AbortSignal} signal @param {boolean} dispatched */
function failure(signal, dispatched) {
  if (dispatched) {
    return {
      dispatched,
      error: {
        code: "unknown_outcome",
        message: "Browser reply lost. Inspect the tab before deciding what to do next.",
      },
    };
  }
  const error = {
    code: timedOut(signal) ? "timeout" : "action_failed",
    message: signal.aborted
      ? "Browser request cancelled or timed out."
      : "Browser connection failed or returned an invalid reply.",
  };
  if (signal.aborted) {
    transportDeadlineErrors.add(error);
  }
  return { dispatched, error };
}

/** @typedef {{browserId?: string | undefined, tabId?: string | undefined, supportsChunks?: boolean}} BrowserTarget */

export const oversizedRequest =
  "Encoded browser request exceeds the browser host's 64 MiB socket limit.";
const chunksUnsupported = {
  code: "unsupported_action",
  message:
    "This link did not confirm support for requests over 1 MiB. Update the Store extension or reload the unpacked extension, then list tabs again.",
};

/** @param {string} id @param {BrowserTarget} target @param {Message} step */
function browserRequest(id, { tabId, supportsChunks }, step) {
  const envelope = { id, tabId, step };
  // Observe the serialized type after getters and toJSON, not a second read of
  // the input. Only the step's own type counts, never a nested file or target.
  /** @type {unknown} */
  let serializedStep;
  /** @type {unknown} */
  let type;
  let json = JSON.stringify(envelope, function (key, /** @type {unknown} */ value) {
    if (this === envelope && key === "step") {
      serializedStep = value;
    } else if (this === serializedStep && key === "type") {
      type = value;
    }
    return value;
  });
  // The socket carries a single request. The host splits it into native frames.
  let bytes = Buffer.byteLength(json);
  if (bytes > fromBrowser) {
    return { error: { code: "invalid_argument", message: oversizedRequest } };
  }
  // Only page_read needs rewriting. Fall back to parsing for non-string
  // types (including boxed strings) and malformed envelopes.
  if (typeof type !== "string" || type === "page_read") {
    const wire = /** @type {unknown} */ (JSON.parse(json));
    if (!isObject(wire) || !isObject(wire["step"])) {
      throw new Error("Invalid browser request.");
    }
    type = wire["step"]["type"];
    if (type === "page_read") {
      // browser/worker.js spreads the page result, then dispatch, observeFocus and
      // receive add these fields. The two envelope braces become one separating comma.
      const reply = { tabId, browserTabChanged: false, browserFocusChanged: false, id };
      const overhead = Buffer.byteLength(JSON.stringify(reply)) - 1;
      wire["step"]["replyBytes"] = fromBrowser - overhead;
      json = JSON.stringify(wire);
      bytes = Buffer.byteLength(json);
      if (bytes > fromBrowser) {
        return { error: { code: "invalid_argument", message: oversizedRequest } };
      }
    }
  }
  if (supportsChunks !== true && bytes > toBrowser) {
    return { error: chunksUnsupported };
  }
  return { body: Buffer.from(json), step: { type } };
}

const execute = promisify(execFile);

/** @param {string} parent @param {string} listing */
function braveRenderer(parent, listing) {
  const rows = [...listing.matchAll(/^ *(\d+) +(\d+) +(.+)$/gmu)];
  const browser = rows.find((row) => row[1] === parent)?.[3];
  if (browser?.startsWith("/") !== true || !browser.endsWith(".app/Contents/MacOS/Brave Browser")) {
    return;
  }
  const renderers = new Set(
    rows
      .filter((row) => row[2] === parent && row[3]?.endsWith("Renderer)") === true)
      .map((row) => row[3]),
  );
  const [path] = renderers;
  if (renderers.size !== 1 || path === undefined) {
    return;
  }
  const versions = join(
    dirname(dirname(browser)),
    "Frameworks/Brave Browser Framework.framework/Versions",
  );
  // Chromium chooses the renderer suffix at launch (ChildProcessHost::GetChildPath).
  const helper =
    /^\d+(?:\.\d+)+\/Helpers\/(Brave Browser Helper \((?:Aperitif )?Renderer\))\.app\/Contents\/MacOS\/\1$/u;
  return path.startsWith(`${versions}/`) && helper.test(path.slice(versions.length + 1))
    ? path
    : undefined;
}

/** @param {string} path @param {string} listing */
function socketOwner(path, listing) {
  const hosts = [...listing.matchAll(/^p(\d+)$/gmu)];
  const host = hosts[0]?.[1];
  const parents = [...listing.matchAll(/^R(\d+)$/gmu)];
  const parent = parents[0]?.[1];
  if (
    hosts.length !== 1 ||
    host === undefined ||
    parents.length !== 1 ||
    parent === undefined ||
    Number(parent) <= 1 ||
    !listing.split("\n").includes(`n${path}`)
  ) {
    return;
  }
  return { host, parent };
}

// An in-place update can remove the running version's helpers while existing tabs still work.
// https://github.com/brave/brave-browser/issues/59560
/** @param {string} path @param {AbortSignal} signal */
async function missingBraveRenderer(path, signal) {
  const owner = await execute("/usr/sbin/lsof", ["-nP", "-a", "-U", "-FpcRn", path], { signal });
  const identity = socketOwner(path, owner.stdout);
  if (identity === undefined) {
    return false;
  }
  const { host, parent } = identity;
  // Darwin ps comm is the launch path (argv[0]), even after removal. Never request arguments.
  const children = await execute("/usr/bin/pgrep", ["-P", parent], { signal });
  const childPids = children.stdout.trim().split("\n");
  if (!childPids.includes(host)) {
    return false;
  }
  const pids = [parent, ...childPids].join(",");
  const listing = await execute("/bin/ps", ["-ww", "-p", pids, "-o", "pid=,ppid=,comm="], {
    signal,
  });
  const renderer = braveRenderer(parent, listing.stdout);
  if (renderer === undefined) {
    return false;
  }
  try {
    await stat(renderer);
    return false;
  } catch (error) {
    return isObject(error) && error["code"] === "ENOENT";
  }
}

/** @param {string} path @param {unknown} type @param {Message} reply @param {AbortSignal} signal */
async function explainNavigationFailure(path, type, reply, signal) {
  if (
    process.platform === "darwin" &&
    (type === "page_open" || type === "page_navigate") &&
    reply["dispatched"] === true &&
    nonempty(reply["tabId"]) &&
    isLinkError(reply["error"]) &&
    reply["error"].code === "unknown_outcome" &&
    (await missingBraveRenderer(path, signal).catch(() => false))
  ) {
    return {
      ...reply["error"],
      message:
        "Navigation outcome unknown. Brave’s running renderer helper is missing. Save your work, fully quit and reopen Brave, then list tabs again and inspect the target before another navigation.",
    };
  }
  return reply["error"];
}

/** @param {Link} link @param {BrowserTarget} target @param {Message} step @param {AbortSignal} signal @returns {Promise<Message & {browserId:string}>} */
async function exchange({ browserId, path, socket }, target, step, signal) {
  let dispatched = false;
  try {
    const id = randomUUID();
    const wire = browserRequest(id, target, step);
    if (wire.error !== undefined) {
      return { browserId, dispatched, error: wire.error };
    }
    const { body } = wire;
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    const listing = wire.step.type === "page_tabs";
    const mutating = !listing && !isReadAction(wire.step);
    signal.throwIfAborted();
    if (socket.destroyed) {
      throw new Error("Browser disconnected.");
    }
    socket.write(header);
    socket.write(body);
    dispatched = mutating;
    const reply = await receive(socket, id, signal);
    if (!listing && !validReply(reply, target.tabId)) {
      throw new Error("Invalid browser reply.");
    }
    if (reply["error"] !== undefined) {
      reply["error"] = await explainNavigationFailure(path, wire.step.type, reply, signal);
    }
    return { ...reply, browserId };
  } catch {
    return { browserId, ...failure(signal, dispatched) };
  } finally {
    socket.destroy();
  }
}

/** @param {BrowserTarget} target @param {Message} step @param {AbortSignal} signal @param {{refresh?: boolean}} [options] @returns {Promise<Message>} */
export async function sendBrowserStep(target, step, signal, { refresh = true } = {}) {
  try {
    const { links, unavailable } = await connections(target.browserId, signal, refresh);
    const [link] = links;
    if (link !== undefined && links.length === 1 && unavailable.length === 0) {
      return await exchange(link, target, step, signal);
    }
    for (const { socket } of links) {
      socket.destroy();
    }
    if (unavailable[0] !== undefined) {
      return { error: unavailable[0].error, dispatched: false };
    }
    if (link === undefined) {
      return {
        dispatched: false,
        error: {
          code: "target_not_found",
          message:
            "No matching browser connected. Open the intended profile and run macuse_list({includeBrowserTabs:true}) again for its current browserId. For initial setup, run /macuse-setup in Pi or node tools/macuse.mjs browser install from the checkout, then install from the Chrome Web Store listing or choose Load unpacked on the extensions page.",
        },
      };
    }
    return {
      dispatched: false,
      error: {
        code: "ambiguous_target",
        message:
          "Multiple browsers connected. Specify browserId from macuse_list with includeBrowserTabs.",
      },
    };
  } catch {
    return failure(signal, false);
  }
}

/** @param {unknown} value */
function optionalFlag(value) {
  return value === undefined || typeof value === "boolean";
}

/** @param {unknown} value @returns {value is Message & {title:string,url:string}} */
function isTab(value) {
  return (
    isObject(value) &&
    nonempty(value["tabId"]) &&
    typeof value["title"] === "string" &&
    typeof value["url"] === "string" &&
    typeof value["selected"] === "boolean" &&
    Number.isSafeInteger(value["index"]) &&
    Number(value["index"]) > 0 &&
    Number.isSafeInteger(value["browserWindowId"]) &&
    optionalFlag(value["discarded"]) &&
    optionalFlag(value["frozen"])
  );
}

/** @param {Message} params */
function browserQuery(params) {
  const query =
    typeof params["query"] === "string" ? params["query"].normalize().toLocaleLowerCase() : "";
  return (/** @type {string} */ value) => {
    const candidate = value.normalize().toLocaleLowerCase();
    switch (params["matchMode"]) {
      case "prefix":
        return candidate.startsWith(query);
      case "exact":
        return candidate === query;
      default:
        return candidate.includes(query);
    }
  };
}

/** @param {unknown} error @returns {LinkError} */
function inventoryError(error) {
  return isLinkError(error)
    ? { code: error.code, message: error.message }
    : { code: "action_failed", message: "Browser returned an invalid tab inventory." };
}

/** @param {Message} reply @param {string | undefined} requested */
function skippedBrowser({ browser, skipped }, requested) {
  return (
    skipped === true || (requested !== undefined && nonempty(browser) && browser !== requested)
  );
}

/** @param {Message} reply @returns {reply is Message & {browserId:string,browser:string,tabs:(Message & {title:string,url:string})[]}} */
function validInventory(reply) {
  return (
    reply["error"] === undefined &&
    nonempty(reply["browserId"]) &&
    nonempty(reply["browser"]) &&
    isUnknownArray(reply["tabs"]) &&
    reply["tabs"].every(isTab)
  );
}

// Keep historical sets fixed when the current schema gains actions. The boolean
// eval probe arrived with the second group, not with explicit action reports.
export const originalPageActions = new Set([
  "page_open",
  "page_navigate",
  "page_close",
  "page_read",
  "page_click",
  "page_fill",
  "page_select",
  "page_check",
  "page_wait",
]);
const addedWithEvalProbe = new Set(["page_scroll", "page_press", "page_upload", "page_eval"]);

/** @param {unknown} installation */
function expectedVersion(installation) {
  switch (installation) {
    case "store":
      return storeVersion;
    case "unpacked":
      return manifestVersion(manifest.version);
    default:
      return null;
  }
}

/** @param {string | null} actual @param {string | null} expected */
function versionSkew(actual, expected) {
  if (actual === null || expected === null) {
    return null;
  }
  // Chrome treats omitted trailing components as zeros.
  return actual.replace(/(?:\.0)+$/u, "") !== expected.replace(/(?:\.0)+$/u, "");
}

/** @param {Message} reply */
function capabilities({ extensionVersion, installation, supportedActions, pageEvalAvailable }) {
  const hasEvalProbe = typeof pageEvalAvailable === "boolean";
  const actions = pageActionNames.filter((name) => {
    if (name === "page_eval" && (pageEvalAvailable !== true || installation === "store")) {
      return false;
    }
    if (supportedActions === undefined) {
      return originalPageActions.has(name) || (hasEvalProbe && addedWithEvalProbe.has(name));
    }
    return isUnknownArray(supportedActions) && supportedActions.includes(name);
  });
  const actual = manifestVersion(extensionVersion);
  return {
    extensionVersion: actual,
    versionSkew: versionSkew(actual, expectedVersion(installation)),
    installation:
      installation === "store" || installation === "unpacked" ? installation : "unknown",
    supportedActions: actions,
    ...(hasEvalProbe ? { pageEvalAvailable: actions.includes("page_eval") } : {}),
  };
}

/** @param {string} action @param {ReturnType<typeof capabilities>} profile */
function unsupported(action, { extensionVersion, installation, versionSkew: skew }) {
  const expected = expectedVersion(installation);
  const reason =
    skew === true && extensionVersion !== null && expected !== null && action !== "page_eval"
      ? `Macuse ${extensionVersion} (expected ${expected}) does not report support for ${action}.`
      : `The linked Macuse extension did not confirm support for ${action}.`;
  let guidance;
  if (action === "page_eval") {
    const enable =
      "For the unpacked extension, turn on Macuse → Details → Allow User Scripts or reload it if already enabled.";
    if (installation === "store") {
      guidance = `The Chrome Web Store edition cannot run custom JavaScript. ${enable}`;
    } else if (installation === "unpacked") {
      guidance = enable;
    } else {
      guidance = `The extension edition is unknown. If it came from the Chrome Web Store, switch to the unpacked extension to run custom JavaScript. ${enable}`;
    }
  } else if (installation === "store") {
    guidance = "Update Macuse from the Chrome Web Store or switch to the unpacked extension.";
  } else if (installation === "unpacked") {
    guidance = "Reload the unpacked Macuse extension on the extensions page.";
  } else {
    guidance =
      "For the Chrome Web Store edition, check for updates. For unpacked, reload Macuse on the extensions page.";
  }
  return {
    code: "unsupported_action",
    message: `${reason} ${guidance} Run macuse_list({includeBrowserTabs:true}) again.`,
  };
}

/** @param {Message[]} actions @param {ReturnType<typeof capabilities>} profile */
function batchSupport(actions, profile) {
  // Chunk reassembly shipped with page_upload, including on workers predating
  // explicit action reports. A manifest version alone doesn't identify the running worker.
  const supportsChunks = profile.supportedActions.includes("page_upload");
  for (const action of actions) {
    const { type } = action;
    if (typeof type === "string" && !profile.supportedActions.includes(type)) {
      return { error: unsupported(type, profile) };
    }
    // Refuse known oversized batches before page_open or other earlier mutations.
    // The final envelope also includes the then-current timeout and pinned tab.
    if (!supportsChunks && Buffer.byteLength(JSON.stringify(action)) > toBrowser) {
      return { error: chunksUnsupported };
    }
  }
  return { supportsChunks };
}

/** @param {string | undefined} browserId @param {Message[]} actions @param {AbortSignal} signal @param {string} [tabId] */
export async function preflightBrowser(browserId, actions, signal, tabId) {
  const reply = await sendBrowserStep(
    { browserId },
    tabId === undefined ? { type: "page_tabs", capabilitiesOnly: true } : { type: "page_tabs" },
    signal,
  );
  if (!validInventory(reply)) {
    return {
      browserId: nonempty(reply["browserId"]) ? reply["browserId"] : browserId,
      error: inventoryError(reply["error"]),
    };
  }
  const support = batchSupport(actions, capabilities(reply));
  if (support.error !== undefined) {
    return { browserId: reply.browserId, error: support.error };
  }
  const tab = reply.tabs.find((item) => item["tabId"] === tabId);
  return { browserId: reply.browserId, url: tab?.url, supportsChunks: support.supportsChunks };
}

/** @param {string | undefined} requested @param {unknown} timeoutMs @param {AbortSignal} signal */
async function probeProfiles(requested, timeoutMs, signal) {
  const timeout = typeof timeoutMs === "number" ? timeoutMs : 10_000;
  if (!Number.isSafeInteger(timeout) || timeout < 0) {
    throw new RangeError("timeoutMs must be a nonnegative safe integer.");
  }
  const step =
    requested === undefined ? { type: "page_tabs" } : { type: "page_tabs", browser: requested };
  const profiles = await endpoints(undefined, signal);
  // Probe each profile independently. A stalled connect must not hold up healthy sockets.
  const replies = await Promise.allSettled(
    profiles.map(async (profile) => {
      using budget = requestBudget(signal, timeout);
      const link = await connect(profile, budget.signal);
      return link !== undefined && "socket" in link
        ? await exchange(link, {}, step, budget.signal)
        : link;
    }),
  );
  signal.throwIfAborted();
  return profiles.map(({ browserId }, index) => {
    const reply = replies[index];
    return reply?.status === "fulfilled"
      ? reply.value
      : { browserId, error: failure(signal, false).error };
  });
}

/** @param {Message} params @param {AbortSignal} signal */
export async function listBrowsers(params, signal) {
  const requested = typeof params["browser"] === "string" ? params["browser"] : undefined;
  const replies = await probeProfiles(requested, params["timeoutMs"], signal);
  const matches = browserQuery(params);
  const browsers = [];
  /** @type {Set<string>} */
  const connected = new Set();
  const unavailable = [];
  for (const reply of replies) {
    if (reply === undefined || skippedBrowser(reply, requested)) {
      continue;
    }
    if (!validInventory(reply)) {
      unavailable.push({ browserId: reply.browserId, error: inventoryError(reply.error) });
      continue;
    }
    const { browserId, browser, tabs } = reply;
    connected.add(browser);
    const matched = matches(browser)
      ? tabs
      : tabs.filter((item) => matches(item.title) || matches(item.url));
    if (matched.length > 0 || matches(browser)) {
      browsers.push({
        browserId,
        browser,
        tabs: matched,
        ...capabilities(reply),
      });
    }
  }
  return { browsers, unavailable, connected };
}
