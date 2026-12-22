import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";

const cli = join(import.meta.dirname, "../macuse.mjs");
const fixture = new URL("./native-stream-fixture.mjs", import.meta.url);
const native = new URL("../../lib/native-client.mjs", import.meta.url);

// Keep every invocation, including argument failures, off the desktop and system log.
const setup = `
  import assert from 'node:assert/strict';
  import { registerHooks } from 'node:module';
  import { Writable } from 'node:stream';
  import { gates, methods, mockHelperBundle, sessions } from '${fixture.href}';
  mockHelperBundle();
  let marker;
  const backpressure = process.env.TEST_STOP === 'DRAIN';
  if (backpressure) {
    const output = process.stdout;
    Object.defineProperty(process, 'stdout', { value: new Writable({
      highWaterMark: 1,
      write(chunk, _, done) { output.write(chunk); done(); },
    }) });
  }
  function flood() {
    process.stdout.cork();
    marker();
    assert.ok(process.stdout.writableNeedDrain);
    for (let i = 0; i < 100; i++) marker();
    setImmediate(() => process.stdout.uncork());
  }
  const { NativeClient } = await import('${native.href}');
  const call = NativeClient.prototype.call;
  NativeClient.prototype.call = async function(method, params, options) {
    assert.equal(method, 'focus_next');
    assert.deepEqual(params, {promptAccessibility: false});
    assert.ok(options.signal instanceof AbortSignal);
    if (methods.length === 0) {
      await call.call(this, method, params, options);
      if (backpressure) flood();
      return { events: [{event: 'initial'}, {event: 'activated'}], ignored: 'fixture-private' };
    }
    gates.set(method, new Promise(() => {}));
    setImmediate(() => {
      if (backpressure) {
        flood();
        setImmediate(() => {
          marker();
          process.emit('SIGINT', 'SIGINT');
        });
      } else if (process.env.TEST_STOP === 'EPIPE') {
        process.stdout.emit('error', Object.assign(new Error(), {code: 'EPIPE'}));
      } else {
        process.emit(process.env.TEST_STOP, process.env.TEST_STOP);
      }
    });
    return call.call(this, method, params, options);
  };
  let stopped = false;
  export async function listenFocusActions(emit, signal) {
    assert.ok(process.env.TEST_STOP, 'unexpected live connection');
    marker = () => emit({source: 'macuse', event: 'end'});
    emit({source: 'macuse', event: 'start'});
    return async () => {
      assert.ok(signal.aborted);
      stopped = true;
    };
  }
  export async function* focusHistory(last, signal) {
    assert.equal(last, process.argv.at(-1));
    assert.ok(signal instanceof AbortSignal);
    yield {source: 'history', event: 'DoDeferredOrdering'};
  }
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('/focus-actions.mjs') || specifier.endsWith('/focus-history.mjs')) {
        return {url: import.meta.url, shortCircuit: true};
      }
      return next(specifier, context);
    }
  });
  process.on('exit', () => {
    if (process.env.TEST_STOP) {
      assert.ok(stopped);
      assert.equal(sessions.promptOnFirstUse, false);
      assert.equal(sessions.opened, 1);
      assert.equal(sessions.closed, 1);
      assert.deepEqual(methods, ['focus_next', 'focus_next', 'cancel']);
    } else {
      assert.equal(sessions.opened, 0);
    }
  });
`;

/** @param {string[]} args @param {string} [stop] */
function run(args, stop = "") {
  const preload = `data:text/javascript,${encodeURIComponent(setup)}`;
  const result = spawnSync(process.execPath, ["--import", preload, cli, ...args], {
    env: { ...process.env, TEST_STOP: stop },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

nodeTest("focus shares one prompt-free native session and tears down both sources", () => {
  for (const [stop, status] of /** @type {const} */ ([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["EPIPE", 0],
  ])) {
    const result = run(["focus"], stop);
    assert.equal(result.stderr, "");
    assert.equal(result.status, status);
    assert.equal(
      result.stdout,
      '{"source":"macuse","event":"start"}\n{"event":"initial"}\n{"event":"activated"}\n',
    );
  }
});

nodeTest("focus --last uses only WindowServer history", () => {
  for (const last of ["10m", "45", "1d", "boot"]) {
    const result = run(["focus", "--last", last]);
    assert.equal(result.stderr, "");
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '{"source":"history","event":"DoDeferredOrdering"}\n');
  }
});

nodeTest(
  "focus reports dropped markers on drain before a ready sample and during a pending poll",
  () => {
    const result = run(["focus"], "DRAIN");
    assert.equal(result.stderr, "");
    assert.equal(result.status, 130);
    const rows = result.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const row = /** @type {unknown} */ (JSON.parse(line));
        assert.ok(isObject(row));
        if (row.event === "dropped") {
          assert.ok(typeof row.at === "string" && Number.isFinite(Date.parse(row.at)));
          delete row.at;
        }
        return row;
      });
    const dropped = { source: "macuse", event: "dropped", count: 100 };
    assert.deepEqual(rows, [
      { source: "macuse", event: "start" },
      { source: "macuse", event: "end" },
      dropped,
      { event: "initial" },
      { event: "activated" },
      { source: "macuse", event: "end" },
      dropped,
      { source: "macuse", event: "end" },
    ]);
  },
);

nodeTest("focus options reject invalid input without echoing it", () => {
  for (const args of [
    ["tools", "--last", "10m"],
    ["focus", "--last"],
    ["focus", "--last", "fixture-private"],
    ["focus", "--fixture-private"],
    ["focus", "--last", "1w"],
    ["focus", "--file", "fixture-private"],
    ["focus", "fixture-private"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^macuse: /u);
    assert.doesNotMatch(result.stderr, /fixture-private/u);
  }
});
