---
title: 核心概念与 6 大子系统桥接
---

# 核心概念与 6 大子系统桥接

`@sunx/observability` 为 Sunx 全家桶提供**零第三方运行时依赖**的可观测性基础设施：一套极简的 `Telemetry` 契约、6 大子系统开箱即用的观测桥接器，以及内置的 **Prometheus 0.0.4 内存导出器** 与 **OpenTelemetry 适配器**。

它的设计原则非常克制：

- **零核心污染**：不向 `@sunx/core` 注入任何指标或追踪代码；不使用 `@sunx/observability` 时，框架运行时零额外开销。
- **零 SDK 强绑定**：业务代码只面向 `Telemetry` 接口，不锁定特定版本的 Prometheus 或 OpenTelemetry SDK。
- **零隐私与防爆设计**：所有内置桥接默认遵守低基数与零 PII 约定，并通过旁路异常隔离保证监控故障绝不影响主业务。

---

## 一、给新手的可观测性基础概念

如果你刚开始接触后端监控与分布式追踪，只需要先掌握下面 **4 个核心概念** 和 **1 条避坑铁律**，就能看懂生产环境 90% 的监控面板与告警。

### 1. 四大核心原语：Counter、Histogram、Gauge 与 Span

| 概念 | 生活类比 | 数值变化规律 | 典型问题与用途 |
|---|---|---|---|
| **Counter（计数器）** | 汽车总里程表 | **只增不减**（进程重启归零） | 一共收到多少 HTTP 请求？失败了多少次？发出了多少封邮件？配合监控查询的 `rate()` 即可得到每秒 QPS 与错误率。 |
| **Histogram（直方图）** | 按区间分拣包裹的货架 | 把每次观测值落入预设的「分桶」（如 `<= 5ms`、`<= 25ms`、`<= 100ms`） | 请求到底有多慢？用来计算 **P50 / P95 / P99 分位延迟**，或统计文件上传/下载的字节大小分布。 |
| **Gauge / UpDownCounter（仪表盘）** | 汽车时速表 / 水箱水位计 | **可升可降**，反映某一瞬间的实时值 | 当前有多少活跃 WebSocket 连接？进程实时内存占用多少？某个队列此刻还积压着多少条待消费任务？ |
| **Span（追踪片段）** | 一次请求的「分段秒表」 | 记录单个步骤的开始时间、结束时间、状态与父子关系 | 这笔下单请求总共花了 850ms，其中 HTTP 解析 2ms、查缓存 1ms、调支付网关 830ms、发队列 17ms——一眼定位慢在哪个环节。 |

:::tip 为什么延迟监控必须看 Histogram（P95 / P99），而不是只看平均值？

假设 100 个请求里有 99 个都在 `10ms` 返回，只有 1 个卡死了 `10,000ms`（10 秒）。算出来的「平均耗时」只有约 `110ms`，看起来风平浪静；但实际上每 100 个用户里就有 1 个人苦等了 10 秒！**Histogram** 通过统计各个耗时桶里的请求数量，可以还原出 **P95 / P99 长尾延迟**，让偶发卡顿无所遁形。

:::

:::info 为什么 `Telemetry` 契约只定义 `counter`、`histogram` 与 Span，而没有内置 `gauge`？

`@sunx/observability` 负责桥接 HTTP、Cache、Storage、Queue、Schedule、Email 这 6 类以「事件与操作流」为主的子系统，这些信号全部由计数器、直方图和调用链 Span 完整表达。为了让最小契约保持极简与零膨胀，`Telemetry` 没有强行内置 `gauge`。如果你的业务需要上报实时水位（例如活跃连接数、连接池剩余数），可以直接调用底层 OpenTelemetry 的 `meter.createUpDownCounter()` / `meter.createObservableGauge()`，或在自定义适配器中按需扩展。

:::

### 2. 避坑铁律：为什么必须坚持「低基数标签」（Low Cardinality）？

指标通常带有**标签（Attributes / Labels）**用来按维度筛选和分组，例如按 HTTP 方法和路由分组统计请求量。

**基数（Cardinality）** 指的是一个指标下「不同标签值组合的总个数」。在 Prometheus、VictoriaMetrics 等时序数据库中，**每多出一种标签组合，就会在内存和磁盘索引中创建一条独立的时间序列（Time Series）**。

