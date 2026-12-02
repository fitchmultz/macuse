import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * @typedef {Parameters<import("oxlint/plugins-dev").RuleTester["run"]>[1]} OxlintRule
 * @typedef {Parameters<NonNullable<OxlintRule["create"]>>[0]} OxlintContext
 * @typedef {ReturnType<OxlintContext["sourceCode"]["getDisableDirectives"]>["directives"][number]} OxlintDirective
 * @typedef {ReturnType<OxlintContext["sourceCode"]["getAllComments"]>[number]} OxlintComment
 * @typedef {OxlintContext["sourceCode"]["ast"]} OxlintProgram
 * @typedef {{ start: number, end: number, type: string }} SyntaxNode
 * @typedef {{ path: string, rule: string, id: string, owner: string, conditions: string[], operation: string }} DirectiveSite
 */

const POLICY_NAMESPACE = "repo-policy";
const NO_DISABLES_RULE = `${POLICY_NAMESPACE}/no-disables`;
const SELF_TARGETS = new Set([NO_DISABLES_RULE, POLICY_NAMESPACE, `${POLICY_NAMESPACE}/*`, "*"]);
const JS_FILE = /\.(?:[cm]?js|jsx)$/i;
const TS_ESCAPE_COMMENT = /(?:^|\r?\n)[\s/*]*@ts-(?:ignore|nocheck|expect-error)/;
const QX_DIRECTIVE_LINE = /^\s*oxlint-disable-next-line\s+(\S+)\s+--\s+(QX-\d{3}):\s+\S/u;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is SyntaxNode & Record<string, unknown>} */
function isNode(value) {
  return (
    isRecord(value) &&
    typeof value.start === "number" &&
    typeof value.end === "number" &&
    typeof value.type === "string"
  );
}

/** @param {string} source @param {unknown} node @returns {string} */
function nodeText(source, node) {
  return isNode(node) ? source.slice(node.start, node.end) : "";
}

/**
 * @param {unknown} value
 * @param {Readonly<Record<string, readonly string[]>>} visitorKeys
 * @param {number} position
 * @param {Array<SyntaxNode & Record<string, unknown>>} nodes
 */
function collectEnclosing(value, visitorKeys, position, nodes) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectEnclosing(item, visitorKeys, position, nodes);
    }
    return;
  }
  if (!isNode(value) || value.start > position || value.end < position) {
    return;
  }
  nodes.push(value);
  const keys = visitorKeys[value.type];
  if (keys === undefined) {
    return;
  }
  for (const key of keys) {
    collectEnclosing(value[key], visitorKeys, position, nodes);
  }
}

/** @param {SyntaxNode & Record<string, unknown>} node @returns {boolean} */
function isRegistration(node) {
  return (
    node.type === "CallExpression" &&
    isRecord(node.callee) &&
    node.callee.type === "Identifier" &&
    node.callee.name === "nodeTest"
  );
}

