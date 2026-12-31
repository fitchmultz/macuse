import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { terminateHelperPid } from "../../lib/helper-bundle.mjs";

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

nodeTest("termination finishes SIGKILL escalation before reporting a caller abort", async (t) => {
  const stubborn = spawn(
    process.execPath,
    [
      "-e",
      'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 60_000);',
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(stubborn, "exit");
  t.after(async () => {
    if (stubborn.exitCode === null && stubborn.signalCode === null) {
      stubborn.kill("SIGKILL");
    }
    await exited;
  });
  await once(stubborn.stdout, "data");
  assert.ok(stubborn.pid !== undefined);
  assert.equal(isAlive(stubborn.pid), true);
  const caller = new AbortController();
  const terminating = terminateHelperPid(stubborn.pid, caller.signal);
  caller.abort();
  await assert.rejects(terminating, { name: "AbortError" });
  assert.notEqual(stubborn.signalCode, null);
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.equal(isAlive(stubborn.pid), false, "terminateHelperPid must kill stubborn orphan PID");
});

nodeTest("macuse-mcp defers MacuseSession import until tools/call", async () => {
  const guard = `import { registerHooks } from "node:module";
    registerHooks({load(url,context,next){
      if (new URL(url).pathname.endsWith("/macuse-session.mjs")) throw new Error("premature session load");
      return next(url,context);
    }});`;
  const script = fileURLToPath(new URL("../macuse-mcp.mjs", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", `data:text/javascript,${encodeURIComponent(guard)}`, script],
    stderr: "pipe",
  });
  const client = new Client({ name: "perf-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.ok(
      listed.tools.length >= 5,
      "listTools must succeed without instantiating MacuseSession",
    );
  } finally {
    await client.close();
  }
});
