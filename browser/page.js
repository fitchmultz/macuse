/**
 * @typedef {{ref?:string, css?:string, role?:string, name?:string, text?:string}} Target
 * @typedef {"alt"|"control"|"meta"|"shift"} Modifier
 * @typedef {{name:string, mimeType:string, base64:string}} UploadFile
 * @typedef {{type:"page_read", format?:"controls"|"links"|"rows"|"frames"|"text", css?:string,
 *   query?:string, start?:number, count?:number, replyBytes?:number}} ReadStep
 * @typedef {{url:string, title:string, visibilityState:DocumentVisibilityState, documentHasFocus:boolean}} Page
 * @typedef {{type:"page_enter_code", target:{ref:string}, origin:string, value:string}} CodeStep
 * @typedef {{ids:WeakMap<Element,string>, nodes:Map<string,WeakRef<Element>>,
 *   cleanup:FinalizationRegistry<string>, privateInputs?:WeakSet<Element>}} Registry
 * @typedef {{type:"page_wait", target?:Target, text?:string, url?:string, state?:"present"|"absent",
 *   timeoutMs?:number}} WaitStep
 * @typedef {{type:"page_click", target:Target} | {type:"page_check", target:Target, checked:boolean}
 *   | {type:"page_fill"|"page_select", target:Target, value:string}
 *   | {type:"page_press", target?:Target, key:string, modifiers?:Modifier[]}
 *   | {type:"page_scroll", target?:Target, dx?:number, dy?:number, to?:"top"|"bottom"|"center"}
 *   | {type:"page_upload", target:Target, files:UploadFile[]}} EditStep
 * @typedef {(ReadStep|WaitStep|EditStep|CodeStep) & {frame?:string[]}} PageStep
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

  /** @param {string} text @param {number} max */
  function capText(text, max) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  /** @param {Element} element */
  function describeElement(element) {
    const named = name(element);
    const label = named === "" ? normalize(rendered(element)) : named;
    return label === "" ? element.localName : `${element.localName} "${capText(label, 40)}"`;
  }

  /** @template T @param {ArrayLike<T>} options @param {string} what @param {number} [hiddenCount] @returns {T} */
  function unique(options, what, hiddenCount = 0) {
    const first = options[0];
    if (first === undefined) {
      const plural = hiddenCount === 1 ? "" : "es";
      const hint =
        what === "visible element" && hiddenCount > 0
          ? ` (${hiddenCount} hidden match${plural} found)`
          : "";
      throw new PageError("target_not_found", `No matching ${what}${hint}.`);
    }
    if (options.length > 1) {
      const samples = Array.from(options)
        .slice(0, 3)
        .map((entry) => (entry instanceof view.Element ? describeElement(entry) : String(entry)))
        .join(", ");
      const msg = `Multiple matching ${what}s (${options.length} found: ${samples}). Narrow the selector.`;
      throw new PageError("ambiguous_target", msg);
    }
    return first;
  }

  const refKey = Symbol.for("macuse.page.refs");
  /** @type {Document & {[refKey]?: Registry}} */
  let doc = document;
  const topDocument = doc;
  let view = window;

  function enterFrames() {
    for (const css of step.frame ?? []) {
      const frames = Array.from(selectAcrossShadows(css));
      if (frames.length === 0 && step.type === "page_wait" && step.state !== "absent") {
        return false;
      }
      const frame = unique(frames, "frame");
      if (!(frame instanceof view.HTMLIFrameElement)) {
        throw new PageError("invalid_argument", "Frame selector must identify an iframe.");
      }
      if (frame.contentDocument === null) {
        throw new PageError("unsupported_action", "Cross-origin or inaccessible frame.");
      }
      doc = frame.contentDocument;
      view = doc.defaultView ?? window;
    }
    return true;
  }

  // Keep refs out of markup. A new document gets a new registry, and neither index
  // keeps removed nodes alive. A re-render is never permission to pick a replacement.
  function registry() {
    if (doc[refKey]) {
      return doc[refKey];
    }
    /** @type {Registry} */
    const index = {
      ids: new WeakMap(),
      nodes: new Map(),
      cleanup: new FinalizationRegistry((id) => index.nodes.delete(id)),
    };
    Object.defineProperty(doc, refKey, { value: index });
    return index;
  }

  // Track private inputs across same-origin frame adoption, independently of frame refs.
  /** @param {Element} element */
  function privateInput(element) {
    return topDocument[refKey]?.privateInputs?.has(element) === true;
  }

  /** @param {Element} element */
  function markPrivate(element) {
    const saved = doc;
    doc = topDocument;
    (registry().privateInputs ??= new WeakSet()).add(element);
    doc = saved;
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
  function ancestorDisplayed(element) {
    /** @type {Element | null} */
    let node = element.parentElement;
    while (node) {
      if (view.getComputedStyle(node).display === "none") {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  }

  /** @param {Node} node */
  function hasTextRect(node) {
    if (typeof doc.createRange !== "function") {
      return true;
    }
    const range = doc.createRange();
    range.selectNodeContents(node);
    return typeof range.getClientRects !== "function" || range.getClientRects().length > 0;
  }

  /** @param {Element} element @param {string} visibility */
  function hasVisibleContents(element, visibility) {
    if (!ancestorDisplayed(element)) {
      return false;
    }
    if (Array.from(element.children).some(visible)) {
      return true;
    }
    if (visibility === "hidden") {
      return false;
    }
    for (const child of element.childNodes) {
      if (child instanceof view.Text && normalize(child.data) !== "" && hasTextRect(child)) {
        return true;
      }
    }
    return false;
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
    const style = view.getComputedStyle(element);
    if (style.display === "contents") {
      return hasVisibleContents(element, style.visibility);
    }
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({ visibilityProperty: true });
    }
    if (style.visibility === "hidden" || style.display === "none") {
      return false;
    }
    return ancestorDisplayed(element);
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
  const controlRoles =
    "button checkbox combobox link listbox menuitem menuitemcheckbox menuitemradio " +
    "option radio searchbox slider spinbutton switch tab textbox treeitem";
  const controls =
    `${links},button,input:not([type=hidden]),select,textarea,summary,[contenteditable]:not([contenteditable=false]),[tabindex]:not([tabindex="-1"]),[onclick],` +
    controlRoles
      .split(" ")
      .map((value) => `[role~="${value}"]`)
      .join(",");
  const rowSelector = "tr,[role=row]";
  /** @param {string} raw @returns {Map<string, string>} */
  const pairs = (raw) =>
    new Map(
      raw.split(" ").map((item) => {
        const [key = "", val = ""] = item.split(":");
        return [key, val];
      }),
    );
  const nativeRoles = pairs(
    "summary:button textarea:textbox tr:row td:cell nav:navigation li:listitem ul:list ol:list progress:progressbar output:status",
  );
  const implicit = pairs("checkbox:checkbox radio:radio range:slider number:spinbutton");

  /** @param {HTMLInputElement} element */
  function inputRole({ type, list }) {
    if (["button", "image", "reset", "submit"].includes(type)) {
      return "button";
    }
    if (["email", "tel", "url", "text", "search"].includes(type)) {
      if (list) {
        return "combobox";
      }
      return type === "search" ? "searchbox" : "textbox";
    }
    return implicit.get(type) ?? "input";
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
    return nativeRoles.get(element.localName) ?? element.localName;
  }

  /** @param {Element} element */
  function labelledBy(element) {
    // Explicit references can cross shadow boundaries and clear the ID attribute.
    const labels = element.ariaLabelledByElements;
    if (labels) {
      return normalize(labels.map((label) => label.textContent).join(" "));
    }
    const ids = element.getAttribute("aria-labelledby")?.match(/\S+/gu);
    const root = ids && element.getRootNode();
    const scope = root instanceof view.ShadowRoot ? root : doc;
    return normalize(ids?.map((id) => scope.getElementById(id)?.textContent).join(" ") ?? "");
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
    if (!element.matches(`${controls},h1,h2,h3,h4,h5,h6,th,td,tr,option,[role]`)) {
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
    if (privateInput(element)) {
      return "Private input";
    }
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

  /** @param {Element} element @param {Target} target @param {boolean} allowHidden */
  function matchesText(element, target, allowHidden) {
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
        (child) => (allowHidden || visible(child)) && normalize(rendered(child)) === text,
      )
    );
  }

  /** @param {Element} element @param {Target} target @param {boolean} [allowHidden] */
  function matches(element, target, allowHidden = false) {
    if (target.role !== undefined && role(element) !== normalize(target.role)) {
      return false;
    }
    if (!allowHidden && !visible(element)) {
      return false;
    }
    if (target.name !== undefined && name(element) !== normalize(target.name)) {
      return false;
    }
    return matchesText(element, target, allowHidden);
  }

  /** @param {string} ref @param {boolean} [allowHidden] */
  function fromRef(ref, allowHidden = false) {
    const node = registry().nodes.get(ref)?.deref();
    if (!node || !node.isConnected || node.ownerDocument !== doc) {
      throw new PageError(
        "stale_snapshot",
        "Page ref expired or was replaced. Read fresh controls.",
      );
    }
    return allowHidden || visible(node) ? [node] : [];
  }

  /** @param {string} css */
  function* selectAcrossShadows(css) {
    try {
      yield* doc.querySelectorAll(css);
    } catch {
      throw new PageError("invalid_argument", "Invalid CSS selector.");
    }
    for (const element of tree(doc.documentElement)) {
      if (element.shadowRoot) {
        yield* element.shadowRoot.querySelectorAll(css);
      }
    }
  }

  /** @param {Target} target @param {boolean} [allowHidden] */
  function* locate(target, allowHidden = false) {
    if (target.ref !== undefined) {
      yield* fromRef(target.ref, allowHidden);
      return;
    }
    const nodes =
      target.css === undefined ? tree(doc.documentElement) : selectAcrossShadows(target.css);
    for (const element of nodes) {
      if (matches(element, target, allowHidden)) {
        yield element;
      }
    }
  }

  /** @param {Target} target @param {boolean} [allowHidden] */
  function locateUnique(target, allowHidden = false) {
    const found = Array.from(locate(target, allowHidden));
    const hiddenCount =
      found.length === 0 && !allowHidden ? Array.from(locate(target, true)).length : 0;
    return unique(found, allowHidden ? "element" : "visible element", hiddenCount);
  }

  /** @param {Element} element */
  function disabled(element) {
    return (
      element.matches(":disabled") ||
      clickOwner(element, 'button:disabled,[aria-disabled="true"],[inert]') !== null
    );
  }

  /** @param {Element} element @param {string} key */
  function booleanState(element, key) {
    const value = element.getAttribute(key);
    return value === "true" || value === "false" ? value === "true" : undefined;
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
    if (element instanceof view.HTMLInputElement) {
      const hidden = privateInput(element) || ["password", "hidden", "file"].includes(element.type);
      return hidden ? undefined : element.value;
    }
    return element instanceof view.HTMLSelectElement || element instanceof view.HTMLTextAreaElement
      ? element.value
      : undefined;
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
    const states = {
      role: role(element),
      name: name(element),
      value: fieldValue(element),
      checked: checked(element),
      selected: booleanState(element, "aria-selected"),
      expanded: booleanState(element, "aria-expanded"),
      disabled: disabled(element) || undefined,
      required: element.matches(":required,[aria-required=true]") || undefined,
      readOnly: element.matches("[readonly],[aria-readonly=true]") || undefined,
      href: element.matches(links) ? linkHref(element) : undefined,
    };
    return Object.fromEntries(Object.entries(states).filter(([, value]) => value !== undefined));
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
        : Array.from(selectAcrossShadows(request.css)).filter(visible);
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

  const formatSelectors = { controls, links, rows: rowSelector, frames: "iframe", text: "" };
  /** @param {ReadStep["format"]} format */
  const selectorFor = (format) => {
    const k = format ?? "controls";
    return Object.hasOwn(formatSelectors, k) ? formatSelectors[k] : "";
  };

  /** @param {Element[]} roots @param {ReadStep["format"]} format */
  function* candidates(roots, format) {
    const selector = selectorFor(format);
    if (selector === "") {
      return;
    }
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
      if ((request.format ?? "controls") === "controls" && item.name !== undefined) {
        item.name = capText(item.name, 240);
      }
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
      return locate(request.target).next().done !== true;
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

  /** @param {HTMLFormElement} form @param {string | null} [override] */
  function guardForm(form, override) {
    if (targetsOtherContext(form, override)) {
      throw new PageError(
        "focus_required",
        "This form targets another tab or window. Use a same-tab submit control instead.",
      );
    }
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
    if (method?.toLowerCase() !== "dialog") {
      guardForm(form, control.getAttribute("formtarget"));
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

  /** @param {Element} element @param {string} type @param {number} buttons */
  function pointerEvent(element, type, buttons) {
    const init = { bubbles: true, cancelable: true, composed: true, button: 0, buttons, view };
    const event =
      type.startsWith("pointer") && typeof view.PointerEvent === "function"
        ? new view.PointerEvent(type, {
            ...init,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          })
        : new view.MouseEvent(type, init);
    return element.dispatchEvent(event);
  }

  /** @param {Element} element */
  function emitPointerSequence(element) {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      if (!element.isConnected) {
        return;
      }
      pointerEvent(element, type, type.endsWith("down") ? 1 : 0);
    }
  }

  /** @param {Element} element */
  function guardClick(element) {
    const link = clickOwner(element, links);
    if (link && targetsOtherContext(link, linkTarget(link))) {
      throw new PageError(
        "focus_required",
        "This link targets another tab or window. Use page_open only for a verified HTTP(S) href on a linked profile. Otherwise look for an in-page alternative.",
        linkHref(link),
      );
    }
    const control = clickOwner(element, "button,input,label");
    guardSubmit(control instanceof view.HTMLLabelElement ? control.control : control);
  }

  /** @param {Element} element @param {boolean} [pointer] */
  function click(element, pointer = true) {
    guardClick(element);
    const svg = typeof view.SVGElement === "function" && element instanceof view.SVGElement;
    const owner = svg
      ? clickOwner(element, 'button,a,[role="button"],[onclick],label,summary')
      : htmlControl(element);
    const target = owner instanceof view.HTMLElement ? owner : element;
    dispatched = true;
    if (pointer) {
      emitPointerSequence(target);
    }
    if (target.isConnected) {
      if (target instanceof view.HTMLElement) {
        target.click();
      } else {
        pointerEvent(target, "click", 0);
      }
    }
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

  /** @param {Element} element */
  function focusElement(element) {
    if (element instanceof view.HTMLElement && typeof element.focus === "function") {
      element.focus({ preventScroll: true });
    }
  }

  /** @param {HTMLElement} element @param {string} [inputType] */
  function notify(element, inputType) {
    const input =
      inputType !== undefined && typeof view.InputEvent === "function"
        ? new view.InputEvent("input", { bubbles: true, composed: true, inputType })
        : new view.Event("input", { bubbles: true, composed: true });
    element.dispatchEvent(input);
    if (element.isConnected) {
      element.dispatchEvent(new view.Event("change", { bubbles: true }));
    }
  }

  /** @param {Element} element */
  function fillableInput(element) {
    return (
      element instanceof view.HTMLInputElement &&
      inputRole(element) !== "button" &&
      !["checkbox", "file", "hidden", "radio"].includes(element.type)
    );
  }

  /** @param {HTMLElement} element @param {object} prototype */
  function editableMatches(element, prototype) {
    if (prototype === view.HTMLInputElement.prototype) {
      return fillableInput(element);
    }
    return prototype === view.HTMLTextAreaElement.prototype
      ? element instanceof view.HTMLTextAreaElement
      : element.isContentEditable;
  }

  /** @param {HTMLElement} element */
  const markIfPassword = (element) => {
    if (element instanceof view.HTMLInputElement && element.type === "password") {
      markPrivate(element);
    }
  };

  /** @param {Element} el */
  const readOnly = (el) => el.matches("[readonly],[aria-readonly=true]");

  /** @param {Element} el */
  const unmounted = (el) => !el.isConnected || el.ownerDocument !== doc;

  /** @param {HTMLElement} element @param {object} prototype */
  function revalidateFill(element, prototype) {
    if (unmounted(element)) {
      throw new PageError(
        "target_changed",
        "The field changed before filling. Read fresh controls.",
      );
    }
    if (disabled(element) || readOnly(element)) {
      throw new PageError("action_failed", "The field is disabled or read-only.");
    }
    if (!editableMatches(element, prototype)) {
      throw new PageError("unsupported_action", "Expected an editable field.");
    }
  }

  /** @param {HTMLElement} element @param {object} prototype @param {string} key @param {string} value */
  function setField(element, prototype, key, value) {
    // Use the browser setter even when controlled fields install their own value tracker.
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (!descriptor?.set) {
      throw new PageError("unsupported_action", "This field has no native setter.");
    }
    focusElement(element);
    // Focus handlers can replace or disable a field. Recheck before writing, and
    // remember only the DOM node, never the secret, even if verification fails.
    if (step.type === "page_enter_code") {
      markPrivate(codeInput(step));
    } else {
      revalidateFill(element, prototype);
      markIfPassword(element);
    }
    dispatched = true;
    descriptor.set.call(element, value);
    markIfPassword(element);
    notify(element, "insertText");
  }

  /** @param {CodeStep} request */
  function codeInput(request) {
    if (
      view !== view.top ||
      !view.isSecureContext ||
      !["http:", "https:"].includes(view.location.protocol) ||
      view.origin !== request.origin ||
      view.location.origin !== request.origin
    ) {
      throw new PageError("target_changed", "The secure top-level page changed. Read it again.");
    }
    const input = unique(fromRef(request.target.ref), "visible element");
    if (
      !(input instanceof view.HTMLInputElement) ||
      !["text", "tel", "number", "password"].includes(input.type)
    ) {
      throw new PageError("unsupported_action", "Expected a code input.");
    }
    if (disabled(input) || readOnly(input)) {
      throw new PageError("action_failed", "The code input is disabled or read-only.");
    }
    return input;
  }

  /** @param {CodeStep & {frame?:string[]}} request */
  function enterCode(request) {
    if (
      request.frame !== undefined ||
      typeof request.value !== "string" ||
      !/^\d+$/u.test(request.value) ||
      typeof request.target.ref !== "string" ||
      Object.keys(request.target).length !== 1
    ) {
      throw new PageError("invalid_argument", "Expected a private numeric code and input ref.");
    }
    const input = codeInput(request);
    setField(input, view.HTMLInputElement.prototype, "value", request.value);
    return finishEdit(input, input.value === request.value, {});
  }

  /** @param {string} text */
  function stripFormat(text) {
    return text.replace(/[\s(),]/gu, "").replace(/(?<=\d)[/-](?=\d)/gu, "");
  }

  /** @param {HTMLInputElement} element @param {string} expected @param {string} actual */
  function valueMatches(element, expected, actual) {
    if (actual === expected) {
      return true;
    }
    if (element.type === "number") {
      return actual.trim() !== "" && expected.trim() !== "" && Number(actual) === Number(expected);
    }
    if (actual.trimStart().startsWith("-") !== expected.trimStart().startsWith("-")) {
      return false;
    }
    const stripped = stripFormat(expected);
    return /^[+-]?\d+(?:\.\d+)?$/u.test(stripped) && stripped === stripFormat(actual);
  }

  /** @param {HTMLInputElement} input @param {string} value */
  function fillInput(input, value) {
    const wasPrivate = input.type === "password" || privateInput(input);
    if (wasPrivate) {
      markPrivate(input);
    }
    setField(input, view.HTMLInputElement.prototype, "value", value);
    if (wasPrivate || privateInput(input) || input.type === "password") {
      markPrivate(input);
      return { verified: value === input.value };
    }
    return { verified: valueMatches(input, value, input.value), value: input.value };
  }

  /** @param {HTMLElement} element @param {string} value */
  function fill(element, value) {
    if (readOnly(element)) {
      throw new PageError("action_failed", "The field is read-only.");
    }
    if (element instanceof view.HTMLTextAreaElement) {
      setField(element, view.HTMLTextAreaElement.prototype, "value", value);
      return { verified: value.replace(/\r\n?/gu, "\n") === element.value, value: element.value };
    }
    if (element instanceof view.HTMLInputElement && fillableInput(element)) {
      return fillInput(element, value);
    }
    if (element.isContentEditable) {
      setField(element, view.Node.prototype, "textContent", value);
      return { verified: value === element.textContent, value: element.textContent };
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
      return { verified: true, value: element.value };
    }
    if (disabled(option)) {
      throw new PageError("action_failed", "The option is disabled.");
    }
    const previous = element.multiple ? Array.from(element.selectedOptions) : [];
    dispatched = true;
    option.selected = true;
    notify(element);
    return {
      verified: [option, ...previous].every(
        (entry) => entry.selected && entry.closest("select") === element,
      ),
      value: element.value,
    };
  }

  /** @param {Element} target */
  function activateEnter(target) {
    if (!target.isConnected) {
      return;
    }
    if (
      target.matches('button,a:any-link,summary,[role="button"]') ||
      (target instanceof view.HTMLInputElement && inputRole(target) === "button")
    ) {
      click(target, false);
      return;
    }
    if (target instanceof view.HTMLInputElement && target.form) {
      guardForm(target.form);
      target.form.requestSubmit();
    }
  }

  /** @param {Extract<EditStep, {type:"page_press"}>} request */
  function resolvePressTarget(request) {
    if (typeof request.key !== "string" || request.key === "") {
      throw new PageError("invalid_argument", "Supply a non-empty key.");
    }
    if (request.target === undefined) {
      let active = doc.activeElement ?? doc.querySelector("body");
      while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
      }
      if (!active) {
        throw new PageError("target_not_found", "No active element or document body.");
      }
      return active;
    }
    const target = locateUnique(request.target);
    if (disabled(target)) {
      throw new PageError("action_failed", "The control is disabled.");
    }
    return target;
  }

  /** @param {string} key @param {Modifier[]} modifiers */
  function keyboardInit(key, modifiers) {
    const mods = new Set(modifiers);
    return {
      key,
      bubbles: true,
      cancelable: true,
      composed: true,
      altKey: mods.has("alt"),
      ctrlKey: mods.has("control"),
      metaKey: mods.has("meta"),
      shiftKey: mods.has("shift"),
    };
  }

  /** @param {Element} target */
  function verifyPressTarget(target) {
    if (unmounted(target) || disabled(target)) {
      throw new PageError("target_changed", "The target changed before key press.");
    }
  }

  /** @param {Extract<EditStep, {type:"page_press"}>} request */
  function press(request) {
    const target = resolvePressTarget(request);
    const modifiers = request.modifiers ?? [];
    const init = keyboardInit(request.key, modifiers);
    focusElement(target);
    verifyPressTarget(target);
    dispatched = true;
    const downAllowed = target.dispatchEvent(new view.KeyboardEvent("keydown", init));
    try {
      const pressAllowed =
        downAllowed &&
        target.isConnected &&
        (request.key === "Enter" || request.key.length === 1) &&
        target.dispatchEvent(new view.KeyboardEvent("keypress", init));
      if (request.key === "Enter" && pressAllowed && modifiers.length === 0) {
        activateEnter(target);
      }
    } finally {
      target.dispatchEvent(new view.KeyboardEvent("keyup", init));
    }
    return { dispatched, verified: false, key: request.key };
  }

  /** @param {Element} element @param {"top"|"bottom"|"center"|undefined} to @param {number|undefined} dx @param {number|undefined} dy */
  function scrollContainer(element, to, dx, dy) {
    if (to !== undefined) {
      const center = Math.max(0, (element.scrollHeight - element.clientHeight) / 2);
      const offsets = { top: 0, bottom: element.scrollHeight, center };
      if (Object.hasOwn(offsets, to)) {
        element.scrollTop = offsets[to];
      }
    }
    if (dx === undefined && dy === undefined) {
      return;
    }
    if (typeof element.scrollBy === "function") {
      element.scrollBy({ left: dx ?? 0, top: dy ?? 0, behavior: "instant" });
      return;
    }
    element.scrollLeft += dx ?? 0;
    element.scrollTop += dy ?? 0;
  }

  /** @param {Element} el @param {"top"|"bottom"|"center"|undefined} to */
  function scrollInto(el, to) {
    /** @type {Record<"top"|"bottom"|"center", ScrollLogicalPosition>} */
    const blocks = { top: "start", bottom: "end", center: "center" };
    const block = to !== undefined && Object.hasOwn(blocks, to) ? blocks[to] : "center";
    el.scrollIntoView({ block, inline: "nearest" });
  }

  /** @param {Element} el */
  const scrollReply = (el) => ({
    dispatched,
    verified: true,
    scrollX: Math.round(el.scrollLeft),
    scrollY: Math.round(el.scrollTop),
  });

  /** @param {Element} el @param {Extract<EditStep, {type:"page_scroll"}>} req @param {boolean} hasDelta */
  function scrollsSelf(el, req, hasDelta) {
    const tall = el.scrollHeight > el.clientHeight + 1;
    return hasDelta
      ? tall || el.scrollWidth > el.clientWidth + 1
      : tall && (req.to === "top" || req.to === "bottom");
  }

  /** @param {Extract<EditStep, {type:"page_scroll"}>} request */
  function scroll(request) {
    const root = doc.scrollingElement ?? doc.documentElement;
    const element = request.target === undefined ? undefined : locateUnique(request.target);
    dispatched = true;
    const hasDelta = request.dx !== undefined || request.dy !== undefined;
    if (element === undefined || scrollsSelf(element, request, hasDelta)) {
      const target = element ?? root;
      scrollContainer(target, request.to, request.dx, request.dy);
      return scrollReply(target);
    }
    if (!hasDelta || request.to !== undefined) {
      scrollInto(element, request.to);
    }
    if (hasDelta) {
      scrollContainer(root, undefined, request.dx, request.dy);
    }
    return scrollReply(root);
  }

  /** @param {Element} matched */
  function resolveFileInput(matched) {
    const direct = matched instanceof view.HTMLLabelElement ? matched.control : matched;
    if (direct instanceof view.HTMLInputElement && direct.type === "file") {
      return direct;
    }
    const nested = matched.querySelectorAll('input[type="file"]');
    if (nested.length === 1 && nested[0] instanceof view.HTMLInputElement) {
      return nested[0];
    }
    const message =
      nested.length > 1
        ? `Multiple file inputs (${nested.length} found) inside target. Narrow the selector.`
        : "Expected a file input, a label for one, or a wrapper containing one file input.";
    throw new PageError(nested.length > 1 ? "ambiguous_target" : "unsupported_action", message);
  }

  /** @param {string} base64 @param {typeof globalThis} hostView */
  function decodeBase64(base64, hostView) {
    try {
      const raw = hostView.atob(base64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        bytes[i] = raw.charCodeAt(i);
      }
      return bytes;
    } catch {
      throw new PageError("invalid_argument", "Invalid base64 file data.");
    }
  }

  /** @param {UploadFile[]} files @param {typeof globalThis} hostView */
  function buildDataTransfer(files, hostView) {
    const transfer = new hostView.DataTransfer();
    const names = [];
    for (const file of files) {
      const bytes = decodeBase64(file.base64, hostView);
      const type = file.mimeType === "" ? "application/octet-stream" : file.mimeType;
      transfer.items.add(new hostView.File([bytes], file.name, { type }));
      names.push(file.name);
    }
    return { transfer, names };
  }

  /** @param {Extract<EditStep, {type:"page_upload"}>} request */
  function resolveUploadInput(request) {
    if (request.files.length === 0) {
      throw new PageError("invalid_argument", "Supply at least one file to upload.");
    }
    const input = resolveFileInput(locateUnique(request.target, true));
    if (disabled(input)) {
      throw new PageError("action_failed", "The control is disabled.");
    }
    if (!input.multiple && request.files.length > 1) {
      throw new PageError("invalid_argument", "This file input accepts only one file.");
    }
    return input;
  }

  /** @param {Extract<EditStep, {type:"page_upload"}>} request */
  function upload(request) {
    const input = resolveUploadInput(request);
    const hostView = input.ownerDocument.defaultView ?? globalThis;
    if (typeof hostView.File !== "function" || typeof hostView.DataTransfer !== "function") {
      throw new PageError(
        "unsupported_action",
        "This browser context does not support File or DataTransfer.",
      );
    }
    const { transfer, names } = buildDataTransfer(request.files, hostView);
    dispatched = true;
    input.files = transfer.files;
    notify(input);
    if (unmounted(input)) {
      return { dispatched, verified: false, unmounted: true, count: names.length, names };
    }
    if (input.files.length !== names.length) {
      throw new PageError(
        "verification_failed",
        "The file input did not retain the uploaded files. Read fresh controls.",
      );
    }
    return { dispatched, verified: true, count: names.length, names };
  }

  /** @param {HTMLElement} element @param {boolean} verified @param {Record<string, unknown>} extra */
  function finishEdit(element, verified, extra) {
    const gone = unmounted(element);
    if (dispatched && gone) {
      return { dispatched, verified: false, unmounted: true, ...extra };
    }
    if (!verified || gone) {
      const error = {
        code: "verification_failed",
        message: "The control changed or did not retain the requested state. Read fresh controls.",
      };
      return { dispatched, verified: false, ...(step.type === "page_fill" ? extra : {}), error };
    }
    return { dispatched, verified: true, ...extra };
  }

  /** @param {EditStep} request */
  function edit(request) {
    if (request.type === "page_press") {
      return press(request);
    }
    if (request.type === "page_scroll") {
      return scroll(request);
    }
    if (request.type === "page_upload") {
      return upload(request);
    }
    const target = locateUnique(request.target);
    if (disabled(target)) {
      throw new PageError("action_failed", "The control is disabled.");
    }
    if (request.type === "page_click") {
      click(target);
      return { dispatched, verified: false };
    }
    const element = htmlControl(target);
    if (request.type === "page_check") {
      return finishEdit(element, check(element, request.checked), { checked: request.checked });
    }
    const { verified, ...extra } =
      request.type === "page_fill" ? fill(element, request.value) : choose(element, request.value);
    return finishEdit(element, verified, extra);
  }

  function failure() {
    const code = dispatched ? "unknown_outcome" : "action_failed";
    return {
      error: { code, message: "Page operation failed. Inspect the page before continuing." },
      dispatched,
    };
  }

  try {
    if (step.type === "page_enter_code") {
      return enterCode(step);
    }
    if (!enterFrames()) {
      return { matched: false };
    }
    const page = { url: doc.URL, title: doc.title };
    if (step.type === "page_read") {
      const { visibilityState } = doc;
      return read(step, { ...page, visibilityState, documentHasFocus: doc.hasFocus() });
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
