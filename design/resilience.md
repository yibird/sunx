# `@sunx/resilience` 设计文档与功能规划

> 版本：1.0
> 状态：已定稿并实施
> 包名：`@sunx/resilience`
> 运行时基线：Bun 1.4.4+
> 错误码段：`SXR11000`–`SXR11999`（`RESILIENCE_ERROR_CODES`）

---

## 1. 目标与定位

`@sunx/resilience` 为 Sunx 应用提供生产级、**核心零第三方运行时依赖**的弹性保护（Resilience）基础设施，同时覆盖**服务端入站保护**（HTTP 限流、舱壁并发隔离、路由熔断/超时）与**下游出站调用保护**（外部 HTTP/RPC/数据库调用的重试、熔断、超时、对冲与降级）。

### 与 `@sunx/http` 超时配置的边界与互补

- **`@sunx/http` 已有能力**：`@sunx/http` 已内置入站请求级超时配置：
  - 全局配置：`HttpModule.forRoot({ timeout: 30_000 })`（默认 30,000ms，`0` 关闭；SSE/WebSocket 不受影响）
  - 路由级覆盖：`@Get("/slow", { timeoutMs: 5_000 })` 或 `{ timeoutMs: 0 }`
  - 连接与关闭超时：`server.idleTimeout`（秒）与 `shutdown.timeout`（默认 10,000ms）
  - 超时后自动中止 `ctx.signal` 并返回 `504 Gateway Timeout`。
- **`@sunx/resilience` 的互补能力**：
  - 提供通用的 **`TimeoutPolicy`**（`timeout(...)`），用于任意 Service/RPC/DB/队列任务或作为重试管线中的 **Per-Attempt Timeout（单次尝试超时）**，支持抢占式（`aggressive`）与协作式（`cooperative`）两种超时语义，并与上游 `AbortSignal` 联动。
  - 在 `@sunx/resilience/http` 子路径提供声明式 `@Timeout`、`@RateLimit`、`@CircuitBreaker`、`@Bulkhead`、`@UseResilience` 路由元数据装饰器与统一弹性中间件，不侵入 `@sunx/http` 核心内核。

---

## 2. 功能规划总览

### 2.1 七大核心弹性策略（零依赖根入口 `@sunx/resilience`）

所有策略实现统一接口 `ResiliencePolicy`，每次调用都注入 `ResilienceContext`（含 `signal`、`attempt`、`policyName`），天然支持协作取消与任意嵌套组合：

| 策略 | 工厂函数 / 类 | 核心能力 |
|---|---|---|
| **Timeout（超时）** | `timeout()` / `TimeoutPolicy` | 支持 `aggressive`（超时立即拒绝并吞掉孤立 Promise 拒绝，防 `unhandledRejection`）与 `cooperative`（中止信号并等待清理）；自动联动外层 `AbortSignal`；定时器 `.unref?.()` 不阻塞退出 |
| **Retry（智能重试）** | `retry()` / `RetryPolicy` + `RetryBudget` | 固定/线性/指数退避 + `none`/`full`/`equal`/`decorrelated` 抖动；支持异常与返回值双重重试判定（如 HTTP 503/429）；支持 `retryAfter` 提示；内置 **RetryBudget（重试预算）** 防止级联重试风暴；绝不重试已被调用方中止的请求 |
| **Circuit Breaker（熔断器）** | `circuitBreaker()` / `CircuitBreakerPolicy` | `closed → open → half-open` 状态机；支持**连续失败阈值**、**时间滑动窗口失败率**（环形桶 $O(1)$ 空间 + `minimumCalls` 冷启动保护）与**慢调用率**检测；支持 `halfOpenMaxCalls` 并发探测限制、`halfOpenSuccessThreshold` 恢复门槛、运维级 `isolate()` / `reset()` / `snapshot()` |
| **Bulkhead（舱壁隔离）** | `bulkhead()` / `BulkheadPolicy` | 限制最大并发数 `maxConcurrent`，可选有界 FIFO 等待队列 `maxQueue` 与排队超时 `queueTimeoutMs`；支持排队期间响应 `AbortSignal` 立即退出队列且不泄漏槽位 |
| **Rate Limiter（限流器）** | `rateLimiter()` / `RateLimiterPolicy` | 支持 **Sliding Window Counter**（平滑滑动窗口计数，消除固定窗口边界 2x 突刺）与 **Token Bucket**（令牌桶，支持平滑填充与突发容量）；支持多租户/按 Key 限流；支持 `reject`（快速失败）与 `wait`（出站平滑等待）两种模式；存储可插拔（内存有界 LRU/FIFO + 分布式 Redis） |
| **Fallback（降级回退）** | `fallback()` / `FallbackPolicy` | 失败或命中 `shouldFallback` 时无缝执行同步/异步降级处理（返回缓存兜底/默认值/降级响应），默认不吞掉显式调用方取消 |
| **Hedge（对冲请求）** | `hedge()` / `HedgePolicy` | 面向幂等读场景优化 P99 尾延迟：主请求超过 `delayMs` 未返回时发起最多 `maxHedges` 次备份请求，首个成功即返回并立即 `abort` 其余慢请求 |

