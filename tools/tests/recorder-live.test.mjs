import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import nodeTest from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isObject } from "../../lib/guards.mjs";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { NativeClient } from "../../lib/native-client.mjs";

const runLive = process.platform === "darwin" && process.env["MACUSE_TEST_RECORDING_LIVE"] === "1";

/** @param {Record<string, unknown>} recording @param {string} reason */
async function checkArtifacts(recording, reason) {
  const { directory, eventsPath, stepsPath, sessionPath } = recording;
  assert.ok(typeof directory === "string");
  assert.ok(typeof eventsPath === "string");
  assert.ok(typeof stepsPath === "string");
  assert.ok(typeof sessionPath === "string");
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const path of [eventsPath, stepsPath, sessionPath]) {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  /** @type {unknown} */
  const metadata = JSON.parse(await readFile(sessionPath, "utf8"));
  /** @type {unknown} */
  const workflow = JSON.parse(await readFile(stepsPath, "utf8"));
  assert.ok(isObject(metadata) && isObject(workflow) && Array.isArray(workflow["steps"]));
  assert.equal(metadata["sessionId"], recording["sessionId"]);
  assert.equal(metadata["state"], "stopped");
  assert.equal(metadata["stopReason"], reason);
  assert.equal(workflow["stopReason"], reason);
  assert.equal(workflow["version"], 1);
  assert.equal(workflow["steps"].length, metadata["stepCount"]);
  assert.equal(metadata["safetyNote"], undefined);
  assert.equal(
    metadata["eventCount"],
    (await readFile(eventsPath, "utf8")).split("\n").filter(Boolean).length,
  );
}

nodeTest(
  "signed helper starts, reports and finalizes an authorized live workflow recording",
  {
    skip: !runLive,
    timeout: 120_000,
  },
  async (t) => {
    const native = new NativeClient();
    const session = new MacuseSession({ nativeClient: native });
    /** @type {Set<string>} */
    const directories = new Set();
    t.after(async () => {
      await session.stop();
      for (const directory of directories) {
        await rm(directory, { recursive: true, force: true });
      }
    });
    const start = async (maxDurationSec = 1) => {
      const result = await session.callTool("macuse_record_start", {
        allowRecording: true,
        safetyNote:
          "Run the authorized short desktop recording validation without posting input; stop immediately after the lifecycle check.",
        maxDurationSec,
      });
      const recording = result.details.macuse;
      assert.equal(result.isError, false, JSON.stringify(recording["error"]));
      assert.equal(recording["active"], true);
      assert.equal(recording["maxDurationSec"], maxDurationSec);
      assert.ok(typeof recording["directory"] === "string");
      directories.add(recording["directory"]);
      return recording;
    };
    const status = async () => (await session.callTool("macuse_record_status")).details.macuse;
    const stop = async () => (await session.callTool("macuse_record_stop")).details.macuse;
    assert.equal((await session.callTool("macuse_record_stop")).isError, false);
    assert.equal((await stop())["active"], false);
    await assert.rejects(native.call("record_start", { allowRecording: true, safetyNote: " " }), {
      code: "permission_denied",
    });
    const recording = await start();
    assert.equal(native.status().transport, "socket");
    const active = await status();
    assert.equal(active["active"], true);
    assert.equal(active["sessionId"], recording["sessionId"]);
    await assert.rejects(
      native.call("record_start", { allowRecording: true, safetyNote: "Check duplicate start." }),
      {
        code: "already_recording",
      },
    );
    const stopped = await stop();
    assert.equal(stopped["active"], false);
    assert.equal(stopped["stopReason"], "requested");
    assert.equal(stopped["sessionId"], recording["sessionId"]);
    assert.ok(Array.isArray(stopped["stepsPreview"]));
    assert.deepEqual(await stop(), stopped);
    assert.equal((await status())["stepsPreview"], undefined);
    await checkArtifacts(stopped, "requested");

    const reset = await start();
    assert.equal((await session.reset()).isError, false);
    const afterReset = await status();
    assert.equal(afterReset["active"], true);
    assert.equal(afterReset["sessionId"], reset["sessionId"]);
    assert.equal((await session.reset({ restart: true })).isError, false);
    assert.equal((await status())["sessionId"], undefined);
    await checkArtifacts(reset, "disconnect");

    const expiring = await start();
    await delay(1_100);
    assert.equal((await status())["stopReason"], "duration_limit");
    await checkArtifacts(expiring, "duration_limit");

    const disconnected = await start();
    await session.stop();
    await checkArtifacts(disconnected, "disconnect");
  },
);
