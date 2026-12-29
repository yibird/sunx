# @sunxjs/logger 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 稳定公共入口仅包含 `package.json` 中声明的 4 个导出路径：
  - `@sunxjs/logger`（`packages/logger/index.ts`）：核心结构化 Logger、管线（Context / Serializers / Filters / Mask & Sanitize）、扁平 `jsonFormat`、`prettyFormat`、W3C `traceparent`、`AsyncLocalStorage` 上下文、零依赖跨模块追踪桥接（`scheduleTraceWrapper()`、`emailTraceHook()`）、4 种内置传输器（`ConsoleTransport`、`FileTransport`、`StreamTransport`、`MemoryTransport`）、标准动态模块 `LoggerModule`（`forRoot` / `forRootAsync`）与错误体系（零第三方运行时依赖）。
  - `@sunxjs/logger/http`（`packages/logger/src/http/index.ts`）：HTTP 请求追踪与访问日志中间件 `httpLogging()`、`getRequestTrace()`、`getRequestLogger()`（可选 peer `@sunxjs/http`）。
  - `@sunxjs/logger/queue`（`packages/logger/src/queue/index.ts`）：异步队列链路透传 `queueTraceInterceptor()`、`injectQueueTraceHeaders()`、`runJobWithLogContext()`、`withJobLogContext()`、`queueLoggingObserver()`（可选 peer `@sunxjs/queue`）。
  - `@sunxjs/logger/testing`（`packages/logger/src/testing/contracts.ts`）：`createTestLogger()` 与 `verifyLogTransportContract()` 契约测试套件。
- 根入口不导入 `@sunxjs/http`、`@sunxjs/queue`、`@sunxjs/schedule`、`@sunxjs/email` 或 `./testing`；`src/` 下其余深路径不属于稳定公共契约。
- 公共运行时导出清单由 `test/public-api.test.ts` 固定，无默认导出（`default`）。

## 运行时与依赖约束

- 运行时基线为 Bun 1.5.0+（依赖 `node:async_hooks`、`node:fs/promises`、`crypto.getRandomValues` 与 `Bun.randomUUIDv7`）。
- 仅依赖 `@sunxjs/core`；`@sunxjs/http` 与 `@sunxjs/queue` 仅作为对应子路径的可选 `peerDependencies`。

## 字段保护、脱敏与旁路隔离语义

- `jsonFormat()` 输出扁平单行 NDJSON，顶层保留字段为 `timestamp`、`level`、`message`、`event`、`package`、`traceId`、`spanId`、`requestId`、`error`。
- 信封字段（`timestamp`、`level`、`message` 及显式传入的 `error`）与权威追踪字段（来自 `contextProviders` 或 `AsyncLocalStorage` 的 `traceId`、`spanId`、`requestId`）**永不被业务上下文覆盖**；冲突业务字段默认以 `ctx_` 前缀（可配置为 `"drop"`）安全隔离输出。
- 默认开启内置敏感字段脱敏（`password`、`token`、`authorization`、`cookie`、`set-cookie`、`apiKey`、`creditCard` 等），并与祖先循环引用检测、最大深度及截断保护在同一趟遍历中完成。
- 所有 `debug()` / `info()` / `warn()` / `error()` 调用严格执行旁路异常隔离：任何 `contextProvider`、`serializer`、`filter`、`format` 或 `transport.write()` 抛错均路由至 `onError` 且绝不抛向业务代码。

## 文件轮转与优雅关闭语义

- `FileTransport` 以追加模式（`"a"`）打开活跃文件，重启不会截断存量日志；轮转前先释放当前文件句柄再执行 `rename`，兼容 Windows 与 POSIX；`maxFiles` 仅清理匹配本传输器归档命名规则的最旧历史文件。
- `FileTransport` 无轮转 Rope 模式的排队缓冲与在途写入（`queued` + `inFlight` + 失败重试积压）均严格按精确 UTF-8 字节数与 `maxBufferBytes` 校对，不会因多字节字符（CJK/Emoji）发生缓冲上限穿透。
- `StructuredLogger` 的 `child()` 与 `template()` 实例通过 `WeakRef` 注册以支持运行期动态 `setLevel()` / `setPackageLevel()` / `close()` 重绑定；同时通过 `FinalizationRegistry` 自动回收失活条目（无 `FinalizationRegistry` 环境降级为有界渐进清理），并在 `close()` 后清空注册表，避免短生命周期子实例无限累积。
- `StructuredLogger` 提供幂等 `close()`、`dispose()`、`flush()` 与 `[Symbol.asyncDispose]()`；`LoggerModule` 为标准动态模块类（`forRoot()` / `forRootAsync()`），默认在停机与销毁钩子仅执行非破坏性 `flush()`（`closeOnDestroy` 默认 `false`），确保关闭与销毁阶段不丢日志。

## 错误类型契约

调用方应使用 `instanceof` 判断 `@sunxjs/logger` 导出的类型化异常（`LoggerError`、`LoggerConfigurationError`、`LoggerTransportError`、`LoggerClosedError`），不要解析人类可读消息。
