import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  renderFakeCursor,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const FEEDBACK_TIMEOUT_MS = 2000;

const isPaste = (data: string): boolean => data.startsWith(PASTE_START) && data.endsWith(PASTE_END);

function inputText(data: string): string {
  // ProcessTerminal delivers a complete bracketed paste in one input event.
  if (isPaste(data)) {
    return data.slice(PASTE_START.length, -PASTE_END.length);
  }
  return decodePrintableKey(data) ?? data;
}

export async function requestVerificationCode(
  ui: Pick<ExtensionContext["ui"], "custom">,
  host: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted) {
    return;
  }
  const title = `Sign-in code: ${host}`;
  return ui.custom<string | undefined>(
    (tui, theme, keybindings, done) => {
      const border = new DynamicBorder((line) => theme.fg("border", line));
      const confirmKeys = keybindings.getKeys("tui.select.confirm").join("/");
      const cancelKeys = keybindings.getKeys("tui.select.cancel").join("/");
      const keysHint = [
        confirmKeys === "" ? "" : `Press ${confirmKeys} to confirm`,
        cancelKeys === "" ? "" : `${cancelKeys} to cancel`,
      ]
        .filter(Boolean)
        .join(", ");
      // Input and Editor keep undo history. Only this dialog should hold digits.
      let digits = "";
      let feedback = "";
      let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
      const clearFeedback = (): void => {
        if (feedbackTimer !== undefined) {
          clearTimeout(feedbackTimer);
          feedbackTimer = undefined;
        }
        feedback = "";
      };
      const showFeedback = (message: string): void => {
        clearFeedback();
        feedback = message;
        feedbackTimer = setTimeout(() => {
          feedbackTimer = undefined;
          feedback = "";
          tui.requestRender();
        }, FEEDBACK_TIMEOUT_MS);
      };
      const cleanup = (): void => {
        digits = "";
        clearFeedback();
        signal.removeEventListener("abort", cancel);
      };
      const finish = (code: string | undefined): void => {
        cleanup();
        done(code);
      };
      const cancel = (): void => finish(undefined);
      if (signal.aborted) {
        cancel();
      } else {
        signal.addEventListener("abort", cancel, { once: true });
      }
      const dialog = {
        focused: false,
        render(width: number): string[] {
          const rule = border.render(width);
          const paddingX = width > 2 ? 1 : 0;
          const contentWidth = Math.max(1, width - paddingX * 2);
          const padding = " ".repeat(paddingX);
          const wrap = (text: string): string[] =>
            wrapTextWithAnsi(text, contentWidth).map((line) => `${padding}${line}${padding}`);
          const maskWidth = Math.max(0, contentWidth - 1);
          const mask = "•".repeat(Math.min(digits.length, maskWidth));
          const caret = this.focused ? CURSOR_MARKER + renderFakeCursor(" ") : "";
          const field = `${padding}${mask}${caret}${padding}`;
          return [
            ...rule,
            "",
            ...wrap(theme.fg("accent", theme.bold(title))),
            "",
            ...wrap(theme.fg("muted", "Type directly here, not in chat or a message box.")),
            "",
            field,
            ...(feedback === "" ? [] : ["", ...wrap(theme.fg("muted", feedback))]),
            "",
            ...wrap(theme.fg("muted", ["Digits only.", keysHint].filter(Boolean).join(" "))),
            "",
            ...rule,
          ];
        },
        invalidate(): void {
          // Render reads the current theme and width directly.
        },
        handleInput(data: string): void {
          if (isKeyRelease(data)) {
            return;
          }
          if (keybindings.matches(data, "tui.select.cancel")) {
            cancel();
          } else if (keybindings.matches(data, "tui.select.confirm")) {
            if (digits !== "") {
              finish(digits);
            } else {
              showFeedback("Enter a code first.");
              tui.requestRender();
            }
          } else if (matchesKey(data, "backspace")) {
            digits = digits.slice(0, -1);
            clearFeedback();
            tui.requestRender();
          } else {
            const input = inputText(data).trim();
            if (/^[0-9]+$/u.test(input)) {
              digits += input;
              clearFeedback();
              tui.requestRender();
            } else if (isPaste(data)) {
              showFeedback("Paste ignored. Digits only.");
              tui.requestRender();
            }
          }
        },
        dispose(): void {
          cleanup();
        },
      };
      return dialog;
    },
    { blocked: { kind: "auth", message: title } },
  );
}
