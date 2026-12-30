import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import nodeTest from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  ProcessTerminal,
  renderFakeCursor,
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { requestVerificationCode } from "../../extensions/macuse-code-input.ts";

// Use Pi's own dialog dependencies without starting a terminal or loading user bindings.
const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
/** @returns {Promise<{theme: import("@earendil-works/pi-coding-agent").Theme}>} */
const loadTheme = () => import(new URL("./modes/interactive/theme/theme.js", pi).href);
/** @returns {Promise<{KeybindingsManager: new (userBindings?: Record<string, string | string[]>) => import("@earendil-works/pi-coding-agent").KeybindingsManager}>} */
const loadKeys = () => import(new URL("./core/keybindings.js", pi).href);
const { theme } = await loadTheme();
const { KeybindingsManager } = await loadKeys();
initTheme("dark", false);

/**
 * @param {import("node:test").TestContext} t
 * @param {boolean} [abortBeforeMount]
 * @param {import("@earendil-works/pi-coding-agent").KeybindingsManager} [keybindings]
 */
function prompt(t, abortBeforeMount = false, keybindings = new KeybindingsManager()) {
  const controller = new AbortController();
  const tui = new TuiMainScreen(new ProcessTerminal());
  const requestRender = t.mock.method(tui, "requestRender", () => undefined);
  /** @type {(() => void) | undefined} */
  let disposeDialog;
  const result = requestVerificationCode(
    {
      custom(factory, options) {
        assert.deepEqual(options?.blocked, {
          kind: "auth",
          message: "Sign-in code: login.example",
        });
        return new Promise((resolve) => {
          if (abortBeforeMount) {
            controller.abort();
          }
          const dialog = factory(tui, theme, keybindings, resolve);
          disposeDialog = () => {
            if (!("then" in dialog)) {
              dialog.dispose?.();
            }
          };
          t.after(() => disposeDialog?.());
          assert.ok(!("then" in dialog));
          tui.setFocus(dialog);
        });
      },
    },
    "login.example",
    controller.signal,
  );
  const dialog = tui.getFocusedComponent();
  assert.ok(dialog !== null && typeof dialog.handleInput === "function");
  return {
    controller,
    dialog,
    dispose: () => disposeDialog?.(),
    input: dialog.handleInput.bind(dialog),
    requestRender,
    result,
  };
}

nodeTest("abort before the host mounts the dialog leaves no listener", async (t) => {
  const { controller, result } = prompt(t, true);
  assert.equal(await result, undefined);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});

nodeTest("private entry keeps the host on one narrow line and masks edited digits", async (t) => {
  const { dialog, input, result } = prompt(t);
  const plainText = () => stripTerminalSequences(dialog.render(30).join(" ")).replace(/\s+/gu, " ");
  input("\r");
  assert.match(plainText(), /Enter a code first\./u);
  for (const key of ["0", "5", "x", "\x7f", "1234"]) {
    input(key);
  }
  const lines = dialog.render(30);
  const plain = lines.map((line) => stripTerminalSequences(line));
  const text = plain.join(" ").replace(/\s+/gu, " ");
  assert.ok(lines.every((line) => visibleWidth(line) <= 30));
  assert.equal(plain[0], "─".repeat(30));
  assert.equal(plain.at(-1), plain[0]);
  assert.ok(plain.some((line) => line.trim() === "Sign-in code: login.example"));
  assert.ok(text.includes("Digits only."));
  assert.ok(text.includes("Press enter to confirm, escape/ctrl+c to cancel"));
  assert.ok(lines.some((line) => line.includes(`•••••${CURSOR_MARKER}${renderFakeCursor(" ")}`)));
  assert.doesNotMatch(plain.join(""), /\d/u);
  input("\r");
  assert.equal(await result, "01234");
});

nodeTest("bracketed paste accepts only digits and stays editable until Enter", async (t) => {
  const { dialog, input, result } = prompt(t);
  input("\x1b[200~01234\x1b[201~");
  input("\x1b[200~5x6\x1b[201~");
  input("\x1b[200~7\r\n8\x1b[201~");
  const rejected = stripTerminalSequences(dialog.render(30).join(" ")).replace(/\s+/gu, " ");
  assert.match(rejected, /Paste ignored\. Digits only\./u);
  input("\x1b[200~ 123456\n\x1b[201~");
  const lines = dialog.render(30);
  assert.ok(lines.some((line) => line.includes(`••••••${CURSOR_MARKER}${renderFakeCursor(" ")}`)));
  assert.doesNotMatch(stripTerminalSequences(lines.join("")), /\d/u);
  input("\x7f");
  input("9");
  input("\r");
  assert.equal(await result, "01234123459");
});

