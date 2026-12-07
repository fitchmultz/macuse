import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { observeOptionProperties, tools } from "../../lib/tools.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

nodeTest("tool surface enforces exact 5 direct + 3 deferred tools with safety gates", () => {
  const direct = tools
    .filter((spec) => (spec.exposure ?? "direct") === "direct")
    .map((spec) => spec.name);
  const deferred = tools.filter((spec) => spec.exposure === "deferred").map((spec) => spec.name);
  assert.deepEqual(direct, [
    "macuse_list",
    "macuse_observe",
    "macuse_act",
    "macuse_wait",
    "macuse_reset",
  ]);
  assert.deepEqual(deferred, ["macuse_record_start", "macuse_record_status", "macuse_record_stop"]);

  for (const spec of tools) {
    assert.ok(spec.description.trim().length > 0, `${spec.name} requires a description`);
    assert.equal(spec.inputSchema.type, "object", `${spec.name} must use a plain root object`);
    assert.equal(
      spec.inputSchema.additionalProperties,
      false,
      `${spec.name} must forbid undeclared root properties`,
    );
    assert.ok(isRecord(spec.outputSchema), `${spec.name} must declare outputSchema`);
  }

  const act = tools.find((spec) => spec.name === "macuse_act");
  assert.ok(act !== undefined && isRecord(act.inputSchema.properties));
  assert.ok(Array.isArray(act.inputSchema.required));
  assert.ok(act.inputSchema.required.includes("allowMutating"));
  assert.ok(act.inputSchema.required.includes("safetyNote"));
  assert.deepEqual(act.inputSchema.properties.allowMutating, { type: "boolean", const: true });

  const recordStart = tools.find((spec) => spec.name === "macuse_record_start");
  assert.ok(recordStart !== undefined && isRecord(recordStart.inputSchema.properties));
  assert.ok(Array.isArray(recordStart.inputSchema.required));
  assert.ok(recordStart.inputSchema.required.includes("allowRecording"));
  assert.ok(recordStart.inputSchema.required.includes("safetyNote"));
  assert.deepEqual(recordStart.inputSchema.properties.allowRecording, {
    type: "boolean",
    const: true,
  });
});

nodeTest("package metadata preserves Node support floor and Pi entrypoints", () => {
  const pkg = /** @type {unknown} */ (
    JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
  );
  assert.ok(isRecord(pkg) && isRecord(pkg.engines) && isRecord(pkg.pi));
  assert.equal(pkg.engines.node, ">=24.22.3 <25 || >=26.13.1");
  /** @type {string[]} */
  const paths = [];
  for (const field of [pkg.pi.extensions, pkg.pi.skills]) {
    if (!Array.isArray(field)) {
      continue;
    }
    for (const entry of field) {
      assert.ok(typeof entry === "string", "Pi entrypoint must be a string");
      paths.push(entry);
    }
  }
  assert.ok(paths.length > 0);
  for (const entry of paths) {
    assert.ok(existsSync(resolve(repoRoot, entry)), `Missing Pi entrypoint: ${entry}`);
  }
});

/** @param {string} target @returns {string[]} */
function collectMarkdownFromEntry(target) {
  if (!existsSync(target)) {
    return [];
  }
  const stats = statSync(target);
  if (stats.isFile()) {
    return target.endsWith(".md") ? [relative(repoRoot, target)] : [];
  }
  if (!stats.isDirectory()) {
    return [];
  }
  /** @type {string[]} */
  const found = [];
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      found.push(...collectMarkdownFromEntry(resolve(target, entry.name)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) {
      found.push(relative(repoRoot, resolve(target, entry.name)));
    }
  }
  return found;
}

/** @returns {string[]} */
function collectMaintainedMarkdownFiles() {
  const pkg = /** @type {unknown} */ (
    JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
  );
  assert.ok(isRecord(pkg) && Array.isArray(pkg.files), "package.json must list maintained files");
  /** @type {Set<string>} */
  const found = new Set();
  for (const entry of pkg.files) {
    if (typeof entry !== "string") {
      continue;
    }
    for (const file of collectMarkdownFromEntry(resolve(repoRoot, entry))) {
      found.add(file);
    }
  }
  return [...found].sort((left, right) => left.localeCompare(right));
}

nodeTest("maintained markdown files contain no broken relative links", () => {
  const files = collectMaintainedMarkdownFiles();
  assert.ok(files.length > 0, "Expected at least one markdown file in package.json files");
  const linkPattern = /\[[^\]]+\]\(([^)]+)\)/gu;
  /** @type {string[]} */
  const broken = [];
  for (const file of files) {
    const abs = resolve(repoRoot, file);
    if (!existsSync(abs)) {
      continue;
    }
    const content = readFileSync(abs, "utf8");
    for (const match of content.matchAll(linkPattern)) {
      const raw = (match[1] ?? "").trim();
      if (
        raw === "" ||
        raw.startsWith("#") ||
        raw.startsWith("http://") ||
        raw.startsWith("https://") ||
        raw.startsWith("mailto:")
      ) {
        continue;
      }
      const target = raw.split("#")[0]?.trim() ?? "";
      if (target === "") {
        continue;
      }
      const resolved = resolve(dirname(abs), target);
      if (!existsSync(resolved)) {
        broken.push(`${file} -> ${raw}`);
      }
    }
  }
  assert.deepEqual(broken, [], `Broken relative markdown links:\n${broken.join("\n")}`);
});

nodeTest("JS observe options stay in lockstep with macuse_act.observeOptions and Swift", () => {
  const canonicalKeys = Object.keys(observeOptionProperties).sort();
  const act = tools.find((spec) => spec.name === "macuse_act");
  assert.ok(act !== undefined && isRecord(act.inputSchema.properties));
  const actObserve = act.inputSchema.properties.observeOptions;
  assert.ok(isRecord(actObserve) && isRecord(actObserve.properties));
  assert.deepEqual(Object.keys(actObserve.properties).sort(), canonicalKeys);

  const swiftSource = readFileSync(resolve(repoRoot, "native/Accessibility.swift"), "utf8");
  const allowedMatch = swiftSource.match(
    /let allowedObserveOptionKeys:\s*Set<String>\s*=\s*\[([\s\S]*?)\]/u,
  );
  assert.ok(
    allowedMatch !== null,
    "Missing allowedObserveOptionKeys in native/Accessibility.swift",
  );
  const swiftKeys = [...(allowedMatch[1] ?? "").matchAll(/"([^"]+)"/gu)]
    .map((match) => match[1] ?? "")
    .sort();
  assert.deepEqual(swiftKeys, canonicalKeys);
});

nodeTest(
  "macuse_act batch pre-dispatch refusals report not_dispatched without running step 0",
  async () => {
    let nativeCalls = 0;
    const session = new MacuseSession({
      nativeClient: {
        async call() {
          nativeCalls += 1;
          return {};
        },
        reset: () => Promise.resolve({ cleared: 0 }),
        stop: () => Promise.resolve(),
        status: () => ({ running: false, activeRequests: 0 }),
      },
    });
    const result = await session.callTool("macuse_act", {
      allowMutating: true,
      safetyNote: "Verify pre-dispatch refusal before step 0",
      windowId: 1,
      actions: [{ type: "sleep", ms: 10 }, { type: "window_focus" }],
    });
    assert.equal(nativeCalls, 0);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.outcome, "not_dispatched");
    assert.equal(result.structuredContent.dispatched, false);
    assert.equal(result.structuredContent.completedCount, 0);
  },
);
