import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import nodeTest from "node:test";

nodeTest("process cleanup stops sessions and respects signal handlers at delivery", () => {
  const script = `
    const { createMacuseDurableHostWithPrimitives } = await import(process.argv[1]);
    const { createMockPrimitives, createMockDurableStore, makeSessionResult, requireTool } =
      await import(process.argv[2]);
    const mode = process.argv[3];
    let failStop = mode === "retry";
    let timeout;
    const host = createMacuseDurableHostWithPrimitives(createMockPrimitives(), {
      platform: "darwin",
      arch: "arm64",
      hostId: "cleanup-fixture",
      createSession: () => ({
        async callTool(tool) { return makeSessionResult(tool); },
        async stop() {
          if (failStop) throw new Error("transient stop failure");
          console.log("stopped");
          clearTimeout(timeout);
        },
      }),
    });
    const handle = () => console.log("handled");
    if (mode !== "added") process.once("SIGTERM", handle);
    const store = createMockDurableStore();
    const list = requireTool(host.extension, "macuse_list");
    const result = await list.execute({}, store.createApi({ conversationId: 1 }), {});
    if (result.isError) throw new Error("Could not start fixture session");
    if (mode === "added") process.once("SIGTERM", handle);
    if (mode === "removed") process.off("SIGTERM", handle);
    if (failStop) {
      await (await import("node:assert/strict")).rejects(host.controller.stopAll(), /stop failure/);
      failStop = false;
    }
    timeout = setTimeout(() => { throw new Error("Signal did not stop the session"); }, 2_000);
    process.kill(process.pid, "SIGTERM");
  `;
  const core = new URL("../../lib/durable/core.mjs", import.meta.url).href;
  const fixtures = new URL("./durable-compat.test-support.mjs", import.meta.url).href;
  for (const mode of ["existing", "added", "removed", "retry"]) {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script, core, fixtures, mode],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.ifError(result.error);
    const removed = mode === "removed";
    assert.equal(result.signal, removed ? "SIGTERM" : null, `${mode}: ${result.stderr}`);
    assert.equal(result.status, removed ? null : 0, `${mode}: ${result.stderr}`);
    assert.deepEqual(
      result.stdout.trim().split("\n").sort(),
      removed ? ["stopped"] : ["handled", "stopped"],
      mode,
    );
  }
});
