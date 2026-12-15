# 基础设施统一约定

Sunx 将常用的后端基础设施拆分为 5 个正交、核心零第三方运行时依赖的独立包：`@sunxjs/cache`、`@sunxjs/storage`、`@sunxjs/queue`、`@sunxjs/schedule` 与 `@sunxjs/email`。无论你在业务中使用哪一个包，它们都遵循同一套模块接线、资源所有权、可观测性、优雅停机与契约测试语言，降低团队跨模块切换的认知成本。

## 场景选型参考

| 业务需求 | 推荐包 | 第三方运行时依赖 | 错误基类 | 内置 / 官方适配器 | 适配器契约测试 |
|---|---|---|---|---|---|
| 热点数据缓存、防击穿回源、多节点 L1/L2 最终一致 | [`@sunxjs/cache`](/infra/cache) | 零依赖 | `CacheError` | `MemoryStore`；可插拔 `CacheStore` / `CacheNotifier` | `@sunxjs/cache/testing` |
| 用户头像、导出报表、私有文件流式读写与预签名直传 | [`@sunxjs/storage`](/infra/storage) | 零依赖（原生 `Bun.file` / `Bun.S3Client`） | `StorageError` | `MemoryStorageDriver`、`LocalStorageDriver`、`S3StorageDriver` | `@sunxjs/storage/testing` |
| 异步削峰、失败重试退避、延迟投递、死信重放 | [`@sunxjs/queue`](/infra/queue) | 核心零依赖；可选 peer `bullmq` / `amqplib` | `QueueError` | `MemoryQueueDriver`、`/redis`（原生 `Bun.RedisClient`）、`/bullmq`、`/rabbitmq` | `@sunxjs/queue/testing` |
| 进程内 Cron / 固定间隔 / 一次性延迟触发 | [`@sunxjs/schedule`](/infra/schedule) | 零依赖（原生 `Bun.cron`） | `ScheduleError` | 进程内引擎（触发可靠性交给 `@sunxjs/queue`） | —（无外部驱动） |
| 交易通知、模板邮件、附件投递与预发安全拦截 | [`@sunxjs/email`](/infra/email) | 核心零依赖；可选 peer `nodemailer` | `EmailError` | `MemoryEmailTransport`、`LogEmailTransport`、`/resend`、`/webhook`、`/smtp` | `@sunxjs/email/testing` |

:::tip 职责边界一目了然

- 需要**何时触发**用 `@sunxjs/schedule`，需要**可靠执行、重试与跨实例单次消费**请把触发转换为 `@sunxjs/queue` 任务。
- 需要**同步/可重试单封发信**用 `@sunxjs/email`，需要**异步削峰、持久化排队与死信重放**请将 `@sunxjs/email` 放入 `@sunxjs/queue` Worker 中执行。

:::

## 1. 模块接线与独立工厂

所有基础设施包同时提供 **DI 动态模块** 与 **无容器独立工厂** 两种入口，核心运行时逻辑完全复用：

| 包 | DI 同步 / 异步模块 | 容器导出 Token | 无容器独立工厂 |
|---|---|---|---|
| `@sunxjs/cache` | `CacheModule.forRoot()` / `forRootAsync()` | `Cache` | `await createCache(options)` |
| `@sunxjs/storage` | `StorageModule.forRoot()` / `forRootAsync()` | `Storage`、`StorageManager` | `createStorage(options)` / `createStorageManager(options)` |
| `@sunxjs/queue` | `QueueModule.forRoot()` / `forRootAsync()` | `QueueManager` | `createQueueManager(options)` |
| `@sunxjs/schedule` | `ScheduleModule.forRoot()` / `forRootAsync()` | `Scheduler` | `createScheduler(options)` |
| `@sunxjs/email` | `EmailModule.forRoot()` / `forRootAsync()` | `Mailer` | `createMailer(options)` |

### 显式模块可见性与异步工厂校验

