# `@sunxjs/resilience`

基于 Bun + TypeScript 的零第三方运行时依赖弹性保护基础设施，原生集成 `@sunxjs/core` DI、日志与事件总线，可选通过子路径集成 `@sunxjs/http` 与分布式 Redis（`Bun.RedisClient`）。

## 导出路径

- `@sunxjs/resilience`：七大核心弹性策略（Timeout、Retry + RetryBudget、CircuitBreaker、Bulkhead、RateLimiter、Fallback、Hedge）、组合管线（`compose` / `pipeline`）、`MemoryRateLimitStore`、`ResilienceRegistry`、`ResilienceModule`（零第三方依赖）。
- `@sunxjs/resilience/redis`：`RedisRateLimitStore`（基于 Bun 原生 `Bun.RedisClient` 或兼容 `send`/`call` 客户端的原子 Lua 分布式限流存储）。
- `@sunxjs/resilience/http`：`httpRateLimit`、`httpResilience`、`resilienceErrorToHttp` 与声明式装饰器 `@UseResilience`、`@RateLimit`、`@CircuitBreaker`、`@Bulkhead`、`@Timeout`。
- `@sunxjs/resilience/testing`：`verifyRateLimitStoreContract()` 限流存储契约测试套件。

## 快速开始（Service / 出站调用保护）

```ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  bulkhead,
  circuitBreaker,
  fallback,
  pipeline,
  ResilienceModule,
  ResilienceRegistry,
  retry,
  timeout,
} from "@sunxjs/resilience";

const resilienceModule = ResilienceModule.forRoot({
  policies: {
    paymentApi: (hooks) =>
      pipeline("payment-api")
        .use(
          fallback({ ...hooks, handler: () => ({ status: "queued" }) }),
          retry({ ...hooks, maxAttempts: 3, baseDelayMs: 100, jitter: "full" }),
          circuitBreaker({ ...hooks, failureRateThreshold: 0.5, minimumCalls: 10, openDurationMs: 15_000 }),
          bulkhead({ ...hooks, maxConcurrent: 20, maxQueue: 50 }),
          timeout({ ...hooks, timeoutMs: 3_000 }),
        )
        .build(),
  },
});

@Injectable(ResilienceRegistry)
class PaymentService {
  constructor(private readonly resilience: ResilienceRegistry) {}

  charge(orderId: string) {
    return this.resilience.execute("paymentApi", async ({ signal }) => {
      const res = await fetch(`https://pay.example.com/orders/${orderId}`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    });
  }
}

const app = createApp(defineModule({ imports: [resilienceModule], providers: [PaymentService] }));
await app.init();
```

## HTTP 入站弹性保护（`@sunxjs/resilience/http`）

`@sunxjs/http` 已内置全局与路由级超时配置（`HttpModule.forRoot({ timeout: 30_000 })` 与 `@Get("/slow", { timeoutMs: 5_000 })`）。`@sunxjs/resilience/http` 在此之上通过标准中间件与路由元数据提供限流、熔断、舱壁并发限制与装饰器级超时：

```ts
import { Controller, Get } from "@sunxjs/http";
import { Bulkhead, CircuitBreaker, httpResilience, RateLimit, Timeout } from "@sunxjs/resilience/http";

@Controller("/api")
class ApiController {
  @Get("/search")
  @RateLimit({ limit: 60, windowMs: 60_000 })
  @Bulkhead({ maxConcurrent: 20, maxQueue: 10 })
  @CircuitBreaker({ failureThreshold: 5, openDurationMs: 30_000 })
  @Timeout(5_000)
  async search() {
    return { items: [] };
  }
}
```

挂载 `httpResilience({ registry })` 后，超限/熔断/舱壁满载/超时会自动映射为标准 `429` / `503` / `504` 并附加 `Retry-After` 与 `RateLimit-*` 响应头。

## 分布式 Redis 限流（`@sunxjs/resilience/redis`）

```ts
import { rateLimiter } from "@sunxjs/resilience";
import { RedisRateLimitStore } from "@sunxjs/resilience/redis";

const sharedRedis = new Bun.RedisClient("redis://127.0.0.1:6379");
const store = new RedisRateLimitStore({
  client: sharedRedis, // 默认 ownsClient: false，关闭策略时不会误关共享连接
  keyPrefix: "myapp:rl",
});

const limiter = rateLimiter({
  name: "api-global",
  algorithm: "sliding-window",
  limit: 100,
  windowMs: 60_000,
  store,
  failureMode: "fail-open",
});
```

## 开发与测试

```sh
bun --cwd packages/resilience run typecheck
bun --cwd packages/resilience test
bun --cwd packages/resilience test:coverage
bun --cwd packages/resilience run example
```
