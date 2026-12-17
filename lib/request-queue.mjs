const reads = new Set(["inspect", "wait", "read", "list", "observe"]);

// Start the entire read prefix. The first writer holds back later reads until it settles.
export class RequestQueue {
  /** @readonly @type {Set<{exclusive: boolean, start: () => void}>} */
  #pending = new Set();
  #active = 0;
  #exclusive = false;

  /**
   * @template T
   * @param {string} method
   * @param {() => Promise<T>} task
   * @param {AbortSignal} [signal]
   * @returns {Promise<T>}
   */
  enqueue(method, task, signal) {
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
        exclusive: !reads.has(method),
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
