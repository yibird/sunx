import type { AuthObserver } from "@sunxjs/auth";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `authTelemetry()` 的可选配置项。 */
export interface AuthTelemetryOptions {
  /**
   * 附加到所有认证指标的低基数静态属性。
   * 内置 `auth.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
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
 * 将 `@sunxjs/auth` 的 `AuthObserver` 观测转发到 Metrics。
 * 遵循低基数与隐私保护原则，仅记录 `auth.realm`、`auth.operation`、`auth.outcome`、可选 `auth.reason` 与 `error.type`，
 * 绝不记录 `sessionId`、`subjectId`、`subject` 或令牌明文。
 *
 * - 指标：`auth.operations`、`auth.denied`、`auth.errors`、`auth.operation.duration`（毫秒）。
 */
export function authTelemetry(
  telemetry: Telemetry,
  options: AuthTelemetryOptions = {},
): AuthObserver {
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined ? Object.freeze({ ...options.attributes }) : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);
  const errorAttrsCache = createBoundedCache<TelemetryAttributes>(512);

  return tagTelemetrySource(
    {
      onOperation(observation): void {
        const realm = nonEmptyOrUnknown(observation.realm);
        const operation = nonEmptyOrUnknown(observation.operation);
        const outcome = nonEmptyOrUnknown(observation.outcome);
        const reason = nonEmptyString(observation.reason);

        const cacheKey = `${realm}\0${operation}\0${outcome}\0${reason ?? ""}`;
        let attributes = attrsCache.get(cacheKey);
        if (attributes === undefined) {
          const builtIn: TelemetryAttributes = {
            "auth.realm": realm,
            "auth.operation": operation,
            "auth.outcome": outcome,
            ...(reason === undefined ? {} : { "auth.reason": reason }),
          };
          attributes = attrsCache.set(
            cacheKey,
            Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
          );
        }

        safeTelemetry(() => telemetry.counter?.("auth.operations", 1, attributes));

        if (isNonNegativeFinite(observation.durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.("auth.operation.duration", observation.durationMs, attributes),
          );
        }

        if (outcome === "denied") {
          safeTelemetry(() => telemetry.counter?.("auth.denied", 1, attributes));
        } else if (outcome === "error") {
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
          safeTelemetry(() => telemetry.counter?.("auth.errors", 1, errorAttributes));
        }
      },
    },
    telemetry,
  );
}
