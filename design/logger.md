# `@sunx/logger` 模块设计说明

> 本文定义 `packages/logger` 的架构定位、管线设计、字段契约、脱敏机制、传输器与轮转语义、异步上下文追踪以及 HTTP / Queue 子路径桥接契约。

---

## 1. 定位与边界

- `@sunx/core` 仅维护极简 `Logger` 契约、`LOGGER` Token 与 `createLogger()` 控制台兜底实现。
- `@sunx/logger` 是面向生产环境的结构化日志实现，直接实现 `@sunx/core` 的 `Logger` 接口：将其传入 `createApp(root, { logger })` 或 `HttpFactory.create(root, { logger })` 即可零侵入接管全框架 11 个包的结构化日志。
- 核心入口 `@sunx/logger` 保持**零第三方运行时依赖**（仅使用 Bun / Web / Node 标准能力 `node:async_hooks`、`node:fs`、`node:path`、`crypto`）。
- 跨模块集成采用与 `@sunx/observability` 一致的**可选子路径导出**：
  - `@sunx/logger`：核心日志管线、`AsyncLocalStorage` 上下文、W3C `traceparent` 编解码、内置脱敏/序列化/过滤、扁平 `jsonFormat`、`prettyFormat`、`ConsoleTransport`、`FileTransport`、`StreamTransport`、`MemoryTransport`、`LoggerModule`。
  - `@sunx/logger/http`（可选 peer `@sunx/http`）：HTTP 请求追踪与结构化访问日志中间件 `httpLogging()`、`getRequestTrace()`、`getRequestLogger()`。
  - `@sunx/logger/queue`（可选 peer `@sunx/queue`）：任务链路透传 `injectQueueTraceHeaders()`、`withJobLogContext()`、`runJobWithLogContext()`、`queueLoggingObserver()`。
  - `@sunx/logger/testing`：`createTestLogger()` 与 `verifyLogTransportContract()` 传输器契约测试套件。

---

## 2. 扁平结构与保留字段保护

`jsonFormat()` 输出单行 NDJSON 扁平结构，便于 Loki / ELK / ClickHouse / Datadog 直接索引：

```json
{"timestamp":"2026-12-07T03:00:00.000Z","level":"info","message":"Order created","event":"order.created","package":"orders","traceId":"4bf92f3577b34da6a3ce929d0e0e4736","spanId":"00f067aa0ba902b7","requestId":"0194...","orderId":"ord_1"}
```

### 保留字段与键冲突规则

保留顶层字段固定顺序为：
`timestamp`、`level`、`message`、`event`、`package`、`traceId`、`spanId`、`requestId`、（展开业务上下文）、`error`。

冲突保护策略：
1. **信封字段（`timestamp`、`level`、`message`，以及 `logger.error(msg, err, ctx)` 传入了 `err` 时的 `error`）**：始终由日志信封本身独占，绝不允许业务上下文覆盖。
2. **权威追踪字段（`traceId`、`spanId`、`requestId`）**：当外部 `contextProviders`（如 OpenTelemetry 活跃 Span）或 `AsyncLocalStorage` 作用域已提供这些字段时，它们为权威值，业务上下文中的同名键不得覆盖。若无权威来源，允许业务上下文显式填充合法字符串。
3. **归类字段（`event`、`package`）**：当上下文提供非空字符串时提升至保留槽位；非字符串或空字符串按冲突处理，保证字段类型稳定。
4. **冲突字段处置**：默认策略为 `"prefix"`（默认前缀 `"ctx_"`，若仍冲突则递增后缀 `_1`、`_2`），避免业务数据静默丢失；也可通过 `collisionStrategy: "drop"` 直接丢弃冲突业务字段。冲突字段同样经过脱敏与安全清洗。

---

## 3. 日志处理管线

每条日志按严格确定顺序流经 7 个阶段：

```
Level Gate ─▶ Context Assembly ─▶ Serializers ─▶ Filters ─▶ Mask & Sanitize ─▶ Format ─▶ Transports
```

