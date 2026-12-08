/**
 * `@sunx/observability` 受兼容性保护的公共包根入口。
 * 如需按需加载（避免同时引入未使用的子包），请使用子路径导出：
 * `@sunx/observability/http`、`@sunx/observability/cache`、`@sunx/observability/schedule`、
 * `@sunx/observability/storage`、`@sunx/observability/queue`、`@sunx/observability/email`、
 * `@sunx/observability/otel`、`@sunx/observability/prometheus`。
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
export type { ObservabilityModuleAsyncOptions } from "./src/module.ts";

export { createOtelLogContextProvider, createOtelTelemetry } from "./src/otel.ts";
export type {
  OtelContextApiLike,
  OtelCounterLike,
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
} from "./src/otel.ts";

export {
  createPrometheusTelemetry,
  DEFAULT_PROMETHEUS_BUCKETS,
  PROMETHEUS_CONTENT_TYPE,
} from "./src/prometheus.ts";
export type { PrometheusTelemetry, PrometheusTelemetryOptions } from "./src/prometheus.ts";

export { httpTelemetry } from "./src/http.ts";
export type { HttpTelemetryOptions } from "./src/http.ts";

export { cacheTelemetry } from "./src/cache.ts";
export type { CacheTelemetryOptions } from "./src/cache.ts";

export { scheduleTelemetry } from "./src/schedule.ts";

export { storageTelemetry } from "./src/storage.ts";
export type { StorageTelemetryOptions } from "./src/storage.ts";

export { queueEventsTelemetry, queueTelemetry } from "./src/queue.ts";
export type { QueueTelemetryOptions } from "./src/queue.ts";

export { emailTelemetry } from "./src/email.ts";
export type { EmailTelemetryOptions } from "./src/email.ts";

export { rpcTelemetry } from "./src/rpc.ts";
export type { RpcTelemetryOptions } from "./src/rpc.ts";
