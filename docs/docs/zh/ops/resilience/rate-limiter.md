---
title: 限流
---

# 限流

`rateLimiter` 用于限制每个用户、租户或 IP 在单位时间内的请求速率，防止恶意刷接口或打爆第三方 API 配额。

**生活类比：景区限流闸机**——限制每个用户、租户或 IP 在单位时间内能通过的请求量，防止恶意刷接口或打爆第三方 API 配额。

## 固定窗口 vs 滑动窗口 vs 令牌桶

常见限流算法有三种，先看清它们的区别再选型：

| 算法 | 原理与特点 | `@sunxjs/resilience` 支持 |
|---|---|---|
| **固定窗口（Fixed Window）** | 把时间切成固定块（如每分钟清零计数）。实现简单，但存在经典的**边界双倍突发漏洞**：用户在 `00:59` 瞬间发 100 次、`01:01` 又发 100 次，2 秒内实际放过 200 次请求。 | **刻意不采用**（避免边界毛刺） |
| **平滑滑动窗口（`"sliding-window"`，默认）** | 仅记录上一窗口与当前窗口计数，按时间流逝权重估算当前滑动区间总量：`prev * weight + curr`。既消灭了 2× 边界突发，又只占 `O(1)` 内存。 | **内置默认算法** |
| **令牌桶（`"token-bucket"`）** | 以固定速率 `refillPerSecond` 往桶里持续注水，桶满上限为 `limit`。平时积攒令牌允许短时突发，长期匀速削峰，还支持 `cost > 1` 按权重扣费（如按 Token 数或批量条数计费）。 | **内置支持** |

## 关键配置与特性

- **双超额模式（`mode`）**：
  - `"reject"`（默认）：超额立即抛出 `RateLimitExceededError`（携带 `limit`、`remaining`、`resetAt`、`retryAfterMs`、`key`）。
  - `"wait"`：在 `maxWaitMs`（默认等于 `windowMs`）内按 `retryAfterMs` 平滑等待配额恢复，并响应调用方 `AbortSignal`；超时仍不足则抛出 `RateLimitExceededError`。
- **可插拔存储与防内存泄漏**：默认自动创建进程内 `MemoryRateLimitStore`（自带 `maxKeys: 10_000` 有界 LRU 淘汰与过期清理，防止高基数攻击打爆内存）；多副本集群可无缝切换为 [`RedisRateLimitStore`](./redis-rate-limit)。
- **存储故障降级（`failureMode`）**：默认 `"fail-open"`（Redis 短暂抖动时记告警并放行，保核心接口可用）；对强计费/风控场景可设为 `"fail-closed"`（存储失败抛出 `ResilienceStoreError`）。

## 运行示例

```ts
// rate-limiter-demo.ts — 运行命令：bun run rate-limiter-demo.ts
import { rateLimiter, RateLimitExceededError } from "@sunxjs/resilience";

// 1) 平滑滑动窗口：每个租户每分钟最多 2 次，超限立刻拒绝
const loginLimiter = rateLimiter({
  name: "login-limit",
  algorithm: "sliding-window",
  limit: 2,
  windowMs: 60_000,
  mode: "reject",
});

await loginLimiter.execute(() => "ok-1", { key: "ip:203.0.113.10" });
await loginLimiter.execute(() => "ok-2", { key: "ip:203.0.113.10" });

try {
  await loginLimiter.execute(() => "ok-3", { key: "ip:203.0.113.10" });
} catch (err) {
  if (err instanceof RateLimitExceededError) {
    console.log("Rejected!", {
      error: err.name,              // "RateLimitExceededError"
      remaining: err.remaining,     // 0
      retryAfterMs: err.retryAfterMs,
    });
  }
}

// 2) 令牌桶 + wait 模式 + 权重扣费（cost > 1）
const llmLimiter = rateLimiter({
  name: "llm-tokens",
  algorithm: "token-bucket",
  limit: 10,             // 桶容量：最多瞬时突发 10 个单位
  windowMs: 1_000,
  refillPerSecond: 10,   // 每秒匀速补充 10 个令牌
  mode: "wait",          // 配额不足时最多等待 500ms
  maxWaitMs: 500,
});

// 一次批量调用消耗 6 个令牌，下一次再消耗 6 个会自动平滑等待 ~200ms 后放行
await llmLimiter.execute(() => "batch-1", { key: "tenant:acme", cost: 6 });
await llmLimiter.execute(() => "batch-2", { key: "tenant:acme", cost: 6 });

await loginLimiter.dispose();
await llmLimiter.dispose();
```

## 下一步

- [分布式 Redis 限流存储](./redis-rate-limit) —— 多 Pod 共享原子 Lua 限流配额。
- [HTTP 入站防护与路由装饰器](./http-protection) —— 通过装饰器和中间件将限流策略挂到 Controller 路由。
- [舱壁隔离](./bulkhead) —— 与限流配合限制下游并发槽位与排队上限。
- [事件与错误](./events-and-errors) —— 查阅 `RateLimitExceededError` 与 `ResilienceStoreError` 的字段定义。
