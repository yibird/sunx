# 跨包约定

本文定义各包共享的最小可观测性契约：错误码、事件名与日志字段。目标是让业务与第三方适配器**按机器可读字段编程**，而不是解析英文消息；同时保持每个包独立，不把具体集成塞进 Core。

## 1. 错误码

### 规则

- 所有框架错误类都暴露只读 `code: string`；`name` 保持类名，消息只用于人类诊断。
- `code` 发布后**不重命名、不复用**。新增错误只能申请新编号；删除的错误编号永久保留。
- 业务代码判断错误走 `code` / `instanceof`，不要匹配 `message`。
- 底层原因放在 `cause`；聚合错误使用 `AggregateError`。
- 业务自定义错误不受编号段限制，但建议使用自己的命名空间前缀；`HttpError` 的 `code` 可由业务覆盖。

### 编号段

| 包 | 前缀 | 范围 | 导出常量 |
|---|---|---|---|
| `@sunx/logger` | `SXL` | `SXL1000`–`SXL1999` | `LOGGER_ERROR_CODES` |
| `@sunx/core` | `SWC` | `SWC2001`–`SWC2999` | `ERROR_CODES` |
| `@sunx/cache` | `SXC` | `SXC3000`–`SXC3999` | `CACHE_ERROR_CODES` |
| `@sunx/schedule` | `SXS` | `SXS4000`–`SXS4999` | `SCHEDULE_ERROR_CODES` |
| `@sunx/http` | `SXH` | `SXH5000`–`SXH5999` | `HTTP_ERROR_CODES` |
| `@sunx/openapi` | `SXO` | `SXO6000`–`SXO6999` | `OPENAPI_ERROR_CODES` |
| `@sunx/storage` | `SXT` | `SXT7000`–`SXT7999` | `STORAGE_ERROR_CODES` |
| `@sunx/queue` | `SXQ` | `SXQ8000`–`SXQ8999` | `QUEUE_ERROR_CODES` |
| `@sunx/email` | `SXE` | `SXE9000`–`SXE9999` | `EMAIL_ERROR_CODES` |
| `@sunx/idempotency` | `SXI` | `SXI10000`–`SXI10999` | `IDEMPOTENCY_ERROR_CODES` |
| `@sunx/resilience` | `SXR` | `SXR11000`–`SXR11999` | `RESILIENCE_ERROR_CODES` |
| `@sunx/rpc` | `SXP` | `SXP12000`–`SXP12999` | `RPC_ERROR_CODES` |

编号段登记在仓库内；新增包先在这里分配段，避免跨包冲突。

## 2. 事件名

事件通过 Core `EventBus` 发布，适用于进程内事实通知，不替代业务消息队列。

### 规则

- 名称是点分隔的稳定标识：`<domain>.<subject>.<action>`，每段 lowerCamelCase，动作使用过去时（`schedule.timedOut`）。
- 不使用 kebab-case、snake_case、空格或本地化文本。
- 每个发布事件名由包导出常量（如 `SCHEDULE_EVENTS`），订阅端优先引用常量。
- 负载是冻结的普通对象；字段使用 camelCase，不复用展示文本。监听器异常由发布方隔离，不能影响主流程。
- 破坏性重命名等同于移除旧名并新增新名；迁移期若必须兼容，应同时发布两个事件并在文档中标注弃用版本。

### 现有事件

| 包 | 常量 | 事件 |
|---|---|---|
| `@sunx/core`（诊断） | 无（诊断 `type`） | `application.state.changed`、`module.compiled`、`provider.instance.created`、`lifecycle.hook.failed` |
| `@sunx/schedule` | `SCHEDULE_EVENTS` | 见包 README |
| `@sunx/queue` | `QUEUE_EVENTS` | `queue.job.*`、`queue.worker.*`（见 `design/queue.md`） |
| `@sunx/idempotency` | `IDEMPOTENCY_EVENTS` | `idempotency.record.*`、`idempotency.store.*`（见 `design/idempotency.md`） |
| `@sunx/resilience` | `RESILIENCE_EVENTS` | `resilience.timeout.*`、`resilience.retry.*`、`resilience.circuit.*`、`resilience.bulkhead.*`、`resilience.rateLimit.*`、`resilience.fallback.*`、`resilience.hedge.*`（见 `design/resilience.md`） |
| `@sunx/rpc` | `RPC_EVENTS` | `rpc.call.*`、`rpc.stream.*`（见 `design/rpc.md`） |

Core 诊断事件的 `type` 使用同一命名规则；诊断不是 EventBus 事件，但字段约定相同。

## 3. 日志

Core `Logger` 是唯一日志出口；包不直接使用 `console`。

### 规则

- 包级 Logger 通过 `packageLogger(logger, "<package>")` 获得稳定的 `package` 字段；自定义 Logger 的 `child()` 失败时自动退回原实例。
- **每条结构化日志都包含 `event`**：稳定点分隔标识，通常与对应事件或失败操作同名；消息文本可以改，`event` 不可改。
- 错误必须作为 `error(message, error, context)` 的第二个参数传入，保留堆栈；不要把错误序列化进上下文字段。
- 上下文字段使用 camelCase、稳定名称：`schedule`、`runId`、`store`、`method`、`path`、`gateway`、`durationMs`、`status` 等。
- 日志是旁路能力：包必须隔离 Logger 抛出的异常，任何日志失败不得改变业务结果。
- 高频路径默认使用 `debug`；可恢复降级用 `warn`；需要人工处理的失败用 `error`。
- 不要在库内配置全局日志级别；级别由应用通过 `ApplicationOptions.logger` / `createLogger()` 决定。

### 最小记录形状

```ts
logger.error("Schedule \"nightly\" failed.", error, {
  package: "schedule",
  event: "schedule.runFailed",
  schedule: "nightly",
  runId: "01J...",
  durationMs: 42,
});
```

`package` 通常来自子 Logger，不必在每次调用重复；`event` 必须显式提供。

## 4. 兼容性

- 错误码、事件名、日志 `event` 与字段名属于公共契约，按 `COMPATIBILITY.md` 的人工评审策略管理。
- 新增字段是兼容变更；重命名或删除字段需要主版本或明确的迁移期。
- 包的公共导出由各自的公共 API 测试固定；新增导出需同步文档与测试。
