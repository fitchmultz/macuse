// Opt-in only: node tools/validate-browser-live.mjs [--browser-id <dedicated test link>] [--late-navigation]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { originalPageActions } from "../lib/browser-link.mjs";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { MacuseSession as Session } from "../lib/macuse-session.mjs";
import { withCleanup, withSignals } from "../lib/process-signals.mjs";
import { validationSession } from "./macuse-utils.mjs";
/** @typedef {Pick<Session, "callTool">} MacuseSession */

// Observe the page's own events, independently of the extension's isolated world.
// A control can become the DOM activeElement without the tab getting keyboard focus.
const monitor = `<script>
  function record(event) {
    const log = top.document.getElementById("events");
    if (!document.hidden || document.hasFocus()) log.append(" focus!");
    log.append(" " + event);
  }
  document.addEventListener("visibilitychange", () => record("visibility!"));
  window.addEventListener("focus", () => record("focus!"));
</script>`;

/** @param {import("node:http").ServerResponse} response @param {boolean} delay */
function serveLateDocument(response, delay) {
  const html = `<!doctype html><title>Late document</title>
    <pre id="events">late ${randomBytes(8).toString("hex")}</pre>
    ${monitor}
    <img id="held" src="/held.png">
    <script>
      document.addEventListener("DOMContentLoaded", () => {
        const [navigation] = performance.getEntriesByType("navigation");
        record(document.readyState + " response:" + Math.round(navigation.responseStart));
        if (!document.getElementById("held").complete) record("image-pending");
      });
      window.addEventListener("load", () => record("loaded"));
    </script>`;
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (delay) {
    // Hold headers and body past the old probe, leaving ~1.7 s to observe DOM readiness.
    const timer = setTimeout(() => response.end(html), 6_300);
    response.once("close", () => clearTimeout(timer));
    return;
  }
  response.end(html);
}

