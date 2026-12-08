---
title: OpenTelemetry、Prometheus 与自定义适配
---

# OpenTelemetry、Prometheus 与自定义适配

接好 6 大子系统桥接器后，下一步是决定「指标和链路数据要送到哪里」。`@sunx/observability` 内置了两大**零第三方运行时依赖**的后端适配器，并且因为 `Telemetry` 本身只是一个普通 TypeScript 接口，你可以轻松把多个后端组合在一起，或者在几分钟内对接任何自研监控系统与测试断言工具。

- **只想要零依赖的 Prometheus `/metrics` 抓取接口** → 使用 `@sunx/observability/prometheus`
- **需要分布式链路追踪 + OTLP 指标上报 + 与日志共享 `traceId`** → 使用 `@sunx/observability/otel`
- **生产同时跑 Prometheus 抓取 + OpenTelemetry Collector 追踪** → 用轻量组合器串联两个后端
- **对接 StatsD / Datadog / 控制台，或在单测里精确断言指标** → 直接实现 `Telemetry` 接口

---

## 一、零依赖 Prometheus `/metrics` 导出器（`@sunx/observability/prometheus`）

如果你的监控栈使用 Prometheus、VictoriaMetrics 或 Grafana Agent 定时拉取指标，完全不需要安装 `prom-client`——`@sunx/observability/prometheus` 内置了一个完整的 **Prometheus text exposition 0.0.4** 内存注册表与渲染器。

### 1. 配置项与方法速查

| 配置项 / 方法 | 类型 / 默认值 | 说明 |
|---|---|---|
| `prefix` | `string`（可选） | 全局指标前缀，自动清洗并以下划线拼接（如 `"orders_api"` + `"http.server.requests"` → `orders_api_http_server_requests`） |
| `buckets` | `readonly number[]` | 默认直方图分桶上界，默认 `DEFAULT_PROMETHEUS_BUCKETS`（`[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]` 毫秒），自动去重、升序排列并忽略非有限值 |
| `histogramBuckets` | `Record<string, readonly number[]>` | 按指标名（支持原始点分名或清洗后的下划线名）覆盖分桶，例如为 `storage.operation.bytes` 设置字节分桶 |
| `defaultLabels` | `TelemetryAttributes` | 附加到所有导出时间序列的静态默认标签（如 `{ service: "orders-api", env: "prod" }`）；单次上报的同名标签优先级更高 |
| `maxSeries` | `number`（可选） | **防基数爆炸保护**：当唯一标签组合总数达到上限时，静默丢弃新增序列（已有序列继续正常更新），防止意外高基数拖垮进程内存；省略或 `<= 0` 表示不限制 |
| `prometheus.render()` | `() => string` | 按码点字典序确定性渲染 Prometheus 0.0.4 文本快照，适合测试断言或自定义响应 |
| `prometheus.createHandler()` | `() => () => Response` | 返回开箱即用的 HTTP 处理器，固定附带 `Content-Type: text/plain; version=0.0.4; charset=utf-8`（`PROMETHEUS_CONTENT_TYPE`）与 `Cache-Control: no-store` |
| `prometheus.reset()` | `() => void` | 清空注册表中全部已采集序列，并恢复 `maxSeries` 配额 |

内置合规保护一览：
- 自动将点分/连字符指标名与标签名清洗为下划线格式（数字开头自动补 `_`）；
- 严格转义标签值中的 `\`、`"` 与 `\n`；
- 直方图自动保护保留标签 `le` 不被业务标签覆盖；
- 若同名指标先注册为 `counter` 再被当作 `histogram` 上报（或反之），自动静默忽略冲突写入，确保 `# TYPE` 声明始终合法。

### 2. 在 `@sunx/http` 挂载 `/metrics` 路由

