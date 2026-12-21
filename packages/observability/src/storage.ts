import type { StorageObserver } from "@sunxjs/storage";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `storageTelemetry()` 的可选配置项。 */
export interface StorageTelemetryOptions {
  /**
   * 磁盘或存储桶标识（如 `"avatars"`、`"exports"`、`"default"`）。
   * 提供非空字符串时会作为 `storage.disk` 标签附加到所有存储指标，便于在多磁盘应用中区分来源。
   */
  readonly disk?: string;
  /**
   * 附加到所有存储指标的低基数静态属性。
   * 内置 `storage.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

/** 判断数值是否为有效的非负有限数（过滤负数、`NaN` 与 `Infinity`）。 */
function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * 将 `@sunxjs/storage` 公共操作观测转发到 Metrics。
 * 遵循低基数原则，绝不记录原始对象 Key；适配器同步抛错与异步拒绝均会被安全隔离。
 *
 * - 指标：`storage.operations`、`storage.errors`、`storage.operation.duration`（毫秒）、
 *   `storage.operation.bytes`（字节，仅在观测包含非负有限 `bytes` 时记录）。
 * - 属性：`storage.operation`、`storage.driver`（缺失或空字符串降级为 `"<unknown>"`）、`storage.outcome`，
 *   按需附加 `storage.disk`、自定义静态属性，以及 `storage.errors` 上的 `error.type`。
 */
export function storageTelemetry(
  telemetry: Telemetry,
  options: StorageTelemetryOptions = {},
): StorageObserver {
  const disk =
    typeof options.disk === "string" && options.disk.length > 0 ? options.disk : undefined;
  // 初始化期一次性冻结静态基础属性快照，并在有界缓存中复用冻结元组以命中 PrometheusTelemetry WeakMap。
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined || disk !== undefined
      ? Object.freeze({
          ...options.attributes,
          ...(disk === undefined ? {} : { "storage.disk": disk }),
        })
      : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(256);
  const errorAttrsCache = createBoundedCache<TelemetryAttributes>(256);

  const getAttributes = (
    operation: string,
    driver: string,
    outcome: string,
  ): TelemetryAttributes => {
    const key = `${operation}\0${driver}\0${outcome}`;
    const hit = attrsCache.get(key);
    if (hit !== undefined) return hit;
    return attrsCache.set(
      key,
      Object.freeze(
        base === undefined
          ? {
              "storage.operation": operation,
              "storage.driver": driver,
              "storage.outcome": outcome,
            }
          : {
              ...base,
              "storage.operation": operation,
              "storage.driver": driver,
              "storage.outcome": outcome,
            },
      ),
    );
  };

  const getErrorAttributes = (
    operation: string,
    driver: string,
    outcome: string,
    errorType: string,
    fallback: TelemetryAttributes,
  ): TelemetryAttributes => {
    const key = `${operation}\0${driver}\0${outcome}\0${errorType}`;
    const hit = errorAttrsCache.get(key);
    if (hit !== undefined) return hit;
    return errorAttrsCache.set(key, Object.freeze({ ...fallback, "error.type": errorType }));
  };

  return tagTelemetrySource(
    {
      onOperation(observation): void {
        const driver =
          typeof observation.driver === "string" && observation.driver.length > 0
            ? observation.driver
            : "<unknown>";
        const attributes = getAttributes(observation.operation, driver, observation.outcome);

        safeTelemetry(() => telemetry.counter?.("storage.operations", 1, attributes));

        const durationMs = observation.durationMs;
        if (isNonNegativeFinite(durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.("storage.operation.duration", durationMs, attributes),
          );
        }

        const bytes = observation.bytes;
        if (isNonNegativeFinite(bytes)) {
          safeTelemetry(() => telemetry.histogram?.("storage.operation.bytes", bytes, attributes));
        }

        if (observation.outcome === "error") {
          const errorType = errorTypeOf(observation.error);
          const errorAttributes =
            errorType === undefined
              ? attributes
              : getErrorAttributes(
                  observation.operation,
                  driver,
                  observation.outcome,
                  errorType,
                  attributes,
                );
          safeTelemetry(() => telemetry.counter?.("storage.errors", 1, errorAttributes));
        }
      },
    },
    telemetry,
  );
}
