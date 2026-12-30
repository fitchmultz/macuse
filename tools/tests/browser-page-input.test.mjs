import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import nodeTest from "node:test";
import { createContext, runInContext } from "node:vm";
import { runPage } from "../../browser/page.js";
import { toBrowser } from "../../lib/browser-wire.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { loadWorkerFixture, workerReply } from "./browser-worker.test-support.mjs";
import { createDomFixture } from "./browser-page-dom.test-support.mjs";
import { encodeFrame, spawnHost } from "./browser-native-messaging.test-support.mjs";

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
      {
        error: { code: "target_changed" },
        dispatched: false,
      },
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

nodeTest("implicit page_press follows focus through nested open shadow roots", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const host = new HTMLElement("x-address");
    const picker = new HTMLElement("x-picker");
    const field = new HTMLInputElement();
    document.body.append(host);
    host.attachShadow().append(picker);
    picker.attachShadow().append(field);
    document.activeElement = host;
    host.shadowRoot.activeElement = picker;
    picker.shadowRoot.activeElement = field;
    `,
    ctx,
  );
  assert.equal(run({ type: "page_press", key: "ArrowDown" })["dispatched"], true);
  assert.deepEqual(evalJson("field.events.map(e => [e.type, e.key])"), [
    ["keydown", "ArrowDown"],
    ["keyup", "ArrowDown"],
  ]);
});

nodeTest("a linked fill spanning native frames reaches the pinned textarea once", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const { child, next } = await spawnHost(t);
  const fx = await loadWorkerFixture("chunked-fill");
  const { ctx, run, evalJson } = createDomFixture();
  runInContext('const box = new HTMLTextAreaElement({id:"box"}); document.body.append(box)', ctx);
  fx.setScriptImpl(({ args, target }) => {
    assert.deepEqual(target, { tabId: 8 });
    assert.ok(isUnknownArray(args) && isObject(args[0]));
    return [{ result: run(args[0]) }];
  });
  const value = '字"\\🎨'.repeat(120_000);
  const session = new MacuseSession();
  const pending = session.callTool("macuse_act", {
    tabId: "8",
    action: { type: "page_fill", target: { css: "#box" }, value },
  });
  const relay = async () => {
    const { bytes, message } = await next();
    assert.ok(bytes <= toBrowser);
    fx.ports[0]?.onMessage.fire(message);
    await fx.flush();
    const reply = fx.posted.shift();
    if (reply !== undefined) {
      child.stdin.write(encodeFrame(reply));
    }
    return reply;
  };
  assert.notEqual(await relay(), undefined); // Live capability probe.
  while ((await Promise.race([relay(), pending])) === undefined) {
    // The worker only replies after the last frame.
  }
  const result = await pending;
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  assert.equal(evalJson("box.value"), value);
  assert.deepEqual(evalJson("box.events.map(e => e.type)"), ["input", "change"]);
});

nodeTest(
  "page_press respects key cancellation, releases the key, and activates reset without submitting",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
    const form = new mk.HTMLElement("form");
    let submits = 0;
    form.requestSubmit = () => { submits++; };
    const input = new mk.HTMLInputElement({ id: "q" });
    const reset = new mk.HTMLInputElement({ id: "reset", type: "reset" });
    input.form = reset.form = form;
    form.append(input, reset);
    document.body.append(form);
    input.addEventListener("keypress", e => e.preventDefault());
  `,
      ctx,
    );
    const press = { type: "page_press", target: { css: "#q" }, key: "Enter" };
    run(press);
    assert.deepEqual(evalJson("input.events.map(e => e.type)"), ["keydown", "keypress", "keyup"]);
    assert.equal(evalJson("submits"), 0);
    runInContext('input.addEventListener("keydown", e => e.preventDefault())', ctx);
    run(press);
    run({ ...press, key: "x" });
    assert.deepEqual(evalJson("input.events.slice(3).map(e => e.type)"), [
      "keydown",
      "keyup",
      "keydown",
      "keyup",
    ]);
    run({ ...press, target: { css: "#reset" } });
    assert.equal(evalJson("reset.clicked"), 1);
    assert.equal(evalJson("submits"), 0);
  },
);

