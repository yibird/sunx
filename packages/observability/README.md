# @sunxjs/observability

可选的 Metrics / Tracing 桥接与零依赖后端适配器，零第三方运行时依赖。它定义了最小的 `Telemetry` 契约，将 HTTP、Cache、Schedule、Storage、Queue、Email 的运行时信号转换为 Span 与指标，并提供开箱即用的零依赖 OpenTelemetry 适配层与 Prometheus 0.0.4 内存注册表；不修改 `@sunxjs/core`，也不强绑定第三方 SDK 版本。

## 安装与按需子路径导入

可以从根入口一次性导入全部子系统桥接，也可以通过子路径按需导入（OpenTelemetry 与 Prometheus 适配器通过专用子路径导出）：

```ts
// 根入口（核心契约 + 子系统桥接）
import {
  cacheTelemetry,
  emailTelemetry,
  httpTelemetry,
  queueEventsTelemetry,
  queueTelemetry,
  safeTelemetry,
  scheduleTelemetry,
  storageTelemetry,
  type CacheTelemetryOptions,
  type EmailTelemetryOptions,
  type HttpTelemetryOptions,
  type QueueTelemetryOptions,
  type StorageTelemetryOptions,
  type Telemetry,
  type TelemetryStartSpanOptions,
} from "@sunxjs/observability";

// 子路径按需导入
import { httpTelemetry } from "@sunxjs/observability/http";
import { cacheTelemetry } from "@sunxjs/observability/cache";
import { scheduleTelemetry } from "@sunxjs/observability/schedule";
import { storageTelemetry } from "@sunxjs/observability/storage";
import { queueTelemetry, queueEventsTelemetry } from "@sunxjs/observability/queue";
import { emailTelemetry } from "@sunxjs/observability/email";
import { createOtelTelemetry, createOtelLogContextProvider } from "@sunxjs/observability/otel";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";
```

## Telemetry 契约

```ts
type TelemetrySpanKind = "server" | "client" | "producer" | "consumer" | "internal";

interface TelemetryStartSpanOptions {
  readonly parentContext?: unknown;
  readonly kind?: TelemetrySpanKind;
}

interface Telemetry {
  startSpan?(
    name: string,
    attributes?: TelemetryAttributes,
    options?: TelemetryStartSpanOptions,
  ): TelemetrySpan | undefined;
  withSpan?<T>(span: TelemetrySpan, run: () => T): T;
  readonly extractContext?: (headers: Headers) => unknown;
  readonly injectContext?: (carrier: Headers | Record<string, string>) => void;
  counter?(name: string, value?: number, attributes?: TelemetryAttributes): void;
  histogram?(name: string, value: number, attributes?: TelemetryAttributes): void;
}

interface TelemetrySpan {
  setAttributes?(attributes: TelemetryAttributes): void;
  recordError?(error: unknown): void;
  end(attributes?: TelemetryAttributes): void;
}
```

- 所有方法可选：可以只接 Span、只接指标，或两者结合。
- 属性值仅支持 `string | number | boolean | undefined`；不要把业务 Key、原始 URL 或用户隐私数据作为属性。
- 桥接层通过 `safeTelemetry()` 同时隔离同步异常与异步 Promise rejection，观测失败不会改变请求、缓存、调度、存储、队列或邮件结果，也不会产生 `unhandledRejection`。
- `safeTelemetry()` 公开导出，便于自定义适配器或业务侧扩展桥接器复用同一套异常隔离逻辑。

## HTTP

```ts
import { HttpFactory } from "@sunxjs/http";
import { httpTelemetry } from "@sunxjs/observability/http";

const app = await HttpFactory.create(AppModule);
// 放在全局中间件最前面以覆盖后续中间件、路由处理器、ErrorFilter 与未匹配 404
app.use(
  httpTelemetry(telemetry, {
    spanName: "http.server.request",
    ignore: (ctx) => ctx.route?.path === "/health" || ctx.route?.path === "/metrics",
  }),
);
```

