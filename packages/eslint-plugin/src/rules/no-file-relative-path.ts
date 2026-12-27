import type { TSESLint, TSESTree } from "@typescript-eslint/utils"

import { posix, win32 } from "node:path"

import { createRule } from "@/utils"

type Expression = TSESTree.Expression
type SourceCode = TSESLint.SourceCode

const isExpression = (
  argument: TSESTree.CallExpressionArgument,
): argument is Expression => argument.type !== "SpreadElement"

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

const propertyName = ({ computed, key }: TSESTree.Property) => {
  if (!computed && key.type === "Identifier") return key.name
  if (key.type === "Literal" && typeof key.value === "string") return key.value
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

const requiredModule = (
  sourceCode: SourceCode,
  node: TSESTree.CallExpression,
) => {
  const callee = unwrap(node.callee)
  const [argument] = node.arguments
  if (
    callee.type === "Identifier" &&
    callee.name === "require" &&
    !definitionOf(sourceCode, callee) &&
    node.arguments.length === 1 &&
    argument &&
    isExpression(argument)
  ) {
    return builtinModule(stringValue(argument))
  }
}

const importedBuiltin = (
  specifier: TSESTree.Node,
  declaration: TSESTree.ImportDeclaration,
) => {
  const module = builtinModule(declaration.source.value)
  if (!module || declaration.importKind === "type") return
  if (specifier.type !== "ImportSpecifier") return module
  if (specifier.importKind === "type") return
  const { imported } = specifier
  const name = imported.type === "Identifier" ? imported.name : imported.value
  return name === "default" ? module : `${module}.${name}`
}

/** Returns the dotted name of a `path` or `url` builtin, such as `path.posix.join`. */
const builtinOf = (
  sourceCode: SourceCode,
  expression: Expression,
  seen = new Set<TSESTree.Node>(),
): string | undefined => {
  const node = unwrap(expression)
  if (node.type === "MemberExpression") {
    const name = memberName(node)
    if (!name) return
    const object = unwrap(node.object)
    if (
      name === "URL" &&
      object.type === "Identifier" &&
      object.name === "globalThis" &&
      !definitionOf(sourceCode, object)
    )
      return "url.URL"
    const parent = builtinOf(sourceCode, object, seen)
    return parent ? `${parent}.${name}` : undefined
  }
  if (node.type === "CallExpression") return requiredModule(sourceCode, node)
  if (node.type !== "Identifier") return

  const definition = definitionOf(sourceCode, node)
  if (!definition) return node.name === "URL" ? "url.URL" : undefined
  if (
    definition.type === "ImportBinding" &&
    definition.parent.type === "ImportDeclaration"
  ) {
    return importedBuiltin(definition.node, definition.parent)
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
    const module = builtinOf(sourceCode, init, seen)
    const name = propertyName(property)
    if (module && name) return `${module}.${name}`
  }
}

const parsePathBuiltin = (builtin: string | undefined) =>
  builtin === undefined
    ? undefined
    : /^path(?:\.(?<platform>posix|win32))?\.(?<method>join|resolve|dirname)$/.exec(
        builtin,
      )?.groups

const fileOrigin = (
  sourceCode: SourceCode,
  expression: Expression,
  seen = new Set<TSESTree.Node>(),
): "url" | "path" | undefined => {
  const node = unwrap(expression)
  if (node.type === "MemberExpression") {
    const object = unwrap(node.object)
    if (
      object.type === "MetaProperty" &&
      object.meta.name === "import" &&
      object.property.name === "meta"
    ) {
      const name = memberName(node)
      if (name === "url") return "url"
      if (name === "dirname" || name === "filename") return "path"
    }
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
    if (!argument || !isExpression(argument)) return
    const builtin = builtinOf(sourceCode, node.callee)
    if (
      builtin === "url.fileURLToPath" &&
      fileOrigin(sourceCode, argument, seen) === "url"
    )
      return "path"
    if (
      parsePathBuiltin(builtin)?.method === "dirname" &&
      fileOrigin(sourceCode, argument, seen) === "path"
    )
      return "path"
  }
}

const ignoresBaseURL = (value: string | undefined) => {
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

const ignoresBasePath = (
  segments: Expression[],
  platform: string = process.platform,
) => {
  if (platform !== "win32") {
    return segments.some((segment) => {
      const value = stringValue(segment)
      return value !== undefined && posix.isAbsolute(value)
    })
  }

  // The rightmost drive wins, even when its segment is drive-relative.
  let device: string | undefined
  let rooted = false
  for (let index = segments.length - 1; index >= 0; index--) {
    const value = stringValue(segments[index])
    if (value === undefined) {
      if (!device) return false
      continue
    }

    const { root } = win32.parse(value)
    const segmentDevice =
      /^[A-Za-z]:/.exec(root)?.[0].toLowerCase() ??
      (root.length > 1
        ? root.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase()
        : undefined)
    if (device && segmentDevice && device !== segmentDevice) continue
    device ??= segmentDevice
    rooted ||= win32.isAbsolute(value)
    if (device && rooted) return true
  }
  return false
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
          !isExpression(target) ||
          !isExpression(base) ||
          builtinOf(sourceCode, node.callee) !== "url.URL"
        )
          return
        if (
          fileOrigin(sourceCode, base) === "url" &&
          !ignoresBaseURL(stringValue(target))
        ) {
          context.report({ node, messageId: "fileRelativePath" })
        }
      },
      CallExpression(node) {
        const [base, ...segments] = node.arguments
        if (
          !base ||
          !isExpression(base) ||
          segments.length === 0 ||
          !segments.every(isExpression)
        )
          return
        const pathBuiltin = parsePathBuiltin(builtinOf(sourceCode, node.callee))
        if (
          !pathBuiltin ||
          pathBuiltin.method === "dirname" ||
          fileOrigin(sourceCode, base) !== "path"
        )
          return

        if (
          pathBuiltin.method === "resolve" &&
          ignoresBasePath(segments, pathBuiltin.platform)
        )
          return

        context.report({ node, messageId: "fileRelativePath" })
      },
    }
  },
})
