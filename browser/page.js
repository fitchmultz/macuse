/**
 * @typedef {{ref?:string, css?:string, role?:string, name?:string, text?:string}} Target
 * @typedef {{type:"page_read", format?:"controls"|"links"|"rows"|"frames"|"text", css?:string,
 *   query?:string, start?:number, count?:number, replyBytes?:number}} ReadStep
 * @typedef {{url:string, title:string}} Page
 * @typedef {{type:"page_wait", target?:Target, text?:string, url?:string, state?:"present"|"absent",
 *   timeoutMs?:number}} WaitStep
 * @typedef {{type:"page_click", target:Target} | {type:"page_check", target:Target, checked:boolean}
 *   | {type:"page_fill"|"page_select", target:Target, value:string}} EditStep
 * @typedef {(ReadStep|WaitStep|EditStep) & {frame?:string[]}} PageStep
 * @typedef {{ref?:string, role?:string, name?:string, text?:string, href?:string, src?:string,
 *   title?:string, sameOrigin?:boolean, cells?:string[], value?:string, disabled?:boolean,
 *   checked?:boolean, selected?:boolean, expanded?:boolean, required?:boolean, readOnly?:boolean}} Item
 */

/**
 * Serialized verbatim for both scripting.executeScript and Apple Events. Each invocation
 * performs one synchronous observation or action; deadlines and waits belong to the host.
 * @param {PageStep} step
 */
