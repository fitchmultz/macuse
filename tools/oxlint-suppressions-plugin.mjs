/** @typedef {import("@oxlint/plugins").Context} Context */
/** @typedef {Context["sourceCode"]} SourceCode */
/** @typedef {NonNullable<ReturnType<SourceCode["getNodeByRangeIndex"]>>} Node */

const lintDirective = /^[\s/*]*(?:eslint-disable|oxlint-(?:disable|enable))\b/mu;
const singleRule = /^\s*oxlint-disable-next-line\s+([\w/-]+)\s+--\s+\S/u;
const bannedCompilerDirective = /^[\s/*]*@ts-(?:ignore|nocheck)/imu;
const expectError = /^[\s/*]*@ts-expect-error/imu;
const jsFile = /\.(?:[cm]?js|jsx)$/iu;
const testVariants = new Set(["only", "skip", "todo"]);
const callHelpers = new Set(["call", "apply", "bind"]);

/** @param {Context} context */
function checkComments(context) {
  const js = jsFile.test(context.filename);
  for (const node of context.sourceCode.getAllComments()) {
    if (lintDirective.test(node.value)) {
      const rule = singleRule.exec(node.value)?.[1];
      if (node.type !== "Line" || rule === undefined || rule.startsWith("repo-policy")) {
        // Throw so a blanket or self-targeted directive cannot hide this violation.
        throw new Error(
          `${context.filename}:${node.loc.start.line}: Only // oxlint-disable-next-line <rule> -- <reason> is allowed; blanket and repo-policy suppressions are forbidden.`,
        );
      }
    }
    if (bannedCompilerDirective.test(node.value) || (js && expectError.test(node.value))) {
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

/** @satisfies {import("@oxlint/plugins").Plugin} */
const plugin = {
  meta: { name: "repo-policy" },
  rules: {
    "no-disables": {
      create(context) {
        return { Program: () => checkComments(context) };
      },
    },
    "no-nested-node-test": {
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
};

export default plugin;