nodeTest(
  "page_fill redacts password values even when the input changes type during the edit",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
    const input = new mk.HTMLInputElement({ id: "pwd", type: "password" });
    document.body.append(input);
  `,
      ctx,
    );
    const step = { type: "page_fill", target: { css: "#pwd" }, value: "fixture-only" };
    const reply = run(step);
    assert.partialDeepStrictEqual(reply, { dispatched: true, verified: true });
    assert.equal(evalJson("input.value"), step.value);
    assert.equal(Object.hasOwn(reply, "value"), false);
    runInContext(
      'input.addEventListener("input", () => { input.type = "text"; input._connected = false; })',
      ctx,
    );
    const unmounted = run(step);
    assert.equal(unmounted["unmounted"], true);
    assert.equal(Object.hasOwn(unmounted, "value"), false);
  },
);

function codeFixture() {
  const fixture = createDomFixture();
  runInContext(
    `
    const input = new mk.HTMLInputElement({ "aria-label": "Code" });
    const other = new mk.HTMLInputElement({ value: "ordinary" });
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

nodeTest("page_fill verifies textarea values with normalized line breaks", () => {
  const { ctx, run } = createDomFixture();
  runInContext('document.body.append(new HTMLTextAreaElement({ id: "notes" }))', ctx);
  for (const value of ["a\r\nb", "a\rb"]) {
    assert.partialDeepStrictEqual(run({ type: "page_fill", target: { css: "#notes" }, value }), {
      dispatched: true,
      verified: true,
      value: "a\nb",
    });
  }
});

nodeTest(
  "page_fill accepts formatting masks but preserves signs, letter case and text precision",
  () => {
    const { ctx, run } = createDomFixture();
    runInContext(
      `
    const input = new mk.HTMLInputElement({ id: "field" });
    document.body.append(input);
  `,
      ctx,
    );
    for (const [type, value, actual, verified] of /** @type {const} */ ([
      ["text", "-50", "50", false],
      ["text", "+100", "100", false],
      ["text", "Hello", "hello", false],
      ["text", "my_slug", "myslug", false],
      ["text", "$100", "100%", false],
      ["text", "ABC-123", "ABC123", false],
      ["text", "hello world", "helloworld", false],
      ["text", "2114", "2,114", true],
      ["tel", "5551234567", "(555) 123-4567", true],
      ["text", "1234.50", "1,234.50", true],
      ["text", "12.34", "1234", false],
      ["text", "1.00", "1", false],
      ["number", "1.00", "1", true],
      ["number", "0", "", false],
    ])) {
      runInContext(
        `input.type = "${type}"; input.formatter = () => ${JSON.stringify(actual)}`,
        ctx,
      );
      const reply = run({ type: "page_fill", target: { css: "#field" }, value });
      assert.equal(reply["verified"], verified, `${type}: ${value} → ${actual}`);
      assert.equal(reply["value"], actual);
      if (!verified) {
        assert.partialDeepStrictEqual(reply, {
          dispatched: true,
          error: { code: "verification_failed" },
        });
      }
    }
  },
);

nodeTest("press, scroll and upload stay in the chosen same-origin frame", async (t) => {
  const cwd = await mkdtemp("/tmp/macuse-frame-");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "report.txt"), "abc");
  const root = createDomFixture();
  const child = createDomFixture();
  for (const { ctx } of [root, child]) {
    runInContext(
      `const subject = new HTMLInputElement({ id: "subject" });
       const file = new HTMLInputElement({ id: "file", type: "file" });
       document.body.append(subject, file);`,
      ctx,
    );
  }
  root.ctx["nested"] = /** @type {unknown} */ (child.ctx["document"]);
  runInContext(
    `const editor = new HTMLIFrameElement({ id: "editor" });
     editor.contentDocument = nested;
     document.body.append(editor);`,
    root.ctx,
  );
  const session = new MacuseSession({
    cwd,
    nativeClient: {
      async call(method, params) {
        assert.equal(method, "browser_page");
        assert.ok(typeof params["script"] === "string");
        const reply = /** @type {unknown} */ (runInContext(params["script"], root.ctx));
        return { reply, tabIndex: 1 };
      },
      async reset() {
        return {};
      },
      stop: async () => undefined,
      status: () => ({ running: false, activeRequests: 0 }),
    },
  });
  const frame = ["iframe#editor"];
  const result = await session.callTool("macuse_act", {
    windowId: 7,
    tabIndex: 1,
    actions: [
      { type: "page_press", frame, target: { css: "#subject" }, key: "Escape" },
      { type: "page_scroll", frame, dy: 125 },
      { type: "page_upload", frame, target: { css: "#file" }, path: "report.txt" },
    ],
  });
  assert.equal(result.isError, false, result.structuredContent.error?.message);
  const state = `[subject.events.map(e => e.type), document.scrollingElement.scrollTop, file.files?.[0]?.name]`;
  assert.deepEqual(child.evalJson(state), [["keydown", "keyup"], 125, "report.txt"]);
  assert.deepEqual(root.evalJson(state), [[], 0, null]);
});