看看下面这组对比，就能瞬间理解为什么高基数标签是生产环境头号内存杀手：

| 维度 | 安全的低基数写法 | 危险的高基数写法 | 后果 |
|---|---|---|---|
| HTTP 路由 | `http.route: "/orders/:id"`（全站约 50 个路由模板） | `path: "/orders/100001"`（一百万笔订单 = 100 万条序列） | 进程与 Prometheus 瞬间 **OOM 崩溃** |
| 缓存操作 | `cache.namespace: "orders"` | `key: "user:98231:profile"` | 每次缓存读写都新增一条永不回收的序列 |
| 对象存储 | `storage.disk: "receipts"` | `objectKey: "2026/12/ord-9981.pdf"` | 序列数随文件数无限膨胀 |
| 异步队列 | `queue.job: "issue-receipt"` | `jobId: "0196e8c2-..."` | 每个任务都新建序列，查询彻底卡死 |
| 邮件发送 | `email.template: "order-receipt"` | `to: "alice@example.com"` | 既打爆内存，又造成**用户隐私（PII）泄露** |

`@sunx/observability` 从类型与实现两层守住红线：
- 属性值类型严格限定为 `string | number | boolean | undefined`；
- 6 大内置子系统桥接**严禁**将缓存 Key、对象 Key、`jobId`、原始 URL 路径、邮箱地址、主题或消息正文写入任何标签；
- 内置 Prometheus 导出器额外提供 `maxSeries` 上限保护，防止业务侧误传高基数标签拖垮进程。

---

## 二、极简 `Telemetry` 契约与旁路故障隔离（`safeTelemetry()`）

整个包的核心只有一个仅含 **6 个可选方法** 的 `Telemetry` 接口（定义于 `packages/observability/src/telemetry.ts`）：

```ts
export type TelemetryAttributeValue = string | number | boolean | undefined;
export type TelemetryAttributes = Readonly<Record<string, TelemetryAttributeValue>>;

export type TelemetrySpanKind =
  | "server"
  | "client"
  | "producer"
  | "consumer"
  | "internal";

export interface TelemetryStartSpanOptions {
  /** 从上游入站载体提取的父级分布式追踪上下文（通常由 extractContext() 返回）。 */
  readonly parentContext?: unknown;
  /** 跨度角色语义；缺省视为 "internal"。 */
  readonly kind?: TelemetrySpanKind;
}

export interface TelemetrySpan {
  /** 结束前更新跨度属性（OpenTelemetry 等适配器通常依赖此方法设置终态属性）。 */
  setAttributes?(attributes: TelemetryAttributes): void;
  /** 记录与当前跨度关联的异常或超时原因。 */
  recordError?(error: unknown): void;
  /** 结束跨度；桥接层保证每个 Span 最多调用一次 end()。 */
  end(attributes?: TelemetryAttributes): void;
}

export interface Telemetry {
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
```

- **按需实现，零样板代码**：只用 Prometheus 抓指标时只需实现 `counter` 和 `histogram`；只做分布式追踪时只需实现 Span 相关方法；两者都接时可以自由组合。

### 旁路故障隔离：`safeTelemetry()`

可以把可观测系统想象成汽车上的**行车记录仪**——行车记录仪死机或存储卡满了，绝不能导致发动机熄火。

`@sunx/observability` 的全部 6 个内置桥接内部都使用公开导出的 `safeTelemetry()` 包裹每一次回调：

- **同步异常隔离**：适配器同步 `throw` 时静默返回 `undefined`，业务照常完成；
- **异步拒绝隔离**：若适配器意外返回 rejected `Promise` 或 `Thenable`，自动附着静默 `.catch()`，绝不触发进程的 `unhandledRejection`；
- **公开复用**：当你编写自己的业务桥接或自定义适配器时，可以直接导入 `safeTelemetry()` 复用同一套隔离边界：

```ts
import { safeTelemetry, type Telemetry } from "@sunx/observability";

export function recordCheckoutCompleted(
  telemetry: Telemetry,
  channel: "web" | "mobile",
  durationMs: number,
): void {
  // 即使下游遥测后端抛错或返回 rejected Promise，也不会中断结账流程
  safeTelemetry(() => telemetry.counter?.("orders.checkout.completed", 1, { channel }));
  safeTelemetry(() => telemetry.histogram?.("orders.checkout.duration", durationMs, { channel }));
}
```