- **分布式追踪传播**：当适配器实现 `extractContext` 时，自动从 `ctx.headers` 提取上游 W3C `traceparent` / `tracestate` / `baggage` 上下文，并以 `{ parentContext, kind: "server" }` 开启服务端 Span，跨服务调用无缝保持同一条 `traceId`。
- **Span**：默认 `http.server.request`，属性遵循常见语义约定：`http.request.method`、`http.route`（未匹配时为 `<unmatched>`）、`http.response.status_code`、`http.response.outcome`。无论成功还是失败，都会在 `span.end(attributes)` 前先调用 `span.setAttributes?.(attributes)`。
- **指标**：`http.server.requests`、`http.server.errors`、`http.server.duration`（毫秒，非负钳制）。
- **错误率口径一致**：所有结算请求（包括抛错与中止）都会递增 `http.server.requests`，确保 `errors / requests` 数学上始终有效。
- **状态与异常语义识别**：
  - 4xx 响应（含 `ErrorFilter` 映射的 422、未匹配 404）或抛出 4xx `HttpError`：记录 `http.response.status_code` 与 `outcome="client_error"`，**不**递增 `http.server.errors`；
  - 5xx 响应或抛出 5xx `HttpError`：记录 `http.response.status_code`、`outcome="server_error"`，并递增 `http.server.errors`；
  - 抛出非 `HttpError` 异常：记录 `outcome="error"`、`recordError`，并递增 `http.server.errors`。
- **零热路径分配的防泄漏保护**：优先通过 `@sunxjs/http` 被动式 `ctx.onAbort` 订阅超时（`HttpError(408/504)` / `TimeoutError` → `outcome="timeout"`）与客户端断开（`outcome="aborted"`），快路径绝不提前实例化 `AbortController`；缺少 `onAbort` 的精简 Mock 上下文自动回退监听 `ctx.signal`，并在 `finally` 中清理订阅。
- **过滤探针**：通过 `options.ignore` 跳过 `/health`、`/metrics` 等无需采样的路由；过滤函数异常也会被安全隔离。

## Cache

```ts
import { CacheModule } from "@sunxjs/cache";
import { cacheTelemetry } from "@sunxjs/observability/cache";

const cache = CacheModule.forRoot({
  namespace: "users",
  observer: cacheTelemetry(telemetry, {
    namespace: "users",
    attributes: { "cache.tier": "l1+l2" },
  }),
});
```

- **指标**：`cache.operations`、`cache.errors`、`cache.operation.duration`（毫秒）。
- **属性**：`cache.operation`、`cache.outcome`（`hit` / `miss` / `success` / `error`），按需附加 `cache.namespace`、静态 `attributes` 与失败时的 `error.type`（如 `CacheStoreError`）。
- 绝不记录业务 Key。

## Schedule

```ts
import { scheduleTelemetry } from "@sunxjs/observability/schedule";

const uninstall = scheduleTelemetry(app.events, telemetry);
// 应用关闭时 EventBus 会清空订阅；也可以主动调用幂等的 uninstall()。
```

- **指标**：`schedule.runs`、`schedule.run.duration`（毫秒）、`scheduler.lifecycle`。
- **属性**：`schedule.id`、`schedule.outcome`（`succeeded` / `failed` / `timedOut` / `skipped`）、`schedule.skip.reason`、`scheduler.action`（`started` / `stopping` / `stopped`）。
- `ScheduleTimedOut` 优先使用 `durationMs`，缺失时自动回退到 `timeout`。

## Storage

```ts
import { MemoryStorageDriver, StorageModule } from "@sunxjs/storage";
import { storageTelemetry } from "@sunxjs/observability/storage";

const storage = StorageModule.forRoot({
  default: "avatars",
  disks: {
    avatars: {
      driver: new MemoryStorageDriver(),
      observer: storageTelemetry(telemetry, {
        disk: "avatars",
        attributes: { "storage.region": "cn-east" },
      }),
    },
  },
});
```

- **指标**：`storage.operations`、`storage.errors`、`storage.operation.duration`（毫秒）、`storage.operation.bytes`（字节）。
- **属性**：`storage.operation`、`storage.driver`、`storage.outcome`（`success` / `miss` / `error`），按需附加 `storage.disk`、静态 `attributes` 与失败时的 `error.type`（如 `StorageNotFoundError`）。
- 绝不记录原始对象 Key。

## Queue

```ts
import { MemoryQueueDriver, QueueModule } from "@sunxjs/queue";
import { queueEventsTelemetry, queueTelemetry } from "@sunxjs/observability/queue";

// 方式一（推荐）：通过 QueueObserver 接入，自动捕获 error.type（如 QueueTimeoutError）
const queue = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [
    queueTelemetry(telemetry, {
      driver: "memory",
      attributes: { "queue.cluster": "primary" },
    }),
  ],
});

// 方式二：订阅 Core EventBus 上的全部 9 类队列事件（同时覆盖 Worker 启停生命周期）
const uninstall = queueEventsTelemetry(app.events, telemetry, {
  attributes: { "queue.cluster": "primary" },
});
```