Sunx 不使用“全局隐式可见”的魔法模块。一个应用只需调用一次 `forRoot()` 或 `forRootAsync()`，再将**同一个返回的 `DynamicModule` 对象**导入到根模块以及需要注入该服务的业务模块中（详见[模块边界与依赖注入](/guide/core/modules-and-di)）：

```ts
import { createApp, defineModule } from "@sunxjs/core";
import { Cache, CacheModule } from "@sunxjs/cache";
import { EmailModule, Mailer } from "@sunxjs/email";
import { ResendEmailTransport } from "@sunxjs/email/resend";
import { AppConfig } from "./config.ts";

const cacheModule = CacheModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    namespace: config.values.cache.namespace,
    defaultTtl: config.values.cache.defaultTtl,
  }),
});

const emailModule = EmailModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    from: config.values.mail.from,
    transport: new ResendEmailTransport({
      apiKey: config.values.mail.resendApiKey,
    }),
  }),
});

// 需要注入 Cache 或 Mailer 的业务模块显式导入同一模块引用
const usersModule = defineModule({
  name: "Users",
  imports: [cacheModule, emailModule],
  providers: [UserService],
});

const app = createApp(
  defineModule({
    name: "Root",
    imports: [cacheModule, emailModule, usersModule],
  }),
);
```

所有 `forRootAsync()` 均在**调用期即刻校验**外层结构（`useFactory`、`imports`、`inject`），并在工厂解析后立即完成选项校验（Fail-Closed），避免配置拼写错误潜伏到上线后的首次请求。

## 2. 严格资源所有权（`owns*` 约定）

在生产环境中，多个基础设施模块经常共享同一个底层连接池（例如多个队列和缓存共用同一个 `Bun.RedisClient`，或多个存储磁盘共用同一个 `Bun.S3Client`）。为了杜绝“某个模块关闭时把共享连接池一起关掉”的隐蔽故障，Sunx 对所有外部资源实行统一的所有权规则：

- **模块内部自动创建的默认资源**：始终由模块**拥有**，并在 `close()` / `stop()` / `dispose()` 时自动幂等关闭。
- **调用方外部传入的资源实例**：默认**不归模块拥有**，关闭模块时不会触碰外部实例；仅当调用方显式声明 `owns*: true` 时，才将关闭职责移交给模块托管。

| 包 | 托管所有权选项 | 默认行为 |
|---|---|---|
| `@sunxjs/cache` | `local.ownsStore`、`remote.ownsStore`、`consistency.ownsNotifier` | 未传 `local.store` 时默认创建的 `MemoryStore` 自动托管；自定义 Store / Notifier 默认 `false` |
| `@sunxjs/storage` | `StorageOptions.ownsDriver`；`S3StorageDriver.ownsClient`（只读） | 未传 `driver` 时默认创建的 `MemoryStorageDriver` 自动托管；外部 `driver` 默认 `false`；注入的 `S3Client` 永不关闭；`StorageManager` 只关闭由自身根据 `StorageOptions` 创建的磁盘，不关闭外部直接传入的 `Storage` 实例 |
| `@sunxjs/queue` | `QueueModuleOptions.ownsDriver`（兼容别名 `closeDriver`） | 未传 `driver` 时自动创建的 `MemoryQueueDriver` 自动托管；外部 `driver` 默认 `false`；`RedisQueueDriver` 不关闭外部 `client`，`RabbitMQQueueDriver` 不关闭外部 `connection` / `channel` |
| `@sunxjs/email` | `MailerOptions.ownsTransport`；`SmtpEmailTransportOptions.ownsTransporter` | 未传 `transport` 时自动创建的 `MemoryEmailTransport` 自动托管；外部 `transport` 默认 `false`；`SmtpEmailTransport` 仅关闭自身创建的 transporter，外部注入的 `transporter` 默认 `false` |

