# 限流 (`@sunxjs/http-rate-limit`)

`@sunxjs/http-rate-limit` 是固定窗口限流中间件，默认内置有界内存存储 `MemoryRateLimitStore`（LRU 淘汰 + `.unref()` 周期清理，防止 OOM），同时通过 `RateLimitStore` 接口支持对接 Redis 等分布式后端。超限时抛出 `TooManyRequestsError`（`429`）并自动附加 `Retry-After` 与 `RateLimit-*` 响应头。

当 `skip`、`keyGenerator` 和 `store.consume` 均为同步函数时，中间件自动避免多余 `Promise` 分配。

## 安装

```bash
bun add @sunxjs/http-rate-limit
```

## API

### `rateLimit(options: RateLimitOptions): HttpMiddleware`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `limit` | `number`（必填） | — | 单窗口内允许的最大请求数（正整数） |
| `windowMs` | `number` | `60_000` | 窗口时长（正有限毫秒数） |
| `keyGenerator` | `(ctx: HttpContext) => string \| Promise<string>` | `(ctx) => ctx.ip ?? "global"` | 限流维度键（如用户 ID、API Key、租户或 IP） |
| `skip` | `(ctx: HttpContext) => boolean \| Promise<boolean>` | `undefined` | 返回 `true` 时跳过限流检查 |
| `store` | `RateLimitStore` | `new MemoryRateLimitStore(maxEntries, windowMs)` | 自定义存储后端 |
| `maxEntries` | `number` | `10_000` | 默认内存存储的最大键数量（正整数） |
| `headers` | `boolean` | `true` | 是否下发 `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` |
| `message` | `string` | `"Too Many Requests"` | 超限时抛出 `TooManyRequestsError` 的错误消息 |

### `RateLimitStore` 与 `MemoryRateLimitStore`

```ts
export interface RateLimitConsumeResult {
  readonly count: number;
  readonly resetAt: number; // Unix 毫秒时间戳
}

export interface RateLimitStore {
  consume(key: string, windowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
  dispose?(): void | Promise<void>;
}
```

`MemoryRateLimitStore` 构造签名：`new MemoryRateLimitStore(max = 10_000, windowMs = 60_000)`，提供只读 `size` 属性与 `dispose()` 方法。

## 具体例子

### 基础：全局 IP 限流与单路由严格限流

```ts
import { Controller, HttpModule, Middleware, Post } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

export const http = HttpModule.forRoot({
  middleware: [
    rateLimit({
      limit: 120,
      windowMs: 60_000,
      skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
    }),
  ],
});

@Controller("/auth")
export class AuthController {
  @Middleware(rateLimit({ limit: 5, windowMs: 60_000, message: "登录尝试过于频繁，请稍后重试" }))
  @Post("/login")
  login() {
    return { ok: true };
  }
}
```

### 进阶：接入自定义分布式 Redis 存储

```ts
import { rateLimit, type RateLimitStore } from "@sunxjs/http-rate-limit";

const redis = new Bun.RedisClient();

const redisRateLimitStore: RateLimitStore = {
  async consume(key, windowMs) {
    const bucketKey = `rl:${key}`;
    const count = Number(await redis.send("INCR", [bucketKey]));
    let ttl = Number(await redis.send("PTTL", [bucketKey]));
    if (count === 1 || ttl < 0) {
      await redis.send("PEXPIRE", [bucketKey, String(Math.ceil(windowMs))]);
      ttl = windowMs;
    }
    return { count, resetAt: Date.now() + ttl };
  },
  dispose() {
    redis.close();
  },
};

export const apiRateLimit = rateLimit({
  limit: 300,
  windowMs: 60_000,
  store: redisRateLimitStore,
  keyGenerator: (ctx) => ctx.headers.get("x-api-key") ?? ctx.ip ?? "anonymous",
});
```
