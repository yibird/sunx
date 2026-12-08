---
title: 脱敏清洗、传输器与全链路追踪
---

# 脱敏清洗、传输器与全链路追踪

当结构化日志跑进真实生产环境，你会立刻遇到三个核心工程问题：

1. **防泄露与防打爆**：怎么确保密码、Token、身份证号绝不落盘，同时防止循环引用或超大对象把日志管道卡死？
2. **高吞吐落盘**：终端、轮转文件、流式管道、测试内存这 4 种输出目标分别怎么选、怎么配才不会阻塞业务热路径？
3. **跨异步串联**：一次用户下单横跨 HTTP 路由、多层 Service `await`、后台队列、定时任务和发信，怎么不靠层层传参就把同一个 `traceId` 串到底？

这一章把这三件事一次讲透。

---

## 一、单趟敏感脱敏与防爆清洗（Stage 5）

很多日志方案会把“敏感字段脱敏”和“安全清洗”拆成两趟深拷贝，既费 CPU 又容易漏掉嵌套在 `Error` 自定义属性里的隐私数据。`@sunx/logger` 在 Stage 5 用**单趟深度优先遍历**一次性完成脱敏、循环引用检测、截断保护与类型转换。

### 1. 开箱即用的 23 项内置敏感字段（`DEFAULT_MASK_FIELDS`）

脱敏默认开启（传 `mask: false` 可关闭）。默认内置的 `DEFAULT_MASK_FIELDS` 覆盖了 23 个最常见的凭据、认证头、Cookie、银行卡与隐私标识键名：

- **凭据与密钥**：`password`、`passwd`、`pwd`、`passphrase`、`secret`、`token`、`accessToken`、`refreshToken`、`idToken`、`apiKey`、`privateKey`
- **认证与会话头**：`authorization`、`proxy-authorization`、`cookie`、`set-cookie`、`x-api-key`、`x-auth-token`
- **支付与个人身份**：`creditCard`、`cardNumber`、`cvv`、`cvc`、`ssn`、`pin`

键名匹配**大小写不敏感，且忽略 `-` 与 `_`**——比如 `api_key`、`API-Key`、`apiKey` 都会精准命中；同时由于是**精确键名匹配**，`tokenCount`、`passwordAgeDays` 这类安全的统计字段**零误杀**。

### 2. 组合 4 类规则 + 自定义 `censor` 部分脱敏

除了默认字段，你还可以自由叠加 `fields`、`paths`、`patterns` 和自定义 `censor` 回调（例如手机号保留前 3 后 4 位、邮箱保留首字母和域名）：

```ts
import { createStructuredLogger, MemoryTransport } from "@sunx/logger";

const memory = new MemoryTransport();

const logger = createStructuredLogger({
  transports: [memory],
  mask: {
    includeDefaults: true, // 默认 true，保留 23 项内置敏感键
    // 1. 追加精确键名（大小写及 -/_ 无关）
    fields: ["idCard", "bankAccount"],
    // 2. 点分路径 + 线性时间通配符（* 匹配单段，** 匹配零或多段，无 ReDoS 风险）
    paths: ["headers.x-internal-secret", "customers.*.phone", "customers.*.email", "**.privateNotes"],
    // 3. 键名正则（自动剥离 g/y 标志，避免重复匹配时 lastIndex 漂移）
    patterns: [/secret$/i, /passwd/i],
    // 4. 默认静态替换文本（默认 "[REDACTED]"）
    replacement: "[REDACTED]",
    // 5. 自定义部分脱敏回调（优先于 replacement；回调内部抛错会自动回退到 replacement）
    censor: (value, _path, key) => {
      if (typeof value !== "string") return "[REDACTED]";

      // 手机号：13800138000 -> 138****8000
      if (key === "phone" && /^1\d{10}$/.test(value)) {
        return `${value.slice(0, 3)}****${value.slice(-4)}`;
      }
      // 邮箱：alice@acme.dev -> a***@acme.dev
      if (key === "email" && value.includes("@")) {
        const [local, domain] = value.split("@");
        return `${local![0] ?? "*"}***@${domain}`;
      }
      return "[REDACTED]";
    },
  },
  // 清洗上限，防止超大载荷或深层嵌套打爆日志管道
  sanitize: {
    maxDepth: 8,            // 超出深度输出 "[MaxDepth]"
    maxStringLength: 16384, // 超长截断并追加 "...[truncated]"
    maxArrayLength: 100,    // 超长数组/Set 追加 "...(+N more)"
    maxKeys: 100,           // 超长对象/Map 附加 "...truncatedKeys": N
  },
});

logger.info("Customer profile synced", {
  event: "customer.synced",
  tokenCount: 5, // 安全统计字段，不会被误脱敏
  api_key: "sk_live_999",
  customers: [
    { phone: "13800138000", email: "alice@acme.dev", privateNotes: "VIP 客户" },
  ],
});

// 输出结果中的脱敏字段：
// tokenCount: 5
// api_key: "[REDACTED]"
// customers: [{ phone: "138****8000", email: "a***@acme.dev", privateNotes: "[REDACTED]" }]
```

