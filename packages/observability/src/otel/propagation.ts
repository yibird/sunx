import type { TelemetryAttributes } from "../telemetry.ts";
import type { OtelTextMapGetter, OtelTextMapSetter } from "./contracts.ts";

/** 面向 Web `Headers` 的大小写不敏感 `TextMapGetter`（原生 `Headers.get` 已实现 ASCII 大小写不敏感查找）。 */
export const HEADERS_GETTER: OtelTextMapGetter<Headers> = Object.freeze({
  keys(carrier: Headers): string[] {
    const keys: string[] = [];
    carrier.forEach((_value, key) => {
      keys.push(key);
    });
    return keys;
  },
  get(carrier: Headers, key: string): string | undefined {
    const value = carrier.get(key);
    return value === null ? undefined : value;
  },
});

/** 面向 Web `Headers` 的 `TextMapSetter`。 */
export const HEADERS_SETTER: OtelTextMapSetter<Headers> = Object.freeze({
  set(carrier: Headers, key: string, value: string): void {
    carrier.set(key, value);
  },
});

/** 面向普通键值对象 `Record<string, string>` 的 `TextMapSetter`。 */
export const RECORD_SETTER: OtelTextMapSetter<Record<string, string>> = Object.freeze({
  set(carrier: Record<string, string>, key: string, value: string): void {
    carrier[key] = value;
  },
});

/** 过滤属性对象中的 `undefined` 键；若所有键均已定义则原样返回以实现热路径零分配。 */
export function sanitizeAttributes(
  attributes: TelemetryAttributes | undefined,
): TelemetryAttributes | undefined {
  if (attributes === undefined) return undefined;
  let hasUndefined = false;
  for (const key in attributes) {
    if (attributes[key] === undefined) {
      hasUndefined = true;
      break;
    }
  }
  if (!hasUndefined) return attributes;
  const cleaned: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const key in attributes) {
    const value = attributes[key];
    if (value !== undefined) {
      cleaned[key] = value;
      count++;
    }
  }
  return count > 0 ? cleaned : undefined;
}