nodeTest(
  "runPage executes page_press, page_scroll, and page_upload synchronously and self-contained",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const form = new mk.HTMLElement("form");
      form.submitted = 0;
      form.requestSubmit = () => { form.submitted += 1; };
      const input = new mk.HTMLInputElement({ id: "q" });
      input.form = form;
      form.append(input);
      const btn = new mk.HTMLButtonElement({ id: "go" });
      btn.textContent = "Go";
      const scrollBox = new mk.HTMLElement("div");
      scrollBox.attrs.id = "box";
      scrollBox.style.overflowY = "auto";
      scrollBox.scrollHeight = 500;
      scrollBox.clientHeight = 100;
      const plain = new mk.HTMLElement("section");
      plain.attrs.id = "plain";
      const hiddenFile = new mk.HTMLInputElement({ id: "file-hidden", type: "file" });
      hiddenFile.style.display = "none";
      const label = new mk.HTMLLabelElement({ id: "file-label" });
      label.control = hiddenFile;
      const wrapper = new mk.HTMLElement("div");
      wrapper.attrs.id = "file-wrap";
      const wrappedFile = new mk.HTMLInputElement({ type: "file", multiple: "true" });
      wrappedFile.multiple = true;
      wrappedFile.style.display = "none";
      wrapper.append(wrappedFile);
      document.body.append(form, btn, scrollBox, plain, hiddenFile, label, wrapper);
      globalThis.nodes = { form, input, btn, scrollBox, plain, hiddenFile, label, wrappedFile };
    `,
      ctx,
    );

    const enter = run({ type: "page_press", target: { css: "#q" }, key: "Enter" });
    assert.partialDeepStrictEqual(enter, { dispatched: true, verified: false, key: "Enter" });
    assert.equal(runInContext("nodes.form.submitted", ctx), 1);
    assert.deepEqual(evalJson("nodes.input.events.map(e => e.type)"), [
      "keydown",
      "keypress",
      "keyup",
    ]);

    const esc = run({ type: "page_press", key: "Escape", modifiers: ["shift", "control"] });
    assert.partialDeepStrictEqual(esc, { dispatched: true, verified: false, key: "Escape" });
    assert.deepEqual(
      evalJson("nodes.input.events.slice(-2).map(e => [e.type, e.shiftKey, e.ctrlKey])"),
      [
        ["keydown", true, true],
        ["keyup", true, true],
      ],
    );

    const scrolledBox = run({ type: "page_scroll", target: { css: "#box" }, to: "bottom" });
    assert.partialDeepStrictEqual(scrolledBox, {
      dispatched: true,
      verified: true,
      scrollX: 0,
      scrollY: 500,
    });
    const scrolledPlain = run({ type: "page_scroll", target: { css: "#plain" }, to: "top" });
    assert.partialDeepStrictEqual(scrolledPlain, { dispatched: true, verified: true });
    assert.deepEqual(evalJson("nodes.plain.scrolledIntoView"), {
      block: "start",
      inline: "nearest",
    });
    const scrolledPage = run({ type: "page_scroll", dx: 12, dy: 45 });
    assert.partialDeepStrictEqual(scrolledPage, {
      dispatched: true,
      verified: true,
      scrollX: 12,
      scrollY: 45,
    });

    const upHidden = run({
      type: "page_upload",
      target: { css: "#file-hidden" },
      files: [
        {
          name: "a.pdf",
          mimeType: "application/pdf",
          base64: Buffer.from("pdf").toString("base64"),
        },
      ],
    });
    assert.partialDeepStrictEqual(upHidden, {
      dispatched: true,
      verified: true,
      count: 1,
      names: ["a.pdf"],
    });
    assert.equal(runInContext("nodes.hiddenFile.files[0].name", ctx), "a.pdf");

    const upLabel = run({
      type: "page_upload",
      target: { css: "#file-label" },
      files: [
        { name: "b.txt", mimeType: "text/plain", base64: Buffer.from("hi").toString("base64") },
      ],
    });
    assert.partialDeepStrictEqual(upLabel, {
      dispatched: true,
      verified: true,
      count: 1,
      names: ["b.txt"],
    });

    const upWrap = run({
      type: "page_upload",
      target: { css: "#file-wrap" },
      files: [
        { name: "1.txt", mimeType: "text/plain", base64: "MQ==" },
        { name: "2.txt", mimeType: "text/plain", base64: "Mg==" },
      ],
    });
    assert.partialDeepStrictEqual(upWrap, {
      dispatched: true,
      verified: true,
      count: 2,
      names: ["1.txt", "2.txt"],
    });

    const badB64 = run({
      type: "page_upload",
      target: { css: "#file-hidden" },
      files: [{ name: "x.bin", mimeType: "", base64: "!!!" }],
    });
    // Buffer.from tolerates garbage in Node; swap atob to strict thrower to verify pre-dispatch guard.
    assert.equal(badB64["dispatched"], true);
    runInContext('globalThis.atob = () => { throw new Error("bad b64"); };', ctx);
    const badStrict = run({
      type: "page_upload",
      target: { css: "#file-hidden" },
      files: [{ name: "x.bin", mimeType: "", base64: "!!!" }],
    });
    assert.partialDeepStrictEqual(badStrict, {
      dispatched: false,
      error: { code: "invalid_argument" },
    });
  },
);

nodeTest(
  "runPage covers SPA clicks, auto-format fills, unmount safety, display:contents, shadow CSS, controls cap, and clear errors",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const iconBtn = new mk.HTMLButtonElement({ id: "icon-btn" });
      const svg = new mk.SVGElement("svg");
      const path = new mk.SVGElement("path");
      path.attrs.id = "icon-path";
      svg.append(path);
      iconBtn.append(svg);

      const loneSvg = new mk.SVGElement("svg");
      loneSvg.attrs.id = "lone-svg";

      const amt = new mk.HTMLInputElement({ id: "amt" });
      amt.formatter = (v) => v === "2114" ? "2,114" : v === "bad" ? "0" : v;

      const phone = new mk.HTMLInputElement({ id: "phone" });
      phone.formatter = (v) => v === "5551234567" ? "(555) 123-4567" : v;

      const unmountInput = new mk.HTMLInputElement({ id: "unmount" });
      unmountInput.addEventListener("change", () => { unmountInput._connected = false; });

      const sel = new mk.HTMLSelectElement({ id: "sel" });
      const opt1 = new mk.HTMLOptionElement({ value: "a" }, "Alpha");
      const opt2 = new mk.HTMLOptionElement({ value: "b" }, "Beta");
      opt1.selected = true;
      sel.options = [opt1, opt2];
      sel.append(opt1, opt2);
      sel.addEventListener("change", () => { sel._connected = false; });

      const contentsWrap = new mk.HTMLElement("div");
      contentsWrap.attrs.id = "contents";
      contentsWrap.style.display = "contents";
      const contentsBtn = new mk.HTMLButtonElement({ id: "contents-btn" });
      contentsBtn.textContent = "Inside";
      contentsWrap.append(contentsBtn);

      const contentsText = new mk.HTMLElement("span");
      contentsText.attrs.id = "contents-text";
      contentsText.style.display = "contents";
      contentsText.append(new mk.Text("Label"));

      const contentsHidden = new mk.HTMLElement("div");
      contentsHidden.attrs.id = "contents-hidden";
      contentsHidden.style.display = "contents";
      const hiddenChild = new mk.HTMLElement("span");
      hiddenChild.style.display = "none";
      contentsHidden.append(hiddenChild);

      const host = new mk.HTMLElement("div");
      const shadow = host.attachShadow();
      const shadowBtn = new mk.HTMLButtonElement({ id: "shadow-btn" });
      shadowBtn.textContent = "Deep";
      shadow.append(shadowBtn);

      const negTab = new mk.HTMLElement("div");
      negTab.attrs.tabindex = "-1";
      negTab.textContent = "Focus guard";

      const huge = new mk.HTMLButtonElement({ id: "huge" });
      huge.textContent = "X".repeat(400);

      const h1 = new mk.HTMLElement("div"); h1.attrs.class = "ghost"; h1.style.display = "none";
      const h2 = new mk.HTMLElement("div"); h2.attrs.class = "ghost"; h2.style.display = "none";
      const d1 = new mk.HTMLButtonElement({ class: "dup" }); d1.textContent = "First";
      const d2 = new mk.HTMLButtonElement({ class: "dup" }); d2.textContent = "Second";
      const d3 = new mk.HTMLButtonElement({ class: "dup" }); d3.textContent = "Third";
      const d4 = new mk.HTMLButtonElement({ class: "dup" }); d4.textContent = "Fourth";

      document.body.append(iconBtn, loneSvg, amt, phone, unmountInput, sel, contentsWrap, contentsText, contentsHidden, host, negTab, huge, h1, h2, d1, d2, d3, d4);
      globalThis.nodes = { iconBtn, loneSvg, amt, phone, contentsBtn };
    `,
      ctx,
    );

    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: "#icon-path" } }), {
      dispatched: true,
      verified: false,
    });
    assert.deepEqual(evalJson("nodes.iconBtn.events.map(e => e.type)"), [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "native-click",
    ]);
    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: "#lone-svg" } }), {
      dispatched: true,
      verified: false,
    });
    assert.deepEqual(evalJson("nodes.loneSvg.events.map(e => e.type)"), [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
    ]);

    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#amt" }, value: "2114" }),
      {
        dispatched: true,
        verified: true,
        value: "2,114",
      },
    );
    assert.equal(
      runInContext("nodes.amt.events.find(e => e.type === 'input').inputType", ctx),
      "insertText",
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#phone" }, value: "5551234567" }),
      { dispatched: true, verified: true, value: "(555) 123-4567" },
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#amt" }, value: "bad" }),
      {
        dispatched: true,
        error: { code: "verification_failed" },
      },
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#unmount" }, value: "gone" }),
      { dispatched: true, verified: false, unmounted: true, value: "gone" },
    );
    assert.partialDeepStrictEqual(
      run({ type: "page_select", target: { css: "#sel" }, value: "Beta" }),
      { dispatched: true, verified: false, unmounted: true, value: "b" },
    );

    assert.equal(run({ type: "page_wait", target: { css: "#contents" } })["matched"], true);
    assert.equal(run({ type: "page_wait", target: { css: "#contents-text" } })["matched"], true);
    assert.equal(run({ type: "page_wait", target: { css: "#contents-hidden" } })["matched"], false);
    assert.equal(run({ type: "page_wait", target: { css: "#shadow-btn" } })["matched"], true);

    const controls = run({ type: "page_read", format: "controls", count: 100 });
    assert.ok(isUnknownArray(controls["items"]));
    assert.equal(
      controls["items"].some((item) => isObject(item) && item["name"] === "Focus guard"),
      false,
    );
    const hugeItem = controls["items"].find(
      (item) =>
        isObject(item) && typeof item["name"] === "string" && item["name"].startsWith("XXX"),
    );
    assert.ok(
      isObject(hugeItem) && typeof hugeItem["name"] === "string" && hugeItem["name"].length === 240,
    );

    const missing = run({ type: "page_click", target: { css: ".ghost" } });
    assert.partialDeepStrictEqual(missing, {
      error: {
        code: "target_not_found",
        message: "No matching visible element (2 hidden matches found).",
      },
    });
    const ambiguous = run({ type: "page_click", target: { css: ".dup" } });
    assert.partialDeepStrictEqual(ambiguous, {
      error: {
        code: "ambiguous_target",
        message:
          'Multiple matching visible elements (4 found: button "First", button "Second", button "Third"). Narrow the selector.',
      },
    });
  },
);

