import type { ResilienceObserver } from "@sunxjs/resilience";
import { createBoundedCache, tagTelemetrySource } from "./internal.ts";
import {
  errorTypeOf,
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "./telemetry.ts";

/** `resilienceTelemetry()` 的可选配置项。 */
export interface ResilienceTelemetryOptions {
  /**
   * 附加到所有弹性保护指标的低基数静态属性。
   * 内置 `resilience.*` 与 `error.type` 属性优先级更高，不会被此字段覆盖。
   */
  readonly attributes?: TelemetryAttributes;
}

const CIRCUIT_STATE_CODES: Readonly<Record<string, number>> = Object.freeze({
  closed: 0,
  "half-open": 1,
  open: 2,
  isolated: 3,
});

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
 * 将 `@sunxjs/resilience` 的 `ResilienceObserver` 观测转发到 Metrics。
 * 遵循低基数原则，绝不记录高基数 `key`（如客户端 IP 或租户 ID）；若适配器实现 `gauge()`，
 * 自动上报熔断器状态（`0=closed, 1=half-open, 2=open, 3=isolated`）与舱壁并发/排队仪表盘指标。
 *
 * - 指标：`resilience.operations`、`resilience.failures`、`resilience.rejections`、
 *   `resilience.operation.duration`（毫秒）、`resilience.circuit.state`（Gauge）、
 *   `resilience.bulkhead.active`（Gauge）、`resilience.bulkhead.queued`（Gauge）。
 */
export function resilienceTelemetry(
  telemetry: Telemetry,
  options: ResilienceTelemetryOptions = {},
): ResilienceObserver {
  const base: TelemetryAttributes | undefined =
    options.attributes !== undefined ? Object.freeze({ ...options.attributes }) : undefined;
  const attrsCache = createBoundedCache<TelemetryAttributes>(512);
  const errorAttrsCache = createBoundedCache<TelemetryAttributes>(512);
  const gaugeAttrsCache = createBoundedCache<TelemetryAttributes>(256);

  const getGaugeAttributes = (policy: string, kind: string): TelemetryAttributes => {
    const key = `${policy}\0${kind}`;
    const hit = gaugeAttrsCache.get(key);
    if (hit !== undefined) return hit;
    const builtIn: TelemetryAttributes = {
      "resilience.policy": policy,
      "resilience.kind": kind,
    };
    return gaugeAttrsCache.set(
      key,
      Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
    );
  };

  return tagTelemetrySource(
    {
      onObservation(observation): void {
        const policy = nonEmptyOrUnknown(observation.policy);
        const kind = nonEmptyOrUnknown(observation.kind);
        const outcome = nonEmptyOrUnknown(observation.outcome);

        const cacheKey = `${policy}\0${kind}\0${outcome}`;
        let attributes = attrsCache.get(cacheKey);
        if (attributes === undefined) {
          const builtIn: TelemetryAttributes = {
            "resilience.policy": policy,
            "resilience.kind": kind,
            "resilience.outcome": outcome,
          };
          attributes = attrsCache.set(
            cacheKey,
            Object.freeze(base === undefined ? builtIn : { ...base, ...builtIn }),
          );
        }

        safeTelemetry(() => telemetry.counter?.("resilience.operations", 1, attributes));

        if (isNonNegativeFinite(observation.durationMs)) {
          safeTelemetry(() =>
            telemetry.histogram?.(
              "resilience.operation.duration",
              observation.durationMs,
              attributes,
            ),
          );
        }

        if (outcome === "failure" || outcome === "rejected") {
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
          safeTelemetry(() =>
            telemetry.counter?.(
              outcome === "failure" ? "resilience.failures" : "resilience.rejections",
              1,
              errorAttributes,
            ),
          );
        }

        if (typeof telemetry.gauge === "function" && observation.metadata !== undefined) {
          const meta = observation.metadata;
          if (kind === "circuit-breaker") {
            const stateName = nonEmptyString(meta.to) ?? nonEmptyString(meta.state);
            const code = stateName !== undefined ? CIRCUIT_STATE_CODES[stateName] : undefined;
            if (code !== undefined) {
              const gaugeAttrs = getGaugeAttributes(policy, kind);
              safeTelemetry(() => telemetry.gauge?.("resilience.circuit.state", code, gaugeAttrs));
            }
          } else if (kind === "bulkhead") {
            const gaugeAttrs = getGaugeAttributes(policy, kind);
            if (typeof meta.active === "number" && Number.isFinite(meta.active)) {
              const active = meta.active;
              safeTelemetry(() =>
                telemetry.gauge?.("resilience.bulkhead.active", active, gaugeAttrs),
              );
            }
            if (typeof meta.queued === "number" && Number.isFinite(meta.queued)) {
              const queued = meta.queued;
              safeTelemetry(() =>
                telemetry.gauge?.("resilience.bulkhead.queued", queued, gaugeAttrs),
              );
            }
          }
        }
      },
    },
    telemetry,
  );
}
