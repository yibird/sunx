---
title: 总览
---

# 总览

`@sunxjs/observability` 为 Sunx 全家桶提供**零第三方运行时依赖**的可观测性基础设施：一套极简的 `Telemetry` 契约、**11 大子系统**（HTTP、RPC、SQL、Auth、Cache、Storage、Queue、Schedule、Email、Idempotency、Resilience）开箱即用的观测桥接器，以及内置的 **Prometheus 0.0.4 内存导出器** 与 **OpenTelemetry 适配器**。

它的设计原则非常克制：

- **零核心污染**：不向 `@sunxjs/core` 注入任何指标或追踪代码；不使用 `@sunxjs/observability` 时，框架运行时零额外开销。
- **零 SDK 强绑定**：业务代码只面向 `Telemetry` 接口，不锁定特定版本的 Prometheus 或 OpenTelemetry SDK。
- **零隐私与防爆设计**：所有内置桥接默认遵守低基数与零 PII 约定，并通过旁路异常隔离保证监控故障绝不影响主业务。

## 安装

```bash
bun add @sunxjs/core @sunxjs/observability
```

`@sunxjs/observability` 零第三方运行时依赖，直接内置：
- **11 个子系统桥接**（`@sunxjs/observability/http`、`/rpc`、`/sql`、`/auth`、`/cache`、`/storage`、`/queue`、`/schedule`、`/email`、`/idempotency`、`/resilience`）
- **Prometheus 0.0.4 内存导出器**（`@sunxjs/observability/prometheus`）
- **OpenTelemetry 适配器**（`@sunxjs/observability/otel`，按需自行安装 `@opentelemetry/api`）

---

## 一、可观测性四大核心原语与低基数铁律

### 1. 四大核心原语：Counter、Histogram、Gauge 与 Span

| 概念 | 数值变化规律 | 典型用途 |
|---|---|---|
| **Counter（计数器）** | **只增不减**（进程重启归零） | 统计请求总数、错误总数、发送邮件数；配合 PromQL `rate()` 计算 QPS 与错误率 |
| **Histogram（直方图）** | 把观测值落入预设分桶（如 `<= 5ms`、`<= 100ms`） | 计算 **P50 / P95 / P99 长尾延迟**，或统计文件上传/下载的字节分布 |
| **Gauge / UpDownCounter** | **可升可降**，反映瞬时水位 | 活跃 WebSocket 连接数、实时队列积压深度（可通过底层 OTel Meter 按需扩展） |
| **Span（追踪片段）** | 记录单步起止时间、状态与父子关系 | 拆解一次请求在 HTTP、RPC、缓存、队列各环节的真实耗时 |

:::tip 为什么延迟监控必须看 Histogram（P95 / P99），而不是只看平均值？

假设 100 个请求里有 99 个在 `10ms` 返回，1 个卡死了 `10,000ms`（10 秒）。平均值只有 `110ms`，看起来很正常；但实际上每 100 个用户就有 1 个人苦等 10 秒。Histogram 通过分桶计数还原出 **P95 / P99 长尾延迟**，让偶发卡顿无所遁形。

:::

### 2. 低基数标签铁律（防 OOM 与防隐私泄露）

在 Prometheus / VictoriaMetrics 等时序数据库中，**每多一种标签值组合就会创建一条永久驻留内存的时间序列**。高基数标签（例如把用户 ID、订单号、完整 URL 或邮箱放进指标标签）是生产环境头号内存杀手：

| 维度 | 安全的低基数写法 | 危险的高基数写法 | 后果 |
|---|---|---|---|
| HTTP 路由 | `http.route: "/orders/:id"` | `path: "/orders/100001"` | 百万订单 = 百万条序列，瞬间 **OOM** |
| RPC 过程 | `rpc.method: "orders.create"` | `requestId: "0196e8c2-..."` | 每次调用都新建序列 |
| 缓存操作 | `cache.namespace: "orders"` | `key: "user:98231:profile"` | 每次缓存读写都新增永不回收的序列 |
| 对象存储 | `storage.disk: "receipts"` | `objectKey: "2026/12/ord-9981.pdf"` | 序列数随文件数无限膨胀 |
| 异步队列 | `queue.job: "issue-receipt"` | `jobId: "0196e8c2-..."` | 查询彻底卡死 |
| 邮件发送 | `email.template: "order-receipt"` | `to: "alice@example.com"` | 既打爆内存，又造成 **PII 隐私泄露** |

`@sunxjs/observability` 的全部 11 大内置桥接严禁写入业务 Key、对象 Key、`jobId`、原始 URL 路径、邮箱地址或请求体；内置 Prometheus 导出器还提供 `maxSeries` 与 `maxSeriesPerMetric` 上限保护。

---

## 二、极简 `Telemetry` 契约与旁路故障隔离

### 1. `Telemetry` 核心接口（仅 7 个可选方法）

```ts
export type TelemetryAttributeValue = string | number | boolean | undefined;
export type TelemetryAttributes = Readonly<Record<string, TelemetryAttributeValue>>;
export type TelemetrySpanKind = "server" | "client" | "producer" | "consumer" | "internal";

export interface TelemetryStartSpanOptions {
  readonly parentContext?: unknown;
  readonly kind?: TelemetrySpanKind;
}

export interface TelemetrySpan {
  setAttributes?(attributes: TelemetryAttributes): void;
  recordError?(error: unknown): void;
  end(attributes?: TelemetryAttributes): void;
}

export interface Telemetry {
  startSpan?(name: string, attributes?: TelemetryAttributes, options?: TelemetryStartSpanOptions): TelemetrySpan | undefined;
  withSpan?<T>(span: TelemetrySpan, run: () => T): T;
  readonly extractContext?: (headers: Headers) => unknown;
  readonly injectContext?: (carrier: Headers | Record<string, string>) => void;
  counter?(name: string, value?: number, attributes?: TelemetryAttributes): void;
  gauge?(name: string, value: number, attributes?: TelemetryAttributes): void;
  histogram?(name: string, value: number, attributes?: TelemetryAttributes): void;
}
```

