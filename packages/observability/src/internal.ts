import type { Telemetry } from "./telemetry.ts";

/** 跨包遥测去重标记符号：标记桥接对象源自哪一个 `Telemetry` 实例。 */
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/** 以不可枚举属性为桥接输出（中间件、观测器、退订函数）标记来源 `Telemetry`。 */
export function tagTelemetrySource<T extends object>(target: T, telemetry: Telemetry): T {
  Object.defineProperty(target, TELEMETRY_SOURCE, {
    value: telemetry,
    enumerable: false,
  });
  return target;
}

/** 极简有界字符串键缓存，防止意外高基数输入导致内存无限增长。 */
export interface BoundedCache<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): V;
}

export function createBoundedCache<V>(maxSize = 512): BoundedCache<V> {
  const map = new Map<string, V>();
  return {
    get(key: string): V | undefined {
      return map.get(key);
    },
    set(key: string, value: V): V {
      if (map.size < maxSize) {
        map.set(key, value);
      }
      return value;
    },
  };
}
