import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  decodePrintableKey,
  isKeyRelease,
  matchesKey,
  renderFakeCursor,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

function inputText(data: string): string {
  // ProcessTerminal delivers a complete bracketed paste in one input event.
  const start = "\x1b[200~";
  const end = "\x1b[201~";
  if (data.startsWith(start) && data.endsWith(end)) {
    return data.slice(start.length, -end.length);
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
    (tui, theme, _keys, done) => {
      const border = new DynamicBorder((line) => theme.fg("border", line));
      // Input and Editor keep undo history. Only this dialog should hold digits.
      let digits = "";
      const cancel = (): void => done(undefined);
      if (signal.aborted) {
        cancel();
      } else {
        signal.addEventListener("abort", cancel, { once: true });
      }
      const dialog = {
        focused: false,
        render(width: number): string[] {
          const rule = border.render(width);
          const mask = "•".repeat(Math.min(digits.length, Math.max(0, width - 1)));
          const caret = this.focused ? CURSOR_MARKER + renderFakeCursor(" ") : "";
          return [
            ...rule,
            ...wrapTextWithAnsi(theme.fg("accent", title), width),
            ...wrapTextWithAnsi("Type directly here, not in chat or a message box.", width),
            mask + caret,
            ...wrapTextWithAnsi(
              theme.fg("muted", "Press Enter to confirm, Escape to cancel"),
              width,
            ),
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
          if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
            cancel();
          } else if (matchesKey(data, "enter")) {
            if (digits !== "") {
              done(digits);
            }
          } else if (matchesKey(data, "backspace")) {
            digits = digits.slice(0, -1);
            tui.requestRender();
          } else {
            const input = inputText(data);
            if (/^[0-9]+$/u.test(input)) {
              digits += input;
              tui.requestRender();
            }
          }
        },
        dispose(): void {
          digits = "";
          signal.removeEventListener("abort", cancel);
        },
      };
      return dialog;
    },
    { blocked: { kind: "auth", message: title } },
  );
}
