import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { runInContext } from "node:vm";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { createDomFixture } from "./browser-page-dom.test-support.mjs";

nodeTest("implicit page_press follows nested open shadow focus and handles empty documents", () => {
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

  assert.partialDeepStrictEqual(
    run({ type: "page_press", key: "Escape", modifiers: ["shift", "control"] }),
    { dispatched: true, verified: false, key: "Escape" },
  );
  assert.deepEqual(evalJson("field.events.slice(-2).map(e => [e.type, e.shiftKey, e.ctrlKey])"), [
    ["keydown", true, true],
    ["keyup", true, true],
  ]);

  runInContext("document.activeElement = null; document.querySelector = () => null;", ctx);
  assert.partialDeepStrictEqual(run({ type: "page_press", key: "Enter" }), {
    dispatched: false,
    error: { code: "target_not_found" },
  });
});

nodeTest(
  "page_press respects key cancellation, releases the key, and activates reset without submitting",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const form = new HTMLElement("form");
      let submits = 0;
      form.requestSubmit = () => { submits++; };
      const input = new HTMLInputElement({ id: "q" });
      const reset = new HTMLInputElement({ id: "reset", type: "reset" });
      input.form = reset.form = form;
      form.append(input, reset);
      document.body.append(form);
      input.addEventListener("keypress", (e) => e.preventDefault());
    `,
      ctx,
    );
    const press = { type: "page_press", target: { css: "#q" }, key: "Enter" };
    run(press);
    assert.deepEqual(evalJson("input.events.map(e => e.type)"), ["keydown", "keypress", "keyup"]);
    assert.equal(evalJson("submits"), 0);
    runInContext('input.addEventListener("keydown", (e) => e.preventDefault())', ctx);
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

nodeTest("page_press handles implicit submission and Space activation", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const makeForm = (extra) => {
      const form = new HTMLElement("form");
      form.requested = 0;
      form.requestSubmit = (...args) => { form.requested += 1; form.args = args; };
      extra(form);
      return form;
    };
    let submit, disabledSubmit, guardedSubmit, nonTextSubmit, imageSubmit;
    const form = makeForm((f) => {
      const text = new HTMLInputElement({ id: "text" });
      submit = new HTMLButtonElement({ id: "submit", type: "submit" });
      text.form = submit.form = f;
      f.append(text, submit);
    });
    const disabled = makeForm((f) => {
      const text = new HTMLInputElement({ id: "disabled-text" });
      disabledSubmit = new HTMLButtonElement({ id: "disabled-submit", type: "submit", disabled: "" });
      text.form = disabledSubmit.form = f;
      f.append(text, disabledSubmit);
    });
    const guarded = makeForm((f) => {
      const text = new HTMLInputElement({ id: "guarded-text" });
      guardedSubmit = new HTMLButtonElement({ id: "guarded-submit", type: "submit", formtarget: "_blank" });
      text.form = guardedSubmit.form = f;
      f.append(text, guardedSubmit);
    });
    const nonText = makeForm((f) => {
      nonTextSubmit = new HTMLButtonElement({ id: "non-text-submit", type: "submit" });
      nonTextSubmit.form = f;
      f.append(nonTextSubmit);
      for (const type of ["checkbox", "date"]) {
        const input = new HTMLInputElement({ id: "type-" + type, type });
        input.form = f;
        f.append(input);
      }
    });
    const mixed = makeForm((f) => {
      const text = new HTMLInputElement({ id: "mixed-text" });
      const date = new HTMLInputElement({ id: "mixed-date", type: "date" });
      text.form = date.form = f;
      f.append(text, date);
    });
    const blocked = makeForm((f) => {
      const a = new HTMLInputElement({ id: "blocked-a" });
      const b = new HTMLInputElement({ id: "blocked-b" });
      a.form = b.form = f;
      f.append(a, b);
    });
    const imageForm = makeForm((f) => {
      const text = new HTMLInputElement({ id: "image-text" });
      imageSubmit = new HTMLInputElement({ id: "image-submit", type: "image" });
      text.form = imageSubmit.form = f;
      f.append(text, imageSubmit);
    });
    const spaceButton = new HTMLButtonElement({ id: "space-button", type: "button" });
    const spaceImage = new HTMLInputElement({ id: "space-image", type: "image" });
    const spaceCheckbox = new HTMLInputElement({ id: "space-checkbox", type: "checkbox" });
    const spaceSummary = new HTMLElement("summary", { id: "space-summary" });
    const prevented = new HTMLButtonElement({ id: "prevented", type: "button" });
    prevented.addEventListener("keydown", (event) => event.preventDefault());
    document.body.append(
      form, disabled, guarded, nonText, mixed, blocked, imageForm,
      spaceButton, spaceImage, spaceCheckbox, spaceSummary, prevented,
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

  assert.partialDeepStrictEqual(
    run({ type: "page_press", target: { css: "#guarded-text" }, key: "Enter" }),
    { error: { code: "focus_required" } },
  );
  assert.equal(evalJson("guardedSubmit.clicked"), 0);

  for (const type of ["checkbox", "date"]) {
    run({ type: "page_press", target: { css: `#type-${type}` }, key: "Enter" });
  }
  assert.equal(evalJson("nonTextSubmit.clicked"), 2);
  assert.equal(evalJson("nonText.requested"), 0);

  run({ type: "page_press", target: { css: "#mixed-date" }, key: "Enter" });
  assert.equal(evalJson("mixed.requested"), 0);
  const entered = run({ type: "page_press", target: { css: "#mixed-text" }, key: "Enter" });
  assert.partialDeepStrictEqual(entered, { dispatched: true, verified: false, key: "Enter" });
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
  for (const [id, name] of /** @type {const} */ ([
    ["#space-image", "spaceImage"],
    ["#space-checkbox", "spaceCheckbox"],
    ["#space-summary", "spaceSummary"],
  ])) {
    run({ type: "page_press", target: { css: id }, key: " " });
    assert.equal(evalJson(`${name}.clicked`), 1, id);
  }
  run({ type: "page_press", target: { css: "#prevented" }, key: " " });
  assert.equal(evalJson("prevented.clicked"), 0);
});