```ts
import { Injectable } from "@sunx/core";
import { Controller, Get, HttpFactory } from "@sunx/http";
import { httpTelemetry } from "@sunx/observability/http";
import { createPrometheusTelemetry } from "@sunx/observability/prometheus";

export const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: {
    service: "orders-api",
    env: Bun.env.NODE_ENV ?? "development",
  },
  histogramBuckets: {
    // 字节类指标使用字节分桶，避免误用默认毫秒分桶
    "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
  },
  maxSeries: 5_000,
});

@Injectable()
@Controller()
export class MetricsController {
  readonly #handle = prometheus.createHandler();

  @Get("/metrics")
  metrics(): Response {
    return this.#handle();
  }
}

// 挂载 HTTP 观测时务必忽略 /metrics 与探针路径，避免抓取流量污染业务指标
const app = await HttpFactory.create(AppModule);
app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) =>
      ctx.path === "/metrics" || ctx.path === "/livez" || ctx.path === "/readyz",
  }),
);
```

在单元测试或定时自检脚本里，你也可以直接调用 `prometheus.render()` 检查纯文本快照：

```ts
const snapshot = prometheus.render();
console.log(snapshot);
```

### 3. 真实的 Prometheus 0.0.4 文本输出示例

向应用发起一次 `GET /orders/1001` 请求（内部读写 Cache、写入 Storage、入队 Queue、发送 Email）后，访问 `GET /metrics` 返回的真实文本节选如下：

```text
# TYPE orders_api_cache_operations counter
orders_api_cache_operations{cache_namespace="orders",cache_operation="get",cache_outcome="hit",env="production",service="orders-api"} 1
orders_api_cache_operations{cache_namespace="orders",cache_operation="set",cache_outcome="success",env="production",service="orders-api"} 1

# TYPE orders_api_email_operations counter
orders_api_email_operations{email_operation="send",email_outcome="success",email_transport="memory",env="production",service="orders-api"} 1

# TYPE orders_api_email_recipients counter
orders_api_email_recipients{email_operation="send",email_outcome="success",email_transport="memory",env="production",service="orders-api"} 1

# TYPE orders_api_http_server_duration histogram
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="5"} 0
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="10"} 1
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="25"} 1
...
orders_api_http_server_duration_bucket{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api",le="+Inf"} 1
orders_api_http_server_duration_sum{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 5.5232
orders_api_http_server_duration_count{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1

# TYPE orders_api_http_server_requests counter
orders_api_http_server_requests{env="production",http_request_method="GET",http_response_outcome="success",http_response_status_code="200",http_route="/orders/:id",service="orders-api"} 1

# TYPE orders_api_queue_jobs counter
orders_api_queue_jobs{env="production",queue_driver="memory",queue_job="issue-receipt",queue_name="receipts",queue_outcome="enqueued",service="orders-api"} 1

# TYPE orders_api_storage_operation_bytes histogram
orders_api_storage_operation_bytes_bucket{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success",le="512"} 1
orders_api_storage_operation_bytes_bucket{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success",le="+Inf"} 1
orders_api_storage_operation_bytes_sum{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success"} 24
orders_api_storage_operation_bytes_count{env="production",service="orders-api",storage_disk="receipts",storage_driver="memory",storage_operation="put",storage_outcome="success"} 1
```

:::tip 两条最常用的 PromQL 面板公式

把 `/metrics` 接入 Prometheus / Grafana 后，下面两条公式可直接拿来建核心大盘：

```text
# 1. 各路由最近 5 分钟每秒请求数（QPS）
sum by (http_route) (rate(orders_api_http_server_requests[5m]))

# 2. 各路由最近 5 分钟 P95 响应耗时（毫秒）
histogram_quantile(
  0.95,
  sum by (http_route, le) (rate(orders_api_http_server_duration_bucket[5m]))
)
```

:::

---

## 二、零依赖 OpenTelemetry 适配器（`@sunx/observability/otel`）

`@sunx/observability/otel` 采用**结构化鸭子类型（Duck Typing）**接收你项目中安装的 `@opentelemetry/api` 实例：包本身**不直接依赖 `@opentelemetry/api`**，兼容任意 OpenTelemetry v1.x 版本，未安装 OTel SDK 时也不会影响类型检查或打包体积。

### 1. `createOtelTelemetry(options)` 自动替你处理了什么？

