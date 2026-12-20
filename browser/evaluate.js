// Only the unpacked edition includes this implementation.
/** @typedef {{error:{code:string,message:string}, value?:never} | {value:unknown, error?:never}} EvalReply */
/** @typedef {((tabId: number, expression: string) => Promise<EvalReply>) & {readonly available?: () => Promise<boolean>}} Evaluator */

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

/** @param {number} tabId @param {string} expression @returns {Promise<EvalReply>} */
async function runEvaluate(tabId, expression) {
  try {
    // The namespace can remain cached after the user revokes Allow User Scripts.
    await chrome.userScripts.getScripts();
  } catch {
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
  const [frame] = await chrome.userScripts.execute({
    target: { tabId },
    world: "USER_SCRIPT",
    js: [{ code: buildCode(expression) }],
  });
  if (typeof frame?.error === "string" && frame.error !== "") {
    return { error: { code: "action_failed", message: frame.error } };
  }
  return { value: /** @type {unknown} */ (frame?.result) };
}

/** @type {Evaluator} */
export const evaluate = Object.assign(runEvaluate, { available: canEvaluate });
