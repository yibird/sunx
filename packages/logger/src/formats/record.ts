import { LoggerConfigurationError } from "../errors.ts";
import { setProp } from "../internal.ts";
import { RESERVED_LOG_FIELDS, type CollisionStrategy, type LogEntry } from "../types.ts";
import { isString } from "@sunxjs/core/internal";

export const RESERVED_SET: ReadonlySet<string> = new Set<string>(RESERVED_LOG_FIELDS);
const DEFAULT_COLLISION_PREFIX = "ctx_";

/** 校验冲突策略与前缀选项。 */
export function resolveCollisionOptions(
  strategy?: CollisionStrategy,
  prefix?: string,
): { readonly strategy: CollisionStrategy; readonly prefix: string } {
  const resolvedStrategy: CollisionStrategy = strategy ?? "prefix";
  if (resolvedStrategy !== "prefix" && resolvedStrategy !== "drop") {
    throw new LoggerConfigurationError(
      `Invalid collisionStrategy "${String(resolvedStrategy)}"; expected "prefix" or "drop".`,
    );
  }
  const resolvedPrefix = prefix ?? DEFAULT_COLLISION_PREFIX;
  if (!isString(resolvedPrefix) || resolvedPrefix.length === 0) {
    throw new LoggerConfigurationError("collisionPrefix must be a non-empty string.");
  }
  return { strategy: resolvedStrategy, prefix: resolvedPrefix };
}

/** 生成不与已有键或保留字段冲突的唯一重命名键。 */
function allocateCollisionKey(
  target: Record<string, unknown>,
  originalKey: string,
  prefix: string,
): string {
  const candidate = `${prefix}${originalKey}`;
  if (!RESERVED_SET.has(candidate) && !Object.hasOwn(target, candidate)) {
    return candidate;
  }
  let suffix = 1;
  while (
    RESERVED_SET.has(`${candidate}_${suffix}`) ||
    Object.hasOwn(target, `${candidate}_${suffix}`)
  ) {
    suffix++;
  }
  return `${candidate}_${suffix}`;
}

/**
 * 将 `LogEntry` 组装为确定键序、受保留字段保护的扁平对象：
 * `timestamp`, `level`, `message`, `event`, `package`, `traceId`, `spanId`, `requestId`, ...context, ...collisions, `error`。
 */
export function buildFlatRecord(
  entry: LogEntry,
  strategy: CollisionStrategy = "prefix",
  prefix: string = DEFAULT_COLLISION_PREFIX,
): Record<string, unknown> {
  const flat: Record<string, unknown> = {
    timestamp: entry.timestamp,
    level: entry.level,
    message: entry.message,
  };
  if (entry.event !== undefined) flat.event = entry.event;
  if (entry.package !== undefined) flat.package = entry.package;
  if (entry.traceId !== undefined) flat.traceId = entry.traceId;
  if (entry.spanId !== undefined) flat.spanId = entry.spanId;
  if (entry.requestId !== undefined) flat.requestId = entry.requestId;

  let lateCollisions: Array<readonly [string, unknown]> | undefined;

  for (const key of Object.keys(entry.context)) {
    const value = entry.context[key];
    if (value === undefined) continue;
    // 防御式拦截：即使自定义 Filter 在后期往 context 注入了保留字段，也绝不允许覆盖框架顶层字段。
    if (key.length >= 5 && key.length <= 9 && RESERVED_SET.has(key)) {
      if (lateCollisions === undefined) lateCollisions = [];
      lateCollisions.push([key, value]);
      continue;
    }
    setProp(flat, key, value);
  }

  if (strategy === "prefix") {
    if (entry.collisions) {
      for (const key of Object.keys(entry.collisions)) {
        const value = entry.collisions[key];
        if (value === undefined) continue;
        const safeKey = allocateCollisionKey(flat, key, prefix);
        setProp(flat, safeKey, value);
      }
    }
    if (lateCollisions !== undefined) {
      for (const [key, value] of lateCollisions) {
        const safeKey = allocateCollisionKey(flat, key, prefix);
        setProp(flat, safeKey, value);
      }
    }
  }

  if (entry.error !== undefined) {
    flat.error = entry.error;
  }

  return flat;
}
