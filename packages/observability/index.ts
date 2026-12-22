/**
 * `@sunxjs/observability` 受兼容性保护的公共包根入口。
 * 如需按需加载（避免同时引入未使用的子包），请使用子路径导出：
 * `@sunxjs/observability/http`、`@sunxjs/observability/cache`、`@sunxjs/observability/schedule`、
 * `@sunxjs/observability/storage`、`@sunxjs/observability/queue`、`@sunxjs/observability/email`、
 * `@sunxjs/observability/rpc`、`@sunxjs/observability/sql`、`@sunxjs/observability/auth`、`@sunxjs/observability/idempotency`、
 * `@sunxjs/observability/resilience`、`@sunxjs/observability/otel`、`@sunxjs/observability/prometheus`。
 */
export { composeTelemetry, safeTelemetry } from "./src/telemetry.ts";
export type {
  Telemetry,
  TelemetryAttributes,
  TelemetryAttributeValue,
  TelemetrySpan,
  TelemetrySpanKind,
  TelemetryStartSpanOptions,
} from "./src/telemetry.ts";

export { ObservabilityModule, TELEMETRY } from "./src/module.ts";
export type { ObservabilityModuleAsyncOptions, ObservabilityModuleOptions } from "./src/module.ts";

export { createOtelLogContextProvider, createOtelTelemetry } from "./src/otel/index.ts";
export type {
  OtelContextApiLike,
  OtelCounterLike,
  OtelGaugeLike,
  OtelHistogramLike,
  OtelLogTraceContext,
  OtelMeterLike,
  OtelPropagationApiLike,
  OtelSpanContextLike,
  OtelSpanLike,
  OtelTelemetryOptions,
  OtelTextMapGetter,
  OtelTextMapSetter,
  OtelTraceApiLike,
  OtelTracerLike,
} from "./src/otel/index.ts";

export {
  createPrometheusTelemetry,
  DEFAULT_PROMETHEUS_BUCKETS,
  PROMETHEUS_CONTENT_TYPE,
} from "./src/prometheus/index.ts";
export type { PrometheusTelemetry, PrometheusTelemetryOptions } from "./src/prometheus/index.ts";

export { httpTelemetry } from "./src/http.ts";
export type { HttpTelemetryOptions } from "./src/http.ts";

export { cacheTelemetry } from "./src/cache.ts";
export type { CacheTelemetryOptions } from "./src/cache.ts";

export { scheduleTelemetry } from "./src/schedule.ts";

export { storageTelemetry } from "./src/storage.ts";
export type { StorageTelemetryOptions } from "./src/storage.ts";

export { queueEventsTelemetry, queueTelemetry } from "./src/queue/index.ts";
export type { QueueTelemetryOptions } from "./src/queue/index.ts";

export { emailTelemetry } from "./src/email.ts";
export type { EmailTelemetryOptions } from "./src/email.ts";

export { rpcTelemetry } from "./src/rpc.ts";
export type { RpcTelemetryOptions } from "./src/rpc.ts";

export { authTelemetry } from "./src/auth.ts";
export type { AuthTelemetryOptions } from "./src/auth.ts";

export { idempotencyTelemetry } from "./src/idempotency.ts";
export type { IdempotencyTelemetryOptions } from "./src/idempotency.ts";

export { resilienceTelemetry } from "./src/resilience.ts";
export type { ResilienceTelemetryOptions } from "./src/resilience.ts";

export { sqlTelemetry } from "./src/sql.ts";
export type { SqlTelemetryOptions } from "./src/sql.ts";
