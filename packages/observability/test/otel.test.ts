import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "bun:test";
import { createLogger, defineModule } from "@sunxjs/core";
import { defineController, HttpFactory, HttpModule } from "@sunxjs/http";
import { httpTelemetry, type TelemetryAttributes } from "../index.ts";
import {
  createOtelLogContextProvider,
  createOtelTelemetry,
  type OtelContextApiLike,
  type OtelCounterLike,
  type OtelHistogramLike,
  type OtelMeterLike,
  type OtelPropagationApiLike,
  type OtelSpanContextLike,
  type OtelSpanLike,
  type OtelTelemetryOptions,
  type OtelTextMapGetter,
  type OtelTextMapSetter,
  type OtelTraceApiLike,
  type OtelTracerLike,
} from "../src/otel.ts";

const SPAN_KEY = Symbol("fake-otel.span");
const BAGGAGE_KEY = Symbol("fake-otel.baggage");

interface FakeContext {
  readonly values: ReadonlyMap<symbol, unknown>;
  getValue(key: symbol): unknown;
  setValue(key: symbol, value: unknown): FakeContext;
  deleteValue(key: symbol): FakeContext;
}

function createFakeContext(initial?: ReadonlyMap<symbol, unknown>): FakeContext {
  const values = new Map<symbol, unknown>(initial);
  return {
    values,
    getValue(key: symbol): unknown {
      return values.get(key);
    },
    setValue(key: symbol, value: unknown): FakeContext {
      const next = new Map(values);
      next.set(key, value);
      return createFakeContext(next);
    },
    deleteValue(key: symbol): FakeContext {
      const next = new Map(values);
      next.delete(key);
      return createFakeContext(next);
    },
  };
}

interface RecordedOtelSpan {
  readonly name: string;
  readonly kind: number | undefined;
  readonly initialAttributes: TelemetryAttributes | undefined;
  readonly parentContext: unknown;
  readonly parentTraceId: string | undefined;
  readonly parentSpanId: string | undefined;
  readonly traceId: string;
  readonly spanId: string;
  readonly setAttributesCalls: TelemetryAttributes[];
  readonly exceptions: Array<Error | string>;
  readonly statuses: Array<{ readonly code: number; readonly message?: string }>;
  ended: boolean;
}

