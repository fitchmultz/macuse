import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { runPage } from "../../browser/page.js";
import { isObject } from "../../lib/guards.mjs";

/** Minimal self-contained DOM VM harness executing the exact serialized runPage(). */
export function createDomFixture() {
  const code = `
    class Event {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
        this.composed = Boolean(init.composed);
        this.defaultPrevented = false;
        this.target = null;
      }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    }
    class InputEvent extends Event {
      constructor(type, init = {}) { super(type, init); this.inputType = init.inputType ?? ""; }
    }
    class MouseEvent extends Event {
      constructor(type, init = {}) { super(type, init); this.button = init.button ?? 0; this.buttons = init.buttons ?? 0; }
    }
    class PointerEvent extends MouseEvent {
      constructor(type, init = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
        this.pointerType = init.pointerType ?? "";
        this.isPrimary = Boolean(init.isPrimary);
      }
    }
    class KeyboardEvent extends Event {
      constructor(type, init = {}) {
        super(type, init);
        this.key = init.key ?? "";
        this.altKey = Boolean(init.altKey);
        this.ctrlKey = Boolean(init.ctrlKey);
        this.metaKey = Boolean(init.metaKey);
        this.shiftKey = Boolean(init.shiftKey);
      }
    }
    class File {
      constructor(parts, name, opts = {}) {
        this.name = name;
        this.type = opts.type ?? "";
        this.bytes = parts[0];
        this.size = parts[0]?.byteLength ?? 0;
      }
    }
    class DataTransfer {
      constructor() {
        const list = [];
        this.items = { add: (file) => list.push(file) };
        this.files = list;
      }
    }
    class Node {
      constructor() { this.parentElement = null; this.childNodes = []; this.ownerDocument = null; this._connected = true; }
      get isConnected() {
        let n = this;
        while (n) {
          if (!n._connected) return false;
          n = n.parentElement ?? (n.host ?? null);
        }
        return true;
      }
      getRootNode() {
        let n = this;
        while (n.parentElement) n = n.parentElement;
        return n._root ?? this.ownerDocument;
      }
    }
    class Text extends Node {
      constructor(data) { super(); this.data = data; this.nodeType = 3; }
      get textContent() { return this.data; }
      set textContent(v) { this.data = String(v); }
    }
    class ShadowRoot extends Node {
      constructor(host) { super(); this.host = host; this.children = []; this.ownerDocument = host.ownerDocument; }
      append(...nodes) {
        for (const el of nodes) {
          el.parentElement = null;
          el._root = this;
          el.ownerDocument = this.ownerDocument;
          if (el instanceof Element) this.children.push(el);
          this.childNodes.push(el);
        }
      }
      querySelectorAll(css) { return matchAll(this.children, css); }
      getElementById(id) { return walk(this.children).find((el) => el.attrs.id === id) ?? null; }
    }
    class Element extends Node {
      constructor(tag, attrs = {}) {
        super();
        this.localName = tag.toLowerCase();
        this.nodeType = 1;
        this.attrs = { ...attrs };
        this.children = [];
        this.shadowRoot = null;
        this.style = { display: "", visibility: "", whiteSpace: "", overflowX: "", overflowY: "" };
        this.listeners = new Map();
        this.events = [];
        this.scrollTop = 0;
        this.scrollLeft = 0;
        this.scrollHeight = 0;
        this.scrollWidth = 0;
        this.clientHeight = 0;
        this.clientWidth = 0;
        this.scrolledIntoView = null;
        this.focused = false;
        this.clicked = 0;
        this.isContentEditable = false;
        this.textRectCount = 1;
        this.assignedSlot = null;
      }
      append(...nodes) {
        const setDoc = (node, owner) => {
          node.ownerDocument = owner;
          for (const child of node.childNodes ?? []) setDoc(child, owner);
        };
        for (const n of nodes) {
          setDoc(n, this.ownerDocument);
          if (n instanceof Element) {
            n.parentElement = this;
            this.children.push(n);
          } else {
            n.parentElement = this;
          }
          this.childNodes.push(n);
        }
        return this;
      }
      getAttribute(k) { return Object.hasOwn(this.attrs, k) ? String(this.attrs[k]) : null; }
      getAttributeNS(_ns, k) { return this.getAttribute(k); }
      hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
      get textContent() { return this.childNodes.map((n) => n.textContent ?? "").join(""); }
      set textContent(v) { this.childNodes = [Object.assign(new Text(String(v)), { ownerDocument: this.ownerDocument, parentElement: this })]; this.children = []; }
      get innerText() { return this.textContent; }
      get id() { return this.attrs.id ?? ""; }
      get className() { return this.attrs.class ?? ""; }
      attachShadow() { this.shadowRoot = new ShadowRoot(this); return this.shadowRoot; }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatchEvent(ev) {
        ev.target = this;
        this.events.push({ type: ev.type, inputType: ev.inputType, key: ev.key, altKey: ev.altKey, ctrlKey: ev.ctrlKey, metaKey: ev.metaKey, shiftKey: ev.shiftKey });
        for (const fn of this.listeners.get(ev.type) ?? []) fn(ev);
        if (ev.bubbles && this.parentElement) this.parentElement.dispatchEvent(ev);
        return !ev.defaultPrevented;
      }
      focus(opts) { this.focused = opts ?? true; this.ownerDocument.activeElement = this; }
      click() { this.clicked += 1; this.events.push({ type: "native-click" }); }
      scrollIntoView(opts) { this.scrolledIntoView = opts; }
      scrollBy(opts) { this.scrollLeft += opts.left ?? 0; this.scrollTop += opts.top ?? 0; }
      matches(css) { return css.split(",").some((part) => matchOne(this, part.trim())); }
      closest(css) {
        let n = this;
        while (n instanceof Element) {
          if (n.matches(css)) return n;
          n = n.parentElement;
        }
        return null;
      }
      querySelector(css) { return this.querySelectorAll(css)[0] ?? null; }
      querySelectorAll(css) { return matchAll(this.children, css); }
    }
    class HTMLElement extends Element {}
    class SVGElement extends Element {}
    class HTMLInputElement extends HTMLElement {
      constructor(attrs = {}) {
        super("input", attrs);
        this.type = attrs.type ?? "text";
        this._value = attrs.value ?? "";
        this.checked = Boolean(attrs.checked);
        this.multiple = Boolean(attrs.multiple);
        this.files = [];
        this.form = null;
        this.labels = [];
        this.formatter = null;
      }
      get value() { return this._value; }
      set value(v) { this._value = this.formatter ? this.formatter(String(v)) : String(v); }
    }
    class HTMLTextAreaElement extends HTMLElement {
      constructor(attrs = {}) { super("textarea", attrs); this._value = attrs.value ?? ""; this.labels = []; }
      get value() { return this._value; }
      set value(v) { this._value = String(v).replace(/\\r\\n?/gu, "\\n"); }
    }
    class HTMLOptionElement extends HTMLElement {
      constructor(attrs = {}, label = "") {
        super("option", attrs);
        this.value = attrs.value ?? label;
        this.label = label;
        this._selected = Boolean(attrs.selected);
      }
      get selected() { return this._selected; }
      set selected(v) {
        if (v && this.parentElement instanceof HTMLSelectElement && !this.parentElement.multiple) {
          for (const opt of this.parentElement.options) opt._selected = false;
        }
        this._selected = Boolean(v);
      }
    }
    class HTMLSelectElement extends HTMLElement {
      constructor(attrs = {}) { super("select", attrs); this.options = []; this.multiple = Boolean(attrs.multiple); this.labels = []; }
      get value() { return this.options.find((o) => o.selected)?.value ?? ""; }
      get selectedOptions() { return this.options.filter((o) => o.selected); }
    }
    class HTMLButtonElement extends HTMLElement {
      constructor(attrs = {}) { super("button", attrs); this.type = attrs.type ?? "button"; this.form = null; this.labels = []; }
    }
    class HTMLLabelElement extends HTMLElement {
      constructor(attrs = {}) { super("label", attrs); this.control = null; }
    }
    class HTMLIFrameElement extends HTMLElement {
      constructor(attrs = {}) { super("iframe", attrs); this.contentDocument = null; }
      get title() { return this.attrs.title ?? ""; }
      get name() { return this.attrs.name ?? ""; }
      get src() { return this.attrs.src ?? ""; }
    }
    class HTMLSlotElement extends HTMLElement {
      constructor(attrs = {}) { super("slot", attrs); this._assigned = []; }
      assignedNodes() { return this._assigned; }
    }
    class HTMLAnchorElement extends HTMLElement {
      constructor(attrs = {}) { super("a", attrs); this.href = attrs.href ?? ""; }
    }
    class HTMLAreaElement extends HTMLElement {}
    class HTMLImageElement extends HTMLElement {}
    class SVGAElement extends SVGElement {}

    function walk(roots) {
      const out = [];
      for (const r of roots) {
        out.push(r);
        out.push(...walk(r.children));
      }
      return out;
    }
    function matchSimple(el, sel) {
      if (sel === "" || sel === "*") return true;
      if (sel.startsWith(":not(")) {
        const inner = sel.slice(5, -1);
        return !matchSimple(el, inner);
      }
      if (sel === ":disabled") return el.hasAttribute("disabled");
      if (sel === ":required") return el.hasAttribute("required");
      if (sel === ":any-link") return (el.localName === "a" || el.localName === "area") && el.hasAttribute("href");
      const attr = /^\\[([^=\\s~]+)(?:(~?=)"?([^"\\]]*)"?)?\\]$/u.exec(sel);
      if (attr) {
        const [, k, op, v] = attr;
        if (!el.hasAttribute(k)) return false;
        const actual = el.getAttribute(k) ?? "";
        if (!op) return true;
        if (op === "=") return actual === v;
        return actual.split(/\\s+/u).includes(v);
      }
      if (sel.startsWith("#")) return el.id === sel.slice(1);
      if (sel.startsWith(".")) return el.className.split(/\\s+/u).includes(sel.slice(1));
      return el.localName === sel.toLowerCase();
    }
    function matchOne(el, sel) {
      const tokens = sel.match(/\\[[^\\]]*\\]|:not\\([^)]*\\)|:[a-z-]+|[#.][^\\s#.[:]+|[a-z0-9-]+/giu) ?? [];
      return tokens.length > 0 && tokens.every((t) => matchSimple(el, t));
    }
    function matchAll(roots, css) {
      return walk(roots).filter((el) => el.matches(css));
    }
    const html = new HTMLElement("html");
    const body = new HTMLElement("body");
    const doc = {
      URL: "https://fixture.test/",
      title: "Fixture",
      visibilityState: "hidden",
      hasFocus: () => false,
      documentElement: html,
      body,
      scrollingElement: html,
      activeElement: body,
      querySelectorAll: (css) => matchAll([html], css),
      querySelector: (css) => matchAll([html], css)[0] ?? null,
      getElementById: (id) => walk([html]).find((el) => el.id === id) ?? null,
      createRange: () => {
        let node = null;
        return {
          selectNodeContents: (n) => { node = n; },
          getClientRects: () => (node?.parentElement?.textRectCount ?? 1) > 0 ? [{}] : [],
        };
      },
      createNodeIterator: (root) => {
        const list = root instanceof ShadowRoot ? walk(root.children) : walk([root]);
        let idx = 0;
        return { nextNode: () => list[idx++] ?? null };
      },
    };
    html.ownerDocument = doc;
    body.ownerDocument = doc;
    html.append(body);
    globalThis.NodeFilter = { SHOW_ELEMENT: 1 };
    globalThis.Event = Event;
    globalThis.InputEvent = InputEvent;
    globalThis.MouseEvent = MouseEvent;
    globalThis.PointerEvent = PointerEvent;
    globalThis.KeyboardEvent = KeyboardEvent;
    globalThis.File = File;
    globalThis.DataTransfer = DataTransfer;
    globalThis.Node = Node;
    globalThis.Text = Text;
    globalThis.ShadowRoot = ShadowRoot;
    globalThis.Element = Element;
    globalThis.HTMLElement = HTMLElement;
    globalThis.SVGElement = SVGElement;
    globalThis.HTMLInputElement = HTMLInputElement;
    globalThis.HTMLTextAreaElement = HTMLTextAreaElement;
    globalThis.HTMLSelectElement = HTMLSelectElement;
    globalThis.HTMLOptionElement = HTMLOptionElement;
    globalThis.HTMLButtonElement = HTMLButtonElement;
    globalThis.HTMLLabelElement = HTMLLabelElement;
    globalThis.HTMLIFrameElement = HTMLIFrameElement;
    globalThis.HTMLSlotElement = HTMLSlotElement;
    globalThis.HTMLAnchorElement = HTMLAnchorElement;
    globalThis.HTMLAreaElement = HTMLAreaElement;
    globalThis.HTMLImageElement = HTMLImageElement;
    globalThis.SVGAElement = SVGAElement;
    globalThis.document = doc;
    globalThis.window = globalThis;
    globalThis.top = globalThis;
    globalThis.location = new URL(doc.URL);
    globalThis.origin = location.origin;
    globalThis.isSecureContext = true;
    const computedVisibility = (el) => {
      let cur = el;
      while (cur) {
        if (cur.style?.visibility) return cur.style.visibility;
        const root = cur.getRootNode?.();
        cur = cur.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
      }
      return "visible";
    };
    globalThis.getComputedStyle = (el) => ({
      display: el.style.display || "block",
      visibility: computedVisibility(el),
      whiteSpace: el.style.whiteSpace || "",
      overflowX: el.style.overflowX || "visible",
      overflowY: el.style.overflowY || "visible",
    });
    globalThis.atob = (b64) => Buffer.from(b64, "base64").toString("binary");
    globalThis.CSS = { escape: (value) => String(value).replace(/[^a-zA-Z0-9_-]/gu, (c) => "\\\\" + c) };
    doc.defaultView = globalThis;
    globalThis.mk = { Element, HTMLElement, SVGElement, HTMLInputElement, HTMLSelectElement, HTMLOptionElement, HTMLButtonElement, HTMLLabelElement, HTMLIFrameElement, HTMLSlotElement, Text };
  `;
  const ctx = createContext({
    Buffer,
    URL,
    TextEncoder,
    FinalizationRegistry,
    WeakRef,
    crypto: globalThis.crypto,
  });
  runInContext(code, ctx);
  /** @param {string} expr @returns {unknown} */
  const evalJson = (expr) => {
    const raw = /** @type {unknown} */ (runInContext(`JSON.stringify(${expr})`, ctx));
    return typeof raw === "string" ? JSON.parse(raw) : undefined;
  };
  /** @param {Record<string, unknown>} step @returns {Record<string, unknown>} */
  const run = (step) => {
    const result = evalJson(`(${runPage.toString()})(${JSON.stringify(step)})`);
    assert.ok(isObject(result));
    return result;
  };
  return { ctx, run, evalJson };
}
