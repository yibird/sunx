import type { CacheOperationOutcome, CacheSetOptions, JsonData, JsonValue } from "../contracts.ts";
import { CacheKeyError } from "../errors.ts";

/**
 * 在途读 / 回源操作的代际令牌（Epoch Token）。
 * 捕获当前物理 Key 代际（`version`）与 namespace 级代际（`namespaceVersion`）：
 * 只要期间发生过针对该 Key 或整个 namespace 的显式变更、范围失效或关闭，令牌即失效，
 * 用于阻止陈旧的 L2→L1 回填或滞后的 `getOrSet` factory 结果覆盖新值。
 */
export interface KeyToken {
  readonly key: string;
  readonly version: number;
  readonly namespaceVersion: number;
}

export type Accepted<Value, T> = [Value] extends [JsonValue]
  ? [JsonValue] extends [Value]
    ? JsonData<T>
    : Value
  : Value;

export type Writable<Value, T> = T & ({} | null) & Accepted<Value, T>;

export type CacheFactory<Value, T> = (() => T | Promise<T>) &
  ([T] extends [Accepted<Value, T> | undefined] ? unknown : never);

export const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
export const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

/** 静态结果分类函数，避免热路径在每次公共调用时分配临时闭包。 */
export const outcomeSuccess = (): CacheOperationOutcome => "success";
export const outcomeDefined = (value: unknown): CacheOperationOutcome =>
  value === undefined ? "miss" : "hit";
export const outcomeBooleanHit = (value: boolean): CacheOperationOutcome =>
  value ? "hit" : "miss";
export const outcomeBooleanSuccess = (value: boolean): CacheOperationOutcome =>
  value ? "success" : "miss";
export const outcomeCountSuccess = (count: number): CacheOperationOutcome =>
  count === 0 ? "miss" : "success";
export const outcomeTtlHit = (ttl: number): CacheOperationOutcome => (ttl === 0 ? "miss" : "hit");
export const outcomeMapHit = (result: Map<string, unknown>): CacheOperationOutcome =>
  result.size > 0 ? "hit" : "miss";

const SCOPE_SEGMENT_PATTERN = /^[^:\s*?]+$/;

/** 校验 `cache.scope(prefix)` 的子前缀段，禁止空段、空白与 Glob 通配符。 */
export function assertScopePrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new CacheKeyError("Cache scope prefix must be a non-empty string.");
  }
  const segments = prefix.split(":");
  for (const segment of segments) {
    if (!SCOPE_SEGMENT_PATTERN.test(segment)) {
      throw new CacheKeyError(
        "Cache scope prefix must not contain empty segments, whitespace, '*', or '?'.",
      );
    }
  }
  return prefix;
}

export function normalizeTtl(value: number): number {
  if (value === -1) return -1;
  if (Number.isFinite(value) && value > 0) return value;
  return 0;
}

export type CacheSetOptionsType = CacheSetOptions;
