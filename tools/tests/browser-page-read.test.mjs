import assert from "node:assert/strict";
import nodeTest from "node:test";
import { runInContext } from "node:vm";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { createDomFixture } from "./browser-page-dom.test-support.mjs";
import { loadWorkerFixture } from "./browser-worker.test-support.mjs";

nodeTest("page reads and targets use reflected labels and support older ID references", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    const host = new HTMLElement("x-address");
    const label = new HTMLElement("span");
    label.textContent = "Delivery";
    document.body.append(label, host);
    const root = host.attachShadow();
    const street = new HTMLElement("span", { id: "street" });
    street.textContent = "Street";
    const input = new HTMLInputElement({ "aria-labelledby": "" });
    // Assigning element references clears the attribute, even for labels outside this root.
    input.ariaLabelledByElements = [label, street];
    root.append(street);
    root.append(input);
    root.append(new HTMLInputElement({ "aria-labelledby": "street" }));
    `,
    ctx,
  );
  assert.partialDeepStrictEqual(run({ type: "page_read" }), {
    items: [{ name: "Delivery Street" }, { name: "Street" }],
    total: 2,
  });
  const target = { role: "textbox", name: "Delivery Street" };
  assert.equal(run({ type: "page_wait", target })["matched"], true);
  assert.equal(run({ type: "page_fill", target, value: "Broadway" })["verified"], true);
});

nodeTest("CSS considers matching controls in the document and every open shadow root", () => {
  const { ctx, run, evalJson } = createDomFixture();
  runInContext(
    `
    const outer = new HTMLButtonElement();
    outer.textContent = "Cancel";
    const host = new HTMLElement("x-panel");
    document.body.append(outer, host);
    const nested = new HTMLElement("x-actions");
    host.attachShadow().append(nested);
    const inner = new HTMLButtonElement();
    inner.textContent = "Send";
    nested.attachShadow().append(inner);
    `,
    ctx,
  );
  const target = { css: "button", name: "Send" };
  assert.equal(run({ type: "page_wait", target })["matched"], true);
  assert.equal(run({ type: "page_read", css: "button" })["total"], 2);
  assert.equal(run({ type: "page_click", target })["dispatched"], true);
  assert.deepEqual(evalJson("[outer.clicked, inner.clicked]"), [0, 1]);
  runInContext('outer.textContent = "Send"', ctx);
  assert.partialDeepStrictEqual(run({ type: "page_click", target }), {
    error: { code: "ambiguous_target" },
    dispatched: false,
  });
  assert.deepEqual(evalJson("[outer.clicked, inner.clicked]"), [0, 1]);
  runInContext('outer.style.display = "none"', ctx);
  assert.equal(run({ type: "page_click", target: { css: "button" } })["dispatched"], true);
  assert.deepEqual(evalJson("[outer.clicked, inner.clicked]"), [0, 2]);
});

nodeTest("page_read searches full control names before clipping previews", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    for (const suffix of ["Keep", "Remove"]) {
      document.body.append(new HTMLButtonElement({ "aria-label": "X".repeat(300) + suffix }));
    }
    `,
    ctx,
  );
  const result = run({ type: "page_read", query: "remove" });
  assert.partialDeepStrictEqual(result, {
    total: 1,
    hasMore: false,
    items: [{ name: `${"X".repeat(239)}…` }],
  });
  assert.equal(run({ type: "page_read", query: "…" })["total"], 0);
});

nodeTest("only a presence wait treats a missing frame in the path as pending", () => {
  const { ctx, run } = createDomFixture();
  const panel = createDomFixture();
  const editor = createDomFixture();
  ctx["panelDoc"] = /** @type {unknown} */ (panel.ctx["document"]);
  panel.ctx["editorDoc"] = /** @type {unknown} */ (editor.ctx["document"]);
  runInContext(
    `
    const panel = new HTMLIFrameElement({ id: "panel" });
    panel.contentDocument = panelDoc;
    document.body.append(panel);
    `,
    ctx,
  );
  const frame = ["#panel", "#editor"];
  const wait = { type: "page_wait", frame, target: { css: "#save" } };
  assert.equal(run(wait)["matched"], false);
  assert.partialDeepStrictEqual(run({ ...wait, state: "absent" }), {
    error: { code: "target_not_found" },
  });
  assert.partialDeepStrictEqual(run({ ...wait, type: "page_click" }), {
    error: { code: "target_not_found" },
    dispatched: false,
  });
  runInContext(
    `
    const editor = new HTMLIFrameElement({ id: "editor" });
    const host = new HTMLElement("x-editor");
    document.body.append(host);
    host.attachShadow().append(editor);
    `,
    panel.ctx,
  );
  assert.partialDeepStrictEqual(run(wait), { error: { code: "unsupported_action" } });
  runInContext("editor.contentDocument = editorDoc", panel.ctx);
  runInContext('document.body.append(new HTMLButtonElement({ id: "save" }))', editor.ctx);
  assert.equal(run(wait)["matched"], true);
  runInContext('document.body.append(new HTMLIFrameElement({ id: "editor" }))', panel.ctx);
  assert.partialDeepStrictEqual(run(wait), { error: { code: "ambiguous_target" } });
});

