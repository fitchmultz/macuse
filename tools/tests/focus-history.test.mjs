import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import nodeTest from "node:test";
import { historyRows } from "../../lib/focus-history.mjs";

const timestamp = "2026-03-18 10:28:32.847910-0700";
const at = "2026-03-18T17:28:32.847Z";
const policy = `cafe01[DoDeferredOrdering]: [DeferringManager] Updating policy {
    advicePolicy: .frontmost;
    frontmostProcess: 0x0-0xabca0 (Example Browser) mainConnectionID: CAFE01;
} for reason: updated frontmost process`;
const order = "cafe01[DoDeferredOrdering]: order window: 1be op: 1 relative: 0";
const grab = `001fca[StealKeyFocusReturningID]: [DeferringManager] Updating policy {
    advicePolicy: .keyThief;
    frontmostProcess: 0x0-0xbeeb1 (Example App) mainConnectionID: 0088AB;
    keyThiefConnectionID: 001FCA;
} for reason: key thief updated 001fca 0x0-0xfe100 (Example Utility)`;
const during = `cafe03[SetFrontProcessWithInfo]: [DeferringManager] Updating policy {
    advicePolicy: .keyThief;
    frontmostProcess: 0x0-0xabca0 (Example Browser) mainConnectionID: CAFE01;
    keyThiefConnectionID: 001FCA;
} for reason: updated frontmost process`;
const release = `001fca[ReleaseKeyFocusWithID]: [DeferringManager] Updating policy {
    advicePolicy: .frontmost;
    frontmostProcess: 0x0-0xabca0 (Example Browser) mainConnectionID: CAFE01;
} for reason: key thief updated 0`;

/** @param {string} eventMessage @param {string} [time] */
function focus(eventMessage, time = timestamp) {
  return JSON.stringify({
    timestamp: time,
    threadID: 12,
    subsystem: "com.apple.SkyLight.processes",
    category: "Focus",
    eventMessage,
  });
}

/** @param {string} [eventMessage] @param {number} [threadID] @param {string} [time] */
function ordered(eventMessage = order, threadID = 12, time = "2026-03-18 10:28:32.847259-0700") {
  return JSON.stringify({
    timestamp: time,
    threadID,
    subsystem: "com.apple.SkyLight",
    category: "packages",
    eventMessage,
  });
}

const browser = { app: "Example Browser" };
const utility = { app: "Example Utility" };
const change = { at, source: "history", event: "DoDeferredOrdering", frontmost: browser };

/** @param {string[]} lines */
async function collect(lines) {
  const rows = [];
  for await (const row of historyRows(lines)) {
    rows.push(row);
  }
  return rows;
}

nodeTest(
  "history reports only observed ordering and skips repeated frontmost policy updates",
  async () => {
    const lines = [ordered(), focus(policy), focus(policy, "2026-03-18 10:28:33.000000-0700")];
    assert.deepEqual(await collect(lines), [{ ...change, orderedWindowId: 0x1be }]);
  },
);

nodeTest(
  "history does not infer an ordered window across gaps or from subsequent orders",
  async () => {
    for (const lines of [
      [ordered(), "not JSON", focus(policy)],
      [ordered(order, 13), focus(policy)],
      [ordered(order.replace("cafe01", "cafe02")), focus(policy)],
      [ordered(order.replace("op: 1", "op: 0")), focus(policy)],
      [ordered(order.replace("DoDeferredOrdering", "SetFrontProcessWithInfo")), focus(policy)],
      [ordered(order, 12, "2026-03-18 10:28:31.847259-0700"), focus(policy)],
      [focus(policy), ordered()],
    ]) {
      assert.deepEqual(await collect(lines), [change]);
    }
  },
);

nodeTest(
  "temporary handoffs and returns are visible even when the frontmost app never changes",
  async () => {
    const sameAppGrab = grab.replace("beeb1", "abca0").replace("Example App", "Example Browser");
    const rows = await collect([focus(policy), focus(sameAppGrab), focus(release)]);
    assert.deepEqual(rows, [
      change,
      { ...change, event: "StealKeyFocusReturningID", keyboardRecipient: utility },
      { ...change, event: "ReleaseKeyFocusWithID", keyboardRecipient: browser },
    ]);
  },
);

