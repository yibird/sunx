// @sunxjs/transform-ignore
import { DEPENDENCIES_METADATA } from "../contracts.ts";
import { isEmptyDecoratorDependencies } from "../injectable.ts";
import { isFunc } from "../internal/is.ts";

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
 * - `1`：显式声明了空形参表 `constructor()` 或带 `ZERO_ARG_CLASS_METADATA` 标记；
 * - `2`：源码确认为未显式声明 `constructor`（基类隐式无参，派生类隐式转发 `super(...args)`）；
 * - `3`：`[native code]` 派生类且 `length === 0`（无源码，无法区分显式 `constructor(){super(...)}` 与隐式转发）。
 */
const OWN_CTOR_KIND_CACHE = new WeakMap<Function, 0 | 1 | 2 | 3>();

function inspectOwnConstructor(type: Function): 0 | 1 | 2 | 3 {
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
  let kind: 0 | 1 | 2 | 3 = 0;
  const source = String(Function.prototype.toString.call(type));
  if (source.includes("[native code]")) {
    kind = type.length === 0 ? (Object.getPrototypeOf(type) === Function.prototype ? 1 : 3) : 0;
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
 * 计算类构造实际需要的最少必需形参数量：
 * - 类自身声明了构造器（`ownKind === 0 | 1`）或无源码可检（`ownKind === 3`）时取 `type.length`，
 *   避免误杀显式 `constructor() { super(value); }`、默认参数构造器或 `--no-compile-function-source` 编译产物；
 * - 类自身经源码确认省略了 `constructor`（`ownKind === 2`）会隐式转发 `super(...args)`，沿原型链向上找到首个
 *   非隐式转发祖先并返回其 `proto.length`（基类使用默认参数时 `proto.length === 0`）。
 */
export function requiredConstructorArity(type: Function): number {
  if (type.length > 0) return type.length;
  if (inspectOwnConstructor(type) !== 2) return type.length;

  let proto: unknown = Object.getPrototypeOf(type);
  while (proto && proto !== Function.prototype) {
    if (!isFunc(proto)) return 0;
    if (proto.length > 0) return proto.length;
    if (inspectOwnConstructor(proto) !== 2) return proto.length;
    proto = Object.getPrototypeOf(proto);
  }
  return 0;
}

/**
 * 判断无自有元数据的类（含派生类）是否可严格证明为零参数构造：
 * - 类自身显式声明 `constructor()`（`kind === 1`）时直接为零参数；
 * - 类自身省略 `constructor`（`kind === 2`）或无源码派生类（`kind === 3`）时沿原型链逐层核验祖先构造器，
 *   禁止祖先声明非空依赖元数据或带参构造器。
 */
export function isProvablyZeroArgClass(type: Function): boolean {
  if (type.length !== 0) return false;
  const ownKind = inspectOwnConstructor(type);
  if (ownKind === 1) return true;
  if (ownKind === 0) return false;

  let proto: unknown = Object.getPrototypeOf(type);
  while (proto !== Function.prototype) {
    if (!isFunc(proto) || proto.length !== 0) return false;
    if (Object.hasOwn(proto, DEPENDENCIES_METADATA)) return false;
    if (Object.hasOwn(proto, "inject")) {
      const desc = Object.getOwnPropertyDescriptor(proto, "inject");
      if (!desc || desc.get || !isEmptyDecoratorDependencies(desc.value)) return false;
    }
    const protoKind = inspectOwnConstructor(proto);
    if (protoKind === 0) return false;
    if (protoKind === 1) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return true;
}
