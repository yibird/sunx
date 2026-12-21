// @sunxjs/transform-ignore
import { DEPENDENCIES_METADATA, type ProviderDependency } from "./contracts.ts";
import { DependencyMetadataError } from "./error.ts";
import { NO_DECORATOR_DEPENDENCIES } from "./injectable.ts";
import { isOptionalDependency, isToken } from "./token.ts";

function isIdentChar(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) ||
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    ch === 95 ||
    ch === 36
  );
}

function skipCommentOrString(source: string, start: number): number {
  const ch = source.charCodeAt(start);
  const len = source.length;
  if (ch === 47 && start + 1 < len) {
    const next = source.charCodeAt(start + 1);
    if (next === 47) {
      let i = start + 2;
      while (i < len && source.charCodeAt(i) !== 10) i++;
      return i;
    }
    if (next === 42) {
      let i = start + 2;
      while (i + 1 < len && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
      return i + 1 < len ? i + 2 : len;
    }
  }
  if (ch === 39 || ch === 34) {
    let i = start + 1;
    while (i < len) {
      const cur = source.charCodeAt(i);
      if (cur === 92 && i + 1 < len) {
        i += 2;
        continue;
      }
      if (cur === ch) return i + 1;
      i++;
    }
    return len;
  }
  if (ch === 96) {
    let i = start + 1;
    while (i < len) {
      const cur = source.charCodeAt(i);
      if (cur === 92 && i + 1 < len) {
        i += 2;
        continue;
      }
      if (cur === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          const inner = source.charCodeAt(i);
          if (inner === 47 || inner === 39 || inner === 34 || inner === 96) {
            const next = skipCommentOrString(source, i);
            if (next !== i) {
              i = next;
              continue;
            }
          }
          if (inner === 123) depth++;
          else if (inner === 125) depth--;
          i++;
        }
        continue;
      }
      if (cur === 96) return i + 1;
      i++;
    }
    return len;
  }
  return start;
}

function skipWsAndComments(source: string, start: number): number {
  let i = start;
  const len = source.length;
  while (i < len) {
    const ch = source.charCodeAt(i);
    if (ch <= 32) {
      i++;
      continue;
    }
    if (ch === 47) {
      const next = skipCommentOrString(source, i);
      if (next !== i) {
        i = next;
        continue;
      }
    }
    break;
  }
  return i;
}

/** 编译期或预编译标记：显式证明类自身为零参数构造器（兼容 `bun compile --no-compile-function-source`）。 */
export const ZERO_ARG_CLASS_METADATA = Symbol.for("sunx:zero-arg-class");

function isEsClassConstructor(fn: Function): boolean {
  const desc = Object.getOwnPropertyDescriptor(fn, "prototype");
  return desc !== undefined && desc.writable === false;
}

/**
 * 类自身构造器签名分类：
 * - `0`：非类，或声明了带参数的 `constructor(...)`（含默认值、解构、剩余参数）；
 * - `1`：显式声明了空形参表 `constructor()`；
 * - `2`：未显式声明 `constructor`（基类隐式无参，派生类隐式转发 `super(...args)`）。
 */
const OWN_CTOR_KIND_CACHE = new WeakMap<Function, 0 | 1 | 2>();

