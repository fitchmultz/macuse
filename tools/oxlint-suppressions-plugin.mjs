import { definePlugin } from "@oxlint/plugins";

/** @typedef {import("@oxlint/plugins").Comment} Comment */
/** @typedef {import("@oxlint/plugins").Context} Context */
/** @typedef {Context["sourceCode"]} SourceCode */
/** @typedef {ReturnType<SourceCode["getDisableDirectives"]>["directives"][number]} DisableDirective */
/** @typedef {NonNullable<ReturnType<SourceCode["getNodeByRangeIndex"]>>} Node */

const lintDirective = /^[\s/*]*(?:eslint|oxlint)-(?:disable|enable)\b/mu;
const singleRule = /^[^\S\r\n\u2028\u2029\ufeff]*oxlint-disable-next-line\s+([\w/-]+)\s+--\s+\S/u;
const bannedCompilerDirective = /^[\s/*]*@ts-(?:ignore|nocheck)/imu;
const expectError = /^[\s/*]*@ts-expect-error/imu;
const expectErrorWithFeff =
  /^(?:[^\S\r\n\u2028\u2029\ufeff]|[/*])*\ufeff(?:[^\S\r\n\u2028\u2029]|[/*])*@ts-expect-error/imu;
const jsFile = /\.[cm]?jsx?$/iu;
const testVariants = new Set(["only", "skip", "todo"]);
const callHelpers = new Set(["call", "apply", "bind"]);

/** @param {string} rule */
function isForbiddenRule(rule) {
  const normalized = rule.toLowerCase();
  return (
    normalized.startsWith("repo-policy") ||
    normalized === "no-disables" ||
    normalized === "no-nested-node-test" ||
    normalized === "ban-ts-comment" ||
    normalized.endsWith("/ban-ts-comment")
  );
}

/** @param {DisableDirective} directive */
function isAllowedDirective(directive) {
  if (
    directive.node.type !== "Line" ||
    directive.type !== "disable-next-line" ||
    directive.justification.length === 0
  ) {
    return false;
  }
  const rules = directive.value.split(/[,\s]+/u).filter((entry) => entry.length > 0);
  if (rules.length !== 1) {
    return false;
  }
  const [rule] = rules;
  if (rule === undefined || isForbiddenRule(rule)) {
    return false;
  }
  return singleRule.exec(directive.node.value)?.[1] === rule;
}

/** @param {Context} context @param {Comment} node @returns {never} */
function throwForbiddenDirective(context, node) {
  // Throw so a blanket or self-targeted directive cannot hide this violation.
  throw new Error(
    `${context.filename}:${node.loc.start.line}: Only // oxlint-disable-next-line <rule> -- <reason> is allowed; blanket, repo-policy, and ban-ts-comment suppressions are forbidden.`,
  );
}

/** @param {Context} context */
function checkComments(context) {
  const { sourceCode } = context;
  /** @type {Set<number>} */
  const allowedDirectives = new Set();
  for (const directive of sourceCode.getDisableDirectives().directives) {
    if (!isAllowedDirective(directive)) {
      throwForbiddenDirective(context, directive.node);
    }
    allowedDirectives.add(directive.node.range[0]);
  }
  const js = jsFile.test(context.filename);
  for (const node of sourceCode.getAllComments()) {
    if (node.type === "Shebang") {
      continue;
    }
    if (lintDirective.test(node.value) && !allowedDirectives.has(node.range[0])) {
      throwForbiddenDirective(context, node);
    }
    if (
      bannedCompilerDirective.test(node.value) ||
      (js ? expectError.test(node.value) : expectErrorWithFeff.test(node.value))
    ) {
      context.report({ node, message: "TypeScript suppression comments are forbidden here." });
    }
  }
}

/** @param {Node} node @returns {Node} */
function unwrap(node) {
  if (node.type === "ChainExpression") {
    return unwrap(node.expression);
  }
  if (node.type === "SequenceExpression") {
    const last = node.expressions.at(-1);
    if (last !== undefined) {
      return unwrap(last);
    }
  }
  return node;
}

/** @param {Node} node @param {string} name */
function isIdentifier(node, name) {
  const target = unwrap(node);
  return target.type === "Identifier" && target.name === name;
}

/** @param {Node & { type: "MemberExpression" }} node */
function propertyName({ property, computed }) {
  if (!computed && property.type === "Identifier") {
    return property.name;
  }
  if (computed && property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return "";
}

/** @param {Node} node @returns {boolean} */
function callsNodeTest(node) {
  const target = unwrap(node);
  if (target.type !== "MemberExpression") {
    return isIdentifier(target, "nodeTest");
  }
  const property = propertyName(target);
  return (
    (testVariants.has(property) && isIdentifier(target.object, "nodeTest")) ||
    (callHelpers.has(property) && callsNodeTest(target.object))
  );
}

/** @param {Node} node */
function isRegistration(node) {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrap(node.callee);
  const first = node.arguments[0];
  return (
    callsNodeTest(callee) ||
    (callee.type === "MemberExpression" &&
      propertyName(callee) === "apply" &&
      isIdentifier(callee.object, "Reflect") &&
      first !== undefined &&
      callsNodeTest(first))
  );
}

/** @param {import("@oxlint/plugins").Node} node @returns {node is Node} */
function hasType(node) {
  return "type" in node;
}

export default definePlugin({
  meta: { name: "repo-policy" },
  rules: {
    "no-disables": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Enforce single-rule oxlint-disable-next-line directives and reject banned TypeScript suppression comments.",
        },
      },
      create(context) {
        return { Program: () => checkComments(context) };
      },
    },
    "no-nested-node-test": {
      meta: {
        type: "problem",
        docs: {
          description: "Reject nested nodeTest registrations; use awaited or returned t.test().",
        },
      },
      create(context) {
        const { sourceCode } = context;
        return {
          CallExpression(node) {
            if (!isRegistration(node)) {
              return;
            }
            const scope = sourceCode.getScope(node).variableScope.type;
            if (
              (scope !== "module" && scope !== "global") ||
              sourceCode.getAncestors(node).filter(hasType).some(isRegistration)
            ) {
              context.report({
                node,
                message:
                  "Nested nodeTest registrations are forbidden; await or return t.test() within a test.",
              });
            }
          },
        };
      },
    },
  },
});