const longText = "Report".repeat(1100);
const secondText = "Second".repeat(1100);
const pages = new Map([
  [
    "/capabilities",
    `<!doctype html><title>Macuse capabilities</title>
    <body style="min-height: calc(100vh + 1000px)">
    <pre id="events">ready</pre>
    ${monitor}
    <button id="canary" onclick="record('unexpected-click!')">Batch canary</button>
    <button id="measure" onclick="record('scroll:' + Math.round(window.scrollY))">Read offset</button>
    <input id="key" aria-label="Key listener">
    <input id="upload" type="file">
    <span id="destination-label">Destination</span><div id="picker"></div>
    <script>
      record("loaded");
      const key = document.getElementById("key");
      const picker = document.getElementById("picker").attachShadow({ mode: "open" });
      const inner = picker.appendChild(document.createElement("div")).attachShadow({ mode: "open" });
      const field = inner.appendChild(document.createElement("input"));
      const label = document.getElementById("destination-label");
      if ("ariaLabelledByElements" in field) field.ariaLabelledByElements = [label];
      else field.setAttribute("aria-label", label.textContent);
      for (const type of ["keydown", "keyup"]) {
        key.addEventListener(type, event => record(type + ":" + event.key));
        field.addEventListener(type, event => record(type + ":" + field.value + ":" + event.key));
      }
      document.getElementById("upload").addEventListener("change", async event => {
        const [file] = event.target.files;
        const reply = await fetch("/upload/" + file.name, { method: "POST", body: file });
        record((reply.ok ? "received:" : "mismatch:") + file.name);
      });
    </script>`,
  ],
  [
    "/",
    `<!doctype html><title>Macuse controls</title>
    <pre id="events">ready</pre>
    ${monitor}
    <nav>
      <a href="/first">First report</a>
      <a href="/settings">Settings</a>
      <a hidden href="/hidden">Hidden report</a>
      <a href="/second">Second report</a>
    </nav>
    <main>
      <label for="filter">Report filter</label><input id="filter">
      <label><input type="checkbox" id="archive"> Include archived</label>
      <select aria-label="Order"><option>Recent</option><option value="az">Alphabetical</option></select>
      <select id="choices" multiple aria-label="Choices">
        <option selected>A</option><option>B</option><option selected>C</option>
      </select>
      <button id="inspect">Inspect choices</button>
      <button disabled>Publish</button>
      <button style="display:none">Refresh</button>
      <button id="refresh">Refresh</button>
      <button onclick="record('wrong-frame!')">Apply</button>
    </main>
    <table>
      <tr><td>${longText}</td><td>Final</td></tr>
      <tr><td>${secondText}</td><td>Final</td></tr>
    </table>
    <aside>
      <a id="blank" href="#destination" target="_blank"><span>${longText}</span></a>
      <svg width="300" height="80"><a href="#destination" target="_blank">
        <foreignObject width="300" height="80"><div id="svg-child">Report</div></foreignObject>
      </a></svg>
      <a id="same" href="#same-tab" target="_self">Continue</a>
    </aside>
    <script>
      record("loaded");
      const choices = document.getElementById("choices");
      function selected() {
        return Array.from(choices.selectedOptions, (option) => option.value).join("");
      }
      document.getElementById("inspect").addEventListener("click", () => {
        record("selected:" + selected());
      });
      // A regression must register as a click without actually stealing the active tab.
      for (const link of document.querySelectorAll('a[target="_blank"]')) {
        link.addEventListener("click", (event) => {
          event.preventDefault();
          record("unexpected-click!");
        });
      }
      const field = document.getElementById("filter");
      // Like a controlled input, ignore events if a direct assignment already updated the tracker.
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      let tracked = field.value;
      Object.defineProperty(field, "value", {
        get: native.get,
        set(value) { tracked = value; native.set.call(this, value); }
      });
      document.addEventListener("input", ({target}) => {
        if (target === choices) record("input:" + selected());
        if (target === field && tracked !== field.value) {
          tracked = field.value;
          record("input:" + tracked);
        }
      });
      document.addEventListener("change", ({target}) => {
        if (target === choices) {
          record("change:" + selected());
          return;
        }
        record("change:" + (target.type === "checkbox" ? target.checked : target.value));
      });
      document.querySelector("main").addEventListener("click", ({target}) => {
        if (target.id === "refresh") {
          record("refresh");
          target.replaceWith(target.cloneNode(true));
        }
      });
    </script>
    <iframe id="outer" src="/outer"></iframe>`,
  ],
  ["/outer", `<!doctype html><body>${monitor}<iframe id="inner" src="/inner"></iframe>`],
  ["/inner", `<!doctype html><body>${monitor}<button onclick="record('nested')">Apply</button>`],
]);

/** @typedef {import("../lib/macuse-session.mjs").MacuseStructuredContent} Result */
/** @param {Result} result */
function unchanged(result) {
  assert.equal(result["browserTabChanged"], false, "Selected tab changed or could not be checked");
  assert.equal(
    result["browserFocusChanged"],
    false,
    "Window focus changed or could not be checked",
  );
}

/** @param {MacuseSession} session @param {string} browserId @param {string} tabId */
function inTab(session, browserId, tabId) {
  /** @param {Record<string, unknown>} action @param {RegExp | string} [failure] */
  return async (action, failure) => {
    const { structuredContent: result } = await session.callTool("macuse_act", {
      browserId,
      tabId,
      action,
    });
    if (failure !== undefined) {
      assert.equal(result.isError, true);
      assert.equal(result.dispatched, false);
      if (typeof failure === "string") {
        assert.equal(result.error?.["code"], failure);
      } else {
        assert.match(result.error?.message ?? "", failure);
      }
    } else {
      assert.equal(result.isError, false, result.error?.message);
    }
    unchanged(result);
    const [step] = result.steps;
    assert.ok(step);
    return step;
  };
}

/** @param {unknown} value */
function items(value) {
  assert.ok(isUnknownArray(value) && value.every(isObject));
  return value;
}

