// Opt-in only: node tools/validate-browser-live.mjs --browser-id <dedicated test link>
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { isObject, isUnknownArray } from "../lib/guards.mjs";
import { MacuseSession } from "../lib/macuse-session.mjs";

// Observe the page's own events, independently of the extension's isolated world.
const monitor = `<script>
  function record(event) {
    const log = top.document.getElementById("events");
    if (!document.hidden || document.activeElement !== document.body) log.append(" focus!");
    log.append(" " + event);
  }
  document.addEventListener("visibilitychange", () => record("visibility!"));
  document.addEventListener("focusin", () => record("focusin!"));
</script>`;

const longText = "Report".repeat(1100);
const secondText = "Second".repeat(1100);
const pages = new Map([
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
  assert.equal(result.browserTabChanged, false, "Selected tab changed or could not be checked");
  assert.equal(result.browserFocusChanged, false, "Window focus changed or could not be checked");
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
        assert.equal(result.error?.code, failure);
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
    assert.equal(page.total, 2);
    assert.equal(page.hasMore, start === 0);
    const rows = items(page.items);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.ok(row && Object.values(row).includes(title));
    const path = start === 0 ? "/first" : "/second";
    assert.ok(
      Object.values(row).some((value) => typeof value === "string" && value.endsWith(path)),
    );
  }
  const controls = items((await act({ type: "page_read", css: "main" })).items);
  assert.ok(controls.some((item) => item.role === "textbox" && item.name === "Report filter"));
  assert.ok(controls.some((item) => item.role === "checkbox" && item.name === "Include archived"));
  const refresh = controls.filter((item) => item.role === "button" && item.name === "Refresh");
  assert.equal(refresh.length, 1);
  const ref = refresh[0]?.ref;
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
    assert.equal(rows.total, 2);
    assert.equal(rows.hasMore, hasMore);
    assert.deepEqual(
      items(rows.items).map((row) => row.cells),
      expected,
    );
  }
  const readLinks = { type: "page_read", format: "links", css: "aside" };
  await act(readLinks, /\bcount\b/i);
  const links = await act({ ...readLinks, count: 1 });
  assert.deepEqual(
    items(links.items).map((link) => link.name),
    [longText],
  );
  assert.equal(items(links.items)[0]?.href, `${url}#destination`);
  for (const css of ["#blank", "#blank span", "#svg-child"]) {
    const refusal = await act({ type: "page_click", target: { css } }, "focus_required");
    assert.equal(refusal.href, `${url}#destination`);
  }
  await act({ type: "page_click", target: { css: "#same" } });
  await act({ type: "page_wait", url: "#same-tab" });
}

/** @param {ReturnType<typeof inTab>} act */
async function checkMultipleSelection(act) {
  const select = { type: "page_select", target: { role: "listbox", name: "Choices" } };
  const inspect = { type: "page_click", target: { css: "#inspect" } };
  const unchangedChoice = await act({ ...select, value: "C" });
  assert.equal(unchangedChoice.dispatched, false);
  assert.equal(unchangedChoice.verified, true);
  await act(inspect);
  const added = await act({ ...select, value: "B" });
  assert.equal(added.dispatched, true);
  assert.equal(added.verified, true);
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
  assert.equal(fill.verified, true);
  const target = { role: "checkbox", name: "Include archived" };
  const check = { type: "page_check", target, checked: true };
  assert.equal((await act(check)).verified, true);
  assert.equal((await act(check)).dispatched, false);
  const order = await act({
    type: "page_select",
    target: { name: "Order" },
    value: "Alphabetical",
  });
  assert.equal(order.verified, true);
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
    log.text,
    "ready loaded input:Résumé change:Résumé change:true change:az " +
      "selected:AC input:ABC change:ABC selected:ABC refresh nested",
  );
}

/** @param {MacuseSession} session @param {string} browserId @param {string} url */
async function validate(session, browserId, url) {
  const { structuredContent: opened } = await session.callTool("macuse_act", {
    browserId,
    action: { type: "page_open", url },
  });
  assert.equal(opened.isError, false, opened.error?.message);
  const { tabId } = opened;
  assert.ok(typeof tabId === "string" && tabId.length > 0);
  const act = inTab(session, browserId, tabId);
  try {
    unchanged(opened);
    await checkControls(act, url);
  } finally {
    await act({ type: "page_close" });
  }
}

const { values } = parseArgs({ options: { "browser-id": { type: "string" } } });
const browserId = values["browser-id"]?.trim();
assert.ok(
  browserId !== undefined && browserId !== "",
  "Pass --browser-id from a dedicated test browser",
);
await using server = createServer((request, response) => {
  const html = pages.get(request.url ?? "");
  response.writeHead(html === undefined ? 404 : 200, {
    "Content-Type": "text/html; charset=utf-8",
  });
  response.end(html);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address !== null && typeof address !== "string");
const session = new MacuseSession();
try {
  await validate(session, browserId, `http://127.0.0.1:${address.port}/`);
  console.log("Macuse inactive browser controls, events, pagination, refs and frames passed.");
} finally {
  await session.stop();
}
