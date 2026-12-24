import { isArray, isObject } from "./is.ts";

/** 排除数组，允许 Date、Map 和自定义类实例。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return isObject(value) && !isArray(value);
}

/** 仅做运行时校验，避免将具名接口收窄为 Record 后丢失字段类型。 */
export const isNonArrayObject: (value: unknown) => boolean = isRecord;

/** 配置深度合并只展开普通对象及 null 原型对象，保留类实例。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