- **指标**：`queue.jobs`、`queue.errors`、`queue.job.duration`（毫秒）、`queue.job.delay`（毫秒）、`queue.worker.lifecycle`。
- **低基数保证**：仅记录 `queue.name`、`queue.job`、`queue.outcome`（及可选 `queue.driver`、`error.type`），绝不记录 `jobId` 或任务负载。

## Email

```ts
import { createMailer, MemoryEmailTransport } from "@sunxjs/email";
import { emailTelemetry } from "@sunxjs/observability/email";

const mailer = createMailer({
  transport: new MemoryEmailTransport(),
  from: "no-reply@example.com",
  // 可选：向出站邮件头注入 W3C traceparent，关联发送链路
  onBeforeSend: ({ headers }) => telemetry.injectContext?.(headers),
  observer: emailTelemetry(telemetry, {
    attributes: { service: "notifications" },
  }),
});
```

- **指标**：
  - `email.operations`（Counter）：覆盖 `send` / `sendBatch` / `verify` / `close`；
  - `email.errors`（Counter）：操作失败时递增；
  - `email.duration`（Histogram，毫秒）：记录非负有限耗时；
  - `email.recipients`（Counter）：按 `recipientCount` 累计收件人总数（仅正有限数）。
- **属性**：`email.operation`、`email.outcome`，按需附加 `email.transport`、`email.template`、`error.type`（如 `EmailTransportError`）及低基数自定义 `attributes`。
- **隐私保护**：绝不将收件人/发件人邮箱地址、主题或邮件正文写入任何指标标签。

## OpenTelemetry 适配器（`@sunxjs/observability/otel`）

无需手写样板代码，直接将你的 `@opentelemetry/api` 实例注入零依赖适配器即可启用完整分布式追踪、指标缓存与日志关联：

```ts
import { context, metrics, propagation, SpanStatusCode, trace } from "@opentelemetry/api";
import { createStructuredLogger } from "@sunxjs/logger";
import {
  createOtelLogContextProvider,
  createOtelTelemetry,
} from "@sunxjs/observability/otel";

const telemetry = createOtelTelemetry({
  tracer: trace.getTracer("order-service"),
  meter: metrics.getMeter("order-service"),
  context,
  trace,
  propagation,
  SpanStatusCode,
});

// 1 行接入 @sunxjs/logger，自动为每条日志注入当前活跃 Span 的 traceId 与 spanId
const logger = createStructuredLogger({
  contextProviders: [createOtelLogContextProvider(trace)],
});

// 出站调用下游服务时注入 W3C traceparent / baggage
const headers = new Headers();
telemetry.injectContext?.(headers);
await fetch("http://inventory-service/reserve", { headers });
```

## Prometheus 适配器（`@sunxjs/observability/prometheus`）

开箱即用的零依赖 Prometheus text exposition 0.0.4 内存注册表，支持确定性排序输出、标签转义、按指标自定义分桶与 `maxSeries` 防基数爆炸保护：

```ts
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";
import { httpTelemetry } from "@sunxjs/observability/http";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { env: "prod" },
  histogramBuckets: {
    "storage.operation.bytes": [1024, 16384, 262144, 1048576],
  },
  maxSeries: 5000,
});

// 挂载到任意 GET /metrics 路由，自动返回 Content-Type: text/plain; version=0.0.4; charset=utf-8
const metricsHandler = prometheus.createHandler();

app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) => ctx.route?.path === "/metrics",
  }),
);
```

## 设计边界

- 零第三方运行时依赖：不内置 OpenTelemetry SDK、OTLP Exporter、采样策略、Pushgateway 或后台批量上报管线；这些属于具体观测 SDK 与运维基础设施的职责。
- 不把 `@opentelemetry/api` 类型强绑定到公共 API，通过结构化接口兼容任意 v1.x 版本。
- 不在核心包中引入指标代码；未安装 `@sunxjs/observability` 时框架行为完全不变。
- 详细兼容性契约参见 [COMPATIBILITY.md](./COMPATIBILITY.md)。

## 命令

```sh
bun --cwd packages/observability test
bun --cwd packages/observability test:coverage
bun --cwd packages/observability typecheck
```
