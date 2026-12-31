import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { RuleTester } from "oxlint/plugins-dev";
import { isObject } from "../../lib/guards.mjs";
import plugin from "../oxlint-suppressions-plugin.mjs";

const oxlint = fileURLToPath(new URL("../../node_modules/.bin/oxlint", import.meta.url));
const pluginPath = fileURLToPath(new URL("../oxlint-suppressions-plugin.mjs", import.meta.url));
const compilerMessage = /TypeScript suppression comments are forbidden here/u;
const lintMessage = /Only \/\/ oxlint-disable-next-line <rule> -- <reason> is allowed/u;

nodeTest(
  "the compiler suppression policy distinguishes directives from prose and type tests",
  () => {
    const rule = plugin.rules["no-disables"];
    assert.ok(rule);
    new RuleTester({ languageOptions: { sourceType: "module" } }).run("no-disables", rule, {
      valid: [
        {
          filename: "tools/clean.mjs",
          code: "#!/usr/bin/env node\n// @ts-check\n// Mentions @ts-ignore and eslint-disable in prose.\nexport const text = `// oxlint-disable\n// @TS-NOCHECK`;",
        },
        {
          filename: "tools/type-assertions.test-d.ts",
          code: "// @ts-expect-error Invalid string.\nexport const a: number = '';\n/*\n * @ts-expect-error Invalid boolean.\n */\nexport const b: number = false;",
        },
      ],
      invalid: /** @type {const} */ ([
        ["fixture.mjs", "// @ts-expect-error A checked JavaScript error."],
        ["fixture.jsx", "// @ts-expect-error A checked JSX error."],
        ["fixture.ts", "/// @TS-NOCHECK"],
        ["fixture.mjs", "/*\n * @ts-ignore\n */"],
        ["fixture.ts", "//\ufeff@ts-ignore"],
        ["fixture.ts", "//\ufeff@ts-expect-error Hidden directive."],
        ["fixture.test-d.ts", "/*\n\ufeff * @ts-expect-error Hidden directive.\n */"],
        ["fixture.tsx", "/*\u2028 * \ufeff@ts-expect-error Hidden directive. */"],
        [
          "fixture.mts",
          "/*\n * @ts-expect-error First line.\n * \ufeff@ts-expect-error Second line.\n */",
        ],
      ]).map(([filename, comment]) => ({
        filename: `tools/${filename}`,
        code: `${comment}\nexport const x = 1;`,
        errors: [{ message: compilerMessage }],
      })),
    });
  },
);

nodeTest("suppression directives require a justified single-rule next-line exception", () => {
  const rule = plugin.rules["no-disables"];
  assert.ok(rule);
  const tester = new RuleTester({ languageOptions: { sourceType: "module" } });
  for (const comment of [
    "// eslint-disable-next-line no-var -- Reason.",
    "// eslint-enable no-var",
    "// oxlint-disable no-var -- Reason.",
    "// oxlint-disable-line no-var -- Reason.",
    "/*\n * oxlint-disable-next-line no-var -- Reason.\n */",
    "// oxlint-disable-next-line no-var, no-debugger -- Reason.",
    "// oxlint-disable-next-line no-var, -- Reason.",
    "// oxlint-disable-next-line no-var --- Reason.",
    "// oxlint-disable-next-line no-var --   ",
    "// oxlint-disable-next-line -- Blanket with reason.",
    "// oxlint-disable-next-line * -- Blanket exception.",
    "// oxlint-disable-next-line repo-policy/no-nested-node-test -- Policy exception.",
    "// oxlint-disable-next-line no-nested-node-test -- Unqualified policy exception.",
    "// \ufeffoxlint-disable-next-line no-var -- Leading FEFF.",
  ]) {
    assert.throws(
      () =>
        tester.run("no-disables", rule, {
          valid: [{ filename: "tools/fixture.mjs", code: `${comment}\nexport const x = 1;` }],
          invalid: [],
        }),
      lintMessage,
      comment,
    );
  }
});

nodeTest("Oxlint honors justified exceptions without letting them hide policy checks", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "macuse-oxlint-"));
  const cwd = fixture.path;
  writeFileSync(
    join(cwd, ".oxlintrc.json"),
    JSON.stringify({
      plugins: ["eslint", "typescript"],
      jsPlugins: [pluginPath],
      options: { respectEslintDisableDirectives: false, reportUnusedDisableDirectives: "error" },
      rules: {
        "no-var": "error",
        "typescript/ban-ts-comment": ["error", { "ts-expect-error": true }],
        "repo-policy/no-disables": "error",
      },
    }),
  );
  const compilerDirective =
    "// @ts-expect-error Suppressed compiler error.\nexport const x: number = '';";
  for (const [filename, code, expected] of /** @type {const} */ ([
    [
      "fixture.mjs",
      "// oxlint-disable-next-line no-var -- Fixture checks legacy syntax.\nexport var x = 1;",
      undefined,
    ],
    ["fixture.mjs", "export var x = 1;", /eslint\(no-var\)/u],
    [
      "fixture.mjs",
      "// oxlint-disable-next-line repo-policy/no-disables -- Forbidden.\nexport const x = 1;",
      lintMessage,
    ],
    ["fixture.ts", compilerDirective, /typescript\(ban-ts-comment\)/u],
    [
      "fixture.ts",
      compilerDirective.replace("@ts-expect-error", "\ufeff@ts-expect-error"),
      compilerMessage,
    ],
    ...[
      "typescript/ban-ts-comment",
      "@typescript-eslint/ban-ts-comment",
      "ban-ts-comment",
      "typescript/ban-ts-comment--",
    ].map(
      (rule) =>
        /** @type {const} */ ([
          "fixture.ts",
          `// oxlint-disable-next-line ${rule} -- Bypass.\n${compilerDirective}`,
          lintMessage,
        ]),
    ),
  ])) {
    writeFileSync(join(cwd, filename), `${code}\n`);
    const { status, stdout, stderr } = spawnSync(oxlint, ["--format=json", filename], {
      cwd,
      encoding: "utf8",
    });
    const output = `${stdout}${stderr}`;
    if (expected === undefined) {
      assert.equal(status, 0, output);
    } else {
      assert.notEqual(status, 0, code);
      assert.match(output, expected, code);
    }
  }
});

nodeTest("nodeTest permits module registrations and requires t.test for subtests", () => {
  const filename = "tools/tests/example.test.mjs";
  const rule = plugin.rules["no-nested-node-test"];
  assert.ok(rule);
  new RuleTester({ languageOptions: { sourceType: "module" } }).run("no-nested-node-test", rule, {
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
        'Reflect["apply"](nodeTest, null, ["child", () => 1])',
        'nodeTest["only"]["call"](null, "child", () => 1)',
        'nodeTest.todo.bind(null)("child", () => 1)',
      ].map((call) => `export function register() { ${call}; }`),
    ].map((code) => ({
      filename,
      code,
      errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
    })),
  });
});

nodeTest("type-aware lint exempts only registered nodeTest promises, not subtest promises", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "macuse-node-test-"));
  const dir = fixture.path;
  symlinkSync(
    fileURLToPath(new URL("../../node_modules", import.meta.url)),
    join(dir, "node_modules"),
    "dir",
  );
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
  assert.deepEqual(
    lines.toSorted((a, b) => Number(a) - Number(b)),
    [3, 4],
    output,
  );
});