```ts
import { createMailer } from "@sunxjs/email";
import { SmtpEmailTransport } from "@sunxjs/email/smtp";

// 该 SMTP 传输器专属于此 Mailer，显式声明 ownsTransport: true 由 Mailer 统一关闭连接池
await using mailer = createMailer({
  from: "no-reply@example.com",
  transport: new SmtpEmailTransport({
    host: "smtp.example.com",
    port: 587,
    pool: true,
    auth: { user: "apikey", pass: process.env.SMTP_PASS! },
  }),
  ownsTransport: true,
});
```

## 3. 多观测器旁路隔离（`observers[]`）

生产系统往往需要同时向多套系统上报观测数据（例如 Prometheus 指标 + OpenTelemetry Tracing + 自定义审计）。所有支持操作级观测的基础设施包都遵循**旁路隔离**原则：

- **支持多观测器**：`@sunxjs/cache`、`@sunxjs/storage` 与 `@sunxjs/email` 同时支持单观测器 `observer` 与数组 `observers`（合并按顺序触发）；`@sunxjs/queue` 支持 `observers: QueueObserver[]` 并同时向 Core `EVENT_BUS` 发布 `QUEUE_EVENTS`；`@sunxjs/schedule` 向 Core `EVENT_BUS` 发布 `SCHEDULE_EVENTS`。
- **异常完全隔离**：任意观测器或事件监听器的**同步抛错**与**异步 Promise 拒绝**均会被逐个捕获隔离，绝不影响其他观测器执行，更不会改变缓存/存储/队列/发信的业务返回值。
- **低基数与隐私默认安全**：观测快照均为冻结对象，默认**不携带**原始业务 Key、对象路径、`jobId`、收件人邮箱或邮件正文，避免高基数指标爆炸（Cardinality Explosion）与 PII 泄露。

配合 [`@sunxjs/observability`](/ops/observability) 可一行接入完整 Metrics：

```ts
import { CacheModule } from "@sunxjs/cache";
import { EmailModule } from "@sunxjs/email";
import { QueueModule } from "@sunxjs/queue";
import { StorageModule } from "@sunxjs/storage";
import {
  cacheTelemetry,
  emailTelemetry,
  queueTelemetry,
  storageTelemetry,
} from "@sunxjs/observability";

CacheModule.forRoot({ observers: [cacheTelemetry(telemetry, { namespace: "catalog" })] });
StorageModule.forRoot({ observers: [storageTelemetry(telemetry, { disk: "uploads" })] });
QueueModule.forRoot({ observers: [queueTelemetry(telemetry, { driver: "redis" })] });
EmailModule.forRoot({ observers: [emailTelemetry(telemetry, { transport: "resend" })] });
```

## 4. 结构化日志（`packageLogger`）

所有基础设施包统一通过 `@sunxjs/core` 提供的 `packageLogger(logger, "<package>")` 对传入的 `LOGGER` 进行**单次包裹**：

- 自动附加稳定的 `package` 字段（`"cache"`、`"storage"`、`"queue"`、`"schedule"`、`"email"`）。
- 每条日志均包含稳定的点分隔 `event` 字段（如 `cache.l1BackfillFailed`、`storage.putFailed`、`queue.job.retrying`、`schedule.skipped`、`email.sent`），供告警规则与日志平台按字段检索，无需解析英文消息文本。
- 自定义 `Logger` 的 `child()` 或写入方法若抛出异常，会被静默降级隔离，日志失败永不阻断业务主流程。
- 配合 [`@sunxjs/logger`](/ops/logger) 提供的 `queueTraceInterceptor()`、`scheduleTraceWrapper()` 与 `emailTraceHook()`，可将 W3C `traceparent` 与 `X-Request-Id` 从 HTTP 入口无缝穿透至异步任务、定时触发与外发邮件。

## 5. 标准生命周期与优雅停机

五个基础设施核心类（`Cache`、`Storage`、`StorageManager`、`QueueManager`、`Scheduler`、`Mailer`）全部实现了统一的资源释放契约：

