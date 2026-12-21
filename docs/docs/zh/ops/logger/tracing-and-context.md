---
title: 全链路追踪与 ALS 上下文
---

# 全链路追踪与 ALS 上下文

一个真实的后端请求往往会穿过中间件 → 鉴权 → Controller → 多层异步 Service → 消息队列 → 定时补偿 → 邮件通知。如果每层函数都要手写透传 `ctx` / `traceId`，代码会迅速变得极其啰嗦。

`@sunxjs/logger` 基于 Node/Bun 内置的 **`AsyncLocalStorage`（ALS）** 提供隐式异步上下文，并为 HTTP、Queue、Schedule、Email 与 OpenTelemetry 提供了一行接入的官方透传器。

---

## 一、核心 ALS 原语与 W3C `traceparent` 工具

### 1. 三个 ALS 上下文原语

可以把 `AsyncLocalStorage` 想象成贴在当前请求上的“隐形胸牌”：入口挂上后，无论后续穿过多少层 `async/await` 与 `Promise.all`，只要调用 `logger.info(...)`（默认 `useAsyncContext: true`），Logger 就会自动把胸牌里的字段填进日志。

| 函数 | 签名 | 说明 |
|---|---|---|
| `runWithLogContext` | `(fields: LogContext, fn: () => T) => T` | 开启子作用域（浅拷贝继承外层字段并覆盖同名键；子作用域修改绝不污染父作用域） |
| `updateLogContext` | `(fields: LogContext) => boolean` | 在当前活跃作用域内原地补充或删除字段（将键值设为 `undefined` 即删除）；作用域外安全返回 `false` 不抛错 |
| `getLogContext` | `() => LogContext \| undefined` | 读取当前活跃上下文快照（作用域外返回 `undefined`） |

### 2. W3C `traceparent` 编解码工具

`@sunxjs/logger` 内置零依赖 W3C Trace Context 工具集，用于解析入站追踪头或为出站 `fetch()` 生成标准 `traceparent`：

| 函数 | 说明 |
|---|---|
| `createTraceContext(parent?)` | 生成或继承 `traceId`（32 位 hex）并分配全新 `spanId`（16 位 hex） |
| `parseTraceparent(header)` | 解析 `"00-<traceId>-<spanId>-<flags>"`，格式非法或全零 ID 返回 `undefined` |
| `formatTraceparent(ctx)` | 将 `TraceContext` 格式化为标准 W3C `traceparent` 字符串 |
| `createTraceparentHeader()` | 直接从当前 ALS 上下文生成出站 `traceparent` 请求头（不在作用域内返回 `undefined`） |
| `generateTraceId()` / `generateSpanId()` | 生成密码学安全的随机 `traceId` / `spanId` |
| `isValidTraceId(id)` / `isValidSpanId(id)` | 校验十六进制格式与非全零约束 |

---

## 二、跨模块一行链路透传器总览

| 透传器 | 导入路径 | 接入位置 | 核心行为 |
|---|---|---|---|
| `httpLogging(logger, opts?)` | `@sunxjs/logger/http` | `app.use(...)` 或 `HttpModule.forRoot({ middleware })` | 复用外层 OTel Span 或解析/生成 W3C `traceparent` 与 `x-request-id`（默认 `Bun.randomUUIDv7()`），进入 ALS，通过 `ctx.onAbort()` 零分配监听超时/断开，回写响应头并输出结构化访问日志 |
| `queueTraceInterceptor(opts?)` | `@sunxjs/logger/queue` | `QueueModule.forRoot({ interceptors: [...] })` | `onEnqueue` 从 ALS 自动注入 `traceparent` 与 `x-request-id`；`wrapExecution` 还原上游 `traceId`、生成新 `spanId` 并绑定 `queue`/`jobId`/`jobName`/`attempt` |
| `scheduleTraceWrapper(opts?)` | `@sunxjs/logger` | `ScheduleModule.forRoot({ wrapExecution })` | 每次定时触发自动开启全新 W3C `traceId`/`spanId`，并绑定 `scheduleId`/`scheduleName`/`runId`/`attempt` |
| `emailTraceHook(opts?)` | `@sunxjs/logger` | `EmailModule.forRoot({ onBeforeSend })` | 发送前从 ALS 自动附加 `traceparent` 与 `X-Request-Id` 邮件头（大小写不敏感判重，绝不覆盖调用方显式指定的头） |
| `createOtelLogContextProvider(trace)` | `@sunxjs/observability/otel` | `createStructuredLogger({ contextProviders: [...] })` | 桥接 OpenTelemetry `trace.getActiveSpan()`，返回的 `traceId`/`spanId` 具有最高权威优先级，且会被 `httpLogging()` 自动复用 |