---

## 三、安装与导出子路径总览

```bash
bun add @sunx/observability
```

生产环境推荐使用**按需子路径导入**，避免经由根入口同时加载未使用的兄弟子包（例如仅接入 HTTP 时无需加载 `@sunx/schedule` 或 `@sunx/queue`）：

| 导入子路径 | 公开运行时导出 | 核心用途 |
|---|---|---|
| `@sunx/observability` | `safeTelemetry`、`httpTelemetry`、`cacheTelemetry`、`scheduleTelemetry`、`storageTelemetry`、`queueTelemetry`、`queueEventsTelemetry`、`emailTelemetry` | 核心契约类型、`safeTelemetry` 工具与全部 6 大桥接聚合入口 |
| `@sunx/observability/http` | `httpTelemetry` | `@sunx/http` 全局中间件（Span、W3C 传播、RED 指标与被动取消保护） |
| `@sunx/observability/cache` | `cacheTelemetry` | `@sunx/cache` 的 `CacheObserver` 适配器 |
| `@sunx/observability/storage` | `storageTelemetry` | `@sunx/storage` 的 `StorageObserver` 适配器 |
| `@sunx/observability/queue` | `queueTelemetry`、`queueEventsTelemetry` | `@sunx/queue` 的 `QueueObserver` 与 `EventBus` 全事件观测 |
| `@sunx/observability/schedule` | `scheduleTelemetry` | `@sunx/schedule` 的 `EventBus` 调度与生命周期观测 |
| `@sunx/observability/email` | `emailTelemetry` | `@sunx/email` 的 `EmailObserver` 零隐私指标适配器 |
| `@sunx/observability/prometheus` | `createPrometheusTelemetry`、`DEFAULT_PROMETHEUS_BUCKETS`、`PROMETHEUS_CONTENT_TYPE` | 零依赖 Prometheus 0.0.4 内存注册表与 `/metrics` 处理器 |
| `@sunx/observability/otel` | `createOtelTelemetry`、`createOtelLogContextProvider` | 零强绑定 OpenTelemetry 适配器与 `@sunx/logger` 追踪关联器 |

---

## 四、6 大子系统观测桥接

先看一张全局指标速查表，再逐一了解每个子系统的接入细节：

| 子系统 | 接入函数 | 上报的指标 | 关键低基数标签 |
|---|---|---|---|
| **HTTP** | `httpTelemetry(telemetry, options?)` | `http.server.requests`、`http.server.errors`、`http.server.duration`（ms）+ Server Span | `http.request.method`、`http.route`、`http.response.status_code`、`http.response.outcome` |
| **Cache** | `cacheTelemetry(telemetry, options?)` | `cache.operations`、`cache.errors`、`cache.operation.duration`（ms） | `cache.operation`、`cache.outcome`、`cache.namespace`、`error.code` |
| **Storage** | `storageTelemetry(telemetry, options?)` | `storage.operations`、`storage.errors`、`storage.operation.duration`（ms）、`storage.operation.bytes`（bytes） | `storage.operation`、`storage.driver`、`storage.outcome`、`storage.disk`、`error.code` |
| **Queue** | `queueTelemetry(...)` / `queueEventsTelemetry(...)` | `queue.jobs`、`queue.errors`、`queue.job.duration`（ms）、`queue.job.delay`（ms）、`queue.worker.lifecycle` | `queue.name`、`queue.job`、`queue.outcome`、`queue.driver`、`queue.worker.action`、`error.code` |
| **Schedule** | `scheduleTelemetry(app.events, telemetry)` | `schedule.runs`、`schedule.run.duration`（ms）、`scheduler.lifecycle` | `schedule.id`、`schedule.outcome`、`schedule.skip.reason`、`scheduler.action` |
| **Email** | `emailTelemetry(telemetry, options?)` | `email.operations`、`email.errors`、`email.duration`（ms）、`email.recipients` | `email.operation`、`email.outcome`、`email.transport`、`email.template`、`error.code` |

