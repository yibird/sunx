import type { StorageObserver } from "@sunx/storage";
import { safeTelemetry, type Telemetry, type TelemetryAttributes } from "./telemetry.ts";

/** `storageTelemetry()` 的可选配置项。 */
export interface StorageTelemetryOptions {
  /**
   * 磁盘或存储桶标识（如 `"avatars"`、`"exports"`、`"default"`）。
   * 提供非空字符串时会作为 `storage.disk` 标签附加到所有存储指标，便于在多磁盘应用中区分来源。
   */
  readonly disk?: string;
  /**
   * 附加到所有存储指标的低基数静态属性。
   * 内置 `storage.*` 与 `error.code` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

/** 提取 `StorageError` 或任意携带非空字符串 `code` 的错误对象的机器可读错误码。 */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

/** 判断数值是否为有效的非负有限数（过滤负数、`NaN` 与 `Infinity`）。 */
function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * 将 `@sunx/storage` 公共操作观测转发到 Metrics。
 * 遵循低基数原则，绝不记录原始对象 Key；适配器同步抛错与异步拒绝均会被安全隔离。
 *
 * - 指标：`storage.operations`、`storage.errors`、`storage.operation.duration`（毫秒）、
 *   `storage.operation.bytes`（字节，仅在观测包含非负有限 `bytes` 时记录）。
 * - 属性：`storage.operation`、`storage.driver`（缺失或空字符串降级为 `"<unknown>"`）、`storage.outcome`，
 *   按需附加 `storage.disk`、自定义静态属性，以及 `storage.errors` 上的 `error.code`。
 */
export function storageTelemetry(
  telemetry: Telemetry,
  options: StorageTelemetryOptions = {},
): StorageObserver {
  const disk =
    typeof options.disk === "string" && options.disk.length > 0 ? options.disk : undefined;
  // 初始化期一次性冻结静态基础属性快照，避免热路径重复合并且隔离外部后续修改。
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined || disk !== undefined
      ? {
          ...options.attributes,
          ...(disk === undefined ? {} : { "storage.disk": disk }),
        }
      : undefined;

  return {
    onOperation(observation): void {
      const driver =
        typeof observation.driver === "string" && observation.driver.length > 0
          ? observation.driver
          : "<unknown>";
      const attributes: TelemetryAttributes =
        base === undefined
          ? {
              "storage.operation": observation.operation,
              "storage.driver": driver,
              "storage.outcome": observation.outcome,
            }
          : {
              ...base,
              "storage.operation": observation.operation,
              "storage.driver": driver,
              "storage.outcome": observation.outcome,
            };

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
        const errorCode = errorCodeOf(observation.error);
        const errorAttributes: TelemetryAttributes =
          errorCode === undefined ? attributes : { ...attributes, "error.code": errorCode };
        safeTelemetry(() => telemetry.counter?.("storage.errors", 1, errorAttributes));
      }
    },
  };
}
