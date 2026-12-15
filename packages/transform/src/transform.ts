import type {
  BindingPattern,
  BindingRestElement,
  Class,
  ParamPattern,
  parseSync as OxcParseSync,
  TSType,
  TSTypeName,
  TSTypeQuery,
} from "oxc-parser";
import { DEPENDENCIES_METADATA_KEY } from "./metadata-contract.ts";

let cachedParseSync: typeof OxcParseSync | undefined;
function parseTypeScript(...args: Parameters<typeof OxcParseSync>) {
  cachedParseSync ??= (require("oxc-parser") as typeof import("oxc-parser")).parseSync;
  return cachedParseSync(...args);
}

/** 预序列化的元数据符号键字面量，避免在每个类声明转换时重复调用 `JSON.stringify`。 */
const METADATA_KEY_LITERAL = JSON.stringify(DEPENDENCIES_METADATA_KEY);

/** 匹配需要处理的 TypeScript / TSX 文件扩展名（大小写不敏感，兼容 Windows/macOS）。 */
const TS_FILE_FILTER = /\.(?:[cm]?ts|tsx)$/i;

/** 匹配 TSX 文件扩展名（大小写不敏感）。 */
const TSX_EXT = /\.tsx$/i;

/** 始终跳过的第三方依赖目录与 `.d.ts` 声明文件。 */
const SKIPPED_PATH = /(^|[\\/])node_modules[\\/]|\.d\.[cm]?ts$/i;

/** 快速预检源码是否包含 `class` 关键字，无类文件可直接跳过 AST 解析与反序列化。 */
const CLASS_KEYWORD = /\bclass\b/;

/**
 * 文件首行为该指令时跳过转换。供不依赖构造参数推断的库源码使用：发布后它们位于 `node_modules`
 * 本就不会被转换；在 monorepo/源码模式下显式跳过可避免无谓的 AST 解析与常驻内存。
 */
export const TRANSFORM_IGNORE_DIRECTIVE = "// @sunxjs/transform-ignore";

/** 正则匹配 Bun 传入的完整文件路径；同一路径同时命中时以 `exclude` 为准。 */
export interface TransformOptions {
  readonly include?: RegExp;
  readonly exclude?: RegExp;
}

/** 剥离括号类型包裹（如 `(Repo)`），还原内层真实类型节点。 */
function unwrapParens(type: TSType | undefined): TSType | undefined {
  let current = type;
  while (current?.type === "TSParenthesizedType") current = current.typeAnnotation;
  return current;
}

