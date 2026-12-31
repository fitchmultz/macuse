import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString as mdastToString } from "mdast-util-to-string";
import semver from "semver";
import { visit } from "unist-util-visit";
import { isObject } from "../../lib/guards.mjs";
import { tools } from "../../lib/tools.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const externalSchemes = /^(?:https?:|mailto:|tel:|data:)/iu;

/** @param {string} relPath @returns {Record<string, unknown>} */
function readJson(relPath) {
  const parsed = /** @type {unknown} */ (
    JSON.parse(readFileSync(resolve(repoRoot, relPath), "utf8"))
  );
  assert.ok(isObject(parsed), `Expected JSON object in ${relPath}`);
  return parsed;
}

/** @returns {readonly string[]} */
function listPackedFiles() {
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const parsed = /** @type {unknown} */ (JSON.parse(stdout));
  /** @type {unknown} */
  let entry;
  if (Array.isArray(parsed)) {
    entry = parsed[0];
  } else if (isObject(parsed)) {
    entry = Object.values(parsed)[0];
  }
  assert.ok(isObject(entry) && Array.isArray(entry["files"]), "Unexpected npm pack --json output");
  /** @type {string[]} */
  const files = [];
  for (const item of entry["files"]) {
    if (isObject(item) && typeof item["path"] === "string") {
      files.push(item["path"]);
    }
  }
  return Object.freeze(files.sort((left, right) => left.localeCompare(right)));
}

const shippedFiles = listPackedFiles();

nodeTest("the Pi host probe rejects a non-string package version before loading the host", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "macuse-invalid-host-"));
  writeFileSync(resolve(dir.path, "package.json"), JSON.stringify({ version: 42 }));
  const result = spawnSync(
    process.execPath,
    [resolve(repoRoot, "tools/validate-pi-host.mjs"), dir.path],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /version/iu);
});

