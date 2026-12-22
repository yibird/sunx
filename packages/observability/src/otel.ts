import { errorMessage } from "@sunxjs/core/internal";
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
  type TelemetrySpan,
  type TelemetrySpanKind,
  type TelemetryStartSpanOptions,
} from "./telemetry.ts";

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

/** OpenTelemetry 规范 `SpanKind` 枚举数值映射。 */
const OTEL_SPAN_KINDS: Readonly<Record<TelemetrySpanKind, number>> = Object.freeze({
  internal: 0,
  server: 1,
  client: 2,
  producer: 3,
  consumer: 4,
});

/** OpenTelemetry 规范默认 `SpanStatusCode.ERROR` 数值。 */
const DEFAULT_OTEL_ERROR_STATUS_CODE = 2;

const INVALID_TRACE_ID = "00000000000000000000000000000000";
const INVALID_SPAN_ID = "0000000000000000";

/** 面向 Web `Headers` 的大小写不敏感 `TextMapGetter`（原生 `Headers.get` 已实现 ASCII 大小写不敏感查找）。 */
const HEADERS_GETTER: OtelTextMapGetter<Headers> = Object.freeze({
  keys(carrier: Headers): string[] {
    const keys: string[] = [];
    carrier.forEach((_value, key) => {
      keys.push(key);
    });
    return keys;
  },
  get(carrier: Headers, key: string): string | undefined {
    const value = carrier.get(key);
    return value === null ? undefined : value;
  },
});

/** 面向 Web `Headers` 的 `TextMapSetter`。 */
const HEADERS_SETTER: OtelTextMapSetter<Headers> = Object.freeze({
  set(carrier: Headers, key: string, value: string): void {
    carrier.set(key, value);
  },
});

/** 面向普通键值对象 `Record<string, string>` 的 `TextMapSetter`。 */
const RECORD_SETTER: OtelTextMapSetter<Record<string, string>> = Object.freeze({
  set(carrier: Record<string, string>, key: string, value: string): void {
    carrier[key] = value;
  },
});

/** 过滤属性对象中的 `undefined` 键；若所有键均已定义则原样返回以实现热路径零分配。 */
function sanitizeAttributes(
  attributes: TelemetryAttributes | undefined,
): TelemetryAttributes | undefined {
  if (attributes === undefined) return undefined;
  let hasUndefined = false;
  for (const key in attributes) {
    if (attributes[key] === undefined) {
      hasUndefined = true;
      break;
    }
  }
  if (!hasUndefined) return attributes;
  const cleaned: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const key in attributes) {
    const value = attributes[key];
    if (value !== undefined) {
      cleaned[key] = value;
      count++;
    }
  }
  return count > 0 ? cleaned : undefined;
}

interface BoundSpanEntry {
  readonly span: OtelSpanLike;
  readonly parentContext: unknown;
}

/**
 * 创建零第三方运行时依赖的 OpenTelemetry `Telemetry` 适配器。
 * 通过结构化接口接收调用方注入的 `@opentelemetry/api` 对象（`tracer`、`meter`、`context`、`trace`、`propagation`），
 * 自动处理：
 * - `startSpan`：透传 `parentContext` 与 `SpanKind` 映射，避免 `setAttributes` + `end` 重复写入属性，异常自动记录并置 `ERROR` 状态；
 * - `withSpan`：优先基于关联的 `parentContext`（保留 W3C `baggage` 等提取上下文）与当前 Span 激活异步作用域；
 * - `extractContext` / `injectContext`：基于大小写不敏感 Web `Headers` 与普通对象载体实现 W3C 分布式追踪传播；
 * - `counter` / `histogram`：按指标名缓存底层 OTel Instrument，避免热路径重复创建。
 */