/** 递归收集顶层变量声明及其解构模式中的所有值绑定标识符。 */
function collectPatternBindings(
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

/** 判断类型引用名是否为 `Injected` 或 `<Ns>.Injected`。 */
function isInjectedTypeName(typeName: TSTypeName): boolean {
  if (typeName.type === "Identifier") return typeName.name === "Injected";
  return typeName.type === "TSQualifiedName" && typeName.right.name === "Injected";
}

/** 只把明确存在的值绑定写为 Token。即使参数类型被擦除，也保留其位置和类型文本，供 Core 精确报错。 */
function parameterDescriptor(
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

  // 可选参数（如 `dep?: Dep`）在未显式声明 optional 语义时不能静默当成必选依赖，需显式交回用户处理。
  if ("optional" in pattern && pattern.optional) {
    return JSON.stringify({
      kind: "unresolved",
      index,
      typeName,
      reason:
        "optional constructor parameters are not inferred automatically; use explicit inject or a Factory Provider",
    });
  }

  if (pattern.type === "Identifier" && type?.type === "TSTypeReference") {
    const typeArgs = type.typeArguments;
    // 识别 `Injected<typeof TOKEN>` 与 `<Ns>.Injected<typeof Ns.TOKEN>` 注入标记。
    const isInjectedMarker =
      typeArgs != null &&
      isInjectedTypeName(type.typeName) &&
      !(type.typeName.type === "Identifier" && generics.has(type.typeName.name));
    if (isInjectedMarker) {
      const args = typeArgs.params;
      const arg = args.length === 1 ? unwrapParens(args[0]) : undefined;
      if (arg?.type === "TSTypeQuery" && !arg.typeArguments) {
        const entity = readEntityName(arg.exprName);
        if (entity && bindings.has(entity.root) && !generics.has(entity.root)) {
          return `{ kind: "token", index: ${index}, token: ${entity.text} }`;
        }
      }
      return JSON.stringify({
        kind: "unresolved",
        index,
        typeName,
        reason:
          "Injected<typeof TOKEN> requires a single typeof reference to an in-scope value token",
      });
    }

    if (!type.typeArguments) {
      if (type.typeName.type === "Identifier") {
        const name = type.typeName.name;
        if (bindings.has(name) && !generics.has(name))
          return `{ kind: "token", index: ${index}, token: ${name} }`;
      } else if (type.typeName.type === "TSQualifiedName") {
        const entity = readEntityName(type.typeName);
        if (entity && namespaces.has(entity.root) && !generics.has(entity.root)) {
          return `{ kind: "token", index: ${index}, token: ${entity.text} }`;
        }
      }
    }
  }
  return JSON.stringify({
    kind: "unresolved",
    index,
    typeName,
    reason:
      "expected a runtime class reference or Injected<typeof TOKEN>, not a type-only, generic, rest or destructured parameter",
  });
}

/**
 * 在模块顶层的具名类声明后写入构造参数元数据，确保下一条语句即可读取。Token 引用延迟到读取时求值，支持引用后声明的类。
 *
 * 无法推断的类不会让整个模块加载失败：派生类缺少显式构造函数时写入一个“按需抛错”的
 * 元数据读取器；该 thunk 只在类真的被当作 Class Provider 时执行。显式 `static inject`
 * 或 `@Injectable` 仍然优先，因此这些逃生口不需要 Transform。
 *
 * @param path 用于错误定位和选择解析模式；`.tsx` 按 TSX 解析。
 * @throws {SyntaxError} 源码存在语法错误。
 */
export function transformSource(source: string, path = "source.ts"): string {
  const parsed = parseTypeScript(path, source, {
    lang: TSX_EXT.test(path) ? "tsx" : "ts",
    sourceType: "module",
  });
  if (parsed.errors.length) {
    const details = parsed.errors.map((error) => error.codeframe ?? error.message).join("\n");
    throw new SyntaxError(`@sunxjs/transform could not parse ${path}:\n${details}`);
  }

  const bindings = new Set<string>();
  const namespaces = new Set<string>();
  const classes: Class[] = [];
  for (const statement of parsed.program.body) {
    // 收集值语义的顶层导入绑定（跳过 `import type` 与内联 `type` 导入，避免生成运行时引用）。
    if (statement.type === "ImportDeclaration" && statement.importKind !== "type") {
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          bindings.add(specifier.local.name);
          namespaces.add(specifier.local.name);
        } else if (
          specifier.type === "ImportDefaultSpecifier" ||
          (specifier.type === "ImportSpecifier" && specifier.importKind !== "type")
        ) {
          bindings.add(specifier.local.name);
        }
      }
    } else if (statement.type === "TSImportEqualsDeclaration" && statement.importKind !== "type") {
      // 兼容 `.cts` 中的 `import Dep = require("./dep")` 语法。
      bindings.add(statement.id.name);
      namespaces.add(statement.id.name);
    }
    const node =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (!node) continue;
    // 匿名默认导出的类与 `declare` 环境声明跳过：前者无可用绑定名，后者无运行时实体。
    if (node.type === "ClassDeclaration" && node.id && !node.declare) {
      classes.push(node);
      bindings.add(node.id.name);
    } else if (node.type === "FunctionDeclaration" && node.id && !node.declare) {
      bindings.add(node.id.name);
    } else if (node.type === "VariableDeclaration" && !node.declare) {
      for (const declarator of node.declarations) {
        collectPatternBindings(declarator.id, bindings);
      }
    }
  }

  if (!classes.length) return source;

  const pieces: string[] = [];
  let cursor = 0;
  for (const cls of classes) {
    const ctor = cls.body.body.find(
      (m) => m.type === "MethodDefinition" && m.kind === "constructor" && m.value.body !== null,
    );
    const name = cls.id!.name;
    // 省略构造函数的子类会转发参数，写入空列表会丢失父类依赖。
    // 不在加载阶段抛错，避免未被当作 Provider 的错误类/工具类阻断整个应用；
    // 同时检查 `isExtensible` 防止被装饰器冻结的非 DI 类在模块加载期抛出 TypeError。
    if (cls.superClass && !ctor) {
      const message = `@sunxjs/transform cannot infer inherited constructor dependencies for ${name} in ${path}; add an explicit constructor, static inject, @Injectable, or use a Factory Provider.`;
      pieces.push(
        source.slice(cursor, cls.end),
        `;if(globalThis.Object.isExtensible(${name}))globalThis.Object.defineProperty(${name}, globalThis.Symbol.for(${METADATA_KEY_LITERAL}), { configurable: true, value: () => { throw new SyntaxError(${JSON.stringify(message)}); } });`,
      );
      cursor = cls.end;
      continue;
    }
    const params = ctor?.type === "MethodDefinition" ? ctor.value.params : [];
    const generics = new Set(cls.typeParameters?.params.map((p) => p.name.name));
    const deps = params.map((param, index) =>
      parameterDescriptor(param, index, source, bindings, namespaces, generics),
    );
    pieces.push(
      source.slice(cursor, cls.end),
      `;if(globalThis.Object.isExtensible(${name}))globalThis.Object.defineProperty(${name}, globalThis.Symbol.for(${METADATA_KEY_LITERAL}), { configurable: true, value: () => ({ version: 1, dependencies: [${deps.join(", ")}] }) });`,
    );
    cursor = cls.end;
  }
  return pieces.join("") + source.slice(cursor);
}

