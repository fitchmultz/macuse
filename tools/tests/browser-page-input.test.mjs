import assert from "node:assert/strict";
import nodeTest from "node:test";
import { runInContext } from "node:vm";
import { toBrowser } from "../../lib/browser-wire.mjs";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { createDomFixture } from "./browser-page-dom.test-support.mjs";
import { encodeFrame, spawnHost } from "./browser-native-messaging.test-support.mjs";
import { loadWorkerFixture } from "./browser-worker.test-support.mjs";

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
  const value = '字"\\🎨'.repeat(100_000);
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
  "page_click dispatches pointer/mouse events for nested and standalone SVG and honors shadow inert",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const iconBtn = new HTMLButtonElement({ id: "icon-btn" });
      const svg = new SVGElement("svg");
      const path = new SVGElement("path", { id: "icon-path" });
      svg.append(path);
      iconBtn.append(svg);
      const loneSvg = new SVGElement("svg", { id: "lone-svg" });
      const inertHost = new HTMLElement("div", { inert: "" });
      const innerBtn = new HTMLButtonElement({ id: "inner-btn" });
      inertHost.attachShadow().append(innerBtn);
      document.body.append(iconBtn, loneSvg, inertHost);
      `,
      ctx,
    );
    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: "#icon-path" } }), {
      dispatched: true,
      verified: false,
    });
    assert.deepEqual(evalJson("iconBtn.events.map(e => e.type)"), [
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
    assert.deepEqual(evalJson("loneSvg.events.map(e => e.type)"), [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
    ]);
    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: "#inner-btn" } }), {
      dispatched: false,
      error: { code: "action_failed" },
    });
  },
);

nodeTest(
  "page_fill redacts password values across type flips and revalidates input type on focus",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const pwd = new HTMLInputElement({ id: "pwd", type: "password" });
      const focusFlip = new HTMLInputElement({ id: "focus-flip", type: "password" });
      focusFlip.focus = function(opts) { HTMLElement.prototype.focus.call(this, opts); this.type = "text"; };
      const roundTrip = new HTMLInputElement({ id: "round-trip", type: "text" });
      roundTrip.focus = function(opts) { HTMLElement.prototype.focus.call(this, opts); this.type = "password"; };
      roundTrip.addEventListener("input", () => { roundTrip.type = "text"; });
      const hideOnFocus = new HTMLInputElement({ id: "hide", type: "text" });
      hideOnFocus.focus = function(opts) { HTMLElement.prototype.focus.call(this, opts); this.type = "hidden"; };
      document.body.append(pwd, focusFlip, roundTrip, hideOnFocus);
      `,
      ctx,
    );

    const direct = run({ type: "page_fill", target: { css: "#pwd" }, value: "fixture-only" });
    assert.partialDeepStrictEqual(direct, { dispatched: true, verified: true });
    assert.equal(evalJson("pwd.value"), "fixture-only");
    assert.equal(Object.hasOwn(direct, "value"), false);

    runInContext(
      'pwd.addEventListener("input", () => { pwd.type = "text"; pwd._connected = false; })',
      ctx,
    );
    const unmounted = run({ type: "page_fill", target: { css: "#pwd" }, value: "fixture-only" });
    assert.equal(unmounted["unmounted"], true);
    assert.equal(Object.hasOwn(unmounted, "value"), false);

    for (const [css, value] of /** @type {const} */ ([
      ["#focus-flip", "s3cr3t"],
      ["#round-trip", "t0p-s3cr3t"],
    ])) {
      const reply = run({ type: "page_fill", target: { css }, value });
      assert.equal(reply["verified"], true, css);
      assert.equal(Object.hasOwn(reply, "value"), false, css);
    }

    const controls = run({ type: "page_read", format: "controls", count: 20 });
    const serialized = JSON.stringify(controls["items"]);
    assert.equal(serialized.includes("s3cr3t"), false);
    assert.equal(serialized.includes("t0p-s3cr3t"), false);

    assert.partialDeepStrictEqual(
      run({ type: "page_fill", target: { css: "#hide" }, value: "abc" }),
      { dispatched: false, error: { code: "unsupported_action" } },
    );
  },
);