你可以按需只传入用到的部分（例如只传 `tracer` 做追踪，或只传 `meter` 做指标）：

| 传入项 | 激活的 `Telemetry` 能力 | 内部自动处理细节 |
|---|---|---|
| `tracer` | `startSpan` | 自动将 `"internal" \| "server" \| "client" \| "producer" \| "consumer"` 映射为 OTel `SpanKind`（`0`–`4`）；透传 `parentContext`；清理 `undefined` 属性；去重 `setAttributes` + `end` 同引用写入；`recordError` 同时调用 `recordException` 并设置 `SpanStatusCode.ERROR` |
| `context` + `trace`（配合 `tracer`） | `withSpan` | 优先基于 Span 关联的 `parentContext`（完整保留 W3C `baggage`），经由 `context.with(trace.setSpan(...), run)` 激活异步追踪作用域 |
| `propagation`（配合 `context`） | `extractContext`、`injectContext` | 内置大小写不敏感 Web `Headers` getter，以及同时兼容 `Headers` 和 `Record<string, string>` 的 setter，开箱支持 W3C `traceparent` / `tracestate` / `baggage` |
| `meter` | `counter`、`histogram` | 按指标名在内存中缓存底层 OTel `Counter` / `Histogram` Instrument，避免热路径重复 `createCounter` / `createHistogram` |
| `SpanStatusCode` | 错误状态码 | 可选传入，默认使用规范值 `ERROR = 2` |

### 2. 一行打通 `@sunx/logger`：彻底消除「日志与追踪分裂」

在很多微服务里，最头疼的排障体验是：**监控链路里能看到 `traceId`，但日志系统里查出来的却是另一套 `traceId`**（Trace Split）。

使用 `createOtelLogContextProvider(trace)` 只需一行配置，就能把当前活跃的 OTel Span 自动注入 `@sunx/logger` 的每一条结构化日志（内部会自动过滤全零无效的 `traceId`/`spanId` 并隔离异常）：

```ts
import {
  context,
  metrics,
  propagation,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { HttpFactory } from "@sunx/http";
import {
  ConsoleTransport,
  createStructuredLogger,
  jsonFormat,
} from "@sunx/logger";
import { httpLogging } from "@sunx/logger/http";
import { httpTelemetry } from "@sunx/observability/http";
import {
  createOtelLogContextProvider,
  createOtelTelemetry,
} from "@sunx/observability/otel";

// 1. 创建 OpenTelemetry 适配器（假设进程入口已初始化 NodeSDK / OTLP Exporter）
export const otelTelemetry = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  meter: metrics.getMeter("orders-api"),
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// 2. 一行关联 @sunx/logger：所有日志自动带上当前活跃 Span 的 traceId 与 spanId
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

`httpTelemetry` 会先从入站请求头提取上游 `traceparent`，创建当前服务的 Server Span，并调用 `withSpan()` 把它激活到异步上下文中。紧跟其后的 `httpLogging`（以及路由处理器里调用的所有 `logger.info()` / `logger.error()`）就会通过 `createOtelLogContextProvider(trace)` 读到完全相同的 `traceId` 和 `spanId`；当服务再通过 `injectContext(headers)` 调用下游服务 B 时，下游服务 B 的 `httpTelemetry` 会继续承接同一条 `traceId`，整条分布式链路与日志浑然一体。

:::

---

## 三、多后端组合与 DI 共享（`composeTelemetry` + `ObservabilityModule`）

在生产环境中，非常常见的最佳实践是：
- **追踪（Traces）** 发送到 OpenTelemetry Collector（再路由至 Tempo / Jaeger / Datadog）；
- **指标（Metrics）** 同时暴露给本地 Prometheus `/metrics` 抓取（低延迟、抗 Collector 抖动）并上报给 OpenTelemetry Meter。

`@sunx/observability` 根入口内置了故障隔离组合器 `composeTelemetry(...sinks)` 以及 DI 模块 `ObservabilityModule`（导出 `TELEMETRY` 令牌），一行即可组合多个后端并在容器内共享：

```ts
import {
  composeTelemetry,
  createOtelTelemetry,
  createPrometheusTelemetry,
  ObservabilityModule,
} from "@sunx/observability";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api" },
  maxSeries: 5_000,
});

