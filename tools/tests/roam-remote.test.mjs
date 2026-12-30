import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { isObject } from "../../lib/guards.mjs";
import { probeHost } from "../../roam/execution-host.ts";
import { RemoteMacuseSession } from "../../roam/remote-session.ts";

nodeTest("inconclusive uname preserves only a previously verified environment ID", async () => {
  const machine = ids.thing("mac", Machine);
  const location = { machine, folder: ids.folder("/workspace") };
  /** @type {string | undefined} */
  let uname = "Darwin arm64\n";
  const env = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
    id: "ssh:mac",
    /** @type {import("@earendil-works/pi-roam/v1/worker").ExecutionEnv["exec"]} */
    async exec(command, options, ctx) {
      assert.deepEqual(command, ["/usr/bin/uname", "-sm"]);
      assert.ok((options?.timeout ?? 0) >= 20, "cold SSH needs time to start pi-env");
      if (uname === undefined) {
        return { ok: false, error: new ExecutionError("timeout", "timed out") };
      }
      options?.onOutput?.(uname, ctx, { stream: "stdout" });
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  const open = { env: async () => env };
  const probe = (/** @type {string | undefined} */ previousId) =>
    probeHost(open, location, previousId, BACKGROUND_CONTEXT);
  const verified = await probe(undefined);
  assert.deepEqual(verified, { id: "ssh:mac", retry: false });
  uname = undefined;
  assert.deepEqual(await probe(verified.id), { id: "ssh:mac", retry: true });
  env.id = "ssh:replacement";
  assert.deepEqual(await probe(verified.id), { id: undefined, retry: true });
  env.id = "ssh:mac";
  assert.deepEqual(await probe(undefined), { id: undefined, retry: true });
  uname = "Darwin x86_64\n";
  assert.deepEqual(await probe(verified.id), { id: undefined, retry: false });
});

nodeTest("aborting one of two cold calls does not stop the remote bridge", async (t) => {
  const starting = Promise.withResolvers();
  const allowStart = Promise.withResolvers();
  /** @type {PromiseWithResolvers<number>} */
  const exited = Promise.withResolvers();
  let launches = 0;
  let closes = 0;
  let calls = 0;
  const remote = new RemoteMacuseSession(async (handlers, ctx) => {
    launches += 1;
    starting.resolve(undefined);
    await allowStart.promise;
    ctx.abortSignal?.throwIfAborted();
    handlers.onStdout(Buffer.from('{"jsonrpc":"2.0","method":"ready"}\n'));
    const close = () => {
      closes += 1;
      exited.resolve(0);
    };
    return {
      exited: exited.promise,
      closeStdin: close,
      close,
      write(data) {
        calls += 1;
        const request = /** @type {unknown} */ (JSON.parse(Buffer.from(data).toString()));
        assert.ok(isObject(request));
        const result = {
          content: [{ type: "text", text: "remote" }],
          isError: false,
          details: { macuse: {} },
          structuredContent: {
            tool: "macuse_list",
            isError: false,
            error: null,
            dispatched: true,
            outcome: null,
            steps: [],
            completedCount: null,
            totalCount: null,
            savedImage: null,
          },
        };
        handlers.onStdout(
          Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: request["id"], result })}\n`),
        );
      },
    };
  });
  t.after(async () => {
    allowStart.resolve(undefined);
    await remote.stop();
  });
  const abort = new AbortController();
  const first = remote.callTool("macuse_list", {}, { signal: abort.signal });
  await starting.promise;
  const second = remote.callTool("macuse_list", {});
  abort.abort();
  assert.equal((await first).structuredContent.outcome, "not_dispatched");
  allowStart.resolve(undefined);
  assert.equal((await second).isError, false);
  assert.equal(calls, 1);
  assert.equal(launches, 1);
  assert.equal(closes, 0);
  await remote.stop();
  assert.equal(closes, 1);
});

nodeTest(
  "cold launch cancellation and timeout finish before SSH returns and reap late processes",
  async (t) => {
    for (const [reason, message] of Object.entries({
      "caller aborts": "Cancelled before dispatch.",
      "startup times out": "SSH startup timed out",
      "session stops": "Macuse session is stopped.",
    })) {
      await t.test(reason, async (subtest) => {
        /** @type {PromiseWithResolvers<AbortSignal | undefined>} */
        const starting = Promise.withResolvers();
        const release = Promise.withResolvers();
        /** @type {PromiseWithResolvers<number>} */
        const exited = Promise.withResolvers();
        let stops = 0;
        const remote = new RemoteMacuseSession(async (_, ctx) => {
          starting.resolve(ctx.abortSignal);
          await release.promise;
          const close = () => {
            stops += 1;
            exited.resolve(0);
          };
          return {
            exited: exited.promise,
            closeStdin: close,
            close,
            write: () => assert.fail("must not dispatch a cancelled call"),
          };
        });
        const caller = new AbortController();
        const timeout = new AbortController();
        subtest.mock.method(AbortSignal, "timeout", () => timeout.signal);
        let returned = false;
        const call = remote
          .callTool("macuse_list", {}, { signal: caller.signal })
          .then((result) => {
            returned = true;
            return result;
          });
        const launchSignal = await starting.promise;
        assert.ok(launchSignal);
        const cancelled = once(launchSignal, "abort");
        const stopping = reason === "session stops" ? remote.stop() : undefined;
        try {
          if (reason === "caller aborts") {
            caller.abort();
          } else if (reason === "startup times out") {
            timeout.abort(new DOMException("SSH startup timed out", "TimeoutError"));
          }
          await cancelled;
          await nextTick();
          assert.equal(returned, true, "the caller must finish before uncooperative SSH startup");
          const result = await call;
          assert.equal(result.structuredContent.outcome, "not_dispatched");
          assert.equal(result.structuredContent.error?.message, message);
          await (stopping ?? remote.stop());
          assert.equal(stops, 0, "there is no process to stop yet");
        } finally {
          release.resolve(undefined);
          await remote.stop();
        }
        await exited.promise;
        assert.equal(stops, 1);
      });
    }
  },
);

nodeTest("a live bridge reports the SSH disconnect and its stderr", async (t) => {
  /** @type {PromiseWithResolvers<number>} */
  const exited = Promise.withResolvers();
  const remote = new RemoteMacuseSession(
    async (handlers) => {
      handlers.onStdout(Buffer.from('{"jsonrpc":"2.0","method":"ready"}\n'));
      return {
        exited: exited.promise,
        closeStdin: () => undefined,
        close: () => undefined,
        write() {
          handlers.onStderr?.(Buffer.from("Connection closed by remote host\n"));
          exited.reject(new Error("pi-env transport disconnected"));
        },
      };
    },
    () => {
      throw new Error("disconnect notification failed");
    },
  );
  t.after(() => remote.stop());
  await assert.rejects(remote.callTool("macuse_list", {}), {
    message: "pi-env transport disconnected: Connection closed by remote host",
  });
});

nodeTest("a failed cold launch is not dispatched and the next call reconnects", async (t) => {
  let launches = 0;
  let disconnects = 0;
  /** @type {PromiseWithResolvers<number>} */
  const exited = Promise.withResolvers();
  const remote = new RemoteMacuseSession(
    async (handlers) => {
      if (++launches === 1) {
        throw new Error("SSH unavailable");
      }
      handlers.onStdout(Buffer.from('{"jsonrpc":"2.0","method":"ready"}\n'));
      return {
        exited: exited.promise,
        closeStdin: () => exited.resolve(0),
        close: () => exited.resolve(0),
        write(data) {
          const frame = /** @type {unknown} */ (JSON.parse(Buffer.from(data).toString()));
          assert.ok(isObject(frame));
          handlers.onStdout(
            Buffer.from(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: frame["id"],
                result: {
                  content: [{ type: "text", text: "reconnected" }],
                  isError: false,
                  details: { macuse: {} },
                  structuredContent: {
                    tool: "macuse_list",
                    isError: false,
                    error: null,
                    dispatched: true,
                    outcome: null,
                    steps: [],
                    completedCount: null,
                    totalCount: null,
                    savedImage: null,
                  },
                },
              })}\n`,
            ),
          );
        },
      };
    },
    () => {
      disconnects += 1;
      throw new Error("disconnect hook failed");
    },
  );
  t.after(() => remote.stop());
  const input = {
    windowId: 42,
    actions: [
      { type: "read_value", ref: "a1" },
      { type: "read_text", ref: "a2" },
    ],
  };
  const failed = await remote.callTool("macuse_act", input);
  assert.deepEqual(failed.structuredContent.error, { message: "SSH unavailable" });
  assert.equal(failed.structuredContent.outcome, "not_dispatched");
  assert.equal(failed.structuredContent.completedCount, 0);
  assert.equal(failed.structuredContent.totalCount, 2);
  assert.equal(disconnects, 1);

  const abort = AbortSignal.abort();
  const cancelled = await remote.callTool("macuse_act", input, { signal: abort });
  assert.deepEqual(cancelled.structuredContent.error, { message: "Cancelled before dispatch." });
  assert.equal(cancelled.structuredContent.completedCount, 0);
  assert.equal(cancelled.structuredContent.totalCount, 2);
  const single = await remote.callTool(
    "macuse_act",
    { windowId: 42, action: { type: "read_value", ref: "a1" } },
    { signal: abort },
  );
  assert.equal(single.structuredContent.completedCount, 0);
  assert.equal(single.structuredContent.totalCount, 1);
  assert.equal(launches, 1);
  const listed = await remote.callTool("macuse_list", {});
  assert.deepEqual(listed.content, [{ type: "text", text: "reconnected" }]);
  assert.equal(launches, 2);

  await remote.stop();
  const stopped = await remote.callTool("macuse_act", input, { signal: abort });
  assert.deepEqual(stopped.structuredContent.error, { message: "Macuse session is stopped." });
  assert.equal(stopped.structuredContent.completedCount, 0);
  assert.equal(stopped.structuredContent.totalCount, 2);
  assert.equal(launches, 2);
  assert.equal(disconnects, 1);
});