### 2. 旁路故障隔离（`safeTelemetry`）与多后端组合（`composeTelemetry`）

- **`safeTelemetry(fn)`**：所有内置桥接都用它包裹监控回调。无论下游适配器同步抛错还是返回 rejected `Promise`，都会被静默吸收，绝不中断主业务或触发 `unhandledRejection`。
- **`composeTelemetry(...sinks)`**：将多个后端（例如 Prometheus `/metrics` + OpenTelemetry Collector）合成为一个 `Telemetry` 实例，各 sink 独立隔离故障。
- **`ObservabilityModule` & `TELEMETRY`**：将 `Telemetry` 实例注册到 `@sunxjs/core` DI 容器（支持 `forRoot(telemetry)` 与 `forRootAsync(...)`），业务 Service 直接通过 `@Injectable(TELEMETRY)` 注入并记录自定义业务指标。

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import {
  composeTelemetry,
  ObservabilityModule,
  safeTelemetry,
  TELEMETRY,
  type Telemetry,
} from "@sunxjs/observability";
import { createPrometheusTelemetry } from "@sunxjs/observability/prometheus";

const prometheus = createPrometheusTelemetry({
  prefix: "orders_api",
  defaultLabels: { service: "orders-api" },
  maxSeries: 5_000,
});

// 需要同时输出到多个后端时，用 composeTelemetry 组合即可
const telemetry = composeTelemetry(prometheus);

@Injectable(TELEMETRY)
class CheckoutService {
  constructor(private readonly telemetry: Telemetry) {}

  completeCheckout(channel: "web" | "mobile", duration: number): void {
    // 业务层自定义低基数指标，使用 safeTelemetry 保证零业务影响
    safeTelemetry(() => this.telemetry.counter?.("orders.checkout.completed", 1, { channel }));
    safeTelemetry(() => this.telemetry.histogram?.("orders.checkout.duration", duration, { channel }));
  }
}

export const AppModule = defineModule({
  name: "AppModule",
  imports: [ObservabilityModule.forRoot(telemetry)],
  providers: [CheckoutService],
});
```

---

## 三、安装与按需子路径总览

```bash
bun add @sunxjs/observability
```

生产环境推荐使用**按需子路径导入**，避免同时加载未使用的兄弟子包：

| 导入子路径 | 公开导出 | 用途 |
|---|---|---|
| `@sunxjs/observability` | `safeTelemetry`、`composeTelemetry`、`ObservabilityModule`、`TELEMETRY` 及全部导出 | 根聚合入口与 DI 模块 |
| `@sunxjs/observability/http` | `httpTelemetry` | `@sunxjs/http` 全局中间件（Span、W3C 传播与 RED 指标） |
| `@sunxjs/observability/rpc` | `rpcTelemetry` | `@sunxjs/rpc`（含 Connect / gRPC-Web）`RpcObserver` 指标桥接 |
| `@sunxjs/observability/cache` | `cacheTelemetry` | `@sunxjs/cache` 的 `CacheObserver` 指标桥接 |
| `@sunxjs/observability/storage` | `storageTelemetry` | `@sunxjs/storage` 的 `StorageObserver` 指标与字节分布桥接 |
| `@sunxjs/observability/queue` | `queueTelemetry`、`queueEventsTelemetry` | `@sunxjs/queue` 的 `QueueObserver` 与 `EventBus` 全事件观测 |
| `@sunxjs/observability/schedule` | `scheduleTelemetry` | `@sunxjs/schedule` 的 `EventBus` 调度与生命周期观测 |
| `@sunxjs/observability/email` | `emailTelemetry` | `@sunxjs/email` 的 `EmailObserver` 零隐私指标桥接 |
| `@sunxjs/observability/prometheus` | `createPrometheusTelemetry`、`DEFAULT_PROMETHEUS_BUCKETS`、`PROMETHEUS_CONTENT_TYPE` | 零依赖 Prometheus 0.0.4 内存导出器与 `/metrics` 处理器 |
| `@sunxjs/observability/otel` | `createOtelTelemetry`、`createOtelLogContextProvider` | 零强绑定 OpenTelemetry 适配器与 `@sunxjs/logger` 追踪关联器 |

---

## 下一步

- [子系统桥接](./subsystem-bridges) —— 逐一查看 HTTP、RPC、Cache、Storage、Queue、Schedule、Email 的指标口径、标签列表与完整接线示例。
- [Prometheus 指标](./prometheus) —— 零依赖暴露 `/metrics`、配置直方图分桶、`maxSeries` 防爆与常用 PromQL 公式。
- [OpenTelemetry 适配](./opentelemetry) —— 对接 OTel 分布式追踪与 `@sunxjs/logger` 零分裂关联，并用 `composeTelemetry` 组合多后端。
- [自定义观测后端](./custom-backend) —— 编写 StatsD / DogStatsD 或单测内存适配器。