nodeTest(
  "a temporary recipient survives a frontmost change until the explicit return",
  async () => {
    const lines = [
      focus(grab),
      focus(during, "2026-03-18 10:28:33.000000-0700"),
      focus(release, "2026-03-18 10:28:34.000000-0700"),
    ];
    assert.deepEqual(await collect(lines), [
      {
        at,
        source: "history",
        event: "StealKeyFocusReturningID",
        frontmost: { app: "Example App" },
        keyboardRecipient: utility,
      },
      {
        ...change,
        event: "SetFrontProcessWithInfo",
        at: "2026-03-18T17:28:33.000Z",
        keyboardRecipient: utility,
      },
      {
        ...change,
        event: "ReleaseKeyFocusWithID",
        at: "2026-03-18T17:28:34.000Z",
        keyboardRecipient: browser,
      },
    ]);
  },
);

nodeTest(
  "deferringPolicyEvaluationSuppression records preserve deduplication and held grabs",
  async () => {
    const suppression = `cafe02[SetFrontProcessWithInfo]: [DeferringManager] Updating policy {
    advicePolicy: .frontmost;
    frontmostProcess: 0x0-0x46046 (DockDoor) mainConnectionID: B3103;
} for reason: deferringPolicyEvaluationSuppression`;
    assert.deepEqual(
      await collect([
        focus(policy),
        focus(suppression, "2026-03-18 10:28:32.900000-0700"),
        focus(policy, "2026-03-18 10:28:33.000000-0700"),
      ]),
      [change],
    );
    const rows = await collect([
      focus(grab),
      focus(suppression, "2026-03-18 10:28:32.900000-0700"),
      focus(during, "2026-03-18 10:28:33.000000-0700"),
      focus(release, "2026-03-18 10:28:34.000000-0700"),
    ]);
    assert.deepEqual(rows, [
      {
        at,
        source: "history",
        event: "StealKeyFocusReturningID",
        frontmost: { app: "Example App" },
        keyboardRecipient: utility,
      },
      {
        ...change,
        event: "SetFrontProcessWithInfo",
        at: "2026-03-18T17:28:33.000Z",
        keyboardRecipient: utility,
      },
      {
        ...change,
        event: "ReleaseKeyFocusWithID",
        at: "2026-03-18T17:28:34.000Z",
        keyboardRecipient: browser,
      },
    ]);
  },
);

nodeTest("unobserved, released or mismatched grabs never supply a recipient", async () => {
  for (const lines of [
    [focus(during)],
    [focus(grab), focus(during.replace("001FCA", "001FCB"))],
    [focus(grab), focus(release), focus(during.replace("abca0", "abca1"))],
    [focus(grab.replace("001FCA", "001FCB")), focus(during)],
  ]) {
    const rows = await collect(lines);
    assert.deepEqual(rows.at(-1), { ...change, event: "SetFrontProcessWithInfo" });
  }
});

nodeTest(
  "history filters unrelated or redacted records and never copies arbitrary event text",
  async () => {
    const lines = [
      "malformed",
      "{}",
      focus(policy, "invalid time"),
      focus(policy).replace("SkyLight.processes", "other"),
      focus(policy).replace("Focus", "other"),
      focus(policy.replace("Example Browser", "<private>")),
      focus(policy.replace("Example Browser", "https://example.invalid/")),
      focus(policy.replace("updated frontmost process", "unrelated update")),
      focus(policy.replace("DoDeferredOrdering", "Arbitrary value")),
    ];
    assert.deepEqual(await collect(lines), [{ ...change, event: "unclassified" }]);
  },
);