/** @param {ReturnType<typeof inTab>} act */
async function checkReads(act) {
  const links = { type: "page_read", format: "links", css: "nav", query: "REPORT", count: 1 };
  for (const [start, title] of ["First report", "Second report"].entries()) {
    const page = await act({ ...links, start });
    assert.equal(page["total"], 2);
    assert.equal(page["hasMore"], start === 0);
    const rows = items(page["items"]);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.ok(row && Object.values(row).includes(title));
    const path = start === 0 ? "/first" : "/second";
    assert.ok(
      Object.values(row).some((value) => typeof value === "string" && value.endsWith(path)),
    );
  }
  const controls = items((await act({ type: "page_read", css: "main" }))["items"]);
  assert.ok(
    controls.some((item) => item["role"] === "textbox" && item["name"] === "Report filter"),
  );
  assert.ok(
    controls.some((item) => item["role"] === "checkbox" && item["name"] === "Include archived"),
  );
  const refresh = controls.filter(
    (item) => item["role"] === "button" && item["name"] === "Refresh",
  );
  assert.equal(refresh.length, 1);
  const ref = refresh[0]?.["ref"];
  assert.ok(typeof ref === "string" && ref.length > 0);
  return ref;
}

/** @param {ReturnType<typeof inTab>} act @param {string} url */
async function checkLinksAndRows(act, url) {
  const first = [longText, "Final"];
  const second = [secondText, "Final"];
  for (const { page, expected, hasMore } of [
    { page: {}, expected: [first], hasMore: true },
    { page: { start: 1 }, expected: [second], hasMore: false },
    { page: { count: 2 }, expected: [first, second], hasMore: false },
  ]) {
    const rows = await act({ type: "page_read", format: "rows", css: "table", ...page });
    assert.equal(rows["total"], 2);
    assert.equal(rows["hasMore"], hasMore);
    assert.deepEqual(
      items(rows["items"]).map((row) => row["cells"]),
      expected,
    );
  }
  const readLinks = { type: "page_read", format: "links", css: "aside" };
  await act(readLinks, /\bcount\b/i);
  const links = await act({ ...readLinks, count: 1 });
  assert.deepEqual(
    items(links["items"]).map((link) => link["name"]),
    [longText],
  );
  assert.equal(items(links["items"])[0]?.["href"], `${url}#destination`);
  for (const css of ["#blank", "#blank span", "#svg-child"]) {
    const refusal = await act({ type: "page_click", target: { css } }, "focus_required");
    assert.equal(refusal["href"], `${url}#destination`);
  }
  await act({ type: "page_click", target: { css: "#same" } });
  await act({ type: "page_wait", url: "#same-tab" });
}

/** @param {ReturnType<typeof inTab>} act */
async function checkMultipleSelection(act) {
  const select = { type: "page_select", target: { role: "listbox", name: "Choices" } };
  const inspect = { type: "page_click", target: { css: "#inspect" } };
  const unchangedChoice = await act({ ...select, value: "C" });
  assert.equal(unchangedChoice["dispatched"], false);
  assert.equal(unchangedChoice["verified"], true);
  await act(inspect);
  const added = await act({ ...select, value: "B" });
  assert.equal(added["dispatched"], true);
  assert.equal(added["verified"], true);
  await act(inspect);
}

/** @param {ReturnType<typeof inTab>} act @param {string} url */
async function checkControls(act, url) {
  const ref = await checkReads(act);
  const fill = await act({
    type: "page_fill",
    target: { role: "textbox", name: "Report filter" },
    value: "Résumé",
  });
  assert.equal(fill["verified"], true);
  const target = { role: "checkbox", name: "Include archived" };
  const check = { type: "page_check", target, checked: true };
  assert.equal((await act(check))["verified"], true);
  assert.equal((await act(check))["dispatched"], false);
  const order = await act({
    type: "page_select",
    target: { name: "Order" },
    value: "Alphabetical",
  });
  assert.equal(order["verified"], true);
  await checkMultipleSelection(act);
  await act({ type: "page_click", target: { role: "button", name: "Publish" } }, /disabled/i);
  await act({ type: "page_click", target: { ref } });
  await act({ type: "page_click", target: { ref } }, /stale|expired|detached/i);
  const frame = ["#outer", "#inner"];
  const apply = { role: "button", name: "Apply" };
  await act({ type: "page_wait", frame, target: apply });
  await act({ type: "page_click", frame, target: apply });
  await checkLinksAndRows(act, url);
  const log = await act({ type: "page_read", format: "text", css: "#events" });
  assert.equal(
    log["text"],
    "ready loaded input:Résumé change:Résumé change:true change:az " +
      "selected:AC input:ABC change:ABC selected:ABC refresh nested",
  );
}

