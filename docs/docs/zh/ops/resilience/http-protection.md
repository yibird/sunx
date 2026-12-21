---
title: HTTP 装饰器与中间件
---

# HTTP 装饰器与中间件

`@sunxjs/resilience/http` 提供 **2 个全局中间件**、**5 个声明式装饰器**与 **1 个标准错误映射函数**，自动把 HTTP 请求的 `ctx.signal` 联动到所有弹性策略，并按路由 `WeakMap` 缓存编译后的组合管线（运行时零重复组装开销）。

---

## 一、5 个声明式装饰器与组合顺序

以下装饰器既可标注在 `@Controller` 类上（作用于整个控制器），也可标注在单个路由方法上：

| 装饰器 | 接受参数 | 作用 |
|---|---|---|
| `@UseResilience(policyOrName)` | `string \| PolicyKey \| ResiliencePolicy` | 绑定 `ResilienceRegistry` 中的命名策略、强类型 `createPolicyKey()` 键或内联策略实例 |
| `@RateLimit(options)` | `RateLimiterOptions \| RateLimiterPolicy` | 为路由声明独立或共享的限流规则 |
| `@CircuitBreaker(options)` | `CircuitBreakerOptions \| CircuitBreakerPolicy` | 为路由声明熔断器 |
| `@Bulkhead(options)` | `BulkheadPolicyOptions \| BulkheadPolicy` | 为路由声明并发舱壁限制 |
| `@Timeout(options)` | `number \| TimeoutPolicyOptions \| TimeoutPolicy` | 为路由声明弹性超时（与 `@sunxjs/http` 内置 `timeoutMs` 互补） |

当同一路由同时配置全局策略与多个装饰器时，`httpResilience()` 自动按**由外向内**固定顺序组合并缓存：

```text
全局 options.policy  →  @UseResilience  →  @RateLimit  →  @CircuitBreaker  →  @Bulkhead  →  @Timeout  →  Handler
```

---

## 二、两个中间件的分工与配置选项

| 中间件 | 核心分工 | 常用配置选项 |
|---|---|---|
| `httpRateLimit(options)` | 专用入站限流中间件；**即使是正常放行（2xx）也会回写配额响应头** | `limiter`（必填）、`headers`（默认 `"standard"`）、`keyGenerator`（默认 `defaultHttpRateLimitKey`）、`cost: (ctx) => number`（动态计费）、`skip(ctx)`、`onRejected(ctx, decision)` |
| `httpResilience(options)` | 统一弹性中间件；自动发现路由装饰器并从 `ResilienceRegistry` 解析命名策略 | `registry`、`policy`（全局默认策略）、`headers`（默认 `"standard"`）、`keyGenerator`、`skip(ctx)`、`mapErrors`（默认 `true`） |

二者默认均使用 `defaultHttpRateLimitKey(ctx)` 提取限流键：`${ctx.method}:${route}:${ip}`（优先读取 `ctx.ip`，依次回退 `x-forwarded-for` 首个 IP、`x-real-ip` 与 `"anonymous"`）。

---

## 三、标准限流响应头与 HTTP 错误映射

### 1. 限流响应头风格（`RateLimitHeaderStyle`）

| `headers` 选项 | 正常放行响应头 | 超限拒绝额外附加 |
|---|---|---|
| `"standard"`（默认） | `ratelimit-limit`、`ratelimit-remaining`、`ratelimit-reset`（剩余秒数，IETF 标准） | `retry-after`（向上取整秒，最小 `1`） |
| `"legacy"` | `x-ratelimit-limit`、`x-ratelimit-remaining`、`x-ratelimit-reset`（Unix 秒级时间戳） | `retry-after` |
| `"both"` | 同时输出 `"standard"` 与 `"legacy"` 两套响应头 | `retry-after` |
| `"none"` | 不附加配额头 | 超限时仍附加 `retry-after` |

### 2. 标准错误映射：`resilienceErrorToHttp(error, headerStyle?)`

`httpResilience()` 与 `httpRateLimit()` 内部均调用 `resilienceErrorToHttp()` 将弹性异常映射为标准 `@sunxjs/http` `HttpError`（非弹性错误返回 `undefined`，可在自定义 `ErrorFilter` 中复用）：

