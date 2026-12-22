// @sunxjs/transform-ignore
import { ConfigError } from "../error.ts";

/** 禁止作为配置键名的原型污染敏感属性。 */
export const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * 判断值是否为普通对象（或 null 原型对象 / ESM 模块命名空间）。
 * 排除 `Date`、`RegExp`、`Map`、`Set`、`URL`、类实例等内置/自定义对象，避免深度合并时被展开为空对象 `{}`。
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function assertConfigObject(value: unknown, file: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ConfigError(`Configuration file "${file}" must export or contain a plain object.`);
  }
  return value;
}

/** 递归校验并克隆普通对象/数组，防止嵌套层中的原型污染键且隔离 ESM 模块导出引用。 */
export function cloneAndValidateConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i++) copy[i] = cloneAndValidateConfigValue(value[i]);
    return copy;
  }
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new ConfigError(`Forbidden configuration key "${key}".`);
    copy[key] = cloneAndValidateConfigValue(value[key]);
  }
  return copy;
}

/** 深度合并两份普通配置对象：普通对象递归合并，数组与非普通对象（含 Date/Map/标量）由后者整体替换并克隆。 */
export function mergeConfig(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    if (FORBIDDEN_KEYS.has(key)) throw new ConfigError(`Forbidden configuration key "${key}".`);
    const next = override[key];
    const previous = merged[key];
    if (isPlainObject(previous) && isPlainObject(next)) {
      merged[key] = mergeConfig(previous, next);
    } else {
      merged[key] = cloneAndValidateConfigValue(next);
    }
  }
  return merged;
}
