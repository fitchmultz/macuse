import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nodeTest from "node:test";
import { defineRegistry } from "@earendil-works/chord";
import { testPlugin } from "@earendil-works/chord/plugins";
import {
  BACKGROUND_CONTEXT as context,
  Server,
  sessionOf,
  sleep,
  until,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  ids,
  owner,
  TEST_MODEL_PROVIDER,
  testServer,
  thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import { REPO_ROOT, stagePlugin } from "./roam-worker-fixture.test-support.mjs";

nodeTest("Roam contributes only the Macuse skill before and during a session", async (t) => {
  const PluginSkills = defineRegistry("pi.prompt.plugin-skills", { version: 1 });
  const modules = {
    "@earendil-works/pi-roam/v1": await import("@earendil-works/pi-roam/v1"),
    "@earendil-works/pi-roam/v1/harness": await import("@earendil-works/pi-roam/v1/harness"),
    "@earendil-works/pi-roam/v1/prompt": { PluginSkills },
    "@earendil-works/pi-roam/v1/server": await import("@earendil-works/pi-roam/v1/server"),
    "@earendil-works/pi-roam/v1/worker": roamWorker,
    "@earendil-works/pi-roam/v1/worker/environments":
      await import("@earendil-works/pi-roam/v1/worker/environments"),
    "@earendil-works/pi-roam/v1/worker/harness":
      await import("@earendil-works/pi-roam/v1/worker/harness"),
  };
  const api = { name: "@earendil-works/pi-roam", versions: ["v1"] };
  const text = readFileSync(join(REPO_ROOT, "skills/macuse/SKILL.md"), "utf8");
  for (const kind of ["server", "worker"]) {
    const facet = await testPlugin(
      join(REPO_ROOT, "roam"),
      { kind, modules, api, principal: { kind: "server" }, address: Server() },
      context,
    );
    t.after(() => facet.close(context));
    const entries = facet.contributions(PluginSkills);
    assert.equal(entries.length, 1, kind);
    assert.deepEqual(entries[0]?.value, [{ id: "macuse", text }], kind);
  }
});

nodeTest("Roam worker exits cleanly on idle with Macuse location tracking active", async (t) => {
  const setup = withAbortSignal(t.signal, context);
  const { pluginRoot } = await stagePlugin(t);
  const server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, setup);
  t.after(() => server.close(context));
  const machine = await server.host.root(async (root) => {
    const device = await root.get(OneThing, { kind: ThisDevice.name });
    return ids.thing(await until(device.thing, (id) => id !== "", root), ThisDevice);
  }, setup);
  const by = await owner(server, setup);
  const store = await thingsStore(server.host, setup);
  const session = sessionOf(
    await store.makeWorkspace(
      {
        kind: SessionWorkspace.name,
        workspace: store.pi,
        name: "Macuse idle worker",
        input: {
          model: null,
          location: { kind: "folder", location: { machine, folder: ids.folder(server.home) } },
        },
        by: { kind: "person", person: by.person },
      },
      setup,
    ),
  );

  const ctx = withAbortSignal(AbortSignal.timeout(25_000), setup);
  const control = await server.host.get(SessionControl, { session }, ctx);
  try {
    assert.equal((await control.answer({}, ctx)).state, "idle");
    assert.equal((await server.workers(ctx))[session]?.status, "running");
  } finally {
    control.release();
  }

  // The real runner removes a cleanly exited worker but retains a failed exit.
  for (;;) {
    const worker = (await server.workers(ctx))[session];
    if (worker === undefined) {
      break;
    }
    assert.notEqual(worker.status, "failed", JSON.stringify(worker));
    await sleep(50, ctx);
  }
  assert.deepEqual(server.errors, []);
});
