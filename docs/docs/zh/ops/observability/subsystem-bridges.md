---
title: 子系统桥接
---

# 子系统桥接

`@sunxjs/observability` 为 Sunx 生态的 **11 大子系统** 提供了开箱即用的观测桥接器。所有桥接器均强制遵循**低基数**、**零 PII 隐私泄露**与**旁路故障隔离（`safeTelemetry`）**三条红线。

## 安装

所有桥接器均随主包按子路径导出，只需安装一次 `@sunxjs/observability`：

```bash
bun add @sunxjs/core @sunxjs/observability
```

## 全局指标速查表

| 子系统 | 接入函数 | 上报的指标 | 核心低基数标签 |
|---|---|---|---|
| **HTTP** | `httpTelemetry(telemetry, opts?)` | `http.server.requests`、`http.server.errors`、`http.server.duration`（ms）+ Server Span | `http.request.method`、`http.route`、`http.response.status_code`、`http.response.outcome` |
| **RPC** | `rpcTelemetry(telemetry, opts?)` | `rpc.server.calls`、`rpc.server.errors`、`rpc.server.duration`（ms）、`rpc.server.stream.chunks` | `rpc.system`、`rpc.method`、`rpc.kind`、`rpc.outcome`、`rpc.status_code`、`error.type` |
| **SQL** | `sqlTelemetry(telemetry, opts?)`（`@sunxjs/observability/sql`） | `sql.operations`、`sql.errors`、`sql.operation.duration`（ms）+ Span | `sql.adapter`、`sql.operation`、`sql.outcome`、`sql.command`、`sql.connection`、`error.type` |
| **Auth** | `authTelemetry(telemetry, opts?)`（`@sunxjs/observability/auth`） | `auth.operations`、`auth.denied`、`auth.errors`、`auth.operation.duration`（ms） | `auth.realm`、`auth.operation`、`auth.outcome`、`auth.reason`、`error.type` |
| **Cache** | `cacheTelemetry(telemetry, opts?)` | `cache.operations`、`cache.errors`、`cache.operation.duration`（ms） | `cache.operation`、`cache.outcome`、`cache.namespace`、`error.type` |
| **Storage** | `storageTelemetry(telemetry, opts?)` | `storage.operations`、`storage.errors`、`storage.operation.duration`（ms）、`storage.operation.bytes`（bytes） | `storage.operation`、`storage.driver`、`storage.outcome`、`storage.disk`、`error.type` |
| **Queue** | `queueTelemetry(...)` / `queueEventsTelemetry(...)` | `queue.jobs`、`queue.errors`、`queue.job.duration`（ms）、`queue.job.delay`（ms）、`queue.worker.lifecycle` | `queue.name`、`queue.job`、`queue.outcome`、`queue.driver`、`queue.worker.action`、`error.type` |
| **Schedule** | `scheduleTelemetry(app.events, telemetry)` | `schedule.runs`、`schedule.run.duration`（ms）、`scheduler.lifecycle` | `schedule.id`、`schedule.outcome`、`schedule.skip.reason`、`scheduler.action` |
| **Email** | `emailTelemetry(telemetry, opts?)` | `email.operations`、`email.errors`、`email.duration`（ms）、`email.recipients` | `email.operation`、`email.outcome`、`email.transport`、`email.template`、`error.type` |
| **Idempotency** | `idempotencyTelemetry(telemetry, opts?)`（`@sunxjs/observability/idempotency`） | `idempotency.operations`、`idempotency.errors`、`idempotency.operation.duration`（ms） | `idempotency.operation`、`idempotency.store`、`idempotency.replayed`、`error.type` |
| **Resilience** | `resilienceTelemetry(telemetry, opts?)`（`@sunxjs/observability/resilience`） | `resilience.operations`、`resilience.failures`、`resilience.rejections`、`resilience.operation.duration`（ms）、`resilience.circuit.state`、`resilience.bulkhead.active`、`resilience.bulkhead.queued` | `resilience.policy`、`resilience.kind`、`error.type` |