### 3. 共享引用（DAG）vs 真实循环引用

不少日志工具用简单的 `seen.has(obj)` 全局去重集合做防循环，结果只要同一个普通对象同时挂在两个字段下（DAG 共享引用），第二个就会被误标成 `"[Circular]"`。

`@sunx/logger` 改用**祖先栈 `WeakSet`**（进入节点时 `add`，递归结束 `finally` 时 `delete`）：

```ts
const sharedAddress = { city: "Shanghai", zip: "200000" };
const cyclicNode: Record<string, unknown> = { id: 1 };
cyclicNode.self = cyclicNode; // 真正的循环引用

logger.info("Order checked", {
  billingAddress: sharedAddress,  // 完整序列化为 { city: "Shanghai", zip: "200000" }
  shippingAddress: sharedAddress, // 同样完整序列化，绝不误标为 "[Circular]"！
  graph: cyclicNode,              // { id: 1, self: "[Circular]" }
});
```

### 4. 非 JSON 原生类型自动转换与内置请求序列化器

Stage 5 还会自动安全处理所有 JavaScript 非 JSON 原生值，避免序列化报错或丢信息：

| 原始类型 | 清洗后的输出 |
|---|---|
| `Date` | ISO 8601 字符串（非法日期输出 `"Invalid Date"`） |
| `RegExp` / `URL` | 字符串（`URL` 按 `maxStringLength` 截断） |
| `BigInt` / `Symbol` | `.toString()` 字符串 |
| `NaN` / `Infinity` / `-Infinity` | 字符串形式（普通有限数字保留原值） |
| `Function` | `"[Function: fnName]"` 或 `"[Function]"` |
| `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` | `"[Binary N bytes]"` |
| `Map` | 普通对象（同样受 `mask` 规则与 `maxKeys` 保护） |
| `Set` | 数组（同样受 `maxArrayLength` 保护） |
| `Error` / `AggregateError` | 经 `serializeError()` 展开 `name`、`message`、`code`、`stack`、`cause` 链、`errors` 与自定义可枚举属性 |

此外，`@sunx/logger` 还导出了无流消费的 `serializeRequest` 与 `serializeResponse`，可直接配置到 `serializers`：

```ts
import { createStructuredLogger, serializeRequest, serializeResponse } from "@sunx/logger";

const logger = createStructuredLogger({
  serializers: {
    req: serializeRequest,  // 投影 { method, url, headers }，不消费 body 流
    res: serializeResponse, // 投影 { status, statusText, headers }，不消费 body 流
  },
});
// headers 中的 authorization / cookie / x-api-key 会在紧接着的 Stage 5 自动脱敏！
```

---

## 二、4 种内置传输器（Transports）

每个传输器都可以独立配置 `name`、`level` 与 `format`。也就是说，**同一个 Logger 可以一边往控制台打彩色 `debug`，一边把全量 `info+` 扁平 JSON 写进轮转文件，再把 `error` 单独分流到告警文件**。

| 传输器 | 目标 | 默认 `name` | 是否异步刷盘 | 典型场景 |
|---|---|---|---|---|
| `ConsoleTransport` | `process.stdout` / `process.stderr`（或自定义 `console`） | `"console"` | 否（直写流） | 容器 12-Factor 标准输出、本地彩色终端 |
| `FileTransport` | 本地磁盘文件（追加写 + 自动轮转 + 归档清理） | `"file"` | 是（微任务合并 + 串行刷盘） | 宿主机/持久化卷生产日志、独立错误日志文件 |
| `StreamTransport` | Web `WritableStream` 或 Node/Bun 可写流 | `"stream"` | 视底层流而定 | 自定义管道、Socket、gzip 压缩流、子进程采集 |
| `MemoryTransport` | 内存数组 / 环形缓冲 | `"memory"` | 否（零 I/O） | 单元测试断言、调试面板最近 N 条日志缓存 |

