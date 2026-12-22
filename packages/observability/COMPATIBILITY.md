# @sunxjs/observability 兼容性说明

**状态：pre-1.0。当前不承诺 semver。** 本文定义可观测性桥接包与零依赖适配器的公共契约、指标与属性语义及明确不包含的能力。

## 公共入口

受兼容性保护的公共入口为：

- 包根入口 `@sunxjs/observability`（`packages/observability/index.ts`）
- 子路径入口：
  - `@sunxjs/observability/http`（`packages/observability/src/http.ts`）
  - `@sunxjs/observability/cache`（`packages/observability/src/cache.ts`）
  - `@sunxjs/observability/schedule`（`packages/observability/src/schedule.ts`）
  - `@sunxjs/observability/storage`（`packages/observability/src/storage.ts`）
  - `@sunxjs/observability/queue`（`packages/observability/src/queue/index.ts`）
  - `@sunxjs/observability/email`（`packages/observability/src/email.ts`）
  - `@sunxjs/observability/otel`（`packages/observability/src/otel/index.ts`）
  - `@sunxjs/observability/prometheus`（`packages/observability/src/prometheus/index.ts`）

除上述声明的 `exports` 子路径外，其他 `src/` 深路径（例如 `src/telemetry.ts` 中的内部工具）均不属于稳定契约。公共运行时导出由 `test/public-api.test.ts` 固定：

- 根入口：`safeTelemetry`、`httpTelemetry`、`cacheTelemetry`、`scheduleTelemetry`、`storageTelemetry`、`queueTelemetry`、`queueEventsTelemetry`、`emailTelemetry`；
- 子路径专用适配器：
  - `@sunxjs/observability/otel`：`createOtelTelemetry`、`createOtelLogContextProvider`；
  - `@sunxjs/observability/prometheus`：`createPrometheusTelemetry`、`DEFAULT_PROMETHEUS_BUCKETS`、`PROMETHEUS_CONTENT_TYPE`；
- 公共类型包含 `Telemetry`、`TelemetrySpan`、`TelemetrySpanKind`、`TelemetryStartSpanOptions`、`TelemetryAttributes`、`TelemetryAttributeValue`、`HttpTelemetryOptions`、`CacheTelemetryOptions`、`StorageTelemetryOptions`、`QueueTelemetryOptions`、`EmailTelemetryOptions`、`OtelTelemetryOptions`、`OtelLogTraceContext`（及相关 `Otel*Like` 结构化接口）、`PrometheusTelemetryOptions`、`PrometheusTelemetry`。

新增、删除或重命名公共导出必须同步更新 `test/public-api.test.ts` 与本文档。使用子路径导入可避免按根入口一次性加载未使用的兄弟包（例如仅导入 `@sunxjs/observability/http` 时不会加载 `@sunxjs/schedule` 或 `@sunxjs/email`）。

## Telemetry 契约与异常隔离

- `Telemetry` 的所有成员（`startSpan?`、`withSpan?`、`extractContext?`、`injectContext?`、`counter?`、`histogram?`）均为可选：
  - `startSpan?(name, attributes?, options?: TelemetryStartSpanOptions): TelemetrySpan | undefined` 支持可选 `parentContext`（上游提取的分布式追踪上下文）与 `kind`（`"server" | "client" | "producer" | "consumer" | "internal"`）；
  - `extractContext?(headers: Headers): unknown` 从入站 HTTP 头提取上游追踪上下文；
  - `injectContext?(carrier: Headers | Record<string, string>): void` 将当前活跃追踪上下文写入出站载体；
- `TelemetrySpan` 的 `setAttributes?`、`recordError?` 可选，`end(attributes?)` 必填且桥接层保证每个 Span 最多调用一次 `end()`。
- 属性值类型限定为 `string | number | boolean | undefined`，遵循低基数约定，绝不把原始业务 Key、完整 URL 或用户隐私数据（如邮箱地址）作为指标标签。
- `safeTelemetry(run)` 同时隔离同步异常与异步 Promise / Thenable rejection（附着静默 `.catch()` 防止 `unhandledRejection`），并作为公共工具导出供自定义适配器复用。
- 适配器抛错、返回 rejected Promise 或在 `withSpan` 中忘记调用 `run()`，均不会破坏业务请求、缓存操作、定时任务调度、存储操作、队列消费或邮件发送。