nodeTest(
  "page_fill accepts formatting masks, normalizes textarea line breaks, and preserves signs, case and precision",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
      const input = new HTMLInputElement({ id: "field" });
      const notes = new HTMLTextAreaElement({ id: "notes" });
      document.body.append(input, notes);
      `,
      ctx,
    );
    for (const [type, value, actual, verified] of /** @type {const} */ ([
      ["text", "-50", "50", false],
      ["text", "+100", "100", false],
      ["text", "Hello", "hello", false],
      ["text", "$100", "100%", false],
      ["text", "ABC-123", "ABC123", false],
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
    assert.equal(evalJson("input.events.find(e => e.type === 'input')?.inputType"), "insertText");

    for (const value of ["a\r\nb", "a\rb"]) {
      assert.partialDeepStrictEqual(run({ type: "page_fill", target: { css: "#notes" }, value }), {
        dispatched: true,
        verified: true,
        value: "a\nb",
      });
    }
  },
);

nodeTest("page_fill and page_select report unmounted targets safely on change", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    const unmountInput = new HTMLInputElement({ id: "unmount" });
    unmountInput.addEventListener("change", () => { unmountInput._connected = false; });
    const sel = new HTMLSelectElement({ id: "sel" });
    const opt1 = new HTMLOptionElement({ value: "a" }, "Alpha");
    const opt2 = new HTMLOptionElement({ value: "b" }, "Beta");
    opt1.selected = true;
    sel.options = [opt1, opt2];
    sel.append(opt1, opt2);
    sel.addEventListener("change", () => { sel._connected = false; });
    document.body.append(unmountInput, sel);
    `,
    ctx,
  );
  assert.partialDeepStrictEqual(
    run({ type: "page_fill", target: { css: "#unmount" }, value: "gone" }),
    { dispatched: true, verified: false, unmounted: true, value: "gone" },
  );
  assert.partialDeepStrictEqual(
    run({ type: "page_select", target: { css: "#sel" }, value: "Beta" }),
    { dispatched: true, verified: false, unmounted: true, value: "b" },
  );
});

nodeTest(
  "page_upload targets hidden, labelled, and wrapped file inputs and validates base64",
  () => {
    const { ctx, run } = createDomFixture();
    runInContext(
      `
    const hiddenFile = new HTMLInputElement({ id: "file-hidden", type: "file" });
    hiddenFile.style.display = "none";
    const label = new HTMLLabelElement({ id: "file-label" });
    label.control = hiddenFile;
    const wrapper = new HTMLElement("div", { id: "file-wrap" });
    const wrappedFile = new HTMLInputElement({ type: "file", multiple: "true" });
    wrappedFile.multiple = true;
    wrappedFile.style.display = "none";
    wrapper.append(wrappedFile);
    document.body.append(hiddenFile, label, wrapper);
    `,
      ctx,
    );

    for (const [css, files, names] of /** @type {const} */ ([
      [
        "#file-hidden",
        [
          {
            name: "a.pdf",
            mimeType: "application/pdf",
            base64: Buffer.from("pdf").toString("base64"),
          },
        ],
        ["a.pdf"],
      ],
      [
        "#file-label",
        [{ name: "b.txt", mimeType: "text/plain", base64: Buffer.from("hi").toString("base64") }],
        ["b.txt"],
      ],
      [
        "#file-wrap",
        [
          { name: "1.txt", mimeType: "text/plain", base64: "MQ==" },
          { name: "2.txt", mimeType: "text/plain", base64: "Mg==" },
        ],
        ["1.txt", "2.txt"],
      ],
    ])) {
      assert.partialDeepStrictEqual(run({ type: "page_upload", target: { css }, files }), {
        dispatched: true,
        verified: true,
        count: names.length,
        names,
      });
    }
    assert.equal(runInContext("hiddenFile.files[0].name", ctx), "b.txt");

    runInContext('globalThis.atob = () => { throw new Error("bad b64"); };', ctx);
    assert.partialDeepStrictEqual(
      run({
        type: "page_upload",
        target: { css: "#file-hidden" },
        files: [{ name: "x.bin", mimeType: "", base64: "!!!" }],
      }),
      { dispatched: false, error: { code: "invalid_argument" } },
    );
  },
);
