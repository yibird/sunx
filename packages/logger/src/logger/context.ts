import type { LogContext } from "@sunxjs/core";
import { setProp } from "../internal.ts";
import type { ActiveLogLevel } from "../levels.ts";
import type { LogEntry } from "../types.ts";
import { type RootLoggerState, reportInternalError } from "./state.ts";
import { isArray } from "@sunxjs/core/internal";

export const RESERVED_KEYS = new Set([
  "timestamp",
  "level",
  "message",
  "event",
  "package",
  "traceId",
  "spanId",
  "requestId",
  "error",
]);

function cloneSanitizedValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (isArray(value)) return value.map(cloneSanitizedValue);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    setProp(out, key, cloneSanitizedValue((value as Record<string, unknown>)[key]));
  }
  return out;
}

/** 创建期预脱敏静态上下文非保留、非序列化键，并隔离外部对象变更。 */
export function copyAndPreSanitizeInto(
  target: Record<string, unknown>,
  source: LogContext | undefined,
  state: Pick<RootLoggerState, "sanitizer" | "serializers">,
  cleanKeys: Set<string>,
): void {
  if (!source) return;
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined) continue;
    if (RESERVED_KEYS.has(key) || state.serializers.has(key)) {
      setProp(target, key, value);
      cleanKeys.delete(key);
    } else {
      const sanitized = state.sanitizer.sanitizeValue(value, key);
      setProp(target, key, cloneSanitizedValue(sanitized));
      cleanKeys.add(key);
    }
  }
}

/** 从上下文对象提取所有非 `undefined` 自有键并写入目标字典。 */
export function copyContextInto(
  target: Record<string, unknown>,
  source: LogContext | undefined,
): void {
  if (!source) return;
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value !== undefined) {
      setProp(target, key, value);
    }
  }
}

/** 构造单条 `LogEntry`，避免多路条件对象展开的临时对象分配。 */
export function buildLogEntry(
  timestamp: string,
  level: ActiveLogLevel,
  message: string,
  event: string | undefined,
  pkg: string | undefined,
  traceId: string | undefined,
  spanId: string | undefined,
  requestId: string | undefined,
  error: unknown,
  context: Readonly<Record<string, unknown>>,
  collisions: Readonly<Record<string, unknown>> | undefined,
): LogEntry {
  const entry: {
    timestamp: string;
    level: ActiveLogLevel;
    message: string;
    event?: string;
    package?: string;
    traceId?: string;
    spanId?: string;
    requestId?: string;
    error?: unknown;
    context: Readonly<Record<string, unknown>>;
    collisions?: Readonly<Record<string, unknown>>;
  } = {
    timestamp,
    level,
    message,
    context,
  };
  if (event !== undefined) entry.event = event;
  if (pkg !== undefined) entry.package = pkg;
  if (traceId !== undefined) entry.traceId = traceId;
  if (spanId !== undefined) entry.spanId = spanId;
  if (requestId !== undefined) entry.requestId = requestId;
  if (error !== undefined) entry.error = error;
  if (collisions !== undefined) entry.collisions = collisions;
  return entry;
}

/** 合并所有 `contextProviders` 的动态上下文快照（任意提供器异常均安全隔离）。 */
export function evaluateProviders(state: RootLoggerState): Record<string, unknown> | undefined {
  if (state.contextProviders.length === 0) return undefined;
  let merged: Record<string, unknown> | undefined;
  for (let i = 0; i < state.contextProviders.length; i++) {
    const provider = state.contextProviders[i]!;
    try {
      const provided = provider();
      if (!provided || typeof provided !== "object") continue;
      if (!merged) merged = {};
      copyContextInto(merged, provided);
    } catch (error) {
      reportInternalError(state, error, `contextProvider[${i}]`);
    }
  }
  return merged;
}
