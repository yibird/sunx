---
title: HTTP 入站防护、Redis 限流与自定义扩展
---

# HTTP 入站防护、Redis 限流与自定义扩展

前两章介绍了核心策略与管线组合。本章聚焦三个最常用于生产落地的主题：

1. **HTTP 入站防护（`@sunx/resilience/http`）**：用中间件和声明式装饰器保护 Controller 路由，自动映射 `429` / `503` / `504` 与标准 `RateLimit-*` / `Retry-After` 响应头。
2. **分布式 Redis 限流（`@sunx/resilience/redis`）**：零第三方依赖，基于 Bun 原生 `Bun.RedisClient` + 单次原子 Lua 脚本实现多副本一致限流。
3. **自定义扩展与契约测试**：编写自定义 `ResiliencePolicy`、自定义 `RateLimitStore`，并用 `@sunx/resilience/testing` 官方契约套件一键验证。

---

## 1. HTTP 入站防护（`@sunx/resilience/http`）

`@sunx/resilience/http` 提供 **2 个全局中间件**、**5 个声明式装饰器**与 **1 个标准错误映射函数**，自动把 HTTP 请求的 `ctx.signal` 联动到所有弹性策略，并按路由 `WeakMap` 缓存编译后的组合管线（运行时零重复组装开销）。

### 5 个声明式装饰器（类级 / 路由方法级均可使用）

| 装饰器 | 接受参数 | 作用 |
|---|---|---|
| `@UseResilience(policyOrName)` | `string \| PolicyKey \| ResiliencePolicy` | 绑定 `ResilienceRegistry` 中的命名策略、强类型 `createPolicyKey()` 键或内联策略实例 |
| `@RateLimit(options)` | `RateLimiterOptions \| RateLimiterPolicy` | 为路由声明独立或共享的限流规则 |
| `@CircuitBreaker(options)` | `CircuitBreakerOptions \| CircuitBreakerPolicy` | 为路由声明熔断器 |
| `@Bulkhead(options)` | `BulkheadPolicyOptions \| BulkheadPolicy` | 为路由声明并发舱壁限制 |
| `@Timeout(options)` | `number \| TimeoutPolicyOptions \| TimeoutPolicy` | 为路由声明弹性超时（与 `@sunx/http` 内置 `timeoutMs` 互补） |

当同一路由同时配置全局策略与多个装饰器时，`httpResilience()` 会自动按**由外向内**固定顺序组合并缓存：

```text
全局 options.policy  →  @UseResilience  →  @RateLimit  →  @CircuitBreaker  →  @Bulkhead  →  @Timeout  →  Handler
```

### 两个中间件的分工

- **`httpRateLimit(options)`**：专用入站限流中间件。**即使是正常放行（2xx）的响应也会自动回写配额响应头**（`RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`），并支持动态计费 `cost: (ctx) => number`、`skip(ctx)` 与自定义 `onRejected(ctx, decision)`。
- **`httpResilience(options)`**：统一弹性中间件。自动发现路由上的 5 个装饰器元数据并解析 `ResilienceRegistry` 中的命名策略，支持 `policy`（全局默认策略）、`skip`、`keyGenerator`、`mapErrors`（默认 `true`）与 `headers`。

二者默认均使用 `defaultHttpRateLimitKey(ctx)` 提取限流键：`${ctx.method}:${route}:${ip}`（优先读取 `ctx.ip`，依次回退 `x-forwarded-for` 首个 IP、`x-real-ip` 与 `"anonymous"`）。

### 标准限流响应头（`RateLimitHeaderStyle`）

通过 `headers` 选项控制响应头格式（默认 `"standard"`）：

| `headers` 选项 | 正常放行响应头 | 超限拒绝额外附加 |
|---|---|---|
| `"standard"`（默认） | `ratelimit-limit`、`ratelimit-remaining`、`ratelimit-reset`（剩余秒数，IETF 标准） | `retry-after`（向上取整秒，最小 `1`） |
| `"legacy"` | `x-ratelimit-limit`、`x-ratelimit-remaining`、`x-ratelimit-reset`（Unix 秒级时间戳） | `retry-after` |
| `"both"` | 同时输出 `"standard"` 与 `"legacy"` 两套响应头 | `retry-after` |
| `"none"` | 不附加配额头 | 超限时仍附加 `retry-after` |