### 1. `ConsoleTransport`

遵循 12-Factor 惯例，默认将 `debug` / `info` / `warn` 写入 `process.stdout`，将 `error` 写入 `process.stderr`（可通过 `stderrLevels` 调整）；直接写底层流，避免 `console.log` 二次加引号和多余排版：

```ts
import { ConsoleTransport, jsonFormat, prettyFormat } from "@sunx/logger";

const consoleTransport = new ConsoleTransport({
  name: "stdout",
  level: "debug",
  format: Bun.env.NODE_ENV === "production" ? jsonFormat() : prettyFormat(),
  stderrLevels: ["error"], // 默认 ["error"]；也可设为 ["warn", "error"]
});
```

### 2. `FileTransport`（生产级轮转文件传输器）

`FileTransport` 专为高吞吐生产服务设计，内置四道生产级保护：

- **热路径零阻塞**：`write()` 只把文本压入内存队列，通过 `queueMicrotask` 自动合并同一个事件循环 tick 内的多次写入；队列达到 `highWaterMark`（默认 64 KiB）或到达 `flushIntervalMs`（默认 `1000`ms，定时器已 `.unref()` 不会阻塞进程退出）时，由**单串行排空循环**安全落盘。
- **反压保护（`maxBufferBytes`）**：如果磁盘突然变慢，内存队列不会无限膨胀把进程 OOM 掉。一旦超过 `maxBufferBytes`（默认 16 MiB，必须 `>= highWaterMark`），新日志会被主动丢弃，同时递增只读属性 `transport.droppedCount` 并把 `LoggerTransportError`（`SXL1001`）通知给 `onError`。
- **追加写与 Windows 安全轮转**：以 `"a"` 模式打开活跃文件（重启不截断旧日志）；轮转前**先关闭活跃 `FileHandle` 再执行 `rename()`**，彻底规避 Windows 文件句柄锁定导致重命名失败的问题；首次按序号归档时自动扫描目录已有最大序号，避免重启后线性 `stat()` 探测。
- **灵活轮转与自动清理**：支持按大小（`maxSize` 支持字节整数或 `"512kb"` / `"50mb"` / `"1gb"`，也单独导出了 `parseByteSize()`）、按自然日（`daily: true` + `timezone: "local" | "utc"`，内部缓存当日毫秒边界避免逐行格式化日期）以及 `maxFiles` 自动按最旧优先删除过期归档。

```ts
import { FileTransport, jsonFormat } from "@sunx/logger";

const appFile = new FileTransport({
  name: "app-file",
  path: "./logs/app.log",
  format: jsonFormat(),
  highWaterMark: 64 * 1024,        // 64 KiB 触发立即刷盘
  maxBufferBytes: 16 * 1024 * 1024, // 16 MiB 反压保护上限
  flushIntervalMs: 1000,            // 1 秒定时刷盘（设 0 可禁用定时器）
  mkdir: true,                      // 自动递归创建父目录（默认 true）
  rotate: {
    maxSize: "50mb",
    daily: true,
    timezone: "utc",
    maxFiles: 14,                   // 最多保留 14 份历史归档（不含活跃文件）
  },
  onError: (err) => console.error("FileTransport error:", err),
});

// 常见生产组合：同时配一份只记 error 的独立告警日志
const errorFile = new FileTransport({
  name: "error-file",
  level: "error",
  path: "./logs/error.log",
  format: jsonFormat(),
  rotate: { maxSize: "20mb", daily: true, maxFiles: 30 },
});
```

### 3. `StreamTransport`

同时兼容 Web 标准 `WritableStream<string | Uint8Array>` 与 Node/Bun 可写流（实现 `write()` 即可，支持可选 `flush()` / `end()` / `close()`）。默认 `ownsStream: false`，确保调用 `logger.close()` 时不会越权关闭外部共享流（例如 `process.stdout`）：

```ts
import { StreamTransport, jsonFormat } from "@sunx/logger";

const streamTransport = new StreamTransport({
  name: "custom-pipe",
  stream: customWritableStream,
  format: jsonFormat(),
  encodeUtf8: true,  // 默认 false；传 true 时用 TextEncoder 编码为 UTF-8 Uint8Array
  ownsStream: false, // 默认 false；传 true 时在 close() 中关闭底层流
});
```

