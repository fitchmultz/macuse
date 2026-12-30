import { ToolExecutionComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { renderersForTool } from "../../extensions/macuse-renderers.ts";

/** @typedef {import("@earendil-works/pi-coding-agent").ToolRenderers} ToolRenderers */

/** @returns {import("@earendil-works/pi-tui").Terminal} */
function createTestTerminal() {
  return {
    start() {
      /* No-op terminal for headless rendering tests. */
    },
    stop() {
      /* No-op terminal for headless rendering tests. */
    },
    async drainInput() {
      /* No-op terminal for headless rendering tests. */
    },
    write() {
      /* No-op terminal for headless rendering tests. */
    },
    get columns() {
      return 80;
    },
    get rows() {
      return 24;
    },
    get kittyProtocolActive() {
      return false;
    },
    moveBy() {
      /* No-op. */
    },
    hideCursor() {
      /* No-op. */
    },
    showCursor() {
      /* No-op. */
    },
    clearLine() {
      /* No-op. */
    },
    clearFromCursor() {
      /* No-op. */
    },
    clearScreen() {
      /* No-op. */
    },
    setTitle() {
      /* No-op. */
    },
    setProgress() {
      /* No-op. */
    },
    setProgramStatus() {
      /* No-op. */
    },
  };
}

/**
 * Render lines through Pi's real ToolExecutionComponent and strip Pi's own styling ANSI codes.
 * @param {import("../../lib/tools.mjs").ToolSpec["name"]} toolName
 * @param {unknown} args
 * @param {{ content: Array<{ type: string, text?: string }>, details?: unknown, isError: boolean } | undefined} result
 * @param {{ renderers?: ToolRenderers, expanded?: boolean, isPartial?: boolean, showImages?: boolean, width?: number }} [options]
 * @returns {string}
 */
export function renderCard(toolName, args, result, options = {}) {
  initTheme(undefined, false);
  const tui = new TuiMainScreen(createTestTerminal());
  const renderers = options.renderers ?? renderersForTool(toolName);
  const component = new ToolExecutionComponent(
    toolName,
    "call_render",
    args,
    { showImages: options.showImages ?? false },
    renderers,
    tui,
    process.cwd(),
  );
  component.setExpanded(options.expanded ?? false);
  if (result !== undefined) {
    component.updateResult(result, options.isPartial ?? false);
  }
  return component.render(options.width ?? 76).join("\n");
}
