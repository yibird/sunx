# `@sunxjs/resilience` 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

- 稳定公共入口仅包含 `package.json` 中声明的 4 个导出路径：
  - `@sunxjs/resilience`（`packages/resilience/index.ts`）：核心策略、管线、`MemoryRateLimitStore`、`ResilienceRegistry`、`ResilienceModule`、错误类型与事件常量（零第三方依赖）。
  - `@sunxjs/resilience/http`（`packages/resilience/src/http/index.ts`）：HTTP 限流/弹性中间件、错误映射与路由元数据装饰器（可选 peer `@sunxjs/http`）。
  - `@sunxjs/resilience/redis`（`packages/resilience/src/stores/redis-rate-limit.ts`）：基于 Bun 原生 `Bun.RedisClient` 或兼容客户端的原子 Lua 分布式限流存储。
  - `@sunxjs/resilience/testing`（`packages/resilience/src/testing/contracts.ts`）：`verifyRateLimitStoreContract()` 限流存储契约测试套件。
- 根入口不导入 `./http`、`./redis` 或 `./testing`。
- 公共运行时导出清单与事件常量由 `test/public-api.test.ts` 固定，无默认导出（`default`）。

## 运行时与资源所有权约定

- 运行时基线为 Bun 1.5.0+。
- 所有内部定时器（超时、退避休眠、排队超时、对冲延时）均调用 `.unref?.()`，避免阻塞进程优雅退出；并严格清理 `AbortSignal` 监听器，避免内存泄漏。
- `RateLimiterPolicy` 默认只关闭自身创建的内存存储；外部注入的 `store` 除非显式传入 `ownsStore: true`，否则不由策略关闭。
- `RedisRateLimitStore` 外部注入 `client` 时默认 `ownsClient: false`，关闭 store 时绝不关闭共享 Redis 连接；仅在内部按 `url` 创建 `Bun.RedisClient` 时托管关闭。

## 错误类型与事件契约

- 调用方应使用 `instanceof` 区分 `@sunxjs/resilience` 导出的 9 个类型化异常类及其结构化字段（如 `timeoutMs`、`policyName`、`state`、`retryAfterMs`、`limit`、`remaining`、`resetAt`、`key`、`reason`、`store`、`operation`）。
- EventBus 事件常量为 `RESILIENCE_EVENTS`，均遵循 `resilience.<subject>.<action>` 过去时命名规范，所有监听器与观测器异常均旁路隔离。
