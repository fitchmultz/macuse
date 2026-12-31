import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import nodeTest from "node:test";
import {
  BACKGROUND_CONTEXT as context,
  until,
  withAbortSignal,
  withTicks,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import {
  owner,
  person,
  PolicySnapshots,
  TEST_MODEL_PROVIDER,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { MAX_TIMEOUT_MS } from "../../lib/request-budget.mjs";
import { tools as macuseTools } from "../../lib/tools.mjs";
import {
  applySettingsChange,
  DEFAULT_MACUSE_SETTINGS,
  editIdleTimeoutDraft,
  effectiveDisabledTools,
  formatIdleTimeoutInput,
  MACUSE_DIRECT_TOOLS,
  MACUSE_RECORDING_TOOLS,
  MacuseSettingsKind,
  MAX_IDLE_TIMEOUT_MS,
  modeToPermissionPrompts,
  normalizeDisabled,
  parseIdleTimeoutInput,
  permissionPromptsToMode,
  settleIdleTimeoutDraft,
  switched,
} from "../../roam/settings-contract.ts";
import { seededSettings, stagePlugin } from "./roam-worker-fixture.test-support.mjs";

const ROAM_TEST_TIMEOUT_MS = 60_000;

nodeTest(
  "Macuse Roam settings contract helpers stay aligned with tool inventory and UI state",
  { timeout: ROAM_TEST_TIMEOUT_MS },
  () => {
    assert.deepEqual(
      [...MACUSE_DIRECT_TOOLS, ...MACUSE_RECORDING_TOOLS],
      macuseTools.map((tool) => tool.name),
    );
    assert.deepEqual(normalizeDisabled(["macuse_record_stop", "macuse_list", "macuse_list"]), [
      "macuse_list",
      "macuse_record_stop",
    ]);
    assert.deepEqual(effectiveDisabledTools(["macuse_record_stop"]), [
      "macuse_record_start",
      "macuse_record_stop",
    ]);
    assert.deepEqual(effectiveDisabledTools(["macuse_record_start"]), ["macuse_record_start"]);
    assert.deepEqual(switched([], "macuse_act", false), ["macuse_act"]);
    assert.deepEqual(switched(["macuse_act", "macuse_wait"], "macuse_act", true), ["macuse_wait"]);

    assert.equal(MAX_IDLE_TIMEOUT_MS, MAX_TIMEOUT_MS);
    for (const [input, value] of /** @type {const} */ ([
      ["  ", null],
      ["0", 0],
      [String(MAX_IDLE_TIMEOUT_MS), MAX_IDLE_TIMEOUT_MS],
    ])) {
      assert.deepEqual(parseIdleTimeoutInput(input), { ok: true, value }, input);
    }
    for (const invalid of ["-1", "1.5", "abc", "100ms", String(MAX_IDLE_TIMEOUT_MS + 1)]) {
      assert.deepEqual(parseIdleTimeoutInput(invalid), { ok: false }, invalid);
    }
    assert.equal(formatIdleTimeoutInput(null), "");
    assert.equal(formatIdleTimeoutInput(0), "0");
    for (const [mode, value] of /** @type {const} */ ([
      ["default", null],
      ["on", true],
      ["off", false],
    ])) {
      assert.equal(permissionPromptsToMode(value), mode);
      assert.equal(modeToPermissionPrompts(mode), value);
    }

    const toggled = applySettingsChange(DEFAULT_MACUSE_SETTINGS, {
      tool: "macuse_record_start",
      on: false,
    });
    assert.deepEqual(toggled.disabled, ["macuse_record_start"]);
    const updated = applySettingsChange(toggled, {
      idleTimeoutMs: 60_000,
      permissionPrompts: false,
    });
    assert.deepEqual(updated, {
      disabled: ["macuse_record_start"],
      idleTimeoutMs: 60_000,
      permissionPrompts: false,
    });
    /** @type {import("../../roam/settings-contract.ts").MacuseSettingsChange} */
    const explicitUndefined = { permissionPrompts: true };
    Reflect.set(explicitUndefined, "idleTimeoutMs", undefined);
    const preserved = applySettingsChange(updated, explicitUndefined);
    assert.deepEqual(preserved, {
      disabled: ["macuse_record_start"],
      idleTimeoutMs: 60_000,
      permissionPrompts: true,
    });
    const restored = applySettingsChange(updated, {
      idleTimeoutMs: null,
      permissionPrompts: null,
    });
    assert.deepEqual(restored, {
      disabled: ["macuse_record_start"],
      idleTimeoutMs: null,
      permissionPrompts: null,
    });

    // Clearing the idle timeout draft after save must not discard newer edits typed while in flight,
    // including typing the previous committed value back while a save is pending.
    assert.equal(editIdleTimeoutDraft("60000", "60000", false), undefined);
    assert.equal(editIdleTimeoutDraft("90000", "60000", false), "90000");
    assert.equal(editIdleTimeoutDraft("60000", "60000", true), "60000");
    assert.equal(settleIdleTimeoutDraft("60000", "60000"), undefined);
    assert.equal(settleIdleTimeoutDraft("90000", "60000"), "90000");
    assert.equal(settleIdleTimeoutDraft("15000", ""), "15000");
  },
);

nodeTest(
  "Roam server persists Macuse settings across restarts, enforces roles, and supports pi.json policy locks",
  { timeout: ROAM_TEST_TIMEOUT_MS },
  async (t) => {
    const { pluginRoot } = await stagePlugin(t);
    let server = await testServer({ plugins: [pluginRoot, TEST_MODEL_PROVIDER] }, context);
    t.after(async () => {
      await server.close(context);
    });

    const by = await owner(server, context);
    const seed = await seededSettings(server);

    // Owner (admin) reads defaults and mutates switches + behavioral knobs.
    await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(MacuseSettingsKind.contract, seed);
        assert.equal(ref.name.value, "Macuse");
        const edit = withTicks(ref, "edit");
        assert.ok(edit !== undefined);
        assert.deepEqual(edit.disabled.value, []);
        assert.equal(edit.idleTimeoutMs.value, null);
        assert.equal(edit.permissionPrompts.value, null);

        const afterOff = await edit.switchTool({ tool: "macuse_record_start", on: false }, ctx);
        assert.deepEqual(afterOff, ["macuse_record_start"]);
        await edit.configure({ idleTimeoutMs: 60_000, permissionPrompts: false }, ctx);
      },
      withAbortSignal(AbortSignal.timeout(15_000), context),
      { principal: by },
    );

    // Viewer can read but does not receive edit ticks.
    const viewerPrincipal = await person(server, { name: "Viewer" }, context);
    await server.host.root(
      async (ctx) => {
        const share = withTicks(await ctx.get(Workspace, { workspace: seed.workspace }), "share");
        assert.ok(share !== undefined);
        await share.setRole(
          {
            thing: seed.thing,
            party: { kind: "person", person: viewerPrincipal.person },
            role: "viewer",
          },
          ctx,
        );
      },
      context,
      { principal: by },
    );
    await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(MacuseSettingsKind.contract, seed);
        assert.equal(withTicks(ref, "edit"), undefined);
        const read = withTicks(ref, "read");
        assert.ok(read !== undefined);
        assert.deepEqual(read.disabled.value, ["macuse_record_start"]);
        assert.equal(read.idleTimeoutMs.value, 60_000);
        assert.equal(read.permissionPrompts.value, false);
      },
      context,
      { principal: viewerPrincipal },
    );

    // Persisted settings survive a full server restart, and resetting back to null works.
    server = await server.restart(context);
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        assert.deepEqual(edit.disabled.value, ["macuse_record_start"]);
        assert.equal(edit.idleTimeoutMs.value, 60_000);
        assert.equal(edit.permissionPrompts.value, false);
        await edit.configure({ idleTimeoutMs: null, permissionPrompts: null }, ctx);
      },
      context,
      { principal: by },
    );

    // pi.json policy pushes normalized disabled list + values and locks edits at commit.
    const policyValue = {
      disabled: ["macuse_record_stop", "macuse_list", "macuse_list"],
      idleTimeoutMs: 45_000,
      permissionPrompts: false,
    };
    const writePolicy = (/** @type {boolean} */ lock) => {
      const kinds = { [MacuseSettingsKind.name]: { value: policyValue, lock } };
      writeFileSync(join(server.dataDir, "pi.json"), JSON.stringify({ kinds }), { mode: 0o600 });
    };

    writePolicy(false);
    await server.host.root(
      async (ctx) => {
        const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
        assert.ok(edit !== undefined);
        await until(
          edit.idleTimeoutMs,
          (value) => value === 45_000,
          within("unlocked Macuse policy", ctx),
        );
        assert.deepEqual(edit.disabled.value, ["macuse_list", "macuse_record_stop"]);
        assert.equal(edit.permissionPrompts.value, false);
      },
      context,
      { principal: by },
    );

    writePolicy(true);
    await until(
      await server.host.registry(PolicySnapshots, context),
      (now) => now?.locked.has(MacuseSettingsKind.name) === true,
      within("locked Macuse policy", context),
    );
    await server.host.root(
      async (ctx) => {
        const ref = await ctx.get(MacuseSettingsKind.contract, seed);
        assert.equal(withTicks(ref, "edit"), undefined);
        const read = withTicks(ref, "read");
        assert.ok(read !== undefined);
        assert.deepEqual(read.disabled.value, ["macuse_list", "macuse_record_stop"]);
        assert.equal(read.idleTimeoutMs.value, 45_000);
        assert.equal(read.permissionPrompts.value, false);
      },
      context,
      { principal: by },
    );
    await server.host.root(async (ctx) => {
      const edit = withTicks(await ctx.get(MacuseSettingsKind.contract, seed), "edit");
      assert.ok(edit !== undefined);
      await assert.rejects(edit.configure({ idleTimeoutMs: 1000 }, ctx), { code: "forbidden" });
      await assert.rejects(edit.switchTool({ tool: "macuse_list", on: true }, ctx), {
        code: "forbidden",
      });
    }, context);
    assert.deepEqual(server.errors, []);
  },
);