| 弹性错误类 | HTTP 状态码 | 自动附加响应头 |
|---|---|---|
| `RateLimitExceededError` | `429 Too Many Requests` | `RateLimit-*`（按 `headers` 风格）+ `Retry-After` |
| `CircuitOpenError` | `503 Service Unavailable` | `Retry-After`（按 `retryAfterMs` 向上取整秒） |
| `BulkheadRejectedError` | `503 Service Unavailable` | `Retry-After: 1` |
| `ResilienceTimeoutError` | `504 Gateway Timeout` | — |
| `ResilienceStoreError` / `ResilienceClosedError` | `503 Service Unavailable`（`expose: false`） | — |

---

## 四、完整示例：HTTP Controller 装饰器 + 全局中间件

```ts
import { defineModule } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule, Post } from "@sunxjs/http";
import {
  bulkhead,
  pipeline,
  rateLimiter,
  ResilienceModule,
  ResilienceRegistry,
  timeout,
} from "@sunxjs/resilience";
import {
  Bulkhead,
  CircuitBreaker,
  httpRateLimit,
  httpResilience,
  RateLimit,
  Timeout,
  UseResilience,
} from "@sunxjs/resilience/http";

// 1. 在 ResilienceModule 中注册可复用的命名策略（自动接入 EventBus / Logger）
const resilienceModule = ResilienceModule.forRoot({
  policies: {
    heavyReports: (hooks) =>
      pipeline("heavy-reports")
        .use(
          bulkhead({ ...hooks, maxConcurrent: 4, maxQueue: 8, queueTimeoutMs: 2_000 }),
          timeout({ ...hooks, timeoutMs: 10_000 }),
        )
        .build(),
  },
});

// 2. 在 Controller 方法上声明弹性装饰器
@Controller("/orders")
export class OrdersController {
  @Post("/")
  @RateLimit({ limit: 30, windowMs: 60_000 })                // 每分钟最多 30 次下单
  @CircuitBreaker({ failureThreshold: 5, openDurationMs: 15_000 }) // 连续失败 5 次熔断 15 秒
  @Bulkhead({ maxConcurrent: 20, maxQueue: 10 })            // 最多 20 并发 + 10 排队
  @Timeout(5_000)                                           // 单次请求 5 秒超时
  create() {
    return { created: true };
  }

  // 直接复用 ResilienceRegistry 中的命名策略
  @Get("/reports")
  @UseResilience("heavyReports")
  reports() {
    return { items: [] };
  }
}

const AppModule = defineModule({
  name: "OrdersApp",
  imports: [resilienceModule, HttpModule.forRoot()],
  providers: [OrdersController],
});

// 3. 挂载全局限流中间件与统一弹性中间件
const globalLimiter = rateLimiter({
  name: "api-global",
  algorithm: "sliding-window",
  limit: 120,
  windowMs: 60_000,
});

const app = await HttpFactory.create(AppModule);

// 跳过探针与指标抓取端点，避免影响 K8s 健康检查
const skipHealth = (ctx: { readonly path: string }) =>
  ctx.path === "/livez" || ctx.path === "/readyz" || ctx.path === "/metrics";

app.use(
  httpRateLimit({
    limiter: globalLimiter,
    headers: "standard",
    skip: skipHealth,
  }),
  httpResilience({
    registry: app.get(ResilienceRegistry),
    headers: "standard",
    skip: skipHealth,
  }),
);

// 使用内存注入验证响应状态与配额头
const res = await app.inject({ method: "POST", path: "/orders" });
console.log(res.status, res.headers.get("ratelimit-remaining")); // 201 "119"
await app.close();
```

---

## 下一步

- [Redis 分布式限流](./redis-rate-limit) —— 将多 Pod 限流配额统一迁移至 `RedisRateLimitStore`。
- [自定义策略与存储](./custom-extensions) —— 编写自定义策略与存储。
- [事件与错误](./events-and-errors) —— 查阅完整错误与事件参考表。
- [契约测试](./testing) —— 运行 `verifyRateLimitStoreContract()` 验证自定义限流存储。