/** 构造一套贴近真实 `@opentelemetry/api` 语义的内存假实现（含 AsyncLocalStorage 与 W3C traceparent/baggage）。 */
function createFakeOtelRuntime() {
  const als = new AsyncLocalStorage<FakeContext>();
  const rootContext = createFakeContext();
  const spans: RecordedOtelSpan[] = [];
  const createdCounters: string[] = [];
  const createdHistograms: string[] = [];
  const counterAdds: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  const histogramRecords: Array<{
    name: string;
    value: number;
    attributes: TelemetryAttributes | undefined;
  }> = [];
  let seq = 0;

  const context: OtelContextApiLike = {
    active(): FakeContext {
      return als.getStore() ?? rootContext;
    },
    with<T>(ctx: unknown, fn: () => T): T {
      return als.run(ctx as FakeContext, fn);
    },
  };

  const trace: OtelTraceApiLike = {
    setSpan(ctx: unknown, span: OtelSpanLike): FakeContext {
      return ((ctx as FakeContext | undefined) ?? rootContext).setValue(SPAN_KEY, span);
    },
    getActiveSpan(): OtelSpanLike | undefined {
      return (context.active() as FakeContext).getValue(SPAN_KEY) as OtelSpanLike | undefined;
    },
  };

  const tracer: OtelTracerLike = {
    startSpan(name, options, parentCtx) {
      seq++;
      const effectiveCtx =
        (parentCtx as FakeContext | undefined) ?? (context.active() as FakeContext);
      const parentSpan = effectiveCtx.getValue(SPAN_KEY) as OtelSpanLike | undefined;
      const parentSpanContext = parentSpan?.spanContext?.();
      const traceId = parentSpanContext?.traceId ?? seq.toString(16).padStart(32, "a");
      const spanId = seq.toString(16).padStart(16, "b");

      const record: RecordedOtelSpan = {
        name,
        kind: options?.kind,
        initialAttributes: options?.attributes,
        parentContext: parentCtx,
        parentTraceId: parentSpanContext?.traceId,
        parentSpanId: parentSpanContext?.spanId,
        traceId,
        spanId,
        setAttributesCalls: [],
        exceptions: [],
        statuses: [],
        ended: false,
      };
      spans.push(record);

      const otelSpan: OtelSpanLike = {
        setAttributes(attrs) {
          record.setAttributesCalls.push(attrs);
          return otelSpan;
        },
        recordException(exc) {
          record.exceptions.push(exc);
        },
        setStatus(status) {
          record.statuses.push(status);
          return otelSpan;
        },
        spanContext(): OtelSpanContextLike {
          return { traceId, spanId, traceFlags: 1 };
        },
        end() {
          record.ended = true;
        },
      };
      return otelSpan;
    },
  };

  const propagation: OtelPropagationApiLike = {
    extract<Carrier>(
      ctx: unknown,
      carrier: Carrier,
      getter?: OtelTextMapGetter<Carrier>,
    ): FakeContext {
      let next = (ctx as FakeContext | undefined) ?? rootContext;
      const keys = getter?.keys(carrier) ?? [];
      void keys;
      const rawTraceparent = getter?.get(carrier, "TraceParent");
      const traceparent = Array.isArray(rawTraceparent) ? rawTraceparent[0] : rawTraceparent;
      if (typeof traceparent === "string") {
        const parts = traceparent.split("-");
        if (parts.length === 4) {
          const remoteSpan: OtelSpanLike = {
            spanContext: () => ({ traceId: parts[1]!, spanId: parts[2]!, traceFlags: 1 }),
            end() {},
          };
          next = next.setValue(SPAN_KEY, remoteSpan);
        }
      }
      const rawBaggage = getter?.get(carrier, "baggage");
      const baggage = Array.isArray(rawBaggage) ? rawBaggage[0] : rawBaggage;
      if (typeof baggage === "string") {
        next = next.setValue(BAGGAGE_KEY, baggage);
      }
      return next;
    },
    inject<Carrier>(ctx: unknown, carrier: Carrier, setter?: OtelTextMapSetter<Carrier>): void {
      const current = (ctx as FakeContext | undefined) ?? rootContext;
      const activeSpan = current.getValue(SPAN_KEY) as OtelSpanLike | undefined;
      const sc = activeSpan?.spanContext?.();
      if (sc !== undefined) {
        setter?.set(carrier, "traceparent", `00-${sc.traceId}-${sc.spanId}-01`);
      }
      const baggage = current.getValue(BAGGAGE_KEY);
      if (typeof baggage === "string") {
        setter?.set(carrier, "baggage", baggage);
      }
    },
  };

  const meter: OtelMeterLike = {
    createCounter(name): OtelCounterLike {
      createdCounters.push(name);
      return {
        add(value, attributes) {
          counterAdds.push({ name, value, attributes });
        },
      };
    },
    createHistogram(name): OtelHistogramLike {
      createdHistograms.push(name);
      return {
        record(value, attributes) {
          histogramRecords.push({ name, value, attributes });
        },
      };
    },
  };

  return {
    context,
    trace,
    tracer,
    propagation,
    meter,
    spans,
    createdCounters,
    createdHistograms,
    counterAdds,
    histogramRecords,
    getActiveBaggage: () => (context.active() as FakeContext).getValue(BAGGAGE_KEY),
  };
}

