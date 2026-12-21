---
title: 降级兜底
---

# 降级兜底

`fallback` 在下游熔断、超时或网络异常时返回缓存快照或安全默认值，避免用户直接看到 `500` 错误。

**生活类比：汽车备胎 / 兜底方案**——当推荐引擎挂了、汇率服务熔断了，用户并不想看到冰冷的 `500 Internal Server Error`。通过 `fallback` 返回一份陈旧缓存、热门榜单或异步补偿占位，就能保住核心体验。

## 关键设计细节

- **选择性降级（`shouldFallback`）**：不要盲目兜底所有错误！例如用户传了非法参数抛出的 `ValidationError` 应该直接返回 400，只对 `CircuitOpenError`、`ResilienceTimeoutError` 或网络故障降级。
- **默认尊重调用方取消（`fallbackOnAbort: false`）**：如果浏览器已经断开连接或上游主动中止了 `signal`，`fallback` 默认直接透传取消异常，绝不做无用功。
- **函数简写与强类型**：支持直接传 `fallback((err, ctx) => defaultValue)`，也支持完整配置对象 `fallback<Quote>({ handler, shouldFallback, onFallback })`。

## 运行示例

```ts
// fallback-demo.ts — 运行命令：bun run fallback-demo.ts
import { CircuitOpenError, fallback, ResilienceTimeoutError } from "@sunxjs/resilience";

interface FxQuote {
  readonly pair: string;
  readonly rate: number;
  readonly stale: boolean;
}

class InvalidCurrencyError extends Error {}

const quoteFallback = fallback<FxQuote>({
  name: "fx-quote-fallback",
  // 只在熔断或超时时降级；参数校验错误继续向上抛出
  shouldFallback: (err) =>
    err instanceof CircuitOpenError || err instanceof ResilienceTimeoutError,
  handler: (_err, _ctx) => ({
    pair: "USD/CNY",
    rate: 7.2,
    stale: true,
  }),
  onFallback: ({ policy, durationMs }) => {
    console.log(`[fallback] ${policy} served stale quote in ${durationMs}ms`);
  },
});

// 1) 遇到超时 -> 返回类型安全的兜底汇率
const degraded = await quoteFallback.execute<FxQuote>(() =>
  Promise.reject(new ResilienceTimeoutError(500, "fx-upstream")),
);
console.log("Degraded quote:", degraded); // { pair: "USD/CNY", rate: 7.2, stale: true }

// 2) 遇到业务参数错误 -> 不触发降级，原样抛出
try {
  await quoteFallback.execute<FxQuote>(() => Promise.reject(new InvalidCurrencyError("bad pair")));
} catch (err) {
  console.log("Passed through:", (err as Error).message); // "bad pair"
}
```

## 下一步

- [熔断器](./circuit-breaker) —— 当断路器打开时结合降级实现无缝兜底。
- [超时控制](./timeout) —— 捕获 `ResilienceTimeoutError` 并返回备用结果。
- [自定义扩展](./custom-extensions) —— 编写自定义策略并与 `fallback` 组合使用。
- [事件与错误](./events-and-errors) —— 监控降级触发频率与耗时指标。