export function runPage(step) {
  let dispatched = false;

  class PageError extends Error {
    /** @param {string} code @param {string} message @param {string} [href] */
    constructor(code, message, href) {
      super(message);
      this.code = code;
      this.href = href;
    }
  }

  /** @param {string | null} text */
  function normalize(text) {
    return (text ?? "").replace(/\s+/gu, " ").trim();
  }

  /** @param {Document} root @param {string} css */
  function select(root, css) {
    try {
      return root.querySelectorAll(css);
    } catch {
      throw new PageError("invalid_argument", "Invalid CSS selector.");
    }
  }

  /** @template T @param {ArrayLike<T>} options @param {string} what @returns {T} */
  function unique(options, what) {
    const first = options[0];
    if (first === undefined) {
      throw new PageError("target_not_found", `No matching ${what}.`);
    }
    if (options.length > 1) {
      throw new PageError("ambiguous_target", `Multiple matching ${what}s. Narrow the selector.`);
    }
    return first;
  }

  /** @param {Document} root @param {string} css */
  function enterFrame(root, css) {
    const frame = unique(select(root, css), "frame");
    if (!(frame instanceof (root.defaultView ?? window).HTMLIFrameElement)) {
      throw new PageError("invalid_argument", "Frame selector must identify an iframe.");
    }
    if (frame.contentDocument === null) {
      throw new PageError("unsupported_action", "Cross-origin or inaccessible frame.");
    }
    return frame.contentDocument;
  }

  /** @type {Document} */
  let doc = document;
  let view = window;

  // Keep refs out of markup. A new document gets a new registry, and neither index
  // keeps removed nodes alive. A re-render is never permission to pick a replacement.
  function registry() {
    const key = Symbol.for("macuse.page.refs");
    /** @type {Document & {[key]?: ReturnType<typeof newRegistry>}} */
    const owner = doc;
    if (owner[key]) {
      return owner[key];
    }
    const index = newRegistry();
    Object.defineProperty(owner, key, { value: index });
    return index;
  }

  function newRegistry() {
    /** @type {WeakMap<Element,string>} */
    const ids = new WeakMap();
    /** @type {Map<string,WeakRef<Element>>} */
    const nodes = new Map();
    /** @type {FinalizationRegistry<string>} */
    const cleanup = new FinalizationRegistry((id) => nodes.delete(id));
    return { ids, nodes, cleanup };
  }

  /** @param {Element} element */
  function reference(element) {
    const { ids, nodes, cleanup } = registry();
    const existing = ids.get(element);
    if (existing !== undefined) {
      return existing;
    }
    const id = Array.from(crypto.getRandomValues(new Uint32Array(3)), (word) =>
      word.toString(36),
    ).join("");
    ids.set(element, id);
    nodes.set(id, new WeakRef(element));
    cleanup.register(element, id);
    return id;
  }

  /** @param {Element} element */
  function visible(element) {
    if (element.closest("script,style,template,noscript,[hidden],[aria-hidden=true]")) {
      return false;
    }
    const root = element.getRootNode();
    if (root instanceof view.ShadowRoot && !visible(root.host)) {
      return false;
    }
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({ visibilityProperty: true });
    }
    if (view.getComputedStyle(element).visibility === "hidden") {
      return false;
    }
    /** @type {Element | null} */
    let node = element;
    while (node) {
      if (view.getComputedStyle(node).display === "none") {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  }

  /** @param {Element} element */
  function rendered(element) {
    return "innerText" in element && typeof element.innerText === "string"
      ? element.innerText
      : element.textContent;
  }

  /** @param {Element | ShadowRoot} root @returns {Generator<Element>} */
  function* tree(root) {
    const walker = doc.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node instanceof view.Element) {
        yield node;
        if (node.shadowRoot) {
          yield* tree(node.shadowRoot);
        }
      }
    }
  }

  const links = "a:any-link,area:any-link";
  const xlink = "http://www.w3.org/1999/xlink";
  const controls =
    `${links},button,input:not([type=hidden]),select,textarea,summary,[contenteditable]:not([contenteditable=false]),[tabindex],[onclick],` +
    [
      "button",
      "checkbox",
      "combobox",
      "link",
      "listbox",
      "menuitem",
      "menuitemcheckbox",
      "menuitemradio",
      "option",
      "radio",
      "searchbox",
      "slider",
      "spinbutton",
      "switch",
      "tab",
      "textbox",
      "treeitem",
    ]
      .map((value) => `[role~="${value}"]`)
      .join(",");
  const rowSelector = "tr,[role=row]";
  /** @type {Record<string,string>} */
  const nativeRoles = {
    summary: "button",
    textarea: "textbox",
    tr: "row",
    td: "cell",
    nav: "navigation",
    li: "listitem",
    ul: "list",
    ol: "list",
    progress: "progressbar",
    output: "status",
  };

  /** @param {HTMLInputElement} element */
  function inputRole(element) {
    switch (element.type) {
      case "button":
      case "image":
      case "reset":
      case "submit":
        return "button";
      case "checkbox":
      case "radio":
        return element.type;
      case "range":
        return "slider";
      case "number":
        return "spinbutton";
      case "search":
        return element.list ? "combobox" : "searchbox";
      case "email":
      case "tel":
      case "url":
      case "text":
        return element.list ? "combobox" : "textbox";
      default:
        return "input";
    }
  }

  /** @param {Element} element */
  function role(element) {
    const explicit = /\S+/u.exec(normalize(element.getAttribute("role")));
    if (explicit) {
      return explicit[0];
    }
    if (element instanceof view.HTMLInputElement) {
      return inputRole(element);
    }
    if (element instanceof view.HTMLSelectElement) {
      return element.multiple || element.size > 1 ? "listbox" : "combobox";
    }
    if (element.matches(links)) {
      return "link";
    }
    if (element.matches("h1,h2,h3,h4,h5,h6")) {
      return "heading";
    }
    if (element.matches("[contenteditable]:not([contenteditable=false])")) {
      return "textbox";
    }
    return nativeRoles[element.localName] ?? element.localName;
  }

  /** @param {Element} element */
  function labelledBy(element) {
    const ids = normalize(element.getAttribute("aria-labelledby"));
    if (ids === "") {
      return "";
    }
    const root = element.getRootNode();
    const scope = root instanceof view.ShadowRoot ? root : doc;
    return normalize(
      ids
        .split(" ")
        .map((id) => scope.getElementById(id)?.textContent)
        .join(" "),
    );
  }

  // A wrapping label names its input, not every option in the enclosed select.
  /** @param {Node} node @returns {string} */
  function labelText(node) {
    if (node instanceof view.Text) {
      return node.data;
    }
    if (
      !(node instanceof view.Element) ||
      node.matches("input,select,textarea,button") ||
      !visible(node)
    ) {
      return "";
    }
    if (node instanceof view.HTMLImageElement) {
      return node.alt;
    }
    return Array.from(node.childNodes, labelText).join("");
  }

  /** @param {Element} element */
  function nativeLabel(element) {
    if (
      element instanceof view.HTMLInputElement ||
      element instanceof view.HTMLSelectElement ||
      element instanceof view.HTMLTextAreaElement ||
      element instanceof view.HTMLButtonElement
    ) {
      return normalize(Array.from(element.labels ?? [], labelText).join(" "));
    }
    return "";
  }

  /** @param {Element} element */
  function contentName(element) {
    if (
      element instanceof view.HTMLInputElement &&
      element.matches("[type=button],[type=reset],[type=submit]")
    ) {
      return normalize(element.value);
    }
    if (element.matches("input,select,textarea,[contenteditable]")) {
      return normalize(element.getAttribute("placeholder"));
    }
    // Generic wrappers have descendant text, not a control name.
    if (
      !element.matches(controls) &&
      !element.matches("h1,h2,h3,h4,h5,h6,th,td,tr,option,[role]")
    ) {
      return "";
    }
    const text = normalize(rendered(element));
    if (text !== "") {
      return text;
    }
    return normalize(element.querySelector("img[alt]")?.getAttribute("alt") ?? "");
  }

  /** @param {Element} element */
  function name(element) {
    for (const label of [
      labelledBy(element),
      normalize(element.getAttribute("aria-label")),
      nativeLabel(element),
      normalize(element.getAttribute("alt")),
    ]) {
      if (label !== "") {
        return label;
      }
    }
    const content = contentName(element);
    return content === "" ? normalize(element.getAttribute("title")) : content;
  }

  /** @param {Element} element @param {Target} target */
  function matches(element, target) {
    if (target.role !== undefined && role(element) !== normalize(target.role)) {
      return false;
    }
    if (
      !visible(element) ||
      (target.name !== undefined && name(element) !== normalize(target.name))
    ) {
      return false;
    }
    if (target.text === undefined) {
      return true;
    }
    const text = normalize(target.text);
    if (normalize(rendered(element)) !== text) {
      return false;
    }
    // A bare text lookup should not select all of the matching label's ancestors.
    return (
      Object.keys(target).length > 1 ||
      !Array.from(element.children).some(
        (child) => visible(child) && normalize(rendered(child)) === text,
      )
    );
  }

  /** @param {string} ref */
  function fromRef(ref) {
    const node = registry().nodes.get(ref)?.deref();
    if (!node || !node.isConnected || node.ownerDocument !== doc) {
      throw new PageError(
        "stale_snapshot",
        "Page ref expired or was replaced. Read fresh controls.",
      );
    }
    return visible(node) ? [node] : [];
  }

  /** @param {Target} target */
  function locate(target) {
    if (target.ref !== undefined) {
      return fromRef(target.ref);
    }
    // Explicit CSS has native document scope and avoids scanning the entire tree.
    const nodes = target.css === undefined ? tree(doc.documentElement) : select(doc, target.css);
    const found = [];
    for (const element of nodes) {
      if (matches(element, target)) {
        found.push(element);
        if (found.length === 2) {
          break;
        }
      }
    }
    return found;
  }

  /** @param {Element} element */
  function disabled(element) {
    return (
      element.matches(":disabled") ||
      element.closest('button:disabled,[aria-disabled="true"],[inert]') !== null
    );
  }

  /** @param {Element} element @param {string} key */
  function booleanState(element, key) {
    const value = element.getAttribute(key);
    if (value === "true" || value === "false") {
      return value === "true";
    }
    return;
  }

  /** @param {Element} element */
  function checked(element) {
    if (
      element instanceof view.HTMLInputElement &&
      element.matches("[type=checkbox],[type=radio]")
    ) {
      return element.indeterminate ? undefined : element.checked;
    }
    return booleanState(element, "aria-checked");
  }

  /** @param {Element} element */
  function fieldValue(element) {
    if (
      element instanceof view.HTMLInputElement &&
      !element.matches("[type=password],[type=hidden],[type=file]")
    ) {
      return element.value;
    }
    if (element instanceof view.HTMLSelectElement || element instanceof view.HTMLTextAreaElement) {
      return element.value;
    }
    return;
  }

  /** @param {Element} link */
  function svgAnchor(link) {
    return typeof view.SVGAElement === "function" && link instanceof view.SVGAElement ? link : null;
  }

  /** @param {Element} link */
  function linkHref(link) {
    if (link instanceof view.HTMLAnchorElement || link instanceof view.HTMLAreaElement) {
      return link.href;
    }
    // SVG reflects its current href (including xlink:href) as a relative animated string.
    const raw =
      svgAnchor(link)?.href.animVal ??
      link.getAttribute("href") ??
      link.getAttributeNS(xlink, "href") ??
      "";
    try {
      return new URL(raw, link.baseURI).href;
    } catch {
      return raw;
    }
  }

  /** @param {Element} element @returns {Item} */
  function controlRecord(element) {
    /** @type {Item} */
    const item = { role: role(element), name: name(element) };
    const states = {
      value: fieldValue(element),
      checked: checked(element),
      selected: booleanState(element, "aria-selected"),
      expanded: booleanState(element, "aria-expanded"),
    };
    for (const [key, value] of Object.entries(states)) {
      if (value !== undefined) {
        Object.assign(item, { [key]: value });
      }
    }
    if (disabled(element)) {
      item.disabled = true;
    }
    if (element.matches(":required,[aria-required=true]")) {
      item.required = true;
    }
    if (element.matches("[readonly],[aria-readonly=true]")) {
      item.readOnly = true;
    }
    if (element.matches(links)) {
      item.href = linkHref(element);
    }
    return item;
  }

  /** @param {Element} element @param {ReadStep["format"]} format @returns {Item} */
  function record(element, format) {
    if (format === "links") {
      return {
        role: role(element),
        name: name(element),
        href: linkHref(element),
        text: normalize(rendered(element)),
      };
    }
    if (format === "frames" && element instanceof view.HTMLIFrameElement) {
      return {
        title: element.title,
        name: element.name,
        src: element.src,
        sameOrigin: element.contentDocument !== null,
      };
    }
    if (format === "rows") {
      const cells = Array.from(
        element.querySelectorAll(
          "th,td,[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]",
        ),
      )
        .filter((cell) => cell.closest(rowSelector) === element && visible(cell))
        .map((cell) => normalize(rendered(cell)));
      return { cells };
    }
    return controlRecord(element);
  }

  /** @param {Element[]} roots */
  function textOf(roots) {
    const parts = [];
    for (const root of roots) {
      parts.push(rendered(root));
      for (const element of tree(root)) {
        if (element.shadowRoot) {
          parts.push(...Array.from(element.shadowRoot.children).filter(visible).map(rendered));
        }
      }
    }
    return parts.join("\n");
  }

  const defaultUnits = 12_000;

  /** @param {ReadStep} request @param {Page} page */
  function read(request, page) {
    const roots =
      request.css === undefined
        ? [doc.querySelector("body") ?? doc.documentElement]
        : Array.from(select(doc, request.css)).filter(visible);
    const query = normalize(request.query ?? "").toLowerCase();
    if (request.format === "text") {
      const start = request.start ?? 0;
      let text = textOf(roots);
      if (query !== "") {
        text = text
          .split("\n")
          .filter((line) => normalize(line).toLowerCase().includes(query))
          .join("\n");
      }
      const end = start + (request.count ?? defaultUnits);
      const result = {
        ...page,
        text: text.slice(start, end),
        total: text.length,
        hasMore: end < text.length,
      };
      if (
        request.replyBytes !== undefined &&
        new TextEncoder().encode(JSON.stringify(result)).byteLength > request.replyBytes
      ) {
        throw new PageError(
          "action_failed",
          "Text exceeds the browser reply limit. Request a smaller count and advance start.",
        );
      }
      return result;
    }
    return readItems(roots, request, query, page);
  }

  /** @param {Element[]} roots @param {ReadStep["format"]} format */
  function* candidates(roots, format) {
    const selector = { controls, links, rows: rowSelector, frames: "iframe", text: "" }[
      format ?? "controls"
    ];
    const seen = roots.length > 1 ? new Set() : null;
    for (const root of roots) {
      for (const element of tree(root)) {
        if (element.matches(selector) && seen?.has(element) !== true && visible(element)) {
          seen?.add(element);
          yield element;
        }
      }
    }
  }

  /** @param {Item} item @param {string} query */
  function includesQuery(item, query) {
    return Object.values(item)
      .flat()
      .some((part) => typeof part === "string" && normalize(part).toLowerCase().includes(query));
  }

  /**
   * Measure the empty page once, then each complete JSON record once. The wire
   * limit is UTF-8 bytes; the default reading size is UTF-16 units.
   * @param {ReadStep} request
   * @param {Page & {items: Item[], total:number, hasMore:boolean}} result
   * @returns {(item: Item, last: boolean) => boolean}
   */
  function itemBudget(request, result) {
    if (request.replyBytes === undefined && request.count !== undefined) {
      return () => true;
    }
    const header = JSON.stringify(result);
    const encoder = request.replyBytes === undefined ? null : new TextEncoder();
    let bytes = (request.replyBytes ?? Infinity) - (encoder?.encode(header).byteLength ?? 0);
    let units = request.count === undefined ? defaultUnits - header.length : Infinity;
    if (bytes < 0) {
      throw new PageError("action_failed", "Page title and URL exceed the browser reply limit.");
    }
    return (item, last) => {
      const json = JSON.stringify(item);
      // Subsequent records need a comma; changing hasMore from true to false adds one byte.
      const extra = Number(result.items.length > 0) + Number(last);
      units -= json.length + extra;
      if (units < 0 && result.items.length > 0) {
        return false;
      }
      bytes -= (encoder?.encode(json).byteLength ?? 0) + extra;
      if (bytes < 0 && result.items.length === 0) {
        throw new PageError(
          "action_failed",
          "One full record exceeds the browser reply limit. Narrow the query or read paged text with format:text.",
        );
      }
      if (units < 0) {
        throw new PageError(
          "action_failed",
          "First record exceeds the default page size. Set count:1 to read it whole, or narrow the query or CSS scope.",
        );
      }
      return bytes >= 0;
    };
  }

  /** @param {Element[]} roots @param {ReadStep} request @param {string} query */
  function pageNodes(roots, request, query) {
    const { start = 0, count = 50 } = request;
    let total = 0;
    // Count all matches before sizing the envelope. Retain nodes, not large field
    // values, and materialize only the requested page.
    const nodes = [];
    for (const element of candidates(roots, request.format)) {
      if (query !== "" && !includesQuery(record(element, request.format), query)) {
        continue;
      }
      if (total++ >= start && nodes.length < count) {
        nodes.push(element);
      }
    }
    return { nodes, start, total };
  }

  /** @param {Element[]} roots @param {ReadStep} request @param {string} query @param {Page} page */
  function readItems(roots, request, query, page) {
    const { nodes, start, total } = pageNodes(roots, request, query);
    /** @type {Item[]} */
    const items = [];
    const result = { ...page, items, total, hasMore: start < total };
    const fits = itemBudget(request, result);
    for (const element of nodes) {
      const item = record(element, request.format);
      if (item.role !== undefined) {
        item.ref = reference(element);
      }
      if (!fits(item, start + items.length + 1 === total)) {
        break;
      }
      items.push(item);
    }
    result.hasMore = start + items.length < total;
    return result;
  }

  /** @param {WaitStep} request */
  function wait(request) {
    if (request.url !== undefined) {
      return doc.URL.includes(request.url);
    }
    if (request.target) {
      return locate(request.target).length > 0;
    }
    return normalize(textOf([doc.querySelector("body") ?? doc.documentElement])).includes(
      normalize(request.text ?? ""),
    );
  }

  /** @param {Element} owner @param {string | null} [override] */
  function targetsOtherContext(owner, override) {
    const explicit = override ?? owner.getAttribute("target");
    // Blink falls back to the first base target for both omitted and empty targets.
    const target =
      explicit === null || explicit === ""
        ? (doc.querySelector("base[target]")?.getAttribute("target") ?? "")
        : explicit;
    if (["", "_self", "_parent", "_top"].includes(target.toLowerCase())) {
      return false;
    }
    return (
      target !== view.name ||
      target.toLowerCase() === "_blank" ||
      owner.matches("[rel~=noopener i],[rel~=noreferrer i]")
    );
  }

  /** @param {Element | null} control */
  function guardSubmit(control) {
    if (!(control instanceof view.HTMLButtonElement || control instanceof view.HTMLInputElement)) {
      return;
    }
    const form = control.form;
    if (!form || !["submit", "image"].includes(control.type)) {
      return;
    }
    const method = control.getAttribute("formmethod") ?? form.getAttribute("method");
    if (
      method?.toLowerCase() !== "dialog" &&
      targetsOtherContext(form, control.getAttribute("formtarget"))
    ) {
      throw new PageError(
        "focus_required",
        "This form targets another tab or window. Use a same-tab submit control instead.",
      );
    }
  }

  // Activation follows the composed click path, including slots and shadow hosts.
  /** @param {Element} element @param {string} selector */
  function clickOwner(element, selector) {
    /** @type {Element | null} */
    let node = element;
    while (node) {
      if (node.matches(selector)) {
        return node;
      }
      const root = node.getRootNode();
      node =
        node.assignedSlot ??
        node.parentElement ??
        (root instanceof view.ShadowRoot ? root.host : null);
    }
    return null;
  }

  /** @param {Element} link */
  function linkTarget(link) {
    const target = svgAnchor(link)?.target.animVal ?? link.getAttribute("target") ?? "";
    return target === "" &&
      link instanceof view.SVGElement &&
      link.getAttributeNS(xlink, "show") === "new"
      ? "_blank"
      : target;
  }

  /** @param {Element} element */
  function htmlControl(element) {
    if (!(element instanceof view.HTMLElement)) {
      throw new PageError("unsupported_action", "Target the containing HTML control.");
    }
    return element;
  }

  /** @param {Element} element */
  function click(element) {
    const link = clickOwner(element, links);
    if (link && targetsOtherContext(link, linkTarget(link))) {
      throw new PageError(
        "focus_required",
        "This link targets another tab or window. Use page_read with format:links, then page_open with the href to open it in an inactive tab.",
        linkHref(link),
      );
    }
    const control = clickOwner(element, "button,input,label");
    guardSubmit(control instanceof view.HTMLLabelElement ? control.control : control);
    const html = htmlControl(element);
    dispatched = true;
    html.click();
  }

  /** @param {HTMLElement} element @param {boolean} wanted */
  function check(element, wanted) {
    const current = checked(element);
    if (current === undefined) {
      throw new PageError("unsupported_action", "Expected a checkable control with a known state.");
    }
    if (current !== wanted) {
      if (!wanted && role(element) === "radio") {
        throw new PageError(
          "unsupported_action",
          "Select another radio button to change the group.",
        );
      }
      click(element);
    }
    return checked(element) === wanted;
  }

  /** @param {HTMLElement} element @param {object} prototype @param {string} key @param {string} value */
  function setField(element, prototype, key, value) {
    // Use the browser setter even when controlled fields install their own value tracker.
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (!descriptor?.set) {
      throw new PageError("unsupported_action", "This field has no native setter.");
    }
    dispatched = true;
    descriptor.set.call(element, value);
    notify(element);
  }

  /** @param {HTMLElement} element */
  function notify(element) {
    element.dispatchEvent(new view.Event("input", { bubbles: true, composed: true }));
    if (element.isConnected) {
      element.dispatchEvent(new view.Event("change", { bubbles: true }));
    }
  }

  /** @param {HTMLElement} element @param {string} value */
  function fill(element, value) {
    if (element.matches("[readonly],[aria-readonly=true]")) {
      throw new PageError("action_failed", "The field is read-only.");
    }
    if (element instanceof view.HTMLTextAreaElement) {
      setField(element, view.HTMLTextAreaElement.prototype, "value", value);
      return element.value === value;
    }
    if (
      element instanceof view.HTMLInputElement &&
      !["button", "checkbox", "file", "hidden", "image", "radio", "reset", "submit"].includes(
        element.type,
      )
    ) {
      setField(element, view.HTMLInputElement.prototype, "value", value);
      return element.value === value;
    }
    if (element.isContentEditable) {
      setField(element, view.Node.prototype, "textContent", value);
      return element.textContent === value;
    }
    throw new PageError("unsupported_action", "Expected an editable field.");
  }

  /** @param {HTMLElement} element @param {string} value */
  function choose(element, value) {
    if (!(element instanceof view.HTMLSelectElement)) {
      throw new PageError(
        "unsupported_action",
        "Expected a native select. Click a custom menu's option instead.",
      );
    }
    const option = unique(
      Array.from(element.options).filter(
        (entry) => entry.value === value || normalize(entry.label) === normalize(value),
      ),
      "option",
    );
    if (option.selected) {
      return true;
    }
    if (disabled(option)) {
      throw new PageError("action_failed", "The option is disabled.");
    }
    const previous = element.multiple ? Array.from(element.selectedOptions) : [];
    dispatched = true;
    option.selected = true;
    notify(element);
    return [option, ...previous].every(
      (entry) => entry.selected && entry.closest("select") === element,
    );
  }

  /** @param {EditStep} request */
  function edit(request) {
    const target = unique(locate(request.target), "visible element");
    if (disabled(target)) {
      throw new PageError("action_failed", "The control is disabled.");
    }
    if (request.type === "page_click") {
      click(target);
      return { dispatched, verified: false };
    }
    const element = htmlControl(target);
    let verified;
    switch (request.type) {
      case "page_check":
        verified = check(element, request.checked);
        break;
      case "page_fill":
        verified = fill(element, request.value);
        break;
      case "page_select":
        verified = choose(element, request.value);
        break;
    }
    if (!verified || !element.isConnected || element.ownerDocument !== doc) {
      throw new PageError(
        "verification_failed",
        "The control changed or did not retain the requested state. Read fresh controls.",
      );
    }
    return request.type === "page_check"
      ? { dispatched, verified, checked: request.checked }
      : { dispatched, verified };
  }

  function failure() {
    const code = dispatched ? "unknown_outcome" : "action_failed";
    return {
      error: { code, message: "Page operation failed. Inspect the page before continuing." },
      dispatched,
    };
  }

  try {
    doc = (step.frame ?? []).reduce(enterFrame, document);
    view = doc.defaultView ?? window;
    const page = { url: doc.URL, title: doc.title };
    if (step.type === "page_read") {
      return read(step, page);
    }
    if (step.type === "page_wait") {
      return { ...page, matched: wait(step) !== (step.state === "absent") };
    }
    return { ...page, ...edit(step) };
  } catch (cause) {
    if (cause instanceof PageError) {
      return {
        error: { code: cause.code, message: cause.message },
        dispatched,
        ...(cause.href === undefined ? {} : { href: cause.href }),
      };
    }
    return failure();
  }
}
