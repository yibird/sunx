# Rate Limit (`@sunxjs/http-rate-limit`)

`@sunxjs/http-rate-limit` enforces fixed-window rate limits backed by a bounded in-memory LRU store (`MemoryRateLimitStore`, with `.unref()` periodic cleanup) or any custom `RateLimitStore` (such as Redis). Exceeded limits throw `TooManyRequestsError` (`429`) with `Retry-After` and `RateLimit-*` headers.

When `skip`, `keyGenerator`, and `store.consume` are synchronous, the middleware avoids extra `Promise` allocations.

## Installation

```bash
bun add @sunxjs/http-rate-limit
```

## API

### `rateLimit(options: RateLimitOptions): HttpMiddleware`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `limit` | `number` (required) | — | Maximum requests per window (positive integer) |
| `windowMs` | `number` | `60_000` | Window duration in milliseconds |
| `keyGenerator` | `(ctx: HttpContext) => string \| Promise<string>` | `(ctx) => ctx.ip ?? "global"` | Key extractor (IP, user ID, API key, tenant) |
| `skip` | `(ctx: HttpContext) => boolean \| Promise<boolean>` | `undefined` | Skip rate limiting when returning `true` |
| `store` | `RateLimitStore` | `new MemoryRateLimitStore(maxEntries, windowMs)` | Custom backing store |
| `maxEntries` | `number` | `10_000` | Maximum keys in the built-in memory store |
| `headers` | `boolean` | `true` | Emit `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` |
| `message` | `string` | `"Too Many Requests"` | Message passed to `TooManyRequestsError` |

### `RateLimitStore` & `MemoryRateLimitStore`

```ts
export interface RateLimitConsumeResult {
  readonly count: number;
  readonly resetAt: number; // Unix timestamp in milliseconds
}

export interface RateLimitStore {
  consume(key: string, windowMs: number): RateLimitConsumeResult | Promise<RateLimitConsumeResult>;
  dispose?(): void | Promise<void>;
}
```

## Examples

### Basic: Global Limit and Stricter Login Route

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
  @Middleware(rateLimit({ limit: 5, windowMs: 60_000, message: "Too many login attempts" }))
  @Post("/login")
  login() {
    return { ok: true };
  }
}
```

### Advanced: Custom Distributed Redis Store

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