test("createOtelTelemetry maps SpanKind, parentContext, attributes, errors, cached instruments and headers", () => {
  const rt = createFakeOtelRuntime();
  const telemetry = createOtelTelemetry({
    tracer: rt.tracer,
    meter: rt.meter,
    context: rt.context,
    trace: rt.trace,
    propagation: rt.propagation,
    SpanStatusCode: { ERROR: 2 },
  });

  // 1. 所有 5 种 SpanKind 映射 + undefined 省略 + 过滤 undefined 属性
  const kinds = [
    ["internal", 0],
    ["server", 1],
    ["client", 2],
    ["producer", 3],
    ["consumer", 4],
  ] as const;
  for (const [kind, expectedCode] of kinds) {
    const span = telemetry.startSpan!(`op.${kind}`, { k: kind, drop: undefined }, { kind });
    span!.end();
    const rec = rt.spans.at(-1)!;
    expect(rec.kind).toBe(expectedCode);
    expect(rec.initialAttributes).toEqual({ k: kind });
    expect(rec.ended).toBe(true);
  }

  // 全 undefined 属性对象会被清理为 undefined，不传递空对象
  const cleanSpan = telemetry.startSpan!("op.clean", { a: undefined });
  cleanSpan!.setAttributes!({ b: undefined });
  cleanSpan!.end({ c: undefined });
  expect(rt.spans.at(-1)!.initialAttributes).toBeUndefined();
  expect(rt.spans.at(-1)!.setAttributesCalls).toHaveLength(0);

  // 2. setAttributes + end(同引用) 不重复写入属性；end(新属性) 会补充写入
  const dedupSpan = telemetry.startSpan!("op.dedup")!;
  const finalAttrs: TelemetryAttributes = { status: 200 };
  dedupSpan.setAttributes!(finalAttrs);
  dedupSpan.end(finalAttrs);
  expect(rt.spans.at(-1)!.setAttributesCalls).toEqual([{ status: 200 }]);

  const endAttrsSpan = telemetry.startSpan!("op.endAttrs")!;
  endAttrsSpan.end({ outcome: "ok" });
  expect(rt.spans.at(-1)!.setAttributesCalls).toEqual([{ outcome: "ok" }]);

  // 3. recordError 支持 Error 实例与非 Error 值
  const errSpan = telemetry.startSpan!("op.error")!;
  const boom = new Error("db timeout");
  errSpan.recordError!(boom);
  errSpan.recordError!("raw failure");
  errSpan.end();
  expect(rt.spans.at(-1)!.exceptions).toEqual([boom, "raw failure"]);
  expect(rt.spans.at(-1)!.statuses).toEqual([
    { code: 2, message: "db timeout" },
    { code: 2, message: "raw failure" },
  ]);

  // 4. withSpan 传入未注册的外部 TelemetrySpan 时直接透传 run()
  expect(telemetry.withSpan!({ end() {} }, () => "passthrough")).toBe("passthrough");

  // 5. counter（默认增量为 1）与 histogram 缓存底层 Instrument，不重复 create
  telemetry.counter!("http.server.requests", undefined, { route: "/a", ignore: undefined });
  telemetry.counter!("http.server.requests", 3, { route: "/b" });
  telemetry.histogram!("http.server.duration", 12.5, { route: "/a" });
  telemetry.histogram!("http.server.duration", 25, { route: "/b" });
  expect(rt.createdCounters).toEqual(["http.server.requests"]);
  expect(rt.createdHistograms).toEqual(["http.server.duration"]);
  expect(rt.counterAdds).toEqual([
    { name: "http.server.requests", value: 1, attributes: { route: "/a" } },
    { name: "http.server.requests", value: 3, attributes: { route: "/b" } },
  ]);
  expect(rt.histogramRecords).toEqual([
    { name: "http.server.duration", value: 12.5, attributes: { route: "/a" } },
    { name: "http.server.duration", value: 25, attributes: { route: "/b" } },
  ]);

  // 6. extractContext 大小写不敏感读取 Web Headers，injectContext 同时支持 Headers 与 Record<string, string>
  const incomingHeaders = new Headers({
    TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
    baggage: "tenant=acme",
  });
  const extracted = telemetry.extractContext!(incomingHeaders);
  const childSpan = telemetry.startSpan!("child", undefined, {
    parentContext: extracted,
    kind: "server",
  })!;
  const outHeaders = new Headers();
  const outRecord: Record<string, string> = {};
  telemetry.withSpan!(childSpan, () => {
    expect(rt.getActiveBaggage()).toBe("tenant=acme");
    telemetry.injectContext!(outHeaders);
    telemetry.injectContext!(outRecord);
  });
  childSpan.end();

  const childRec = rt.spans.at(-1)!;
  expect(childRec.traceId).toBe("11111111111111111111111111111111");
  expect(childRec.parentSpanId).toBe("2222222222222222");
  expect(outHeaders.get("traceparent")).toBe(
    `00-11111111111111111111111111111111-${childRec.spanId}-01`,
  );
  expect(outHeaders.get("baggage")).toBe("tenant=acme");
  expect(outRecord.traceparent).toBe(`00-11111111111111111111111111111111-${childRec.spanId}-01`);
  expect(outRecord.baggage).toBe("tenant=acme");
});

