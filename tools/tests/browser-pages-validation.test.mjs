import assert from "node:assert/strict";
import nodeTest from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { validatePageBatch } from "../../lib/browser-actions.mjs";
import { requestAccess, sessionRequestAccess } from "../../lib/request-queue.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import {
  click,
  close,
  createAppleEventsFixture,
  enterCode,
  mark,
  navigate,
  open,
  pinned,
  read,
  returnTab,
  show,
  tabId,
  url,
  wait,
  windowId,
} from "./browser-pages.test-support.mjs";

const act = toolByName.get("macuse_act");
assert.ok(act);
const validateInput = new AjvJsonSchemaValidator().getValidator(act.inputSchema);

nodeTest("published page actions validate for linked profiles and pinned native tabs", () => {
  const target = { css: "input", role: "textbox", name: "Filter" };
  const frame = ["iframe#outer", "iframe#inner"];
  const actions = [
    ...["controls", "text", "links", "rows", "frames"].map((format) => ({
      type: "page_read",
      format,
      css: "main",
      query: "Active",
      start: 0,
      count: 3,
      frame,
    })),
    { type: "page_fill", target, value: "", frame },
    { type: "page_select", target: { css: "select" }, value: "Active" },
    { type: "page_check", target: { role: "checkbox", name: "Show all" }, checked: false },
    click,
    { type: "page_wait", target: { text: "Loading" }, state: "absent", timeoutMs: 500 },
    { type: "page_wait", text: "Ready" },
    wait,
    mark,
  ];
  for (const input of [
    { actions: [open, read, close] },
    { actions: [open, show, read, returnTab, close] },
    { browserId: "profile", tabId, actions: [enterCode] },
    { browserId: "profile", actions: [open, navigate, ...actions, close] },
    { browserId: "profile", tabId, actions: [navigate, read] },
    { tabId, actions },
    { ...pinned, actions, allowFocus: false, allowMutating: true, safetyNote: "Fixture" },
    { windowId, tabIndex: 1, actions },
  ]) {
    const { valid, errorMessage } = validateInput(input);
    assert.ok(valid, errorMessage);
    assert.deepEqual(validatedInput("macuse_act", input)["actions"], input.actions);
  }
});

nodeTest("linked presentation and private entry expose no internal wire fields", () => {
  const route = { browserId: "profile", tabId };
  const input = { ...route, action: enterCode };
  assert.deepEqual(validatedInput("macuse_act", input)["actions"], [enterCode]);
  for (const action of [
    { ...show, bounds: { left: 0, top: 0, width: 800, height: 600 } },
    { ...returnTab, browserWindowId: 4 },
    { ...enterCode, label: "Code" },
    { ...enterCode, origin: url },
    { ...enterCode, value: "123456" },
    { ...enterCode, frame: ["iframe"] },
    { ...enterCode, target: { ref: "" } },
    { ...enterCode, target: { css: "input" } },
    { ...enterCode, target: { ref: "field-1", role: "textbox" } },
  ]) {
    const invalid = { ...route, action };
    assert.equal(validateInput(invalid).valid, false);
    assert.throws(() => validatedInput("macuse_act", invalid));
  }
  for (const invalid of [
    { tabId, action: enterCode },
    { browserId: route.browserId, action: enterCode },
    { ...route, actions: [enterCode, read] },
    { ...route, actions: [read, enterCode] },
    { actions: [open, enterCode] },
  ]) {
    assert.throws(() => validatedInput("macuse_act", invalid));
  }
});

nodeTest("validation never infers a foreground tab or combines native and linked routes", () => {
  const browserId = "profile";
  for (const input of [
    { action: read },
    { windowId, action: read },
    { browserId, action: read },
    { tabIndex: 1, action: read },
    { windowId, tabIndex: 0, action: read },
    { windowId, tabIndex: 1.5, action: read },
    { ...pinned, tabIndex: 1, action: read },
    { ...pinned, browserId, action: read },
    { browserId, tabId, tabIndex: 1, action: read },
    { tabId, action: open },
    { actions: [open, read, open] },
    { tabId, actions: [close, read] },
    { ...pinned, action: open },
    { ...pinned, action: navigate },
    { ...pinned, action: close },
    { ...pinned, action: show },
    { ...pinned, action: returnTab },
    { ...pinned, action: enterCode },
    { action: { ...open, url: "file:///fixture" } },
    { tabId, action: { ...navigate, url: "about:blank" } },
    { ...pinned, action: { type: "click", x: 1, y: 2 } },
    { ...pinned, action: click, delivery: "session" },
    { ...pinned, action: click, snapshotId: "native" },
    { ...pinned, action: click, screenshotAfter: true },
  ]) {
    assert.throws(() => validatedInput("macuse_act", input), Error, JSON.stringify(input));
  }
  assert.throws(() => validatePageBatch([], pinned), /at least one page action/u);
  assert.throws(() => validatePageBatch([{ type: "page_bogus" }], { tabId }), /Unsupported/u);
  assert.throws(
    () => validatePageBatch([{ type: "page_open", url: "https://" }], {}),
    /absolute HTTP or HTTPS/u,
  );
});

nodeTest(
  "a mixed batch or malformed later page step refuses the entire batch before I/O",
  async () => {
    const { session, calls } = createAppleEventsFixture();
    const native = { type: "click", x: 1, y: 2 };
    for (const actions of [
      [native, click],
      [mark, native],
      [mark, { ...click, target: "button" }],
      [mark, { ...click, target: {} }],
      [mark, { ...click, target: { ref: "button-1", css: "button" } }],
      [mark, { ...click, tabId: "other" }],
      [mark, { ...read, start: -1 }],
      [mark, { ...read, count: 0 }],
      [mark, { ...read, frame: "iframe" }],
      [mark, { type: "page_wait" }],
      [mark, { ...wait, text: "Ready" }],
      [mark, { ...wait, timeoutMs: 0 }],
      [mark, { ...wait, timeoutMs: Number.MAX_SAFE_INTEGER + 1 }],
      [mark, { ...mark, expression: "" }],
    ]) {
      const result = await session.callTool("macuse_act", { ...pinned, actions });
      assert.partialDeepStrictEqual(
        result.structuredContent,
        { isError: true, outcome: "not_dispatched", dispatched: false, completedCount: 0 },
        JSON.stringify(actions),
      );
    }
    assert.deepEqual(calls, []);
  },
);

nodeTest("only page reads and waits share the queue, including the native transport", () => {
  assert.equal(requestAccess("act", { actions: [read, wait] }), "exclusive");
  assert.equal(sessionRequestAccess("act", { actions: [read, wait] }), "shared");
  for (const action of [open, navigate, close, click, mark, show, returnTab, enterCode]) {
    assert.equal(requestAccess("act", { actions: [read, action] }), "exclusive");
    assert.equal(sessionRequestAccess("act", { actions: [read, action] }), "exclusive");
  }
  assert.equal(requestAccess("browser_page", { mutating: false }), "shared");
  assert.equal(requestAccess("browser_page", { mutating: true }), "exclusive");
});
