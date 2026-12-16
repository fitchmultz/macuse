import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isObject } from "../../lib/guards.mjs";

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

/** @param {string} binary */
export async function checkStdio(binary) {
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
}