test("createOtelTelemetry handles partial options cleanly without requiring unused OTel APIs", () => {
  // 空配置返回空 Telemetry
  expect(createOtelTelemetry()).toEqual({});
  expect(createOtelTelemetry({})).toEqual({});

  // 仅传入 tracer（不传 context/trace/propagation/meter/SpanStatusCode）
  const rt = createFakeOtelRuntime();
  const traceOnly = createOtelTelemetry({ tracer: rt.tracer });
  expect(traceOnly.startSpan).toBeDefined();
  expect(traceOnly.withSpan).toBeUndefined();
  expect(traceOnly.extractContext).toBeUndefined();
  expect(traceOnly.injectContext).toBeUndefined();
  expect(traceOnly.counter).toBeUndefined();
  expect(traceOnly.histogram).toBeUndefined();

  // 默认 ERROR 状态码为 2
  const span = traceOnly.startSpan!("solo")!;
  span.recordError!(new Error("fail"));
  span.end();
  expect(rt.spans[0]!.statuses).toEqual([{ code: 2, message: "fail" }]);

  // 仅传入 meter
  const meterOnly = createOtelTelemetry({ meter: rt.meter });
  expect(meterOnly.startSpan).toBeUndefined();
  expect(meterOnly.counter).toBeDefined();
  expect(meterOnly.histogram).toBeDefined();

  // 仅传入 propagation（不传 context）仍可正常 extract/inject，且缺失 header 返回 undefined
  const propOnly = createOtelTelemetry({ propagation: rt.propagation });
  expect(propOnly.extractContext).toBeDefined();
  expect(propOnly.injectContext).toBeDefined();
  const emptyExtracted = propOnly.extractContext!(new Headers({ "x-other": "1" }));
  expect(emptyExtracted).toBeDefined();
  const carrier: Record<string, string> = {};
  propOnly.injectContext!(carrier);
  expect(carrier).toEqual({});
});

test("end-to-end Service A -> Service B distributed trace propagation with httpTelemetry and createOtelLogContextProvider", async () => {
  const rt = createFakeOtelRuntime();
  const telemetry = createOtelTelemetry({
    tracer: rt.tracer,
    meter: rt.meter,
    context: rt.context,
    trace: rt.trace,
    propagation: rt.propagation,
  });
  const logContextProvider = createOtelLogContextProvider(rt.trace);
  const loggedInServiceB: Array<
    { readonly traceId: string; readonly spanId: string; readonly traceFlags?: string } | undefined
  > = [];

  class ServiceBController {
    static readonly inject = [] as const;
    async downstream() {
      await Bun.sleep(1);
      loggedInServiceB.push(logContextProvider());
      return { ok: true };
    }
  }
  defineController({
    path: "/",
    routes: [{ method: "GET", path: "/downstream", handler: "downstream" }],
  })(ServiceBController);

  const feature = defineModule({
    name: "ServiceBFeature",
    providers: [ServiceBController],
  });
  const root = defineModule({
    name: "ServiceBRoot",
    imports: [
      feature,
      HttpModule.forRoot({
        modules: [feature],
        server: { port: 0 },
      }),
    ],
  });

  const serviceB = await HttpFactory.create(root, {
    logger: createLogger({ level: "silent" }),
  });
  serviceB.use(httpTelemetry(telemetry));

  try {
    // Service A 开启客户端 Span，激活上下文并将 W3C traceparent 注入出站 Headers
    const clientSpan = telemetry.startSpan!(
      "http.client.request",
      { "http.request.method": "GET" },
      { kind: "client" },
    )!;
    const response = await telemetry.withSpan!(clientSpan, async () => {
      const outboundHeaders = new Headers();
      telemetry.injectContext!(outboundHeaders);
      return serviceB.inject({
        method: "GET",
        path: "/downstream",
        headers: outboundHeaders,
      });
    });
    clientSpan.end();

    expect(response.status).toBe(200);
    expect(rt.spans).toHaveLength(2);
    const [spanA, spanB] = rt.spans;
    expect(spanA!.kind).toBe(2); // CLIENT
    expect(spanB!.kind).toBe(1); // SERVER
    // Service B 完整继承 Service A 的 W3C traceId，且 parentSpanId 指向 Service A 的客户端 Span
    expect(spanB!.traceId).toBe(spanA!.traceId);
    expect(spanB!.parentSpanId).toBe(spanA!.spanId);
    // Service B 路由处理器内通过 createOtelLogContextProvider 自动关联到同一条 traceId、服务端 spanId 与 traceFlags
    expect(loggedInServiceB).toEqual([
      { traceId: spanA!.traceId, spanId: spanB!.spanId, traceFlags: "01" },
    ]);
  } finally {
    await serviceB.close();
  }
});