### 4. `MemoryTransport`

零 I/O 捕获原始结构化 `LogEntry` 与格式化字符串，既适合单测断言，也适合用 `maxEntries` 做一个有界内存环形缓冲（比如在管理后台 `/debug/recent-logs` 里查看最近 500 条日志）：

```ts
import { MemoryTransport } from "@sunx/logger";

const memory = new MemoryTransport({ maxEntries: 500 });
// 属性：memory.records（{ entry, formatted }[]）、memory.entries、memory.lines、memory.size
// 方法：memory.findByEvent("order.created")、memory.findByLevel("error")、memory.clear()
```

---

## 三、跨异步全链路追踪实战

### 什么是 `AsyncLocalStorage`？（大白话版）

想象一个请求进了你的服务器，经过中间件 → 鉴权 → Controller → OrderService → InventoryService → PaymentClient，中间穿过七八层 `await` 和 `Promise.all`。如果没有异步上下文，为了每条日志都带上 `traceId` 和 `requestId`，你就得把 `ctx` 当参数一路透传给每个函数，代码很快会变得极其啰嗦。

Node/Bun 内置的 **`AsyncLocalStorage` 就像一张贴在请求上的“隐形胸牌”**：你在入口处用 `runWithLogContext({ traceId, spanId, requestId }, fn)` 挂上胸牌后，不管后面经历多少层 `async/await`、定时器还是单例 Service 调用，只要调用 `logger.info(...)`，`@sunx/logger`（默认 `useAsyncContext: true`）就会自动低头看一眼这张胸牌，把 `traceId`、`spanId`、`requestId` 和你中途追加的 `userId` 全部填进日志！

三个核心原语足够覆盖所有手写场景：

- `runWithLogContext(fields, fn)`：开启子作用域（自动浅拷贝继承外层字段并覆盖同名键，子作用域修改绝不污染父作用域）。
- `updateLogContext(fields)`：在当前活跃作用域内**原地补充或删除字段**（例如鉴权中间件验签成功后写入 `{ userId, tenantId }`；把某个键设为 `undefined` 即删除；在作用域外调用安全返回 `false` 不抛错）。
- `getLogContext()`：读取当前活跃上下文对象（作用域外返回 `undefined`）。

### 跨模块一行链路透传器一览

在 Sunx 生态中，你几乎不需要手写 `runWithLogContext()` 样板代码——每个模块都提供了一行接入的透传器，直接打通 HTTP → Queue → Schedule → Email → OpenTelemetry：

| 透传器 | 导入路径 | 接入位置 | 核心行为 |
|---|---|---|---|
| `httpLogging(logger, opts?)` | `@sunx/logger/http` | `app.use(...)` 或 `HttpModule.forRoot({ middleware })` | 自动复用外层 OTel Span 或解析/生成 W3C `traceparent` 与安全 `x-request-id`（默认 `Bun.randomUUIDv7()`），进入 ALS，通过被动 `ctx.onAbort()` 零分配监听超时/断开，回写响应头并输出结构化访问日志；路由内可用 `getRequestTrace(ctx)` / `getRequestLogger(ctx)` 读取 |
| `queueTraceInterceptor(opts?)` | `@sunx/logger/queue` | `QueueModule.forRoot({ interceptors: [...] })` | `onEnqueue` 从 ALS 自动注入 `traceparent` 与 `x-request-id`；`wrapExecution` 还原上游 `traceId`、生成新 `spanId` 并绑定 `queue`/`jobId`/`jobName`/`attempt`（同时覆盖 `@Processor` 与 `registerWorker`） |
| `scheduleTraceWrapper(opts?)` | `@sunx/logger` | `ScheduleModule.forRoot({ wrapExecution })` | 每次定时触发自动开启全新 W3C `traceId`/`spanId`，并绑定 `scheduleId`/`scheduleName`/`runId`/`attempt` |
| `emailTraceHook(opts?)` | `@sunx/logger` | `EmailModule.forRoot({ onBeforeSend })` | 发送前从 ALS 自动附加 `traceparent` 与 `X-Request-Id` 邮件头（大小写不敏感判重，绝不覆盖调用方显式指定的头） |
| `createOtelLogContextProvider(trace)` | `@sunx/observability/otel` | `createStructuredLogger({ contextProviders: [...] })` | 3 行桥接 OpenTelemetry `trace.getActiveSpan()`，返回的 `traceId`/`spanId` 具备最高权威优先级，且会被 `httpLogging()` 自动复用，保证日志与 OTel Span 不分裂 |