nodeTest(
  "runPage redacts flipped password inputs, revalidates fill on focus, guards prototype roles, empty press, and shadow inert",
  () => {
    const ctx = createContext({});
    runInContext(
      `
    class El {
      constructor(tag) {
        this.localName = tag;
        this.attrs = {};
        this.children = [];
        this.childNodes = [];
        this.parentElement = null;
        this.isConnected = true;
        this.ownerDocument = document;
        this.shadowRoot = null;
        this.assignedSlot = null;
        this.textContent = "";
        this.style = { display: "block", visibility: "visible" };
        this.handlers = {};
      }
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? this.attrs[k] : null; }
      matches(sel) {
        return sel.split(",").some((part) => {
          const s = part.trim();
          if (s === ":disabled") return this.disabled === true;
          if (s === "button:disabled") return this.localName === "button" && this.disabled === true;
          if (s === '[aria-disabled="true"]') return this.attrs["aria-disabled"] === "true";
          if (s === "[inert]") return Object.hasOwn(this.attrs, "inert");
          if (s === "[readonly]") return Object.hasOwn(this.attrs, "readonly");
          if (s === "[aria-readonly=true]") return this.attrs["aria-readonly"] === "true";
          if (s === "[tabindex]:not([tabindex=\\"-1\\"])") return this.attrs.tabindex !== undefined && this.attrs.tabindex !== "-1";
          if (s === "input:not([type=hidden])") return this.localName === "input" && this.type !== "hidden";
          if (s === "#pw") return this.attrs.id === "pw";
          if (s === "#flip") return this.attrs.id === "flip";
          if (s === "#hide") return this.attrs.id === "hide";
          if (s === "#inner-btn") return this.attrs.id === "inner-btn";
          if (s === "body") return this.localName === "body";
          return false;
        });
      }
      closest() { return null; }
      getRootNode() { return this._root ?? document; }
      dispatchEvent(ev) {
        const list = this.handlers[ev.type] ?? [];
        for (const fn of list) fn(ev);
        return true;
      }
      focus() {
        if (typeof this.onfocus === "function") this.onfocus();
      }
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (child.matches(sel)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
    }
    class HTMLElement extends El {}
    class HTMLInputElement extends HTMLElement {
      constructor(id, type) {
        super("input");
        this.attrs.id = id;
        this.type = type;
        this._value = "";
      }
      get value() { return this._value; }
      set value(v) { this._value = String(v); }
    }
    class HTMLTextAreaElement extends HTMLElement {}
    class HTMLSelectElement extends HTMLElement {}
    class HTMLButtonElement extends HTMLElement {}
    class HTMLAnchorElement extends HTMLElement {}
    class HTMLAreaElement extends HTMLElement {}
    class HTMLIFrameElement extends HTMLElement {}
    class HTMLImageElement extends HTMLElement {}
    class HTMLLabelElement extends HTMLElement {}
    class Text {}
    class ShadowRoot {
      constructor(host) { this.host = host; this.children = []; }
      querySelectorAll(sel) { return this.children.filter((c) => c.matches(sel)); }
    }
    class Event { constructor(type) { this.type = type; } }
    class InputEvent extends Event {}
    globalThis.document = {
      URL: "https://example.test/",
      title: "T",
      visibilityState: "visible",
      hasFocus: () => false,
      activeElement: null,
      body: null,
      documentElement: null,
      querySelector: (s) => s === "body" ? globalThis.document.documentElement.querySelector("body") : globalThis.document.documentElement.querySelector(s),
      querySelectorAll: (s) => globalThis.document.documentElement.querySelectorAll(s),
      createNodeIterator: (root) => {
        const list = [];
        const walk = (n) => {
          for (const c of n.children ?? []) {
            list.push(c);
            walk(c);
          }
        };
        walk(root);
        let i = 0;
        return { nextNode: () => list[i++] ?? null };
      },
    };
    const pw = new HTMLInputElement("pw", "password");
    pw.onfocus = () => { pw.type = "text"; };
    const flip = new HTMLInputElement("flip", "text");
    flip.onfocus = () => { flip.type = "password"; };
    flip.handlers.input = [() => { flip.type = "text"; }];
    const hide = new HTMLInputElement("hide", "text");
    hide.onfocus = () => { hide.type = "hidden"; };
    const ctor = new HTMLElement("constructor");
    ctor.attrs.tabindex = "0";
    const proto = new HTMLElement("__proto__");
    proto.attrs.tabindex = "0";
    const inertHost = new HTMLElement("div");
    inertHost.attrs.inert = "";
    const sr = new ShadowRoot(inertHost);
    inertHost.shadowRoot = sr;
    const innerBtn = new HTMLButtonElement("button");
    innerBtn.attrs.id = "inner-btn";
    innerBtn._root = sr;
    sr.children = [innerBtn];
    const body = new HTMLElement("body");
    body.children = [pw, flip, hide, ctor, proto, inertHost];
    const docEl = new HTMLElement("html");
    docEl.children = [body];
    globalThis.document.documentElement = docEl;
    globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
    globalThis.window = globalThis;
    globalThis.crypto = { getRandomValues: (a) => a.fill(7) };
    globalThis.getComputedStyle = (el) => el.style;
    globalThis.Element = El;
    globalThis.HTMLElement = HTMLElement;
    globalThis.HTMLInputElement = HTMLInputElement;
    globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
    globalThis.HTMLSelectElement = HTMLSelectElement;
    globalThis.HTMLButtonElement = HTMLButtonElement;
    globalThis.HTMLAnchorElement = HTMLAnchorElement;
    globalThis.HTMLAreaElement = HTMLAreaElement;
    globalThis.HTMLIFrameElement = HTMLIFrameElement;
    globalThis.HTMLImageElement = HTMLImageElement;
    globalThis.HTMLLabelElement = HTMLLabelElement;
    globalThis.Text = Text;
    globalThis.ShadowRoot = ShadowRoot;
    globalThis.Event = Event;
    globalThis.InputEvent = InputEvent;
    `,
      ctx,
    );
    /** @param {Record<string, unknown>} step @returns {Record<string, unknown>} */
    const run = (step) => {
      const out = /** @type {unknown} */ (
        runInContext(`(${runPage.toString()})(${JSON.stringify(step)})`, ctx)
      );
      assert.ok(isObject(out));
      return out;
    };

    // Password -> text flip during focus stays redacted in fill reply and later page_read.
    const pwFill = run({ type: "page_fill", target: { css: "#pw" }, value: "s3cr3t" });
    assert.equal(pwFill["verified"], true);
    assert.equal("value" in pwFill, false);
    // Text -> password (on focus) -> text (on input) stays redacted in immediate reply and later page_read.
    const flipFill = run({ type: "page_fill", target: { css: "#flip" }, value: "t0p-s3cr3t" });
    assert.equal(flipFill["verified"], true);
    assert.equal("value" in flipFill, false);

    const controls = run({ type: "page_read", format: "controls", count: 20 });
    assert.ok(isUnknownArray(controls["items"]));
    const serialized = JSON.stringify(controls["items"]);
    assert.equal(serialized.includes("s3cr3t"), false);
    assert.equal(serialized.includes("t0p-s3cr3t"), false);
    assert.equal(
      controls["items"].some((item) => isObject(item) && item["role"] === "constructor"),
      true,
    );
    assert.equal(
      controls["items"].some((item) => isObject(item) && item["role"] === "__proto__"),
      true,
    );

    // Focus handler flipping input type to hidden aborts fill before dispatch.
    const hideFill = run({ type: "page_fill", target: { css: "#hide" }, value: "abc" });
    assert.partialDeepStrictEqual(hideFill, {
      dispatched: false,
      error: { code: "unsupported_action" },
    });

    // Shadow ancestor [inert] disables inner button.
    const inertClick = run({ type: "page_click", target: { css: "#inner-btn" } });
    assert.partialDeepStrictEqual(inertClick, {
      dispatched: false,
      error: { code: "action_failed" },
    });

    // page_press with null activeElement and null body returns target_not_found cleanly.
    runInContext("document.querySelector = () => null;", ctx);
    const nullPress = run({ type: "page_press", key: "Enter" });
    assert.partialDeepStrictEqual(nullPress, {
      dispatched: false,
      error: { code: "target_not_found" },
    });
  },
);

