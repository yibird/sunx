import { errorMessage } from "@sunxjs/core/internal";
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
  type TelemetrySpan,
  type TelemetrySpanKind,
  type TelemetryStartSpanOptions,
} from "../telemetry.ts";
import type {
  OtelSpanLike,
  OtelCounterLike,
  OtelHistogramLike,
  OtelGaugeLike,
  OtelTraceApiLike,
  OtelTelemetryOptions,
  OtelLogTraceContext,
} from "./contracts.ts";
import {
  HEADERS_GETTER,
  HEADERS_SETTER,
  RECORD_SETTER,
  sanitizeAttributes,
} from "./propagation.ts";

export type {
  OtelSpanContextLike,
  OtelSpanLike,
  OtelTracerLike,
  OtelCounterLike,
  OtelHistogramLike,
  OtelGaugeLike,
  OtelMeterLike,
  OtelContextApiLike,
  OtelTraceApiLike,
  OtelTextMapGetter,
  OtelTextMapSetter,
  OtelPropagationApiLike,
  OtelTelemetryOptions,
  OtelLogTraceContext,
} from "./contracts.ts";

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