1. **Level Gate（零分配短路）**：支持根 Logger 动态 `setLevel(level)` 与按包细粒度覆盖 `packageLevels`（子 Logger 实时共享根级动态配置）。低于阈值直接返回，零额外堆分配。
2. **Context Assembly**：合并顺序为 `base` → `AsyncLocalStorage` → `contextProviders`（可 3 行接入 OTel `trace.getActiveSpan()`）→ `child()` 上下文 → 单次调用 `context`。
3. **Serializers**：在脱敏前执行。内置 `serializeError` 完整保留 `name`、`message`、`code`、`stack`、递归 `cause` 链及 `AggregateError.errors`；提供可选 `serializeRequest` / `serializeResponse` 及自定义 `serializers`。
4. **Filters**：`(entry) => LogEntry | undefined` 链式执行；返回 `undefined` 立即丢弃，跳过后续脱敏、格式化与 I/O。
5. **Mask & Sanitize（单趟深遍历）**：
   - 默认启用常见敏感字段脱敏（`password`、`token`、`secret`、`authorization`、`cookie`、`set-cookie`、`apiKey`、`creditCard`、`cvv`、`ssn` 等，支持追加字段、点分/通配路径 `headers.x-api-key` / `users.*.password`、正则与自定义掩码回调）。
   - 使用祖先集合检测真实循环引用（不误判共享引用），限制 `maxDepth`、`maxStringLength`、`maxArrayLength`，安全转换 `BigInt`、`Date`、`RegExp`、`URL`、`Map`、`Set`、`Uint8Array` 与嵌套 `Error`。
6. **Format**：全局默认 `jsonFormat()`，各 Transport 可独立覆盖（例如控制台 `prettyFormat()` + 文件 `jsonFormat()`）。同引用格式化器在单条日志内仅执行一次。
7. **Transports**：支持单端独立 `level`、严格异常隔离（任何 Transport / Filter / Serializer 异常均通过 `onError` 上报，绝不影响主流程或其他 Transport）。

---

## 4. Transports 与文件轮转设计

- **`ConsoleTransport`**：默认写 `process.stdout` / `process.stderr`（`>= error` 走 `stderr`），或可选注入自定义 `console` / 流。
- **`FileTransport`**：
  - 采用 Bun 原生 `Bun.file().writer()`（`FileSink`）配合内部串行异步刷盘队列：热路径 `write()` 同步非阻塞入队，后台合并刷盘并由单队列串行化写入/轮转/关闭操作，杜绝并发轮转竞态与 Windows 文件句柄占用冲突（先 `await sink.end()` 释放句柄再 `rename`）。
  - 支持按大小轮转（`maxSize` 支持字节数或 `"10mb"` 等单位）、按天轮转（`daily` + `local`/`utc` 时区）、两者组合轮转，以及启动时自动检测存量文件大小与跨天归档。
  - `maxFiles` 按最旧优先清理超额历史归档文件，仅匹配本传输器归档命名规则，不误删无关文件。
- **`StreamTransport`**：兼容 Web `WritableStream` 与 Node/Bun `Writable`，默认 `ownsStream: false`（不越权关闭外部流）。
- **`MemoryTransport`**：内存收集已格式化行与结构化 `LogEntry`，支持 `maxEntries` 上限与按 `event`/`level` 检索。

---

## 5. 追踪上下文与跨模块协作

- **内置 `AsyncLocalStorage`**：`runWithLogContext(fields, fn)` 创建隔离的浅拷贝子上下文；`updateLogContext(fields)` 支持在鉴权等中间件内原地追加 `userId`/`tenantId`，全链路单例 Service、Cache、Storage、Email 无需透传 `logger` 参数即可自动附带上下文。
- **W3C `traceparent` 编解码**：严格遵循 W3C Trace Context Level 1（校验版本、拒绝全 0 `traceId`/`spanId`，保留未来版本扩展字段）。
- **与 `@sunx/observability` 协同**：推荐中间件顺序为 `httpTelemetry` → `httpLogging` → 业务中间件。当外层 `httpTelemetry` 已通过 OTel `withSpan` 激活 Span 且 Logger 配置了 OTel `contextProvider`（或 `httpLogging` 配置了 `resolveTrace`）时，`httpLogging` 自动复用外层 `traceId`/`spanId`，确保日志、指标与分布式链路 100% 对齐。
- **优雅关闭**：`StructuredLogger` 实现 `flush()`、`close()` 与 `[Symbol.asyncDispose]()`。建议先 `await app.close()` 再 `await logger.close()`；`LoggerModule.forRoot(logger)` 在 `onApplicationShutdown` 仅执行非破坏性 `flush()`，确保关闭与销毁阶段的日志不丢失。

---

## 6. 错误码段

错误码段 `SXL1000`–`SXL1999` 归属 `@sunx/logger`（`LOGGER_ERROR_CODES`）：

| 错误码 | 错误类 | 语义 |
|---|---|---|
| `SXL1000` | `LoggerConfigurationError` | 日志选项、轮转配置、路径或级别非法 |
| `SXL1001` | `LoggerTransportError` | 传输器写入、刷盘、轮转或关闭失败 |
| `SXL1002` | `LoggerClosedError` | 对已关闭的传输器执行显式受限操作 |
