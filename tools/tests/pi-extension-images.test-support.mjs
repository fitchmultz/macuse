import assert from "node:assert/strict";
import { formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";
import { png } from "./pi-png.test-support.mjs";

/** @typedef {Extract<import("@earendil-works/pi-coding-agent").MessageEndEvent["message"], { role: "toolResult" }>} ToolResultMessage */

/** @param {string} data */
const image = (data, mimeType = "image/png") => ({
  type: /** @type {const} */ ("image"),
  mimeType,
  data,
});

/** @param {string} value */
export const text = (value) => ({ type: /** @type {const} */ ("text"), text: value });

/** @param {ReturnType<typeof image>} picture */
export const imageBlock = (picture) => ({
  type: "input_image",
  detail: "auto",
  image_url: `data:${picture.mimeType};base64,${picture.data}`,
});

/** @param {string} value */
export const textBlock = (value) => ({ type: "input_text", text: value });

/** @param {number} width @param {number} height */
export async function resizedFixture(width, height) {
  const original = image(png(width, height));
  const resized = await resizeImage(Buffer.from(original.data, "base64"), original.mimeType);
  assert.ok(resized?.wasResized === true);
  const note = formatDimensionNote(resized);
  assert.ok(note !== undefined && note !== "");
  return { original, preview: image(resized.data, resized.mimeType), note };
}

const wide = await resizedFixture(2200, 16);
const small = image(png(16, 16));

export function imageFixture() {
  const { original, preview, note } = structuredClone(wide);
  const unchanged = { ...small };
  /** @type {ToolResultMessage} */
  const message = {
    role: "toolResult",
    toolName: "macuse_observe",
    toolCallId: "call_one|fc_one",
    isError: false,
    timestamp: 123,
    content: [text("Observed"), preview, text(note), unchanged],
    details: { macuse: { originalContent: [text("Observed"), original, unchanged] } },
  };
  return {
    original,
    preview,
    note,
    unchanged,
    message,
    output: [textBlock(`Observed\n${note}`), imageBlock(preview), imageBlock(unchanged)],
    model: { id: "gpt-6.2-sol", api: "openai-responses", input: ["text", "image"] },
  };
}
