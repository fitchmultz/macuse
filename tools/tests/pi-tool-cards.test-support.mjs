import { ToolExecutionComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { renderersForTool } from "../../extensions/macuse-renderers.ts";

/** @typedef {import("@earendil-works/pi-coding-agent").ToolRenderers} ToolRenderers */

const noop = () => {};
const asyncNoop = async () => {};

/** @returns {import("@earendil-works/pi-tui").Terminal} */
const createTestTerminal = () => ({
  start: noop,
  stop: noop,
  drainInput: asyncNoop,
  write: noop,
  columns: 80,
  rows: 24,
  kittyProtocolActive: false,
  moveBy: noop,
  hideCursor: noop,
  showCursor: noop,
  clearLine: noop,
  clearFromCursor: noop,
  clearScreen: noop,
  setTitle: noop,
  setProgress: noop,
  setProgramStatus: noop,
});

/**
 * Render lines through Pi's real ToolExecutionComponent.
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