function frontmostPid() {
  const pid = Number(
    execFileSync(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier',
      ],
      { encoding: "utf8", timeout: 15_000 },
    ).trim(),
  );
  assert.ok(Number.isInteger(pid) && pid > 0, "Could not check the frontmost macOS app");
  return pid;
}

/** @param {MacuseSession} session @param {string} [requested] */
async function profile(session, requested) {
  const { structuredContent: result } = await session.callTool("macuse_list", {
    includeBrowserTabs: true,
    includeWindows: false,
    includeApps: false,
  });
  assert.equal(result.isError, false, result.error?.message);
  const browsers = items(result["browsers"]);
  assert.ok(browsers.length > 0, "No linked browser available");
  assert.ok(requested !== undefined || browsers.length === 1, "Choose a profile with --browser-id");
  const found = browsers.find((item) => requested === undefined || item["browserId"] === requested);
  assert.ok(found, "Requested browser is not linked");
  const { browserId, extensionVersion, installation, pageEvalAvailable, supportedActions } = found;
  assert.ok(typeof browserId === "string" && browserId !== "");
  assert.ok(extensionVersion === null || typeof extensionVersion === "string");
  assert.ok(installation === "store" || installation === "unpacked" || installation === "unknown");
  assert.ok(
    isUnknownArray(supportedActions) && supportedActions.every((s) => typeof s === "string"),
  );
  return {
    browserId,
    extensionVersion,
    currentWorker: found["versionSkew"] === false,
    installation,
    pageEvalAvailable,
    supported: new Set(supportedActions),
    tabs: items(found["tabs"]),
  };
}

/** @typedef {Awaited<ReturnType<typeof profile>>} Profile */
/** @param {Profile} browser */
function checkAdvertisement({ supported, installation, pageEvalAvailable }) {
  assert.ok(pageEvalAvailable === undefined || typeof pageEvalAvailable === "boolean");
  assert.ok(supported.has("page_eval") === (pageEvalAvailable === true));
  if (installation === "store") {
    assert.equal(supported.has("page_eval"), false, "Store extension advertised custom scripts");
  }
  for (const title of originalPageActions) {
    assert.ok(supported.has(title), `Missing original action: ${title}`);
  }
}

/** @param {Profile} browser */
function selected({ tabs }) {
  const active = tabs.filter((tab) => tab["selected"] === true);
  assert.ok(active.length > 0, "No selected tab to check");
  return new Map(active.map((tab) => [tab["browserWindowId"], tab["tabId"]]));
}

/** @param {MacuseSession} session @param {Profile} browser @param {string} tabId */
function probeInTab(session, { browserId, supported }, tabId) {
  const act = inTab(session, browserId, tabId);
  /** @param {string} type @param {Record<string, unknown>} fields */
  return async (type, fields) => {
    const action = { type, ...fields };
    if (supported.has(type)) {
      return act(action);
    }
    const { structuredContent: result } = await session.callTool("macuse_act", {
      browserId,
      tabId,
      actions: [{ type: "page_click", target: { css: "#canary" } }, action],
    });
    assert.equal(result.isError, true, type);
    assert.equal(result.error?.["code"], "unsupported_action", type);
    assert.equal(result.dispatched, false);
    assert.equal(result.outcome, "not_dispatched");
    assert.equal(result.completedCount, 0);
    assert.equal(result.steps.length, 0);
    assert.equal(result["browserFocusChanged"], null);
    assert.equal(result["browserTabChanged"], null);
    return null;
  };
}

