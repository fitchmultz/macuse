import assert from "node:assert/strict";
import nodeTest from "node:test";
import { evaluate } from "../../browser/evaluate.js";
import { pageActionNames } from "../../lib/browser-actions.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

nodeTest(
  "page capabilities reflect browser support and whether the profile allows user scripts",
  async (t) => {
    const execute = t.mock.fn(async () => []);
    for (const [get, code] of /** @type {const} */ ([
      [() => undefined, "permission_denied"],
      [
        () => {
          throw new Error("Allow User Scripts is disabled");
        },
        "permission_denied",
      ],
      [
        () => ({
          execute,
          getScripts: () => {
            throw new Error("Access revoked");
          },
        }),
        "permission_denied",
      ],
      [() => ({ getScripts: async () => [] }), "unsupported_action"],
    ])) {
      const fx = await loadWorkerFixture(t, { userScriptsDescriptor: { get } });
      const inject = t.mock.fn(() => []);
      const query = t.mock.method(fx.tabs, "query");
      fx.setScriptImpl(inject);
      const probe = await workerReply(fx, undefined, { type: "page_tabs", capabilitiesOnly: true });
      assert.partialDeepStrictEqual(probe, { pageEvalAvailable: false, tabs: [] });
      assert.ok(isObject(probe) && isUnknownArray(probe["supportedActions"]));
      assert.ok(!probe["supportedActions"].includes("page_eval"));
      assert.equal(query.mock.callCount(), 0);
      assert.partialDeepStrictEqual(
        await workerReply(fx, "8", { type: "page_eval", expression: "42" }),
        { dispatched: false, error: { code } },
      );
      assert.equal(inject.mock.callCount(), 0);
    }
    assert.equal(execute.mock.callCount(), 0);
  },
);

nodeTest(
  "page_eval stays in the user-script world and keeps expression data inside the result",
  async (t) => {
    const fx = await loadWorkerFixture(t);
    const probe = await workerReply(fx, undefined, { type: "page_tabs", capabilitiesOnly: true });
    assert.partialDeepStrictEqual(probe, {
      browser: "Chrome",
      installation: "unpacked",
      pageEvalAvailable: true,
      tabs: [],
    });
    assert.ok(isObject(probe) && isUnknownArray(probe["supportedActions"]));
    assert.deepEqual(new Set(probe["supportedActions"]), new Set(pageActionNames));
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", {
        type: "page_eval",
        expression: "Promise.resolve({id:'page', tabId:'other'})",
      }),
      { id: "request", tabId: "8", result: { id: "page", tabId: "other" } },
    );
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", { type: "page_eval", expression: "undefined" }),
      { dispatched: true, result: null },
    );
    for (const expression of ["() => 1", "1n"]) {
      assert.partialDeepStrictEqual(await workerReply(fx, "8", { type: "page_eval", expression }), {
        dispatched: true,
        error: { code: "action_failed" },
      });
    }
    const execute = t.mock.fn(async () => [{ result: {} }]);
    fx.setEvalImpl(execute);
    assert.partialDeepStrictEqual(
      await workerReply(fx, "8", { type: "page_eval", expression: "42" }),
      { dispatched: true, error: { code: "unknown_outcome" } },
    );
    assert.partialDeepStrictEqual(execute.mock.calls[0]?.arguments, [
      { target: { tabId: 8 }, world: "USER_SCRIPT" },
    ]);
  },
);

nodeTest("page_eval rejects a timeout outside the browser's safe integer range", async () => {
  assert.partialDeepStrictEqual(await evaluate(1, "42", 1e16), {
    error: { code: "invalid_argument" },
  });
});
