import { isObject, isUnknownArray } from "./guards.mjs";

// Matches native/Protocol.swift RPCRequest.isRead plus non-exclusive enqueue methods.
export const READ_METHODS = Object.freeze([
  "ping",
  "list",
  "observe",
  "snapshot",
  "screenshot",
  "record_status",
  "wait",
  "focus_next",
]);
export const READ_NATIVE_ACTIONS = Object.freeze([
  "read_rows",
  "read_text",
  "read_value",
  "find_text",
]);
const READ_PAGE_ACTIONS = Object.freeze(["page_read", "page_wait"]);

const readMethods = new Set(READ_METHODS);
const readNativeActions = new Set(READ_NATIVE_ACTIONS);
const readPageActions = new Set(READ_PAGE_ACTIONS);

/** @param {unknown} action */
export function isReadNativeAction(action) {
  return (
    isObject(action) && typeof action["type"] === "string" && readNativeActions.has(action["type"])
  );
}

/** @param {unknown} action */
export function isReadPageStep(action) {
  return (
    isObject(action) && typeof action["type"] === "string" && readPageActions.has(action["type"])
  );
}

/** @param {unknown} action */
export function isReadAction(action) {
  return isReadNativeAction(action) || isReadPageStep(action);
}

/** @param {string} type @param {boolean} allowPage */
function isReadActionName(type, allowPage) {
  return readNativeActions.has(type) || (allowPage && readPageActions.has(type));
}

/** @param {unknown} step @param {boolean} allowPage */
function isReadStep(step, allowPage) {
  return (
    isObject(step) && typeof step["type"] === "string" && isReadActionName(step["type"], allowPage)
  );
}

/** @param {unknown} params @param {boolean} allowPage */
function isReadBatch(params, allowPage) {
  if (!isObject(params)) {
    return false;
  }
  const { actions, action } = params;
  if (actions === undefined) {
    // Direct RPC callers can also send a single object or a flat action name.
    return typeof action === "string"
      ? isReadActionName(action, allowPage)
      : isReadStep(action, allowPage);
  }
  if (action !== undefined || !isUnknownArray(actions) || actions.length === 0) {
    return false;
  }
  return actions.every(isReadNativeAction) || (allowPage && actions.every(isReadPageStep));
}

/** @param {string} method @param {unknown} params @param {boolean} allowPage @returns {"shared" | "exclusive"} */
function classifyAccess(method, params, allowPage) {
  if (method === "browser_page") {
    return isObject(params) && params["mutating"] === false ? "shared" : "exclusive";
  }
  const shared = method === "act" ? isReadBatch(params, allowPage) : readMethods.has(method);
  return shared ? "shared" : "exclusive";
}

/** Strict native helper parity matching native/Protocol.swift.
 * @param {string} method @param {unknown} params @returns {"shared" | "exclusive"} */
export function requestAccess(method, params) {
  return classifyAccess(method, params, false);
}

/** Session-level concurrency including read-only page_read/page_wait batches.
 * @param {string} method @param {unknown} params @returns {"shared" | "exclusive"} */
export function sessionRequestAccess(method, params) {
  return classifyAccess(method, params, true);
}

// Start the entire read prefix. The first writer holds back later reads until it settles.
export class RequestQueue {
  /** @readonly @type {Set<{exclusive: boolean, start: () => void}>} */
  #pending = new Set();
  #active = 0;
  #exclusive = false;

  /**
   * @template T
   * @param {ReturnType<typeof requestAccess>} access
   * @param {() => Promise<T>} task
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  enqueue(access, task, signal) {
    if (signal?.aborted === true) {
      return Promise.reject(/** @type {unknown} */ (signal.reason));
    }
    const exclusive = access !== "shared";
    const run = async () => {
      this.#exclusive = exclusive;
      this.#active++;
      try {
        return await task();
      } finally {
        this.#active--;
        this.#exclusive = false;
        this.#drain();
      }
    };
    if (this.#active === 0 && this.#pending.size === 0) {
      return run();
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(item);
        const reason = /** @type {unknown} */ (signal?.reason);
        reject(reason);
        this.#drain();
      };
      const item = {
        exclusive,
        start: () => {
          signal?.removeEventListener("abort", abort);
          resolve(run());
        },
      };
      this.#pending.add(item);
      signal?.addEventListener("abort", abort, { once: true });
      this.#drain();
    });
  }

  #drain() {
    for (const item of this.#pending) {
      if (this.#exclusive || (item.exclusive && this.#active !== 0)) {
        return;
      }
      this.#pending.delete(item);
      item.start();
    }
  }
}
