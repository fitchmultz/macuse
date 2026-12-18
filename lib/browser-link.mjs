import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";
import { fromBrowser, linkDirectory, readFrames, toBrowser } from "./browser-wire.mjs";
import { isObject, isUnknownArray } from "./guards.mjs";
import { isReadAction } from "./request-queue.mjs";

/** @typedef {Record<string,unknown>} Message */
/** @typedef {{browserId: string, socket: Socket}} Link */

/** @param {string} directory @param {string} browserId @param {AbortSignal} signal */
async function connect(directory, browserId, signal) {
  const socket = new Socket();
  socket.on("error", () => socket.destroy());
  try {
    await once(socket.connect(join(directory, `${browserId}.sock`)), "connect", { signal });
    return { browserId, socket };
  } catch (error) {
    socket.destroy();
    // A killed host can leave a socket behind. Only its owner may remove it.
    if (isObject(error) && (error.code === "ECONNREFUSED" || error.code === "ENOENT")) {
      return;
    }
    throw error;
  }
}

/** @param {string | undefined} wanted @param {AbortSignal} signal @returns {Promise<Link[]>} */
async function connections(wanted, signal) {
  signal.throwIfAborted();
  const directory = await linkDirectory(false).catch((/** @type {unknown} */ error) => {
    if (isObject(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  });
  if (directory === undefined) {
    return [];
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const ids = entries
    .filter((entry) => entry.isSocket() && /^[a-f0-9]{16}\.sock$/u.test(entry.name))
    .map(({ name }) => name.slice(0, -5))
    .filter((id) => wanted === undefined || wanted === id);
  const results = await Promise.allSettled(ids.map((id) => connect(directory, id, signal)));
  const links = results.flatMap((result) =>
    result.status === "fulfilled" && result.value !== undefined ? [result.value] : [],
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed !== undefined) {
    for (const { socket } of links) {
      socket.destroy();
    }
    throw new Error("Cannot connect to browser.", { cause: failed.reason });
  }
  return links;
}

/** @param {Socket} socket @param {string} id @param {AbortSignal} signal @returns {Promise<Message>} */
function receive(socket, id, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => socket.destroy();
    signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Browser disconnected."));
    });
    readFrames(socket, fromBrowser, (replyId, { id: _id, ...reply }) => {
      if (replyId === id) {
        resolve(reply);
      } else {
        socket.destroy();
      }
    });
  });
}

/** @param {Message} reply @param {string | undefined} tabId */
function validReply(reply, tabId) {
  if (
    reply.tabId !== undefined &&
    (typeof reply.tabId !== "string" || (tabId !== undefined && reply.tabId !== tabId))
  ) {
    return false;
  }
  const { error } = reply;
  if (error !== undefined) {
    return (
      isObject(error) &&
      typeof error.code === "string" &&
      typeof error.message === "string" &&
      typeof reply.dispatched === "boolean"
    );
  }
  return typeof reply.tabId === "string" && reply.tabId.length > 0;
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
  const timeout =
    signal.aborted &&
    signal.reason instanceof DOMException &&
    signal.reason.name === "TimeoutError";
  return {
    dispatched,
    error: {
      code: timeout ? "timeout" : "action_failed",
      message: signal.aborted
        ? "Browser request cancelled or timed out."
        : "Browser connection failed or returned an invalid reply.",
    },
  };
}

/** @param {Link} link @param {string | undefined} tabId @param {Message} step @param {AbortSignal} signal @returns {Promise<Message>} */
async function exchange({ browserId, socket }, tabId, step, signal) {
  let dispatched = false;
  try {
    const id = randomUUID();
    const body = Buffer.from(JSON.stringify({ id, tabId, step }));
    if (body.length > toBrowser) {
      return {
        browserId,
        dispatched,
        error: {
          code: "invalid_argument",
          message: "Browser request exceeds Chrome’s 1 MiB native messaging limit.",
        },
      };
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    // Match NativeClient: getters and toJSON can change which action is sent.
    const wire = /** @type {unknown} */ (JSON.parse(body.toString("utf8")));
    if (!isObject(wire) || !isObject(wire.step)) {
      throw new Error("Invalid browser request.");
    }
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
    if (!listing && !validReply(reply, tabId)) {
      throw new Error("Invalid browser reply.");
    }
    return { ...reply, browserId };
  } catch {
    return { browserId, ...failure(signal, dispatched) };
  } finally {
    socket.destroy();
  }
}

/** @param {string | undefined} browserId @param {string | undefined} tabId @param {Message} step @param {AbortSignal} signal @returns {Promise<Message>} */
export async function sendBrowserStep(browserId, tabId, step, signal) {
  try {
    const links = await connections(browserId, signal);
    const [link] = links;
    if (link === undefined) {
      return {
        dispatched: false,
        error: {
          code: "target_not_found",
          message:
            "No matching browser connected. Run macuse browser install, load the extension in the intended profile, then list browser tabs again.",
        },
      };
    }
    if (links.length > 1) {
      for (const { socket } of links) {
        socket.destroy();
      }
      return {
        dispatched: false,
        error: {
          code: "ambiguous_target",
          message:
            "Multiple browsers connected. Specify browserId from macuse_list with includeBrowserTabs.",
        },
      };
    }
    return await exchange(link, tabId, step, signal);
  } catch {
    return failure(signal, false);
  }
}

/** @param {unknown} value @returns {value is Message & {title:string,url:string}} */
function isTab(value) {
  return (
    isObject(value) &&
    typeof value.tabId === "string" &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    typeof value.selected === "boolean" &&
    Number.isInteger(value.index) &&
    Number.isInteger(value.browserWindowId)
  );
}

/** @param {Message} params @param {AbortSignal} signal */
export async function listBrowsers(params, signal) {
  const timeout = typeof params.timeoutMs === "number" ? params.timeoutMs : 10_000;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const links = await connections(undefined, budget);
  const replies = await Promise.all(
    links.map((link) => exchange(link, undefined, { type: "page_tabs" }, budget)),
  );
  signal.throwIfAborted();
  const query =
    typeof params.query === "string" ? params.query.normalize().toLocaleLowerCase() : "";
  const matches = (/** @type {string} */ value) => {
    const candidate = value.normalize().toLocaleLowerCase();
    switch (params.matchMode) {
      case "prefix":
        return candidate.startsWith(query);
      case "exact":
        return candidate === query;
      default:
        return candidate.includes(query);
    }
  };
  return replies.flatMap(({ browserId, browser, tabs }) => {
    if (
      typeof browserId !== "string" ||
      typeof browser !== "string" ||
      !isUnknownArray(tabs) ||
      !tabs.every(isTab)
    ) {
      return [];
    }
    if (matches(browser)) {
      return [{ browserId, browser, tabs }];
    }
    const filtered = tabs.filter((item) => matches(item.title) || matches(item.url));
    return filtered.length === 0 ? [] : [{ browserId, browser, tabs: filtered }];
  });
}
