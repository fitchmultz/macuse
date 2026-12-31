import assert from "node:assert/strict";
import nodeTest from "node:test";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import {
  MACUSE_DURABLE_EXTENSION_NAME,
  createMacuseDurableExtensionWithPrimitives,
  createMacuseDurableHostWithPrimitives,
  isDurableHost,
} from "../../lib/durable/core.mjs";
import {
  createMacuseDurableExtension,
  createMacuseDurableHost,
  loadMacuseDurableExtension,
} from "../../lib/durable/index.mjs";
import { MACOS_GUIDANCE } from "../../lib/guidance.mjs";
import { tools as toolSpecs } from "../../lib/tools.mjs";
import {
  createMockDurableStore,
  createMockPrimitives,
  requireTool,
  repoRoot,
} from "./durable-compat.test-support.mjs";
/** @import { DurableDocDefinition, MacuseLocalityState, MacuseStoreState } from "../../lib/durable/types.d.mts" */

nodeTest("the Roam worker bundles for Chord's CommonJS loader", async () => {
  const built = await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: ["roam/worker.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: [
      "@earendil-works/pi-roam/v1",
      "@earendil-works/pi-roam/v1/worker",
      "@earendil-works/pi-roam/v1/worker/harness",
      "@earendil-works/chord/plugins",
    ],
  });
  assert.equal(built.outputFiles.length, 1);
});

nodeTest("platform and arch locality gate registers tools only on darwin/arm64", () => {
  const primitives = createMockPrimitives();

  for (const [platform, arch] of /** @type {const} */ ([
    ["linux", "x64"],
    ["linux", "arm64"],
    ["darwin", "x64"],
  ])) {
    const ext = createMacuseDurableExtensionWithPrimitives(primitives, {
      platform,
      arch,
      hostId: `fixture-${platform}-${arch}`,
    });
    assert.equal(ext.tools.length, 0);
    assert.equal(ext.sections.length, 0);
  }

  const darwinArm = createMacuseDurableExtensionWithPrimitives(primitives, {
    platform: "darwin",
    arch: "arm64",
    hostId: "fixture-darwin-arm64",
  });
  assert.equal(darwinArm.sections.length, 1);
  assert.deepEqual(
    darwinArm.tools.map((tool) => tool.name),
    toolSpecs.map((spec) => spec.name),
  );
  for (const spec of toolSpecs) {
    const tool = requireTool(darwinArm, spec.name);
    assert.deepEqual(tool.parameters, spec.inputSchema);
    assert.deepEqual(tool.structuredOutputSchema, spec.outputSchema);
    assert.deepEqual(tool.constrainedSampling, { type: "json_schema", strict: "prefer" });
    const expectedMode = ["macuse_list", "macuse_observe", "macuse_wait", "macuse_act"].includes(
      spec.name,
    )
      ? "parallel"
      : "sequential";
    assert.equal(tool.executionMode, expectedMode, spec.name);
  }
});

nodeTest(
  "Durable defers only recording tools while Roam puts all Macuse tools behind code mode",
  async () => {
    const primitives = createMockPrimitives();
    for (const host of /** @type {const} */ (["durable", "roam"])) {
      const extension = createMacuseDurableExtensionWithPrimitives(primitives, {
        host,
        platform: "darwin",
        arch: "arm64",
        hostId: "exposure",
      });
      assert.equal(extension.namespace?.name, host === "roam" ? "fitchmultz__macuse" : undefined);
      if (host === "durable") {
        assert.equal(await extension.sections[0]?.render({}, {}), MACOS_GUIDANCE);
      }
      for (const { name } of toolSpecs) {
        const tool = requireTool(extension, name);
        assert.equal(Object.hasOwn(tool, "direct"), false, `${host} ${name}`);
        assert.equal(
          tool.deferred,
          host === "durable" && name.startsWith("macuse_record_") ? true : undefined,
          `${host} ${name}`,
        );
      }
      assert.equal(extension.tools.length, toolSpecs.length);
    }
  },
);

nodeTest(
  "public Durable factories use MacuseSession validation without a session override",
  async (t) => {
    const options = { platform: "darwin", arch: "arm64", hostId: "factory" };
    const primitives = createMockPrimitives();
    const host = createMacuseDurableHost(primitives, options);
    t.after(() => host.controller.stopAll());
    for (const extension of [host.extension, createMacuseDurableExtension(primitives, options)]) {
      const store = createMockDurableStore();
      const act = requireTool(extension, "macuse_act");
      // This passes the wire schema but is rejected by MacuseSession before any native call.
      const result = await act.execute({}, store.createApi({ conversationId: 1 }), {});
      assert.equal(result.isError, true);
      assert.equal(result.structuredOutput?.dispatched, false);
      assert.match(
        result.structuredOutput.error?.message ?? "",
        /requires exactly one of action or actions/u,
      );
      const remote = await act.execute(
        {},
        store.createApi({ conversationId: 1, env: { id: "pi.ssh:box", cwd: "/tmp" } }),
        {},
      );
      assert.equal(remote.structuredOutput?.error?.["code"], "wrong_host");
    }
    assert.deepEqual(host.controller.activeConversationIds(), []);
  },
);

nodeTest("loadMacuseDurableExtension resolves the official Durable runtime", async (t) => {
  const hostsDir = process.env["MACUSE_MATRIX_HOSTS_DIR"];
  let resolvedMatrixRuntime = false;
  if (hostsDir !== undefined) {
    const url = pathToFileURL(
      resolve(hostsDir, "official/node_modules/@earendil-works/pi-durable/dist/index.js"),
    ).href;
    const loader = new URL("../../lib/durable/index.mjs", import.meta.url).href;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "@earendil-works/pi-durable" && context.parentURL === loader) {
          resolvedMatrixRuntime = true;
          return { url, shortCircuit: true };
        }
        return next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
  }
  const extension = await loadMacuseDurableExtension({
    platform: "darwin",
    arch: "arm64",
    hostId: "official",
  });
  if (hostsDir !== undefined) {
    assert.ok(resolvedMatrixRuntime, "the public loader must use the requested matrix runtime");
  }
  assert.equal(extension.name, MACUSE_DURABLE_EXTENSION_NAME);
  assert.deepEqual(
    extension.tools.map(({ name }) => name),
    toolSpecs.map(({ name }) => name),
  );
  assert.equal(extension.sections[0]?.key, "macos");
});

nodeTest("loadMacuseDurableExtension rejects host roam cleanly", async () => {
  await assert.rejects(
    loadMacuseDurableExtension({ host: "roam" }),
    /Roam plugins must inject their worker primitives via createMacuseDurableExtensionWithPrimitives/u,
  );
});

nodeTest(
  "host primitives accept optional document storage and preserve defineDoc's receiver",
  () => {
    const { defineDoc: _defineDoc, ...base } = createMockPrimitives();
    assert.equal(isDurableHost({}), false);
    assert.equal(isDurableHost(base), true);
    assert.equal(isDurableHost({ ...base, defineDoc: undefined }), true);
    assert.equal(isDurableHost({ ...base, defineDoc: null }), false);

    let boundCalls = 0;
    const host = {
      ...base,
      /**
       * @template {DurableDocDefinition<MacuseStoreState | MacuseLocalityState>} T
       * @param {T} definition
       */
      defineDoc(definition) {
        assert.equal(this, host);
        boundCalls += 1;
        return { definition, kind: definition.kind };
      },
    };
    createMacuseDurableHostWithPrimitives(host, {
      platform: "darwin",
      arch: "arm64",
      hostId: "mac-bind",
    });
    assert.equal(boundCalls, 2);
  },
);
