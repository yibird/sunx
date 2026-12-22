import type { TelemetryAttributes } from "../telemetry.ts";

/** OpenTelemetry `SpanContext` 最小结构化契约（与 `@opentelemetry/api` 兼容，零第三方运行时依赖）。 */
export interface OtelSpanContextLike {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags?: number;
}

/** OpenTelemetry `Span` 最小结构化契约。 */
export interface OtelSpanLike {
  setAttributes?(attributes: TelemetryAttributes): unknown;
  recordException?(exception: Error | string): unknown;
  setStatus?(status: { readonly code: number; readonly message?: string }): unknown;
  spanContext?(): OtelSpanContextLike;
  end(): void;
}

/** OpenTelemetry `Tracer` 最小结构化契约。 */
export interface OtelTracerLike {
  startSpan(
    name: string,
    options?: {
      readonly kind?: number;
      readonly attributes?: TelemetryAttributes;
    },
    context?: unknown,
  ): OtelSpanLike;
}

/** OpenTelemetry `Counter` 最小结构化契约。 */
export interface OtelCounterLike {
  add(value: number, attributes?: TelemetryAttributes): void;
}

/** OpenTelemetry `Histogram` 最小结构化契约。 */
export interface OtelHistogramLike {
  record(value: number, attributes?: TelemetryAttributes): void;
}

/** OpenTelemetry `Gauge` 最小结构化契约。 */
export interface OtelGaugeLike {
  record(value: number, attributes?: TelemetryAttributes): void;
}

/** OpenTelemetry `Meter` 最小结构化契约。 */
export interface OtelMeterLike {
  createCounter(
    name: string,
    options?: { readonly unit?: string; readonly description?: string },
  ): OtelCounterLike;
  createHistogram(
    name: string,
    options?: { readonly unit?: string; readonly description?: string },
  ): OtelHistogramLike;
  createGauge?(
    name: string,
    options?: { readonly unit?: string; readonly description?: string },
  ): OtelGaugeLike;
}

/** OpenTelemetry `context` 全局 API 最小结构化契约。 */
export interface OtelContextApiLike {
  active(): unknown;
  with<T>(context: unknown, fn: () => T): T;
}

/** OpenTelemetry `trace` 全局 API 最小结构化契约。 */
export interface OtelTraceApiLike {
  setSpan?(context: unknown, span: OtelSpanLike): unknown;
  getActiveSpan?(): OtelSpanLike | undefined;
}

/** OpenTelemetry `TextMapGetter` 最小结构化契约。 */
export interface OtelTextMapGetter<Carrier> {
  keys(carrier: Carrier): string[];
  get(carrier: Carrier, key: string): string | string[] | undefined;
}

/** OpenTelemetry `TextMapSetter` 最小结构化契约。 */
export interface OtelTextMapSetter<Carrier> {
  set(carrier: Carrier, key: string, value: string): void;
}

/** OpenTelemetry `propagation` 全局 API 最小结构化契约。 */
export interface OtelPropagationApiLike {
  extract<Carrier>(
    context: unknown,
    carrier: Carrier,
    getter?: OtelTextMapGetter<Carrier>,
  ): unknown;
  inject<Carrier>(context: unknown, carrier: Carrier, setter?: OtelTextMapSetter<Carrier>): void;
}

/** `createOtelTelemetry()` 配置项；通过依赖注入接收 `@opentelemetry/api` 实例，保持零运行时绑定。 */
export interface OtelTelemetryOptions {
  /** OpenTelemetry `Tracer`（如 `trace.getTracer("my-service")`）；提供后启用 `startSpan`。 */
  readonly tracer?: OtelTracerLike;
  /** OpenTelemetry `Meter`（如 `metrics.getMeter("my-service")`）；提供后启用缓存化的 `counter` 与 `histogram`。 */
  readonly meter?: OtelMeterLike;
  /** OpenTelemetry `context` API；配合 `trace` 启用 `withSpan`，配合 `propagation` 读写当前活跃上下文。 */
  readonly context?: OtelContextApiLike;
  /** OpenTelemetry `trace` API；配合 `context` 与 `tracer` 启用 `withSpan`。 */
  readonly trace?: OtelTraceApiLike;
  /** OpenTelemetry `propagation` API；提供后启用 `extractContext`（大小写不敏感 `Headers`）与 `injectContext`。 */
  readonly propagation?: OtelPropagationApiLike;
  /** OpenTelemetry `SpanStatusCode` 枚举（默认使用规范值 `ERROR = 2`）。 */
  readonly SpanStatusCode?: { readonly ERROR: number };
}

/** `createOtelLogContextProvider()` 返回的日志追踪关联字段。 */
export interface OtelLogTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags?: string;
}