const REQUIRES_AST = /\b(?:constructor|extends|declare)\b/;
const isIdentStart = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdentPart = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);

/**
 * 仅在完全无歧义的纯零参顶层类文件中跳过加载 `oxc-parser`（节省原生 `.node` 模块常驻内存与启动时间）。
 * 遇到任何 `constructor` / `extends` / `declare` / `.tsx` / 正则斜杠 / 模板插值 / 嵌套类 / 匿名类
 * 即刻返回 `undefined` 并无缝回落到完整 `oxc-parser` AST 转换。
 */
export function tryFastZeroDepTransform(source: string, path: string): string | undefined {
  if (TSX_EXT.test(path) || REQUIRES_AST.test(source)) return undefined;
  const len = source.length;
  let i = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let prevChar = "";
  const classes: Array<{ name: string; end: number }> = [];

  const skipWsAndComments = (): boolean => {
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
        i++;
        continue;
      }
      if (c === 47 && i + 1 < len) {
        const n = source.charCodeAt(i + 1);
        if (n === 47) {
          i += 2;
          while (i < len && source.charCodeAt(i) !== 10) i++;
          continue;
        }
        if (n === 42) {
          i += 2;
          let closed = false;
          while (i + 1 < len) {
            if (source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47) {
              i += 2;
              closed = true;
              break;
            }
            i++;
          }
          if (!closed) return false;
          continue;
        }
      }
      break;
    }
    return true;
  };

  const skipString = (quote: number): boolean => {
    i++;
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 92) {
        i += 2;
        continue;
      }
      if (quote === 96 && c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) return false;
      if (quote !== 96 && (c === 10 || c === 13)) return false;
      i++;
      if (c === quote) return true;
    }
    return false;
  };

  while (i < len) {
    if (!skipWsAndComments()) return undefined;
    if (i >= len) break;
    const c = source.charCodeAt(i);
    if (c === 34 || c === 39 || c === 96) {
      if (!skipString(c)) return undefined;
      prevChar = '"';
      continue;
    }
    if (c === 47) return undefined; // bare `/` may start a regex literal; defer to oxc-parser
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      const word = source.slice(start, i);
      if (word === "class") {
        if (
          brace !== 0 ||
          paren !== 0 ||
          bracket !== 0 ||
          prevChar === "." ||
          prevChar === "=" ||
          prevChar === "(" ||
          prevChar === "," ||
          prevChar === ":" ||
          prevChar === "?" ||
          prevChar === "["
        ) {
          return undefined;
        }
        if (!skipWsAndComments() || i >= len || !isIdentStart(source.charCodeAt(i)))
          return undefined;
        const nameStart = i;
        i++;
        while (i < len && isIdentPart(source.charCodeAt(i))) i++;
        const name = source.slice(nameStart, i);
        // Scan class header until opening `{` at depth 0
        let angle = 0;
        while (i < len) {
          if (!skipWsAndComments()) return undefined;
          if (i >= len) return undefined;
          const hc = source.charCodeAt(i);
          if (hc === 34 || hc === 39 || hc === 96) {
            if (!skipString(hc)) return undefined;
            continue;
          }
          if (hc === 47) return undefined;
          if (hc === 60) {
            angle++;
            i++;
            continue;
          }
          if (hc === 62) {
            if (angle > 0) angle--;
            i++;
            continue;
          }
          if ((hc === 59 || hc === 61) && angle === 0) return undefined;
          if (hc === 123 && angle === 0) break;
          i++;
        }
        if (i >= len || source.charCodeAt(i) !== 123) return undefined;
        // Scan class body `{ ... }`
        let bodyDepth = 0;
        while (i < len) {
          if (!skipWsAndComments()) return undefined;
          if (i >= len) return undefined;
          const bc = source.charCodeAt(i);
          if (bc === 34 || bc === 39 || bc === 96) {
            if (!skipString(bc)) return undefined;
            continue;
          }
          if (bc === 47) return undefined;
          if (bc === 123) bodyDepth++;
          else if (bc === 125) {
            bodyDepth--;
            if (bodyDepth === 0) {
              i++;
              classes.push({ name, end: i });
              break;
            }
          }
          i++;
        }
        if (bodyDepth !== 0) return undefined;
        prevChar = "}";
        continue;
      }
      prevChar = "w";
      continue;
    }
    if (c === 123) brace++;
    else if (c === 125) {
      if (--brace < 0) return undefined;
    } else if (c === 40) paren++;
    else if (c === 41) {
      if (--paren < 0) return undefined;
    } else if (c === 91) bracket++;
    else if (c === 93) {
      if (--bracket < 0) return undefined;
    }
    prevChar = source[i]!;
    i++;
  }

  if (brace !== 0 || paren !== 0 || bracket !== 0) return undefined;
  if (classes.length === 0) return source;
  const pieces: string[] = [];
  let cursor = 0;
  for (const cls of classes) {
    pieces.push(
      source.slice(cursor, cls.end),
      `;if(globalThis.Object.isExtensible(${cls.name}))globalThis.Object.defineProperty(${cls.name}, globalThis.Symbol.for(${METADATA_KEY_LITERAL}), { configurable: true, value: () => ({ version: 1, dependencies: [] }) });`,
    );
    cursor = cls.end;
  }
  return pieces.join("") + source.slice(cursor);
}