### 标准 HTTP 错误映射：`resilienceErrorToHttp()`

`httpResilience()` 与 `httpRateLimit()` 内部均调用 `resilienceErrorToHttp(error, headerStyle)` 将弹性异常转为标准 `@sunx/http` `HttpError`（非弹性错误返回 `undefined`，也可直接在自定义 `ErrorFilter` 中复用）：

| 弹性错误类 | 错误码 | HTTP 状态码 | 自动附加响应头 |
|---|---|---|---|
| `RateLimitExceededError` | `SXR11005` | `429 Too Many Requests` | `RateLimit-*`（按 `headers` 风格）+ `Retry-After` |
| `CircuitOpenError` | `SXR11004` | `503 Service Unavailable` | `Retry-After`（按 `retryAfterMs` 向上取整秒） |
| `BulkheadRejectedError` | `SXR11003` | `503 Service Unavailable` | `Retry-After: 1` |
| `ResilienceTimeoutError` | `SXR11002` | `504 Gateway Timeout` | — |
| `ResilienceStoreError` / `ResilienceClosedError` | `SXR11008` / `SXR11007` | `503 Service Unavailable`（`expose: false`） | — |

### 完整 HTTP Controller + 中间件 Demo

```ts
import { defineModule, Injectable } from "@sunx/core";
import { Controller, Get, HttpFactory, HttpModule, Post } from "@sunx/http";
import {
  bulkhead,
  pipeline,
  rateLimiter,
  ResilienceModule,
  ResilienceRegistry,
  timeout,
} from "@sunx/resilience";
import {
  Bulkhead,
  CircuitBreaker,
  httpRateLimit,
  httpResilience,
  RateLimit,
  Timeout,
  UseResilience,
} from "@sunx/resilience/http";

// 1) 在 ResilienceModule 中注册可复用的命名策略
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

// 2) 在 Controller 类或路由方法上声明弹性装饰器
@Injectable()
@Controller("/orders")
export class OrdersController {
  @Post("/")
  @RateLimit({ limit: 30, windowMs: 60_000 })
  @CircuitBreaker({ failureThreshold: 5, openDurationMs: 15_000 })
  @Bulkhead({ maxConcurrent: 20, maxQueue: 10 })
  @Timeout(5_000)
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

// 3) 挂载全局限流中间件与统一弹性中间件
const globalLimiter = rateLimiter({
  name: "api-global",
  algorithm: "sliding-window",
  limit: 120,
  windowMs: 60_000,
});

const app = await HttpFactory.create(AppModule);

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

// 可通过零端口 app.inject() 测试，或调用 app.listen(3000) 启动监听
const res = await app.inject({ method: "POST", path: "/orders" });
console.log(res.status, res.headers.get("ratelimit-remaining")); // 201 "119"
await app.close();
```

---

## 2. 分布式 Redis 限流（`@sunx/resilience/redis`）

进程内的 `MemoryRateLimitStore` 仅作用于单个进程；在 Kubernetes 多 Pod 部署时，把 `store` 替换为 `RedisRateLimitStore`，即可让所有副本共享同一份限流配额：

- **零第三方依赖**：直接驱动 Bun 1.4.4+ 原生 `Bun.RedisClient`（`send(command, args)`），同时也兼容 `ioredis` 风格的 `call(command, ...args)`。
- **单次原子 Lua `EVAL`**：平滑滑动窗口（`SLIDING_WINDOW_LUA`）与令牌桶（`TOKEN_BUCKET_LUA`）均在单条原子 Lua 脚本内完成读写与 `PEXPIRE`，彻底消除跨节点并发竞态。
- **严格的连接所有权边界（`ownsClient`）**：
  - 通过 `client` 传入外部共享连接时，`ownsClient` **默认 `false`**，策略或存储关闭时绝不会误关整个应用共享的 Redis 连接。
  - 通过 `url` 由 `RedisRateLimitStore` 内部自建连接时，`ownsClient` 恒为 `true`，会在 `close()` 时自动清理。

