// Node turns delays above 2^31-1 into 1 ms (https://nodejs.org/api/timers.html).
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** @param {AbortSignal} parent @param {number} [timeoutMs] */
export function requestBudget(parent, timeoutMs) {
  let signal = parent;
  const start = performance.now();
  // Subtract elapsed time instead of adding to a potentially maximum safe integer.
  const remainingMs = () => (timeoutMs ?? Infinity) - Math.floor(performance.now() - start);
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  if (timeoutMs !== undefined) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      throw new RangeError("timeoutMs must be a nonnegative safe integer.");
    }
    const controller = new AbortController();
    // Re-arm only the timer, never the request, and charge late wakes to the same budget.
    const wake = () => {
      const remaining = remainingMs();
      if (remaining <= 0) {
        controller.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
      } else {
        timer = setTimeout(wake, Math.min(MAX_TIMEOUT_MS, remaining)).unref();
      }
    };
    timer = setTimeout(wake, Math.min(MAX_TIMEOUT_MS, timeoutMs)).unref();
    signal = AbortSignal.any([parent, controller.signal]);
  }
  return { signal, remainingMs, [Symbol.dispose]: () => clearTimeout(timer) };
}
