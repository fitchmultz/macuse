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
/** @returns {Promise<{KeybindingsManager: new () => import("@earendil-works/pi-coding-agent").KeybindingsManager}>} */
const loadKeys = () => import(new URL("./core/keybindings.js", pi).href);
const { theme } = await loadTheme();
const { KeybindingsManager } = await loadKeys();
initTheme("dark", false);

/** @param {import("node:test").TestContext} t @param {boolean} [abortBeforeMount] */
function prompt(t, abortBeforeMount = false) {
  const controller = new AbortController();
  const tui = new TuiMainScreen(new ProcessTerminal());
  t.mock.method(tui, "requestRender", () => undefined);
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
          const dialog = factory(tui, theme, new KeybindingsManager(), resolve);
          assert.ok(!("then" in dialog));
          tui.setFocus(dialog);
          t.after(() => dialog.dispose?.());
        });
      },
    },
    "login.example",
    controller.signal,
  );
  const dialog = tui.getFocusedComponent();
  assert.ok(dialog !== null && typeof dialog.handleInput === "function");
  return { controller, dialog, input: dialog.handleInput.bind(dialog), result };
}

nodeTest("abort before the host mounts the dialog leaves no listener", async (t) => {
  const { controller, result } = prompt(t, true);
  assert.equal(await result, undefined);
  assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
});

nodeTest("private entry keeps the host on one narrow line and masks edited digits", async (t) => {
  const { dialog, input, result } = prompt(t);
  for (const key of ["\r", "0", "5", "x", "\x7f", "1234"]) {
    input(key);
  }
  const lines = dialog.render(30);
  const plain = lines.map((line) => stripTerminalSequences(line));
  assert.ok(lines.every((line) => visibleWidth(line) <= 30));
  assert.equal(plain[0], "─".repeat(30));
  assert.equal(plain.at(-1), plain[0]);
  assert.equal(plain[1], "Sign-in code: login.example");
  assert.ok(plain.join(" ").includes("Press Enter to confirm, Escape to cancel"));
  assert.ok(lines.includes(`•••••${CURSOR_MARKER}${renderFakeCursor(" ")}`));
  assert.doesNotMatch(plain.join(""), /\d/u);
  input("\r");
  assert.equal(await result, "01234");
});

nodeTest("bracketed paste accepts only digits and stays editable until Enter", async (t) => {
  const { dialog, input, result } = prompt(t);
  input("\x1b[200~01234\x1b[201~");
  input("\x1b[200~5x6\x1b[201~");
  input("\x1b[200~7\r\n8\x1b[201~");
  const lines = dialog.render(30);
  assert.ok(lines.includes(`•••••${CURSOR_MARKER}${renderFakeCursor(" ")}`));
  assert.doesNotMatch(stripTerminalSequences(lines.join("")), /\d/u);
  input("\x7f");
  input("9");
  input("\r");
  assert.equal(await result, "01239");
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
