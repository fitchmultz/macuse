import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
const doctorCli = join(import.meta.dirname, "../macuse-doctor.mjs");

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
    cp.spawnSync = (exe) => {
      assert.equal(exe, "/usr/bin/codesign");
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
  assert.equal(readFileSync(join(out, "doctor.json"), "utf8"), result.stdout);
  const markdown = readFileSync(join(out, "doctor.md"), "utf8");
  assert.match(markdown, /\| fail \| Screen Recording permission \|/u);
  assert.match(
    markdown,
    /\| pass \| Helper code signing \| Valid Developer ID release signature\. \|/u,
  );
});