- **Core 应用生命周期**：
  - 主动消费/触发类（`QueueManager`、`Scheduler`）：在 `onApplicationBootstrap()` 完成装饰器发现与校验，在 `onApplicationReady()` 启动消费或装载定时器（确保所有业务初始化已就绪），在 `onApplicationShutdown()` 执行优雅排空，在 `onModuleDestroy()` 兜底释放。
  - 被动客户端类（`Cache`、`Storage`、`StorageManager`、`Mailer`）：在 `onApplicationShutdown()` 与 `onModuleDestroy()` 中幂等关闭托管资源，确保即使 `app.init()` / `app.start()` 中途失败回滚也零连接与定时器泄漏。
- **TC39 异步释放协议**：全部实现 `dispose()` 与 `[Symbol.asyncDispose]()`，独立脚本与测试可直接使用 `await using`：

```ts
import { createCache } from "@sunxjs/cache";
import { createStorage } from "@sunxjs/storage";
import { createQueueManager } from "@sunxjs/queue";
import { createScheduler } from "@sunxjs/schedule";
import { createMailer } from "@sunxjs/email";

await using cache = await createCache({ namespace: "cli" });
await using storage = createStorage();
await using queues = createQueueManager();
await using scheduler = createScheduler();
await using mailer = createMailer({ from: "bot@example.com" });
// 离开作用域自动按反序优雅关闭并释放所有内部定时器与句柄
```

- **不阻塞进程退出**：后台清理、重试退避、停机等待与系统时钟定时器均调用 `.unref?.()`（仅 `ScheduleModuleOptions.keepAlive: true` 刻意保持常驻事件循环）。

## 6. 统一适配器契约测试（`/testing`）

当你为自研存储、Redis 集群、消息中间件或企业邮件网关编写自定义适配器时，无需自己从头写边界用例。Sunx 为所有可插拔基础设施包导出框架无关的 `/testing` 契约验证函数——在 `bun:test`、Vitest 或任意脚本中 `await` 即可，失败会直接抛出携带具体用例名的错误：

| 子路径 | 导出验证函数 | 验证覆盖范围 |
|---|---|---|
| `@sunxjs/cache/testing` | `verifyCacheStoreContract()`、`verifyCacheNotifierContract()` | 读写删、TTL 过期、Glob 删除、可选 `keys()` / `close()`、Pub/Sub 收发与重连回调 |
| `@sunxjs/storage/testing` | `verifyStorageDriverContract()` | 读写删、bytes/text/json/stream/Range、空文件、覆盖写、分页列举、可选 `copy`/`deleteMany`/`presign`/`close` |
| `@sunxjs/queue/testing` | `verifyQueueDriverContract()` | 入队/消费/ack/nack、重试、并发、暂停恢复，以及按 `capabilities` 动态验证延迟、优先级、去重、查询、死信与统计 |
| `@sunxjs/email/testing` | `verifyEmailTransportContract()` | 单封/多收件人、自定义头/标签/幂等键、普通与 `cid` 内联附件、可选 `sendBatch`/`verify`/幂等 `close` |

详细契约与跨包规范可参阅[错误、事件与日志契约](/reference/conventions)和[测试与契约验证指南](/reference/testing)。

## 下一步

- [多级缓存 (`@sunxjs/cache`)](/infra/cache) — 深入 L1/L2 架构、Singleflight 防击穿与 Redis 生产适配器。
- [对象存储 (`@sunxjs/storage`)](/infra/storage) — 多磁盘管理、本地软链防逃逸与原生 `Bun.S3Client` 流式上传。
- [任务队列 (`@sunxjs/queue`)](/infra/queue) — 四大驱动选型、诚实能力矩阵、死信重放与全链路追踪。
- [定时调度 (`@sunxjs/schedule`)](/infra/schedule) — 声明式与动态调度、并发策略与协作式超时取消。
- [邮件发送 (`@sunxjs/email`)](/infra/email) — 五大传输器、头注入防线、`overrideTo` 预发保护与异步削峰。
