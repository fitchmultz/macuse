// Inspections can pass waits, including waits queued behind earlier waits.
// Actions, reset and stop join both operations.
export class RequestQueue {
  /** @type {Promise<unknown>} */
  #tail = Promise.resolve();
  /** @type {Promise<unknown> | undefined} */
  #wait;
  #starting = Promise.resolve();

  /**
   * @template T
   * @param {string} method
   * @param {(dispatched: () => void) => Promise<T>} task
   */
  enqueue(method, task) {
    const ready =
      method === "list" || method === "observe" || this.#wait === undefined
        ? this.#tail
        : Promise.all([this.#tail, this.#wait]);
    const result = ready.then(async () => {
      // Serialize only startup and dispatch, so cold calls share one helper.
      const previous = this.#starting;
      /** @type {PromiseWithResolvers<void>} */
      const started = Promise.withResolvers();
      this.#starting = started.promise;
      await previous;
      try {
        return await task(started.resolve);
      } finally {
        started.resolve();
      }
    });
    const complete = () => {
      if (this.#wait === done) {
        this.#wait = undefined;
      }
    };
    const done = result.then(complete, complete);
    if (method === "wait") {
      this.#wait = done;
    } else {
      this.#tail = done;
    }
    return result;
  }
}
