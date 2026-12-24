import { CacheKeyError } from "./errors.ts";
import { isString } from "@sunxjs/core/internal";

/**
 * 合法的非空命名空间格式：禁止包含分隔符 `:`、空白字符以及 Glob 通配符 `*` / `?`。
 * 禁用通配符可防止 `clear()` / `delByPattern()` 生成的物理 Pattern 逃逸出当前 namespace 边界。
 */
const NAMESPACE_PATTERN = /^[^:\s*?]+$/;

const CHAR_STAR = 0x2a; // '*'
const CHAR_QUESTION = 0x3f; // '?'

/**
 * 校验并返回缓存命名空间。
 * - 允许空字符串 `""`（表示不使用命名空间前缀）；
 * - 非空时必须为字符串，且不能包含 `:`、空白字符、`*` 或 `?`。
 */
export function assertNamespace(namespace: unknown): string {
  if (!isString(namespace)) {
    throw new CacheKeyError("Cache namespace must be a string.");
  }
  if (namespace === "") return "";
  if (!NAMESPACE_PATTERN.test(namespace)) {
    throw new CacheKeyError("Cache namespace must not contain ':', whitespace, '*', or '?'.");
  }
  return namespace;
}

/** 校验逻辑缓存 Key：必须是非空字符串且长度不超过 `maxLength`。 */
export function assertCacheKey(key: unknown, maxLength: number): asserts key is string {
  if (!isString(key) || key.length === 0)
    throw new CacheKeyError("Cache key must be a non-empty string.");
  if (key.length > maxLength)
    throw new CacheKeyError(`Cache key must not exceed ${maxLength} characters.`);
}

/** 校验逻辑缓存 Glob Pattern：必须是非空字符串且长度不超过 `maxLength`。 */
export function assertCachePattern(pattern: unknown, maxLength: number): asserts pattern is string {
  if (!isString(pattern) || pattern.length === 0)
    throw new CacheKeyError("Cache pattern must be a non-empty string.");
  if (pattern.length > maxLength)
    throw new CacheKeyError(`Cache pattern must not exceed ${maxLength} characters.`);
}

/** 将逻辑 Key 转换为带 namespace 前缀的物理 Key。 */
export function physicalKey(namespace: string, key: string): string {
  return namespace === "" ? key : `${namespace}:${key}`;
}

/** 将逻辑 Pattern 转换为带 namespace 前缀的物理 Pattern。 */
export function physicalPattern(namespace: string, pattern: string): string {
  return namespace === "" ? pattern : `${namespace}:${pattern}`;
}

/** 生成匹配整个当前 namespace 的物理通配符；用于 `clear()` 与降级清空 L1。 */
export function namespacePattern(namespace: string): string {
  return namespace === "" ? "*" : `${namespace}:*`;
}

/**
 * 迭代式双指针 Glob 匹配器（仅识别 `*` 与 `?` 通配符）。
 * - `*` 匹配任意长度的任意字符序列（包含 `\n`、`\r`、`\u2028`、`\u2029` 与辅助平面字符）；
 * - `?` 匹配任意单个 Unicode 码点（按码点步进，代理对如 `"😀"` 视为 1 个字符）；
 * - 其余字符均按字面量精确匹配（无需正则转义，无 `RegExp` 编译与 GC 开销）；
 * - 遇到新的 `*` 时只需记录最近一个回溯点，最坏时间复杂度 O(P × S)，彻底免疫 ReDoS。
 */
export function matchGlob(pattern: string, value: string): boolean {
  // 常见全通配与完全相等场景走 O(1) 快路径。
  if (pattern === "*" || pattern === value) return true;

  const pLen = pattern.length;
  const vLen = value.length;
  let p = 0;
  let v = 0;
  // 最近一次遇到的 `*` 之后第一个 pattern 位置（-1 表示尚未遇到 `*`）。
  let starP = -1;
  // 与 `starP` 对应的 value 回溯位置（每次回溯向后推进一个完整 Unicode 码点）。
  let starV = 0;

  while (v < vLen) {
    if (p < pLen) {
      const pCode = pattern.charCodeAt(p);
      if (pCode === CHAR_STAR) {
        // 连续多个 `*` 等价于单个 `*`，跳过冗余通配符减少回溯。
        while (p < pLen && pattern.charCodeAt(p) === CHAR_STAR) p++;
        if (p === pLen) return true;
        starP = p;
        starV = v;
        continue;
      }
      if (pCode === CHAR_QUESTION) {
        p++;
        const vCp = value.codePointAt(v)!;
        v += vCp > 0xffff ? 2 : 1;
        continue;
      }
      const pCp = pattern.codePointAt(p)!;
      const vCp = value.codePointAt(v)!;
      if (pCp === vCp) {
        const step = pCp > 0xffff ? 2 : 1;
        p += step;
        v += step;
        continue;
      }
    }

    if (starP !== -1) {
      // 回溯到最近的 `*`，让其多吞噬一个完整 Unicode 码点，避免拆断代理对。
      const starCp = value.codePointAt(starV)!;
      starV += starCp > 0xffff ? 2 : 1;
      v = starV;
      p = starP;
      continue;
    }

    return false;
  }

  // value 已消费完，仅当 pattern 剩余部分全部为 `*` 时匹配成功。
  while (p < pLen && pattern.charCodeAt(p) === CHAR_STAR) p++;
  return p === pLen;
}