### 1. HTTP（`@sunx/observability/http`）

将 `httpTelemetry()` 挂载在全局中间件链**最外层**，才能完整覆盖后续全部中间件、路由处理器、`ErrorFilter` 异常映射与未匹配 404：

```ts
import { HttpFactory } from "@sunx/http";
import { httpTelemetry } from "@sunx/observability/http";

const app = await HttpFactory.create(AppModule);

app.use(
  httpTelemetry(telemetry, {
    spanName: "http.server.request", // 默认值
    ignore: (ctx) =>
      ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
  }),
);
```

核心语义保障：

- **低基数路由模板**：`http.route` 始终取匹配后的路由模板（如 `"/orders/:id"`），未匹配路由统一归为 `"<unmatched>"`，绝不记录真实 URL。
- **W3C 分布式追踪传播**：若适配器实现 `extractContext`，会自动从 `ctx.headers` 提取上游 `traceparent` / `tracestate` / `baggage`，以 `{ parentContext, kind: "server" }` 开启服务端 Span，并通过 `withSpan()` 激活异步上下文。
- **零分配被动取消防泄漏**：优先订阅 `@sunx/http` 的被动式 `ctx.onAbort()`（在缺少 `onAbort` 的精简 Mock 上下文中回退监听 `ctx.signal`），正常热路径绝不提前分配 `AbortController`；遇到请求超时（`HttpError(408/504)` 或 `TimeoutError` → `outcome="timeout"`）或客户端断开（`outcome="aborted"`）时保证 Span 最多结算一次、绝不泄漏。
- **数学一致的错误率口径**：所有已结算请求（含抛错、超时、中止）都会递增 `http.server.requests`；**4xx** 响应或 4xx `HttpError` 记为 `outcome="client_error"` 且**不**计入 `http.server.errors`；只有 **5xx**（`server_error`）、非 `HttpError` 未知异常（`error`）和 `timeout` 才递增 `http.server.errors`。

### 2. Cache（`@sunx/observability/cache`）

实现 `@sunx/cache` 的 `CacheObserver` 契约，直接传入 `CacheModule.forRoot()` 或 `createCache()`：

```ts
import { CacheModule } from "@sunx/cache";
import { cacheTelemetry } from "@sunx/observability/cache";

const cacheModule = CacheModule.forRoot({
  namespace: "orders",
  observer: cacheTelemetry(telemetry, {
    namespace: "orders",                  // 写入 cache.namespace（空字符串自动忽略）
    attributes: { "cache.tier": "l1+l2" }, // 静态低基数附加标签，不会覆盖内置 cache.* 字段
  }),
});
```

- **指标**：`cache.operations`（Counter）、`cache.errors`（Counter）、`cache.operation.duration`（Histogram，ms）。
- **属性**：`cache.operation`、`cache.outcome`（`hit` / `miss` / `success` / `error`），可选 `cache.namespace` 与自定义静态 `attributes`；失败时自动提取错误码 `error.code`（如 `SXC3003`）附加到 `cache.errors`。绝不记录业务缓存 Key。

### 3. Storage（`@sunx/observability/storage`）

实现 `@sunx/storage` 的 `StorageObserver` 契约，同时支持单磁盘与多磁盘配置：

```ts
import { LocalStorageDriver, StorageModule } from "@sunx/storage";
import { storageTelemetry } from "@sunx/observability/storage";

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

- **指标**：`storage.operations`（Counter）、`storage.errors`（Counter）、`storage.operation.duration`（Histogram，ms）、`storage.operation.bytes`（Histogram，bytes，仅当观测包含非负有限 `bytes` 时记录）。
- **属性**：`storage.operation`、`storage.driver`（缺失降级为 `"<unknown>"`）、`storage.outcome`（`success` / `miss` / `error`），可选 `storage.disk` 与自定义静态 `attributes`；失败时在 `storage.errors` 上附加 `error.code`（如 `SXT7003`）。绝不记录对象 Key。

### 4. Queue（`@sunx/observability/queue`）

提供两种互补接入方式：

- `queueTelemetry(telemetry, options?)`：实现 `QueueObserver`，直接传入 `QueueModule.forRoot({ observers: [...] })`，能访问原始异常对象并自动提取 `QueueError` 的 `error.code`（`SXQ8xxx`）。
- `queueEventsTelemetry(app.events, telemetry, options?)`：订阅 Core `EventBus` 全部 9 类 `QUEUE_EVENTS`，额外覆盖 Worker 启停生命周期 `queue.worker.lifecycle`，并返回幂等取消订阅函数 `uninstall()`。

```ts
import { MemoryQueueDriver, QueueModule } from "@sunx/queue";
import { queueEventsTelemetry, queueTelemetry } from "@sunx/observability/queue";