---

## 一、HTTP 桥接（`@sunxjs/observability/http`）

将 `httpTelemetry()` 挂载在全局中间件链**最外层**，以覆盖后续中间件、路由处理器、`ErrorFilter` 与未匹配 404：

```ts
import { HttpFactory } from "@sunxjs/http";
import { httpTelemetry } from "@sunxjs/observability/http";

const app = await HttpFactory.create(AppModule);

app.use(
  httpTelemetry(telemetry, {
    // 自定义服务端 Span 名称，默认 "http.server.request"
    spanName: "http.server.request",
    // 跳过探针与 Prometheus 抓取端点，避免污染业务指标
    ignore: (ctx) =>
      ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
  }),
);
```

核心语义保障：

- **低基数路由模板**：`http.route` 始终记录匹配后的路由模板（如 `"/orders/:id"`），未匹配路由统一归为 `"<unmatched>"`，绝不记录真实 URL。
- **W3C 追踪传播**：若适配器实现 `extractContext`，自动解析入站 `traceparent` / `tracestate` / `baggage`，以 `{ parentContext, kind: "server" }` 开启服务端 Span 并通过 `withSpan()` 激活异步作用域。
- **被动取消防泄漏**：优先订阅 `ctx.onAbort()`，正常热路径零 `AbortController` 分配；超时（`outcome="timeout"`）或客户端断开（`outcome="aborted"`）保证 Span 最多结算一次。
- **数学一致的错误率口径**：**4xx** 记为 `outcome="client_error"` 且**不**递增 `http.server.errors`；仅 **5xx**（`server_error`）、非 `HttpError` 未知异常（`error`）和 `timeout` 才递增 `http.server.errors`。

---

## 二、RPC 桥接（`@sunxjs/observability/rpc`）

实现 `@sunxjs/rpc` 的 `RpcObserver` 契约，同时覆盖原生 TypeScript RPC 与 `@sunxjs/rpc/connect`（Connect / gRPC-Web）：

```ts
import { RpcModule } from "@sunxjs/rpc";
import { rpcTelemetry } from "@sunxjs/observability/rpc";

const rpcModule = RpcModule.forRoot({
  router: appRouter,
  observer: rpcTelemetry(telemetry, {
    // 可选覆盖协议标识（默认自动取 observation.protocol，如 "sunx-rpc" / "connect" / "grpc-web"）
    system: "sunx-rpc",
    // 附加静态低基数标签；内置 rpc.* 与 error.type 优先级更高
    attributes: { "service.layer": "rpc" },
  }),
});
```

- **指标**：`rpc.server.calls`（Counter）、`rpc.server.errors`（Counter，仅 `outcome === "error"` 递增）、`rpc.server.duration`（Histogram，ms）、`rpc.server.stream.chunks`（Counter，流式下发消息条数）。
- **低基数保证**：仅记录 `rpc.system`、`rpc.method`（过程名）、`rpc.kind`（`query` / `mutation` / `stream`）、`rpc.outcome`、`rpc.status_code` 与 `error.type`，绝不记录业务入参或响应体。

---

## 三、Cache 桥接（`@sunxjs/observability/cache`）

实现 `@sunxjs/cache` 的 `CacheObserver` 契约，直接传入 `CacheModule.forRoot()` 或 `createCache()`：

```ts
import { CacheModule } from "@sunxjs/cache";
import { cacheTelemetry } from "@sunxjs/observability/cache";

const cacheModule = CacheModule.forRoot({
  namespace: "orders",
  observer: cacheTelemetry(telemetry, {
    namespace: "orders",                  // 写入 cache.namespace（空字符串自动忽略）
    attributes: { "cache.tier": "l1+l2" }, // 附加静态低基数标签，不会覆盖内置 cache.*
  }),
});
```

