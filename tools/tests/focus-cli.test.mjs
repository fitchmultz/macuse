import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";

const cli = join(import.meta.dirname, "../macuse.mjs");
const doctorCli = join(import.meta.dirname, "../macuse-doctor.mjs");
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
    if (process.env.TEST_STREAM_ERROR) {
      throw new Error('Accessibility permission denied for Macuse Helper');
    }
    assert.ok(process.env.TEST_STOP, 'unexpected live connection');
    marker = () => emit({source: 'macuse', event: 'end'});
    emit({source: 'macuse', event: 'start'});
    return async () => {
      assert.ok(signal.aborted);
      stopped = true;
    };
  }
  export async function* focusHistory(last, signal) {
    if (process.env.TEST_HISTORY_ERROR) {
      throw new Error('log: WindowServer history unavailable');
    }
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

/** @param {string[]} args @param {string} [stop] @param {Record<string, string>} [env] */
function run(args, stop = "", env = {}) {
  const preload = `data:text/javascript,${encodeURIComponent(setup)}`;
  const result = spawnSync(process.execPath, ["--import", preload, cli, ...args], {
    env: { ...process.env, TEST_STOP: stop, ...env },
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
  for (const last of ["10m", "45", "1d", "01s", "05m", "boot"]) {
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
        if (row["event"] === "dropped") {
          assert.ok(typeof row["at"] === "string" && Number.isFinite(Date.parse(row["at"])));
          delete row["at"];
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
    ["-h", "focus", "--fixture-private"],
    ["focus", "--last", "1w"],
    ["focus", "--last", "0"],
    ["focus", "--last", "0s"],
    ["focus", "--last", "0m"],
    ["focus", "--last", "00m"],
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

nodeTest("focus preserves underlying actionable errors", () => {
  const history = run(["focus", "--last", "1m"], "", { TEST_HISTORY_ERROR: "1" });
  assert.equal(history.status, 1);
  assert.equal(history.stdout, "");
  assert.equal(history.stderr, "macuse: log: WindowServer history unavailable\n");

  const streaming = run(["focus"], "", { TEST_STREAM_ERROR: "1" });
  assert.equal(streaming.status, 1);
  assert.equal(streaming.stdout, "");
  assert.equal(
    streaming.stderr,
    "macuse: Unable to stream focus events: Accessibility permission denied for Macuse Helper\n",
  );
});

nodeTest("session reports malformed lines in the tool-result shape and defaults input", () => {
  const result = spawnSync(process.execPath, [cli, "session"], {
    encoding: "utf8",
    input: ["not json", '{"tool":"macuse_act"}', '{"tool":"macuse_act","input":{}}', ""].join("\n"),
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  const lines = result.stdout
    .trim()
    .split("\n")
    .map((line) => {
      const value = /** @type {unknown} */ (JSON.parse(line));
      assert.ok(isObject(value));
      return value;
    });
  assert.equal(lines.length, 3);
  const [malformed, omitted, explicit] = lines;
  assert.ok(malformed && omitted && explicit);
  assert.deepEqual(Object.keys(malformed).sort(), Object.keys(omitted).sort());
  assert.ok(isObject(malformed["details"]) && isObject(malformed["details"]["macuse"]));
  assert.ok(isObject(malformed["structuredContent"]));
  assert.ok(isObject(omitted["structuredContent"]) && isObject(explicit["structuredContent"]));
  assert.equal(malformed["isError"], true);
  assert.equal(malformed["details"]["macuse"]["tool"], "session");
  assert.equal(malformed["details"]["macuse"]["outcome"], "not_dispatched");
  assert.equal(malformed["structuredContent"]["tool"], "session");
  assert.equal(malformed["structuredContent"]["outcome"], "not_dispatched");
  assert.ok(isObject(malformed["structuredContent"]["error"]));
  assert.match(
    String(malformed["structuredContent"]["error"]["message"]),
    /Expected a valid JSON object/u,
  );
  assert.deepEqual(
    Object.keys(malformed["structuredContent"]).sort(),
    Object.keys(omitted["structuredContent"]).sort(),
  );
  assert.equal(omitted["structuredContent"]["tool"], "macuse_act");
  assert.ok(isObject(omitted["structuredContent"]["error"]));
  assert.match(
    String(omitted["structuredContent"]["error"]["message"]),
    /macuse_act requires exactly one of action or actions/u,
  );
  assert.deepEqual(explicit["structuredContent"]["error"], omitted["structuredContent"]["error"]);
});

/**
 * @param {string} mode
 * @param {string[]} args
 * @param {{ method: string, value: unknown }} [reply]
 */
function runDoctor(mode, args, reply) {
  const source = `
    const mode = process.env.DOCTOR_CASE;
    const reply = ${JSON.stringify(reply ?? null)};
    export class NativeClient {
      async call(method) {
        if (reply?.method === method) return reply.value;
        if (method === "ping") return mode.startsWith("launch-failed")
          ? Promise.reject(new Error("helper launch failed"))
          : { pong: true, pid: 42, version: "1.0.0" };
        if (method === "permissions") return mode === "denied"
          ? { accessibility: false, screenCapture: false, automation: [] }
          : { accessibility: true, screenCapture: false, automation: [
            { bundleId: "granted", pid: 1, status: "granted" },
            { bundleId: "prompt", pid: 2, status: "not_determined", hint: "Enable" },
            { bundleId: "denied", pid: 3, status: "denied", hint: "Enable" },
            { bundleId: "unavailable", pid: 4, status: "unavailable" },
            { bundleId: null, pid: 5, status: "granted" },
          ] };
        if (method === "list") return { displays: [], windows: [], unavailable: [{ app: "Hidden" }] };
        throw new Error(method);
      }
      status() {
        return mode === "launch-failed"
          ? {}
          : { bundlePath: "/tmp/x.app", signingMode: "release", transport: "stdio" };
      }
      async stop() {}
    }
  `;
  const preload = `data:text/javascript,${encodeURIComponent(`
    import assert from "node:assert/strict";
    import cp from "node:child_process";
    import { registerHooks, syncBuiltinESMExports } from "node:module";
    Object.defineProperty(process, "platform", { value: "darwin" });
    Object.defineProperty(process, "arch", { value: process.env.DOCTOR_CASE === "wrong-arch" ? "x64" : "arm64" });
    cp.spawnSync = (exe, args) => {
      assert.equal(exe, "/usr/bin/codesign");
      assert.deepEqual(args, ["--verify", "--strict", "/tmp/x.app"]);
      return { status: 0, signal: null, stdout: "", stderr: "" };
    };
    syncBuiltinESMExports();
    const source = ${JSON.stringify(source)};
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.endsWith("/native-client.mjs")) {
          return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
  `)}`;
  const result = spawnSync(process.execPath, ["--import", preload, doctorCli, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      DOCTOR_CASE: mode,
      MACUSE_HELPER_SIGN_IDENTITY: "-",
    },
    timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

/** @param {string} output */
function doctorChecks(output) {
  const report = /** @type {unknown} */ (JSON.parse(output));
  assert.ok(isObject(report) && Array.isArray(report["checks"]));
  return report["checks"].map((entry) => {
    assert.ok(isObject(entry));
    return entry;
  });
}

/** @param {Record<string, unknown>[]} checks @param {string} name */
function doctorCheck(checks, name) {
  const found = checks.find((entry) => entry["name"] === name);
  assert.ok(found, `Missing doctor check ${name}`);
  return found;
}

/** @param {Record<string, unknown>[]} checks @param {string} name */
function doctorStatus(checks, name) {
  return doctorCheck(checks, name)["status"];
}

nodeTest("macuse-doctor reports automation, permission, discovery and launch checks", () => {
  const normal = doctorChecks(runDoctor("normal", ["--json"]).stdout);
  assert.ok(!normal.some(({ name }) => String(name).includes("Swift compiler")));
  assert.equal(doctorStatus(normal, "Accessibility permission"), "pass");
  const screen = doctorCheck(normal, "Screen Recording permission");
  assert.equal(screen["status"], "fail");
  assert.match(
    String(screen["summary"]),
    /System Settings > Privacy & Security > Screen & System Audio Recording.*macuse-doctor --prompt/u,
  );
  assert.equal(doctorStatus(normal, "Browser Automation (granted, PID 1)"), "pass");
  assert.equal(doctorStatus(normal, "Browser Automation (prompt, PID 2)"), "skip");
  assert.equal(doctorStatus(normal, "Browser Automation (denied, PID 3)"), "fail");
  assert.equal(doctorStatus(normal, "Browser Automation (unavailable, PID 4)"), "fail");
  assert.equal(doctorStatus(normal, "Browser Automation (null, PID 5)"), "pass");
  assert.equal(doctorStatus(normal, "Display discovery"), "fail");
  const windows = doctorCheck(normal, "Window discovery");
  assert.equal(windows["status"], "fail");
  assert.equal(windows["summary"], "No accessible windows found; 1 app could not be inspected.");

  const prompted = doctorChecks(runDoctor("normal", ["--json", "--prompt"]).stdout);
  assert.equal(doctorStatus(prompted, "Browser Automation (prompt, PID 2)"), "fail");

  const denied = doctorChecks(runDoctor("denied", ["--json"]).stdout);
  const deniedAccessibility = doctorCheck(denied, "Accessibility permission");
  assert.equal(deniedAccessibility["status"], "fail");
  assert.equal(
    deniedAccessibility["summary"],
    "Not granted. Enable Macuse Helper in System Settings > Privacy & Security > Accessibility, or run macuse-doctor --prompt.",
  );
  assert.equal(doctorStatus(denied, "Browser Automation"), "skip");
  assert.equal(doctorStatus(denied, "Window discovery"), "skip");

  const failed = runDoctor("launch-failed", ["--json"]);
  assert.equal(failed.status, 1);
  const failedChecks = doctorChecks(failed.stdout);
  assert.equal(doctorStatus(failedChecks, "MacuseHelper.app installation"), "skip");
  assert.equal(doctorStatus(failedChecks, "Helper code signing"), "skip");
  assert.match(
    String(doctorCheck(failedChecks, "Helper code signing")["summary"]),
    /because the helper ping failed/u,
  );
  assert.equal(
    doctorCheck(failedChecks, "Helper launch and ping")["summary"],
    "helper launch failed",
  );

  const stopped = runDoctor("launch-failed-with-bundle", ["--json"]);
  assert.equal(stopped.status, 1);
  const stoppedChecks = doctorChecks(stopped.stdout);
  assert.equal(doctorStatus(stoppedChecks, "MacuseHelper.app installation"), "pass");
  assert.equal(doctorStatus(stoppedChecks, "Helper code signing"), "pass");
  assert.equal(doctorStatus(stoppedChecks, "Helper launch and ping"), "fail");
  assert.ok(!stoppedChecks.some(({ name }) => name === "Accessibility permission"));

  const wrongArch = doctorChecks(runDoctor("wrong-arch", ["--json"]).stdout);
  assert.deepEqual(
    wrongArch.map(({ name, status }) => [name, status]),
    [
      ["macOS platform", "pass"],
      ["Apple silicon", "fail"],
    ],
  );
});

nodeTest("macuse-doctor reports malformed helper replies as failures", () => {
  const ping = { pong: true, pid: 42, version: "1.0.0" };
  for (const value of [
    { ...ping, pid: 0 },
    { ...ping, pid: -1 },
    { ...ping, pid: 1.5 },
    { ...ping, pid: Number.MAX_SAFE_INTEGER + 1 },
    { ...ping, version: "" },
  ]) {
    const result = runDoctor("normal", ["--json"], { method: "ping", value });
    assert.equal(result.status, 1);
    const checks = doctorChecks(result.stdout);
    assert.equal(doctorStatus(checks, "Helper launch and ping"), "fail");
    assert.match(
      String(doctorCheck(checks, "Helper launch and ping")["summary"]),
      /invalid ping reply/u,
    );
  }

  for (const entry of [
    null,
    { pid: 42, status: "granted" },
    { bundleId: "browser", status: "granted" },
    { bundleId: "browser", pid: 42, status: true },
  ]) {
    const result = runDoctor("normal", ["--json"], {
      method: "permissions",
      value: { accessibility: true, screenCapture: true, automation: [entry] },
    });
    assert.equal(result.status, 1);
    const checks = doctorChecks(result.stdout);
    assert.equal(doctorStatus(checks, "Accessibility permission"), "pass");
    assert.equal(doctorStatus(checks, "Browser Automation"), "fail");
    assert.match(
      String(doctorCheck(checks, "Browser Automation")["summary"]),
      /invalid Automation/u,
    );
  }

  const result = runDoctor("normal", ["--json"], {
    method: "list",
    value: { displays: null, windows: [] },
  });
  assert.equal(result.status, 1);
  const discovery = doctorCheck(doctorChecks(result.stdout), "Display and window discovery");
  assert.equal(discovery["status"], "fail");
  assert.match(String(discovery["summary"]), /"displays"/u);
});

nodeTest("macuse-doctor preserves display results when window discovery is malformed", () => {
  for (const [field, invalid, displays, summary] of /** @type {const} */ ([
    ["windows", undefined, [{}], "1 display."],
    ["windows", {}, [], "0 displays."],
    ["unavailable", null, [{}], "1 display."],
  ])) {
    const result = runDoctor("normal", ["--json"], {
      method: "list",
      value: { displays, windows: [], [field]: invalid },
    });
    assert.equal(result.status, 1);
    const checks = doctorChecks(result.stdout);
    assert.deepEqual(doctorCheck(checks, "Display discovery"), {
      name: "Display discovery",
      status: displays.length === 0 ? "fail" : "pass",
      summary,
    });
    const windows = doctorCheck(checks, "Window discovery");
    assert.equal(windows["status"], "fail");
    assert.match(String(windows["summary"]), new RegExp(`"${field}"`, "u"));
  }
});

nodeTest("macuse-doctor --out writes both reports even when some checks fail", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "macuse-doctor-report-"));
  const out = join(temp.path, "report");
  const result = runDoctor("normal", ["--json", "--out", out]);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "");
  assert.deepEqual(readdirSync(out).sort(), ["doctor.json", "doctor.md"]);
  assert.equal(readFileSync(join(out, "doctor.json"), "utf8"), result.stdout);
  const markdown = readFileSync(join(out, "doctor.md"), "utf8");
  assert.match(markdown, /^# macuse doctor\n\nAttention required\./u);
  assert.match(markdown, /\| fail \| Screen Recording permission \|/u);
  assert.match(
    markdown,
    /\| pass \| Helper code signing \| Valid Developer ID release signature\. \|/u,
  );
});