// 方式一（推荐）：QueueObserver 接入，自动提取 error.code
const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [
    queueTelemetry(telemetry, {
      driver: "memory",
      attributes: { "queue.cluster": "primary" },
    }),
  ],
});

// 方式二：EventBus 全事件订阅（含 Worker 启停，返回幂等卸载函数）
const uninstallQueueMetrics = queueEventsTelemetry(app.events, telemetry, {
  driver: "memory",
});
```

:::warning 切勿对同一个 `Telemetry` 实例同时挂载两者

请不要把 `queueTelemetry()` 和 `queueEventsTelemetry()` 同时绑定到同一个 `Telemetry` 后端，否则每条任务都会被重复计数两次！
- 如果你主要关心任务耗时、错误率与机器可读 `error.code`，优先使用 `queueTelemetry()`（如需额外记录 Worker 启停，可单独监听 `QUEUE_EVENTS.WorkerStarted` / `WorkerStopped`）。
- 如果你希望通过 `EventBus` 统一旁路订阅所有队列与 Worker 生命周期，仅使用 `queueEventsTelemetry()` 即可。

:::

- **指标与口径细节**：
  - `queue.jobs`（Counter）：覆盖全部 7 种 `queue.outcome`（`enqueued` / `started` / `completed` / `retrying` / `failed` / `deadLettered` / `timedOut`）；
  - `queue.errors`（Counter）：仅在 `failed` / `deadLettered` / `timedOut` 时递增（重试中的 `retrying` 不算终态错误）；
  - `queue.job.duration`（Histogram，ms）：在 `queueEventsTelemetry` 中若 `JobTimedOut` 缺失 `durationMs`，自动回退使用 `timeout`；
  - `queue.job.delay`（Histogram，ms）：`retrying` 记录所有退避延迟（含 `0ms`），而 `enqueued` 仅记录 `delayMs > 0` 的延迟任务，防止大量即时入队的 `0ms` 稀释延迟分布；
  - `queue.worker.lifecycle`（Counter，仅 `queueEventsTelemetry`）：标签包含 `queue.name`、`queue.worker.action`（`started` / `stopped`）与可选 `queue.driver`。
- **低基数保证**：仅记录 `queue.name`、`queue.job`（缺失降级为 `"<unknown>"`）、`queue.outcome`、`queue.driver`、`error.code`，绝不记录 `jobId` 或任务负载。

### 5. Schedule（`@sunx/observability/schedule`）

通过 Core `EventBus` 订阅 `@sunx/schedule` 发布的运行与生命周期事件，返回严格幂等的 `uninstall()` 卸载函数（应用停机时 `EventBus` 也会自动清理）：

```ts
import { scheduleTelemetry } from "@sunx/observability/schedule";

const uninstallScheduleMetrics = scheduleTelemetry(app.events, telemetry);
```

- **指标**：`schedule.runs`（Counter）、`schedule.run.duration`（Histogram，ms；`ScheduleTimedOut` 缺失 `durationMs` 时自动回退到 `timeout`）、`scheduler.lifecycle`（Counter）。
- **属性**：`schedule.id`（缺失或空字符串降级为 `"<unknown>"`）、`schedule.outcome`（`succeeded` / `failed` / `timedOut` / `skipped`）、`schedule.skip.reason`（仅 `skipped` 且负载含非空 `reason` 时附加）、`scheduler.action`（`started` / `stopping` / `stopped`）。

### 6. Email（`@sunx/observability/email`）

实现 `@sunx/email` 的 `EmailObserver` 契约，并可配合 `onBeforeSend` 向出站邮件头注入 W3C `traceparent`：

```ts
import { EmailModule, MemoryEmailTransport } from "@sunx/email";
import { emailTelemetry } from "@sunx/observability/email";

