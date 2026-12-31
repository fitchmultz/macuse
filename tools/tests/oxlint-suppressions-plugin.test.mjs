import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { RuleTester } from "oxlint/plugins-dev";
import { isObject } from "../../lib/guards.mjs";
import plugin from "../oxlint-suppressions-plugin.mjs";

const oxlint = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));
const nodeModules = fileURLToPath(new URL("../../node_modules", import.meta.url));
const pluginPath = fileURLToPath(new URL("../oxlint-suppressions-plugin.mjs", import.meta.url));
const compilerMessage = /TypeScript suppression comments are forbidden here/;
const lintMessage = /Only \/\/ oxlint-disable-next-line <rule> -- <reason> is allowed/;

/** @param {string} name @returns {import("@oxlint/plugins").Rule} */
function pluginRule(name) {
  const rule = plugin.rules[name];
  if (rule === undefined) {
    throw new Error(`Missing plugin rule: ${name}`);
  }
  return rule;
}

/** @returns {NodeJS.ProcessEnv} */
function plainOxlintEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, NO_COLOR: "1" };
  delete env["CI"];
  delete env["GITHUB_ACTIONS"];
  delete env["FORCE_COLOR"];
  delete env["CLICOLOR_FORCE"];
  return env;
}

nodeTest(
  "suppression rule distinguishes TS directives from literals and allows TS type tests",
  () => {
    new RuleTester({ languageOptions: { sourceType: "module" } }).run(
      "no-disables",
      pluginRule("no-disables"),
      {
        valid: [
          {
            filename: "tools/clean.mjs",
            code: [
              "#!/usr/bin/env node",
              "// @ts-check",
              "// Mentions @ts-ignore and eslint-disable in prose.",
              'export const text = "// oxlint-disable";',
              "export const template = `// eslint-disable\n// @TS-NOCHECK`;",
            ].join("\n"),
          },
          {
            filename: "tools/clean.ts",
            code: "// Mentions \ufeff@ts-expect-error in prose.\nexport const ok = 1;",
          },
          {
            filename: "tools/fixture.test-d.ts",
            code: "// @ts-expect-error Invalid input must remain an error.\nexport const n: number = '';",
          },
          {
            filename: "tools/fixture-block.test-d.ts",
            code: "/*\n * @ts-expect-error Invalid input must remain an error.\n */\nexport const n: number = '';",
          },
        ],
        invalid: [
          ...["mjs", "ts"].flatMap((extension) =>
            [
              "// @TS-IGNORE",
              "/// @TS-NOCHECK",
              "// \ufeff@ts-ignore",
              "/// \ufeff@ts-nocheck",
              "/*\n * @ts-ignore\n */",
              "/* @ts-nocheck */",
            ].map((comment) => ({
              filename: `tools/reject.${extension}`,
              code: `${comment}\nexport const x = 1;`,
              errors: [{ message: compilerMessage }],
            })),
          ),
          ...["mjs", "cjs", "js", "jsx"].map((extension) => ({
            filename: `tools/checked.${extension}`,
            code: "// @ts-expect-error A JavaScript error.\nexport const x = 1;",
            errors: [{ message: compilerMessage }],
          })),
          ...["ts", "tsx", "mts", "cts", "test-d.ts"].flatMap((extension) =>
            [
              "//\ufeff@ts-expect-error Hidden directive.",
              "// \ufeff@ts-expect-error Hidden directive.",
              "/// \ufeff@ts-expect-error Hidden directive.",
              "/* \ufeff@ts-expect-error Hidden directive. */",
              "/** \ufeff@ts-expect-error Hidden directive. */",
              "/*\n * \ufeff@ts-expect-error Hidden directive.\n */",
              "/*\n\ufeff * @ts-expect-error Hidden directive.\n */",
              "/*\u2028 * \ufeff@ts-expect-error Hidden directive. */",
              "/*\n * @ts-expect-error First line.\n * \ufeff@ts-expect-error Second line.\n */",
            ].map((comment) => ({
              filename: `tools/feff.${extension}`,
              code: `${comment}\nexport const x = 1;`,
              errors: [{ message: compilerMessage }],
            })),
          ),
        ],
      },
    );
  },
);