/** @param {string} scenario */
function runHistoryWithChild(scenario) {
  const focusHistoryUrl = new URL("../../lib/focus-history.mjs", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    import { EventEmitter } from "node:events";
    import { PassThrough } from "node:stream";
    const childState = { killed: [], closed: false };
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 12345,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      finish(exitCode, signalCode) {
        this.exitCode = exitCode;
        this.signalCode = signalCode;
        childState.closed = true;
        this.stdout.end();
        this.stderr.end();
        this.emit("close", exitCode, signalCode);
      },
      kill(sig = "SIGTERM") {
        childState.killed.push(sig);
        if (sig === "SIGKILL") {
          queueMicrotask(() => this.finish(null, "SIGKILL"));
        }
        return true;
      },
    });
    const fakeModuleUrl = "data:text/javascript," + encodeURIComponent(\`
      export function spawn() { return globalThis.__macuseFakeChild; }
    \`);
    globalThis.__macuseFakeChild = fakeChild;
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "node:child_process") {
          return { url: fakeModuleUrl, shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
    const { focusHistory } = await import(${JSON.stringify(focusHistoryUrl)});
    const controller = new AbortController();
    const gen = focusHistory("1m", controller.signal);
    ${scenario}
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 8000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr !== "" ? result.stderr : result.stdout);
}

nodeTest("focusHistory reaps a SIGTERM-ignoring child when the caller stops reading", () => {
  runHistoryWithChild(`
    fakeChild.stdout.write(JSON.stringify({
      timestamp: "2026-03-18 10:28:32.847910-0700",
      threadID: 12,
      subsystem: "com.apple.SkyLight.processes",
      category: "Focus",
      eventMessage: ${JSON.stringify(policy)},
    }) + "\\n");
    const first = await gen.next();
    assert.equal(first.done, false);
    // An error while pid is defined must not prematurely settle reaping before close.
    fakeChild.emit("error", new Error("transient"));
    await gen.return(undefined);
    assert.equal(childState.closed, true, "child must be reaped before generator settles");
    assert.deepEqual(childState.killed, ["SIGTERM", "SIGKILL"]);
  `);
});

nodeTest("focusHistory aborts and reaps even after stdout reached EOF", () => {
  runHistoryWithChild(`
    const pending = gen.next();
    fakeChild.stdout.end();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fakeChild.stdout.readableEnded, true);
    assert.deepEqual(childState.killed, []);
    const reason = new Error("aborted after EOF");
    controller.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(childState.closed, true);
    assert.deepEqual(childState.killed, ["SIGTERM", "SIGKILL"]);
  `);
});

nodeTest("focusHistory waits for the final close status despite transient child errors", () => {
  runHistoryWithChild(`
    const pending = gen.next();
    fakeChild.stdout.end();
    fakeChild.emit("error", new Error("transient"));
    await new Promise((resolve) => setImmediate(resolve));
    fakeChild.finish(0, null);
    assert.deepEqual(await pending, { done: true, value: undefined });
    assert.deepEqual(childState.killed, []);
  `);
});

nodeTest(
  "focusHistory reports stderr, spawn errors, and the close exit status or signal",
  async (t) => {
    const cases = [
      {
        name: "stderr",
        setup: 'fakeChild.stderr.write("log: failed to access WindowServer: permission denied");',
        close: [2, null],
        detail: "log: failed to access WindowServer: permission denied",
      },
      {
        name: "spawn error without stderr",
        setup:
          'fakeChild.pid = undefined; fakeChild.emit("error", new Error("spawn /usr/bin/log ENOENT"));',
        close: [-2, null],
        detail: "spawn /usr/bin/log ENOENT (exit status -2)",
      },
      {
        name: "exit status without stderr",
        setup: "",
        close: [2, null],
        detail: "exit status 2",
      },
      {
        name: "signal without stderr",
        setup: "",
        close: [null, "SIGTERM"],
        detail: "terminated by SIGTERM",
      },
    ];
    for (const { name, setup, close, detail } of cases) {
      await t.test(name, () =>
        runHistoryWithChild(`
    const pending = gen.next();
    fakeChild.stdout.end();
    ${setup}
    await new Promise((resolve) => setImmediate(resolve));
    fakeChild.finish(...${JSON.stringify(close)});
    await assert.rejects(pending, { message: ${JSON.stringify(`Unable to read WindowServer focus history: ${detail}`)} });
    assert.deepEqual(childState.killed, []);
    `),
      );
    }
  },
);