- **指标**：`cache.operations`、`cache.errors`、`cache.operation.duration`（ms）。
- **属性**：`cache.operation`、`cache.outcome`（`hit` / `miss` / `success` / `error`）、`cache.namespace`、`error.type`（失败时附加异常类名，如 `CacheStoreError`）。绝不记录业务缓存 Key。

---

## 四、Storage 桥接（`@sunxjs/observability/storage`）

实现 `@sunxjs/storage` 的 `StorageObserver` 契约，同时支持单磁盘与多磁盘配置：

```ts
import { LocalStorageDriver, StorageModule } from "@sunxjs/storage";
import { storageTelemetry } from "@sunxjs/observability/storage";

const storageModule = StorageModule.forRoot({
  default: "receipts",
  disks: {
    receipts: {
      driver: new LocalStorageDriver({ root: "./data/receipts" }),
      observer: storageTelemetry(telemetry, {
        disk: "receipts",
        attributes: { "storage.region": "cn-east" },
      }),
    },
  },
});
```

- **指标**：`storage.operations`、`storage.errors`、`storage.operation.duration`（ms）、`storage.operation.bytes`（bytes，仅在包含非负有限字节数时记录）。
- **属性**：`storage.operation`、`storage.driver`、`storage.outcome`（`success` / `miss` / `error`）、`storage.disk`、`error.type`。绝不记录对象 Key。

---

## 五、Queue 桥接（`@sunxjs/observability/queue`）

提供两种互补接入方式：

- `queueTelemetry(telemetry, opts?)`：实现 `QueueObserver`，传给 `QueueModule.forRoot({ observers: [...] })`，可提取原始异常类名 `error.type`（如 `QueueTimeoutError`）。
- `queueEventsTelemetry(app.events, telemetry, opts?)`：订阅 `EventBus` 全部 9 类 `QUEUE_EVENTS`，额外覆盖 Worker 启停生命周期 `queue.worker.lifecycle`，返回幂等 `uninstall()` 函数。

```ts
import { MemoryQueueDriver, QueueModule } from "@sunxjs/queue";
import { queueEventsTelemetry, queueTelemetry } from "@sunxjs/observability/queue";

// 方式一（推荐）：QueueObserver 接入，自动提取 error.type
const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [
    queueTelemetry(telemetry, {
      driver: "memory",
      attributes: { "queue.cluster": "primary" },
    }),
  ],
});

// 方式二：EventBus 全事件订阅（含 Worker 启停）
const uninstallQueueMetrics = queueEventsTelemetry(app.events, telemetry, {
  driver: "memory",
});
```

:::warning 切勿对同一个 `Telemetry` 实例同时挂载两者

请不要把 `queueTelemetry()` 和 `queueEventsTelemetry()` 同时绑定到同一个 `Telemetry` 后端，否则每条任务都会被重复计数两次！关心任务异常类型 `error.type` 时优先选 `queueTelemetry()`；需要通过 `EventBus` 统一旁路采集（含 Worker 启停）时仅使用 `queueEventsTelemetry()`。

:::

- **指标口径细节**：`queue.errors` 仅在 `failed` / `deadLettered` / `timedOut` 时递增（`retrying` 不算终态错误）；`queue.job.delay` 对 `enqueued` 仅记录 `delay > 0` 的延迟任务，防止大量即时入队的 `0ms` 稀释延迟分布；绝不记录 `jobId` 或任务负载。

---

## 六、Schedule 桥接（`@sunxjs/observability/schedule`）

通过 Core `EventBus` 订阅 `@sunxjs/schedule` 发布的运行与生命周期事件，返回严格幂等的 `uninstall()` 卸载函数：

```ts
import { scheduleTelemetry } from "@sunxjs/observability/schedule";

const uninstallScheduleMetrics = scheduleTelemetry(app.events, telemetry);
```

- **指标**：`schedule.runs`、`schedule.run.duration`（ms，`ScheduleTimedOut` 缺失 `duration` 时回退到 `timeout`）、`scheduler.lifecycle`。
- **属性**：`schedule.id`（缺失降级为 `"<unknown>"`）、`schedule.outcome`（`succeeded` / `failed` / `timedOut` / `skipped`）、`schedule.skip.reason`、`scheduler.action`（`started` / `stopping` / `stopped`）。

