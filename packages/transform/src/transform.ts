import { stat } from "node:fs/promises";
import type { Class, parseSync as OxcParseSync } from "oxc-parser";
import { METADATA_KEY_LITERAL, TSX_EXT, hasIgnoreDirective } from "./source.ts";
import {
  collectPatternBindings,
  isInstantiatedNamespace,
  parameterDescriptor,
} from "./parameters.ts";
import { tryFastZeroDepTransform } from "./fast-path.ts";

let cachedParseSync: typeof OxcParseSync | undefined;
function parseTypeScript(...args: Parameters<typeof OxcParseSync>) {
  cachedParseSync ??= (require("oxc-parser") as typeof import("oxc-parser")).parseSync;
  return cachedParseSync(...args);
}

/** 匹配需要处理的 TypeScript / TSX 文件扩展名（大小写不敏感，兼容 Windows/macOS）。 */
const TS_FILE_FILTER = /\.(?:[cm]?ts|tsx)$/i;

/** 始终跳过的第三方依赖目录与 `.d.ts` 声明文件。 */
const SKIPPED_PATH = /(^|[\\/])node_modules[\\/]|\.d\.[cm]?ts$/i;

/** 快速预检源码是否包含 `class` 关键字，无类文件可直接跳过 AST 解析与反序列化。 */
const CLASS_KEYWORD = /\bclass\b/;

/** `createTransformPlugin` 结果缓存上限（按 `path`、`mtimeMs` 与 `size` 校验）。 */
const MAX_TRANSFORM_CACHE_ENTRIES = 1024;

/** 正则匹配 Bun 传入的完整文件路径；同一路径同时命中时以 `exclude` 为准。 */
export interface TransformOptions {
  readonly include?: RegExp;
  readonly exclude?: RegExp;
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
  if (hasIgnoreDirective(source)) return source;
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
    } else if (
      node.type === "TSModuleDeclaration" &&
      node.kind === "namespace" &&
      node.id.type === "Identifier" &&
      isInstantiatedNamespace(node)
    ) {
      bindings.add(node.id.name);
      namespaces.add(node.id.name);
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

/**
 * 创建供 `Bun.plugin` 和 `Bun.build` 共用的加载插件，调用此函数不会自动注册插件。
 * `include` / `exclude` 匹配完整文件路径；排除规则优先，第三方依赖和声明文件始终交回 Bun 处理。
 */
export function createTransformPlugin(options: TransformOptions = {}): Bun.BunPlugin {
  // 剥离 `g`/`y` 标志，避免正则有状态的 `lastIndex` 在多次匹配之间互相污染。
  const stable = (re?: RegExp) => re && new RegExp(re.source, re.flags.replace(/[gy]/g, ""));
  const include = stable(options.include),
    exclude = stable(options.exclude);
  const cache = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number; readonly contents: string | undefined }
  >();
  return {
    name: "@sunxjs/transform",
    setup(builder) {
      // 仅拦截真实文件命名空间（`namespace: "file"`），避免干扰其他插件提供的虚拟模块。
      builder.onLoad({ filter: TS_FILE_FILTER, namespace: "file" }, async ({ path }) => {
        if (SKIPPED_PATH.test(path) || exclude?.test(path) || (include && !include.test(path)))
          return;
        const loader = TSX_EXT.test(path) ? "tsx" : "ts";
        let fileStat: { readonly mtimeMs: number; readonly size: number } | undefined;
        try {
          fileStat = await stat(path);
        } catch {
          fileStat = undefined;
        }
        if (fileStat) {
          const cached = cache.get(path);
          if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
            cache.delete(path);
            cache.set(path, cached);
            return cached.contents === undefined
              ? undefined
              : { contents: cached.contents, loader };
          }
        }
        const source = await Bun.file(path).text();
        // 无 `class` 关键字、显式忽略或无需改写的文件直接返回 `undefined`，避免向 Bun Zig 加载器拷贝大文件。
        let contents: string | undefined;
        if (!hasIgnoreDirective(source) && CLASS_KEYWORD.test(source)) {
          const fast = tryFastZeroDepTransform(source, path);
          const transformed = fast ?? transformSource(source, path);
          contents = transformed === source ? undefined : transformed;
        }
        if (fileStat) {
          if (cache.has(path)) cache.delete(path);
          else if (cache.size >= MAX_TRANSFORM_CACHE_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(path, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, contents });
        }
        return contents === undefined ? undefined : { contents, loader };
      });
    },
  };
}
