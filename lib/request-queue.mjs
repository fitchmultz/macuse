import { isObject, isUnknownArray } from "./guards.mjs";
import { maxActions } from "./tool-schema.mjs";

const readMethods = new Set(["wait", "list", "observe", "focus_next"]);
const readActions = new Set([
  "read_rows",
  "read_text",
  "find_text",
  "read_value",
  "page_read",
  "page_wait",
]);

/** @param {unknown} action */
export function isReadAction(action) {
  return isObject(action) && typeof action.type === "string" && readActions.has(action.type);
}

/** @param {unknown} params */
function isReadBatch(params) {
  if (!isObject(params)) {
    return false;
  }
  const { actions, action } = params;
  if (actions !== undefined) {
    return (
      action === undefined &&
      isUnknownArray(actions) &&
      actions.length > 0 &&
      actions.length <= maxActions &&
      actions.every(isReadAction)
    );
  }
  // Direct RPC callers can also send a single object or a flat action name.
  return typeof action === "string" ? readActions.has(action) : isReadAction(action);
}

/** @param {string} method @param {unknown} params @returns {"shared" | "exclusive"} */
export function requestAccess(method, params) {
  if (method === "browser_page") {
    return isObject(params) && params.mutating === false ? "shared" : "exclusive";
  }
  const shared = method === "act" ? isReadBatch(params) : readMethods.has(method);
  return shared ? "shared" : "exclusive";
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
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const abort = () => {
        this.#pending.delete(item);
        const reason = /** @type {unknown} */ (signal?.reason);
        reject(reason);
        this.#drain();
      };
      const run = async () => {
        try {
          return await task();
        } finally {
          this.#active--;
          this.#exclusive = false;
          this.#drain();
        }
      };
      const item = {
        exclusive: access !== "shared",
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
      this.#exclusive = item.exclusive;
      this.#active++;
      item.start();
    }
  }
}