const otel = createOtelTelemetry({
  tracer: trace.getTracer("orders-api"),
  meter: metrics.getMeter("orders-api"), // 若指标只走 Prometheus，直接省略 meter 即可
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// Traces -> OTel；Metrics -> 同时写入 Prometheus (/metrics) 与 OTel Meter，各 sink 独立隔离故障
export const telemetry = composeTelemetry(otel, prometheus);

// 可选：通过 ObservabilityModule.forRoot(telemetry) 注册到容器，使用 TELEMETRY 令牌注入
const obsModule = ObservabilityModule.forRoot(telemetry);
```

---

## 四、自定义 `Telemetry` 适配器实战

无论是对接 DogStatsD / 自研指标网关、本地开发打印终端指标，还是在自动化测试中断言指标口径，都只需要按需实现 `Telemetry` 的几个方法。下面给出两个可直接拷贝使用的完整示例。

### Demo 1：自定义 StatsD / DogStatsD 指标适配器（零依赖）

下面的适配器将 `counter` 和 `histogram` 格式化为标准 DogStatsD 行协议（支持 `#key:value` 标签），你可以把 `send` 回调接到 Bun UDP Socket、HTTP 批量上报器或本地控制台：

```ts
import {
  safeTelemetry,
  type Telemetry,
  type TelemetryAttributes,
} from "@sunx/observability";

export interface StatsdTelemetryOptions {
  /** 指标前缀，例如 "orders_api"。 */
  readonly prefix?: string;
  /** 附加到每条指标的静态标签。 */
  readonly defaultTags?: TelemetryAttributes;
  /** 底层发送函数（如 UDP socket 发送、缓冲队列或控制台输出）。 */
  readonly send: (line: string) => void;
}

function formatTags(
  defaults: TelemetryAttributes | undefined,
  attributes: TelemetryAttributes | undefined,
): string {
  const merged: Record<string, string | number | boolean> = {};
  for (const source of [defaults, attributes]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  const pairs = Object.entries(merged)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${String(v).replace(/[,|\n]/g, "_")}`);
  return pairs.length > 0 ? `|#${pairs.join(",")}` : "";
}

export function createStatsdTelemetry(options: StatsdTelemetryOptions): Telemetry {
  const prefix = options.prefix ? `${options.prefix}.` : "";

  return {
    counter(name, value = 1, attributes) {
      if (!Number.isFinite(value) || value < 0) return;
      const tags = formatTags(options.defaultTags, attributes);
      safeTelemetry(() => options.send(`${prefix}${name}:${value}|c${tags}`));
    },
    histogram(name, value, attributes) {
      if (!Number.isFinite(value)) return;
      const tags = formatTags(options.defaultTags, attributes);
      safeTelemetry(() => options.send(`${prefix}${name}:${value}|h${tags}`));
    },
  };
}

// 示例：本地开发直接输出到控制台（生产可替换为 UDP / 批量上报发送器）
const statsd = createStatsdTelemetry({
  prefix: "orders_api",
  defaultTags: { env: "dev" },
  send: (line) => console.log(`[statsd] ${line}`),
});

statsd.counter?.("http.server.requests", 1, { "http.route": "/orders/:id" });
// 输出：[statsd] orders_api.http.server.requests:1|c|#env:dev,http.route:/orders/:id
```

### Demo 2：零依赖内存测试适配器（`createInMemoryTelemetry`）

在写单元测试或 CI 回归测试时，你可能想断言：「4xx 不会递增 `http.server.errors`」、「某个接口没有把用户 ID 写进标签」、「所有开启的 Span 都正常调用了 `end()`」。用下面这个测试适配器，无需启动 Prometheus 或 OTel Collector 就能做精确断言：

```ts
import type {
  Telemetry,
  TelemetryAttributes,
  TelemetrySpan,
  TelemetryStartSpanOptions,
} from "@sunx/observability";