nodeTest("page_read paginates before adding escaped UTF-8 tab metadata", async (t) => {
  t.after(() => {
    Reflect.deleteProperty(globalThis, "chrome");
  });
  const fx = await loadWorkerFixture("read-budget");
  const { ctx, run } = createDomFixture();
  runInContext("document.body.append(new mk.HTMLButtonElement(), new mk.HTMLButtonElement())", ctx);
  const tab = { url: "https://example.org/", title: '漢字"\\'.repeat(30) };
  fx.tabMap.set(8, { ...fx.tabMap.get(8), ...tab });
  const read = { type: "page_read", format: "controls" };
  const first = run({ ...read, count: 1 });
  const replyBytes = Buffer.byteLength(JSON.stringify({ ...first, tab }));
  const step = { ...read, count: 2, replyBytes };
  fx.setScriptImpl(({ args }) => {
    assert.ok(isUnknownArray(args) && isObject(args[0]));
    return [{ result: run(args[0]) }];
  });
  fx.ports[0]?.onMessage.fire({ id: "budget", tabId: "8", step });
  await fx.flush();
  assert.equal(step.replyBytes, replyBytes);
  const reply = fx.posted.at(-1);
  assert.partialDeepStrictEqual(reply, { tab, total: 2, hasMore: true });
  assert.ok(isObject(reply) && isUnknownArray(reply["items"]));
  assert.equal(reply["items"].length, 1);
});

nodeTest("page_read reports document visibility independently of focus for items and text", () => {
  const { ctx, run } = createDomFixture();
  const read = { type: "page_read" };
  assert.partialDeepStrictEqual(run(read), { visibilityState: "hidden", documentHasFocus: false });
  runInContext('document.visibilityState = "visible"', ctx);
  assert.partialDeepStrictEqual(run({ ...read, format: "text" }), {
    visibilityState: "visible",
    documentHasFocus: false,
  });
  runInContext("document.hasFocus = () => true", ctx);
  assert.partialDeepStrictEqual(run(read), { visibilityState: "visible", documentHasFocus: true });
});