/** @param {string} absPath @param {Map<string, Set<string>>} cache @returns {Set<string>} */
function headingSlugsFor(absPath, cache) {
  const cached = cache.get(absPath);
  if (cached !== undefined) {
    return cached;
  }
  const slugger = new GithubSlugger();
  /** @type {Set<string>} */
  const slugs = new Set();
  visit(fromMarkdown(readFileSync(absPath, "utf8")), "heading", (node) => {
    slugs.add(slugger.slug(mdastToString(node, { includeImageAlt: false })));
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

/** @param {readonly semver.Comparator[]} comparators @returns {string} */
function formatEngineBranch(comparators) {
  assert.ok(
    comparators.length === 1 || comparators.length === 2,
    `Unsupported engines.node branch: ${comparators.map((item) => item.value).join(" ")}`,
  );
  const [lower, upper] = comparators;
  assert.ok(lower !== undefined && lower.value !== "", "engines.node must not contain ANY branch");
  assert.equal(lower.operator, ">=", `Expected >= floor in engines.node: ${lower.value}`);
  assert.equal(
    lower.semver.prerelease.length,
    0,
    `Unexpected prerelease floor in engines.node: ${lower.value}`,
  );
  if (upper === undefined) {
    return `\`${lower.semver.version}+\``;
  }
  assert.equal(upper.operator, "<", `Expected < upper bound in engines.node: ${upper.value}`);
  assert.equal(
    upper.semver.major,
    lower.semver.major + 1,
    `Unexpected upper bound major in engines.node: ${upper.value}`,
  );
  assert.equal(upper.semver.minor, 0, `Unexpected upper bound minor: ${upper.value}`);
  assert.equal(upper.semver.patch, 0, `Unexpected upper bound patch: ${upper.value}`);
  return `\`${lower.semver.version}+\` (${lower.semver.major}.x)`;
}

/** @param {string} range @returns {string} */
function documentedNodeSupport(range) {
  const parsed = new semver.Range(range);
  assert.ok(parsed.set.length >= 1, `Invalid engines.node range: ${range}`);
  return parsed.set.map(formatEngineBranch).join(" or ");
}

nodeTest(
  "tool surface enforces exact 5 direct + 3 deferred tools with flat inputs and optional legacy flags",
  () => {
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
    assert.deepEqual(deferred, [
      "macuse_record_start",
      "macuse_record_status",
      "macuse_record_stop",
    ]);

    assert.equal(tools.length, 8);
    for (const spec of tools) {
      assert.equal("oneOf" in spec.inputSchema, false);
      assert.equal("anyOf" in spec.inputSchema, false);
      assert.ok(spec.description.trim().length > 0, `${spec.name} requires a description`);
      assert.equal(spec.inputSchema.type, "object", `${spec.name} must use a plain root object`);
      assert.equal(
        spec.inputSchema.additionalProperties,
        false,
        `${spec.name} must forbid undeclared root properties`,
      );
      assert.ok(isObject(spec.outputSchema), `${spec.name} must declare outputSchema`);
    }

    for (const [name, flag] of /** @type {const} */ ([
      ["macuse_act", "allowMutating"],
      ["macuse_record_start", "allowRecording"],
    ])) {
      const schema = tools.find((spec) => spec.name === name)?.inputSchema;
      assert.ok(schema);
      assert.equal(schema.required.includes(flag), false);
      assert.equal(schema.required.includes("safetyNote"), false);
      assert.equal(schema.properties[flag]?.type, "boolean");
      assert.equal(schema.properties[flag].const, undefined);
      assert.equal(schema.properties["safetyNote"]?.type, "string");
    }
    const act = tools.find((spec) => spec.name === "macuse_act");
    assert.equal(act?.inputSchema.properties["allowFocus"]?.default, false);
    const list = tools.find((spec) => spec.name === "macuse_list");
    assert.equal(list?.inputSchema.properties["includeOffSpace"]?.default, false);
  },
);

nodeTest("package metadata keeps Pi entrypoints shipped and docs aligned with engines.node", () => {
  const pkg = readJson("package.json");
  assert.ok(
    isObject(pkg["engines"]) && typeof pkg["engines"]["node"] === "string" && isObject(pkg["pi"]),
  );
  const expectedSupport = documentedNodeSupport(pkg["engines"]["node"]);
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

  assert.ok(
    Array.isArray(pkg["pi"]["extensions"]) && pkg["pi"]["extensions"].length > 0,
    "package.json pi.extensions must be a non-empty array",
  );
  assert.ok(
    Array.isArray(pkg["pi"]["skills"]) && pkg["pi"]["skills"].length > 0,
    "package.json pi.skills must be a non-empty array",
  );
  const shippedSet = new Set(shippedFiles);
  for (const field of [pkg["pi"]["extensions"], pkg["pi"]["skills"]]) {
    for (const entry of field) {
      assert.ok(typeof entry === "string", "Pi entrypoint must be a string");
      assert.ok(existsSync(resolve(repoRoot, entry)), `Missing Pi entrypoint: ${entry}`);
      const normalized = entry.replace(/^\.\//u, "").replace(/\/$/u, "");
      const isShipped =
        shippedSet.has(normalized) ||
        shippedFiles.some((file) => file.startsWith(`${normalized}/`));
      assert.ok(isShipped, `Pi entrypoint is missing from npm pack tarball: ${normalized}`);
    }
  }
});

nodeTest(
  "Antigravity plugin manifest, workspace skills config, and MCP config stay aligned",
  () => {
    const pkg = readJson("package.json");
    const plugin = readJson(".antigravity-plugin/plugin.json");
    const mcpConfig = readJson("mcp_config.json");
    const skillsConfig = readJson(".agents/skills.json");

    assert.equal(typeof pkg["version"], "string");
    assert.equal(plugin["name"], "macuse");
    assert.equal(plugin["version"], pkg["version"]);
    assert.equal(typeof plugin["logo"], "string");
    assert.ok(existsSync(resolve(repoRoot, String(plugin["logo"]))));

    assert.ok(isObject(mcpConfig["mcpServers"]));
    assert.deepEqual(mcpConfig["mcpServers"]["macuse"], {
      command: "node",
      args: ["${PLUGIN_ROOT}/tools/macuse-mcp.mjs"],
    });

    assert.ok(Array.isArray(skillsConfig["entries"]));
    assert.deepEqual(skillsConfig["entries"], [{ path: "skills" }]);
    assert.ok(existsSync(resolve(repoRoot, "skills/macuse/SKILL.md")));
  },
);

nodeTest("Antigravity loads the entire Macuse skill body", () => {
  // agy 1.6.0: `agy plugin validate --strict .` measures the trimmed body without frontmatter.
  const maxBytes = 24_000;
  const file = "skills/macuse/SKILL.md";
  const skill = readFileSync(resolve(repoRoot, file), "utf8");
  const body = skill.replace(/^---\r?\n.*?\r?\n---\r?\n/su, "").trim();
  const bytes = Buffer.byteLength(body);
  assert.ok(
    bytes <= maxBytes,
    `${file} body is ${bytes} UTF-8 bytes. Trim it to ${maxBytes} bytes or less so Antigravity loads it in full.`,
  );
});

nodeTest("shipped markdown, docs and AGENTS.md have valid relative links and anchors", () => {
  const shippedMarkdown = shippedFiles.filter((file) => file.endsWith(".md"));
  assert.ok(shippedMarkdown.length > 0, "Expected at least one shipped markdown file");
  const files = new Set([
    ...shippedMarkdown,
    "AGENTS.md",
    ...globSync("docs/**/*.md", { cwd: repoRoot }),
  ]);
  /** @type {Map<string, Set<string>>} */
  const headingCache = new Map();
  /** @type {string[]} */
  const broken = [];
  for (const file of files) {
    const abs = resolve(repoRoot, file);
    const tree = fromMarkdown(readFileSync(abs, "utf8"));
    visit(tree, ["link", "definition", "image"], (node) => {
      if ("url" in node && typeof node.url === "string") {
        checkRelativeLink(file, abs, node.url, headingCache, broken);
      }
    });
  }
  assert.deepEqual(broken, [], `Broken relative markdown links:\n${broken.join("\n")}`);
});

nodeTest(
  "durable export, chord Roam plugin manifest, and optional peer dependencies stay aligned",
  () => {
    const pkg = readJson("package.json");
    assert.ok(
      typeof pkg["version"] === "string" &&
        typeof pkg["description"] === "string" &&
        isObject(pkg["exports"]) &&
        isObject(pkg["chord"]) &&
        Array.isArray(pkg["keywords"]) &&
        isObject(pkg["dependencies"]) &&
        isObject(pkg["devDependencies"]) &&
        isObject(pkg["peerDependencies"]) &&
        isObject(pkg["peerDependenciesMeta"]),
    );

    const durableExport = pkg["exports"]["./durable"];
    assert.ok(
      isObject(durableExport) &&
        typeof durableExport["types"] === "string" &&
        typeof durableExport["import"] === "string",
      'package.json exports["./durable"] must declare string types and import targets',
    );

    const shippedSet = new Set(shippedFiles);
    for (const target of [durableExport["types"], durableExport["import"]]) {
      assert.ok(
        existsSync(resolve(repoRoot, target)),
        `Missing ./durable export target: ${target}`,
      );
      const normalized = target.replace(/^\.\//u, "");
      assert.ok(
        shippedSet.has(normalized),
        `./durable export target is missing from npm pack tarball: ${normalized}`,
      );
    }

    assert.ok(
      Array.isArray(pkg["chord"]["plugins"]) && pkg["chord"]["plugins"].includes("roam"),
      'package.json chord.plugins must include "roam"',
    );
    assert.ok(
      pkg["keywords"].includes("pi-roam-plugin"),
      'package.json keywords must include "pi-roam-plugin"',
    );

    for (const peer of ["@earendil-works/pi-durable", "@earendil-works/pi-roam"]) {
      assert.equal(pkg["peerDependencies"][peer], "*", `${peer} must accept the host version`);
      /** @type {unknown} */
      const meta = pkg["peerDependenciesMeta"][peer];
      assert.ok(
        isObject(meta) && meta["optional"] === true,
        `package.json peerDependenciesMeta[${peer}].optional must be true`,
      );
      assert.equal(
        Object.hasOwn(pkg["dependencies"], peer),
        false,
        `${peer} must not be in dependencies`,
      );
      const devVersion = pkg["devDependencies"][peer];
      assert.ok(
        typeof devVersion === "string" && semver.valid(devVersion) !== null,
        `${peer} must be pinned to an exact semver version in devDependencies for type checking`,
      );
    }

    assert.ok(existsSync(resolve(repoRoot, "roam/plugin.json")), "Missing roam/plugin.json");
    assert.deepEqual(
      ["plugin.json", "README.md", "own.ts", "server.ts", "worker.ts", "web.tsx"].filter(
        (file) => !shippedSet.has(`roam/${file}`),
      ),
      [],
      "Missing Roam files in npm pack tarball",
    );

    const roamManifest = readJson("roam/plugin.json");
    assert.equal(roamManifest["name"], "fitchmultz.macuse");
    assert.equal(roamManifest["version"], pkg["version"]);
    assert.equal(roamManifest["description"], pkg["description"]);
    assert.equal(roamManifest["default"], "on");

    const roamReadme = readFileSync(resolve(repoRoot, "roam/README.md"), "utf8");
    const [firstBlock, secondBlock] = fromMarkdown(roamReadme).children;
    assert.ok(
      firstBlock !== undefined && firstBlock.type === "heading" && firstBlock.depth === 1,
      "roam/README.md must start with a level-1 heading",
    );
    assert.equal(mdastToString(firstBlock).trim(), "Macuse");
    assert.ok(
      secondBlock !== undefined &&
        secondBlock.type === "paragraph" &&
        mdastToString(secondBlock).trim().length > 0,
      "roam/README.md must follow # Macuse with a non-heading paragraph",
    );
  },
);
