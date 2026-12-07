import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { tools } from "../../lib/tools.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const externalSchemes = /^(?:https?:|mailto:|tel:|data:)/iu;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @returns {string[]} */
function shippedMarkdownFiles() {
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const parsed = /** @type {unknown} */ (JSON.parse(stdout));
  /** @type {unknown} */
  let entry;
  if (Array.isArray(parsed)) {
    entry = parsed[0];
  } else if (isRecord(parsed)) {
    entry = Object.values(parsed)[0];
  }
  assert.ok(isRecord(entry) && Array.isArray(entry.files), "Unexpected npm pack --json output");
  /** @type {string[]} */
  const files = [];
  for (const item of entry.files) {
    if (isRecord(item) && typeof item.path === "string" && item.path.endsWith(".md")) {
      files.push(item.path);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

/** @param {unknown} node @param {(entry: Record<string, unknown>) => void} visit */
function walkAst(node, visit) {
  if (!isRecord(node)) {
    return;
  }
  visit(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkAst(child, visit);
    }
  }
}

/** @param {Record<string, unknown>} node @returns {string} */
function nodePlainText(node) {
  if (typeof node.value === "string") {
    return node.value;
  }
  if (!Array.isArray(node.children)) {
    return "";
  }
  return node.children.map((child) => (isRecord(child) ? nodePlainText(child) : "")).join("");
}

/** @param {string} absPath @param {Map<string, Set<string>>} cache @returns {Set<string>} */
function headingSlugsFor(absPath, cache) {
  const cached = cache.get(absPath);
  if (cached !== undefined) {
    return cached;
  }
  const slugger = new GithubSlugger();
  /** @type {Set<string>} */
  const slugs = new Set();
  walkAst(fromMarkdown(readFileSync(absPath, "utf8")), (node) => {
    if (node.type === "heading") {
      slugs.add(slugger.slug(nodePlainText(node)));
    }
  });
  cache.set(absPath, slugs);
  return slugs;
}

/** @param {string} file @param {string} abs @param {string} rawUrl @param {Map<string, Set<string>>} headingCache @param {string[]} broken */
function checkRelativeLink(file, abs, rawUrl, headingCache, broken) {
  const url = rawUrl.trim();
  if (url === "" || externalSchemes.test(url)) {
    return;
  }
  const hashIndex = url.indexOf("#");
  const targetPart = (hashIndex === -1 ? url : url.slice(0, hashIndex)).trim();
  const anchor = hashIndex === -1 ? "" : url.slice(hashIndex + 1).trim();
  const resolved = targetPart === "" ? abs : resolve(dirname(abs), targetPart);
  if (!existsSync(resolved)) {
    broken.push(`${file} -> ${rawUrl} (missing target)`);
    return;
  }
  if (anchor !== "" && resolved.endsWith(".md")) {
    const slugs = headingSlugsFor(resolved, headingCache);
    if (!slugs.has(decodeURIComponent(anchor))) {
      broken.push(`${file} -> ${rawUrl} (missing heading #${anchor})`);
    }
  }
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

/** @param {string} range @returns {string} */
function documentedNodeSupport(range) {
  const branches = range
    .split("||")
    .map((branch) => branch.trim())
    .filter((branch) => branch !== "");
  assert.ok(branches.length >= 1, `Invalid engines.node range: ${range}`);
  return branches
    .map((branch) => {
      const bounded = /^>=(\d+)\.(\d+)\.(\d+)\s+<(\d+)$/u.exec(branch);
      if (bounded !== null) {
        const [, major, minor, patch, upper] = bounded;
        assert.ok(
          major !== undefined && minor !== undefined && patch !== undefined && upper !== undefined,
        );
        assert.equal(
          Number(upper),
          Number(major) + 1,
          `Unexpected upper bound in engines.node branch: ${branch}`,
        );
        return `\`${major}.${minor}.${patch}+\` (${major}.x)`;
      }
      const open = /^>=(\d+\.\d+\.\d+)$/u.exec(branch);
      const openVersion = open?.[1];
      assert.ok(openVersion !== undefined, `Unsupported engines.node branch format: ${branch}`);
      return `\`${openVersion}+\``;
    })
    .join(" or ");
}

nodeTest("package metadata keeps Pi entrypoints present and docs aligned with engines.node", () => {
  const pkg = /** @type {unknown} */ (
    JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
  );
  assert.ok(
    isRecord(pkg) &&
      isRecord(pkg.engines) &&
      typeof pkg.engines.node === "string" &&
      isRecord(pkg.pi),
  );
  const expectedSupport = documentedNodeSupport(pkg.engines.node);
  for (const doc of [
    "README.md",
    "docs/reference/local-install.md",
    "docs/reference/cursor-mcp-setup.md",
  ]) {
    const content = readFileSync(resolve(repoRoot, doc), "utf8");
    assert.ok(
      content.includes(expectedSupport),
      `${doc} is out of sync with package.json engines.node (expected ${expectedSupport})`,
    );
  }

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

nodeTest("shipped markdown files contain no broken relative links or heading anchors", () => {
  const files = shippedMarkdownFiles();
  assert.ok(files.length > 0, "Expected at least one shipped markdown file");
  /** @type {Map<string, Set<string>>} */
  const headingCache = new Map();
  /** @type {string[]} */
  const broken = [];
  for (const file of files) {
    const abs = resolve(repoRoot, file);
    const tree = fromMarkdown(readFileSync(abs, "utf8"));
    walkAst(tree, (node) => {
      if (
        (node.type === "link" || node.type === "definition" || node.type === "image") &&
        typeof node.url === "string"
      ) {
        checkRelativeLink(file, abs, node.url, headingCache, broken);
      }
    });
  }
  assert.deepEqual(broken, [], `Broken relative markdown links:\n${broken.join("\n")}`);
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