nodeTest(
  "Oxlint accepts one justified next-line rule and cannot suppress the policy check",
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "macuse-oxlint-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(
      join(cwd, ".oxlintrc.json"),
      JSON.stringify({
        plugins: ["eslint", "typescript"],
        jsPlugins: [pluginPath],
        options: { respectEslintDisableDirectives: false, reportUnusedDisableDirectives: "error" },
        rules: {
          "no-var": "error",
          "typescript/ban-ts-comment": [
            "error",
            {
              "ts-check": false,
              "ts-expect-error": true,
              "ts-ignore": true,
              "ts-nocheck": true,
            },
          ],
          "repo-policy/no-disables": "error",
        },
      }),
    );
    /** @param {string} code @param {string} [filename] */
    function lint(code, filename = "fixture.mjs") {
      writeFileSync(join(cwd, filename), `${code}\n`);
      const { status, stdout, stderr } = spawnSync(oxlint, ["--format=default", filename], {
        cwd,
        encoding: "utf8",
        env: plainOxlintEnv(),
      });
      return { status, output: `${stdout}${stderr}` };
    }

    const allowed = lint(
      "// oxlint-disable-next-line no-var -- Fixture checks legacy syntax.\nexport var x = 1;",
    );
    assert.equal(allowed.status, 0, allowed.output);
    const bare = lint("export var x = 1;");
    assert.equal(bare.status, 1, bare.output);
    assert.match(bare.output, /eslint\(no-var\)/u);
    const selfTargeted = lint(
      "// oxlint-disable-next-line repo-policy/no-disables -- Forbidden.\nexport const x = 1;",
    );
    assert.notEqual(selfTargeted.status, 0, selfTargeted.output);
    assert.match(selfTargeted.output, lintMessage);

    const plainTsExpectError = lint(
      "// @ts-expect-error Plain suppression.\nexport const x: number = 1;",
      "fixture.ts",
    );
    assert.equal(plainTsExpectError.status, 1, plainTsExpectError.output);
    assert.match(plainTsExpectError.output, /typescript\(ban-ts-comment\)/u);

    for (const bypass of [
      "// oxlint-disable-next-line typescript/ban-ts-comment -- Bypass.\n// @ts-expect-error Hidden type error.\nexport const x: number = 1;",
      "// oxlint-disable-next-line @typescript-eslint/ban-ts-comment -- Bypass.\n// @ts-expect-error Hidden type error.\nexport const x: number = 1;",
      "// oxlint-disable-next-line ban-ts-comment -- Bypass.\n// @ts-expect-error Hidden type error.\nexport const x: number = 1;",
      "// oxlint-disable-next-line typescript/ban-ts-comment-- -- Bypass.\n// @ts-expect-error Hidden type error.\nexport const x: number = 1;",
    ]) {
      const result = lint(bypass, "fixture.ts");
      assert.notEqual(result.status, 0, result.output);
      assert.match(result.output, lintMessage);
    }

    const feffTsExpectError = lint(
      "// \ufeff@ts-expect-error Hidden with FEFF.\nexport const x: number = 1;",
      "fixture.ts",
    );
    assert.equal(feffTsExpectError.status, 1, feffTsExpectError.output);
    assert.match(feffTsExpectError.output, compilerMessage);
  },
);

nodeTest("suppression rule rejects unsupported directives and missing reasons", () => {
  const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
  for (const comment of [
    "// eslint-disable no-var",
    "// eslint-disable-next-line no-var -- Reason.",
    "// eslint-disable-line no-var -- Reason.",
    "// eslint-enable",
    "// eslint-enable no-var",
    "// oxlint-disable no-var -- Reason.",
    "// oxlint-enable no-var",
    "// oxlint-disable-line no-var -- Reason.",
    "/* oxlint-disable-next-line no-var -- Reason. */",
    "/*\n * oxlint-disable-next-line no-var -- Reason.\n */",
    "// oxlint-disable-next-line no-var, no-debugger -- Reason.",
    "// oxlint-disable-next-line no-var no-debugger -- Reason.",
    "// oxlint-disable-next-line no-var, -- Reason.",
    "// oxlint-disable-next-line no-var --- Reason.",
    "// oxlint-disable-next-line no-var-- -- Malformed separator suffix.",
    "// oxlint-disable-next-line no-var",
    "// oxlint-disable-next-line no-var --   ",
    "// oxlint-disable-next-line",
    "// oxlint-disable-next-line -- Blanket with reason.",
    "// oxlint-disable-next-line * -- Blanket exception.",
    "// oxlint-disable-next-line repo-policy/no-disables -- Self-targeted exception.",
    "// oxlint-disable-next-line repo-policy/no-nested-node-test -- Policy exception.",
    "// oxlint-disable-next-line no-disables -- Unqualified self-disable.",
    "// oxlint-disable-next-line no-nested-node-test -- Unqualified policy disable.",
    "// oxlint-disable-next-line ban-ts-comment -- Compiler comment bypass.",
    "// oxlint-disable-next-line typescript/ban-ts-comment -- Compiler comment bypass.",
    "// oxlint-disable-next-line @typescript-eslint/ban-ts-comment -- Compiler comment bypass.",
    "// oxlint-disable-next-line compiler-comments/ban-ts-comment -- Compiler comment bypass.",
    "// oxlint-disable-next-line typescript/ban-ts-comment-- -- Separator spoof.",
    "// \ufeffoxlint-disable-next-line no-var -- Leading FEFF.",
  ]) {
    assert.throws(
      () =>
        tester.run("no-disables", pluginRule("no-disables"), {
          valid: [{ filename: "tools/fixture.mjs", code: `${comment}\nexport const x = 1;` }],
          invalid: [],
        }),
      lintMessage,
      comment,
    );
  }
});

