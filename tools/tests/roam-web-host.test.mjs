import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { satisfies } from "semver";
import { isObject, isUnknownArray } from "../../lib/guards.mjs";
import { tools } from "../../lib/tools.mjs";
import { loadModule, roamMatrixEntries, withBuiltFacets } from "./roam-web-host.test-support.mjs";
import { hostFunction, record, repo } from "./roam-web-ui.test-support.mjs";

/** @param {string} modules */
function supportsRoamCli(modules) {
  const pkg = record(JSON.parse(readFileSync(join(modules, "pi-roam/package.json"), "utf8")));
  const range =
    isObject(pkg["engines"]) && typeof pkg["engines"]["node"] === "string"
      ? pkg["engines"]["node"]
      : "";
  return range.trim() === "" || satisfies(process.versions.node, range);
}

/**
 * Verify hot-reload, plugin disable, and host close invoke controller.stopAll() on a real Chord host.
 * @param {string} modules
 * @param {string} root
 * @param {(...args: unknown[]) => unknown} evaluate
 * @param {Record<string, unknown>} built
 * @param {Record<string, unknown>} plugin
 */
async function verifyWorkerTeardown(modules, root, evaluate, built, plugin) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    return;
  }
  const chord = await loadModule(join(modules, "chord/dist/index.js"));
  const { BACKGROUND_CONTEXT: context } = await loadModule(
    join(modules, "chord/dist/context/index.js"),
  );
  const piV1 = await loadModule(join(root, "src/api/v1/index.js"));
  const piHarnessCommon = await loadModule(join(root, "plugins/harness/contract.js"));
  const piWorker = await loadModule(join(root, "src/api/v1/worker.js"));
  const piEnvironments = await loadModule(join(root, "plugins/environments/contract.worker.js"));
  const piHarness = await loadModule(join(root, "plugins/harness/contract.worker.js"));
  const { PluginSkills } = await loadModule(join(root, "plugins/prompt/contract.js"));
  const { createHost } = chord;
  const { defineFacet, contribute } = piV1;
  const { HarnessPlugins, SessionHarness, ThingHarnessParts } = piHarness;
  assert.ok(hostFunction(createHost) && hostFunction(defineFacet) && hostFunction(contribute));

  const spyKey = Symbol.for(`macuse.roam.teardown.${process.pid}.${Date.now()}.${Math.random()}`);
  /** @type {(() => void)[]} */
  const stopWaiters = [];
  const spy = {
    created: 0,
    called: 0,
    stopped: 0,
    requestCode: false,
    onStop() {
      spy.stopped += 1;
      for (const resolve of stopWaiters.splice(0)) {
        resolve();
      }
    },
  };
  /** @param {number} expected */
  const waitForStops = async (expected) => {
    const deadline = Date.now() + 5_000;
    while (spy.stopped < expected) {
      const remaining = deadline - Date.now();
      assert.ok(remaining > 0, `Timed out waiting for stop #${expected} (got ${spy.stopped})`);
      await new Promise((resolve, reject) => {
        const onStop = () => {
          clearTimeout(timer);
          resolve(undefined);
        };
        const timer = setTimeout(() => {
          const index = stopWaiters.indexOf(onStop);
          if (index !== -1) {
            stopWaiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for stop #${expected} (got ${spy.stopped})`));
        }, remaining);
        stopWaiters.push(onStop);
      });
    }
  };
  Reflect.set(globalThis, spyKey, spy);
  using tempDir = mkdtempDisposableSync(join(tmpdir(), "macuse-roam-teardown-"));
  const baselineSigint = process.listenerCount("SIGINT");
  /** @type {Record<string, unknown> | undefined} */
  let host;
  try {
    mkdirSync(join(tempDir.path, "roam"), { recursive: true });
    mkdirSync(join(tempDir.path, "lib"), { recursive: true });
    cpSync(join(repo, "skills"), join(tempDir.path, "skills"), { recursive: true });
    writeFileSync(join(tempDir.path, "roam/plugin.json"), "{}\n");
    writeFileSync(
      join(tempDir.path, "lib/macuse-session.mjs"),
      `const spy = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(spyKey))})];
export class MacuseSession {
  constructor() { spy.created += 1; }
  async callTool(tool, _args, options) {
    spy.called += 1;
    spy.requestCode = "requestCode" in options;
    return {
      content: [{ type: "text", text: "ok" }],
      details: { macuse: { tool, apps: [], windows: [] } },
      structuredContent: {
        tool, isError: false, dispatched: true, outcome: null, error: null,
        steps: [], completedCount: null, totalCount: null, savedImage: null,
      },
      isError: false,
    };
  }
  async reset() {}
  async status() { return { ok: true }; }
  async stop() { spy.onStop(); }
}
`,
    );

    const stagedPlugin = { ...plugin, dir: join(tempDir.path, "roam") };
    const hostPackages = {
      "@earendil-works/pi-roam/v1": piV1,
      "@earendil-works/pi-roam/v1/harness": piHarnessCommon,
      "@earendil-works/pi-roam/v1/worker": piWorker,
      "@earendil-works/pi-roam/v1/worker/environments": piEnvironments,
      "@earendil-works/pi-roam/v1/worker/harness": piHarness,
    };
    const evaluateWorker = () => record(evaluate(built, { plugin: stagedPlugin, hostPackages }));

    /** @type {unknown[]} */
    const hostErrors = [];
    host = record(
      createHost({
        /** @param {unknown} error */
        onError(error) {
          hostErrors.push(error);
        },
      }),
    );
    const harnessFacet = {
      name: "pi.harness",
      facet: defineFacet(
        /** @param {Record<string, unknown>} h */
        (h) => {
          assert.ok(hostFunction(h["serve"]));
          if (PluginSkills !== undefined) {
            h["serve"](PluginSkills, { compose: () => new Map() });
          }
          h["serve"](ThingHarnessParts, {
            /** @param {unknown[]} table */
            compose: (table) => {
              const map = new Map();
              for (const entry of table) {
                const row = record(entry);
                const list = isUnknownArray(row["value"]) ? row["value"].map(record) : [];
                for (const item of list) {
                  map.set(String(item["kind"]), { ...row, value: item });
                }
              }
              return map;
            },
          });
          h["serve"](SessionHarness, {
            /** @param {unknown[]} table */
            compose: (table) => (table.length === 0 ? undefined : record(table[0])["value"]),
          });
          h["serve"](piEnvironments["MachineProcesses"], {
            compose: () => ({ start: () => assert.fail("local Macuse must not start a bridge") }),
          });
          contribute(
            h,
            "test.session",
            /** @param {Record<string, unknown>} self */
            (self) => {
              assert.ok(
                hostFunction(self["writable"]) &&
                  hostFunction(self["contribute"]) &&
                  hostFunction(self["registry"]) &&
                  hostFunction(self["on"]),
              );
              const locations = self["writable"]({});
              self["contribute"](SessionHarness, {
                locations,
                location: async () => undefined,
                env: async () => undefined,
              });
              const defaultRef = {
                granted: new Set(["read"]),
                disabled: self["writable"]([]),
                idleTimeoutMs: self["writable"](null),
                permissionPrompts: self["writable"](null),
              };
              const parts = self["registry"](ThingHarnessParts);
              /** @type {unknown} */
              let appliedPart;
              self["on"](
                parts,
                /** @param {{ value: unknown }} change */
                ({ value }) => {
                  if (!(value instanceof Map)) {
                    return;
                  }
                  /** @type {unknown} */
                  const entry = value.get("fitchmultz.macuse.settings");
                  const part =
                    isObject(entry) && isObject(entry["value"])
                      ? entry["value"]["part"]
                      : undefined;
                  if (hostFunction(part) && part !== appliedPart) {
                    appliedPart = part;
                    part([{ granted: defaultRef.granted, ref: defaultRef }]);
                  }
                },
              );
            },
          );
          h["serve"](HarnessPlugins, {
            /** @param {unknown[]} table */
            compose: (table) =>
              new Map(
                table.flatMap((entry) => {
                  const row = record(entry);
                  const list = isUnknownArray(row["value"]) ? row["value"].map(record) : [];
                  return list.map((value) => [String(value["name"]), { ...row, value }]);
                }),
              ),
          });
        },
      ),
    };

    /** @param {Record<string, unknown>} extension @param {string} name */
    const findScriptTool = (extension, name) => {
      const { namespace, tools: registered } = extension;
      assert.equal(record(namespace)["name"], "fitchmultz__macuse");
      assert.ok(isUnknownArray(registered));
      assert.equal(registered.length, tools.length);
      const registrations = registered.map(record);
      for (const tool of registrations) {
        assert.notEqual(tool["direct"], true);
        assert.deepEqual(tool["callers"], ["tools"]);
      }
      return record(registrations.find((tool) => tool["name"] === name));
    };

    const getTool = async (name = "macuse_list") => {
      assert.ok(host !== undefined && hostFunction(host["registry"]));
      const reg = record(await host["registry"](HarnessPlugins, context));
      assert.ok(reg["value"] instanceof Map);
      /** @type {unknown} */
      let entry = reg["value"].get("fitchmultz.macuse.agent");
      if (entry === undefined) {
        return;
      }
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        entry = reg["value"].get("fitchmultz.macuse.agent");
        if (entry === undefined) {
          return;
        }
        const current = record(record(entry)["value"]);
        if (isUnknownArray(current["tools"]) && current["tools"].length === tools.length) {
          return findScriptTool(current, name);
        }
        await nextTick();
      }
      return findScriptTool(record(record(entry)["value"]), name);
    };

    /** @type {Map<string, Record<string, unknown>>} */
    const docs = new Map();
    /** @param {unknown} id */
    const docState = (id) => {
      const key = String(id);
      let state = docs.get(key);
      if (state === undefined) {
        state = {};
        docs.set(key, state);
      }
      return state;
    };

    const runTool = async (/** @type {string} */ conversationId, name = "macuse_list") => {
      const tool = await getTool(name);
      assert.ok(tool !== undefined && hostFunction(tool["execute"]));
      const result = record(
        await tool["execute"](
          {},
          {
            conversationId,
            env: { id: "node:local", cwd: tempDir.path },
            memo: async (/** @type {unknown} */ _key, /** @type {unknown} */ value) => value,
            snapshot: async (/** @type {unknown} */ _doc, /** @type {unknown} */ id) => ({
              ...docState(id),
            }),
            commit: async (
              /** @type {(tx: { doc: (doc: unknown, id: unknown) => Promise<Record<string, unknown>> }) => Promise<void>} */ fn,
            ) => {
              await fn({ doc: async (_doc, id) => docState(id) });
            },
          },
          context,
        ),
      );
      assert.equal(result["isError"], false);
    };

    assert.ok(
      hostFunction(host["load"]) && hostFunction(host["reload"]) && hostFunction(host["close"]),
    );
    await host["load"](
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await runTool("conv-1", "macuse_act");
    assert.equal(spy.requestCode, typeof piWorker["promptSecretAsAgents"] === "function");
    assert.equal(spy.created, 1);
    assert.equal(spy.stopped, 0);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);

    // Hot-reload restarts the local object and runs controller.stopAll() on the old attempt.
    await host["reload"](
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await waitForStops(1);
    await nextTick();
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Reloaded extension is live and creates a fresh session.
    await runTool("conv-2");
    assert.equal(spy.created, 2);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);

    // Disabling the plugin withdraws HarnessPlugins and stops active sessions + signal listeners.
    await host["reload"]([harnessFacet], context);
    await waitForStops(2);
    assert.equal(await getTool(), undefined);
    await nextTick();
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);

    // Re-enabling and closing the host also invokes controller.stopAll().
    await host["reload"](
      [harnessFacet, { name: "fitchmultz.macuse", facet: evaluateWorker() }],
      context,
    );
    await runTool("conv-3");
    assert.equal(spy.created, 3);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint + 1);
    await host["close"](context);
    host = undefined;
    assert.equal(spy.stopped, 3);
    assert.equal(process.listenerCount("SIGINT"), baselineSigint);
    assert.deepEqual(hostErrors, []);
  } finally {
    if (host !== undefined && hostFunction(host["close"])) {
      await host["close"](context);
    }
    Reflect.deleteProperty(globalThis, spyKey);
  }
}

for (const { host, modules, skip } of roamMatrixEntries()) {
  nodeTest(
    `Roam ${host}: validate plugin, build all Chord facets, and verify worker teardown`,
    { skip },
    async () => {
      if (supportsRoamCli(modules)) {
        const cli = join(modules, "pi-roam/dist/pi-roam.js");
        const findings = /** @type {unknown} */ (
          JSON.parse(
            execFileSync(process.execPath, [cli, "plugin", "check", repo, "--json"], {
              cwd: repo,
              encoding: "utf8",
            }),
          )
        );
        assert.deepEqual(findings, []);
      }
      await withBuiltFacets(
        modules,
        ["server", "worker", "web"],
        async ({ root, plugin, facets, evaluateFacet }) => {
          assert.ok(facets.worker !== undefined && facets.web !== undefined);
          await verifyWorkerTeardown(modules, root, evaluateFacet, facets.worker, plugin);
          const { text } = record(facets.web["css"]);
          assert.ok(typeof text === "string" && text.length > 0);
          assert.match(text, /--semantic-color-/u);
          assert.match(text, /@media\s*\(forced-colors:\s*active\)/u);
        },
      );
    },
  );
}
