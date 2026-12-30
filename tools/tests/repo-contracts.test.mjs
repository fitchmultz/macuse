import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import GithubSlugger from "github-slugger";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString as mdastToString } from "mdast-util-to-string";
import semver from "semver";
import { visit } from "unist-util-visit";
import { MacuseSession } from "../../lib/macuse-session.mjs";
import { tools } from "../../lib/tools.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const externalSchemes = /^(?:https?:|mailto:|tel:|data:)/iu;

nodeTest("the Pi host probe rejects a non-string package version before loading the host", (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "macuse-invalid-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(resolve(dir, "package.json"), JSON.stringify({ version: 42 }));
  assert.throws(
    () =>
      execFileSync(process.execPath, [resolve(repoRoot, "tools/validate-pi-host.mjs"), dir], {
        stdio: "pipe",
      }),
    /Host package\.json version must be a string/u,
  );
});

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @returns {string[]} */
function packedFiles() {
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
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
  assert.ok(isRecord(entry) && Array.isArray(entry["files"]), "Unexpected npm pack --json output");
  /** @type {string[]} */
  const files = [];
  for (const item of entry["files"]) {
    if (isRecord(item) && typeof item["path"] === "string") {
      files.push(item["path"]);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

/** @returns {string[]} */
function shippedMarkdownFiles() {
  return packedFiles().filter((file) => file.endsWith(".md"));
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
      assert.ok(isRecord(spec.outputSchema), `${spec.name} must declare outputSchema`);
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
    assert.ok(act);
    assert.equal(act.inputSchema.properties["allowFocus"]?.default, false);
    for (const instruction of [
      "background AX/window events first (default allowFocus: false)",
      "Honor no-focus requests",
      "If authorized work needs brief focus, set top-level allowFocus: true without asking again",
      "A focus change alone isn't a failure; verify the result and continue",
      "No silent tab switches or foreground",
      "native AX separately",
      "page_show",
      "page_return",
      "visibilityState",
      "documentHasFocus",
      "page_enter_code",
    ]) {
      assert.ok(act.description.includes(instruction), instruction);
    }
    const list = tools.find((spec) => spec.name === "macuse_list");
    assert.equal(list?.inputSchema.properties["includeOffSpace"]?.default, false);
  },
);

nodeTest("package metadata keeps Pi entrypoints shipped and docs aligned with engines.node", () => {
  const pkg = /** @type {unknown} */ (
    JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
  );
  assert.ok(
    isRecord(pkg) &&
      isRecord(pkg["engines"]) &&
      typeof pkg["engines"]["node"] === "string" &&
      isRecord(pkg["pi"]),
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
  const shipped = packedFiles();
  const shippedSet = new Set(shipped);
  /** @type {string[]} */
  const paths = [];
  for (const field of [pkg["pi"]["extensions"], pkg["pi"]["skills"]]) {
    for (const entry of field) {
      assert.ok(typeof entry === "string", "Pi entrypoint must be a string");
      paths.push(entry);
    }
  }
  for (const entry of paths) {
    assert.ok(existsSync(resolve(repoRoot, entry)), `Missing Pi entrypoint: ${entry}`);
    const normalized = entry.replace(/^\.\//u, "").replace(/\/$/u, "");
    const isShipped =
      shippedSet.has(normalized) || shipped.some((file) => file.startsWith(`${normalized}/`));
    assert.ok(isShipped, `Pi entrypoint is missing from npm pack tarball: ${normalized}`);
  }
});

nodeTest(
  "Antigravity plugin manifest, workspace skills config, and MCP config stay aligned",
  () => {
    const pkg = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
    );
    const plugin = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(repoRoot, ".antigravity-plugin/plugin.json"), "utf8"))
    );
    const mcpConfig = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(repoRoot, "mcp_config.json"), "utf8"))
    );
    const skillsConfig = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(repoRoot, ".agents/skills.json"), "utf8"))
    );

    assert.ok(isRecord(pkg) && typeof pkg["version"] === "string");
    assert.ok(isRecord(plugin));
    assert.equal(plugin["name"], "macuse");
    assert.equal(plugin["version"], pkg["version"]);
    assert.equal(typeof plugin["logo"], "string");
    assert.ok(existsSync(resolve(repoRoot, String(plugin["logo"]))));

    assert.ok(isRecord(mcpConfig) && isRecord(mcpConfig["mcpServers"]));
    assert.deepEqual(mcpConfig["mcpServers"]["macuse"], {
      command: "node",
      args: ["${PLUGIN_ROOT}/tools/macuse-mcp.mjs"],
    });

    assert.ok(isRecord(skillsConfig) && Array.isArray(skillsConfig["entries"]));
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

