// Keep one inspection at a time. Only a dispatched wait can be passed, and
// everything else (including actions, reset and stop) joins both operations.
export class RequestQueue {
  /** @type {Promise<unknown>} */
  #tail = Promise.resolve();
  /** @type {Promise<unknown>} */
  #wait = Promise.resolve();

  /**
   * @template T
   * @param {string} method
   * @param {(dispatched: () => void) => Promise<T>} task
   */
  enqueue(method, task) {
    const ready =
      method === "list" || method === "observe"
        ? this.#tail
        : Promise.all([this.#tail, this.#wait]);
    /** @type {PromiseWithResolvers<void>} */
    const started = Promise.withResolvers();
    const result = ready.then(() => task(started.resolve));
    const done = result.then(
      () => null,
      () => null,
    );
    if (method === "wait") {
      this.#wait = done;
      // Also release the queue if validation, startup or cancellation prevented dispatch.
      this.#tail = Promise.race([started.promise, done]);
    } else {
      this.#tail = done;
    }
    return result;
  }
}
