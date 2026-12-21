/** 低基数属性值；避免把业务 Key、原始 URL 或用户数据作为属性。 */
export type TelemetryAttributeValue = string | number | boolean | undefined;

/** 遥测属性键值对；遵循只读、低基数约定，禁止写入敏感业务数据。 */
export type TelemetryAttributes = Readonly<Record<string, TelemetryAttributeValue>>;

/**
 * 一次追踪跨度（Span）的最小契约。
 * 桥接层保证每个成功创建的 Span 最多调用一次 `end()`。
 */
export interface TelemetrySpan {
  /** 在结束前更新跨度属性（OpenTelemetry 等适配器通常依赖此方法设置终态属性）。 */
  setAttributes?(attributes: TelemetryAttributes): void;
  /** 记录与当前跨度关联的异常或超时原因。 */
  recordError?(error: unknown): void;
  /** 结束跨度；部分适配器支持在 `end()` 时补充终态属性，不支持时可忽略参数。 */
  end(attributes?: TelemetryAttributes): void;
}

/** 追踪跨度角色语义（对应 OpenTelemetry `SpanKind`）。 */
export type TelemetrySpanKind = "server" | "client" | "producer" | "consumer" | "internal";

/** `Telemetry.startSpan()` 的可选扩展选项。 */
export interface TelemetryStartSpanOptions {
  /** 从上游入站载体提取的父级分布式追踪上下文（通常由 `Telemetry.extractContext()` 返回）。 */
  readonly parentContext?: unknown;
  /** 跨度角色语义；缺省视为 `"internal"`。 */
  readonly kind?: TelemetrySpanKind;
}

/**
 * Metrics / Tracing 适配器最小契约。
 * 所有方法均为可选：业务侧可以只接指标、只接追踪，或两者同时接入。
 * 适配器抛出的同步异常与异步 Promise rejection 均由桥接层通过 `safeTelemetry()` 隔离，
 * 不得影响业务请求、缓存读写、邮件发送、存储访问、队列消费或定时任务调度。
 */
export interface Telemetry {
  /** 开启一个新的追踪跨度；可选接收父级分布式追踪上下文与跨度角色。 */
  startSpan?(
    name: string,
    attributes?: TelemetryAttributes,
    options?: TelemetryStartSpanOptions,
  ): TelemetrySpan | undefined;
  /**
   * 可选的追踪上下文激活器（如 OpenTelemetry 的 `context.with(trace.setSpan(...), run)`）。
   * 实现后，`httpTelemetry` 会在该跨度激活的异步上下文中执行 `next()`，让下游子 Span 自动关联父级上下文。
   */
  withSpan?<T>(span: TelemetrySpan, run: () => T): T;
  /** 从入站 HTTP 请求头提取上游分布式追踪上下文（如 W3C `traceparent` / `tracestate` / `baggage`）。 */
  readonly extractContext?: (headers: Headers) => unknown;
  /** 将当前活跃分布式追踪上下文注入到出站请求头或普通键值对象中。 */
  readonly injectContext?: (carrier: Headers | Record<string, string>) => void;
  /** 递增计数器指标；默认增量为 `1`。 */
  counter?(name: string, value?: number, attributes?: TelemetryAttributes): void;
  /** 向直方图指标记录一次观测值（如耗时毫秒数）。 */
  histogram?(name: string, value: number, attributes?: TelemetryAttributes): void;
  /** 记录仪表盘瞬时值（如熔断器状态码、舱壁活跃并发与排队数）。 */
  gauge?(name: string, value: number, attributes?: TelemetryAttributes): void;
}

/**
 * 若值为 Promise / Thenable，则挂接静默 `.catch()` 以防止未处理拒绝（`unhandledRejection`）。
 * 仅供包内桥接模块与 `safeTelemetry()` 复用。
 */
export function silenceRejection(value: unknown): void {
  if (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  ) {
    void Promise.resolve(value).catch(() => {});
  }
}

/**
 * 提取异常类名作为 OpenTelemetry 标准的低基数 `error.type` 标签。
 * 仅供包内桥接模块复用；对非对象或空 `name` 返回 `undefined`。
 */
export function errorTypeOf(error: unknown): string | undefined {
  if (error instanceof Error) {
    if (typeof error.name === "string" && error.name.length > 0) return error.name;
    const ctorName = error.constructor?.name;
    return typeof ctorName === "string" && ctorName.length > 0 ? ctorName : "Error";
  }
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    return typeof name === "string" && name.length > 0 ? name : undefined;
  }
  return undefined;
}

/**
 * 安全执行遥测适配器回调，同时隔离同步抛出与异步 Promise rejection。
 *
 * - 同步抛错时返回 `undefined`；
 * - 返回 Promise / Thenable 时自动附着静默错误处理，避免异步适配器失败触发 `unhandledRejection`。
 *
 * 该工具函数公开导出，便于自定义适配器或业务侧桥接逻辑复用一致的异常隔离边界。
 */