## HTTP 桥接（`httpTelemetry`）

- 分布式追踪传播：当适配器实现 `extractContext` 且请求上下文存在 `ctx.headers` 时，通过 `safeTelemetry()` 提取 `parentContext`，并以 `{ parentContext, kind: "server" }`（未提取到时为 `{ kind: "server" }`）调用 `telemetry.startSpan?.(...)`，确保跨服务调用（如 W3C `traceparent`）无缝继承上游 `traceId`。
- 指标：
  - `http.server.requests`（Counter）：所有结算请求均递增（含正常响应、抛出 `HttpError`、抛出未知异常、超时/中止），保证错误率 `errors / requests` 口径一致。
  - `http.server.errors`（Counter）：仅在 5xx 响应（`status >= 500`）、5xx `HttpError`、非 `HttpError` 未知异常或请求超时（`timeout`）时递增；4xx 客户端错误（含 `ErrorFilter` 映射的 422 与未匹配 404）及普通客户端中止不计入服务端错误。
  - `http.server.duration`（Histogram，毫秒）：单调时钟计算并钳制为非负数（`>= 0`）。
- Span：默认名 `http.server.request`（可通过 `options.spanName` 覆盖）；结束前始终同时调用 `span.setAttributes?.(attributes)` 与 `span.end(attributes)`，兼容忽略 `end()` 参数的 OpenTelemetry 适配器。
- 属性：
  - `http.request.method`：HTTP 方法名；
  - `http.route`：低基数路由模板，缺失或为空时降级为 `"<unmatched>"`；
  - `http.response.status_code`：返回 `Response`、抛出 `HttpError` 或以 `HttpError` 原因中止时写入；
  - `http.response.outcome`：`success`（<400）、`client_error`（4xx）、`server_error`（5xx）、`error`（非 `HttpError` 异常）、`timeout`（`HttpError(408/504)` 或 `TimeoutError` 中止）、`aborted`（其他信号中止）。
- `options.ignore?.(ctx)` 返回 `true` 时跳过观测直接透传 `next()`；回调自身抛错会被隔离并按不忽略处理。
- 优先使用 `@sunxjs/http` 被动式 `ctx.onAbort(listener)` 订阅超时/取消事件（快路径绝不提前触发 `ctx.signal` 实例化 `AbortController`）；在缺少 `onAbort` 的精简 Mock 上下文中自动回退到 `ctx.signal` 监听，并在 `finally` 中清理订阅。
- 可选 `telemetry.withSpan?.(span, run)` 用于在异步上下文中激活当前 Span（例如 OpenTelemetry `context.with`）。

## Cache 桥接（`cacheTelemetry`）

- 指标：`cache.operations`、`cache.errors`、`cache.operation.duration`（毫秒，忽略负数与非有限值）。
- 属性：`cache.operation`、`cache.outcome`；可通过第二参数 `options?: CacheTelemetryOptions` 附加 `namespace`（映射为 `cache.namespace`，空字符串忽略）与自定义低基数 `attributes`（内置 `cache.*` 与 `error.type` 不被覆盖）。
- 当 `observation.outcome === "error"` 且 `observation.error` 为异常对象（如 `@sunxjs/cache` 的 `CacheError` 子类 `CacheStoreError`）时，`cache.errors` 自动附加 `error.type` 属性。
- 不记录业务 Key，且保持零运行时导入 `@sunxjs/cache` 值模块（仅类型依赖）。

## Schedule 桥接（`scheduleTelemetry`）