function inspectOwnConstructor(type: Function): 0 | 1 | 2 {
  const cached = OWN_CTOR_KIND_CACHE.get(type);
  if (cached !== undefined) return cached;
  if (Object.getOwnPropertyDescriptor(type, ZERO_ARG_CLASS_METADATA)?.value === true) {
    OWN_CTOR_KIND_CACHE.set(type, 1);
    return 1;
  }
  if (!isEsClassConstructor(type)) {
    OWN_CTOR_KIND_CACHE.set(type, 0);
    return 0;
  }
  let kind: 0 | 1 | 2 = 0;
  const source = String(Function.prototype.toString.call(type));
  if (source.includes("[native code]")) {
    kind = type.length === 0 ? (Object.getPrototypeOf(type) === Function.prototype ? 1 : 2) : 0;
    OWN_CTOR_KIND_CACHE.set(type, kind);
    return kind;
  }
  const start = skipWsAndComments(source, 0);
  if (
    source.startsWith("class", start) &&
    (start + 5 >= source.length || !isIdentChar(source.charCodeAt(start + 5)))
  ) {
    // 定位类体起始 `{`
    let i = start + 5;
    const len = source.length;
    while (i < len && source.charCodeAt(i) !== 123) {
      const next = skipCommentOrString(source, i);
      i = next !== i ? next : i + 1;
    }
    if (i < len && source.charCodeAt(i) === 123) {
      i++;
      let depth = 1;
      let prevToken = "";
      let foundConstructor = false;
      let zeroArg = true;
      while (i < len && depth > 0) {
        i = skipWsAndComments(source, i);
        if (i >= len) break;
        const ch = source.charCodeAt(i);
        if (ch === 39 || ch === 34 || ch === 96) {
          i = skipCommentOrString(source, i);
          prevToken = "";
          continue;
        }
        if (ch === 123) {
          depth++;
          prevToken = "{";
          i++;
          continue;
        }
        if (ch === 125) {
          depth--;
          prevToken = "}";
          i++;
          continue;
        }
        if (depth === 1 && isIdentChar(ch)) {
          const wordStart = i;
          i++;
          while (i < len && isIdentChar(source.charCodeAt(i))) i++;
          const word = source.slice(wordStart, i);
          if (
            word === "constructor" &&
            prevToken !== "." &&
            prevToken !== "static" &&
            prevToken !== "get" &&
            prevToken !== "set" &&
            prevToken !== "async" &&
            prevToken !== "*"
          ) {
            const after = skipWsAndComments(source, i);
            if (after < len && source.charCodeAt(after) === 40) {
              foundConstructor = true;
              const paramStart = skipWsAndComments(source, after + 1);
              zeroArg = paramStart < len && source.charCodeAt(paramStart) === 41;
              break;
            }
          }
          prevToken = word;
          continue;
        }
        prevToken = source[i]!;
        i++;
      }
      kind = !foundConstructor ? 2 : zeroArg ? 1 : 0;
    }
  }
  OWN_CTOR_KIND_CACHE.set(type, kind);
  return kind;
}

/**
 * 判断无自有元数据的类（含派生类）是否可严格证明为零参数构造：
 * - 类自身显式声明 `constructor()`（`kind === 1`）时直接为零参数；
 * - 类自身省略 `constructor`（`kind === 2`）时沿原型链逐层核验祖先构造器，禁止祖先声明非空依赖元数据或带参构造器。
 */
