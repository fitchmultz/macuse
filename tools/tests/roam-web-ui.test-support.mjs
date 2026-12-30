import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createLanguage, SessionId } from "@earendil-works/pi-roam/v1";
import { compile } from "@earendil-works/pi-schema";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { messages } from "../../roam/messages.ts";

/** @typedef {import("@earendil-works/pi-roam/v1").JsonObject} Args */
/** @typedef {import("@earendil-works/pi-roam/v1/web/transcript").ItemCall} Call */

const offline = compile(SessionId).validate("offline");

assert.ok(offline.ok);

export const session = offline.value;

export const recordingHostId = "studio-mac-office.fitch.local";

export const currentHostId = "laptop-travel.fitch.local";

export const recordingHandoffMessage = `Previous workflow recording on macOS host ${recordingHostId} does not carry across to host ${currentHostId}.`;

export const germanRecordingHandoffMessage = `Die vorherige Ablaufaufzeichnung auf dem Mac ${recordingHostId} kann auf dem Mac ${currentHostId} nicht fortgesetzt werden.`;

export const deMessages = messages.in(
  createLanguage("de", { catalogs: new Map(), own: new Map(), locales: ["de"] }, ({ key }) =>
    assert.fail(`Missing German translation: ${key}`),
  ),
);

/** @param {string} name @param {Args} [args] @param {Args} [result] @returns {Call} */
export function call(name, args = {}, result = {}) {
  return {
    name,
    session,
    status: "done",
    args: { kind: "object", value: args },
    details: { macuse: result },
  };
}

/**
 * @param {Record<string, unknown>} catalog
 * @param {unknown} message
 * @returns {string}
 */
export function renderMessageWithCatalog(catalog, message) {
  if (typeof message === "string") {
    return message;
  }
  const data = record(message);
  const key = String(data["key"]);
  const params = isUnknownArray(data["params"]) ? data["params"] : [];
  const entry = catalog[key];
  assert.ok(entry !== undefined, `Missing catalog key: ${key}`);
  if (hostFunction(entry)) {
    return String(entry(...params));
  }
  assert.ok(typeof entry === "string", `Expected string for catalog key: ${key}`);
  return entry;
}

export const repo = realpathSync(join(import.meta.dirname, "../.."));

/** @param {unknown} value */
export function record(value) {
  assert.ok(isObject(value));
  return value;
}

/** @param {unknown} fn @returns {fn is (...args: unknown[]) => unknown} */
export function hostFunction(fn) {
  return typeof fn === "function";
}
