import assert from "node:assert/strict";
import nodeTest from "node:test";
import { runInContext } from "node:vm";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { createDomFixture } from "./browser-page-dom.test-support.mjs";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";

function codeFixture() {
  const fixture = createDomFixture();
  runInContext(
    `
    const input = new HTMLInputElement({ "aria-label": "Code" });
    const other = new HTMLInputElement({ value: "ordinary" });
    document.body.append(input, other);
    let submits = 0;
    input.form = { requestSubmit() { submits++; } };
  `,
    fixture.ctx,
  );
  const { items } = fixture.run({ type: "page_read" });
  assert.ok(isUnknownArray(items) && isObject(items[0]) && typeof items[0]["ref"] === "string");
  const step = {
    type: "page_enter_code",
    target: { ref: items[0]["ref"] },
    origin: "https://fixture.test",
    value: "000042",
  };
  return { ...fixture, step };
}

nodeTest(
  "private code injection validates its wire fields, pins the tab and omits inputs",
  async (t) => {
    t.after(() => {
      Reflect.deleteProperty(globalThis, "chrome");
    });
    const fx = await loadWorkerFixture("code-wire");
    const step = {
      type: "page_enter_code",
      timeoutMs: 500,
      target: { ref: "element" },
      origin: "https://example.org",
      value: "001234",
    };
    const inject = t.mock.fn(() => [{ result: { dispatched: true, verified: true, ...step } }]);
    fx.setScriptImpl(inject);
    const tab = fx.tabMap.get(5);
    fx.tabMap.set(5, { ...tab, url: "http://example.org/sign-in" });
    assert.partialDeepStrictEqual(
      await workerReply(fx, "5", { ...step, origin: "http://example.org" }),
      { error: { code: "invalid_argument" }, dispatched: false },
    );
    fx.tabMap.set(5, { ...tab, url: "https://example.org/" });
    for (const extra of [
      { origin: "https://example.org/path" },
      { origin: undefined },
      { target: { ref: "", css: "input" } },
      { target: { ref: "element", name: "Input" } },
      { target: { css: "input" } },
      { label: "Input" },
      { frame: ["iframe"] },
      { value: "" },
      { value: "123x" },
      { value: 123 },
    ]) {
      assert.partialDeepStrictEqual(await workerReply(fx, "5", { ...step, ...extra }), {
        error: { code: "invalid_argument" },
        dispatched: false,
      });
    }
    assert.partialDeepStrictEqual(
      await workerReply(fx, "5", { ...step, origin: "https://other.test" }),
      { error: { code: "target_changed" }, dispatched: false },
    );
    assert.equal(inject.mock.callCount(), 0);
    assert.deepEqual(await workerReply(fx, "5", step), {
      id: "request",
      tabId: "5",
      dispatched: true,
      verified: true,
      browserTabChanged: false,
      browserFocusChanged: false,
    });
    assert.partialDeepStrictEqual(inject.mock.calls[0]?.arguments, [
      { target: { tabId: 5 }, args: [step] },
    ]);
    for (const origin of [
      "http://127.42.3.1:8080",
      "http://[::1]",
      "http://localhost",
      "http://auth.localhost.",
    ]) {
      fx.tabMap.set(5, { ...tab, url: `${origin}/sign-in` });
      assert.partialDeepStrictEqual(await workerReply(fx, "5", { ...step, origin }), {
        dispatched: true,
        verified: true,
      });
    }
    fx.tabMap.set(5, { ...tab, url: "https://example.org/" });
    for (const fail of [
      () => [{ error: step.value }],
      () => [
        { result: { dispatched: true, error: { code: "action_failed", message: step.value } } },
      ],
      () => {
        throw new Error(step.value);
      },
    ]) {
      fx.setScriptImpl(fail);
      const reply = await workerReply(fx, "5", step);
      assert.partialDeepStrictEqual(reply, {
        error: { code: "unknown_outcome" },
        dispatched: true,
      });
      assert.ok(!JSON.stringify(reply).includes(step.value));
    }
    assert.equal(fx.session.size, 0);
  },
);

