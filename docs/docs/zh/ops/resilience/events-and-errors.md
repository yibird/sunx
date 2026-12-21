---
title: 事件与错误
---

# 事件与错误

本文提供 `@sunxjs/resilience` 的全部错误类（`ResilienceError`）与 Core `EventBus` 事件（`RESILIENCE_EVENTS`）参考。

---

## 一、错误体系参考（`ResilienceError`）

| 错误类 | 关键附加属性 | 说明 |
|---|---|---|
| `ResilienceError` | `cause?` | `@sunxjs/resilience` 错误基类 |
| `ResilienceConfigurationError` | — | 策略、管线、注册中心或模块选项非法 |
| `ResilienceTimeoutError` | `timeoutMs`、`policyName` | 单次执行超过 `timeoutMs` |
| `BulkheadRejectedError` | `maxConcurrent`、`maxQueue`、`policyName`、`reason` | 并发/队列满额（`"capacity"`）、排队超时（`"queue-timeout"`）或已销毁（`"disposed"`） |
| `CircuitOpenError` | `state`、`retryAfterMs`、`policyName` | 熔断器处于 `"open"` / `"isolated"` 或 `"half-open"` 探针并发满额 |
| `RateLimitExceededError` | `limit`、`remaining`、`resetAt`、`retryAfterMs`、`key`、`policyName` | 超出限流配额 |
| `ResiliencePolicyNotFoundError` | `policyName` | `ResilienceRegistry.get(name)` 未找到指定策略 |
| `ResilienceClosedError` | — | 对已关闭的注册中心、策略或限流存储调用操作 |
| `ResilienceStoreError` | `store`、`operation` | 底层限流存储（如 Redis）执行失败 |

---

## 二、Core `EventBus` 事件参考（`RESILIENCE_EVENTS`）

通过 `ResilienceModule` 注册或手动传入 `eventBus` 后，所有关键动作都会发布强类型 Core 事件（完整类型映射为 `ResilienceEventPayloadMap`）：

| 常量键 | 事件名 | 负载字段 |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | `policy`、`timeoutMs`、`durationMs`、`strategy` |
| `RetryAttempted` | `resilience.retry.attempted` | `policy`、`attempt`、`maxAttempts`、`delayMs`、`reason`（`"error" \| "result"`） |
| `RetryExhausted` | `resilience.retry.exhausted` | `policy`、`attempts`、`budgetDenied` |
| `CircuitOpened` | `resilience.circuit.opened` | `policy`、`from`、`to`、`failureRate?`、`totalCalls?`、`openDurationMs?` |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | `policy`、`from`、`to` |
| `CircuitClosed` | `resilience.circuit.closed` | `policy`、`from`、`to` |
| `CircuitIsolated` | `resilience.circuit.isolated` | `policy`、`from`、`to` |
| `CircuitRejected` | `resilience.circuit.rejected` | `policy`、`state`、`retryAfterMs` |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | `policy`、`active`、`queued`、`maxConcurrent`、`maxQueue`、`reason` |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | `policy`、`key`、`limit`、`remaining`、`retryAfterMs`、`resetAt` |
| `FallbackTriggered` | `resilience.fallback.triggered` | `policy`、`durationMs` |
| `HedgeSpawned` | `resilience.hedge.spawned` | `policy`、`hedgeIndex`、`delayMs` |

---

## 相关文档

- [自定义策略与存储](./custom-extensions)
- [契约测试](./testing)
- [HTTP 防护](./http-protection)
