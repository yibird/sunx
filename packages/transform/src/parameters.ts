import type {
  BindingPattern,
  BindingRestElement,
  ParamPattern,
  TSModuleDeclaration,
  TSType,
  TSTypeName,
  TSTypeQuery,
} from "oxc-parser";

/** 剥离括号类型包裹（如 `(Repo)`），还原内层真实类型节点。 */
function unwrapParens(type: TSType | undefined): TSType | undefined {
  let current = type;
  while (current?.type === "TSParenthesizedType") current = current.typeAnnotation;
  return current;
}

/** 递归收集顶层变量声明及其解构模式中的所有值绑定标识符。 */
export function collectPatternBindings(
  pattern: BindingPattern | BindingRestElement,
  bindings: Set<string>,
): void {
  switch (pattern.type) {
    case "Identifier":
      bindings.add(pattern.name);
      break;
    case "AssignmentPattern":
      collectPatternBindings(pattern.left, bindings);
      break;
    case "RestElement":
      collectPatternBindings(pattern.argument, bindings);
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) {
        if (element) collectPatternBindings(element, bindings);
      }
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        if (property.type === "RestElement") collectPatternBindings(property.argument, bindings);
        else collectPatternBindings(property.value, bindings);
      }
      break;
  }
}

/** 将标识符或点分限定名（如 `Ns.Sub.TOKEN`）提取为根标识符与规范化路径；其他形态（如 `import(...)` / `this`）返回 undefined。 */
function readEntityName(
  node: TSTypeName | TSTypeQuery["exprName"],
): { readonly root: string; readonly text: string } | undefined {
  if (node.type === "Identifier") return { root: node.name, text: node.name };
  if (node.type === "TSQualifiedName") {
    const left = readEntityName(node.left);
    if (!left) return undefined;
    return { root: left.root, text: `${left.text}.${node.right.name}` };
  }
  return undefined;
}

/** 判断类型引用名是否为 `Injected` / `OptionalInjected` 或其命名空间限定形式。 */
function readInjectedMarkerKind(typeName: TSTypeName): "required" | "optional" | undefined {
  const name =
    typeName.type === "Identifier"
      ? typeName.name
      : typeName.type === "TSQualifiedName"
        ? typeName.right.name
        : undefined;
  if (name === "Injected") return "required";
  if (name === "OptionalInjected") return "optional";
  return undefined;
}

/** 判断 `TSModuleDeclaration` 是否包含运行时实体（跳过纯类型命名空间与 `declare`）。 */
export function isInstantiatedNamespace(node: TSModuleDeclaration): boolean {
  if (node.declare || node.global || !node.body) return false;
  for (const stmt of node.body.body) {
    const inner = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (!inner) continue;
    if (inner.type === "VariableDeclaration" && !inner.declare) return true;
    if (inner.type === "FunctionDeclaration" && inner.id && !inner.declare) return true;
    if (inner.type === "ClassDeclaration" && inner.id && !inner.declare) return true;
    if (inner.type === "TSEnumDeclaration" && !inner.declare) return true;
    if (inner.type === "TSImportEqualsDeclaration" && inner.importKind !== "type") return true;
    if (
      inner.type === "TSModuleDeclaration" &&
      inner.kind === "namespace" &&
      isInstantiatedNamespace(inner)
    ) {
      return true;
    }
  }
  return false;
}

/** 只把明确存在的值绑定写为 Token。即使参数类型被擦除，也保留其位置和类型文本，供 Core 精确报错。 */
export function parameterDescriptor(
  param: ParamPattern,
  index: number,
  source: string,
  bindings: ReadonlySet<string>,
  namespaces: ReadonlySet<string>,
  generics: ReadonlySet<string>,
): string {
  let pattern = param.type === "TSParameterProperty" ? param.parameter : param;
  if (pattern.type === "AssignmentPattern") pattern = pattern.left;
  const annotation = "typeAnnotation" in pattern ? pattern.typeAnnotation : undefined;
  const rawType = annotation?.typeAnnotation;
  const type = unwrapParens(rawType);
  const typeName = rawType ? source.slice(rawType.start, rawType.end) : "<untyped>";
  const isOptionalParam = "optional" in pattern && Boolean(pattern.optional);

  if (pattern.type === "Identifier" && type?.type === "TSTypeReference") {
    const typeArgs = type.typeArguments;
    const markerKind = readInjectedMarkerKind(type.typeName);
    // 识别 `Injected<typeof TOKEN>`、`OptionalInjected<typeof TOKEN>` 与其 `<Ns>.*` 形式。
    const isInjectedMarker =
      typeArgs != null &&
      markerKind !== undefined &&
      !(type.typeName.type === "Identifier" && generics.has(type.typeName.name));
    if (isInjectedMarker) {
      const markerName = markerKind === "optional" ? "OptionalInjected" : "Injected";
      const isOptional = isOptionalParam || markerKind === "optional";
      const args = typeArgs.params;
      const arg = args.length === 1 ? unwrapParens(args[0]) : undefined;
      if (arg?.type === "TSTypeQuery" && !arg.typeArguments) {
        const entity = readEntityName(arg.exprName);
        if (entity && bindings.has(entity.root) && !generics.has(entity.root)) {
          return `{ kind: "token", index: ${index}, token: ${entity.text}${isOptional ? ", optional: true" : ""} }`;
        }
      }
      return JSON.stringify({
        kind: "unresolved",
        index,
        typeName,
        reason: `${markerName}<typeof TOKEN> requires a single typeof reference to an in-scope value token`,
      });
    }

    if (!type.typeArguments) {
      const optionalSuffix = isOptionalParam ? ", optional: true" : "";
      if (type.typeName.type === "Identifier") {
        const name = type.typeName.name;
        if (bindings.has(name) && !generics.has(name))
          return `{ kind: "token", index: ${index}, token: ${name}${optionalSuffix} }`;
      } else if (type.typeName.type === "TSQualifiedName") {
        const entity = readEntityName(type.typeName);
        if (entity && namespaces.has(entity.root) && !generics.has(entity.root)) {
          return `{ kind: "token", index: ${index}, token: ${entity.text}${optionalSuffix} }`;
        }
      }
    }
  }
  return JSON.stringify({
    kind: "unresolved",
    index,
    typeName,
    reason: isOptionalParam
      ? "optional constructor parameter must reference a runtime class or Injected/OptionalInjected<typeof TOKEN>"
      : "expected a runtime class reference or Injected<typeof TOKEN>, not a type-only, generic, rest or destructured parameter",
  });
}