```ts
import { rateLimiter } from "@sunx/resilience";
import { RedisRateLimitStore } from "@sunx/resilience/redis";

// 复用应用共享的 Bun.RedisClient（也可使用 ioredis 实例）
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisStore = new RedisRateLimitStore({
  client: sharedRedis,
  ownsClient: false,       // 显式声明不接管连接关闭（传入 client 时的默认值）
  keyPrefix: "myapp:rl",   // 最终 Redis Key 形如 "myapp:rl:GET:/orders:203.0.113.10"
});

export const clusterApiLimiter = rateLimiter({
  name: "cluster-api-limit",
  algorithm: "sliding-window", // 或 "token-bucket"
  limit: 120,
  windowMs: 60_000,
  store: redisStore,
  ownsStore: false,            // 若多个 limiter 共用同一个 store，由应用停机统一 close()
  failureMode: "fail-open",    // Redis 短暂抖动时告警并放行；强风控场景改 "fail-closed"
});
```

---

## 3. 自定义扩展

`@sunx/resilience` 把策略、限流存储与旁路观测都抽象为极简 TypeScript 接口，便于你按业务场景自由扩展。

### 3.1 自定义 `ResiliencePolicy`：慢调用告警与耗时统计策略

任意对象只要实现 `ResiliencePolicy`（`name`、`kind`、`execute()`，可选 `snapshot()` 与 `dispose()`），就可以无缝塞进 `pipeline()`、`compose()` 与 `ResilienceRegistry`。

:::tip 关于 `kind` 类型约束

`ResiliencePolicyKind` 是联合字面量类型（`"timeout" | "retry" | "circuit-breaker" | "bulkhead" | "rate-limiter" | "fallback" | "hedge" | "pipeline"`）。编写自定义包装/观测类策略时，直接声明 `readonly kind = "pipeline" as const` 即可在严格 TypeScript 下零类型错误通过校验。

:::

下面的 `SlowCallAlertPolicy` 在每次调用前后统计执行耗时，超过阈值时触发告警回调，同时把实时指标暴露给 `pipeline.snapshot()`：

```ts
// slow-call-policy.ts — 可直接组合进 pipeline() 与 ResilienceRegistry
import {
  pipeline,
  retry,
  timeout,
  type ExecuteOptions,
  type ResilienceContext,
  type ResiliencePolicy,
  type ResiliencePolicySnapshot,
} from "@sunx/resilience";

export interface SlowCallAlertOptions {
  readonly name?: string;
  readonly thresholdMs: number;
  readonly onSlowCall: (info: {
    readonly policy: string;
    readonly durationMs: number;
    readonly attempt: number;
  }) => void;
}

export class SlowCallAlertPolicy implements ResiliencePolicy {
  readonly name: string;
  readonly kind = "pipeline" as const;

  readonly #thresholdMs: number;
  readonly #onSlowCall: SlowCallAlertOptions["onSlowCall"];
  #totalCalls = 0;
  #slowCalls = 0;
  #maxDurationMs = 0;

  constructor(options: SlowCallAlertOptions) {
    this.name = options.name ?? "slow-call-alert";
    this.#thresholdMs = options.thresholdMs;
    this.#onSlowCall = options.onSlowCall;
  }

  async execute<T>(
    fn: (context: ResilienceContext) => T | Promise<T>,
    options?: ExecuteOptions,
  ): Promise<T> {
    const startedAt = performance.now();
    const context: ResilienceContext = Object.freeze({
      signal: options?.signal ?? new AbortController().signal,
      attempt: 1,
      policyName: this.name,
    });

    try {
      return await fn(context);
    } finally {
      const durationMs = Math.round(performance.now() - startedAt);
      this.#totalCalls += 1;
      if (durationMs > this.#maxDurationMs) {
        this.#maxDurationMs = durationMs;
      }
      if (durationMs >= this.#thresholdMs) {
        this.#slowCalls += 1;
        try {
          this.#onSlowCall({
            policy: this.name,
            durationMs,
            attempt: context.attempt,
          });
        } catch {
          // 隔离旁路回调异常，不影响主业务结果
        }
      }
    }
  }

  snapshot(): ResiliencePolicySnapshot {
    return Object.freeze({
      name: this.name,
      kind: this.kind,
      metrics: Object.freeze({
        thresholdMs: this.#thresholdMs,
        totalCalls: this.#totalCalls,
        slowCalls: this.#slowCalls,
        maxDurationMs: this.#maxDurationMs,
      }),
    });
  }
}

// 无缝组合进标准管线
const catalogPipeline = pipeline("catalog-api")
  .use(
    retry({ maxAttempts: 2, baseDelayMs: 20 }),
    new SlowCallAlertPolicy({
      name: "catalog-sla-watch",
      thresholdMs: 50,
      onSlowCall: ({ policy, durationMs }) => {
        console.warn(`[SLA] ${policy} slow call: ${durationMs}ms`);
      },
    }),
    timeout(500),
  )
  .build();
```

