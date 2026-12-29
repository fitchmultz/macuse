import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { isObject } from "../../lib/guards.mjs";
import { probeHosts } from "../../roam/execution-host.ts";
import { RemoteMacuseSession } from "../../roam/remote-session.ts";

nodeTest("only the same verified SSH host survives an inconclusive uname probe", async () => {
  const machine = ids.thing("mac", Machine);
  const locations = { main: { machine, folder: ids.folder("/workspace") } };
  /** @type {string | undefined} */
  let uname = "Darwin arm64\n";
  const env = Object.assign(new NodeExecutionEnv({ cwd: "/workspace" }), {
    id: "ssh:mac",
    /** @type {import("@earendil-works/pi-roam/v1/worker").ExecutionEnv["exec"]} */
    async exec(command, options, ctx) {
      assert.deepEqual(command, ["/usr/bin/uname", "-sm"]);
      if (uname === undefined) {
        return { ok: false, error: new ExecutionError("timeout", "timed out") };
      }
      options?.onOutput?.(uname, ctx, { stream: "stdout" });
      return { ok: true, value: { exitCode: 0 } };
    },
  });
  const open = { env: async () => env };
  const verified = await probeHosts(open, locations, new Map(), BACKGROUND_CONTEXT);
  assert.equal(verified.get(machine), "ssh:mac");
  uname = undefined;
  assert.deepEqual(await probeHosts(open, locations, verified, BACKGROUND_CONTEXT), verified);
  env.id = "ssh:replacement";
  assert.equal((await probeHosts(open, locations, verified, BACKGROUND_CONTEXT)).size, 0);
  env.id = "ssh:mac";
  const moved = { main: { ...locations.main, machine: ids.thing("other-mac", Machine) } };
  assert.equal((await probeHosts(open, moved, verified, BACKGROUND_CONTEXT)).size, 0);
  uname = "Darwin x86_64\n";
  assert.equal((await probeHosts(open, locations, verified, BACKGROUND_CONTEXT)).size, 0);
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
          Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`),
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

nodeTest("cancelling the last cold caller reaps a late remote process", async () => {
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
  const abort = new AbortController();
  const call = remote.callTool("macuse_list", {}, { signal: abort.signal });
  const launchSignal = await starting.promise;
  try {
    assert.ok(launchSignal);
    const cancelled = once(launchSignal, "abort");
    abort.abort();
    await cancelled;
  } finally {
    release.resolve(undefined);
    await remote.stop();
  }
  assert.equal((await call).structuredContent.outcome, "not_dispatched");
  assert.equal(stops, 1);
});

nodeTest(
  "the remote bridge keeps one Macuse session, transfers private codes, and cancels work over pipes",
  { skip: process.platform !== "darwin" || process.arch !== "arm64", timeout: 8_000 },
  async (t) => {
    const agentDir = await mkdtemp(join(tmpdir(), "macuse-roam-bridge-"));
    t.after(() => rm(agentDir, { recursive: true, force: true }));
    const installed = join(agentDir, "git", "github.com", "fitchmultz", "macuse", "lib");
    await mkdir(installed, { recursive: true });
    await writeFile(
      join(installed, "macuse-session.mjs"),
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
    const codeAccepted = requestCode === undefined ? undefined
      : await requestCode("login.example.test", signal) === "012345";
    return {
      content: [{ type: "text", text: "Remote Mac 🖥" }],
      isError: false, details: { macuse: {} },
      structuredContent: {
        tool, cwd, codeAccepted, active: this.recording, settings: this.settings,
        isError: false, error: null, dispatched: true, outcome: null, steps: [],
        completedCount: null, totalCount: null, savedImage: null,
      },
    };
  }
  async stop() { process.stderr.write("stopped\\n"); }
}
`,
    );
    const source = await readFile(new URL("../../roam/remote-bridge.mjs", import.meta.url), "utf8");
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
    assert.equal(listed.structuredContent.cwd, "/Users/remote/folder");
    assert.deepEqual(listed.structuredContent.settings, settings);
    await remote.callTool("macuse_record_start", {});
    const abort = new AbortController();
    const pending = remote.callTool("macuse_wait", {}, { signal: abort.signal });
    const refused = assert.rejects(pending, { name: "AbortError" });
    await waiting.promise;
    abort.abort();
    await refused;
    await cancelled.promise;
    assert.equal(
      (await remote.callTool("macuse_record_status", {})).structuredContent.active,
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
    assert.equal(privateResult.structuredContent.codeAccepted, true);
    assert.equal(JSON.stringify(privateResult).includes("012345"), false);
    assert.equal(stderr.includes("012345"), false);
    assert.equal((await remote.callTool("macuse_record_stop", {})).structuredContent.active, false);
    await remote.stop();
    assert.match(stderr, /stopped\n/u);
    assert.equal(processExits, 1);
    assert.equal(forcedStops, 0);
  },
);
