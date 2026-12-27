// Only the unpacked edition includes this implementation.
/** @typedef {{error:{code:string,message:string}, value?:never} | {value:unknown, error?:never}} EvalReply */
/** @typedef {((tabId: number, expression: string, timeoutMs?: number) => Promise<EvalReply>) & {readonly available?: () => Promise<boolean>}} Evaluator */

/** @returns {Promise<boolean>} */
async function canEvaluate() {
  try {
    const api = chrome.userScripts;
    if (typeof api.execute !== "function" || typeof api.getScripts !== "function") {
      return false;
    }
    await api.getScripts();
    return true;
  } catch {
    return false;
  }
}

/** @param {string} expression */
function buildCode(expression) {
  return `(async () => {
  try {
    const __macuseRaw = (await (
${expression}
));
    const __macuseVal = __macuseRaw === undefined ? null : __macuseRaw;
    try {
      const __macuseJson = JSON.stringify(__macuseVal);
      if (__macuseJson === undefined) {
        return { ok: false, code: "action_failed", message: "page_eval result must be JSON-serializable." };
      }
      return { result: JSON.parse(__macuseJson) };
    } catch (error) {
      return {
        ok: false,
        code: "action_failed",
        message: "page_eval result is not JSON-serializable: " + (error instanceof Error ? error.message : String(error)),
      };
    }
  } catch (error) {
    return {
      ok: false,
      code: "action_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
})()`;
}

// Runtime errors are caught inside buildCode. A missing frame result leaves effects unknown
// unless Chromium rejected the script before it could run.
/** @param {unknown} error @returns {EvalReply} */
function executionFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  const syntax =
    (error instanceof Error && error.name === "SyntaxError") ||
    /^(?:Uncaught )?SyntaxError:/iu.test(message);
  return { error: { code: syntax ? "action_failed" : "unknown_outcome", message } };
}

/** @param {number} tabId @param {string} expression @param {Promise<never>} deadline @returns {Promise<EvalReply>} */
async function executeExpression(tabId, expression, deadline) {
  try {
    // The namespace can remain cached after the user revokes Allow User Scripts.
    await Promise.race([chrome.userScripts.getScripts(), deadline]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return { error: { code: "action_failed", message: "page_eval timed out before dispatch." } };
    }
    return {
      error: {
        code: "permission_denied",
        message:
          "page_eval requires Chromium 135+ and user script access. Check Allow User Scripts in Macuse extension details (138+) or Developer mode (135–137).",
      },
    };
  }
  if (typeof chrome.userScripts.execute !== "function") {
    return {
      error: { code: "unsupported_action", message: "page_eval requires Chromium 135 or newer." },
    };
  }
  try {
    const [frame] = await Promise.race([
      chrome.userScripts.execute({
        target: { tabId },
        world: "USER_SCRIPT",
        js: [{ code: buildCode(expression) }],
      }),
      deadline,
    ]);
    if (typeof frame?.error === "string" && frame.error !== "") {
      return executionFailure(frame.error);
    }
    return { value: /** @type {unknown} */ (frame?.result) };
  } catch (error) {
    return executionFailure(error);
  }
}

/** @param {number} tabId @param {string} expression @param {number} [timeoutMs] */
async function runEvaluate(tabId, expression, timeoutMs) {
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    return {
      error: {
        code: "invalid_argument",
        message: "page_eval timeoutMs must be a positive safe integer.",
      },
    };
  }
  /** @type {PromiseWithResolvers<never>} */
  const deadline = Promise.withResolvers();
  const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const expire = () =>
    deadline.reject(
      new DOMException("page_eval timed out before returning a result.", "TimeoutError"),
    );
  timeout?.addEventListener("abort", expire);
  try {
    return await executeExpression(tabId, expression, deadline.promise);
  } finally {
    timeout?.removeEventListener("abort", expire);
  }
}

/** @type {Evaluator} */
export const evaluate = Object.assign(runEvaluate, { available: canEvaluate });
