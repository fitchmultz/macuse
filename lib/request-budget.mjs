// Node turns delays above 2^31-1 into 1 ms (https://nodejs.org/api/timers.html).
export const MAX_TIMEOUT_MS = 2_147_483_647;

const noop = () => undefined;
const timeoutError = () =>
  new DOMException("The operation was aborted due to timeout", "TimeoutError");

/** @param {AbortSignal} parent @param {number} [timeoutMs] */
export function requestBudget(parent, timeoutMs) {
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
    throw new RangeError("timeoutMs must be a nonnegative safe integer.");
  }
  const start = performance.now();
  // Subtract elapsed time instead of adding to a potentially maximum safe integer.
  const remainingMs = () => (timeoutMs ?? Infinity) - Math.floor(performance.now() - start);
  if (timeoutMs === undefined || parent.aborted) {
    return { signal: parent, remainingMs, [Symbol.dispose]: noop };
  }
  if (timeoutMs === 0) {
    return { signal: AbortSignal.abort(timeoutError()), remainingMs, [Symbol.dispose]: noop };
  }
  const controller = new AbortController();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const stop = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      parent.removeEventListener("abort", stop);
    }
  };
  // Re-arm only the timer, never the request, and charge late wakes to the same budget.
  const wake = () => {
    const remaining = remainingMs();
    if (remaining <= 0) {
      timer = undefined;
      parent.removeEventListener("abort", stop);
      controller.abort(timeoutError());
    } else {
      timer = setTimeout(wake, Math.min(MAX_TIMEOUT_MS, remaining)).unref();
    }
  };
  parent.addEventListener("abort", stop, { once: true });
  timer = setTimeout(wake, Math.min(MAX_TIMEOUT_MS, timeoutMs)).unref();
  return {
    signal: AbortSignal.any([parent, controller.signal]),
    remainingMs,
    [Symbol.dispose]: stop,
  };
}