:::warning 关于 `queueLoggingObserver()` 的日志去重提示

`@sunx/logger/queue` 还提供了 `queueLoggingObserver(logger, opts?)`，以及适合手动按需包装的 `injectQueueTraceHeaders()`、`runJobWithLogContext()`、`withJobLogContext()`。

需要注意：`QueueManager` 内部已经会向自己的 `logger` 输出失败、重试、死信及 `debug` 生命周期日志。如果你用**同一个 Logger** 挂载 `queueLoggingObserver()`，请通过 `events` 选项只订阅互补事件（例如 `{ events: ["completed"] }`），或者传入一个独立的审计 Logger，避免同一条失败/死信事件重复输出。

:::

### 完整可运行 Demo：一条 `traceId` 无感穿透 HTTP → 鉴权 → 多层异步 Service

下面这段完整代码展示了：外部请求带着 W3C `traceparent` 进入 HTTP 应用后，下游单例 `OrderService` 与 `InventoryService` **完全不接收 `ctx` 参数**，甚至跨越异步等待，打出的所有日志与外发请求头依然共享完全一致的 `traceId`、`spanId`、`requestId` 和鉴权后补上的 `userId`：

```ts
import { defineModule, Injectable, LOGGER, type Logger } from "@sunx/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunx/http";
import {
  createStructuredLogger,
  createTraceparentHeader,
  MemoryTransport,
  updateLogContext,
} from "@sunx/logger";
import { getRequestTrace, httpLogging } from "@sunx/logger/http";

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
    await Bun.sleep(5); // 跨越异步边界，ALS 隐形胸牌依然自动跟随
    this.log.info("Inventory reserved", { event: "inventory.reserved", sku });
    // 需要调外部微服务时，一行生成标准 W3C traceparent 请求头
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
    // 模拟鉴权完成后，原地把当前用户身份挂到隐形胸牌上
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
    ignore: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics",
    exposeRequestIdHeader: true,
    exposeTraceparentHeader: false,
    includeQuery: false, // 默认 false，防止无意把 URL 查询参数里的 token 写进日志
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

// 结果验证：
// 1. response.headers.get("x-request-id") === "req-demo-001"
// 2. memory 捕获的 order.creating、inventory.reserved、http.request.completed 三条日志：
//    全部自动携带 traceId="4bf92f3577b34da6a3ce929d0e0e4736"、requestId="req-demo-001"、userId="usr_42"！
await app.close();
await logger.close();
```

### 一并接入 Queue、Schedule、Email 与 OpenTelemetry

在完整生产应用中，把其他三个模块和 OpenTelemetry 一起接上也只需要几行声明式配置：

```ts
import { trace } from "@opentelemetry/api";
import { defineModule } from "@sunx/core";
import { EmailModule } from "@sunx/email";
import {
  ConsoleTransport,
  createStructuredLogger,
  emailTraceHook,
  jsonFormat,
  scheduleTraceWrapper,
} from "@sunx/logger";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunx/logger/queue";
import { createOtelLogContextProvider } from "@sunx/observability/otel";
import { QueueModule } from "@sunx/queue";
import { ScheduleModule } from "@sunx/schedule";

const logger = createStructuredLogger({
  level: "info",
  transports: [new ConsoleTransport({ format: jsonFormat() })],
  // 桥接 OpenTelemetry 活跃 Span：httpLogging() 也会自动复用它，绝不产生重复 traceId
  contextProviders: [createOtelLogContextProvider(trace)],
});

const AppModule = defineModule({
  name: "FullTraceApp",
  imports: [
    QueueModule.forRoot({
      interceptors: [queueTraceInterceptor()],
      // 如需额外审计已完成/死信任务，使用 events 过滤避免与 QueueManager 内置日志重复
      observers: [queueLoggingObserver(logger, { events: ["completed"] })],
    }),
    ScheduleModule.forRoot({
      wrapExecution: scheduleTraceWrapper(),
    }),
    EmailModule.forRoot({
      from: "no-reply@acme.dev",
      onBeforeSend: emailTraceHook(),
    }),
  ],
});
```

---

## 下一步

- [自定义扩展与契约测试](./custom-extensions) —— 需要把日志发往 Loki / Vector / ClickHouse、采样高频 2xx 访问日志，或自定义格式与序列化器？下一章给出每个扩展点的完整可运行实现与契约测试。