nodeTest("page frames ignore hidden matches and expose unique usable selectors", () => {
  const { ctx, run } = createDomFixture();
  const panel = createDomFixture();
  const hidden = createDomFixture();
  ctx["panelDoc"] = /** @type {unknown} */ (panel.ctx["document"]);
  ctx["hiddenDoc"] = /** @type {unknown} */ (hidden.ctx["document"]);
  runInContext(
    `
    const save = new HTMLButtonElement({ id: "save" });
    document.body.append(save);
    globalThis.saveButton = save;
    `,
    panel.ctx,
  );
  runInContext(
    `
    const tracked = new HTMLButtonElement({ id: "tracked" });
    document.body.append(tracked);
    globalThis.trackedButton = tracked;
    `,
    hidden.ctx,
  );
  runInContext(
    `
    const tracker = new mk.HTMLIFrameElement({ id: "panel", name: "editor", src: "https://tracker.test/" });
    tracker.style.display = "none";
    tracker.contentDocument = hiddenDoc;
    const visiblePanel = new mk.HTMLIFrameElement({ id: "panel", name: "editor", src: "https://panel.test/" });
    visiblePanel.contentDocument = panelDoc;
    const shadowHost = new mk.HTMLElement("x-host");
    const shadowRoot = shadowHost.attachShadow();
    const shadowFrame = new mk.HTMLIFrameElement({ name: "editor", src: "https://panel.test/", title: "Shadow" });
    shadowFrame.contentDocument = hiddenDoc;
    shadowRoot.append(shadowFrame);
    const clash = new mk.HTMLIFrameElement({ id: "clash" });
    clash.contentDocument = hiddenDoc;
    const clashText = new mk.HTMLElement("div");
    clashText.attrs.id = "clash";
    const embed = new mk.HTMLIFrameElement({ src: "https://embed.test/view?a=1" });
    embed.contentDocument = hiddenDoc;
    document.body.append(tracker, visiblePanel, shadowHost, clash, clashText, embed);
    `,
    ctx,
  );

  // A hidden tracking iframe matching the frame selector is ignored for waits, clicks and navigability.
  const hiddenSelector = 'iframe[src="https://tracker.test/"]';
  assert.deepEqual(
    run({ type: "page_wait", frame: [hiddenSelector], target: { css: "#tracked" } }),
    {
      matched: false,
    },
  );
  const hiddenClick = run({
    type: "page_click",
    frame: [hiddenSelector],
    target: { css: "#tracked" },
  });
  assert.partialDeepStrictEqual(hiddenClick, {
    dispatched: false,
    error: { code: "target_not_found" },
  });
  assert.match(JSON.stringify(hiddenClick), /1 hidden match found/u);

  // A duplicate hidden id does not make the visible frame ambiguous.
  const clicked = run({ type: "page_click", frame: ["#panel"], target: { css: "#save" } });
  assert.equal(clicked["dispatched"], true);
  assert.equal(panel.evalJson("saveButton.clicked"), 1);
  assert.equal(hidden.evalJson("trackedButton.clicked"), 0);
  assert.equal(
    run({ type: "page_wait", frame: ["#panel"], target: { css: "#save" } })["matched"],
    true,
  );

  const read = run({ type: "page_read", format: "frames" });
  assert.equal(read["total"], 4);
  assert.ok(isUnknownArray(read["items"]));
  const items = read["items"].filter(isObject);
  const panelItem = items.find((item) => item["id"] === "panel");
  assert.ok(panelItem);
  assert.equal(panelItem["selector"], "#panel");
  const shadowItem = items.find((item) => item["title"] === "Shadow");
  assert.ok(shadowItem);
  assert.equal(shadowItem["selector"], 'iframe[title="Shadow"]');
  assert.equal(shadowItem["id"], undefined);
  const embedItem = items.find((item) => item["src"] === "https://embed.test/view?a=1");
  assert.ok(embedItem);
  assert.equal(embedItem["selector"], 'iframe[src="https://embed.test/view?a=1"]');
  const clashItem = items.find((item) => item["id"] === "clash");
  assert.ok(clashItem);
  assert.equal(clashItem["selector"], "iframe#clash");
  assert.equal(
    run({
      type: "page_wait",
      frame: ["iframe#clash"],
      target: { css: "#tracked" },
    })["matched"],
    true,
  );
});