export function safeTelemetry<T>(run: () => T): T | undefined {
  try {
    const result = run();
    silenceRejection(result);
    return result;
  } catch {
    return undefined;
  }
}

/**
 * 将多个 `Telemetry` 接收端（如 OTel Tracing + Prometheus Metrics）组合为单一 `Telemetry` 实例：
 * - `counter` / `histogram` 广播至所有实现该方法的接收端，并逐一通过 `safeTelemetry` 隔离异常；
 * - `startSpan` / `withSpan` / `extractContext` / `injectContext` 自动委托给支持追踪或上下文传播的接收端。
 */
export function composeTelemetry(...sinks: readonly (Telemetry | undefined)[]): Telemetry {
  const active = sinks.filter((sink): sink is Telemetry => sink !== undefined && sink !== null);
  if (active.length === 0) return Object.freeze({});
  if (active.length === 1) return active[0]!;

  const spanSinks = active.filter((s) => typeof s.startSpan === "function");
  const withSpanSink = active.find((s) => typeof s.withSpan === "function");
  const extractSink = active.find((s) => typeof s.extractContext === "function");
  const injectSinks = active.filter((s) => typeof s.injectContext === "function");
  const counterSinks = active.filter((s) => typeof s.counter === "function");
  const histogramSinks = active.filter((s) => typeof s.histogram === "function");
  const gaugeSinks = active.filter((s) => typeof s.gauge === "function");

  const primarySpanMap = new WeakMap<TelemetrySpan, TelemetrySpan>();

  const startSpan =
    spanSinks.length === 0
      ? undefined
      : (
          name: string,
          attributes?: TelemetryAttributes,
          options?: TelemetryStartSpanOptions,
        ): TelemetrySpan | undefined => {
          const started: Array<{ readonly sink: Telemetry; readonly span: TelemetrySpan }> = [];
          for (const sink of spanSinks) {
            const span = safeTelemetry(() => sink.startSpan!(name, attributes, options));
            if (span !== undefined) started.push({ sink, span });
          }
          if (started.length === 0) return undefined;
          if (started.length === 1) return started[0]!.span;

          const composite: TelemetrySpan = {
            setAttributes(attrs: TelemetryAttributes): void {
              for (const item of started) {
                if (typeof item.span.setAttributes === "function") {
                  safeTelemetry(() => item.span.setAttributes!(attrs));
                }
              }
            },
            recordError(error: unknown): void {
              for (const item of started) {
                if (typeof item.span.recordError === "function") {
                  safeTelemetry(() => item.span.recordError!(error));
                }
              }
            },
            end(attrs?: TelemetryAttributes): void {
              for (const item of started) {
                safeTelemetry(() => item.span.end(attrs));
              }
            },
          };
          const matchingPrimary = withSpanSink
            ? started.find((item) => item.sink === withSpanSink)?.span
            : started[0]!.span;
          if (matchingPrimary) primarySpanMap.set(composite, matchingPrimary);
          return composite;
        };

  const withSpan =
    withSpanSink === undefined
      ? undefined
      : <T>(span: TelemetrySpan, run: () => T): T => {
          const target = primarySpanMap.get(span) ?? span;
          return withSpanSink.withSpan!(target, run);
        };

  return Object.freeze({
    ...(startSpan === undefined ? {} : { startSpan }),
    ...(withSpan === undefined ? {} : { withSpan }),
    ...(extractSink === undefined
      ? {}
      : {
          extractContext: (headers: Headers) =>
            safeTelemetry(() => extractSink.extractContext!(headers)),
        }),
    ...(injectSinks.length === 0
      ? {}
      : {
          injectContext: (carrier: Headers | Record<string, string>) => {
            for (const sink of injectSinks) {
              safeTelemetry(() => sink.injectContext!(carrier));
            }
          },
        }),
    ...(counterSinks.length === 0
      ? {}
      : {
          counter(name: string, value?: number, attributes?: TelemetryAttributes): void {
            for (const sink of counterSinks) {
              safeTelemetry(() => sink.counter!(name, value, attributes));
            }
          },
        }),
    ...(histogramSinks.length === 0
      ? {}
      : {
          histogram(name: string, value: number, attributes?: TelemetryAttributes): void {
            for (const sink of histogramSinks) {
              safeTelemetry(() => sink.histogram!(name, value, attributes));
            }
          },
        }),
    ...(gaugeSinks.length === 0
      ? {}
      : {
          gauge(name: string, value: number, attributes?: TelemetryAttributes): void {
            for (const sink of gaugeSinks) {
              safeTelemetry(() => sink.gauge!(name, value, attributes));
            }
          },
        }),
  });
}