nodeTest("page_press handles implicit submission and Space activation", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const form = new mk.HTMLElement("form");
    form.requested = 0;
    form.requestSubmit = () => { form.requested += 1; };
    const text = new mk.HTMLInputElement({ id: "text" });
    const submit = new mk.HTMLButtonElement({ id: "submit", type: "submit" });
    text.form = submit.form = form;
    form.append(text, submit);

    const disabled = new mk.HTMLElement("form");
    disabled.requested = 0;
    disabled.requestSubmit = () => { disabled.requested += 1; };
    const disabledText = new mk.HTMLInputElement({ id: "disabled-text" });
    const disabledSubmit = new mk.HTMLButtonElement({ id: "disabled-submit", type: "submit" });
    disabledSubmit.attrs.disabled = "";
    disabledText.form = disabledSubmit.form = disabled;
    disabled.append(disabledText, disabledSubmit);

    const guarded = new mk.HTMLElement("form");
    const guardedText = new mk.HTMLInputElement({ id: "guarded-text" });
    const guardedSubmit = new mk.HTMLButtonElement({ id: "guarded-submit", type: "submit" });
    guardedSubmit.attrs.formtarget = "_blank";
    guardedText.form = guardedSubmit.form = guarded;
    guarded.append(guardedText, guardedSubmit);

    const nonText = new mk.HTMLElement("form");
    nonText.requested = 0;
    nonText.requestSubmit = () => { nonText.requested += 1; };
    const nonTextSubmit = new mk.HTMLButtonElement({ id: "non-text-submit", type: "submit" });
    nonTextSubmit.form = nonText;
    nonText.append(nonTextSubmit);
    for (const type of ["radio", "checkbox", "date", "range", "time"]) {
      const input = new mk.HTMLInputElement({ id: "type-" + type, type });
      input.form = nonText;
      nonText.append(input);
    }

    const mixed = new mk.HTMLElement("form");
    mixed.requested = 0;
    mixed.requestSubmit = (...args) => { mixed.requested += 1; mixed.args = args; };
    const mixedText = new mk.HTMLInputElement({ id: "mixed-text" });
    const mixedDate = new mk.HTMLInputElement({ id: "mixed-date", type: "date" });
    mixedText.form = mixedDate.form = mixed;
    mixed.append(mixedText, mixedDate);

    const blocked = new mk.HTMLElement("form");
    blocked.requested = 0;
    blocked.requestSubmit = () => { blocked.requested += 1; };
    const blockedA = new mk.HTMLInputElement({ id: "blocked-a" });
    const blockedB = new mk.HTMLInputElement({ id: "blocked-b" });
    blockedA.form = blockedB.form = blocked;
    blocked.append(blockedA, blockedB);

    const imageForm = new mk.HTMLElement("form");
    const imageText = new mk.HTMLInputElement({ id: "image-text" });
    const imageSubmit = new mk.HTMLInputElement({ id: "image-submit", type: "image" });
    imageText.form = imageSubmit.form = imageForm;
    imageForm.append(imageText, imageSubmit);

    const spaceButton = new mk.HTMLButtonElement({ id: "space-button", type: "button" });
    const spaceImage = new mk.HTMLInputElement({ id: "space-image", type: "image" });
    const spaceCheckbox = new mk.HTMLInputElement({ id: "space-checkbox", type: "checkbox" });
    const spaceSummary = new mk.HTMLElement("summary");
    spaceSummary.attrs.id = "space-summary";
    const prevented = new mk.HTMLButtonElement({ id: "prevented", type: "button" });
    prevented.addEventListener("keydown", (event) => event.preventDefault());
    document.body.append(
      form,
      disabled,
      guarded,
      nonText,
      mixed,
      blocked,
      imageForm,
      spaceButton,
      spaceImage,
      spaceCheckbox,
      spaceSummary,
      prevented,
    );
    `,
    ctx,
  );

  run({ type: "page_press", target: { css: "#text" }, key: "Enter" });
  assert.equal(evalJson("submit.clicked"), 1);
  assert.equal(evalJson("form.requested"), 0);

  run({ type: "page_press", target: { css: "#disabled-text" }, key: "Enter" });
  assert.equal(evalJson("disabledSubmit.clicked"), 0);
  assert.equal(evalJson("disabled.requested"), 0);

  const guardedResult = run({ type: "page_press", target: { css: "#guarded-text" }, key: "Enter" });
  assert.partialDeepStrictEqual(guardedResult, { error: { code: "focus_required" } });
  assert.equal(evalJson("guardedSubmit.clicked"), 0);

  // Native Enter clicks an enabled default submitter from any input type.
  for (const type of ["radio", "checkbox", "date", "range", "time"]) {
    run({ type: "page_press", target: { css: `#type-${type}` }, key: "Enter" });
  }
  assert.equal(evalJson("nonTextSubmit.clicked"), 5);
  assert.equal(evalJson("nonText.requested"), 0);

  run({ type: "page_press", target: { css: "#mixed-date" }, key: "Enter" });
  assert.equal(evalJson("mixed.requested"), 0);
  run({ type: "page_press", target: { css: "#mixed-text" }, key: "Enter" });
  assert.equal(evalJson("mixed.requested"), 1);
  assert.equal(evalJson("mixed.args.length"), 0);

  run({ type: "page_press", target: { css: "#blocked-a" }, key: "Enter" });
  assert.equal(evalJson("blocked.requested"), 0);

  run({ type: "page_press", target: { css: "#image-text" }, key: "Enter" });
  assert.equal(evalJson("imageSubmit.clicked"), 1);

  run({ type: "page_press", target: { css: "#space-button" }, key: " " });
  assert.equal(evalJson("spaceButton.clicked"), 1);
  assert.deepEqual(evalJson("spaceButton.events.map(e => e.type)"), [
    "keydown",
    "keypress",
    "keyup",
    "native-click",
  ]);
  run({ type: "page_press", target: { css: "#space-image" }, key: " " });
  assert.equal(evalJson("spaceImage.clicked"), 1);
  run({ type: "page_press", target: { css: "#space-checkbox" }, key: " " });
  assert.equal(evalJson("spaceCheckbox.clicked"), 1);
  run({ type: "page_press", target: { css: "#space-summary" }, key: " " });
  assert.equal(evalJson("spaceSummary.clicked"), 1);
  run({ type: "page_press", target: { css: "#prevented" }, key: " " });
  assert.equal(evalJson("prevented.clicked"), 0);
});

