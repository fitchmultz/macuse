import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import {
  isForbiddenPolicyRule,
  loadWaivers,
  parseActiveQxHeadings,
  parseManifestSite,
  RETIRED_QX_IDS,
} from "./engineering-policy-directives.mjs";

/**
 * @typedef {import("@oxlint/plugins").Context} OxlintContext
 * @typedef {import("@oxlint/plugins").SourceCode} OxlintSourceCode
 * @typedef {ReturnType<OxlintSourceCode["getDisableDirectives"]>["directives"][number]} OxlintDirective
 * @typedef {OxlintSourceCode["ast"]} OxlintProgram
 * @typedef {NonNullable<ReturnType<OxlintSourceCode["getNodeByRangeIndex"]>>} OxlintNode
 * @typedef {import("./engineering-policy-directives.mjs").DirectiveSite} DirectiveSite
 */

const JS_FILE = /\.(?:[cm]?js|jsx)$/i;
const TS_NOCHECK = /^[\s/*]*@ts-nocheck/imu;
const TS_LINE_DIRECTIVE = /^[\s/*]*@ts-(?:ignore|expect-error)/mu;
const QX_JUSTIFICATION = /^(QX-\d{3}):\s+\S/u;
const TWO_DASH_SEPARATOR = /^\s*oxlint-disable-next-line\s+\S+\s+--\s+/u;
const TEST_VARIANT_METHODS = new Set(["only", "skip", "todo"]);
const CALL_HELPER_METHODS = new Set(["call", "apply", "bind"]);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is OxlintNode} */
function isAstNode(value) {
  return isRecord(value) && typeof value.type === "string";
}

/** @param {OxlintNode} node @returns {OxlintNode} */
function unwrapCallee(node) {
  let current = node;
  while (true) {
    if (current.type === "ChainExpression") {
      current = current.expression;
      continue;
    }
    if (current.type === "SequenceExpression") {
      const last = current.expressions.at(-1);
      if (last !== undefined) {
        current = last;
        continue;
      }
    }
    return current;
  }
}

/** @param {OxlintNode} node @returns {boolean} */
function isNodeTestIdentifier(node) {
  return node.type === "Identifier" && node.name === "nodeTest";
}

/** @param {OxlintNode} node @returns {string | null} */
function memberPropertyName(node) {
  if (node.type !== "MemberExpression") {
    return null;
  }
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (
    node.computed &&
    node.property.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return null;
}

/** @param {OxlintNode} callee @returns {boolean} */
function isNodeTestCallable(callee) {
  const current = unwrapCallee(callee);
  if (isNodeTestIdentifier(current)) {
    return true;
  }
  if (current.type !== "MemberExpression") {
    return false;
  }
  const prop = memberPropertyName(current);
  if (prop === null) {
    return false;
  }
  if (TEST_VARIANT_METHODS.has(prop)) {
    return isNodeTestIdentifier(unwrapCallee(current.object));
  }
  return CALL_HELPER_METHODS.has(prop) && isNodeTestCallable(current.object);
}

/** @param {OxlintNode} node @returns {boolean} */
function isReflectApplyNodeTest(node) {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapCallee(node.callee);
  if (callee.type !== "MemberExpression" || memberPropertyName(callee) !== "apply") {
    return false;
  }
  const target = unwrapCallee(callee.object);
  if (target.type !== "Identifier" || target.name !== "Reflect") {
    return false;
  }
  const firstArg = node.arguments[0];
  return firstArg !== undefined && isNodeTestCallable(firstArg);
}

/** @param {OxlintNode} node @returns {boolean} */
function isRegistration(node) {
  if (node.type !== "CallExpression") {
    return false;
  }
  return isNodeTestCallable(node.callee) || isReflectApplyNodeTest(node);
}

/** @param {OxlintNode} node @returns {node is OxlintNode & { type: "MethodDefinition" | "FunctionDeclaration" }} */
function isFunctionOrMethod(node) {
  return node.type === "MethodDefinition" || node.type === "FunctionDeclaration";
}

/** @param {OxlintSourceCode} sourceCode @param {readonly OxlintNode[]} nodes @returns {string} */
function directiveOwner(sourceCode, nodes) {
  const test = nodes.findLast(
    (node) => node.type === "CallExpression" && isNodeTestIdentifier(node.callee),
  );
  if (test !== undefined && test.type === "CallExpression") {
    const firstArg = test.arguments[0];
    return firstArg !== undefined ? sourceCode.getText(firstArg) : "";
  }
  const fn = nodes.findLast(isFunctionOrMethod);
  if (fn === undefined) {
    return "module";
  }
  const key = fn.type === "MethodDefinition" ? fn.key : fn.id;
  return key !== null && "name" in key && typeof key.name === "string" ? key.name : "module";
}

/** @param {string} cwd @param {string} filename @returns {string} */
function relativeSourcePath(cwd, filename) {
  const direct = relative(cwd, filename).replaceAll("\\", "/");
  if (!direct.startsWith("../") && direct !== "..") {
    return direct;
  }
  try {
    return relative(realpathSync(cwd), realpathSync(filename)).replaceAll("\\", "/");
  } catch {
    return filename.replaceAll("\\", "/");
  }
}

/** @param {string} cwd @returns {Map<string, Map<string, DirectiveSite>>} */
function loadExceptionInventory(cwd) {
  const manifestPath = join(cwd, "configs", "engineering-directive-sites.json");
  /** @type {Map<string, Map<string, DirectiveSite>>} */
  const byPath = new Map();
  const parsed = /** @type {unknown} */ (JSON.parse(readFileSync(manifestPath, "utf8")));
  if (!Array.isArray(parsed)) {
    throw new Error(`${manifestPath}: Directive inventory must be an array`);
  }
  for (const raw of parsed) {
    const site = parseManifestSite(raw);
    const key = JSON.stringify(site);
    let sites = byPath.get(site.path);
    if (sites === undefined) {
      sites = new Map();
      byPath.set(site.path, sites);
    }
    if (sites.has(key)) {
      throw new Error(`${manifestPath}: Duplicate exception selector for ${site.path}`);
    }
    sites.set(key, site);
  }
  return byPath;
}

/** @param {string} cwd @returns {Set<string>} */
function loadActiveHeadings(cwd) {
  const recordsPath = join(cwd, "docs", "reference", "engineering-standard-records.md");
  return parseActiveQxHeadings(readFileSync(recordsPath, "utf8"));
}

/**
 * @param {OxlintContext} context
 * @param {OxlintDirective} directive
 * @param {string} rule
 * @param {string} id
 * @returns {DirectiveSite}
 */
function buildDirectiveSite(context, directive, rule, id) {
  const { sourceCode } = context;
  const comment = directive.node;
  const enclosingNode = sourceCode.getNodeByRangeIndex(comment.range[0]);
  const nodes =
    enclosingNode === null
      ? []
      : [...sourceCode.getAncestors(enclosingNode).filter(isAstNode), enclosingNode];
  const conditions = nodes
    .filter((node) => node.type === "IfStatement")
    .map((node) => sourceCode.getText(node.test).replace(/\s+/g, " "));
  const operation = sourceCode.lines[comment.loc.end.line]?.trim() ?? "";
  return {
    path: relativeSourcePath(context.cwd, context.filename),
    rule,
    id,
    owner: directiveOwner(sourceCode, nodes),
    conditions,
    operation,
  };
}

/** @param {OxlintContext} context @returns {void} */
function checkCompilerComments(context) {
  const checkedJS = JS_FILE.test(context.filename);
  for (const comment of context.sourceCode.getAllComments()) {
    if (TS_NOCHECK.test(comment.value) || (checkedJS && TS_LINE_DIRECTIVE.test(comment.value))) {
      context.report({
        node: comment,
        message:
          "TypeScript suppression comments cannot turn off file checking or suppress errors in checked JS.",
      });
    }
  }
}

/**
 * @param {OxlintContext} context
 * @param {OxlintDirective} directive
 * @returns {string | null}
 */
function validateDirectiveShape(context, directive) {
  const { type, node, value } = directive;
  const rules = value.split(/[,\s]+/).filter(Boolean);
  // Any repo-policy/* or wildcard directive could silence plugin enforcement.
  if (rules.length === 0 || rules.some(isForbiddenPolicyRule)) {
    throw new Error(`Blanket or self-targeted lint directive in ${context.filename}`);
  }
  if (
    type !== "disable-next-line" ||
    node.type !== "Line" ||
    !/^\s*oxlint-disable-next-line\b/u.test(node.value) ||
    node.loc.start.line !== node.loc.end.line ||
    rules.length !== 1
  ) {
    context.report({
      node,
      message:
        "Unsupported lint suppression directive; non-single-line-next-line, eslint, and multi-rule directives are forbidden.",
    });
    return null;
  }
  return rules[0] ?? null;
}

/**
 * @param {OxlintContext} context
 * @param {OxlintDirective} directive
 * @param {{ expectedForFile: ReadonlyMap<string, DirectiveSite>, activeHeadings: ReadonlySet<string>, matchedKeys: Set<string> }} state
 * @returns {void}
 */
function checkDirective(context, directive, state) {
  const rule = validateDirectiveShape(context, directive);
  if (rule === null) {
    return;
  }
  const match = QX_JUSTIFICATION.exec(directive.justification);
  if (
    match?.[1] === undefined ||
    directive.value !== rule ||
    !TWO_DASH_SEPARATOR.test(directive.node.value)
  ) {
    context.report({
      node: directive.node,
      message:
        "Unrecorded or malformed lint directive; expected '// oxlint-disable-next-line <rule> -- QX-NNN: <reason>'.",
    });
    return;
  }
  const id = match[1];
  if (RETIRED_QX_IDS.has(id)) {
    context.report({
      node: directive.node,
      message: `Retired exception ID ${id} cannot authorize a lint directive.`,
    });
    return;
  }
  const site = buildDirectiveSite(context, directive, rule, id);
  const key = JSON.stringify(site);
  if (!state.expectedForFile.has(key)) {
    context.report({
      node: directive.node,
      message: `Unauthorized or drifted lint directive ${site.id} (${site.rule}); register exact site in configs/engineering-directive-sites.json.`,
    });
    return;
  }
  if (state.matchedKeys.has(key)) {
    context.report({
      node: directive.node,
      message: `Duplicate lint directive for ${site.id} (${site.rule}).`,
    });
    return;
  }
  if (!state.activeHeadings.has(site.id)) {
    context.report({
      node: directive.node,
      message: `Missing decision record for ${site.id} in docs/reference/engineering-standard-records.md.`,
    });
    return;
  }
  state.matchedKeys.add(key);
}

/**
 * @param {string} cwd
 * @param {ReadonlyMap<string, ReadonlyMap<string, DirectiveSite>>} byPath
 * @param {ReadonlySet<string>} activeHeadings
 */
function assertManifestHeadings(cwd, byPath, activeHeadings) {
  for (const sites of byPath.values()) {
    for (const site of sites.values()) {
      if (!activeHeadings.has(site.id)) {
        throw new Error(
          `Missing decision record for ${site.id} in docs/reference/engineering-standard-records.md`,
        );
      }
    }
  }
  const waiverPath = join(cwd, "configs", "engineering-waivers.json");
  if (existsSync(waiverPath)) {
    for (const waiver of loadWaivers(waiverPath)) {
      if (!activeHeadings.has(waiver.id)) {
        throw new Error(
          `Missing decision record for ${waiver.id} in docs/reference/engineering-standard-records.md`,
        );
      }
    }
  }
}

/**
 * @param {OxlintContext} context
 * @param {OxlintProgram} programNode
 * @returns {void}
 */
function enforceSuppressions(context, programNode) {
  checkCompilerComments(context);
  const { directives, problems } = context.sourceCode.getDisableDirectives();
  for (const problem of problems) {
    throw new Error(`${problem.message} (${context.filename})`);
  }
  const byPath = loadExceptionInventory(context.cwd);
  const activeHeadings = loadActiveHeadings(context.cwd);
  assertManifestHeadings(context.cwd, byPath, activeHeadings);
  const relPath = relativeSourcePath(context.cwd, context.filename);
  /** @type {ReadonlyMap<string, DirectiveSite>} */
  const emptySites = new Map();
  const expectedForFile = byPath.get(relPath) ?? emptySites;
  if (directives.length === 0 && expectedForFile.size === 0) {
    return;
  }
  /** @type {Set<string>} */
  const matchedKeys = new Set();
  const state = { expectedForFile, activeHeadings, matchedKeys };
  for (const directive of directives) {
    checkDirective(context, directive, state);
  }
  for (const [key, site] of expectedForFile) {
    if (!matchedKeys.has(key)) {
      context.report({
        node: programNode,
        message: `Missing or stale recorded lint directive ${site.id} (${site.rule}) in ${site.path}; update configs/engineering-directive-sites.json.`,
      });
    }
  }
}

/** @satisfies {import("@oxlint/plugins").Plugin} */
const plugin = {
  meta: { name: "repo-policy" },
  rules: {
    "no-disables": {
      create(context) {
        return {
          Program(node) {
            enforceSuppressions(context, node);
          },
        };
      },
    },
    "no-nested-node-test": {
      create(context) {
        return {
          CallExpression(node) {
            if (!isRegistration(node)) {
              return;
            }
            const scope = context.sourceCode.getScope(node).variableScope.type;
            if (
              (scope !== "module" && scope !== "global") ||
              context.sourceCode.getAncestors(node).filter(isAstNode).some(isRegistration)
            ) {
              context.report({
                node,
                message:
                  "Nested nodeTest registrations are forbidden; use context subtests (t.test()) inside a running test.",
              });
            }
          },
        };
      },
    },
  },
};

export default plugin;