### 3.2 自定义 `RateLimitStore` + 官方契约测试（`@sunx/resilience/testing`）

如果你的架构希望把限流状态落在本地 SQLite、PostgreSQL 或自研 KV 服务中，只需实现 3 个方法即可接入 `rateLimiter()`：

```ts
export interface RateLimitStore {
  readonly name: string;
  consume(input: RateLimitConsumeInput): Promise<RateLimitDecision>;
  reset(key: string): Promise<void>;
  close?(): void | Promise<void>;
}
```

下面用 Bun 内置零依赖的 `bun:sqlite` 实现一个持久化 `SqliteRateLimitStore`，同时支持平滑滑动窗口与令牌桶，并用 `@sunx/resilience/testing` 的 `verifyRateLimitStoreContract()` 跑通官方契约测试：

```ts
// sqlite-rate-limit-store.ts
import { Database } from "bun:sqlite";
import {
  ResilienceClosedError,
  systemResilienceClock,
  type RateLimitConsumeInput,
  type RateLimitDecision,
  type RateLimitStore,
  type ResilienceClock,
} from "@sunx/resilience";

export class SqliteRateLimitStore implements RateLimitStore {
  readonly name = "sqlite";
  readonly #db: Database;
  readonly #clock: ResilienceClock;
  #closed = false;

  constructor(options: { readonly filename?: string; readonly clock?: ResilienceClock } = {}) {
    this.#db = new Database(options.filename ?? ":memory:");
    this.#clock = options.clock ?? systemResilienceClock;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        algorithm TEXT NOT NULL,
        v1 REAL NOT NULL,
        v2 REAL NOT NULL,
        v3 REAL NOT NULL,
        expires_at REAL NOT NULL
      );
    `);
  }

  async consume(input: RateLimitConsumeInput): Promise<RateLimitDecision> {
    this.#assertOpen();
    const now = this.#clock.now();

    const run = this.#db.transaction((): RateLimitDecision => {
      const row = this.#db
        .query<{ algorithm: string; v1: number; v2: number; v3: number; expires_at: number }, [string]>(
          "SELECT algorithm, v1, v2, v3, expires_at FROM rate_limits WHERE key = ?",
        )
        .get(input.key);

      if (input.algorithm === "token-bucket") {
        const ratePerSec = input.refillPerSecond ?? input.limit / (input.windowMs / 1000);
        const tokensPerMs = ratePerSec / 1000;
        const ttlMs = Math.ceil(input.limit / tokensPerMs) + input.windowMs;

        let tokens = input.limit;
        let lastRefillAt = now;
        if (row && row.algorithm === "token-bucket" && row.expires_at > now) {
          const elapsed = Math.max(0, now - row.v2);
          tokens = Math.min(input.limit, row.v1 + elapsed * tokensPerMs);
          lastRefillAt = now;
        }

        const allowed = tokens >= input.cost;
        if (allowed) tokens -= input.cost;

        this.#db
          .query(
            "INSERT OR REPLACE INTO rate_limits (key, algorithm, v1, v2, v3, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(input.key, "token-bucket", tokens, lastRefillAt, 0, now + ttlMs);

        const msToFull = Math.ceil((input.limit - tokens) / tokensPerMs);
        return Object.freeze({
          allowed,
          limit: input.limit,
          remaining: Math.max(0, Math.floor(tokens)),
          resetAt: now + msToFull,
          retryAfterMs: allowed ? 0 : Math.max(1, Math.ceil((input.cost - tokens) / tokensPerMs)),
        });
      }

      // sliding-window
      const windowStart = Math.floor(now / input.windowMs) * input.windowMs;
      const elapsed = now - windowStart;
      let prev = 0;
      let curr = 0;
      if (row && row.algorithm === "sliding-window" && row.expires_at > now) {
        if (row.v1 === windowStart) {
          prev = row.v2;
          curr = row.v3;
        } else if (windowStart - row.v1 === input.windowMs) {
          prev = row.v3;
        }
      }

      const weight = Math.max(0, (input.windowMs - elapsed) / input.windowMs);
      const estimated = prev * weight + curr;
      const allowed = estimated + input.cost <= input.limit;
      if (allowed) curr += input.cost;

      this.#db
        .query(
          "INSERT OR REPLACE INTO rate_limits (key, algorithm, v1, v2, v3, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(input.key, "sliding-window", windowStart, prev, curr, windowStart + input.windowMs * 2);

      const resetAt = windowStart + input.windowMs;
      if (allowed) {
        return Object.freeze({
          allowed: true,
          limit: input.limit,
          remaining: Math.max(0, Math.floor(input.limit - (estimated + input.cost))),
          resetAt,
          retryAfterMs: 0,
        });
      }

      const deficit = estimated + input.cost - input.limit;
      const rawWait =
        prev > 0 && curr + input.cost <= input.limit
          ? Math.ceil((deficit / prev) * input.windowMs)
          : Math.ceil(input.windowMs - elapsed);
      return Object.freeze({
        allowed: false,
        limit: input.limit,
        remaining: 0,
        resetAt,
        retryAfterMs: Math.max(1, Math.min(Math.ceil(input.windowMs), rawWait)),
      });
    });

    return run();
  }

  async reset(key: string): Promise<void> {
    this.#assertOpen();
    this.#db.query("DELETE FROM rate_limits WHERE key = ?").run(key);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ResilienceClosedError("SqliteRateLimitStore is closed.");
    }
  }
}
```

用 `@sunx/resilience/testing` 一行接入官方契约测试，自动验证滑动窗口、令牌桶、Key 隔离、`cost > 1` 权重消费、`reset()` 与幂等 `close()`：

```ts
// sqlite-rate-limit-store.test.ts — 运行命令：bun test sqlite-rate-limit-store.test.ts
import { verifyRateLimitStoreContract } from "@sunx/resilience/testing";
import { SqliteRateLimitStore } from "./sqlite-rate-limit-store.ts";

