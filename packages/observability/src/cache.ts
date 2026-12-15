import type { CacheObserver } from "@sunxjs/cache";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `cacheTelemetry()` 的可选配置项。 */
export interface CacheTelemetryOptions {
  /**
   * 缓存命名空间标识（如 `"users"`、`"sessions"`）。
   * 提供非空字符串时会作为 `cache.namespace` 标签附加到所有缓存指标，便于在多缓存实例应用中区分来源。
   */
  readonly namespace?: string;
  /**
   * 附加到所有缓存指标的低基数静态属性。
   * 内置 `cache.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

/**
 * 将 `@sunxjs/cache` 公共操作观测转发到 Metrics。
 * 遵循低基数原则，绝不记录原始业务 Key；适配器同步抛错与异步拒绝均会被安全隔离。
 *
 * - 指标：`cache.operations`、`cache.errors`、`cache.operation.duration`（毫秒）。
 * - 属性：`cache.operation`、`cache.outcome`，按需附加 `cache.namespace`、自定义静态属性，以及 `cache.errors` 上的 `error.type`。
 */
export function cacheTelemetry(
  telemetry: Telemetry,
  options: CacheTelemetryOptions = {},
): CacheObserver {
  const namespace =
    typeof options.namespace === "string" && options.namespace.length > 0
      ? options.namespace
      : undefined;
  // 初始化期一次性冻结静态基础属性快照，避免热路径重复合并且隔离外部后续修改。
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined || namespace !== undefined
      ? {
          ...options.attributes,
          ...(namespace === undefined ? {} : { "cache.namespace": namespace }),
        }
      : undefined;

  return {
    onOperation(observation): void {
      const attributes: TelemetryAttributes =
        base === undefined
          ? {
              "cache.operation": observation.operation,
              "cache.outcome": observation.outcome,
            }
          : {
              ...base,
              "cache.operation": observation.operation,
              "cache.outcome": observation.outcome,
            };

      safeTelemetry(() => telemetry.counter?.("cache.operations", 1, attributes));
      if (
        typeof observation.durationMs === "number" &&
        Number.isFinite(observation.durationMs) &&
        observation.durationMs >= 0
      ) {
        safeTelemetry(() =>
          telemetry.histogram?.("cache.operation.duration", observation.durationMs, attributes),
        );
      }
      if (observation.outcome === "error") {
        const errorType = errorTypeOf(observation.error);
        const errorAttributes: TelemetryAttributes =
          errorType === undefined ? attributes : { ...attributes, "error.type": errorType };
        safeTelemetry(() => telemetry.counter?.("cache.errors", 1, errorAttributes));
      }
    },
  };
}