---

## 三、HTTP 链路中间件详解（`@sunxjs/logger/http`）

### `HttpLoggingOptions` 常用配置

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `ignore` | `(ctx: HttpContext) => boolean` | `undefined` | 跳过健康检查或指标端点（如 `/livez`、`/readyz`、`/metrics`） |
| `requestIdHeader` | `string` | `"x-request-id"` | 读取和回写请求 ID 的 HTTP 头名 |
| `exposeRequestIdHeader` | `boolean` | `true` | 是否在响应头中回写 `x-request-id` |
| `exposeTraceparentHeader` | `boolean` | `false` | 是否在响应头中回写 `traceparent`（一般仅内网服务开启） |
| `includeQuery` | `boolean` | `false` | 是否在访问日志中记录 URL 查询串；默认 `false` 防止查询参数中的 `token` 意外落盘 |
| `generateRequestId` | `() => string` | `() => Bun.randomUUIDv7()` | 自定义请求 ID 生成器 |

在路由处理器内部，可随时通过辅助函数读取当前请求的追踪信息或绑定的子日志器：

- `getRequestTrace(ctx)`：返回 `{ traceId, spanId, requestId, parentSpanId?, sampled? }`
- `getRequestLogger(ctx)`：返回已预绑定当前请求上下文的 `StructuredLogger`

### 完整示例：一条 `traceId` 穿透 HTTP、鉴权与多层异步 Service

```ts
import { defineModule, Injectable, LOGGER, type Logger } from "@sunxjs/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import {
  createStructuredLogger,
  createTraceparentHeader,
  MemoryTransport,
  updateLogContext,
} from "@sunxjs/logger";
import { getRequestTrace, httpLogging } from "@sunxjs/logger/http";

const memory = new MemoryTransport();
const logger = createStructuredLogger({
  level: "info",
  base: { service: "order-api" },
  transports: [memory],
});

// 1. 深层单例服务：方法签名完全不需要传递 req/ctx 或 traceId！
@Injectable(LOGGER)
class InventoryService {
  constructor(private readonly log: Logger) {}

  async reserve(sku: string): Promise<string | undefined> {
    await Bun.sleep(5); // 跨越异步边界，ALS 上下文依然自动跟随
    this.log.info("Inventory reserved", { event: "inventory.reserved", sku });
    // 调外部微服务时，一行生成标准 W3C traceparent 请求头
    return createTraceparentHeader();
  }
}

@Injectable(InventoryService, LOGGER)
class OrderService {
  constructor(
    private readonly inventory: InventoryService,
    private readonly log: Logger,
  ) {}

  async placeOrder(sku: string) {
    this.log.info("Creating order", { event: "order.creating", sku });
    const outboundTraceparent = await this.inventory.reserve(sku);
    return { orderId: "ord_2026", outboundTraceparent };
  }
}

@Controller("/orders")
@Injectable(OrderService)
class OrdersController {
  constructor(private readonly orders: OrderService) {}

  @Post("/")
  async create(ctx: HttpContext) {
    // 鉴权完成后，原地把当前用户与租户挂到当前请求的 ALS 上下文中
    updateLogContext({ userId: "usr_42", tenantId: "tnt_acme" });
    const result = await this.orders.placeOrder("SKU-BOOK-01");
    const trace = getRequestTrace(ctx);
    return { ...result, traceId: trace?.traceId, requestId: trace?.requestId };
  }
}

const AppModule = defineModule({
  name: "OrderApp",
  imports: [HttpModule.forRoot({ controllers: [OrdersController] })],
  providers: [InventoryService, OrderService, OrdersController],
});

const app = await HttpFactory.create(AppModule, { logger });
app.use(
  httpLogging(logger, {
    // 忽略探针与 Prometheus 抓取端点，避免噪音日志
    ignore: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
    exposeRequestIdHeader: true,
    exposeTraceparentHeader: false,
    includeQuery: false, // 防止 query 参数里的临时 token 落盘
  }),
);

// 使用内存注入发起真实 HTTP 请求（无需监听端口）
const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const response = await app.inject({
  method: "POST",
  path: "/orders",
  headers: {
    traceparent: `00-${incomingTraceId}-00f067aa0ba902b7-01`,
    "x-request-id": "req-demo-001",
  },
});

// 验证结果：
// - response.headers.get("x-request-id") === "req-demo-001"
// - order.creating、inventory.reserved、http.request.completed 三条日志
//   全部自动携带 traceId="4bf92f3577b34da6a3ce929d0e0e4736"、requestId="req-demo-001"、userId="usr_42"！
await app.close();
await logger.close();
```