export interface RecordedMetric {
  readonly name: string;
  readonly value: number;
  readonly attributes?: TelemetryAttributes;
}

export interface RecordedSpan {
  readonly name: string;
  readonly kind?: string;
  attributes: TelemetryAttributes;
  error?: unknown;
  ended: boolean;
}

export function createInMemoryTelemetry() {
  const counters: RecordedMetric[] = [];
  const histograms: RecordedMetric[] = [];
  const spans: RecordedSpan[] = [];

  const telemetry: Telemetry = {
    startSpan(
      name: string,
      attributes?: TelemetryAttributes,
      options?: TelemetryStartSpanOptions,
    ): TelemetrySpan {
      const record: RecordedSpan = {
        name,
        kind: options?.kind,
        attributes: { ...attributes },
        ended: false,
      };
      spans.push(record);
      return {
        setAttributes(attrs) {
          record.attributes = { ...record.attributes, ...attrs };
        },
        recordError(err) {
          record.error = err;
        },
        end(attrs) {
          if (attrs) {
            record.attributes = { ...record.attributes, ...attrs };
          }
          record.ended = true;
        },
      };
    },
    counter(name, value = 1, attributes) {
      counters.push({ name, value, attributes });
    },
    histogram(name, value, attributes) {
      histograms.push({ name, value, attributes });
    },
  };

  return {
    telemetry,
    counters,
    histograms,
    spans,
    /** 按指标名与可选标签子集汇总计数器总值，便于测试断言。 */
    countOf(
      name: string,
      match?: Partial<Record<string, string | number | boolean>>,
    ): number {
      return counters
        .filter((item) => {
          if (item.name !== name) return false;
          if (!match) return true;
          return Object.entries(match).every(
            ([k, v]) => item.attributes?.[k] === v,
          );
        })
        .reduce((sum, item) => sum + item.value, 0);
    },
    reset() {
      counters.length = 0;
      histograms.length = 0;
      spans.length = 0;
    },
  };
}
```

配合 `bun test` 使用：

```ts
import { expect, test } from "bun:test";
import { cacheTelemetry } from "@sunx/observability/cache";
import { createInMemoryTelemetry } from "./in-memory-telemetry.ts";

test("cache hit records counter and duration without leaking business key", () => {
  const mem = createInMemoryTelemetry();
  const observer = cacheTelemetry(mem.telemetry, { namespace: "orders" });

  observer.onOperation?.({
    operation: "get",
    outcome: "hit",
    durationMs: 1.4,
  });

  expect(
    mem.countOf("cache.operations", {
      "cache.namespace": "orders",
      "cache.operation": "get",
      "cache.outcome": "hit",
    }),
  ).toBe(1);
  expect(mem.countOf("cache.errors")).toBe(0);
  expect(mem.histograms).toHaveLength(1);
});
```

:::tip 编写自定义 `Telemetry` 适配器的 3 条实践原则

1. **按需实现即可**：只实现你需要的子集（例如仅 `counter` / `histogram`），未实现的可选方法留 `undefined`，所有桥接器都会安全跳过。
2. **用 `safeTelemetry()` 兜底外部 SDK**：如果自定义适配器内部调用了网络发送或第三方客户端，建议用 `safeTelemetry()` 包裹，避免异常回传或产生 `unhandledRejection`。
3. **过滤非法数值与高基数标签**：忽略 `NaN`、`Infinity` 或负数计数，避免破坏监控后端；始终检查传入标签，切勿把用户 ID、原始路径或邮箱写入指标维度。

:::

---

## 延伸阅读

- 返回 [核心概念与 6 大子系统桥接](./)
- [结构化日志（`@sunx/logger`）](/ops/logger) — 查看 `AsyncLocalStorage` 与 W3C `traceparent` 跨 HTTP / Queue / Email 全链路日志追踪。
- [完整生产服务实战蓝图](/ops/production-blueprint) — 查看 Prometheus、OpenTelemetry、日志、幂等与弹性保护协同落地的完整服务示例。