/** @param {string} source @param {Array<SyntaxNode & Record<string, unknown>>} nodes @returns {string} */
function directiveOwner(source, nodes) {
  const test = nodes.findLast(isRegistration);
  if (test !== undefined && Array.isArray(test.arguments)) {
    return nodeText(source, test.arguments[0]);
  }
  const fn = nodes.findLast(
    (node) => node.type === "MethodDefinition" || node.type === "FunctionDeclaration",
  );
  if (fn === undefined) {
    return "module";
  }
  const key = isRecord(fn.key) ? fn.key : fn.id;
  return isRecord(key) && typeof key.name === "string" ? key.name : "module";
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

/** @param {unknown} item @returns {DirectiveSite | null} */
function parseManifestSite(item) {
  if (
    !isRecord(item) ||
    typeof item.path !== "string" ||
    typeof item.rule !== "string" ||
    typeof item.id !== "string" ||
    typeof item.owner !== "string" ||
    !Array.isArray(item.conditions) ||
    !item.conditions.every((condition) => typeof condition === "string") ||
    typeof item.operation !== "string"
  ) {
    return null;
  }
  return {
    path: item.path,
    rule: item.rule,
    id: item.id,
    owner: item.owner,
    conditions: item.conditions,
    operation: item.operation,
  };
}

/** @param {string} cwd @returns {Map<string, Map<string, DirectiveSite>>} */
function loadExceptionInventory(cwd) {
  const manifestPath = join(cwd, "configs", "engineering-directive-sites.json");
  /** @type {Map<string, Map<string, DirectiveSite>>} */
  const byPath = new Map();
  if (!existsSync(manifestPath)) {
    return byPath;
  }
  const parsed = /** @type {unknown} */ (JSON.parse(readFileSync(manifestPath, "utf8")));
  if (!Array.isArray(parsed)) {
    throw new Error(`${manifestPath}: Directive inventory must be an array`);
  }
  for (const raw of parsed) {
    const site = parseManifestSite(raw);
    if (site === null) {
      throw new Error(`${manifestPath}: Invalid directive inventory entry`);
    }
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

/** @param {string} cwd @returns {string} */
function loadExceptionRecords(cwd) {
  const recordsPath = join(cwd, "docs", "reference", "engineering-standard-records.md");
  return existsSync(recordsPath) ? readFileSync(recordsPath, "utf8") : "";
}

/**
 * @param {OxlintContext} context
 * @param {OxlintComment} comment
 * @param {string} rule
 * @param {string} id
 * @returns {DirectiveSite}
 */
function buildDirectiveSite(context, comment, rule, id) {
  const { ast, text, visitorKeys } = context.sourceCode;
  /** @type {Array<SyntaxNode & Record<string, unknown>>} */
  const nodes = [];
  collectEnclosing(ast, visitorKeys, comment.start, nodes);
  const conditions = nodes
    .filter((node) => node.type === "IfStatement")
    .map((node) => nodeText(text, node.test).replace(/\s+/g, " "));
  const operation = text.slice(comment.end).split("\n")[1]?.trim() ?? "";
  return {
    path: relativeSourcePath(context.cwd, context.filename),
    rule,
    id,
    owner: directiveOwner(text, nodes),
    conditions,
    operation,
  };
}

/** @param {OxlintContext} context @returns {void} */
function checkJsTsComments(context) {
  if (!JS_FILE.test(context.filename)) {
    return;
  }
  for (const comment of context.sourceCode.getAllComments()) {
    if (TS_ESCAPE_COMMENT.test(comment.value)) {
      context.report({
        node: comment,
        message:
          "TypeScript suppression comments (@ts-ignore, @ts-nocheck, @ts-expect-error) are forbidden in checked JS files.",
      });
    }
  }
}

/**
 * @param {OxlintContext} context
 * @param {OxlintDirective} directive
 * @returns {string[] | null}
 */
function validateDirectiveShape(context, directive) {
  const { type, node, value } = directive;
  const rules = value
    .split(",")
    .map((rule) => rule.trim())
    .filter(Boolean);
  // These directives could suppress the diagnostic from this rule itself.
  if (rules.length === 0 || rules.some((rule) => SELF_TARGETS.has(rule))) {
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
  return rules;
}

/**
 * @param {OxlintContext} context
 * @param {OxlintDirective} directive
 * @param {{ expectedForFile: ReadonlyMap<string, DirectiveSite>, records: string, matchedKeys: Set<string> }} state
 * @returns {void}
 */
function checkDirective(context, directive, state) {
  const rules = validateDirectiveShape(context, directive);
  if (rules === null) {
    return;
  }
  const match = QX_DIRECTIVE_LINE.exec(directive.node.value);
  if (match?.[1] === undefined || match[2] === undefined || match[1] !== rules[0]) {
    context.report({
      node: directive.node,
      message:
        "Unrecorded or malformed lint directive; expected '// oxlint-disable-next-line <rule> -- QX-NNN: <reason>'.",
    });
    return;
  }
  const site = buildDirectiveSite(context, directive.node, match[1], match[2]);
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
  if (!state.records.includes(`### ${site.id}:`)) {
    context.report({
      node: directive.node,
      message: `Missing decision record for ${site.id} in docs/reference/engineering-standard-records.md.`,
    });
    return;
  }
  state.matchedKeys.add(key);
}

/**
 * @param {OxlintContext} context
 * @param {OxlintProgram} programNode
 * @returns {void}
 */
function enforceSuppressions(context, programNode) {
  checkJsTsComments(context);
  const { directives, problems } = context.sourceCode.getDisableDirectives();
  for (const problem of problems) {
    throw new Error(`${problem.message} (${context.filename})`);
  }
  const byPath = loadExceptionInventory(context.cwd);
  const relPath = relativeSourcePath(context.cwd, context.filename);
  /** @type {ReadonlyMap<string, DirectiveSite>} */
  const emptySites = new Map();
  const expectedForFile = byPath.get(relPath) ?? emptySites;
  if (directives.length === 0 && expectedForFile.size === 0) {
    return;
  }
  const records = loadExceptionRecords(context.cwd);
  /** @type {Set<string>} */
  const matchedKeys = new Set();
  const state = { expectedForFile, records, matchedKeys };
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

/** @type {{ meta: { name: string }, rules: Record<string, OxlintRule> }} */
const plugin = {
  meta: { name: POLICY_NAMESPACE },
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
        let depth = 0;
        return {
          CallExpression(node) {
            if (node.callee.type !== "Identifier" || node.callee.name !== "nodeTest") {
              return;
            }
            if (depth > 0) {
              context.report({
                node,
                message:
                  "Nested nodeTest registrations are forbidden; use context subtests (t.test()) inside a running test.",
              });
            }
            depth += 1;
          },
          "CallExpression:exit"(node) {
            if (node.callee.type === "Identifier" && node.callee.name === "nodeTest") {
              depth -= 1;
            }
          },
        };
      },
    },
  },
};

export default plugin;