nodeTest("page_scroll routes containers per axis, document deltas, and viewport fallback", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const tall = new HTMLElement("div", { id: "tall" });
    tall.style.overflowY = "auto";
    tall.scrollHeight = 500;
    tall.clientHeight = 100;
    tall.scrollWidth = 100;
    tall.clientWidth = 100;
    const wide = new HTMLElement("div", { id: "wide" });
    wide.style.overflowX = "auto";
    wide.scrollHeight = 100;
    wide.clientHeight = 100;
    wide.scrollWidth = 500;
    wide.clientWidth = 100;
    const clipped = new HTMLElement("div", { id: "clipped" });
    clipped.style.overflowY = "hidden";
    clipped.scrollHeight = 500;
    clipped.clientHeight = 100;
    const visibleTall = new HTMLElement("section", { id: "visible-tall" });
    visibleTall.scrollHeight = 500;
    visibleTall.clientHeight = 100;
    document.body.append(tall, wide, clipped, visibleTall);
    `,
    ctx,
  );

  assert.partialDeepStrictEqual(
    run({ type: "page_scroll", target: { css: "#tall" }, to: "bottom" }),
    { dispatched: true, verified: true, scrollX: 0, scrollY: 500 },
  );
  assert.partialDeepStrictEqual(
    run({ type: "page_scroll", target: { css: "#tall" }, to: "center" }),
    { dispatched: true, verified: true, scrollX: 0, scrollY: 200 },
  );
  assert.equal(evalJson("tall.scrolledIntoView"), null);

  assert.partialDeepStrictEqual(run({ type: "page_scroll", target: { css: "#tall" }, dx: 25 }), {
    dispatched: true,
    verified: true,
    scrollX: 25,
    scrollY: 0,
  });
  assert.equal(evalJson("tall.scrollLeft"), 0);
  assert.equal(evalJson("tall.scrolledIntoView"), null);

  assert.partialDeepStrictEqual(run({ type: "page_scroll", target: { css: "#wide" }, dy: 15 }), {
    dispatched: true,
    verified: true,
    scrollX: 25,
    scrollY: 15,
  });
  assert.equal(evalJson("wide.scrollTop"), 0);

  assert.partialDeepStrictEqual(run({ type: "page_scroll", target: { css: "#wide" }, dx: 30 }), {
    dispatched: true,
    verified: true,
    scrollX: 30,
    scrollY: 0,
  });
  assert.equal(evalJson("wide.scrollLeft"), 30);

  assert.partialDeepStrictEqual(run({ type: "page_scroll", dx: 12, dy: 45 }), {
    dispatched: true,
    verified: true,
    scrollX: 37,
    scrollY: 60,
  });

  for (const [css, to, block, name] of /** @type {const} */ ([
    ["#clipped", "center", "center", "clipped"],
    ["#visible-tall", "center", "center", "visibleTall"],
    ["#visible-tall", "top", "start", "visibleTall"],
  ])) {
    assert.partialDeepStrictEqual(run({ type: "page_scroll", target: { css }, to }), {
      dispatched: true,
      verified: true,
    });
    assert.deepEqual(evalJson(`${name}.scrolledIntoView`), { block, inline: "nearest" });
    assert.equal(evalJson(`${name}.scrollTop`), 0);
  }
});

nodeTest("press, scroll and upload stay in the chosen same-origin frame", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "macuse-frame-"));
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