nodeTest("page_enter_code fills only the observed input, without submitting or echoing it", () => {
  const { ctx, run, step, evalJson } = codeFixture();
  runInContext(
    `input.addEventListener("input", () => { input.attrs["aria-label"] = input.value; })`,
    ctx,
  );
  assert.deepEqual(run(step), { dispatched: true, verified: true });
  assert.equal(evalJson("input.value"), step.value);
  assert.deepEqual(evalJson("input.events.map(e => e.type)"), ["input", "change"]);
  assert.equal(evalJson("submits"), 0);
  const read = { type: "page_read" };
  const reply = run(read);
  assert.ok(isUnknownArray(reply["items"]) && isObject(reply["items"][0]));
  assert.equal(reply["items"][0]["ref"], step.target.ref);
  assert.equal(Object.hasOwn(reply["items"][0], "value"), false);
  assert.equal(JSON.stringify(reply).includes(step.value), false);
  assert.partialDeepStrictEqual(reply["items"][1], { value: "ordinary" });
  assert.equal(run({ ...read, query: step.value })["total"], 0);
  runInContext("input.formatter = () => input.value", ctx);
  const rejected = run({ type: "page_fill", target: step.target, value: "other" });
  assert.partialDeepStrictEqual(rejected, { error: { code: "verification_failed" } });
  assert.equal(Object.hasOwn(rejected, "value"), false);
  runInContext(
    'delete input.attrs["aria-label"]; input.type = "submit"; input.attrs.type = input.type',
    ctx,
  );
  assert.equal(JSON.stringify(run(read)).includes(step.value), false);
});

nodeTest("page_enter_code requires digits and a live ref on the same secure page", () => {
  const { ctx, run, step, evalJson } = codeFixture();
  for (const override of [
    { target: { css: "input" } },
    { target: { ...step.target, name: "Code" } },
    { value: "1x" },
    { value: "" },
    { value: 42 },
    { frame: ["iframe"] },
    { origin: "https://fixture.test:1234" },
  ]) {
    assert.partialDeepStrictEqual(run({ ...step, ...override }), { dispatched: false });
  }
  assert.deepEqual(evalJson("input.events"), []);
  runInContext(
    'document.URL = "http://localhost:8080/"; window.location = new URL(document.URL); window.origin = location.origin',
    ctx,
  );
  assert.deepEqual(run({ ...step, origin: "http://localhost:8080" }), {
    dispatched: true,
    verified: true,
  });
  for (const [change, code] of /** @type {const} */ ([
    ["window.top = {}", "target_changed"],
    ["window.isSecureContext = false", "target_changed"],
    ['window.origin = "null"', "target_changed"],
    ['window.location.protocol = "http:"', "target_changed"],
    ["input._connected = false", "stale_snapshot"],
    ["input.ownerDocument = {}", "stale_snapshot"],
    ['input.style.display = "none"', "target_not_found"],
    ['input.type = "file"', "unsupported_action"],
    ["input.attrs.readonly = true", "action_failed"],
    ["input.attrs.disabled = true", "action_failed"],
    ["input.focus = () => { input._connected = false; }", "stale_snapshot"],
  ])) {
    const fx = codeFixture();
    runInContext(change, fx.ctx);
    const result = fx.run(fx.step);
    assert.partialDeepStrictEqual(result, { dispatched: false, error: { code } }, change);
    assert.equal(fx.evalJson("input.value"), "");
    assert.equal(JSON.stringify(result).includes(step.value), false);
  }
});

nodeTest("page_enter_code keeps failed, detached and uncertain writes private", () => {
  for (const [handler, expected] of /** @type {const} */ ([
    ['input.value = "changed"', { error: { code: "verification_failed" } }],
    ["input._connected = false", { unmounted: true, verified: false }],
    ["throw new Error(input.value)", { error: { code: "unknown_outcome" } }],
  ])) {
    const { ctx, run, step } = codeFixture();
    runInContext(`input.addEventListener("input", () => { ${handler} });`, ctx);
    const result = run(step);
    assert.equal(result["dispatched"], true);
    assert.partialDeepStrictEqual(result, expected);
    assert.equal(Object.hasOwn(result, "value"), false);
    assert.equal(JSON.stringify(result).includes(step.value), false);
    assert.equal(JSON.stringify(run({ type: "page_read" })).includes(step.value), false);
  }
});
