import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";
import { RuleTester } from "oxlint/plugins-dev";
import { parseManifestSite } from "../engineering-policy-directives.mjs";
import plugin from "../oxlint-suppressions-plugin.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const oxlintBin = join(repoRoot, "node_modules", ".bin", "oxlint");

/** @param {string} dir */
function writeManifestFixture(dir) {
  mkdirSync(join(dir, "configs"), { recursive: true });
  mkdirSync(join(dir, "docs", "reference"), { recursive: true });
  writeFileSync(
    join(dir, "configs", "engineering-directive-sites.json"),
    `${JSON.stringify(
      [
        {
          path: "tools/example.mjs",
          rule: "no-param-reassign",
          id: "QX-900",
          owner: "guarded",
          conditions: [],
          operation: "value = 1;",
        },
        {
          path: "lib/example.mjs",
          rule: "no-param-reassign",
          id: "QX-901",
          owner: "apply",
          conditions: ["flag"],
          operation: "value.field = 1;",
        },
        {
          path: "lib/before.mjs",
          rule: "max-params",
          id: "QX-902",
          owner: "module",
          conditions: [],
          operation: "function manyParams(a, b, c, d, e) {",
        },
        {
          path: "lib/nested.mjs",
          rule: "max-params",
          id: "QX-903",
          owner: "first",
          conditions: [],
          operation: "function helper(a, b, c, d, e) {",
        },
        {
          path: "lib/nested.mjs",
          rule: "max-params",
          id: "QX-903",
          owner: "second",
          conditions: [],
          operation: "function helper(a, b, c, d, e) {",
        },
      ],
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(dir, "docs", "reference", "engineering-standard-records.md"),
    "```md\n### QX-990: Fenced heading must not authorize\n```\n### QX-900: Fixture exception\n### QX-901: Class method branch exception\n### QX-902: Before-function exception\n### QX-903: Nested-function owner exception\n",
  );
}

