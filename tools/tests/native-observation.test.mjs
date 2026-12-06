import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isObject } from "../../lib/guards.mjs";
import { observeOptionProperties } from "../../lib/tools.mjs";

const exec = promisify(execFile);
/** @param {string} relative */
const repoPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

nodeTest(
  "native observation renders display coordinates and AX state offline",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-native-observation-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = join(dir, "native-observation-test");
    await exec("xcrun", [
      "swiftc",
      "-parse-as-library",
      "-target",
      `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.0`,
      repoPath("../../native/Protocol.swift"),
      repoPath("../../native/Discovery.swift"),
      repoPath("../../native/Accessibility.swift"),
      repoPath("../../native/BrowserMetadata.swift"),
      repoPath("../../native/BrowserScripting.swift"),
      repoPath("../../native/Observer.swift"),
      repoPath("../../native/ClipboardWorkspace.swift"),
      repoPath("../../native/Input.swift"),
      repoPath("../../native/ScreenshotRaster.swift"),
      repoPath("../../native/Shortcut.swift"),
      repoPath("./native-observation.swift"),
      "-o",
      binary,
    ]);
    const { stdout } = await exec(binary);
    assert.match(
      stdout,
      /Passed primary, above, below and side-by-side display coordinates, AX state, shortcuts and Dock URLs/u,
    );
    assert.match(stdout, /Passed offline AX process pins/u);
    assert.match(stdout, /Passed offline browser scan and window correlation/u);
    assert.match(stdout, /Passed remote sheet and window diagnostics/u);
    assert.match(
      stdout,
      /Passed pre-dispatch act validation: refs, diff baseline identity, and snapshot target/u,
    );
    assert.match(stdout, /Passed surface sleep settle watch arming/u);
    assert.match(
      stdout,
      /Passed offline text matching, AXFilter, and AXProjection equality checks/u,
    );
    assert.match(stdout, /Passed offline WaitPredicate matchMode and strict validation checks/u);
    const keysMatch = /^OBSERVE_OPTION_KEYS=(.+)$/mu.exec(stdout);
    assert.ok(keysMatch?.[1] !== undefined, "missing OBSERVE_OPTION_KEYS output from Swift");
    const swiftKeys = /** @type {unknown} */ (JSON.parse(keysMatch[1]));
    assert.ok(isObject(swiftKeys));
    const expectedAllowed = Object.keys(observeOptionProperties).sort();
    const nonAxKeys = new Set([
      "includeBrowserMetadata",
      "cropRef",
      "cropRect",
      "annotate",
      "snapshotId",
    ]);
    const expectedAx = expectedAllowed.filter((key) => !nonAxKeys.has(key));
    assert.deepEqual(swiftKeys.allowed, expectedAllowed);
    assert.deepEqual(swiftKeys.ax, expectedAx);
    assert.match(
      stdout,
      /Passed offline walk budgets, truncation reasons, and waitMatch deadline checks/u,
    );
    assert.match(stdout, /Passed offline timed-out AX diff checks/u);
  },
);

/**
 * @param {string} binary
 * @param {Array<{ method: string, params: Record<string, unknown> }>} requests
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function runStdioRpc(binary, requests) {
  const child = spawn(binary, ["--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
  /** @type {Array<Record<string, unknown>>} */
  const responses = [];
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  try {
    for (const [index, request] of requests.entries()) {
      child.stdin.write(`${JSON.stringify({ id: String(index + 1), ...request })}\n`);
      const next = await iterator.next();
      assert.equal(next.done, false, `helper closed before response ${index + 1}`);
      const parsed = /** @type {unknown} */ (JSON.parse(next.value));
      assert.ok(isObject(parsed), `expected object response ${index + 1}`);
      responses.push(parsed);
    }
  } finally {
    lines.close();
    child.stdin.end();
  }
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  return responses;
}

nodeTest(
  "native helper validates act observeOptions and targetless settleMs pre-dispatch over stdio",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "macuse-native-act-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const nativeDir = repoPath("../../native");
    const sources = (await readdir(nativeDir))
      .filter((name) => name.endsWith(".swift"))
      .sort()
      .map((name) => join(nativeDir, name));
    const binary = join(dir, "macuse-helper-test");
    await exec("xcrun", [
      "swiftc",
      "-parse-as-library",
      "-target",
      `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx14.0`,
      "-framework",
      "AppKit",
      "-framework",
      "ApplicationServices",
      "-framework",
      "Carbon",
      "-framework",
      "CoreGraphics",
      "-framework",
      "ScreenCaptureKit",
      "-framework",
      "Vision",
      "-framework",
      "CoreImage",
      "-framework",
      "UniformTypeIdentifiers",
      ...sources,
      "-o",
      binary,
    ]);
    const approval = { allowMutating: true, safetyNote: "Offline stdio validation." };
    const sleep = { type: "sleep", ms: 1 };
    /** @type {Array<{ params: Record<string, unknown>, code: string }>} */
    const expectedFailures = [
      {
        params: { ...approval, windowId: 7, action: sleep, observeOptions: { scope: "display" } },
        code: "invalid_argument",
      },
      {
        params: { ...approval, windowId: 7, action: sleep, observeOptions: { windowId: 9 } },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeAfter: false,
          observeOptions: { interactiveOnly: true },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeAfter: false,
          observeOptions: { annotate: true },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeAfter: false,
          observeOptions: { role: "AXButton" },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeAfter: false,
          observeOptions: { matchMode: "exact" },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeOptions: { role: "" },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeOptions: { matchMode: "regex" },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeOptions: {
            cropRef: "e1",
            cropRect: { x: 0, y: 0, width: 10, height: 10 },
            snapshotId: "snap-1",
          },
        },
        code: "invalid_argument",
      },
      {
        params: { ...approval, windowId: 7, action: sleep, observeOptions: { cropRef: "e1" } },
        code: "invalid_argument",
      },
      {
        params: { ...approval, windowId: 7, action: sleep, observeOptions: { rootRef: "e1" } },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeOptions: { textRange: { location: 0, length: 5 } },
        },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          windowId: 7,
          action: sleep,
          observeOptions: { diffFromSnapshotId: "missing" },
        },
        code: "stale_snapshot",
      },
      {
        params: { ...approval, action: sleep, settleMs: 50 },
        code: "invalid_argument",
      },
      {
        params: {
          ...approval,
          action: { type: "clipboard_write", items: [{ text: "never" }] },
          settleMs: 50,
        },
        code: "invalid_argument",
      },
    ];
    const responses = await runStdioRpc(binary, [
      ...expectedFailures.map(({ params }) => ({ method: "act", params })),
      { method: "act", params: { ...approval, action: sleep, settleMs: 0 } },
    ]);
    assert.equal(responses.length, expectedFailures.length + 1);
    for (const [index, { code }] of expectedFailures.entries()) {
      const response = responses[index];
      assert.ok(response !== undefined, `missing response ${index}`);
      assert.equal(response.ok, false, `case ${index}`);
      const { error } = response;
      assert.ok(isObject(error));
      assert.equal(error.code, code, `case ${index}: ${JSON.stringify(error)}`);
    }
    const okSleep = responses.at(-1);
    assert.ok(okSleep !== undefined);
    assert.equal(okSleep.ok, true, JSON.stringify(okSleep));
    const { result } = okSleep;
    assert.ok(isObject(result));
    assert.equal(result.completedCount, 1);
    assert.equal(result.settle, undefined);
  },
);
