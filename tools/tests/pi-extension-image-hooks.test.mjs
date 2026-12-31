import assert from "node:assert/strict";
import nodeTest from "node:test";
import { extensionFixture, mac } from "./pi-extension.test-support.mjs";
import { imageBlock, imageFixture, text } from "./pi-extension-images.test-support.mjs";
import { pick } from "./pi-test-values.test-support.mjs";

nodeTest("Macuse defers image materialization on branch start and navigation", mac, async (t) => {
  const { handlers } = extensionFixture();
  const getBranch = t.mock.fn(() => []);
  for (const event of ["session_start", "session_tree"]) {
    const handler = handlers.get(event);
    assert.ok(handler);
    await handler({}, { sessionManager: { getBranch } });
    assert.deepEqual(getBranch.mock.calls.at(-1)?.arguments, [undefined, { images: "defer" }]);
  }
});

nodeTest("text-only turns return synchronously without opening the journal", mac, () => {
  const { handlers } = extensionFixture();
  const end = handlers.get("message_end");
  const select = handlers.get("context_with_system");
  assert.ok(end && select);
  const { model } = imageFixture();
  const ctx = {
    model,
    sessionManager: { getLeafId: () => assert.fail("text-only turn opened the journal") },
  };
  const message = { role: "user", content: [text("hello")] };
  assert.equal(end({ message }, ctx), undefined);
  assert.equal(select({ messages: [message] }, ctx), undefined);
});

nodeTest("compaction discards an image selection still in flight", mac, async () => {
  const { handlers } = extensionFixture();
  const select = handlers.get("context_with_system");
  const compact = handlers.get("session_compact");
  const restore = handlers.get("before_provider_request");
  assert.ok(select && compact && restore);
  const { message, model, output, original } = imageFixture();
  const ctx = {
    model,
    sessionManager: {
      getLeafId: () => "leaf",
      buildContextEntries: () => [{ type: "message", message }],
    },
  };
  const event = { messages: [message] };
  const request = {
    payload: { input: [{ type: "function_call_output", call_id: "call_one", output }] },
  };
  const pending = select(event, ctx);
  assert.ok(pending instanceof Promise);
  await compact();
  await pending;
  assert.equal(await restore(request, ctx), undefined);
  await select(event, ctx);
  assert.deepEqual(
    pick(await restore(request, ctx), "input", 0, "output", 1),
    imageBlock(original),
  );
});

nodeTest(
  "image hooks reconcile journal changes without re-reading unchanged history",
  mac,
  async () => {
    const { handlers } = extensionFixture();
    const select = handlers.get("context_with_system");
    const restore = handlers.get("before_provider_request");
    const end = handlers.get("message_end");
    const tree = handlers.get("session_tree");
    assert.ok(select && restore && end && tree);

    const { message, output, model, original, preview, note, unchanged } = imageFixture();
    /** @type {{ id: string, parentId: string | null, type: string, message?: typeof message }[]} */
    const rows = [{ id: "result", parentId: null, type: "message", message }];
    const entries = new Map(rows.map((row) => [row.id, row]));
    let leaf = "result";
    let projections = 0;
    let reads = 0;
    const manager = {
      getLeafId: () => leaf,
      getEntry: (/** @type {string} */ id) => {
        reads++;
        return entries.get(id);
      },
      buildContextEntries: () => {
        projections++;
        return rows;
      },
    };
    const ctx = {
      sessionManager: manager,
      model: { ...model, api: "anthropic-messages" },
    };
    const request = async (messages = [message], callId = "call_one") => {
      await select({ messages }, ctx);
      const payload = { input: [{ type: "function_call_output", call_id: callId, output }] };
      return restore({ payload }, ctx);
    };
    /** @param {unknown} response */
    const assertRestored = (response) => {
      assert.deepEqual(pick(response, "input", 0, "output", 1), imageBlock(original));
    };
    assert.equal(await request(), undefined);
    assert.equal(projections + reads, 0, "non-Responses models must not open the journal");

    ctx.model = model;
    assertRestored(await request());
    assertRestored(await request());
    assert.equal(projections, 1);
    assert.equal(reads, 0);
    for (const messages of [
      [],
      [{ ...message, content: [text("Observed"), text(note), preview, unchanged] }],
      [{ ...message, content: [text("redacted"), preview, text(note), unchanged] }],
    ]) {
      assert.equal(
        await request(messages),
        undefined,
        "the cache cannot restore omitted or edited output",
      );
    }

    const next = { ...structuredClone(message), toolCallId: "next|fc_next" };
    await end({ message: next }, ctx);
    assert.equal(pick(next, "details", "macuse", "originalContent"), undefined);
    // The host materializes the journal entry after message_end.
    const appended = {
      type: "message",
      id: "next",
      parentId: leaf,
      message: structuredClone(next),
    };
    rows.push(appended);
    entries.set(appended.id, appended);
    leaf = appended.id;
    assertRestored(await request([next], "next"));
    assert.equal(reads, 1);
    assert.equal(projections, 1);

    await tree();
    assertRestored(await request());
    assert.equal(projections, 2, "branch changes reseed the journal");

    const repeated = {
      type: "message",
      id: "reused",
      parentId: leaf,
      message: structuredClone(message),
    };
    rows.push(repeated);
    entries.set(repeated.id, repeated);
    leaf = repeated.id;
    assert.equal(await request(), undefined, "duplicate wire IDs have ambiguous provenance");

    // Leave an unambiguous result indexed just before compaction so this cannot pass
    // merely because the duplicate above already blocked restoration.
    assertRestored(await request([next], "next"));
    const compacted = { type: "compaction", id: "compact", parentId: leaf };
    entries.set(compacted.id, compacted);
    leaf = compacted.id;
    rows.splice(0, rows.length, compacted);
    assert.equal(
      await request([next], "next"),
      undefined,
      "compaction cannot resurrect omitted images",
    );
  },
);
