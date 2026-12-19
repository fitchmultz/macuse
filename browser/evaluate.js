// Only the unpacked edition includes this implementation.
/** @param {number} tabId @param {string} expression */
export async function evaluate(tabId, expression) {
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
    js: [{ code: `(async () => ({ result: (await (\n${expression}\n)) ?? null }))()` }],
  });
  return { value: /** @type {unknown} */ (frame?.result) };
}