nodeTest("nodeTest permits module registrations and requires t.test for subtests", () => {
  const filename = "tools/tests/example.test.mjs";
  new RuleTester({ languageOptions: { sourceType: "module" } }).run(
    "no-nested-node-test",
    pluginRule("no-nested-node-test"),
    {
      valid: [
        'nodeTest("outer", (t) => { return t.test("child", () => 1); });',
        'nodeTest.skip("outer", () => 1);',
        'const snippet = `nodeTest("outer", () => { nodeTest("child", () => 1); });`;',
      ].map((code) => ({ filename, code })),
      invalid: [
        'nodeTest("outer", () => { nodeTest("child", () => 1); });',
        'nodeTest("outer", () => { (0, nodeTest.skip)("child", () => 1); });',
        'nodeTest(nodeTest("child", () => 1), () => 1);',
        ...[
          'nodeTest("child", () => 1)',
          'nodeTest?.("child", () => 1)',
          'nodeTest.call(null, "child", () => 1)',
          'nodeTest["apply"](null, ["child", () => 1])',
          'Reflect.apply(nodeTest, null, ["child", () => 1])',
          'Reflect["apply"](nodeTest, null, ["child", () => 1])',
          'nodeTest.only.call(null, "child", () => 1)',
          'nodeTest["only"]["call"](null, "child", () => 1)',
          'nodeTest.skip.apply(null, ["child", () => 1])',
          'nodeTest.todo.bind(null)("child", () => 1)',
        ].map((call) => `export function register() { ${call}; }`),
      ].map((code) => ({
        filename,
        code,
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      })),
    },
  );
});

nodeTest("type-aware lint exempts only registered nodeTest promises, not subtest promises", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "macuse-node-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(nodeModules, join(dir, "node_modules"), "dir");
  const config = join(dir, ".oxlintrc.json");
  writeFileSync(
    config,
    JSON.stringify({
      jsPlugins: [pluginPath],
      options: { typeAware: true },
      rules: {
        "repo-policy/no-nested-node-test": "error",
        "typescript/no-floating-promises": [
          "error",
          {
            allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["nodeTest"] }],
          },
        ],
      },
    }),
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        module: "NodeNext",
        target: "ES2025",
        types: ["node"],
      },
      files: ["fixture.test.mjs"],
    }),
  );
  const source = join(dir, "fixture.test.mjs");
  writeFileSync(
    source,
    [
      'import nodeTest from "node:test";',
      'nodeTest("outer", (t) => {',
      '  t.test("floating subtest", () => {});',
      '  Promise.resolve("unrelated floating promise");',
      '  return t.test("returned subtest", () => {});',
      "});",
    ].join("\n"),
  );
  const { status, stdout, stderr } = spawnSync(oxlint, ["-c", config, "--format=json", source], {
    cwd: dir,
    encoding: "utf8",
    env: plainOxlintEnv(),
  });
  const output = `${stdout}${stderr}`;
  assert.equal(status, 1, output);
  /** @type {unknown} */
  const parsed = JSON.parse(stdout);
  assert.ok(isObject(parsed) && Array.isArray(parsed["diagnostics"]), output);
  const lines = parsed["diagnostics"]
    .filter((entry) => isObject(entry) && entry["code"] === "typescript(no-floating-promises)")
    .map((entry) => {
      if (!isObject(entry) || !Array.isArray(entry["labels"])) {
        return -1;
      }
      /** @type {unknown} */
      const first = entry["labels"][0];
      if (!isObject(first) || !isObject(first["span"])) {
        return -1;
      }
      return first["span"]["line"];
    });
  assert.deepEqual(lines, [3, 4], output);
});