- 通过 `SCHEDULE_EVENTS` 常量订阅 Core `EventBus` 事件；返回的取消订阅函数严格幂等。
- 指标：
  - `schedule.runs`（Counter）：`schedule.id`（缺失或空字符串降级为 `"<unknown>"`）、`schedule.outcome`（`succeeded` / `failed` / `timedOut` / `skipped`）；`skipped` 事件负载携带非空字符串 `reason` 时附加 `schedule.skip.reason`。
  - `schedule.run.duration`（Histogram，毫秒）：仅记录非负有限毫秒数；`ScheduleTimedOut` 优先使用 `durationMs`，缺失时回退到 `timeout`。
  - `scheduler.lifecycle`（Counter）：`scheduler.action`（`started` / `stopping` / `stopped`）。

## Storage 桥接（`storageTelemetry`）

- 实现 `@sunxjs/storage` 的 `StorageObserver` 契约，且保持零运行时导入 `@sunxjs/storage` 值模块（仅类型依赖）。
- 指标：`storage.operations`、`storage.errors`、`storage.operation.duration`（毫秒，忽略负数与非有限值）、`storage.operation.bytes`（字节，仅在观测携带非负有限 `bytes` 时记录）。
- 属性：`storage.operation`、`storage.driver`（缺失或空字符串降级为 `"<unknown>"`）、`storage.outcome`（`success` / `miss` / `error`）；可通过第二参数 `options?: StorageTelemetryOptions` 附加 `disk`（映射为 `storage.disk`，空字符串忽略）与自定义低基数 `attributes`（内置 `storage.*` 与 `error.type` 不被覆盖）。
- 当 `observation.outcome === "error"` 且 `observation.error` 为异常对象（如 `@sunxjs/storage` 的 `StorageError` 子类 `StorageNotFoundError`）时，`storage.errors` 自动附加 `error.type` 属性。
- 绝不记录原始对象 Key。

## Queue 桥接（`queueTelemetry` / `queueEventsTelemetry`）

- 提供两条可观测性通道：
  - `queueTelemetry(telemetry, options?)`：实现 `QueueObserver` 契约，适合挂载在 `QueueModule.forRoot({ observers: [...] })` 或 `createQueueManager({ observers: [...] })`；可访问 `observation.error` 并提取异常类名作为 `error.type`（如 `QueueTimeoutError`）。
  - `queueEventsTelemetry(events, telemetry, options?)`：通过 `QUEUE_EVENTS` 常量订阅全部 9 类 Core `EventBus` 事件（含 Worker 生命周期），返回的取消订阅函数严格幂等。
- 指标：
  - `queue.jobs`（Counter）：所有任务观测/事件均递增；属性包含 `queue.name`、`queue.job`（缺失或空字符串降级为 `"<unknown>"`）、`queue.outcome`（`enqueued` / `started` / `completed` / `retrying` / `failed` / `deadLettered` / `timedOut`）。
  - `queue.job.duration`（Histogram，毫秒）：仅记录非负有限毫秒数；在 `queueEventsTelemetry` 中，`JobTimedOut` 优先使用 `durationMs`，缺失时回退到 `timeout`。
  - `queue.job.delay`（Histogram，毫秒）：在 `retrying` 时记录所有非负有限退避毫秒数（含 `0`），在 `enqueued` 时仅记录正数 `delayMs > 0`（避免非延迟任务的 `0` 稀释延迟分布）。
  - `queue.errors`（Counter）：在 `failed` / `deadLettered` / `timedOut` 时递增；错误对象携带异常类名时自动附加 `error.type`。
  - `queue.worker.lifecycle`（Counter，由 `queueEventsTelemetry` 记录）：属性包含 `queue.name`、`queue.worker.action`（`started` / `stopped`），按需附加 `queue.driver`（优先 `options.driver`，否则取事件负载中的非空 `driver`）。
- 均支持可选 `QueueTelemetryOptions`（`driver` 映射为 `queue.driver`，空字符串忽略；自定义低基数 `attributes` 不会覆盖内置 `queue.*` 与 `error.type`），且绝不记录 `jobId` 或任务负载。

## Email 桥接（`emailTelemetry`）