const emailModule = EmailModule.forRoot({
  from: "no-reply@acme.dev",
  transport: new MemoryEmailTransport(),
  onBeforeSend: ({ headers }) => telemetry.injectContext?.(headers),
  observer: emailTelemetry(telemetry, {
    transport: "resend",
    template: "transactional", // 作为默认模板名；若单次观测自身带 template，则以观测值为准
    attributes: { service: "orders" },
  }),
});
```

- **指标**：`email.operations`（Counter，覆盖 `send` / `sendBatch` / `verify` / `close`）、`email.errors`（Counter）、`email.duration`（Histogram，ms）、`email.recipients`（Counter，按正有限 `recipientCount` 累计收件人总数）。
- **属性**：`email.operation`、`email.outcome`，按需附加 `email.transport`（`options.transport` 优先于观测快照）、`email.template`（观测快照优先于 `options.template`）、失败时的 `error.code`（如 `SXE9003`）及自定义静态 `attributes`。绝不写入收件人/发件人邮箱地址、主题或正文。

---

## 五、完整可运行 Demo：一站式接通全部 6 大子系统

`@sunx/observability` 刻意不强制提供专用的 DI 模块类，而是让你用最直接的方式把同一个 `Telemetry` 实例传入 6 大子系统。如果你还希望在业务 Controller / Service 中注入 `Telemetry` 来记录自定义业务指标或调用 `injectContext()`，只需用 `@sunx/core` 的 `createToken<Telemetry>()` 包装一个几行代码的 `TelemetryModule` 即可。

下面是一份**可直接用 Bun 运行的完整示例**，一次性把 HTTP、Cache、Storage、Queue、Schedule、Email 与自定义业务指标全部接入内置 Prometheus 导出器，并通过零端口的 `app.inject()` 验证输出：

```ts
import { Cache, CacheModule } from "@sunx/cache";
import { createLogger, createToken, defineModule, Injectable } from "@sunx/core";
import { EmailModule, Mailer, MemoryEmailTransport } from "@sunx/email";
import { Controller, Get, HttpFactory, HttpModule } from "@sunx/http";
import type { Telemetry } from "@sunx/observability";
import { cacheTelemetry } from "@sunx/observability/cache";
import { emailTelemetry } from "@sunx/observability/email";
import { httpTelemetry } from "@sunx/observability/http";
import { createPrometheusTelemetry } from "@sunx/observability/prometheus";
import { queueTelemetry } from "@sunx/observability/queue";
import { scheduleTelemetry } from "@sunx/observability/schedule";
import { storageTelemetry } from "@sunx/observability/storage";
import { MemoryQueueDriver, QueueManager, QueueModule } from "@sunx/queue";
import { ScheduleModule, Scheduler } from "@sunx/schedule";
import { MemoryStorageDriver, Storage, StorageModule } from "@sunx/storage";

// 1. 定义应用级 Telemetry 注入令牌（可选：方便业务层记录自定义业务指标）
const TELEMETRY = createToken<Telemetry>("app:telemetry");

// 2. 创建零依赖 Prometheus 指标注册表
const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api", env: "production" },
  histogramBuckets: {
    "storage.operation.bytes": [512, 4_096, 32_768, 262_144, 1_048_576],
  },
  maxSeries: 5_000,
});

const metricsHandler = prometheus.createHandler();

// 3. 业务控制器：使用 4 大基础设施 + 记录自定义业务指标 + 暴露 /metrics
@Injectable()
@Controller()
class OrdersController {
  static readonly inject = [Cache, Storage, QueueManager, Mailer, TELEMETRY] as const;

  constructor(
    private readonly cache: Cache,
    private readonly storage: Storage,
    private readonly queues: QueueManager,
    private readonly mailer: Mailer,
    private readonly telemetry: Telemetry,
  ) {}

  @Get("/orders/:id")
  async getOrder() {
    await this.cache.set("order:1001", { id: "1001", total: 99 });
    const cached = await this.cache.get("order:1001");
    await this.storage.put("receipts/1001.json", JSON.stringify(cached));
    await this.queues.queue("receipts").enqueue("issue-receipt", { orderId: "1001" });
    await this.mailer.send({
      to: "buyer@example.com",
      subject: "Order confirmed",
      text: "Thanks for your order!",
    });

    // 业务层自定义低基数计数器
    this.telemetry.counter?.("orders.viewed", 1, { channel: "web" });
    return { ok: true, cached };
  }