nodeTest("Escape, interrupt and abort discard a partial entry", async (t) => {
  for (const key of ["\x1b", "\x03", undefined]) {
    const { controller, input, result } = prompt(t);
    input("123");
    if (key === undefined) {
      controller.abort();
    } else {
      input(key);
    }
    assert.equal(await result, undefined);
  }
});

nodeTest("configured confirm and cancel bindings label and control the dialog", async (t) => {
  const keybindings = new KeybindingsManager({
    "tui.select.confirm": "ctrl+y",
    "tui.select.cancel": "ctrl+n",
  });
  const { dialog, input, result } = prompt(t, false, keybindings);
  const text = stripTerminalSequences(dialog.render(30).join(" ")).replace(/\s+/gu, " ");
  assert.match(text, /Press ctrl\+y to confirm, ctrl\+n to cancel/u);
  input("123");
  input("\n");
  assert.ok((await Promise.race([result, Promise.resolve("pending")])) === "pending");
  input("\x19");
  assert.equal(await result, "123");
  const cancelled = prompt(t, false, keybindings);
  cancelled.input("12");
  cancelled.input("\x0e");
  assert.equal(await cancelled.result, undefined);
});

nodeTest("long codes stay within narrow dialog widths and keep the border rhythm", async (t) => {
  const { dialog, input, result } = prompt(t);
  input("1".repeat(60));
  for (const width of [10, 30]) {
    const lines = dialog.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    const plain = lines.map((line) => stripTerminalSequences(line));
    assert.equal(plain[0], "─".repeat(width));
    assert.equal(plain.at(-1), plain[0]);
    if (width === 30) {
      assert.match(plain.join(" ").replace(/\s+/gu, " "), /Sign-in code: login\.example/u);
    }
  }
  input("\r");
  assert.equal(await result, "1".repeat(60));
});

nodeTest("pre-aborted signal returns undefined without opening ui.custom", async (t) => {
  const controller = new AbortController();
  controller.abort();
  const custom = t.mock.fn(() => {
    assert.fail("ui.custom must not be called when signal is already aborted");
  });
  assert.equal(
    await requestVerificationCode({ custom }, "login.example", controller.signal),
    undefined,
  );
  assert.equal(custom.mock.callCount(), 0);
});

nodeTest(
  "key-release events are ignored without mutating input or closing the dialog",
  async (t) => {
    const { dialog, input, result } = prompt(t);
    input("\x1b[49;1:3u");
    input("\x1b[13;1:3u");
    input("\x1b[27;1:3u");
    assert.equal(await Promise.race([result, Promise.resolve("pending")]), "pending");
    const plain = stripTerminalSequences(dialog.render(30).join(" ")).replace(/\s+/gu, " ");
    assert.doesNotMatch(plain, /Enter a code first\.|•/u);
    input("42");
    input("\r");
    assert.equal(await result, "42");
  },
);

nodeTest("feedback timer expires cleanly and dispose cancels pending feedback timers", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const { dialog, dispose, input, requestRender } = prompt(t);
  const plainText = () => stripTerminalSequences(dialog.render(30).join(" ")).replace(/\s+/gu, " ");

  input("\r");
  assert.match(plainText(), /Enter a code first\./u);
  t.mock.timers.tick(1999);
  assert.match(plainText(), /Enter a code first\./u);
  const rendersBeforeExpiry = requestRender.mock.callCount();
  t.mock.timers.tick(1);
  assert.doesNotMatch(plainText(), /Enter a code first\./u);
  assert.equal(requestRender.mock.callCount(), rendersBeforeExpiry + 1);

  input("\x1b[200~abc\x1b[201~");
  assert.match(plainText(), /Paste ignored\. Digits only\./u);
  const clearSpy = t.mock.method(globalThis, "clearTimeout");
  dispose();
  assert.ok(clearSpy.mock.callCount() >= 1);
  const rendersAfterDispose = requestRender.mock.callCount();
  t.mock.timers.tick(5000);
  assert.equal(requestRender.mock.callCount(), rendersAfterDispose);
});

nodeTest("normal confirm and cancel leave no abort listeners on the signal", async (t) => {
  const confirmed = prompt(t);
  assert.equal(getEventListeners(confirmed.controller.signal, "abort").length, 1);
  confirmed.input("987");
  confirmed.input("\r");
  assert.equal(await confirmed.result, "987");
  assert.deepEqual(getEventListeners(confirmed.controller.signal, "abort"), []);

  for (const key of ["\x1b", "\x03"]) {
    const cancelled = prompt(t);
    assert.equal(getEventListeners(cancelled.controller.signal, "abort").length, 1);
    cancelled.input("12");
    cancelled.input(key);
    assert.equal(await cancelled.result, undefined);
    assert.deepEqual(getEventListeners(cancelled.controller.signal, "abort"), []);
  }
});
