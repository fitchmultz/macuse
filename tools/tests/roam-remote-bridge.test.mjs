import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import nodeTest from "node:test";
import { isObject } from "../../lib/guards.mjs";
import { RemoteMacuseSession } from "../../roam/remote-session.ts";

const bridgeURL = new URL("../../roam/remote-bridge.mjs", import.meta.url);

/** @param {import("node:test").TestContext} t @param {string} module */
async function bridgeFixture(t, module) {
  const agentDir = await mkdtemp(join(tmpdir(), "macuse-roam-bridge-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const installed = join(agentDir, "git", "github.com", "fitchmultz", "macuse", "lib");
  await mkdir(installed, { recursive: true });
  await writeFile(join(installed, "macuse-session.mjs"), module);
  const source = await readFile(bridgeURL, "utf8");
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
      const exited = once(child, "close");
      subtest.after(async () => {
        child.kill();
        await exited;
      });
      const stdout = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const stderr = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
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
      "malformed input and duplicate active IDs do not interrupt or replay a call",
      { timeout: 3_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.child.stdin.write("\n \t\r\n{broken\n");
        bridge.call(1, "echo", "duplicate");
        bridge.call(2, "release", "next");
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 2, result: "next" });
        assert.deepEqual(await bridge.read(), { jsonrpc: "2.0", id: 1, result: "old" });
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
        // Exercise the real byte-limit path without writing 512 MiB to the subprocess.
        const script = `
          import { registerHooks } from "node:module";
          const bridge = ${JSON.stringify(bridgeURL.href)};
          registerHooks({
            resolve(specifier, ctx, next) {
              if (ctx.parentURL === bridge && specifier === "node:buffer") {
                return {
                  shortCircuit: true,
                  url: "data:text/javascript,export const constants = { MAX_STRING_LENGTH: 1024 }",
                };
              }
              return next(specifier, ctx);
            },
          });
          await import(bridge);
        `;
        const bridge = await launch(subtest, script);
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
        const payload = 2 * 1024 * 1024;
        bridge.call(1, "large", payload);
        bridge.call(2, "large", payload);
        bridge.call(3, "mark");
        assert.equal((await bridge.stderr.next()).value, "marked");
        bridge.child.stdout.resume();
        for (const id of [1, 2, 3]) {
          assert.deepEqual(await bridge.read(), {
            jsonrpc: "2.0",
            id,
            result: id === 3 ? "ok" : "x".repeat(payload),
          });
        }
        bridge.call(4, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        bridge.child.stdout.destroy();
        bridge.call(5, "large");
        assert.equal((await bridge.stderr.next()).value, "cancelled");
        assert.equal((await bridge.stderr.next()).value, "stopped");
        assert.equal((await bridge.exited)[0], 0);
      },
    );

    await t.test(
      "a blocked stdout queue cancels active work and exits without waiting for the reader",
      { timeout: 6_000 },
      async (subtest) => {
        const bridge = await launch(subtest);
        const exit = once(bridge.child, "exit");
        bridge.child.stdout.pause();
        bridge.call(1, "hold");
        assert.equal((await bridge.stderr.next()).value, "held");
        // Neither reply overflows by itself; the stalled reader keeps both in the queue.
        bridge.call(2, "large", 34 * 1024 * 1024);
        bridge.call(3, "large", 34 * 1024 * 1024);
        await bridge.stderr.next(); // overflow diagnostic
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
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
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