/** @param {ReturnType<typeof inTab>} act @param {ReturnType<typeof probeInTab>} probe @param {Map<string, Buffer>} files @param {boolean} currentWorker */
async function checkCapabilities(act, probe, files, currentWorker) {
  const expected = ["ready", "loaded"];
  const scroll = await probe("page_scroll", { to: "top", dy: 320 });
  if (scroll !== null) {
    assert.equal(scroll["scrollY"], 320);
    // Hidden pages can defer scroll events. Sample the viewport from the page itself.
    await act({ type: "page_click", target: { css: "#measure" } });
    expected.push("scroll:320");
  }
  const press = await probe("page_press", { key: "ArrowDown", target: { css: "#key" } });
  if (press !== null) {
    expected.push("keydown:ArrowDown", "keyup:ArrowDown");
    // Older workers advertise page_press but don't follow focus into shadow roots.
    if (currentWorker) {
      const target = { role: "textbox", name: "Destination" };
      await act({ type: "page_fill", target, value: "Paris" });
      await act({ type: "page_press", key: "ArrowDown" });
      expected.push("keydown:Paris:ArrowDown", "keyup:Paris:ArrowDown");
    }
  }
  await using dir = await mkdtempDisposable(join(tmpdir(), "macuse-upload-"));
  for (const [name, bytes] of files) {
    const path = join(dir.path, name);
    await writeFile(path, bytes);
    const upload = await probe("page_upload", { target: { css: "#upload" }, path });
    if (upload !== null) {
      assert.equal(upload["verified"], true);
      await act({ type: "page_wait", text: name });
      expected.push(`received:${name}`);
    }
  }
  const evaluation = await probe("page_eval", { expression: "Promise.resolve(document.title)" });
  if (evaluation !== null) {
    assert.equal(evaluation["result"], "Macuse capabilities");
  }
  const log = await act({ type: "page_read", format: "text", css: "#events" });
  assert.equal(log["text"], expected.join(" "));
}

/** @param {MacuseSession} session @param {string} browserId @param {string} tabId @param {string} url */
async function readLateDocument(session, browserId, tabId, url) {
  // The old worker probed once at 6 s (8 s worker budget after transport).
  const { structuredContent: result } = await session.callTool("macuse_act", {
    browserId,
    tabId,
    timeoutMs: 9_200,
    actions: [
      { type: "page_navigate", url },
      { type: "page_read", format: "text", css: "#events" },
    ],
  });
  assert.equal(result.isError, false, result.error?.message);
  unchanged(result);
  const [navigation, read] = result.steps;
  assert.equal(navigation?.["verified"], true);
  assert.equal(navigation["url"], url);
  assert.ok(typeof read?.["text"] === "string");
  const marker = /^late ([a-f0-9]+) interactive response:(\d+) image-pending$/u.exec(read["text"]);
  assert.ok(marker, "Expected the new interactive document with its image still pending");
  return { nonce: marker[1], responseMs: Number(marker[2]) };
}

/** @param {ReturnType<typeof validationSession>} session @param {Profile} browser @param {string} url @param {{files: Map<string, Buffer>, lateNavigation: boolean, cleanupSession: Session}} options */
async function validate(session, browser, url, { files, lateNavigation, cleanupSession }) {
  const { browserId } = browser;
  const before = selected(browser);
  // Once creation starts we need the tab ID, even if the validator is interrupted.
  session.signal.throwIfAborted();
  const { structuredContent: opened } = await cleanupSession.callTool("macuse_act", {
    browserId,
    action: { type: "page_open", url: `${url}capabilities` },
  });
  const { tabId } = opened;
  assert.ok(typeof tabId === "string" && tabId.length > 0, opened.error?.message);
  assert.ok(!browser.tabs.some((tab) => tab["tabId"] === tabId), "Expected a new fixture tab");
  const act = inTab(session, browserId, tabId);
  await withCleanup(
    async () => {
      session.signal.throwIfAborted();
      assert.equal(opened.isError, false, opened.error?.message);
      unchanged(opened);
      assert.equal(opened.steps[0]?.["url"], `${url}capabilities`);
      await checkCapabilities(
        act,
        probeInTab(session, browser, tabId),
        files,
        browser.currentWorker,
      );
      await act({ type: "page_navigate", url });
      await checkControls(act, url);
      if (lateNavigation) {
        const first = await readLateDocument(session, browserId, tabId, `${url}late`);
        assert.ok(first.responseMs > 6_000, "Document arrived before the old readiness probe");
        const reload = await readLateDocument(session, browserId, tabId, `${url}late`);
        assert.notEqual(reload.nonce, first.nonce, "Same-URL reload read the previous document");
        console.log(
          `Late response at ${first.responseMs} ms and fresh same-URL reload, both before load.`,
        );
      }
    },
    async () => {
      const current = await profile(cleanupSession, browserId);
      const fixture = current.tabs.find((tab) => tab["tabId"] === tabId);
      assert.ok(
        fixture?.["selected"] === false &&
          typeof fixture["url"] === "string" &&
          fixture["url"].startsWith(url),
        "Fixture tab no longer inactive or on the loopback server; not closing it",
      );
      await inTab(cleanupSession, browserId, tabId)({ type: "page_close" });
    },
  );
  const after = await profile(session, browserId);
  assert.ok(!after.tabs.some((tab) => tab["tabId"] === tabId), "Fixture tab still open");
  assert.ok(isDeepStrictEqual(selected(after), before), "Selected tabs changed");
}

