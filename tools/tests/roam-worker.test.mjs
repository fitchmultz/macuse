import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nodeTest from "node:test";
import { defineRegistry } from "@earendil-works/chord";
import { testPlugin } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT,
  NO_THING,
  Server,
  ShareList,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import { isObject } from "../../lib/guards.mjs";
import { roamCodeRequester } from "../../roam/verification-code.ts";
import { hostFunction, record, repo, session } from "./roam-web-ui.test-support.mjs";

/** @param {unknown[]} rows @param {AbortSignal} [signal] */
function promptScope(rows, signal, principal = { kind: "worker", session }) {
  let watching = 0;
  /** @param {unknown[]} items */
  const list = (items) => ({
    async watch() {
      watching += 1;
      return {
        value: { rows: items },
        async stop() {
          watching -= 1;
        },
      };
    },
  });
  const host = {
    /** @param {unknown} run @param {import("@earendil-works/pi-roam/v1").Context} ctx */
    async root(run, ctx) {
      assert.ok(hostFunction(run));
      return run({
        principal,
        abortSignal: ctx.abortSignal,
        /** @param {unknown} contract @param {unknown} args */
        async get(contract, args) {
          assert.equal(contract, ShareList);
          assert.deepEqual(args, { workspace: session, thing: NO_THING });
          return { list: list(rows) };
        },
      });
    },
  };
  const { withChordHost } = record(roamWorker);
  assert.ok(hostFunction(withChordHost));
  const parent =
    signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
  const context = withChordHost(host, parent);
  assert.ok(isObject(context));
  return { context, watching: () => watching };
}

/**
 * @param {() => Promise<unknown>} run
 * @param {RegExp} reason
 * @param {string} [secret]
 */
async function assertCodeUnavailable(run, reason, secret) {
  await assert.rejects(run, (/** @type {unknown} */ error) => {
    assert.ok(error instanceof Error);
    assert.equal(Reflect.get(error, "code"), "code_entry_unavailable");
    assert.match(error.message, reason);
    assert.match(
      error.message,
      /Have the user enter the code directly on the verified site, never in chat\./u,
    );
    if (secret !== undefined) {
      assert.equal(error.message.includes(secret), false);
    }
    return true;
  });
}

nodeTest(
  "Roam private entry targets listed participants without expanding groups or prompting empty audiences",
  async () => {
    assert.equal(roamCodeRequester({}), undefined);
    const direct = { party: { kind: "person", person: "direct" }, role: "participant" };
    const owner = { party: { kind: "person", person: "owner" }, role: "admin" };
    const excluded = { party: { kind: "person", person: "excluded" }, role: "viewer" };
    const group = { party: { kind: "group", group: "team" }, role: "editor" };
    const signal = new AbortController().signal;
    const scope = promptScope([direct, group, excluded, owner, direct]);
    let calls = 0;
    let kind = "answered";
    const code = "001234";
    const request = roamCodeRequester({
      /** @param {unknown} args */
      async promptSecretAsAgents(args) {
        calls += 1;
        assert.equal(scope.watching(), 0);
        assert.deepEqual(args, {
          to: ["direct", "owner"],
          title: "Sign-in code: auth.example",
          description:
            "Enter the numeric verification code here. It goes directly to the sign-in field and is never saved to the transcript.",
          inputMode: "numeric",
        });
        return { kind, value: code };
      },
    });
    assert.ok(request);
    const host = " \na\u0000uth.\u202eexample\u2069\t";
    assert.equal(await request(host, signal, scope.context), code);
    for (const [nextKind, reason] of /** @type {const} */ ([
      ["declined", /declined/u],
      ["expired", /expired/u],
      ["closed", /closed/u],
    ])) {
      kind = nextKind;
      await assertCodeUnavailable(() => request(host, signal, scope.context), reason, code);
    }
    for (const empty of [
      promptScope([group, excluded]),
      promptScope([direct], signal, { kind: "person", session }),
    ]) {
      await assertCodeUnavailable(
        () => request(host, signal, empty.context),
        /No directly shared/u,
      );
      assert.equal(empty.watching(), 0);
    }
    await assertCodeUnavailable(() => request(host, signal, undefined), /active worker context/u);
    assert.equal(calls, 4);
  },
);

nodeTest("Roam private entry closes when either Macuse or the worker cancels", async () => {
  for (const cancelWorker of [true, false]) {
    const worker = new AbortController();
    const macuse = new AbortController();
    const { context } = promptScope(
      [{ party: { kind: "person", person: "direct" }, role: "editor" }],
      worker.signal,
    );
    const request = roamCodeRequester({
      /** @param {{title:string}} args @param {import("@earendil-works/pi-roam/v1").Context} ctx */
      async promptSecretAsAgents(args, ctx) {
        assert.ok(args.title.length <= 110);
        assert.ok(args.title.endsWith(".example.test"));
        assert.equal(ctx.abortSignal?.aborted, false);
        (cancelWorker ? worker : macuse).abort();
        assert.equal(ctx.abortSignal.aborted, true);
        return { kind: "closed", why: "cancelled" };
      },
    });
    assert.ok(request);
    await assertCodeUnavailable(
      () => request(`${"x".repeat(1000)}.example.test`, macuse.signal, context),
      /closed/u,
    );
    assert.equal(worker.signal.aborted, cancelWorker);
    assert.equal(macuse.signal.aborted, !cancelWorker);
  }
});

nodeTest("Roam contributes only the Macuse skill before and during a session", async (t) => {
  const PluginSkills = defineRegistry("pi.prompt.plugin-skills", { version: 1 });
  const modules = {
    "@earendil-works/pi-roam/v1": await import("@earendil-works/pi-roam/v1"),
    "@earendil-works/pi-roam/v1/harness": await import("@earendil-works/pi-roam/v1/harness"),
    "@earendil-works/pi-roam/v1/prompt": { PluginSkills },
    "@earendil-works/pi-roam/v1/server": await import("@earendil-works/pi-roam/v1/server"),
    "@earendil-works/pi-roam/v1/worker": roamWorker,
    "@earendil-works/pi-roam/v1/worker/environments":
      await import("@earendil-works/pi-roam/v1/worker/environments"),
    "@earendil-works/pi-roam/v1/worker/harness":
      await import("@earendil-works/pi-roam/v1/worker/harness"),
  };
  const api = { name: "@earendil-works/pi-roam", versions: ["v1"] };
  const text = readFileSync(join(repo, "skills/macuse/SKILL.md"), "utf8");
  for (const kind of ["server", "worker"]) {
    const facet = await testPlugin(
      join(repo, "roam"),
      { kind, modules, api, principal: { kind: "server" }, address: Server() },
      BACKGROUND_CONTEXT,
    );
    t.after(() => facet.close(BACKGROUND_CONTEXT));
    const entries = facet.contributions(PluginSkills);
    assert.equal(entries.length, 1, kind);
    assert.deepEqual(entries[0]?.value, [{ id: "macuse", text }], kind);
  }
});