### 2.2 策略编排与 DI 托管

- **组合管线**：`compose(...policies)` 与流式 `pipeline(name).use(...).build()`，按外层到内层显式嵌套（推荐顺序：`Fallback → Retry → CircuitBreaker → Bulkhead → RateLimiter → Timeout`）。
- **命名策略注册中心**：`ResilienceRegistry` 统一管理命名策略，提供 `get`、`has`、`register`、`execute`、`snapshots()`（可直接接入 `/health` 与运维面板）以及幂等 `close()` / `[Symbol.asyncDispose]()`。
- **Core DI 集成**：`ResilienceModule.forRoot()` / `ResilienceModule.forRootAsync()`，自动绑定 `LOGGER`（`packageLogger(logger, "resilience")`）、可选 `EVENT_BUS` 与多观测器 `observers`，完整接入 Core 停机生命周期。

### 2.3 按需子路径导出

- `@sunx/resilience`：核心策略、管线、`MemoryRateLimitStore`、`ResilienceRegistry`、`ResilienceModule`、错误码与事件常量（零第三方依赖）。
- `@sunx/resilience/redis`：`RedisRateLimitStore`（零第三方依赖，基于 Bun 原生 `Bun.RedisClient` 或兼容 `send`/`call` 客户端；遵循 `ownsClient` 所有权边界；滑动窗口与令牌桶均使用原子 Lua 脚本）。
- `@sunx/resilience/http`：`httpRateLimit`、`httpResilience`、`resilienceErrorToHttp` 与声明式装饰器 `@UseResilience`、`@RateLimit`、`@CircuitBreaker`、`@Bulkhead`、`@Timeout`（可选 peer `@sunx/http`）。
- `@sunx/resilience/testing`：`verifyRateLimitStoreContract()` 限流存储契约测试套件。

---

## 3. 错误码与事件契约

### 错误码（`RESILIENCE_ERROR_CODES`，`SXR11000`–`SXR11999`）

| 错误码 | 错误类 | 场景 | 默认 HTTP 映射 |
|---|---|---|---|
| `SXR11000` | `ResilienceError` | 弹性保护错误基类 | 500 |
| `SXR11001` | `ResilienceConfigurationError` | 策略参数或模块配置非法 | 500 |
| `SXR11002` | `ResilienceTimeoutError` | 执行超过 `timeoutMs` | 504 Gateway Timeout |
| `SXR11003` | `BulkheadRejectedError` | 并发槽位与等待队列已满或排队超时 | 503 Service Unavailable |
| `SXR11004` | `CircuitOpenError` | 熔断器处于 `open`/`isolated` 或 `half-open` 探测满额 | 503 Service Unavailable |
| `SXR11005` | `RateLimitExceededError` | 超过限流配额（含 `limit`/`remaining`/`resetAt`/`retryAfterMs`） | 429 Too Many Requests |
| `SXR11006` | `ResiliencePolicyNotFoundError` | 注册中心未找到指定名称策略 | 500 |
| `SXR11007` | `ResilienceClosedError` | 注册中心、策略或存储已关闭 | 503 |
| `SXR11008` | `ResilienceStoreError` | 底层限流存储故障 | 503 |

### EventBus 事件（`RESILIENCE_EVENTS`）

- `resilience.timeout.occurred`
- `resilience.retry.attempted`
- `resilience.retry.exhausted`
- `resilience.circuit.opened`
- `resilience.circuit.halfOpened`
- `resilience.circuit.closed`
- `resilience.circuit.isolated`
- `resilience.circuit.rejected`
- `resilience.bulkhead.rejected`
- `resilience.rateLimit.rejected`
- `resilience.fallback.triggered`
- `resilience.hedge.spawned`
