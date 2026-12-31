import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { MacuseSession } from "../../lib/macuse-session.mjs";

export const url = "https://example.test/ready";
export const open = { type: "page_open", url };
export const navigate = { type: "page_navigate", url };
export const close = { type: "page_close" };
export const show = { type: "page_show" };
export const returnTab = { type: "page_return" };
export const enterCode = { type: "page_enter_code", target: { ref: "field-1" } };
export const read = { type: "page_read" };
export const wait = { type: "page_wait", url: "/ready" };
export const click = { type: "page_click", target: { ref: "button-1" } };
export const mark = {
  type: "page_eval",
  expression: "({ title: document.title, marks: [++document.marks, null] })",
};
export const windowId = 42;
export const tabId = "175";
export const pinned = { windowId, tabId };

/**
 * Minimal SessionNativeClient stub with a single call handler.
 * @param {import("../../lib/macuse-session.mjs").SessionNativeClient["call"]} call
 * @returns {import("../../lib/macuse-session.mjs").SessionNativeClient}
 */
export function stubNativeClient(call) {
  return {
    call,
    reset: async () => ({}),
    stop: async () => undefined,
    status: () => ({ running: false, activeRequests: 0 }),
  };
}

/**
 * Replace only the Apple Events boundary, running the exact serialized script on
 * each call against the same isolated page document.
 * @param {Record<string, unknown>} [transport]
 * @returns {{
 *   session: MacuseSession,
 *   nativeClient: import("../../lib/macuse-session.mjs").SessionNativeClient,
 *   document: { URL: string, location: { href: string }, title: string, marks: number },
 *   calls: Record<string, unknown>[],
 * }}
 */
export function createAppleEventsFixture(transport = {}) {
  const location = { href: url };
  const document = { URL: url, location, title: "Fixture", marks: 0 };
  const page = createContext({ document, location }, { codeGeneration: { strings: false } });
  runInContext("window = globalThis; document.defaultView = window", page);
  /** @type {Record<string, unknown>[]} */
  const calls = [];
  /** @type {import("../../lib/macuse-session.mjs").SessionNativeClient} */
  const nativeClient = {
    async call(method, params) {
      calls.push({ method, ...params });
      assert.equal(method, "browser_page");
      assert.ok(typeof params["script"] === "string");
      const reply = /** @type {unknown} */ (runInContext(params["script"], page));
      assert.ok(typeof reply === "string");
      return {
        ...transport,
        reply,
        tabId,
        tabIndex: 2,
        browserTabChanged: false,
        focusChanged: false,
        userFocusChanged: false,
      };
    },
    async reset() {
      return {};
    },
    async stop() {
      calls.push({ method: "stop" });
    },
    status: () => ({ running: false, activeRequests: 0 }),
  };
  return { session: new MacuseSession({ nativeClient }), nativeClient, document, calls };
}