/** @param {Map<string, Buffer>} files @param {string[]} received */
function fixtureServer(files, received) {
  let delayFirstVisit = true;
  /** @type {Promise<void>[]} */
  const pending = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    if (request.method === "POST" && path.startsWith("/upload/")) {
      const name = path.slice("/upload/".length);
      const expected = files.get(name);
      if (expected === undefined || request.headers["content-length"] !== String(expected.length)) {
        response.writeHead(400).end();
        return;
      }
      pending.push(
        buffer(request).then(
          (body) => {
            const exact = body.equals(expected);
            if (exact) {
              received.push(name);
            }
            response.writeHead(exact ? 204 : 400).end();
            return;
          },
          () => {
            response.destroy();
            return;
          },
        ),
      );
      return;
    }
    if (path === "/late") {
      serveLateDocument(response, delayFirstVisit);
      delayFirstVisit = false;
      return;
    }
    if (path === "/held.png") {
      response.writeHead(200, { "Content-Type": "image/png" });
      response.flushHeaders(); // Never finish: load must not be needed to read this document.
      return;
    }
    const html = pages.get(path);
    response.writeHead(html === undefined ? 404 : 200, {
      "Content-Type": "text/html; charset=utf-8",
    });
    response.end(html);
  });
  const close = async () => {
    if (!server.listening) {
      await Promise.all(pending);
      return;
    }
    const closed = server[Symbol.asyncDispose]();
    server.closeAllConnections();
    await withCleanup(
      () => closed,
      async () => {
        await Promise.all(pending);
      },
    );
  };
  return { server, close };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "browser-id": { type: "string" },
      "late-navigation": { type: "boolean", default: false },
    },
  });
  await withSignals(async ({ signal }) => {
    const owner = new Session();
    const session = validationSession(owner, signal);
    await withCleanup(
      async () => {
        const front = frontmostPid();
        const browser = await profile(session, values["browser-id"]?.trim());
        checkAdvertisement(browser);
        const files = new Map([
          ["small.bin", randomBytes(127)],
          ["chunked.bin", randomBytes(1024 * 1024 + 17)],
        ]);
        /** @type {string[]} */
        const received = [];
        const { server, close } = fixtureServer(files, received);
        await withCleanup(async () => {
          signal.throwIfAborted();
          server.listen(0, "127.0.0.1");
          await once(server, "listening", { signal });
          const address = server.address();
          assert.ok(address !== null && typeof address !== "string");
          await validate(session, browser, `http://127.0.0.1:${address.port}/`, {
            files,
            lateNavigation: values["late-navigation"],
            cleanupSession: owner,
          });
        }, close);
        assert.ok(frontmostPid() === front, "Frontmost macOS app changed");
        const expected = browser.supported.has("page_upload") ? [...files.keys()] : [];
        assert.ok(
          isDeepStrictEqual(received, expected),
          "Server did not receive the expected files",
        );
        console.log(
          `Inactive tab passed (${browser.installation}, version ${browser.extensionVersion ?? "unknown"}).`,
          `Verified: ${[...browser.supported].join(", ")}.`,
          "Unadvertised actions refused before dispatch. Selected tabs and frontmost app unchanged.",
        );
      },
      () => owner.stop(),
    );
  });
}