test("createOtelLogContextProvider filters missing, invalid zero, empty and throwing active spans", () => {
  // 无活跃 Span
  expect(createOtelLogContextProvider({ getActiveSpan: () => undefined })()).toBeUndefined();
  // 未提供 getActiveSpan
  expect(createOtelLogContextProvider({})()).toBeUndefined();
  // Span 未提供 spanContext
  expect(createOtelLogContextProvider({ getActiveSpan: () => ({ end() {} }) })()).toBeUndefined();
  // 全零无效 traceId / spanId
  expect(
    createOtelLogContextProvider({
      getActiveSpan: () => ({
        spanContext: () => ({
          traceId: "00000000000000000000000000000000",
          spanId: "1234567890abcdef",
        }),
        end() {},
      }),
    })(),
  ).toBeUndefined();
  expect(
    createOtelLogContextProvider({
      getActiveSpan: () => ({
        spanContext: () => ({
          traceId: "0af7651916cd43dd8448eb211c80319c",
          spanId: "0000000000000000",
        }),
        end() {},
      }),
    })(),
  ).toBeUndefined();
  // 空字符串
  expect(
    createOtelLogContextProvider({
      getActiveSpan: () => ({
        spanContext: () => ({ traceId: "", spanId: "1234567890abcdef" }),
        end() {},
      }),
    })(),
  ).toBeUndefined();
  // 抛错隔离
  expect(
    createOtelLogContextProvider({
      getActiveSpan: () => {
        throw new Error("otel exploded");
      },
    })(),
  ).toBeUndefined();
  // 有效上下文
  expect(
    createOtelLogContextProvider({
      getActiveSpan: () => ({
        spanContext: () => ({
          traceId: "0af7651916cd43dd8448eb211c80319c",
          spanId: "b7ad6b7169203331",
        }),
        end() {},
      }),
    })(),
  ).toEqual({
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
  });
});

// 类型级兼容性守护：确保严格按 `@opentelemetry/api` 定义的强类型枚举与接口完全可赋值给 `OtelTelemetryOptions`。
enum StrictOtelSpanKind {
  INTERNAL = 0,
  SERVER = 1,
  CLIENT = 2,
  PRODUCER = 3,
  CONSUMER = 4,
}
enum StrictOtelSpanStatusCode {
  UNSET = 0,
  OK = 1,
  ERROR = 2,
}
interface StrictOtelContext {
  getValue(key: symbol): unknown;
  setValue(key: symbol, value: unknown): StrictOtelContext;
  deleteValue(key: symbol): StrictOtelContext;
}
interface StrictOtelSpan {
  spanContext(): { traceId: string; spanId: string; traceFlags: number };
  setAttributes(attributes: Record<string, string | number | boolean | undefined>): this;
  recordException(exception: Error | string): void;
  setStatus(status: { code: StrictOtelSpanStatusCode; message?: string }): this;
  end(): void;
}
interface StrictOtelTracer {
  startSpan(
    name: string,
    options?: {
      kind?: StrictOtelSpanKind;
      attributes?: Record<string, string | number | boolean | undefined>;
    },
    context?: StrictOtelContext,
  ): StrictOtelSpan;
}
interface StrictOtelContextApi {
  active(): StrictOtelContext;
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    context: StrictOtelContext,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F>;
}
interface StrictOtelTraceApi {
  setSpan(context: StrictOtelContext, span: StrictOtelSpan): StrictOtelContext;
  getActiveSpan(): StrictOtelSpan | undefined;
}
interface StrictOtelPropagationApi {
  extract<Carrier>(
    context: StrictOtelContext,
    carrier: Carrier,
    getter?: {
      keys(carrier: Carrier): string[];
      get(carrier: Carrier, key: string): string | string[] | undefined;
    },
  ): StrictOtelContext;
  inject<Carrier>(
    context: StrictOtelContext,
    carrier: Carrier,
    setter?: { set(carrier: Carrier, key: string, value: string): void },
  ): void;
}

const _typeCheckStrictOtelCompatibility = (
  tracer: StrictOtelTracer,
  context: StrictOtelContextApi,
  trace: StrictOtelTraceApi,
  propagation: StrictOtelPropagationApi,
): OtelTelemetryOptions => ({
  tracer,
  context,
  trace,
  propagation,
  SpanStatusCode: StrictOtelSpanStatusCode,
});
void _typeCheckStrictOtelCompatibility;