---

## 七、Email 桥接（`@sunxjs/observability/email`）

实现 `@sunxjs/email` 的 `EmailObserver` 契约，并可配合 `onBeforeSend` 向出站邮件头注入 W3C `traceparent`：

```ts
import { EmailModule, MemoryEmailTransport } from "@sunxjs/email";
import { emailTelemetry } from "@sunxjs/observability/email";

const emailModule = EmailModule.forRoot({
  from: "no-reply@acme.dev",
  transport: new MemoryEmailTransport(),
  // 将当前活跃追踪上下文注入外发邮件头
  onBeforeSend: ({ headers }) => telemetry.injectContext?.(headers),
  observer: emailTelemetry(telemetry, {
    transport: "resend",
    template: "transactional", // 默认模板名；单次观测带 template 时以观测值为准
    attributes: { service: "orders" },
  }),
});
```

- **指标**：`email.operations`（`send` / `sendBatch` / `verify` / `close`）、`email.errors`、`email.duration`（ms）、`email.recipients`（按正有限 `recipientCount` 累计）。
- **零隐私保证**：绝不写入收件人/发件人邮箱地址、主题或邮件正文。

---

## 八、SQL 桥接（`@sunxjs/observability/sql`）

```ts
import { sqlTelemetry } from "@sunxjs/observability/sql";

const observer = sqlTelemetry(telemetry, {
  spanNamePrefix: "sql",
  attributes: { service: "orders" },
});
```

- **指标**：`sql.operations`、`sql.errors`、`sql.operation.duration`（ms）。
- **低基数与安全**：绝不将 SQL 语句或绑定参数放入指标标签；脱敏后的 `statement` 仅写入追踪 Span 属性 `db.statement`。

---

## 九、Auth 桥接（`@sunxjs/observability/auth`）

```ts
import { authTelemetry } from "@sunxjs/observability/auth";

const observer = authTelemetry(telemetry, {
  attributes: { service: "orders" },
});
```

- **指标**：`auth.operations`、`auth.denied`、`auth.errors`、`auth.operation.duration`（ms）。
- **零隐私保证**：绝不记录 `sessionId`、`subjectId`、`subject` 或令牌明文。

---

## 十、Idempotency 桥接（`@sunxjs/observability/idempotency`）

```ts
import { idempotencyTelemetry } from "@sunxjs/observability/idempotency";

const observer = idempotencyTelemetry(telemetry, {
  attributes: { service: "orders" },
});
```

- **指标**：`idempotency.operations`、`idempotency.errors`、`idempotency.operation.duration`（ms），并按低基数 `idempotency.replayed` 区分重放命中。
- **低基数保证**：绝不将幂等键 `key` 写入指标标签。

---

## 十一、Resilience 桥接（`@sunxjs/observability/resilience`）

```ts
import { resilienceTelemetry } from "@sunxjs/observability/resilience";

const observer = resilienceTelemetry(telemetry, {
  attributes: { service: "orders" },
});
```

- **Counter / Histogram**：`resilience.operations`、`resilience.failures`、`resilience.rejections`、`resilience.operation.duration`（ms）。
- **Gauge（当后端实现 `gauge()` 时自动上报）**：`resilience.circuit.state`（`0=closed`、`1=half-open`、`2=open`、`3=isolated`）、`resilience.bulkhead.active`、`resilience.bulkhead.queued`。

---

## 下一步

- [Prometheus 指标](./prometheus) —— 将上述 11 大子系统的指标通过零依赖 `/metrics` 接口暴露给 Prometheus / Grafana。
- [OpenTelemetry 适配](./opentelemetry) —— 接入分布式追踪与 `@sunxjs/logger` 零分裂关联。
- [自定义观测后端](./custom-backend) —— 编写 StatsD 或单测内存适配器。