- 实现 `@sunxjs/email` 的 `EmailObserver` 契约，且保持零运行时导入 `@sunxjs/email` 值模块（仅类型依赖）。
- 指标：
  - `email.operations`（Counter）：所有邮件操作（`send` / `sendBatch` / `verify` / `close`）均递增；
  - `email.errors`（Counter）：仅在 `outcome === "error"` 时递增；
  - `email.duration`（Histogram，毫秒）：记录非负有限耗时；
  - `email.recipients`（Counter）：按观测快照的 `recipientCount` 累计收件人总数（仅正有限数）。
- 属性：`email.operation`、`email.outcome`，按需附加 `email.transport`（优先非空 `options.transport`，否则取观测对象上的非空 `transport`）、`email.template`（优先观测对象上的非空 `template`，否则取非空 `options.template`）、`error.type`（失败且错误对象为异常类实例，如 `EmailTransportError`）以及自定义低基数 `attributes`（内置 `email.*` 与 `error.type` 优先级更高）。
- 严格禁止将收件人/发件人邮箱地址、主题或正文等 PII 写入任何指标标签；所有遥测回调均由 `safeTelemetry()` 隔离。

## OpenTelemetry 适配器（`@sunxjs/observability/otel`）

- 零第三方运行时依赖：通过结构化 TypeScript 接口接收调用方注入的 `@opentelemetry/api` 实例（`tracer`、`meter`、`context`、`trace`、`propagation`、`SpanStatusCode`），未安装 `@opentelemetry/api` 时不会导致导入或构建失败。
- `createOtelTelemetry(options?)` 按传入组件按需暴露 `Telemetry` 方法：
  - `startSpan`：映射 `SpanKind`（`internal=0`、`server=1`、`client=2`、`producer=3`、`consumer=4`）、透传 `parentContext`、清理 `undefined` 属性，并去重同引用的 `setAttributes` + `end(attrs)` 调用；`recordError` 同时调用 `recordException` 与 `setStatus({ code: ERROR, message })`；
  - `withSpan`：通过 `trace.setSpan` 与 `context.with` 激活当前 Span，优先基于关联的 `parentContext` 保留上游 `baggage` 等上下文；
  - `extractContext` / `injectContext`：内置大小写不敏感 Web `Headers` getter 以及支持 `Headers` 和 `Record<string, string>` 的 setter；
  - `counter` / `histogram`：按指标名缓存底层 OTel Instrument。
- `createOtelLogContextProvider(traceApi)`：返回可直接接入 `@sunxjs/logger` `contextProviders` 的函数，存在有效活跃 Span 时返回 `{ traceId, spanId }`，过滤全零无效上下文并隔离异常。

## Prometheus 适配器（`@sunxjs/observability/prometheus`）

- 零第三方运行时依赖的内存指标注册表与 Prometheus text exposition 0.0.4 渲染器。
- `createPrometheusTelemetry(options?)` 返回扩展 `Telemetry` 的 `PrometheusTelemetry`（提供 `counter`、`histogram`、`render()`、`reset()`、`createHandler()`）：
  - `createHandler()` 返回 `() => Response`，响应头固定包含 `Content-Type: text/plain; version=0.0.4; charset=utf-8` 与 `Cache-Control: no-store`；
  - 默认直方图分桶边界为 `DEFAULT_PROMETHEUS_BUCKETS`（`[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]` 毫秒），支持通过 `buckets` 全局覆盖与 `histogramBuckets` 按指标名覆盖；
  - 自动清洗非法指标名与标签名（如 `.` / `-` → `_`，数字前缀补 `_`），严格转义标签值中的 `\`、`"`、`\n`，并在直方图中保护保留标签 `le`；
  - 指标族、时间序列与标签键均按码点字典序确定性输出，同名指标出现 Counter / Histogram 类型冲突时静默忽略以保证导出格式合法；
  - 可选 `maxSeries` 全局基数上限在达到阈值后丢弃新增标签组合（保留已有序列更新），防止标签爆炸导致 OOM，`reset()` 可清空全部序列并恢复配额。

## 明确不内置

本包零第三方运行时依赖，不内置 OpenTelemetry SDK、OTLP 网络 Exporter、采样器、Pushgateway 客户端或后台批量上报管线；这些属于具体观测后端 SDK 或运维基础设施层的职责。
