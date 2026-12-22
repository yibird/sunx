import { isPositiveInteger } from "@sunxjs/core/internal";
import { LoggerConfigurationError } from "../errors.ts";

/**
 * 内置敏感字段集合（统一归一化为小写且去除 `-` 与 `_`）。
 * 覆盖常见凭据、认证头、Cookie、支付卡号与隐私标识，同时避免对 `tokenCount` 等安全统计字段误杀。
 */
export const DEFAULT_MASK_FIELDS: readonly string[] = Object.freeze([
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "token",
  "accessToken",
  "refreshToken",
  "idToken",
  "apiKey",
  "privateKey",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "creditCard",
  "cardNumber",
  "cvv",
  "cvc",
  "ssn",
  "pin",
]);

export const DEFAULT_REPLACEMENT = "[REDACTED]";
export const DEFAULT_MAX_DEPTH = 8;
export const DEFAULT_MAX_STRING_LENGTH = 16_384;
export const DEFAULT_MAX_ARRAY_LENGTH = 100;
export const DEFAULT_MAX_KEYS = 100;

/** 模块级可重入祖先栈：浅层（< 16 层）零 `WeakSet` 分配，并按每次顶层调用的 `stackBase` 隔离重入。 */
export const ANCESTOR_STACK: object[] = [];
export const ANCESTOR_STACK_LINEAR_LIMIT = 16;

/** 归一化键名用于大小写与 `-`/`_` 无关的精确敏感字段匹配。 */
export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

/** 零分配检查键名是否含大写 ASCII、`-`、`_` 或非 ASCII 字符，纯小写安全键可直接跳过正则归一化。 */
export function needsNormalize(key: string): boolean {
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if ((code >= 65 && code <= 90) || code === 45 || code === 95 || code > 127) {
      return true;
    }
  }
  return false;
}

/** 校验正整数清洗上限。 */
export function assertPositiveInt(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!isPositiveInteger(value)) {
    throw new LoggerConfigurationError(
      `Invalid sanitize.${name} "${String(value)}"; expected a positive integer.`,
    );
  }
  return value;
}

/** 去除正则表达式的有状态 `g`/`y` 标志，防止重复 `.test()` 产生 `lastIndex` 漂移。 */
export function compilePattern(pattern: RegExp): RegExp {
  const flags = pattern.flags.replace(/[gy]/g, "");
  return new RegExp(pattern.source, flags);
}

/**
 * 支持 `*`（单段通配）与 `**`（零或多段通配）的迭代式路径段匹配器（线性时间、无 ReDoS 风险）。
 */
export function matchPathSegments(
  pattern: readonly string[],
  segments: readonly string[],
): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;

  while (si < segments.length) {
    if (pi < pattern.length && pattern[pi] === "**") {
      starPi = pi;
      starSi = si;
      pi++;
      continue;
    }
    if (pi < pattern.length && (pattern[pi] === "*" || pattern[pi] === segments[si])) {
      pi++;
      si++;
      continue;
    }
    if (starPi !== -1) {
      pi = starPi + 1;
      starSi++;
      si = starSi;
      continue;
    }
    return false;
  }

  while (pi < pattern.length && pattern[pi] === "**") {
    pi++;
  }
  return pi === pattern.length;
}