nodeTest("macuse-config supports antigravity and merges into existing mcp_config.json", () => {
  const configBin = resolve(repoRoot, "tools/macuse-config.mjs");
  for (const client of ["antigravity", "cursor", "claude-desktop", "claude-code", "generic"]) {
    const stdout = execFileSync(process.execPath, [configBin, client, "--pretty"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    const parsed = /** @type {unknown} */ (JSON.parse(stdout));
    assert.ok(
      isRecord(parsed) &&
        isRecord(parsed["mcpServers"]) &&
        isRecord(parsed["mcpServers"]["macuse"]),
    );
    assert.equal(parsed["mcpServers"]["macuse"]["command"], process.execPath);
    if (client === "claude-code") {
      assert.equal(parsed["mcpServers"]["macuse"]["type"], "stdio");
    }
  }
  const codexStdout = execFileSync(process.execPath, [configBin, "codex"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.match(codexStdout, /^\[mcp_servers\.macuse\]\n/u);
  assert.match(codexStdout, /\[mcp_servers\.macuse\.env\]\nMACUSE_CWD = /u);

  const dir = mkdtempSync(resolve(tmpdir(), "macuse-config-"));
  try {
    const outPath = resolve(dir, "mcp_config.json");
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          mcpServers: {
            existing: { command: "npx", args: ["-y", "existing-mcp"] },
          },
          extraKey: true,
        },
        null,
        2,
      ),
    );
    execFileSync(process.execPath, [configBin, "antigravity", "--out", outPath], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    const merged = /** @type {unknown} */ (JSON.parse(readFileSync(outPath, "utf8")));
    assert.ok(isRecord(merged) && isRecord(merged["mcpServers"]));
    assert.equal(merged["extraKey"], true);
    assert.deepEqual(merged["mcpServers"]["existing"], {
      command: "npx",
      args: ["-y", "existing-mcp"],
    });
    assert.ok(isRecord(merged["mcpServers"]["macuse"]));
    assert.equal(merged["mcpServers"]["macuse"]["command"], process.execPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

nodeTest("macuse-config preserves custom server fields when refreshing launch settings", () => {
  const configBin = resolve(repoRoot, "tools/macuse-config.mjs");
  const dir = mkdtempSync(resolve(tmpdir(), "macuse-config-"));
  try {
    const outPath = resolve(dir, "mcp_config.json");
    const helperDir = resolve(dir, "custom-helper");
    writeFileSync(
      outPath,
      JSON.stringify({
        mcpServers: {
          macuse: {
            command: "old-node",
            args: ["old-macuse-mcp.mjs"],
            env: { MACUSE_HELPER_DIR: helperDir, MACUSE_CWD: "old-cwd" },
            disabled: true,
          },
        },
      }),
    );
    execFileSync(process.execPath, [configBin, "antigravity", "--out", outPath, "--cwd", dir]);
    const merged = /** @type {unknown} */ (JSON.parse(readFileSync(outPath, "utf8")));
    assert.deepEqual(merged, {
      mcpServers: {
        macuse: {
          command: process.execPath,
          args: [resolve(repoRoot, "tools/macuse-mcp.mjs")],
          env: { MACUSE_HELPER_DIR: helperDir, MACUSE_CWD: dir },
          disabled: true,
        },
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

nodeTest("shipped markdown, docs and AGENTS.md have valid relative links and anchors", () => {
  const files = shippedMarkdownFiles();
  assert.ok(files.length > 0, "Expected at least one shipped markdown file");
  files.push("AGENTS.md", ...globSync("docs/**/*.md", { cwd: repoRoot }));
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
      windowId: 1,
      actions: [{ type: "sleep", ms: 10 }, { type: "key" }],
    });
    assert.equal(nativeCalls, 0);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.outcome, "not_dispatched");
    assert.equal(result.structuredContent.dispatched, false);
    assert.equal(result.structuredContent.completedCount, 0);
  },
);

nodeTest(
  "durable export, chord Roam plugin manifest, and optional peer dependencies stay aligned",
  () => {
    const pkg = /** @type {unknown} */ (
      JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
    );
    assert.ok(
      isRecord(pkg) &&
        typeof pkg["version"] === "string" &&
        typeof pkg["description"] === "string" &&
        isRecord(pkg["exports"]) &&
        isRecord(pkg["chord"]) &&
        Array.isArray(pkg["keywords"]) &&
        isRecord(pkg["dependencies"]) &&
        isRecord(pkg["devDependencies"]) &&
        isRecord(pkg["peerDependencies"]) &&
        isRecord(pkg["peerDependenciesMeta"]),
    );

    const durableExport = pkg["exports"]["./durable"];
    assert.ok(
      isRecord(durableExport) &&
        typeof durableExport["types"] === "string" &&
        typeof durableExport["import"] === "string",
      'package.json exports["./durable"] must declare string types and import targets',
    );

    const shipped = packedFiles();
    const shippedSet = new Set(shipped);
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
        isRecord(meta) && meta["optional"] === true,
        `package.json peerDependenciesMeta[${peer}].optional must be true`,
      );
      assert.equal(
        Object.hasOwn(pkg["dependencies"], peer),
        false,
        `${peer} must not be in dependencies`,
      );
      assert.equal(
        pkg["devDependencies"][peer],
        "1.12.0",
        `${peer} must be pinned for type checking`,
      );
    }

    const roamManifestPath = resolve(repoRoot, "roam/plugin.json");
    assert.ok(existsSync(roamManifestPath), "Missing roam/plugin.json");
    assert.deepEqual(
      ["plugin.json", "README.md", "own.ts", "server.ts", "worker.ts", "web.tsx"].filter(
        (file) => !shippedSet.has(`roam/${file}`),
      ),
      [],
      "Missing Roam files in npm pack tarball",
    );

    const roamManifest = /** @type {unknown} */ (
      JSON.parse(readFileSync(roamManifestPath, "utf8"))
    );
    assert.ok(isRecord(roamManifest));
    assert.equal(roamManifest["name"], "fitchmultz.macuse");
    assert.equal(roamManifest["version"], pkg["version"]);
    assert.equal(roamManifest["description"], pkg["description"]);
    assert.equal(roamManifest["default"], "on");

    const roamPluginTs = readFileSync(resolve(repoRoot, "roam/plugin.ts"), "utf8");
    assert.match(
      roamPluginTs,
      /\bplugin\(\s*["']fitchmultz\.macuse["']\s*\)/u,
      'roam/plugin.ts must declare plugin("fitchmultz.macuse")',
    );

    const roamReadme = readFileSync(resolve(repoRoot, "roam/README.md"), "utf8");
    const readmeTree = fromMarkdown(roamReadme);
    const [firstBlock, secondBlock] = readmeTree.children;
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
