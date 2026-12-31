import assert from "node:assert/strict";
import nodeTest from "node:test";
import {
  BACKGROUND_CONTEXT,
  NO_THING,
  ShareList,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { roamCodeRequester } from "../../roam/verification-code.ts";

const session = "session";
const person = (/** @type {string} */ role) => ({ role, party: { kind: "person", person: role } });

/**
 * @param {import("node:test").TestContext} t
 * @param {unknown[]} rows
 * @param {{ signal?: AbortSignal; principal?: string; onRead?: () => void }} [options]
 */
function promptScope(t, rows, { signal, principal = "worker", onRead } = {}) {
  let reads = 0;
  let watches = 0;
  const parent =
    signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
  const context = {
    ...parent,
    ...(signal === undefined ? {} : { abortSignal: signal }),
    telemetry: parent.telemetry,
    value: parent.value.bind(parent),
  };
  t.mock.method(context, "value", () => ({
    root(/** @type {(ctx: object) => unknown} */ fn) {
      return fn({
        principal: { kind: principal, session },
        get(/** @type {unknown} */ contract, /** @type {unknown} */ params) {
          assert.equal(contract, ShareList);
          assert.deepEqual(params, { workspace: session, thing: NO_THING });
          reads += 1;
          onRead?.();
          return {
            list: {
              watch: async () => {
                watches += 1;
                return {
                  value: { rows },
                  stop: async () => {
                    watches -= 1;
                  },
                };
              },
            },
          };
        },
      });
    },
  }));
  return { context, reads: () => reads, watches: () => watches };
}

/** @param {Promise<unknown>} result @param {RegExp} reason */
async function assertUnavailable(result, reason) {
  await assert.rejects(result, (/** @type {unknown} */ error) => {
    assert.ok(error instanceof Error);
    assert.equal(Reflect.get(error, "code"), "code_entry_unavailable");
    assert.match(error.message, reason);
    assert.match(error.message, /verified site, never in chat/u);
    assert.doesNotMatch(error.message, /001234|raw secret|\u202e/u);
    return true;
  });
}

nodeTest(
  "Roam private entry only reaches distinct, directly listed participants and uses safe host labels",
  async (t) => {
    const group = { party: { kind: "group", group: "team" }, role: "editor" };
    const roles = ["participant", "editor", "admin"];
    const scope = promptScope(t, [
      ...roles.map(person),
      group,
      person("viewer"),
      person("future-role"),
      person("participant"),
    ]);
    const signal = new AbortController().signal;
    /** @type {string[]} */
    const titles = [];
    const request = roamCodeRequester({
      async promptSecretAsAgents(
        /** @type {{ to: string[]; title: string; inputMode: string }} */ args,
      ) {
        assert.deepEqual(args.to, roles);
        assert.equal(args.inputMode, "numeric");
        assert.equal(scope.watches(), 0, "the share watch closes before prompting");
        titles.push(args.title);
        return { kind: "answered", value: "001234" };
      },
    });
    assert.ok(request);
    assert.equal(
      await request(" \na\u0000uth.\u202eexample\u2069\u200b\t", signal, scope.context),
      "001234",
    );
    assert.equal(await request("\u200b\u2060\u00ad", signal, scope.context), "001234");
    assert.deepEqual(titles, ["Sign-in code: auth.example", "Sign-in code: verified site"]);

    for (const empty of [
      promptScope(t, [group, person("viewer")]),
      promptScope(t, [person("admin")], { principal: "person" }),
    ]) {
      await assertUnavailable(
        request("auth.example", signal, empty.context),
        /No directly shared/u,
      );
      assert.equal(empty.watches(), 0);
    }
    await assertUnavailable(request("auth.example", signal, undefined), /active worker context/u);
    assert.equal(titles.length, 2);
    assert.equal(roamCodeRequester({}), undefined, "Official Roam lacks the private prompt API");
  },
);

nodeTest("Roam private-entry errors never disclose a code or raw provider error", async (t) => {
  const signal = new AbortController().signal;
  const secretError = () => {
    throw new Error("untrusted \u202e001234\nraw secret");
  };
  const scope = promptScope(t, [person("participant")]);
  for (const [kind, reason] of /** @type {const} */ ([
    ["declined", /declined/u],
    ["expired", /expired/u],
    ["closed", /closed/u],
    ["unknown", /unrecognized/u],
  ])) {
    const request = roamCodeRequester({
      promptSecretAsAgents: async () => ({ kind, value: "001234" }),
    });
    assert.ok(request);
    await assertUnavailable(request("auth.example", signal, scope.context), reason);
  }
  const promptFails = roamCodeRequester({ promptSecretAsAgents: secretError });
  assert.ok(promptFails);
  await assertUnavailable(promptFails("auth.example", signal, scope.context), /could not open/u);
  const lookupFails = promptScope(t, [person("admin")], { onRead: secretError });
  await assertUnavailable(
    promptFails("auth.example", signal, lookupFails.context),
    /could not read/u,
  );
  assert.equal(scope.watches(), 0);
});

nodeTest(
  "cancelling verification during recipient lookup closes the watch without prompting",
  async (t) => {
    const abort = new AbortController();
    const scope = promptScope(t, [person("participant")], { onRead: () => abort.abort() });
    const request = roamCodeRequester({
      promptSecretAsAgents: () => assert.fail("must not prompt after abort"),
    });
    assert.ok(request);
    assert.equal(await request("auth.example", abort.signal, scope.context), undefined);
    assert.equal(scope.watches(), 0);
    assert.equal(await request("auth.example", abort.signal, scope.context), undefined);
    assert.equal(scope.reads(), 1, "an already aborted call does not look up recipients");
  },
);

nodeTest("Roam private entry closes when either Macuse or the worker cancels", async (t) => {
  for (const cancelWorker of [true, false]) {
    const worker = new AbortController();
    const macuse = new AbortController();
    const { context } = promptScope(t, [person("editor")], { signal: worker.signal });
    const request = roamCodeRequester({
      async promptSecretAsAgents(
        /** @type {{ title: string }} */ { title },
        /** @type {typeof context} */ ctx,
      ) {
        assert.ok(title.length <= 110);
        assert.ok(title.endsWith(".example.test"));
        assert.equal(ctx.abortSignal?.aborted, false);
        (cancelWorker ? worker : macuse).abort();
        assert.equal(ctx.abortSignal.aborted, true);
        return { kind: "closed" };
      },
    });
    assert.ok(request);
    await assertUnavailable(
      request(`${"x".repeat(1000)}.example.test`, macuse.signal, context),
      /closed/u,
    );
  }
});