  @Get("/metrics")
  metrics(): Response {
    return metricsHandler();
  }
}

// 4. 组装全部模块并挂载 Cache / Storage / Queue / Email 桥接器
const telemetryModule = defineModule({
  name: "TelemetryModule",
  providers: [{ provide: TELEMETRY, useValue: prometheus }],
  exports: [TELEMETRY],
});

const cacheModule = CacheModule.forRoot({
  namespace: "orders",
  observer: cacheTelemetry(prometheus, { namespace: "orders" }),
});

const storageModule = StorageModule.forRoot({
  driver: new MemoryStorageDriver(),
  observer: storageTelemetry(prometheus, { disk: "receipts" }),
});

const queueModule = QueueModule.forRoot({
  driver: new MemoryQueueDriver(),
  observers: [queueTelemetry(prometheus, { driver: "memory" })],
});

const emailModule = EmailModule.forRoot({
  from: "no-reply@acme.dev",
  transport: new MemoryEmailTransport(),
  onBeforeSend: ({ headers }) => prometheus.injectContext?.(headers),
  observer: emailTelemetry(prometheus, { transport: "memory" }),
});

const ordersModule = defineModule({
  name: "OrdersModule",
  imports: [telemetryModule, cacheModule, storageModule, queueModule, emailModule],
  providers: [OrdersController],
});

const appModule = defineModule({
  name: "AppModule",
  imports: [
    ordersModule,
    ScheduleModule.forRoot(),
    HttpModule.forRoot({
      modules: [ordersModule],
      server: { port: 0 },
    }),
  ],
});

// 5. 启动应用，挂载 HTTP（最外层）与 Schedule 桥接器
const app = await HttpFactory.create(appModule, {
  logger: createLogger({ level: "silent" }),
});

app.use(
  httpTelemetry(prometheus, {
    ignore: (ctx) =>
      ctx.path === "/metrics" || ctx.path === "/livez" || ctx.path === "/readyz",
  }),
);

const uninstallSchedule = scheduleTelemetry(app.events, prometheus);

try {
  // 触发一次定时任务
  const scheduler = app.get(Scheduler);
  scheduler.add(
    { id: "cleanup-expired-orders", kind: "interval", milliseconds: 60_000, enabled: false },
    async () => {},
  );
  await scheduler.start();
  await scheduler.trigger("cleanup-expired-orders");

  // 触发一次业务 HTTP 请求，然后抓取 /metrics
  await app.inject("/orders/1001");
  const scrapeRes = await app.inject("/metrics");
  console.log(await scrapeRes.text());
} finally {
  uninstallSchedule();
  await app.close();
}
```

运行后可以看到：
- 6 大子系统（`orders_api_http_*`、`orders_api_cache_*`、`orders_api_storage_*`、`orders_api_queue_*`、`orders_api_schedule_*`、`orders_api_email_*`）与业务指标 `orders_api_orders_viewed` 全部整齐输出；
- 路由标签自动归一为 `http_route="/orders/:id"`，不含 `1001`；
- `/metrics` 抓取请求本身被 `ignore` 跳过，不污染业务指标；
- 收件人邮箱 `buyer@example.com`、缓存 Key `order:1001` 与对象 Key `receipts/1001.json` 均不会出现在指标输出中。

---

## 延伸阅读

- [OpenTelemetry、Prometheus 与自定义适配](./otel-and-prometheus) — 深入零依赖 Prometheus `/metrics` 导出、OpenTelemetry 分布式追踪与 `@sunx/logger` 零分裂关联、多后端故障隔离组合，以及自定义 `Telemetry` 适配器实战。
- [结构化日志（`@sunx/logger`）](/ops/logger) — 了解全链路 `traceId` / `spanId` 日志管线与脱敏机制。
- [完整生产服务实战蓝图](/ops/production-blueprint) — 查看日志、指标、幂等与弹性保护协同落地的完整项目骨架。
