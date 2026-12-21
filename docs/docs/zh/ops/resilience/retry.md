---
title: 重试与重试预算
---

# 重试与重试预算

`retry` 结合指数退避、随机抖动与 `RetryBudget` 安全恢复瞬时故障，同时避免在下游彻底宕机时引发重试风暴。

**生活类比：礼貌重拨 + 防重拨风暴预算**——电话占线时，每次多等一会儿再打（指数退避），而且每个人把等待时间错开一点（随机抖动），避免所有人整点一起打把交换机打崩；如果整片基站都停电了，就停止无谓重拨（重试预算）。

## Full Jitter 与 RetryBudget 的协同作用

1. **为什么默认用指数退避 + Full Jitter（`jitter: "full"`）？**
   假设下游抖动 1 秒，1000 个请求同时失败。如果大家都用固定延迟或无抖动的指数退避（第 100ms、200ms、400ms），这 1000 个请求会在完全相同的毫秒再次齐刷刷砸向下游，形成“惊群效应（Thundering Herd）”。`jitter: "full"` 会把等待时间均匀随机打散在 `[0, cappedDelay]` 区间内，把尖峰平滑摊开。
2. **为什么生产高流量链路强烈建议配 `RetryBudget`？**
   当下游只是偶发 1% 抖动时，重试能把成功率拉回 99.99%；但当下游**彻底宕机**时，如果每个请求都固定重试 3 次，总流量会瞬间放大成平时的 **3 倍**，让本就濒死的下游彻底起不来。`new RetryBudget(...)`（借鉴 Google SRE 与 Envoy）在滑动时间窗口内把总重试量严格限制在正常请求数的固定比例内（例如 `retryRatio: 0.2`，最多增加 20% 流量），同时通过 `minRetriesPerSecond` 保证低流量时段也有保底重试额度！

## 核心选项一览

- `maxAttempts`：总尝试次数（**包含首次调用**），默认 `3`。
- `backoff`：`"fixed" | "linear" | "exponential"`（默认 `"exponential"`），配合 `baseDelayMs`（默认 `100`）、`maxDelayMs`（默认 `30_000`）、`factor`（默认 `2`）。
- `jitter`：`"none" | "full"`（默认）`| "equal" | "decorrelated"`。也导出了纯函数 `calculateRetryDelay()` 方便单测或复用。
- `shouldRetry`：默认已自动排除 `CircuitOpenError`、`BulkheadRejectedError`、`RateLimitExceededError`、`ResilienceConfigurationError`、`ResilienceClosedError`、`ResiliencePolicyNotFoundError` 与 `AbortError`，绝不会对已熔断或已限流的服务空转重试。
- `shouldRetryResult` & `retryAfter`：即使函数没抛异常（例如 `fetch` 返回了 `429` / `503` `Response`），也可按返回值触发重试，并优先尊重服务端返回的 `Retry-After` 响应头！

## 运行示例

```ts
// retry-demo.ts — 运行命令：bun run retry-demo.ts
import { retry, RetryBudget } from "@sunxjs/resilience";

// 10 秒滑动窗口内，重试流量最多占正常请求的 20%（低流量时每秒至少保留 10 次保底重试）
const paymentRetryBudget = new RetryBudget({
  ttlMs: 10_000,
  retryRatio: 0.2,
  minRetriesPerSecond: 10,
  bucketCount: 10,
});

const gatewayRetry = retry({
  name: "payment-retry",
  maxAttempts: 3,
  backoff: "exponential",
  baseDelayMs: 50,
  maxDelayMs: 2_000,
  factor: 2,
  jitter: "full",
  budget: paymentRetryBudget,
  // 针对 HTTP 429 / 5xx 返回值也能自动重试
  shouldRetryResult: (res) => res instanceof Response && (res.status === 429 || res.status >= 500),
  retryAfter: (_err, res) => {
    if (res instanceof Response) {
      const sec = Number(res.headers.get("retry-after"));
      return Number.isFinite(sec) ? sec * 1_000 : undefined;
    }
    return undefined;
  },
  onRetry: ({ attempt, maxAttempts, delayMs, reason }) => {
    console.log(`Retry #${attempt}/${maxAttempts} in ${delayMs}ms (reason=${reason})`);
  },
});

let attemptCount = 0;
const payload = await gatewayRetry.execute(async ({ attempt }) => {
  attemptCount += 1;
  if (attemptCount < 3) {
    throw new Error(`temporary 503 on attempt ${attempt}`);
  }
  return { ok: true, succeededOnAttempt: attempt };
});

console.log("Result:", payload); // { ok: true, succeededOnAttempt: 3 }
console.log("Budget stats:", paymentRetryBudget.stats());
```

## 下一步

- [超时控制](./timeout) —— 配合单次尝试超时避免每次重试无限挂起。
- [熔断器](./circuit-breaker) —— 当故障持续时停止重拨并快速失败。
- [对冲请求](./hedge) —— 对幂等只读接口通过并发对冲降低 P99 尾延迟。
- [测试](./testing) —— 使用 `calculateRetryDelay()` 与测试工具验证退避与预算行为。