nodeTest("rendered text follows nested shadow roots, slots, and block boundaries", () => {
  const { ctx, run } = createDomFixture();
  runInContext(
    `
    const buttonHost = new mk.HTMLButtonElement({ id: "buy" });
    const buttonInner = new mk.HTMLElement("x-button");
    buttonInner.style.display = "inline";
    const buttonRoot = buttonInner.attachShadow();
    buttonHost.append(buttonInner);
    buttonRoot.append(new mk.Text("Buy   "));
    const buttonLabel = new mk.HTMLElement("x-label");
    buttonLabel.style.display = "inline";
    buttonLabel.attachShadow().append(new mk.Text("  now"));
    buttonRoot.append(buttonLabel);
    const style = new mk.HTMLElement("style");
    style.textContent = ".noise{}";
    buttonRoot.append(style);

    const slotHost = new mk.HTMLElement("x-card");
    const slotRoot = slotHost.attachShadow();
    const slot = new mk.HTMLSlotElement();
    slot.style.display = "contents";
    const slotted = new mk.Text("Slotted");
    slot._assigned = [slotted];
    slotRoot.append(new mk.Text("Before "), slot, new mk.Text(" after"));
    slotHost.append(slotted);

    const paragraphs = new mk.HTMLElement("x-paragraphs");
    const paragraphRoot = paragraphs.attachShadow();
    const firstP = new mk.HTMLElement("p");
    firstP.textContent = "First";
    const secondP = new mk.HTMLElement("p");
    secondP.textContent = "Second";
    const lines = new mk.HTMLElement("span");
    const br = new mk.HTMLElement("br");
    lines.append(new mk.Text("Line1"), br, new mk.Text("Line2"));
    const preHost = new mk.HTMLElement("div");
    preHost.style.whiteSpace = "pre-wrap";
    preHost.attachShadow().append(new mk.Text("Pre  Text"));
    const nbspHost = new mk.HTMLElement("x-nbsp");
    nbspHost.style.display = "inline";
    nbspHost.style.whiteSpace = "normal";
    nbspHost.attachShadow().append(new mk.Text("A" + String.fromCharCode(160) + "B   C"));
    paragraphRoot.append(firstP, secondP, lines, preHost, nbspHost);

    const link = new HTMLAnchorElement({ href: "https://example.org/" });
    link.href = "https://example.org/";
    const linkInner = new mk.HTMLElement("x-link");
    linkInner.style.display = "inline";
    const linkRoot = linkInner.attachShadow();
    link.append(linkInner);
    linkRoot.append(new mk.Text("Shadow "));
    const linkIcon = new mk.HTMLElement("x-icon");
    linkIcon.style.display = "inline";
    linkIcon.attachShadow().append(new mk.Text("link"));
    linkRoot.append(linkIcon);

    const row = new mk.HTMLElement("tr");
    const cell = new mk.HTMLElement("td");
    const cellHost = new mk.HTMLElement("x-cell");
    cellHost.attachShadow().append(new mk.Text("Cell"));
    cell.append(cellHost);
    const secondCell = new mk.HTMLElement("td");
    secondCell.textContent = "Two";
    row.append(cell, secondCell);

    const plain = new mk.HTMLElement("div");
    plain.append(new mk.Text("ignored"));
    Object.defineProperty(plain, "innerText", { get: () => "Row1\\nRow2" });

    document.body.append(buttonHost, slotHost, paragraphs, link, row, plain);
    `,
    ctx,
  );

  const controls = run({ type: "page_read", format: "controls" });
  assert.ok(isUnknownArray(controls["items"]));
  assert.ok(
    controls["items"]
      .filter(isObject)
      .some((item) => item["role"] === "button" && item["name"] === "Buy now"),
  );
  assert.equal(
    run({ type: "page_wait", target: { role: "button", name: "Buy now" } })["matched"],
    true,
  );

  const links = run({ type: "page_read", format: "links" });
  assert.ok(isUnknownArray(links["items"]));
  assert.ok(
    links["items"]
      .filter(isObject)
      .some((item) => item["name"] === "Shadow link" && item["text"] === "Shadow link"),
  );

  const rows = run({ type: "page_read", format: "rows" });
  assert.ok(isUnknownArray(rows["items"]));
  const rowItem = rows["items"].filter(isObject).find((item) => Array.isArray(item["cells"]));
  assert.ok(rowItem);
  assert.deepEqual(rowItem["cells"], ["Cell", "Two"]);

  const text = run({ type: "page_read", format: "text" });
  assert.equal(typeof text["text"], "string");
  const content = String(text["text"]);
  assert.ok(content.includes("Buy now"));
  assert.ok(!content.includes("Buy  now"));
  assert.ok(content.includes("Pre  Text"));
  assert.ok(content.includes(`A${String.fromCharCode(160)}B C`));
  assert.ok(!content.includes(`A${String.fromCharCode(160)}B   C`));
  assert.ok(content.includes("Before Slotted after"));
  assert.ok(content.includes("First\nSecond"));
  assert.ok(!content.startsWith("\n"));
  assert.ok(!content.endsWith("\n"));
  assert.ok(content.includes("Line1\nLine2"));
  assert.ok(content.includes("Shadow link"));
  assert.ok(content.includes("Row1\nRow2"));
  const flat = content.replace(/\s+/gu, " ");
  assert.ok(flat.includes("Cell Two"));
  assert.ok(!flat.includes("FirstSecond"));
});

nodeTest(
  "page_select and reads report multiple selected values without native option controls",
  () => {
    const { ctx, run, evalJson } = createDomFixture();
    runInContext(
      `
    const multi = new mk.HTMLSelectElement({ id: "multi", multiple: "true" });
    multi.multiple = true;
    const alpha = new mk.HTMLOptionElement({ value: "a" }, "Alpha");
    alpha.append(new mk.Text("Alpha"));
    const beta = new mk.HTMLOptionElement({ value: "b" }, "Beta");
    beta.append(new mk.Text("Beta"));
    alpha.selected = true;
    multi.options = [alpha, beta];
    multi.append(alpha, beta);
    document.body.append(multi);
    `,
      ctx,
    );

    const chosen = run({ type: "page_select", target: { css: "#multi" }, value: "Beta" });
    assert.partialDeepStrictEqual(chosen, {
      dispatched: true,
      verified: true,
      value: "a",
      values: ["a", "b"],
    });
    assert.equal(evalJson("beta.selected"), true);

    const reselected = run({ type: "page_select", target: { css: "#multi" }, value: "Alpha" });
    assert.partialDeepStrictEqual(reselected, {
      dispatched: false,
      verified: true,
      value: "a",
      values: ["a", "b"],
    });

    const read = run({ type: "page_read", format: "controls" });
    assert.ok(isUnknownArray(read["items"]));
    const items = read["items"].filter(isObject);
    const selectItem = items.find((item) => item["role"] === "listbox");
    assert.ok(selectItem);
    assert.equal(selectItem["value"], "a");
    assert.deepEqual(selectItem["values"], ["a", "b"]);
    assert.equal(items.filter((item) => item["role"] === "option").length, 0);
  },
);

