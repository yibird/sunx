# @sunxjs/logger

面向 `@sunxjs/core` 的零第三方依赖生产级结构化日志包：提供扁平 JSON（保留字段冲突保护）、彩色 Pretty 开发格式、单趟脱敏与循环引用防护、4 种内置传输器（Console / 轮转 File / Stream / Memory）、内置 `AsyncLocalStorage` 异步上下文、均摊 CSPRNG 的 W3C `traceparent` 编解码、跨模块一行链路透传器（HTTP / Queue / Schedule / Email），以及标准的 `LoggerModule.forRoot()` / `forRootAsync()` 动态模块。

## 特性

- **零侵入接管全框架**：直接实现 `@sunxjs/core` 的 `Logger` 接口，传入 `createApp(root, { logger })` 或 `HttpFactory.create(root, { logger })` 即可升级全框架全部模块日志。
- **扁平 JSON + 保留字段防覆盖**：`timestamp`、`level`、`message`、`event`、`package`、`traceId`、`spanId`、`requestId`、`error` 固定位于顶层且受保护，业务上下文键冲突时默认重命名为 `ctx_<key>`（或配置 `collisionStrategy: "drop"`）。
- **确定性 7 步管线**：`Level Gate（零分配短路 + 传输器最低级别预判）→ Context Enrichers（ALS + OTel provider）→ Serializers → Filters → Mask & Sanitize → Format（按端独立）→ Transports（异常隔离）`。
- **生产级 `FileTransport`**：追加写（重启不丢日志）、微任务合并批量落盘、按大小（`maxSize`）与按天（`daily`，缓存跨日边界）轮转、重启自动扫描归档序号、`maxFiles` 自动清理历史归档、先关句柄再重命名兼容 Windows。
- **全框架一行链路透传**：无需在每个 Handler / Processor 重复编写样板代码；`httpLogging()`、`queueTraceInterceptor()`、`scheduleTraceWrapper()` 与 `emailTraceHook()` 一行接入，并可与 `@sunxjs/observability` 共享同一 OpenTelemetry Trace。

## 快速开始（HTTP + 优雅关闭）

```ts
import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import {
  ConsoleTransport,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  LoggerModule,
  prettyFormat,
} from "@sunxjs/logger";
import { httpLogging } from "@sunxjs/logger/http";

const isProd = Bun.env.NODE_ENV === "production";

const logger = createStructuredLogger({
  level: isProd ? "info" : "debug",
  base: { service: "order-api" },
  packageLevels: { queue: "debug" },
  mask: { fields: ["phone", "idCard"], paths: ["headers.x-api-key"] },
  transports: [
    new ConsoleTransport({ format: isProd ? jsonFormat() : prettyFormat() }),
    ...(isProd
      ? [
          new FileTransport({
            path: "./logs/app.log",
            format: jsonFormat(),
            rotate: { maxSize: "50mb", daily: true, maxFiles: 14 },
          }),
        ]
      : []),
  ],
});

const AppModule = defineModule({
  name: "AppModule",
  imports: [
    LoggerModule.forRoot(logger),
    // 也可直接在 HttpModule 中声明全局中间件：
    // HttpModule.forRoot({ middleware: [httpLogging(logger, { ignore: (ctx) => ctx.path === "/health" })] })
    HttpModule.forRoot({}),
  ],
});

const app = await HttpFactory.create(AppModule, { logger });
app.use(
  httpLogging(logger, {
    ignore: (ctx) => ctx.path === "/health",
  }),
);
// 优雅关闭：在应用全部模块销毁并写完停机日志后，统一刷盘并关闭日志句柄。
app.enableShutdownHooks({ onAfterClose: () => logger.close() });
await app.listen(3000);
```

## 动态模块异步配置（`LoggerModule.forRootAsync`）

```ts
import { defineModule } from "@sunxjs/core";
import { ConsoleTransport, jsonFormat, LoggerModule, STRUCTURED_LOGGER } from "@sunxjs/logger";
import { AppConfig } from "./config.ts";

const AppModule = defineModule({
  name: "AppModule",
  imports: [
    LoggerModule.forRootAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        level: config.values.log.level,
        base: { service: config.values.app.name },
        transports: [new ConsoleTransport({ format: jsonFormat() })],
      }),
    }),
  ],
});
// 业务服务可注入 STRUCTURED_LOGGER 动态调用 setLevel() / setPackageLevel() / flush()。
```

## 跨模块一行链路透传（Queue / Schedule / Email）

```ts
import { defineModule } from "@sunxjs/core";
import { EmailModule } from "@sunxjs/email";
import { emailTraceHook, scheduleTraceWrapper } from "@sunxjs/logger";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunxjs/logger/queue";
import { QueueModule } from "@sunxjs/queue";
import { ScheduleModule } from "@sunxjs/schedule";

const AppModule = defineModule({
  name: "AppModule",
  imports: [
    // 1. 队列：一行拦截器同时覆盖入队自动注入与 @Processor / registerWorker 消费自动还原，零单处理器样板。
    QueueModule.forRoot({
      interceptors: [queueTraceInterceptor()],
      // 注意：QueueManager 内部已向其 logger 输出失败、重试、死信与 debug 生命周期日志；
      // 若使用同一 logger 挂载 queueLoggingObserver，请通过 events 筛选互补事件（如 ["completed"]）
      // 或传入独立的审计 logger，避免重复输出相同事件。
      observers: [queueLoggingObserver(auditLogger, { events: ["completed", "deadLettered"] })],
    }),

    // 2. 定时任务：每次调度执行自动开启全新 W3C traceId/spanId 并绑定 scheduleId/scheduleName/runId/attempt。
    ScheduleModule.forRoot({
      wrapExecution: scheduleTraceWrapper(),
    }),

    // 3. 邮件：发送前自动从活跃 AsyncLocalStorage 附加 traceparent 与 X-Request-Id（不覆盖显式头）。
    EmailModule.forRoot({
      from: "no-reply@sunx.dev",
      onBeforeSend: emailTraceHook(),
    }),
  ],
});
```

## 与 OpenTelemetry（`@sunxjs/observability`）协同

```ts
import { trace } from "@opentelemetry/api";
import { httpTelemetry } from "@sunxjs/observability/http";
import { createStructuredLogger } from "@sunxjs/logger";
import { httpLogging } from "@sunxjs/logger/http";

const logger = createStructuredLogger({
  contextProviders: [
    () => {
      const sc = trace.getActiveSpan()?.spanContext();
      return sc ? { traceId: sc.traceId, spanId: sc.spanId } : undefined;
    },
  ],
});

// httpTelemetry 在最外层激活 OTel Span，httpLogging 自动复用同一 traceId / spanId。
app.use(httpTelemetry(otelTelemetry), httpLogging(logger));
```