nodeTest("page_scroll centers tall containers and evaluates overflow per requested axis", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const tall = new mk.HTMLElement("div");
    tall.attrs.id = "tall";
    tall.style.overflowY = "auto";
    tall.scrollHeight = 500;
    tall.clientHeight = 100;
    tall.scrollWidth = 100;
    tall.clientWidth = 100;
    const wide = new mk.HTMLElement("div");
    wide.attrs.id = "wide";
    wide.style.overflowX = "auto";
    wide.scrollHeight = 100;
    wide.clientHeight = 100;
    wide.scrollWidth = 500;
    wide.clientWidth = 100;
    document.body.append(tall, wide);
    `,
    ctx,
  );

  const centered = run({ type: "page_scroll", target: { css: "#tall" }, to: "center" });
  assert.partialDeepStrictEqual(centered, {
    dispatched: true,
    verified: true,
    scrollX: 0,
    scrollY: 200,
  });
  assert.equal(evalJson("tall.scrolledIntoView"), null);

  const horizontalOnly = run({ type: "page_scroll", target: { css: "#tall" }, dx: 25 });
  assert.partialDeepStrictEqual(horizontalOnly, {
    dispatched: true,
    verified: true,
    scrollX: 25,
    scrollY: 0,
  });
  assert.equal(evalJson("tall.scrollLeft"), 0);
  assert.equal(evalJson("tall.scrolledIntoView"), null);

  const verticalOnly = run({ type: "page_scroll", target: { css: "#wide" }, dy: 15 });
  assert.partialDeepStrictEqual(verticalOnly, {
    dispatched: true,
    verified: true,
    scrollX: 25,
    scrollY: 15,
  });
  assert.equal(evalJson("wide.scrollTop"), 0);

  const selfHorizontal = run({ type: "page_scroll", target: { css: "#wide" }, dx: 30 });
  assert.partialDeepStrictEqual(selfHorizontal, {
    dispatched: true,
    verified: true,
    scrollX: 30,
    scrollY: 0,
  });
  assert.equal(evalJson("wide.scrollLeft"), 30);
});

nodeTest("page_scroll to:center scrolls viewport for tall non-scrollable elements", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const clipped = new mk.HTMLElement("div");
    clipped.attrs.id = "clipped";
    clipped.style.overflowY = "hidden";
    clipped.scrollHeight = 500;
    clipped.clientHeight = 100;
    const visibleTall = new mk.HTMLElement("div");
    visibleTall.attrs.id = "visible-tall";
    visibleTall.scrollHeight = 500;
    visibleTall.clientHeight = 100;
    document.body.append(clipped, visibleTall);
    `,
    ctx,
  );

  const clippedReply = run({ type: "page_scroll", target: { css: "#clipped" }, to: "center" });
  assert.partialDeepStrictEqual(clippedReply, { dispatched: true, verified: true });
  assert.deepEqual(evalJson("clipped.scrolledIntoView"), { block: "center", inline: "nearest" });
  assert.equal(evalJson("clipped.scrollTop"), 0);

  const visibleReply = run({
    type: "page_scroll",
    target: { css: "#visible-tall" },
    to: "center",
  });
  assert.partialDeepStrictEqual(visibleReply, { dispatched: true, verified: true });
  assert.deepEqual(evalJson("visibleTall.scrolledIntoView"), {
    block: "center",
    inline: "nearest",
  });
  assert.equal(evalJson("visibleTall.scrollTop"), 0);
});
