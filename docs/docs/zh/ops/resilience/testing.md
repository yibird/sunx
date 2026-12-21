---
title: 契约测试
---

# 契约测试

`@sunxjs/resilience/testing` 提供 `verifyRateLimitStoreContract()`，配合可注入的确定性时钟 `ResilienceClock`，可在 0ms 内完整验证自定义限流存储与时间窗口策略。

---

## 一、`RateLimitStore` 契约测试（`@sunxjs/resilience/testing`）

编写完自定义 `RateLimitStore`（接口定义参见 [自定义策略与存储](./custom-extensions)）后，使用 `verifyRateLimitStoreContract()` 一行跑通滑动窗口、令牌桶、Key 隔离、`cost > 1`、`reset()` 与幂等 `close()` 全套契约测试：

```ts
import { verifyRateLimitStoreContract } from "@sunxjs/resilience/testing";
import { SqliteRateLimitStore } from "./sqlite-rate-limit-store.ts";

verifyRateLimitStoreContract("SqliteRateLimitStore", (clock) => ({
  store: new SqliteRateLimitStore({ filename: ":memory:", clock }),
  // verifyRateLimitStoreContract 内部会自动推进传入的虚拟 clock
  advance() {},
}));
```

---

## 二、确定性 `ResilienceClock` 单元测试

向以下组件注入 `{ now: () => fakeNow }`，即可在不等待真实 `setTimeout` 的情况下完成 0ms 确定性时间窗口单元测试：

- `circuitBreaker`
- `RetryBudget`
- `MemoryRateLimitStore`
- `RedisRateLimitStore`

---

## 相关文档

- [自定义策略与存储](./custom-extensions)
- [事件与错误](./events-and-errors)
- [Redis 限流](./redis-rate-limit)