/** @param {import("node:test").TestContext} t @param {string} module */
async function bridgeFixture(t, module) {
  const agentDir = await mkdtemp(join(tmpdir(), "macuse-roam-bridge-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const installed = join(agentDir, "git", "github.com", "fitchmultz", "macuse", "lib");
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, "macuse-session.mjs"), module);
  const source = await readFile(new URL("../../roam/remote-bridge.mjs", import.meta.url), "utf8");
  return { agentDir, source };
}

nodeTest(
  "the bridge isolates framing, reused IDs, overlapping prompts, and pipe errors",
  { skip: process.platform !== "darwin" || process.arch !== "arm64" },
  async (t) => {
    const { agentDir, source } = await bridgeFixture(
      t,
      `export class MacuseSession {
  async callTool(tool, input, { requestCode, signal }) {
    if (tool === "hold") {
      await new Promise(resolve => {
        this.release = resolve;
        process.stderr.write("held\\n");
        signal.addEventListener("abort", () => process.stderr.write("cancelled\\n"), { once: true });
      });
      return "old";
    }
    if (tool === "release") this.release();
    if (tool === "duplicateCode") {
      const first = requestCode("first.test", signal);
      const duplicate = requestCode("duplicate.test", signal).then(
        () => "accepted duplicate", error => error.code,
      );
      return [await first, await duplicate];
    }
    if (tool === "prompt") return await requestCode("reuse.test", signal);
    if (tool === "large") return "x".repeat(input ?? 256 * 1024);
    if (tool === "mark") { process.stderr.write("marked\\n"); return "ok"; }
    if (tool === "breakInput") process.stdin.destroy(new Error("input failed"));
    return input;
  }
  async stop() { process.stderr.write("stopped\\n"); }
}`,
    );

    /** @param {import("node:test").TestContext} subtest @param {string} [script] */
    async function launch(subtest, script = source) {
      const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
        stdio: ["pipe", "pipe", "pipe"],
      });
      subtest.after(() => {
        child.kill();
      });
      const stdout = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const stderr = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
      const exited = once(child, "close");
      /** @returns {Promise<unknown>} */
      const read = async () => {
        const line = await stdout.next();
        assert.equal(line.done, false, "bridge stdout closed before a reply");
        return JSON.parse(line.value);
      };
      /** @param {Record<string, unknown>} frame */
      const send = (frame) =>
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
      /** @param {number} id @param {string} tool @param {unknown} [input] */
      const call = (id, tool, input) =>
        send({ id, method: "call", params: { tool, input, privateCode: true } });
      assert.deepEqual(await read(), { jsonrpc: "2.0", method: "ready" });
      return { child, stdout, stderr, read, send, call, exited };
    }

    await t.test(
      "malformed or blank lines do not interrupt an active call",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.child.stdin.write("\n \t\r\n{broken\n");
        bridge.call(2, "release", "next");
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 2, result: "next" });
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 1, result: "old" });
        bridge.child.stdin.end();
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "logs a duplicate active ID and sends only the original reply for that ID",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.call(1, "echo", "duplicate");
        bridge.call(2, "release", "released");
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 2, result: "released" });
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 1, result: "old" });
        assert.match(String((await bridge.stderr.next()).value), /duplicate/iu);
        bridge.child.stdin.end();
        assert.equal((await bridge.stdout.next()).done, true);
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "reuses a cancelled ID while the original promise is still pending",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.send({ method: "cancel", params: { id: 1 } });
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        bridge.call(1, "prompt");
        assert.deepEqual(await bridge.read(), {
          jsonrpc: "2.0",
          method: "code/request",
          params: { id: 1, host: "reuse.test" },
        });
        bridge.call(2, "release", "released");
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 2, result: "released" });
        bridge.send({ method: "code/answer", params: { id: 1, value: "42" } });
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 1, result: "42" });
        bridge.child.stdin.end();
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "a second private-code request does not strand the first",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.call(1, "duplicateCode");
        assert.deepEqual(await bridge.read(), {
          jsonrpc: "2.0",
          method: "code/request",
          params: { id: 1, host: "first.test" },
        });
        bridge.send({ method: "code/answer", params: { id: 1, value: "42" } });
        assert.deepEqual(await bridge.read(), {
          jsonrpc: "2.0",
          id: 1,
          result: ["42", "code_entry_unavailable"],
        });
        bridge.child.stdin.end();
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "an unterminated frame is capped by bytes",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest, source.replace("constants.MAX_STRING_LENGTH", "1024"));
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        // More than 1,024 UTF-8 bytes, but fewer than 1,024 JavaScript characters.
        bridge.child.stdin.write("🖥".repeat(200));
        bridge.child.stdin.write("🖥".repeat(100));
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        assert.equal((await bridge.stderr.next()).value, "stopped");
        assert.equal((await bridge.exited)[0], 1);
      },
    );

    await t.test(
      "stdin errors cancel active work and stop the session",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.call(2, "breakInput");
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        assert.equal((await bridge.stderr.next()).value, "stopped");
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "stdout backpressure preserves order and EPIPE shuts down active work",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.child.stdout.pause();
        bridge.call(1, "large");
        bridge.call(2, "large");
        bridge.child.stdout.resume();
        assert.deepEqual(await bridge.read(), {
          jsonrpc: "2.0",
          id: 1,
          result: "x".repeat(256 * 1024),
        });
        assert.deepEqual(await bridge.read(), {
          jsonrpc: "2.0",
          id: 2,
          result: "x".repeat(256 * 1024),
        });
        bridge.call(3, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.child.stdout.destroy();
        bridge.call(4, "large");
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        assert.equal((await bridge.stderr.next()).value, "stopped");
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "a blocked stdout queue cancels active work and exits without waiting for the reader",
      { timeout: 6_000 },
      async (subtest) => {
        const bridge = await launch(subtest, source.replace("64 * 1024 * 1024", "3 * 1024 * 1024"));
        const exit = once(bridge.child, "exit");
        bridge.child.stdout.pause();
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        // Each frame fits the budget alone, but both cannot queue behind the stalled reader.
        bridge.call(2, "large", 2 * 1024 * 1024);
        bridge.call(3, "large", 2 * 1024 * 1024);
        assert.match(String((await bridge.stderr.next()).value), /output queue exceeds/iu);
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        assert.equal((await bridge.stderr.next()).value, "stopped");
        assert.deepEqual(await exit, [1, null]);
      },
    );

    await t.test(
      "SIGTERM cancels active work and exits even with an under-budget frame queued on paused stdout",
      { timeout: 6_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        const exit = once(bridge.child, "exit");
        bridge.child.stdout.pause();
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        // Single 2 MiB frame stays well under the 64 MiB overflow cap but blocks on the paused pipe.
        bridge.call(2, "large", 2 * 1024 * 1024);
        bridge.call(3, "mark");
        assert.equal((await bridge.stderr.next()).value, "marked");
        bridge.child.kill("SIGTERM");
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        assert.equal((await bridge.stderr.next()).value, "stopped");
        assert.deepEqual(await exit, [143, null]);
      },
    );
  },
);