export function createOtelTelemetry(options: OtelTelemetryOptions = {}): Telemetry {
  const { tracer, meter, context: contextApi, trace: traceApi, propagation } = options;
  const errorStatusCode = options.SpanStatusCode?.ERROR ?? DEFAULT_OTEL_ERROR_STATUS_CODE;
  const boundSpans = new WeakMap<TelemetrySpan, BoundSpanEntry>();
  const counters = new Map<string, OtelCounterLike>();
  const histograms = new Map<string, OtelHistogramLike>();
  const gauges = new Map<string, OtelGaugeLike>();

  const startSpan =
    tracer === undefined
      ? undefined
      : (
          name: string,
          attributes?: TelemetryAttributes,
          spanOptions?: TelemetryStartSpanOptions,
        ): TelemetrySpan => {
          const kind =
            spanOptions?.kind !== undefined ? OTEL_SPAN_KINDS[spanOptions.kind] : undefined;
          const cleanedAttributes = sanitizeAttributes(attributes);
          const otelOptions: {
            readonly kind?: number;
            readonly attributes?: TelemetryAttributes;
          } = {
            ...(kind === undefined ? {} : { kind }),
            ...(cleanedAttributes === undefined ? {} : { attributes: cleanedAttributes }),
          };
          const parentContext = spanOptions?.parentContext;
          const otelSpan =
            parentContext !== undefined
              ? tracer.startSpan(name, otelOptions, parentContext)
              : tracer.startSpan(name, otelOptions);

          let lastAttributes: TelemetryAttributes | undefined;
          const handle: TelemetrySpan = {
            setAttributes(attrs: TelemetryAttributes): void {
              lastAttributes = attrs;
              const cleaned = sanitizeAttributes(attrs);
              if (cleaned !== undefined) {
                otelSpan.setAttributes?.(cleaned);
              }
            },
            recordError(error: unknown): void {
              const exception = error instanceof Error ? error : String(error);
              otelSpan.recordException?.(exception);
              const message = errorMessage(error);
              otelSpan.setStatus?.({ code: errorStatusCode, message });
            },
            end(attrs?: TelemetryAttributes): void {
              if (attrs !== undefined && attrs !== lastAttributes) {
                const cleaned = sanitizeAttributes(attrs);
                if (cleaned !== undefined) {
                  otelSpan.setAttributes?.(cleaned);
                }
              }
              otelSpan.end();
            },
          };

          boundSpans.set(handle, { span: otelSpan, parentContext });
          return handle;
        };

  const withSpan =
    tracer !== undefined && contextApi !== undefined && typeof traceApi?.setSpan === "function"
      ? <T>(span: TelemetrySpan, run: () => T): T => {
          const entry = boundSpans.get(span);
          if (entry === undefined) return run();
          const baseContext =
            entry.parentContext !== undefined ? entry.parentContext : contextApi.active();
          return contextApi.with(traceApi.setSpan!(baseContext, entry.span), run);
        }
      : undefined;

  const extractContext =
    propagation === undefined
      ? undefined
      : (headers: Headers): unknown => {
          const baseContext = contextApi?.active();
          return propagation.extract(baseContext, headers, HEADERS_GETTER);
        };

  const injectContext =
    propagation === undefined
      ? undefined
      : (carrier: Headers | Record<string, string>): void => {
          const activeContext = contextApi?.active();
          if (carrier instanceof Headers) {
            propagation.inject(activeContext, carrier, HEADERS_SETTER);
          } else {
            propagation.inject(activeContext, carrier, RECORD_SETTER);
          }
        };

  const counter =
    meter === undefined
      ? undefined
      : (name: string, value = 1, attributes?: TelemetryAttributes): void => {
          let instrument = counters.get(name);
          if (instrument === undefined) {
            instrument = meter.createCounter(name);
            counters.set(name, instrument);
          }
          instrument.add(value, sanitizeAttributes(attributes));
        };

  const histogram =
    meter === undefined
      ? undefined
      : (name: string, value: number, attributes?: TelemetryAttributes): void => {
          let instrument = histograms.get(name);
          if (instrument === undefined) {
            instrument = meter.createHistogram(name);
            histograms.set(name, instrument);
          }
          instrument.record(value, sanitizeAttributes(attributes));
        };

  const gauge =
    typeof meter?.createGauge === "function"
      ? (name: string, value: number, attributes?: TelemetryAttributes): void => {
          let instrument = gauges.get(name);
          if (instrument === undefined) {
            instrument = meter.createGauge!(name);
            gauges.set(name, instrument);
          }
          instrument.record(value, sanitizeAttributes(attributes));
        }
      : undefined;

  return {
    ...(startSpan === undefined ? {} : { startSpan }),
    ...(withSpan === undefined ? {} : { withSpan }),
    ...(extractContext === undefined ? {} : { extractContext }),
    ...(injectContext === undefined ? {} : { injectContext }),
    ...(counter === undefined ? {} : { counter }),
    ...(histogram === undefined ? {} : { histogram }),
    ...(gauge === undefined ? {} : { gauge }),
  };
}

/**
 * 创建面向 `@sunxjs/logger` `contextProviders` 的 OpenTelemetry 追踪上下文提供器。
 * 存在有效活跃 Span 时返回 `{ traceId, spanId }`，否则安全返回 `undefined`（过滤全零无效上下文与异常）。
 */
export function createOtelLogContextProvider(
  traceApi: OtelTraceApiLike,
): () => OtelLogTraceContext | undefined {
  return () => {
    const spanContext = safeTelemetry(() => traceApi.getActiveSpan?.()?.spanContext?.());
    if (
      spanContext === undefined ||
      typeof spanContext.traceId !== "string" ||
      typeof spanContext.spanId !== "string" ||
      spanContext.traceId.length === 0 ||
      spanContext.spanId.length === 0 ||
      spanContext.traceId === INVALID_TRACE_ID ||
      spanContext.spanId === INVALID_SPAN_ID
    ) {
      return undefined;
    }
    const traceFlags =
      typeof spanContext.traceFlags === "number" &&
      Number.isInteger(spanContext.traceFlags) &&
      spanContext.traceFlags >= 0 &&
      spanContext.traceFlags <= 0xff
        ? spanContext.traceFlags.toString(16).padStart(2, "0")
        : undefined;
    return {
      traceId: spanContext.traceId,
      spanId: spanContext.spanId,
      ...(traceFlags === undefined ? {} : { traceFlags }),
    };
  };
}