nodeTest(
  "page_read text includes visibility:visible children inside visibility:hidden shadow components",
  () => {
    const { ctx, run } = createDomFixture();
    runInContext(
      `
    const host = new mk.HTMLElement("x-secret");
    host.style.visibility = "hidden";
    const root = host.attachShadow();
    const hiddenLeaf = new mk.HTMLElement("span");
    hiddenLeaf.textContent = "Hidden leaf";
    const visibleLeaf = new mk.HTMLElement("span");
    visibleLeaf.style.visibility = "visible";
    visibleLeaf.textContent = "Revealed leaf";
    const wrapper = new mk.HTMLElement("div");
    const revealedNested = new mk.HTMLElement("span");
    revealedNested.style.visibility = "visible";
    revealedNested.textContent = "Nested visible";
    wrapper.append(new mk.Text("Hidden nested"), revealedNested);
    root.append(new mk.Text("Hidden direct"), hiddenLeaf, visibleLeaf, wrapper);
    document.body.append(host);
    `,
      ctx,
    );

    const read = run({ type: "page_read", format: "text" });
    assert.equal(typeof read["text"], "string");
    const content = String(read["text"]);
    assert.ok(content.includes("Revealed leaf"));
    assert.ok(content.includes("Nested visible"));
    assert.ok(!content.includes("Hidden direct"));
    assert.ok(!content.includes("Hidden leaf"));
    assert.ok(!content.includes("Hidden nested"));
  },
);

nodeTest(
  "page visibility, control roles and targeting errors handle display:contents, tabindex, prototype tags and samples",
  () => {
    const { ctx, run } = createDomFixture();
    runInContext(
      `
      const contentsWrap = new HTMLElement("div", { id: "contents" });
      contentsWrap.style.display = "contents";
      const contentsBtn = new HTMLButtonElement({ id: "contents-btn" });
      contentsBtn.textContent = "Inside";
      contentsWrap.append(contentsBtn);

      const contentsText = new HTMLElement("span", { id: "contents-text" });
      contentsText.style.display = "contents";
      contentsText.append(new Text("Label"));

      const contentsHidden = new HTMLElement("div", { id: "contents-hidden" });
      contentsHidden.style.display = "contents";
      const hiddenChild = new HTMLElement("span");
      hiddenChild.style.display = "none";
      contentsHidden.append(hiddenChild);

      const negTab = new HTMLElement("div", { tabindex: "-1" });
      negTab.textContent = "Focus guard";
      const ctor = new HTMLElement("constructor", { tabindex: "0" });
      const proto = new HTMLElement("__proto__", { tabindex: "0" });

      const h1 = new HTMLElement("div", { class: "ghost" });
      h1.style.display = "none";
      const h2 = new HTMLElement("div", { class: "ghost" });
      h2.style.display = "none";
      const dups = ["First", "Second", "Third", "Fourth"].map((label) => {
        const button = new HTMLButtonElement({ class: "dup" });
        button.textContent = label;
        return button;
      });

      document.body.append(
        contentsWrap,
        contentsText,
        contentsHidden,
        negTab,
        ctor,
        proto,
        h1,
        h2,
        ...dups,
      );
      `,
      ctx,
    );

    assert.equal(run({ type: "page_wait", target: { css: "#contents" } })["matched"], true);
    assert.equal(run({ type: "page_wait", target: { css: "#contents-text" } })["matched"], true);
    assert.equal(run({ type: "page_wait", target: { css: "#contents-hidden" } })["matched"], false);

    const controls = run({ type: "page_read", format: "controls", count: 100 });
    assert.ok(isUnknownArray(controls["items"]));
    const items = controls["items"].filter(isObject);
    assert.equal(
      items.some((item) => item["name"] === "Focus guard"),
      false,
    );
    assert.equal(
      items.some((item) => item["role"] === "constructor"),
      true,
    );
    assert.equal(
      items.some((item) => item["role"] === "__proto__"),
      true,
    );

    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: ".ghost" } }), {
      error: {
        code: "target_not_found",
        message: "No matching visible element (2 hidden matches found).",
      },
    });
    assert.partialDeepStrictEqual(run({ type: "page_click", target: { css: ".dup" } }), {
      error: {
        code: "ambiguous_target",
        message:
          'Multiple matching visible elements (4 found: button "First", button "Second", button "Third"). Narrow the selector.',
      },
    });
  },
);
