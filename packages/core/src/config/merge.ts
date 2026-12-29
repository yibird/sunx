// @sunxjs/transform-ignore
import { isPlainObject } from "../internal/object.ts";
import { ConfigError } from "../error.ts";
import { isArray } from "../internal/is.ts";

/** 禁止作为配置键名的原型污染敏感属性。 */
export const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function assertConfigObject(value: unknown, file: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ConfigError(`Configuration file "${file}" must export or contain a plain object.`);
  }
  return value;
}

/** 校验普通对象/数组中不存在循环引用（允许共享非循环 DAG 引用），检测到循环时抛出 `ConfigError`。 */
export function assertNoCircularConfigValue(
  value: unknown,
  ancestors: Set<object> = new Set(),
): void {
  if (isArray(value)) {
    if (ancestors.has(value)) {
      throw new ConfigError("Circular reference detected in configuration value.");
    }
    ancestors.add(value);
    try {
      for (let i = 0; i < value.length; i++) {
        assertNoCircularConfigValue(value[i], ancestors);
      }
    } finally {
      ancestors.delete(value);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  if (ancestors.has(value)) {
    throw new ConfigError("Circular reference detected in configuration value.");
  }
  ancestors.add(value);
  try {
    for (const key of Object.keys(value)) {
      assertNoCircularConfigValue(value[key], ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

/** 递归校验并克隆普通对象/数组，防止嵌套层中的原型污染键与循环引用（保留共享非循环对象），隔离 ESM 模块导出引用。 */
export function cloneAndValidateConfigValue(
  value: unknown,
  ancestors: Set<object> = new Set(),
): unknown {
  if (isArray(value)) {
    if (ancestors.has(value)) {
      throw new ConfigError("Circular reference detected in configuration value.");
    }
    ancestors.add(value);
    try {
      const copy = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        copy[i] = cloneAndValidateConfigValue(value[i], ancestors);
      }
      return copy;
    } finally {
      ancestors.delete(value);
    }
  }
  if (!isPlainObject(value)) return value;
  if (ancestors.has(value)) {
    throw new ConfigError("Circular reference detected in configuration value.");
  }
  ancestors.add(value);
  try {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) throw new ConfigError(`Forbidden configuration key "${key}".`);
      copy[key] = cloneAndValidateConfigValue(value[key], ancestors);
    }
    return copy;
  } finally {
    ancestors.delete(value);
  }
}

/** 深度合并两份普通配置对象：普通对象递归合并，数组与非普通对象（含 Date/Map/标量）由后者整体替换并克隆；拒绝循环引用。 */
export function mergeConfig(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  ancestors: Set<object> = new Set(),
): Record<string, unknown> {
  if (ancestors.has(override)) {
    throw new ConfigError("Circular reference detected in configuration value.");
  }
  ancestors.add(override);
  try {
    const merged: Record<string, unknown> = { ...base };
    for (const key of Object.keys(override)) {
      if (FORBIDDEN_KEYS.has(key)) throw new ConfigError(`Forbidden configuration key "${key}".`);
      const next = override[key];
      const previous = merged[key];
      if (isPlainObject(previous) && isPlainObject(next)) {
        merged[key] = mergeConfig(previous, next, ancestors);
      } else {
        merged[key] = cloneAndValidateConfigValue(next, ancestors);
      }
    }
    return merged;
  } finally {
    ancestors.delete(override);
  }
}
