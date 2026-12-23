---
title: Redis 分布式限流
---

# Redis 分布式限流

进程内的 `MemoryRateLimitStore` 仅在单个进程内生效；当服务部署为多个 Kubernetes Pod 时，把 `rateLimiter()` 的 `store` 替换为 **`RedisRateLimitStore`**（`@sunxjs/resilience/redis`），即可让全部副本共享同一份精准限流配额。

---

## 一、核心设计特性

- **零第三方依赖**：直接驱动 Bun 1.5+ 原生 `Bun.RedisClient`（`send(command, args)`），同时兼容 `ioredis` 风格的 `call(command, ...args)`。
- **单次原子 Lua `EVAL`**：平滑滑动窗口（`SLIDING_WINDOW_LUA`）与令牌桶（`TOKEN_BUCKET_LUA`）均在单条原子 Lua 脚本内完成读取、计算、写回与 `PEXPIRE`，彻底消除跨节点并发竞态。
- **严格的连接所有权边界（`ownsClient`）**：
  - 通过 `client` 传入外部共享连接时，`ownsClient` **默认 `false`**，存储关闭时绝不会误关整个应用共享的 Redis 连接；
  - 通过 `url` 由 `RedisRateLimitStore` 内部新建连接时，`ownsClient` 恒为 `true`，会在 `close()` 时自动清理。

---

## 二、`RedisRateLimitStoreOptions` 配置参考

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `client` | `RedisRateLimitClient` | `undefined` | 复用外部共享的 `Bun.RedisClient` 或 `ioredis` 实例（生产推荐） |
| `url` | `string` | `undefined` | 未传 `client` 时用于创建内部 `Bun.RedisClient` 的连接串 |
| `ownsClient` | `boolean` | 传 `client` 时 `false`；传 `url` 时 `true` | 控制 `store.close()` 是否关闭底层 Redis 连接 |
| `keyPrefix` | `string` | `"sunx:resilience:ratelimit"` | Redis 键命名空间前缀（最终键形如 `${keyPrefix}:${key}`） |
| `clock` | `ResilienceClock` | `systemResilienceClock` | 可注入时钟，便于确定性单元测试 |

---

## 三、生产级接线示例（复用共享 `Bun.RedisClient`）

```ts
import { rateLimiter } from "@sunxjs/resilience";
import { RedisRateLimitStore } from "@sunxjs/resilience/redis";

// 复用整个应用共享的 Bun.RedisClient（也可直接传 ioredis 实例）
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisStore = new RedisRateLimitStore({
  client: sharedRedis,
  ownsClient: false,       // 外部共享连接：停机时由应用统一关闭，store.close() 绝不误关
  keyPrefix: "myapp:rl",   // 最终 Redis Key 形如 "myapp:rl:GET:/orders:203.0.113.10"
});

export const clusterApiLimiter = rateLimiter({
  name: "cluster-api-limit",
  algorithm: "sliding-window", // 也支持 "token-bucket"
  limit: 120,
  window: 60_000,
  store: redisStore,
  ownsStore: false,            // 多个限流器共享同一个 redisStore 时设为 false，由应用统一关闭
  // Redis 抖动降级策略：
  // - "fail-open"（默认）：告警并放行，优先保障业务可用性
  // - "fail-closed"：抛出 ResilienceStoreError (503)，适合强风控/防刷接口
  failureMode: "fail-open",
});
```

---

## 下一步

- [自定义策略与存储](./custom-extensions) —— 编写自定义 `ResiliencePolicy` / `RateLimitStore`。
- [契约测试](./testing) —— 运行 `verifyRateLimitStoreContract()` 验证自定义限流存储。
- [事件与错误](./events-and-errors) —— 查阅完整错误与事件表。
