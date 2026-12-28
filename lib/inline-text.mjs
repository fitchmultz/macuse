const OSC_SEQUENCE = /(?:\x1b\]|\x9d).*?(?:\x07|\x1b\\|\x9c|$)/gsu;
const STRING_SEQUENCE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f]).*?(?:\x1b\\|\x9c|$)/gsu;
const CSI_SEQUENCE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/gu;
const ESCAPE_SEQUENCE = /\x1b[ -/]*[0-~]/gu;
const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/gu;
const INLINE_WHITESPACE = /[\x00-\x1f\x7f-\x9f\s]+/gu;

/**
 * Strip terminal escape sequences (OSC, DCS/SOS/PM/APC, CSI, ESC) and BiDi controls.
 * @param {string} value
 * @returns {string}
 */
export function stripTerminalAndControls(value) {
  return value
    .replaceAll(OSC_SEQUENCE, "")
    .replaceAll(STRING_SEQUENCE, "")
    .replaceAll(CSI_SEQUENCE, "")
    .replaceAll(ESCAPE_SEQUENCE, "")
    .replaceAll(BIDI_CONTROLS, "");
}

/**
 * Remove terminal escape sequences, BiDi controls and C0/C1 control characters from single-line labels/notices.
 * @param {string} value
 * @returns {string}
 */
export function sanitizeInlineText(value) {
  return stripTerminalAndControls(value).replaceAll(INLINE_WHITESPACE, " ").trim();
}

/**
 * Remove terminal escape sequences, BiDi controls and C0/C1 controls while preserving multiline breaks.
 * @param {string} value
 * @returns {string}
 */
export function sanitizeMultilineText(value) {
  return stripTerminalAndControls(value)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replaceAll("\t", "   ").replaceAll(CONTROL_CHARACTERS, " "))
    .join("\n");
}

/**
 * Remove terminal escape sequences, BiDi controls and C0/C1 controls while preserving literal spaces.
 * @param {string} value
 * @returns {string}
 */
export function sanitizeLiteralText(value) {
  return stripTerminalAndControls(value).replaceAll(CONTROL_CHARACTERS, " ");
}