---

## 四、一并接入 Queue、Schedule、Email 与 OpenTelemetry

在完整生产应用中，把其他三个模块和 OpenTelemetry 一起接上只需要几行声明式配置：

```ts
import { trace } from "@opentelemetry/api";
import { defineModule } from "@sunxjs/core";
import { EmailModule } from "@sunxjs/email";
import {
  ConsoleTransport,
  createStructuredLogger,
  emailTraceHook,
  jsonFormat,
  scheduleTraceWrapper,
} from "@sunxjs/logger";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunxjs/logger/queue";
import { createOtelLogContextProvider } from "@sunxjs/observability/otel";
import { QueueModule } from "@sunxjs/queue";
import { ScheduleModule } from "@sunxjs/schedule";

const logger = createStructuredLogger({
  level: "info",
  transports: [new ConsoleTransport({ format: jsonFormat() })],
  // 桥接 OpenTelemetry 活跃 Span：httpLogging() 会自动复用它，保证日志与 OTel Span 不分裂
  contextProviders: [createOtelLogContextProvider(trace)],
});

const AppModule = defineModule({
  name: "FullTraceApp",
  imports: [
    QueueModule.forRoot({
      // 1. 入队自动写入 traceparent，消费自动还原上游 traceId 并分配新 spanId
      interceptors: [queueTraceInterceptor()],
      // 2. 仅订阅 completed 互补事件，避免与 QueueManager 内置失败/重试日志重复
      observers: [queueLoggingObserver(logger, { events: ["completed"] })],
    }),
    ScheduleModule.forRoot({
      // 3. 每次定时任务触发自动开启独立 traceId/spanId 并绑定 scheduleId/runId
      wrapExecution: scheduleTraceWrapper(),
    }),
    EmailModule.forRoot({
      from: "no-reply@acme.dev",
      // 4. 发信前自动附加 traceparent 与 X-Request-Id 邮件头
      onBeforeSend: emailTraceHook(),
    }),
  ],
});
```

:::warning 关于 `queueLoggingObserver()` 的日志去重提示

`@sunxjs/logger/queue` 还提供了适合手动按需包装的 `injectQueueTraceHeaders()`、`runJobWithLogContext()` 与 `withJobLogContext()`。

需要注意：`QueueManager` 内部已经会向自己的 `logger` 输出失败、重试、死信及 `debug` 生命周期日志。如果你用**同一个 Logger** 挂载 `queueLoggingObserver()`，请通过 `events` 选项只订阅互补事件（例如 `{ events: ["completed"] }`），或者传入一个独立的审计 Logger，避免同一条失败/死信事件重复输出。

:::

---

## 五、自定义 `LogContextProvider`（动态上下文提供器）

`LogContextProvider` 的签名是 `() => LogContext | undefined`，每次真正通过 Level Gate 后在 Stage 2 自动调用，返回值与上下文合并时的优先级高于 `base` 和 `AsyncLocalStorage`；并且它返回的 `traceId` / `spanId` / `requestId` 具备**最高权威优先级**。

除了开箱即用的 `createOtelLogContextProvider(trace)`（来自 `@sunxjs/observability/otel`），你也可以编写自定义提供器，例如动态注入当前金丝雀发布通道或读取外部追踪上下文：

```ts
import { createStructuredLogger, type LogContextProvider } from "@sunxjs/logger";

let activeReleaseChannel = "stable";

const runtimeMetadataProvider: LogContextProvider = () => ({
  releaseChannel: activeReleaseChannel,
  region: Bun.env.DEPLOY_REGION ?? "local",
});

const logger = createStructuredLogger({
  contextProviders: [runtimeMetadataProvider],
});
```

---

## 下一步

- [自定义传输器与格式化](./custom-extensions) —— 编写自定义 `LogTransport` 与 `LogFormat`。
- [错误体系](./errors) —— 了解 `LoggerConfigurationError`、`LoggerTransportError`、`LoggerClosedError` 与错误隔离边界。
- [契约测试](./testing) —— 使用 `createTestLogger()` 与 `verifyLogTransportContract()` 验证日志行为与传输器契约。
