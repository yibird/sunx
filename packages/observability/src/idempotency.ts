import type { IdempotencyObserver } from "@sunxjs/idempotency";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `idempotencyTelemetry()` 的可选配置项。 */
export interface IdempotencyTelemetryOptions {
  /**
   * 附加到所有幂等指标的低基数静态属性。
   * 内置 `idempotency.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonEmptyOrUnknown(value: unknown): string {
  return nonEmptyString(value) ?? "<unknown>";
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * 将 `@sunxjs/idempotency` 的 `IdempotencyObserver` 观测转发到 Metrics。
 * 遵循低基数原则，绝不记录高基数幂等键 `key`；适配器同步抛错与异步拒绝均会被安全隔离。
 *
 * - 指标：`idempotency.operations`、`idempotency.errors`、`idempotency.operation.duration`（毫秒）。
 * - 属性：`idempotency.operation`、`idempotency.store`、可选 `idempotency.replayed` 与 `error.type`。
 */
export function idempotencyTelemetry(
  telemetry: Telemetry,
  options: IdempotencyTelemetryOptions = {},
): IdempotencyObserver {
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined ? Object.freeze({ ...options.attributes }) : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);
  const errorAttrsCache = createBoundedCache<TelemetryAttributes>(512);

  return tagTelemetrySource(
    {
      onOperation(observation): void {
        const operation = nonEmptyOrUnknown(observation.operation);
        const store = nonEmptyOrUnknown(observation.store);
        const replayed =
          typeof observation.replayed === "boolean" ? observation.replayed : undefined;

        const cacheKey = `${operation}\0${store}\0${replayed === undefined ? "" : replayed ? "1" : "0"}`;
        let attributes = attrsCache.get(cacheKey);
        if (attributes === undefined) {
          const builtIn: TelemetryAttributes = {
            "idempotency.operation": operation,
            "idempotency.store": store,
            ...(replayed === undefined ? {} : { "idempotency.replayed": replayed }),
          };
          attributes = attrsCache.set(
            cacheKey,
            Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
          );
        }

        safeTelemetry(() => telemetry.counter?.("idempotency.operations", 1, attributes));

        if (isNonNegativeFinite(observation.durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.(
              "idempotency.operation.duration",
              observation.durationMs,
              attributes,
            ),
          );
        }

        if (operation === "store-error") {
          const errorType = errorTypeOf(observation.error);
          let errorAttributes: TelemetryAttributes;
          if (errorType === undefined) {
            errorAttributes = attributes;
          } else {
            const errKey = `${cacheKey}\0${errorType}`;
            errorAttributes =
              errorAttrsCache.get(errKey) ??
              errorAttrsCache.set(
                errKey,
                Object.freeze({ ...attributes, "error.type": errorType }),
              );
          }
          safeTelemetry(() => telemetry.counter?.("idempotency.errors", 1, errorAttributes));
        }
      },
    },
    telemetry,
  );
}