nodeTest(
  "the remote bridge keeps one Macuse session, transfers private codes, and cancels work over pipes",
  { skip: process.platform !== "darwin" || process.arch !== "arm64", timeout: 8_000 },
  async (t) => {
    const { agentDir, source } = await bridgeFixture(
      t,
      `export class MacuseSession {
  constructor(settings) { this.settings = settings; this.recording = false; }
  async callTool(tool, input, { cwd, requestCode, signal }) {
    if (tool === "macuse_record_start") this.recording = true;
    if (tool === "macuse_record_stop") this.recording = false;
    if (tool === "macuse_wait") {
      process.stderr.write("waiting\\n");
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      process.stderr.write("cancelled\\n");
    }
    let codeAccepted, codeError;
    if (requestCode !== undefined) {
      try {
        codeAccepted = await requestCode(input.invalidHost ? 42 : "login.example.test", signal) === "012345";
      } catch (error) {
        codeError = { code: error.code, message: error.message };
      }
    }
    return {
      content: [{ type: "text", text: "Remote Mac 🖥" }],
      isError: false, details: { macuse: {} },
      structuredContent: {
        tool, cwd, codeAccepted, codeError, active: this.recording, settings: this.settings,
        isError: false, error: null, dispatched: true, outcome: null, steps: [],
        completedCount: null, totalCount: null, savedImage: null,
      },
    };
  }
  async stop() { process.stderr.write("stopped\\n"); }
}
`,
    );
    const settings = { idleTimeoutMs: 1200, promptOnFirstUse: false };
    const waiting = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    let stderr = "";
    let processExits = 0;
    let forcedStops = 0;
    const remote = new RemoteMacuseSession(async (handlers) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", source, "--", JSON.stringify(settings)],
        {
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, MACUSE_NO_PERMISSION_PROMPT: "0" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      /** @type {Promise<number>} */
      const exited = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => {
          processExits += 1;
          resolve(code ?? 128);
        });
      });
      child.stdout.on("data", (/** @type {Buffer} */ bytes) => {
        // Deliberately fragment JSON and UTF-8 inside "Remote Mac 🖥".
        for (let offset = 0; offset < bytes.length; offset += 3) {
          handlers.onStdout(bytes.subarray(offset, offset + 3));
        }
      });
      child.stderr.on("data", (/** @type {Buffer} */ bytes) => {
        stderr += bytes.toString();
        if (stderr.includes("waiting\n")) {
          waiting.resolve(undefined);
        }
        if (stderr.includes("cancelled\n")) {
          cancelled.resolve(undefined);
        }
        handlers.onStderr?.(bytes);
      });
      return {
        exited,
        write(data) {
          child.stdin.write(data);
        },
        closeStdin() {
          child.stdin.end();
        },
        close() {
          forcedStops += 1;
          child.kill("SIGKILL");
        },
      };
    });
    t.after(() => remote.stop());

    const listed = await remote.callTool("macuse_list", {}, { cwd: "/Users/remote/folder" });
    assert.deepEqual(listed.content, [{ type: "text", text: "Remote Mac 🖥" }]);
    assert.equal(listed.structuredContent["cwd"], "/Users/remote/folder");
    assert.deepEqual(listed.structuredContent["settings"], settings);
    await remote.callTool("macuse_record_start", {});
    const abort = new AbortController();
    const pending = remote.callTool("macuse_wait", {}, { signal: abort.signal });
    const refused = assert.rejects(pending, { name: "AbortError" });
    await waiting.promise;
    abort.abort();
    await refused;
    await cancelled.promise;
    assert.equal(
      (await remote.callTool("macuse_record_status", {})).structuredContent["active"],
      true,
    );
    const privateResult = await remote.callTool(
      "macuse_act",
      {},
      {
        requestCode: async (host) => {
          assert.equal(host, "login.example.test");
          return "012345";
        },
      },
    );
    assert.equal(privateResult.structuredContent["codeAccepted"], true);
    assert.equal(JSON.stringify(privateResult).includes("012345"), false);
    assert.equal(stderr.includes("012345"), false);
    const message =
      "The private code prompt expired. Enter the code directly on the verified site.";
    const unavailable = await remote.callTool(
      "macuse_act",
      {},
      {
        requestCode: async () => {
          throw Object.assign(new Error(message), { code: "code_entry_unavailable" });
        },
      },
    );
    assert.deepEqual(unavailable.structuredContent["codeError"], {
      code: "code_entry_unavailable",
      message,
    });
    const invalidHost = await remote.callTool(
      "macuse_act",
      { invalidHost: true },
      {
        signal: AbortSignal.timeout(1_000),
        requestCode: () => assert.fail("an invalid host must not open a prompt"),
      },
    );
    const invalidHostError = invalidHost.structuredContent["codeError"];
    assert.ok(isObject(invalidHostError));
    assert.equal(invalidHostError["code"], "code_entry_unavailable");
    assert.equal(
      (await remote.callTool("macuse_record_stop", {})).structuredContent["active"],
      false,
    );
    await remote.stop();
    assert.match(stderr, /stopped\n/u);
    assert.equal(processExits, 1);
    assert.equal(forcedStops, 0);
  },
);