/**
 * 创建供 `Bun.plugin` 和 `Bun.build` 共用的加载插件，调用此函数不会自动注册插件。
 * `include` / `exclude` 匹配完整文件路径；排除规则优先，第三方依赖和声明文件始终交回 Bun 处理。
 */
export function createTransformPlugin(options: TransformOptions = {}): Bun.BunPlugin {
  // 剥离 `g`/`y` 标志，避免正则有状态的 `lastIndex` 在多次匹配之间互相污染。
  const stable = (re?: RegExp) => re && new RegExp(re.source, re.flags.replace(/[gy]/g, ""));
  const include = stable(options.include),
    exclude = stable(options.exclude);
  return {
    name: "@sunxjs/transform",
    setup(builder) {
      // 仅拦截真实文件命名空间（`namespace: "file"`），避免干扰其他插件提供的虚拟模块。
      builder.onLoad({ filter: TS_FILE_FILTER, namespace: "file" }, async ({ path }) => {
        if (SKIPPED_PATH.test(path) || exclude?.test(path) || (include && !include.test(path)))
          return;
        const source = await Bun.file(path).text();
        const loader = TSX_EXT.test(path) ? "tsx" : "ts";
        // 无 `class` 关键字或显式声明忽略的文件直接跳过 AST 解析，显著降低启动开销与常驻内存。
        if (source.startsWith(TRANSFORM_IGNORE_DIRECTIVE) || !CLASS_KEYWORD.test(source))
          return { contents: source, loader };
        const fast = tryFastZeroDepTransform(source, path);
        return { contents: fast ?? transformSource(source, path), loader };
      });
    },
  };
}
