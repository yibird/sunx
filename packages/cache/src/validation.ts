import type { CacheNotifier, CacheObserver, CacheSerializer } from "./contracts.ts";
import { CacheConfigurationError } from "./errors.ts";
import { isArray, isBoolean, isFunc, isNumber } from "@sunxjs/core/internal";

/**
 * `setInterval` 允许的 32 位有符号整型毫秒上限（约 24.8 天）。
 * 超过此值在 Node/Bun 中会溢出并退化为 1ms 高频空转，必须在配置阶段拦截。
 */
export const MAX_SWEEP_INTERVAL_MS = 2_147_483_647;

export const MAX_CACHE_TTL = Number.MAX_SAFE_INTEGER;

/** 校验 TTL 参数：必须是可安全表示的非负毫秒数（`0` 表示永不过期）。 */
export function assertCacheTtl(value: unknown, name: string): number {
  if (!isNumber(value) || !Number.isFinite(value) || value < 0 || value > MAX_CACHE_TTL) {
    throw new CacheConfigurationError(
      `${name} must be a finite number between 0 and ${MAX_CACHE_TTL} milliseconds.`,
    );
  }
  return value;
}

/** 校验 Store 实例是否具备契约要求的全部必选方法。 */
export function assertStore(store: unknown, label: string): void {
  if (typeof store !== "object" || store === null) {
    throw new CacheConfigurationError(`${label} store must be an object implementing CacheStore.`);
  }
  const candidate = store as Record<string, unknown>;
  const methods = ["get", "set", "del", "has", "getTtl", "delByPattern", "clear"] as const;
  for (const method of methods) {
    if (!isFunc(candidate[method])) {
      throw new CacheConfigurationError(`${label} store must implement ${method}().`);
    }
  }
}

/** 校验序列化器实例是否实现 `serialize()` 与 `deserialize()`。 */
export function assertSerializer(serializer: CacheSerializer): void {
  if (!isFunc(serializer?.serialize) || !isFunc(serializer?.deserialize)) {
    throw new CacheConfigurationError(
      "Cache serializer must implement serialize() and deserialize().",
    );
  }
}

/** 校验通知器实例是否实现 `publish()`、`subscribe()`，以及可选的 `onReconnect()` 类型是否正确。 */
export function assertNotifier(notifier: CacheNotifier): void {
  if (!isFunc(notifier?.publish) || !isFunc(notifier?.subscribe)) {
    throw new CacheConfigurationError("Cache notifier must implement publish() and subscribe().");
  }
  if (notifier.onReconnect !== undefined && !isFunc(notifier.onReconnect)) {
    throw new CacheConfigurationError(
      "Cache notifier onReconnect must be a function when provided.",
    );
  }
}

/** 校验正整数配置项并应用默认值。 */
export function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new CacheConfigurationError(`${name} must be a positive integer.`);
  }
  return resolved;
}

/** 校验单个观测器对象结构及其 `onOperation` 类型。 */
export function assertObserver(observer: unknown, label: string): void {
  if (typeof observer !== "object" || observer === null || isArray(observer)) {
    throw new CacheConfigurationError(`${label} must be an object when provided.`);
  }
  const candidate = observer as CacheObserver;
  if (candidate.onOperation !== undefined && !isFunc(candidate.onOperation)) {
    throw new CacheConfigurationError(`${label}.onOperation must be a function when provided.`);
  }
}

/** 校验布尔配置项（未提供时返回 `undefined`）。 */
export function assertOptionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (!isBoolean(value)) {
    throw new CacheConfigurationError(`${name} must be a boolean.`);
  }
  return value;
}