function isProvablyZeroArgClass(type: Function): boolean {
  if (type.length !== 0) return false;
  const ownKind = inspectOwnConstructor(type);
  if (ownKind === 1) return true;
  if (ownKind === 0) return false;

  let proto: unknown = Object.getPrototypeOf(type);
  while (proto !== Function.prototype) {
    if (typeof proto !== "function" || proto.length !== 0) return false;
    if (Object.hasOwn(proto, DEPENDENCIES_METADATA)) return false;
    if (Object.hasOwn(proto, "inject")) {
      const desc = Object.getOwnPropertyDescriptor(proto, "inject");
      if (!desc || desc.get || desc.value !== NO_DECORATOR_DEPENDENCIES) return false;
    }
    const protoKind = inspectOwnConstructor(proto);
    if (protoKind === 0) return false;
    if (protoKind === 1) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return true;
}

/**
 * 读取当前类自身的 v1 元数据，按参数索引而非描述符的遍历顺序排列依赖（支持普通 Token 与可选依赖）。
 * 父类的签名不能替代子类的签名；严格可证的无参类（含使用 `inject()` 的基类与派生类）允许省略 `@Injectable()`。
 * @throws {DependencyMetadataError} 元数据缺失、求值失败、索引不合法或参数无法映射为运行时 Token 时抛出。
 */
export function readClassDependencies(
  type: Function,
  moduleName: string,
): readonly ProviderDependency[] {
  const owner = `class "${type.name || "<anonymous class>"}" in module "${moduleName}"`;
  const fail = (message: string, cause?: unknown) =>
    new DependencyMetadataError(`${owner}: ${message}`, { cause });

  // 显式静态声明（含 `static get inject()` getter，便于规避 ESM TDZ）优先于 Transform 注入的元数据；不需要 preload。
  const injectDescriptor = Object.getOwnPropertyDescriptor(type, "inject");
  if (injectDescriptor !== undefined) {
    let declared: unknown;
    try {
      declared = injectDescriptor.get ? injectDescriptor.get.call(type) : injectDescriptor.value;
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw fail(`Could not read static inject: ${detail}`, cause);
    }
    // 空装饰器是标记，不覆盖 Transform 的签名；用户手写的空 static inject 仍需完整校验。
    if (
      declared !== undefined &&
      !(declared === NO_DECORATOR_DEPENDENCIES && Object.hasOwn(type, DEPENDENCIES_METADATA))
    ) {
      if (!Array.isArray(declared)) throw fail("static inject must be an array of runtime tokens.");
      if (declared.length < type.length)
        throw fail("static inject is missing required constructor parameters.");
      const dependencies: ProviderDependency[] = new Array(declared.length);
      // 显式按索引遍历，避免 `forEach` 跳过稀疏数组空洞（如 `[Repo, , Logger]`）。
      for (let index = 0; index < declared.length; index++) {
        const entry = declared[index];
        if (!Object.hasOwn(declared, index) || (!isToken(entry) && !isOptionalDependency(entry))) {
          throw fail(`static inject contains an invalid token at index ${index}.`);
        }
        dependencies[index] = entry;
      }
      return Object.freeze(dependencies);
    }
  }

  const read: unknown = Object.getOwnPropertyDescriptor(type, DEPENDENCIES_METADATA)?.value;
  if (typeof read !== "function") {
    if (isProvablyZeroArgClass(type)) {
      return NO_DECORATOR_DEPENDENCIES;
    }
    throw fail(
      "No own constructor metadata. Enable @sunxjs/transform/preload (including for tests), transform the package at build time, declare `static inject = [...]` / use @Injectable, or use a Factory Provider with explicit inject tokens.",
    );
  }

  let metadata: unknown;
  try {
    metadata = read.call(type);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw fail(`Could not evaluate constructor dependency metadata: ${detail}`, cause);
  }
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("version" in metadata) ||
    metadata.version !== 1
  ) {
    throw fail("Unsupported constructor metadata version (expected version 1).");
  }
  if (!("dependencies" in metadata) || !Array.isArray(metadata.dependencies))
    throw fail("Expected a dependencies array.");
  const entries: readonly unknown[] = metadata.dependencies;
  if (entries.length < type.length)
    throw fail("Metadata is missing required constructor parameters.");
  const dependencies: ProviderDependency[] = new Array(entries.length);
  for (const item of entries) {
    // 逐项校验参数索引合法且不重复（利用稀疏数组 `Object.hasOwn(dependencies, item.index)` 实现 O(1) 去重）。
    if (
      !item ||
      typeof item !== "object" ||
      !("index" in item) ||
      typeof item.index !== "number" ||
      !Number.isInteger(item.index) ||
      item.index < 0 ||
      item.index >= entries.length ||
      Object.hasOwn(dependencies, item.index)
    ) {
      throw fail("Invalid, missing or duplicate constructor parameter index.");
    }
    if (
      "kind" in item &&
      item.kind === "unresolved" &&
      "typeName" in item &&
      typeof item.typeName === "string" &&
      "reason" in item &&
      typeof item.reason === "string"
    ) {
      throw fail(
        `Cannot resolve parameter ${item.index} (${item.typeName}): ${item.reason}. Declare static inject, @Injectable(...), or use an explicit Factory Provider.`,
      );
    }
    if (!("kind" in item) || item.kind !== "token" || !("token" in item) || !isToken(item.token)) {
      throw fail(`Invalid dependency descriptor at parameter ${item.index}.`);
    }
    const isOptional = "optional" in item && item.optional === true;
    dependencies[item.index] = isOptional ? { token: item.token, optional: true } : item.token;
  }
  return dependencies;
}
