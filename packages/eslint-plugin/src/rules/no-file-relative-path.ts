import type { TSESLint, TSESTree } from "@typescript-eslint/utils"

import { posix, win32 } from "node:path"

import { createRule } from "@/utils"

type Expression = TSESTree.Expression
type SourceCode = TSESLint.SourceCode

const unwrap = (expression: Expression): Expression => {
  switch (expression.type) {
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "ChainExpression":
      return unwrap(expression.expression)
    default:
      return expression
  }
}

const stringValue = (expression: Expression) => {
  const node = unwrap(expression)
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined
  }
}

const memberName = (node: TSESTree.MemberExpression) => {
  if (!node.computed)
    return node.property.type === "Identifier" ? node.property.name : undefined
  return stringValue(node.property)
}

const definitionOf = (sourceCode: SourceCode, node: TSESTree.Identifier) => {
  for (
    let scope: TSESLint.Scope.Scope | null = sourceCode.getScope(node);
    scope;
    scope = scope.upper
  ) {
    const variable = scope.set.get(node.name)
    if (!variable) continue
    if (variable.defs.length === 0) return
    const definition = variable.defs.find(
      (candidate) => candidate.isVariableDefinition !== false,
    )
    if (definition) return definition
  }
}

const builtinModule = (name: string | undefined) => {
  const module = name?.replace(/^node:/, "")
  if (
    module === "path" ||
    module === "path/posix" ||
    module === "path/win32" ||
    module === "url"
  ) {
    return module.replace("/", ".")
  }
}

const builtinOf = (
  sourceCode: SourceCode,
  expression: Expression,
  seen = new Set<TSESTree.Node>(),
): string | undefined => {
  const node = unwrap(expression)
  if (node.type === "MemberExpression") {
    const parent = builtinOf(sourceCode, node.object, seen)
    const name = memberName(node)
    if (parent && name) return `${parent}.${name}`
  }

  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee)
    const [argument] = node.arguments
    if (
      callee.type === "Identifier" &&
      callee.name === "require" &&
      !definitionOf(sourceCode, callee) &&
      node.arguments.length === 1 &&
      argument &&
      argument.type !== "SpreadElement"
    ) {
      return builtinModule(stringValue(argument))
    }
  }

  if (node.type !== "Identifier") return
  const definition = definitionOf(sourceCode, node)
  if (!definition) return node.name === "URL" ? "url.URL" : undefined
  if (
    definition.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration"
  ) {
    const module = builtinModule(definition.parent.source.value)
    if (!module || definition.parent.importKind === "type") return
    if (definition.node.type !== "ImportSpecifier") return module
    if (definition.node.importKind === "type") return
    const imported = definition.node.imported
    const name = imported.type === "Identifier" ? imported.name : imported.value
    return name === "default" ? module : `${module}.${name}`
  }

  if (definition.type !== "Variable" || definition.parent.kind !== "const")
    return
  const { id, init } = definition.node
  if (!init || seen.has(definition.node)) return
  seen.add(definition.node)
  if (id.type === "Identifier") return builtinOf(sourceCode, init, seen)
  if (id.type !== "ObjectPattern") return

  for (const property of id.properties) {
    if (
      property.type !== "Property" ||
      property.value.type !== "Identifier" ||
      property.value.name !== node.name
    )
      continue
    const name =
      !property.computed && property.key.type === "Identifier"
        ? property.key.name
        : property.key.type === "Literal" &&
            typeof property.key.value === "string"
          ? property.key.value
          : undefined
    const module = builtinOf(sourceCode, init, seen)
    if (module && name) return `${module}.${name}`
  }
}

const pathMember = /^path(?:\.(posix|win32))?\.(join|resolve|dirname)$/

const fileOrigin = (
  sourceCode: SourceCode,
  expression: Expression,
  seen = new Set<TSESTree.Node>(),
): "url" | "path" | undefined => {
  const node = unwrap(expression)
  if (
    node.type === "MemberExpression" &&
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.object.property.name === "meta"
  ) {
    const name = memberName(node)
    if (name === "url") return "url"
    if (name === "dirname" || name === "filename") return "path"
  }

  if (node.type === "Identifier") {
    const definition = definitionOf(sourceCode, node)
    if (
      !definition &&
      (node.name === "__dirname" || node.name === "__filename")
    )
      return "path"
    if (
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      definition.node.id.type === "Identifier" &&
      definition.node.init &&
      !seen.has(definition.node)
    ) {
      seen.add(definition.node)
      return fileOrigin(sourceCode, definition.node.init, seen)
    }
  }

  if (node.type === "CallExpression") {
    const [argument] = node.arguments
    if (!argument || argument.type === "SpreadElement") return
    const builtin = builtinOf(sourceCode, node.callee)
    if (
      builtin === "url.fileURLToPath" &&
      fileOrigin(sourceCode, argument, seen) === "url"
    )
      return "path"
    if (
      builtin &&
      pathMember.exec(builtin)?.[2] === "dirname" &&
      fileOrigin(sourceCode, argument, seen) === "path"
    )
      return "path"
  }
}

const isAbsoluteURL = (value: string | undefined) => {
  if (value === undefined) return false
  try {
    const url = new URL(value)
    return (
      new URL(value, "file://example.invalid/lint-base/file").href === url.href
    )
  } catch {
    return false
  }
}

export default createRule<[], "fileRelativePath">({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow building paths and URLs relative to the current file.",
    },
    schema: [],
    messages: {
      fileRelativePath:
        "Resolve the enclosing package root first, then build the path or URL from that root.",
    },
  },
  defaultOptions: [],
  create(context) {
    const { sourceCode } = context
    return {
      NewExpression(node) {
        const [target, base] = node.arguments
        if (
          !target ||
          !base ||
          target.type === "SpreadElement" ||
          base.type === "SpreadElement" ||
          builtinOf(sourceCode, node.callee) !== "url.URL"
        )
          return
        if (
          fileOrigin(sourceCode, base) === "url" &&
          !isAbsoluteURL(stringValue(target))
        ) {
          context.report({ node, messageId: "fileRelativePath" })
        }
      },
      CallExpression(node) {
        const [base, ...segments] = node.arguments
        if (
          !base ||
          base.type === "SpreadElement" ||
          segments.length === 0 ||
          segments.some((segment) => segment.type === "SpreadElement")
        )
          return
        const builtin = builtinOf(sourceCode, node.callee)
        const method = builtin && pathMember.exec(builtin)
        if (
          !method ||
          method[2] === "dirname" ||
          fileOrigin(sourceCode, base) !== "path"
        )
          return

        if (
          method[2] === "resolve" &&
          segments.some((segment) => {
            if (segment.type === "SpreadElement") return false
            const value = stringValue(segment)
            if (value === undefined) return false
            if (method[1] === "posix") return posix.isAbsolute(value)
            // A root-relative Windows path can still inherit the current file's drive.
            const isWin32Independent =
              win32.isAbsolute(value) &&
              /^[A-Za-z]:|^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(value)
            if (method[1] === "win32") return isWin32Independent
            return process.platform === "win32"
              ? isWin32Independent
              : posix.isAbsolute(value)
          })
        )
          return

        context.report({ node, messageId: "fileRelativePath" })
      },
    }
  },
})
