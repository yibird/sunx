---
title: OpenTelemetry 适配
---

# OpenTelemetry 适配

当你除了指标抓取外，还需要跨服务分布式链路追踪（Tempo / Jaeger / Datadog）、与 `@sunxjs/logger` 共享同一条 `traceId`，或者希望将 Traces 发往 OTel Collector 同时将 Metrics 暴露给 Prometheus 时，使用 `@sunxjs/observability/otel` 即可完整落地。

---

## 一、零强绑定 OpenTelemetry 适配器（`@sunxjs/observability/otel`）

`@sunxjs/observability/otel` 采用**结构化鸭子类型（Duck Typing）**接收你项目中安装的 `@opentelemetry/api` 实例：包本身**不直接依赖 `@opentelemetry/api`**，兼容任意 OpenTelemetry v1.x 版本，未安装 OTel SDK 时也不会影响类型检查或打包体积。

### `createOtelTelemetry(options)` 自动处理一览

| 传入项 | 激活的 `Telemetry` 能力 | 内部自动处理细节 |
|---|---|---|
| `tracer` | `startSpan` | 将 `"internal" \| "server" \| "client" \| "producer" \| "consumer"` 映射为 OTel `SpanKind`（`0`–`4`）；透传 `parentContext`；清理 `undefined` 属性；`recordError` 同时调用 `recordException` 并设置 `SpanStatusCode.ERROR` |
| `context` + `trace`（配合 `tracer`） | `withSpan` | 优先基于 Span 关联的 `parentContext`（保留 W3C `baggage`），经由 `context.with(trace.setSpan(...), run)` 激活异步追踪作用域 |
| `propagation`（配合 `context`） | `extractContext`、`injectContext` | 内置大小写不敏感 Web `Headers` getter，以及同时兼容 `Headers` 和 `Record<string, string>` 的 setter，开箱支持 `traceparent` / `tracestate` / `baggage` |
| `meter` | `counter`、`histogram` | 按指标名在内存中缓存底层 OTel `Counter` / `Histogram` Instrument，避免热路径重复创建 |
| `SpanStatusCode` | 错误状态码 | 可选传入，默认规范值 `ERROR = 2` |

### 对接 `@sunxjs/logger`：彻底杜绝日志与追踪 `traceId` 分裂

使用 `createOtelLogContextProvider(trace)` 只需一行配置，就能把当前活跃的 OTel Span 自动注入 `@sunxjs/logger` 的每一条结构化日志（自动过滤全零无效 ID 并隔离异常）：

```ts
import {
  context,
  metrics,
  propagation,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { HttpFactory } from "@sunxjs/http";
import { ConsoleTransport, createStructuredLogger, jsonFormat } from "@sunxjs/logger";
import { httpLogging } from "@sunxjs/logger/http";
import { httpTelemetry } from "@sunxjs/observability/http";
import {
  createOtelLogContextProvider,
  createOtelTelemetry,
} from "@sunxjs/observability/otel";

// 1. 创建 OpenTelemetry 适配器（假设进程入口已初始化 NodeSDK / OTLP Exporter）
export const otelTelemetry = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  meter: metrics.getMeter("orders-api"),
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// 2. 一行关联 @sunxjs/logger：所有日志自动带上当前活跃 Span 的 traceId 与 spanId
export const logger = createStructuredLogger({
  contextProviders: [createOtelLogContextProvider(trace)],
  transports: [new ConsoleTransport({ format: jsonFormat() })],
});

// 3. 黄金中间件顺序：httpTelemetry 必须排在 httpLogging 之前！
const app = await HttpFactory.create(AppModule, { logger });
const ignore = (ctx: { path: string }) =>
  ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics";

app.use(
  httpTelemetry(otelTelemetry, { ignore }), // 先提取 traceparent 并通过 withSpan 激活 Server Span
  httpLogging(logger, { ignore }),          // 随后读取到同一个 traceId / spanId
);

// 4. 出站调用下游服务时，把活跃上下文注入 W3C traceparent 与 baggage
export async function reserveInventory(orderId: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  otelTelemetry.injectContext?.(headers);
  return fetch("http://inventory.internal/reserve", {
    method: "POST",
    headers,
    body: JSON.stringify({ orderId }),
  });
}
```

:::info 为什么中间件顺序必须是 `httpTelemetry` 在前、`httpLogging` 在后？

`httpTelemetry` 会先从入站请求头提取上游 `traceparent`，创建当前服务的 Server Span，并调用 `withSpan()` 把它激活到异步上下文中。紧跟其后的 `httpLogging` 及路由内的所有 `logger.info()` / `logger.error()` 就会通过 `createOtelLogContextProvider(trace)` 读到完全相同的 `traceId` 和 `spanId`，保证日志与分布式追踪零分裂。

:::

---

## 二、多后端故障隔离组合（`composeTelemetry` + `ObservabilityModule`）

生产常见最佳实践：**Traces 送往 OpenTelemetry Collector**，同时 **Metrics 暴露给本地 Prometheus `/metrics`**。用 `composeTelemetry(...sinks)` 一行组合即可，各后端独立隔离故障：

```ts
import {
  composeTelemetry,
  ObservabilityModule,
} from "@sunxjs/observability";
import { createOtelTelemetry } from "@sunxjs/observability/otel";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api" },
  maxSeries: 5_000,
});

const otel = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  // 如果指标只走 Prometheus，直接省略 meter 即可
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// Traces -> OTel；Metrics -> Prometheus (/metrics)，各 sink 独立隔离异常
export const telemetry = composeTelemetry(otel, prometheus);

// 注册到 DI 容器，业务 Service 可注入 TELEMETRY 令牌
export const obsModule = ObservabilityModule.forRoot(telemetry);
```

---

## 延伸阅读

- [总览](./)
- [子系统桥接](./subsystem-bridges)
- [Prometheus 指标](./prometheus)
- [自定义观测后端](./custom-backend)
- [结构化日志（`@sunxjs/logger`）](/ops/logger)