verifyRateLimitStoreContract("SqliteRateLimitStore", (clock) => ({
  store: new SqliteRateLimitStore({ filename: ":memory:", clock }),
  // verifyRateLimitStoreContract 内部会自动推进传给工厂的 clock，无需额外手工调整
  advance() {},
}));
```

### 3.3 旁路观测（`ResilienceObserver`）与确定性时钟（`ResilienceClock`）

- **`ResilienceObserver`**：在 `ResilienceModule.forRoot({ observer })` 或单个策略选项中传入 `{ onObservation(obs) { ... } }`，即可把所有 `success` / `failure` / `timeout` / `retry` / `rejected` / `fallback` / `hedge` / `state-change` 观测指标上报给 Prometheus / OpenTelemetry；观测器自身同步抛错或异步拒绝均自动隔离。
- **`ResilienceClock`**：向 `circuitBreaker`、`RetryBudget`、`MemoryRateLimitStore` 或 `RedisRateLimitStore` 注入虚拟 `{ now: () => fakeNow }`，即可在 0ms 内写出确定性时间窗口单元测试。

---

## 4. 稳定错误码参考（`RESILIENCE_ERROR_CODES`）

所有错误均继承自 `ResilienceError` 并携带稳定 `code`（`SXR11000`–`SXR11008`）：

| 错误码 | 常量键 | 错误类 | 关键附加属性 | 说明 |
|---|---|---|---|---|
| `SXR11000` | `Resilience` | `ResilienceError` | `code` | `@sunx/resilience` 错误基类 |
| `SXR11001` | `Configuration` | `ResilienceConfigurationError` | — | 策略、管线、注册中心或模块选项非法 |
| `SXR11002` | `Timeout` | `ResilienceTimeoutError` | `timeoutMs`、`policyName` | 单次执行超过 `timeoutMs` |
| `SXR11003` | `BulkheadRejected` | `BulkheadRejectedError` | `maxConcurrent`、`maxQueue`、`policyName`、`reason` | 舱壁并发/队列满额（`"capacity"`）、排队超时（`"queue-timeout"`）或已销毁（`"disposed"`） |
| `SXR11004` | `CircuitOpen` | `CircuitOpenError` | `state`、`retryAfterMs`、`policyName` | 熔断器处于 `"open"` / `"isolated"` 或 `"half-open"` 探针并发满额 |
| `SXR11005` | `RateLimitExceeded` | `RateLimitExceededError` | `limit`、`remaining`、`resetAt`、`retryAfterMs`、`key`、`policyName` | 超出限流配额 |
| `SXR11006` | `PolicyNotFound` | `ResiliencePolicyNotFoundError` | `policyName` | `ResilienceRegistry.get(name)` 未找到指定策略 |
| `SXR11007` | `Closed` | `ResilienceClosedError` | — | 对已关闭的注册中心、策略或限流存储调用操作 |
| `SXR11008` | `Store` | `ResilienceStoreError` | `store`、`operation` | 底层限流存储（如 Redis）执行失败 |

---

## 5. Core `EventBus` 事件参考（`RESILIENCE_EVENTS`）

通过 `ResilienceModule` 注册或手动传入 `eventBus` 后，所有弹性关键动作都会发布强类型 Core 事件（完整负载类型映射为 `ResilienceEventPayloadMap`）：

| 常量键 | 事件名 | 负载字段 |
|---|---|---|
| `TimeoutOccurred` | `resilience.timeout.occurred` | `policy`、`timeoutMs`、`durationMs`、`strategy` |
| `RetryAttempted` | `resilience.retry.attempted` | `policy`、`attempt`、`maxAttempts`、`delayMs`、`reason`（`"error" \| "result"`） |
| `RetryExhausted` | `resilience.retry.exhausted` | `policy`、`attempts`、`budgetDenied` |
| `CircuitOpened` | `resilience.circuit.opened` | `policy`、`from`、`to`、`failureRate?`、`totalCalls?`、`openDurationMs?` |
| `CircuitHalfOpened` | `resilience.circuit.halfOpened` | `policy`、`from`、`to` |
| `CircuitClosed` | `resilience.circuit.closed` | `policy`、`from`、`to` |
| `CircuitIsolated` | `resilience.circuit.isolated` | `policy`、`from`、`to` |
| `CircuitRejected` | `resilience.circuit.rejected` | `policy`、`state`、`retryAfterMs` |
| `BulkheadRejected` | `resilience.bulkhead.rejected` | `policy`、`active`、`queued`、`maxConcurrent`、`maxQueue`、`reason` |
| `RateLimitRejected` | `resilience.rateLimit.rejected` | `policy`、`key`、`limit`、`remaining`、`retryAfterMs`、`resetAt` |
| `FallbackTriggered` | `resilience.fallback.triggered` | `policy`、`durationMs` |
| `HedgeSpawned` | `resilience.hedge.spawned` | `policy`、`hedgeIndex`、`delayMs` |