/** @param {string} workspace @param {string} relativePath @param {string} source */
function runOxlintOnFile(workspace, relativePath, source) {
  const fullPath = join(workspace, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, source);
  const result = spawnSync(oxlintBin, ["--deny-warnings", "--format=default", relativePath], {
    cwd: workspace,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

nodeTest("RuleTester verifies no-disables across strings, JS TS-comments, and QX sites", (t) => {
  const manifestDir = mkdtempSync(join(tmpdir(), "macuse-ruletester-"));
  t.after(() => rmSync(manifestDir, { recursive: true, force: true }));
  writeManifestFixture(manifestDir);

  const noDisables = plugin.rules["no-disables"];
  const ruleTester = new RuleTester({
    languageOptions: { sourceType: "module" },
  });

  const guardedFixture = [
    "export function guarded(value) {",
    "  // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
    "  value = 1;",
    "}",
  ].join("\n");

  ruleTester.run("no-disables", noDisables, {
    valid: [
      {
        name: "clean module",
        cwd: manifestDir,
        filename: "tools/clean.mjs",
        code: "export const clean = 1;\n",
      },
      {
        name: "directives inside string and template literals are ignored",
        cwd: manifestDir,
        filename: "tools/strings.mjs",
        code: [
          'export const a = "oxlint-disable-next-line no-eval";',
          "export const b = `// oxlint-disable no-var\n// eslint-disable\n// @ts-ignore`;",
        ].join("\n"),
      },
      {
        name: "@ts-check and prose mentions of @ts-ignore are allowed in JS",
        cwd: manifestDir,
        filename: "tools/checked.mjs",
        code: [
          "// @ts-check",
          "// Mentions @ts-ignore, @ts-nocheck, and @ts-expect-error in prose.",
          "export const checked = 1;",
        ].join("\n"),
      },
      {
        name: "@ts-ignore in TS is left to typescript/ban-ts-comment",
        cwd: manifestDir,
        filename: "extensions/ignored.ts",
        code: "// @ts-ignore\nexport const value: number = 1;\n",
      },
      {
        name: "exact recorded QX exception site passes",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: `${guardedFixture}\n`,
      },
      {
        name: "extra whitespace around rule and justification still matches QX site",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: [
          "export function guarded(value) {",
          "  // oxlint-disable-next-line   no-param-reassign   --   QX-900:   Fixture operation.",
          "  value = 1;",
          "}",
        ].join("\n"),
      },
      {
        name: "QX-901 permits the recorded assignment in the class method branch",
        cwd: manifestDir,
        filename: "lib/example.mjs",
        code: [
          "export class Example {",
          "  /** @param {{ field: number }} value @param {boolean} flag @returns {void} */",
          "  apply(value, flag) {",
          "    if (flag) {",
          "      // oxlint-disable-next-line no-param-reassign -- QX-901: Class method branch.",
          "      value.field = 1;",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      },
      {
        name: "QX-902 permits the module-owned directive above a top-level function",
        cwd: manifestDir,
        filename: "lib/before.mjs",
        code: [
          "/** @param {number} a @param {number} b @param {number} c @param {number} d @param {number} e @returns {number} */",
          "// oxlint-disable-next-line max-params -- QX-902: Legacy signature.",
          "function manyParams(a, b, c, d, e) {",
          "  return a + b + c + d + e;",
          "}",
          "export { manyParams };",
        ].join("\n"),
      },
      {
        name: "directives above identical nested functions retain distinct enclosing method owners",
        cwd: manifestDir,
        filename: "lib/nested.mjs",
        code: [
          "export class Nested {",
          "  first() {",
          "    // oxlint-disable-next-line max-params -- QX-903: Nested helper.",
          "    function helper(a, b, c, d, e) {",
          "      return a + b + c + d + e;",
          "    }",
          "    return helper(1, 2, 3, 4, 5);",
          "  }",
          "  second() {",
          "    // oxlint-disable-next-line max-params -- QX-903: Nested helper.",
          "    function helper(a, b, c, d, e) {",
          "      return a + b + c + d + e;",
          "    }",
          "    return helper(1, 2, 3, 4, 5);",
          "  }",
          "}",
        ].join("\n"),
      },
    ],
    invalid: [
      {
        name: "moving a recorded nested-function directive to another method is rejected",
        cwd: manifestDir,
        filename: "lib/nested.mjs",
        code: [
          "export class Nested {",
          "  first() {",
          "    // oxlint-disable-next-line max-params -- QX-903: Nested helper.",
          "    function helper(a, b, c, d, e) {",
          "      return a + b + c + d + e;",
          "    }",
          "    return helper(1, 2, 3, 4, 5);",
          "  }",
          "  third() {",
          "    // oxlint-disable-next-line max-params -- QX-903: Nested helper.",
          "    function helper(a, b, c, d, e) {",
          "      return a + b + c + d + e;",
          "    }",
          "    return helper(1, 2, 3, 4, 5);",
          "  }",
          "}",
        ].join("\n"),
        errors: [
          { message: /Missing or stale recorded lint directive QX-903/ },
          { message: /Unauthorized or drifted lint directive QX-903/ },
        ],
      },
      {
        name: "unrecorded oxlint-disable-next-line",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var\nexport const x = 1;\n",
        errors: [{ message: /Unrecorded or malformed lint directive/ }],
      },
      {
        name: "missing reason after QX colon",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var -- QX-900:\nexport const x = 1;\n",
        errors: [{ message: /Unrecorded or malformed lint directive/ }],
      },
      {
        name: "missing whitespace after QX colon",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var -- QX-900:Fake.\nexport const x = 1;\n",
        errors: [{ message: /Unrecorded or malformed lint directive/ }],
      },
      {
        name: "QX-90 is too short for an exception ID",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var -- QX-90: Too short.\nexport const v = 1;\n",
        errors: [{ message: /Unrecorded or malformed lint directive/ }],
      },
      {
        name: "invalid QX ids and prose justification",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: [
          "// oxlint-disable-next-line no-var -- QX-9000: Too long.",
          "// oxlint-disable-next-line no-var -- qx-900: Lowercase.",
          "// oxlint-disable-next-line no-var -- Not a QX id.",
          "export const x = 1;",
        ].join("\n"),
        errors: Array.from({ length: 3 }, () => ({
          message: /Unrecorded or malformed lint directive/,
        })),
      },
      {
        name: "trailing comma on single rule",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var, -- QX-900: Fake.\nexport const x = 1;\n",
        errors: [{ message: /Unrecorded or malformed lint directive/ }],
      },
      {
        name: "multi-dash justification separator",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: [
          "function guarded(value) {",
          "  // oxlint-disable-next-line no-param-reassign --- QX-900: Fixture operation.",
          "  value.field = 1;",
          "}",
          "export { guarded };",
        ].join("\n"),
        errors: [{ message: /Unrecorded or malformed lint directive/ }],
      },
      {
        name: "unauthorized QX exception id",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var -- QX-999: Fake.\nexport const x = 1;\n",
        errors: [{ message: /Unauthorized or drifted lint directive QX-999/ }],
      },
      {
        name: "retired QX id cannot authorize directive",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var -- QX-002: Old id.\nexport const x = 1;\n",
        errors: [{ message: /Retired exception ID QX-002/ }],
      },
      {
        name: "oxlint-disable directive",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable no-var\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "oxlint-enable directive",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-enable no-var\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "oxlint-disable-line directive",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "/* oxlint-disable-line no-var */ export const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "eslint-disable-next-line directive",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// eslint-disable-next-line no-var\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "eslint-disable no-var is unsupported",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// eslint-disable no-var\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "multi-rule directive",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var, no-debugger -- QX-900: Fake.\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "no-var no-debugger cannot share a suppression",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// oxlint-disable-next-line no-var no-debugger -- QX-900: Fake.\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "a block comment cannot authorize oxlint-disable-next-line",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "/* oxlint-disable-next-line no-var -- QX-900: Fake. */\nexport const x = 1;\n",
        errors: [{ message: /Unsupported lint suppression directive/ }],
      },
      {
        name: "checked JS rejects @ts-ignore_suffix",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// @ts-ignore_suffix\nexport const v = 1;\n",
        errors: [{ message: /TypeScript suppression comments/ }],
      },
      {
        name: "checked JS rejects @ts-nocheck_suffix",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// @ts-nocheck_suffix\nexport const v = 1;\n",
        errors: [{ message: /TypeScript suppression comments/ }],
      },
      {
        name: "checked JS rejects @ts-expect-error_suffix",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: "// @ts-expect-error_suffix\nexport const v = 1;\n",
        errors: [{ message: /TypeScript suppression comments/ }],
      },
      {
        name: "checked JS rejects suppression comments across comment styles",
        cwd: manifestDir,
        filename: "tools/bad.mjs",
        code: [
          "// @ts-ignore",
          "// @ts-ignorefoo",
          "// @ts-nocheck",
          "/// @ts-nocheck",
          "// @ts-expect-error reason",
          "/* @ts-ignorefoo */",
          "/*\n * @ts-ignore\n */",
          "export const x = 1;",
        ].join("\n"),
        errors: Array.from({ length: 7 }, () => ({
          message: /TypeScript suppression comments/,
        })),
      },
      {
        name: "checked .cjs and .jsx @ts-expect-error and @ts-ignore",
        cwd: manifestDir,
        filename: "tools/bad.cjs",
        code: "// @ts-expect-error\nmodule.exports = 1;\n",
        errors: [{ message: /TypeScript suppression comments/ }],
      },
      {
        name: "checked .jsx @ts-ignore",
        cwd: manifestDir,
        filename: "tools/bad.jsx",
        code: "// @ts-ignore\nexport const x = 1;\n",
        errors: [{ message: /TypeScript suppression comments/ }],
      },
      {
        name: "drifted operation on recorded QX site reports drift and missing site",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: `${guardedFixture.replace("value = 1;", "value.other = 1;")}\n`,
        errors: [
          { message: /Missing or stale recorded lint directive QX-900/ },
          { message: /Unauthorized or drifted lint directive QX-900/ },
        ],
      },
      {
        name: "drifted owner on recorded QX site reports drift and missing site",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: `${guardedFixture.replace("function guarded(value)", "function renamed(value)")}\n`,
        errors: [
          { message: /Missing or stale recorded lint directive QX-900/ },
          { message: /Unauthorized or drifted lint directive QX-900/ },
        ],
      },
      {
        name: "drifted branch condition on recorded QX site reports drift and missing site",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: [
          "function guarded(value, flag) {",
          "  if (flag) {",
          "    // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
          "    value.field = 1;",
          "  }",
          "}",
          "export { guarded };",
        ].join("\n"),
        errors: [
          { message: /Missing or stale recorded lint directive QX-900/ },
          { message: /Unauthorized or drifted lint directive QX-900/ },
        ],
      },
      {
        name: "duplicate directive in recorded file exceeds per-file count",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: [
          "function guarded(value) {",
          "  // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
          "  value = 1;",
          "  // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
          "  value = 1;",
          "}",
          "export { guarded };",
        ].join("\n"),
        errors: [{ message: /Duplicate lint directive for QX-900/ }],
      },
      {
        name: "deleted directive leaves missing/stale recorded site on Program",
        cwd: manifestDir,
        filename: "tools/example.mjs",
        code: "export const value = 1;\n",
        errors: [{ message: /Missing or stale recorded lint directive QX-900/ }],
      },
    ],
  });
});

nodeTest("RuleTester throws on self-targeted, blanket, and policy-rule manifest entries", (t) => {
  const manifestDir = mkdtempSync(join(tmpdir(), "macuse-ruletester-self-"));
  t.after(() => rmSync(manifestDir, { recursive: true, force: true }));
  writeManifestFixture(manifestDir);
  const noDisables = plugin.rules["no-disables"];
  const ruleTester = new RuleTester({
    languageOptions: { sourceType: "module" },
  });
  /** @type {Array<[string, RegExp]>} */
  const cases = [
    [
      "// oxlint-disable-next-line repo-policy/no-disables\nexport const x = 1;\n",
      /Blanket or self-targeted/,
    ],
    [
      "// oxlint-disable-next-line repo-policy/no-nested-node-test\nexport const x = 1;\n",
      /Blanket or self-targeted/,
    ],
    [
      "// oxlint-disable-next-line repo-policy/unknown\nexport const x = 1;\n",
      /Blanket or self-targeted/,
    ],
    ["// oxlint-disable-next-line repo-policy\nexport const x = 1;\n", /Blanket or self-targeted/],
    [
      "// oxlint-disable-next-line repo-policy/*\nexport const x = 1;\n",
      /Blanket or self-targeted/,
    ],
    ["// oxlint-disable-next-line *\nexport const x = 1;\n", /Blanket or self-targeted/],
    ["// oxlint-disable-next-line\nexport const x = 1;\n", /Blanket or self-targeted/],
    ["// oxlint-disable\nexport const x = 1;\n", /Blanket or self-targeted/],
    ["// eslint-disable\nexport const x = 1;\n", /Blanket or self-targeted/],
    [
      "// oxlint-disable-next-line no-var, repo-policy/no-disables\nexport const x = 1;\n",
      /Blanket or self-targeted/,
    ],
    [
      "// oxlint-disable-next-line no-var repo-policy/no-disables\nexport const x = 1;\n",
      /Blanket or self-targeted/,
    ],
    [
      "// oxlint-disable no-var repo-policy/no-disables\nexport const v = 1;\n",
      /Blanket or self-targeted/,
    ],
  ];
  for (const [code, pattern] of cases) {
    assert.throws(
      () =>
        ruleTester.run("no-disables", noDisables, {
          valid: [],
          invalid: [{ cwd: manifestDir, code, errors: [{ message: pattern }] }],
        }),
      pattern,
    );
  }
  assert.throws(
    () =>
      parseManifestSite({
        path: "tools/tests/a.test.mjs",
        rule: "repo-policy/no-nested-node-test",
        id: "QX-900",
        owner: "module",
        conditions: [],
        operation: "nodeTest()",
      }),
    /cannot waive policy rule/,
  );
});

nodeTest("RuleTester verifies no-nested-node-test including indirect calls", () => {
  const noNested = plugin.rules["no-nested-node-test"];
  const ruleTester = new RuleTester({
    languageOptions: { sourceType: "module" },
  });
  ruleTester.run("no-nested-node-test", noNested, {
    valid: [
      {
        name: "top-level nodeTest using t.test subtest",
        filename: "tools/tests/example.test.mjs",
        code: 'nodeTest("outer", (t) => { return t.test("child", () => 1); });\n',
      },
      {
        name: "string literal mentioning nested nodeTest",
        filename: "tools/tests/example.test.mjs",
        code: 'const snippet = `nodeTest("outer", () => { nodeTest("child", () => 1); });`;\nexport { snippet };\n',
      },
    ],
    invalid: [
      {
        name: "registration hidden inside a helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest("child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "nested nodeTest inside running test",
        filename: "tools/tests/example.test.mjs",
        code: 'nodeTest("outer", () => { nodeTest("child", () => 1); });\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "optional chained nodeTest call inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest?.("child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "nodeTest.call inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest.call(null, "child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "nodeTest bracket apply inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest["apply"](null, ["child", () => 1]); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "nodeTest.skip inside test callback",
        filename: "tools/tests/example.test.mjs",
        code: 'nodeTest("outer", () => { nodeTest.skip("child", () => 1); });\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "Reflect.apply(nodeTest, ...) inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { Reflect.apply(nodeTest, null, ["child", () => 1]); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: 'Reflect["apply"](nodeTest, ...) inside helper',
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { Reflect["apply"](nodeTest, null, ["child", () => 1]); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "chained nodeTest.only.call inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest.only.call(null, "child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "chained nodeTest.skip.apply inside test callback",
        filename: "tools/tests/example.test.mjs",
        code: 'nodeTest("outer", () => { nodeTest.skip.apply(null, ["child", () => 1]); });\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "chained nodeTest.todo.bind inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest.todo.bind(null)("child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: 'computed chained nodeTest["only"]["call"] inside helper',
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { nodeTest["only"]["call"](null, "child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "SequenceExpression (0, nodeTest) inside helper",
        filename: "tools/tests/example.test.mjs",
        code: 'export function register() { (0, nodeTest)("child", () => 1); }\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
      {
        name: "SequenceExpression (0, nodeTest.skip) inside test callback",
        filename: "tools/tests/example.test.mjs",
        code: 'nodeTest("outer", () => { (0, nodeTest.skip)("child", () => 1); });\n',
        errors: [{ message: /Nested nodeTest registrations are forbidden/ }],
      },
    ],
  });
});

nodeTest(
  "oxlint CLI enforces suppressions, checked-JS TS comments, QX inventory, fail-closed records, and nodeTest",
  (t) => {
    const workspace = mkdtempSync(join(tmpdir(), "macuse-oxlint-cli-"));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));

    symlinkSync(join(repoRoot, "node_modules"), join(workspace, "node_modules"), "dir");
    mkdirSync(join(workspace, "tools", "tests"), { recursive: true });
    copyFileSync(join(repoRoot, ".oxlintrc.json"), join(workspace, ".oxlintrc.json"));
    copyFileSync(
      join(repoRoot, "tools", "oxlint-suppressions-plugin.mjs"),
      join(workspace, "tools", "oxlint-suppressions-plugin.mjs"),
    );
    copyFileSync(
      join(repoRoot, "tools", "engineering-policy-directives.mjs"),
      join(workspace, "tools", "engineering-policy-directives.mjs"),
    );
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(workspace, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2024"],
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          allowJs: true,
          checkJs: true,
          noEmit: true,
          types: ["node"],
        },
        include: ["lib/**/*.mjs", "tools/**/*.mjs"],
      }),
    );
    writeManifestFixture(workspace);

    const validJs = runOxlintOnFile(
      workspace,
      "tools/valid.mjs",
      [
        "// @ts-check",
        "// Mentions @ts-ignore in prose without creating a directive.",
        'export const literal = "oxlint-disable-next-line no-eval";',
        "export const tmpl = `// eslint-disable\n// @ts-ignore`;",
      ].join("\n"),
    );
    assert.equal(validJs.status, 0, validJs.output);

    const validQx = runOxlintOnFile(
      workspace,
      "tools/example.mjs",
      [
        "/** @param {number} value */",
        "function guarded(value) {",
        "  // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
        "  value = 1;",
        "  return value;",
        "}",
        "export { guarded };",
      ].join("\n"),
    );
    assert.equal(validQx.status, 0, validQx.output);

    const missingQx = runOxlintOnFile(
      workspace,
      "tools/example.mjs",
      "export const replaced = 1;\n",
    );
    assert.notEqual(missingQx.status, 0);
    assert.match(missingQx.output, /Missing or stale recorded lint directive QX-900/);

    const extraQx = runOxlintOnFile(
      workspace,
      "tools/example.mjs",
      [
        "/** @param {number} value */",
        "function guarded(value) {",
        "  // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
        "  value = 1;",
        "  // oxlint-disable-next-line no-param-reassign -- QX-900: Fixture operation.",
        "  value = 1;",
        "  return value;",
        "}",
        "export { guarded };",
      ].join("\n"),
    );
    assert.notEqual(extraQx.status, 0);
    assert.match(extraQx.output, /Duplicate lint directive for QX-900/);

    /** @type {Array<[string, string, RegExp]>} */
    const cliRejections = [
      [
        "tools/reject.mjs",
        "// oxlint-disable no-var\nexport const v = 1;\n",
        /repo-policy\(no-disables\)/,
      ],
      [
        "tools/reject.mjs",
        "// oxlint-disable-next-line repo-policy/no-disables\nexport const v = 1;\n",
        /Blanket or self-targeted lint directive/,
      ],
      [
        "tools/reject.mjs",
        "// oxlint-disable-next-line repo-policy/no-nested-node-test\nexport const v = 1;\n",
        /Blanket or self-targeted lint directive/,
      ],
      ["tools/reject.mjs", "// @ts-ignore\nexport const v = 1;\n", /repo-policy\(no-disables\)/],
      ["tools/reject.mjs", "/// @TS-NOCHECK\nexport const v = 1;\n", /repo-policy\(no-disables\)/],
      ["tools/reject.ts", "// @Ts-NoCheck\nexport const v = 1;\n", /repo-policy\(no-disables\)/],
      [
        "tools/reject.mjs",
        "// oxlint-disable no-var repo-policy/no-disables\n// @TS-NOCHECK\nexport const v = 1;\n",
        /Blanket or self-targeted lint directive/,
      ],
      [
        "tools/tests/nested.test.mjs",
        'import nodeTest from "node:test";\nnodeTest("outer", () => { nodeTest("inner", () => {}); });\n',
        /repo-policy\(no-nested-node-test\)/,
      ],
      [
        "tools/tests/nested-call.test.mjs",
        'import nodeTest from "node:test";\nnodeTest("outer", () => { nodeTest.call(null, "inner", () => {}); });\n',
        /repo-policy\(no-nested-node-test\)/,
      ],
    ];
    for (const [file, source, pattern] of cliRejections) {
      const result = runOxlintOnFile(workspace, file, source);
      assert.notEqual(result.status, 0, `Expected failure for ${file}: ${source}`);
      assert.match(result.output, pattern);
    }

    rmSync(join(workspace, "configs", "engineering-directive-sites.json"));
    const missingManifest = runOxlintOnFile(
      workspace,
      "tools/valid.mjs",
      "export const stillChecked = 1;\n",
    );
    assert.notEqual(missingManifest.status, 0);
    assert.match(missingManifest.output, /ENOENT|engineering-directive-sites\.json/);

    writeManifestFixture(workspace);
    writeFileSync(
      join(workspace, "configs", "engineering-directive-sites.json"),
      `${JSON.stringify(
        [
          {
            path: "tools/fenced.mjs",
            rule: "no-var",
            id: "QX-990",
            owner: "module",
            conditions: [],
            operation: "export const v = 1;",
          },
        ],
        null,
        2,
      )}\n`,
    );
    const fencedResult = runOxlintOnFile(
      workspace,
      "tools/fenced.mjs",
      "// oxlint-disable-next-line no-var -- QX-990: Fenced heading.\nexport const v = 1;\n",
    );
    assert.notEqual(fencedResult.status, 0);
    assert.match(fencedResult.output, /Missing decision record for QX-990/);

    writeManifestFixture(workspace);
    writeFileSync(join(workspace, "docs", "reference", "engineering-standard-records.md"), "");
    const emptyRecords = runOxlintOnFile(
      workspace,
      "tools/valid.mjs",
      "export const stillChecked = 1;\n",
    );
    assert.notEqual(emptyRecords.status, 0);
    assert.match(emptyRecords.output, /Missing decision record for QX-900/);

    writeFileSync(join(workspace, "configs", "engineering-directive-sites.json"), "[]\n");
    writeFileSync(
      join(workspace, "configs", "engineering-waivers.json"),
      `${JSON.stringify(
        [
          {
            id: "QX-920",
            kind: "oxlint-override",
            rule: "max-lines",
            files: ["tools/waived.mjs"],
            rules: { "max-lines": "off" },
            expiry: {
              type: "date",
              onOrBefore: "2099-01-01",
              reason: "Test waiver heading check with empty inline manifest.",
            },
          },
        ],
        null,
        2,
      )}\n`,
    );
    const emptyInlineWithWaiver = runOxlintOnFile(
      workspace,
      "tools/valid.mjs",
      "export const stillChecked = 1;\n",
    );
    assert.notEqual(emptyInlineWithWaiver.status, 0);
    assert.match(emptyInlineWithWaiver.output, /Missing decision record for QX-920/);
    rmSync(join(workspace, "configs", "engineering-waivers.json"));

    writeManifestFixture(workspace);
    rmSync(join(workspace, "docs", "reference", "engineering-standard-records.md"));
    const missingRecords = runOxlintOnFile(
      workspace,
      "tools/valid.mjs",
      "export const stillChecked = 1;\n",
    );
    assert.notEqual(missingRecords.status, 0);
    assert.match(missingRecords.output, /ENOENT|engineering-standard-records\.md/);
  },
);
