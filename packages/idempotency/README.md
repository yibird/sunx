# `@sunxjs/idempotency`

零第三方运行时依赖的 Sunx 幂等性基础设施：提供 `@Idempotent` / `@SkipIdempotency` Controller 装饰器、`IdempotencyMiddleware`、编程式 `IdempotencyService`，以及支持**复用已有 Redis 连接**的 `RedisIdempotencyStore`（基于 Bun 原生 `Bun.RedisClient` 与原子 Lua 脚本）。

## 核心特性

- **非 HTTP 独立入口（`@sunxjs/idempotency/core`）**：为队列、RPC、定时任务与后台 Worker 提供不加载 `@sunxjs/http` 的独立子路径，导出 `IdempotencyService`、`createIdempotencyService`、`IdempotencyCoreModule`、`MemoryIdempotencyStore`、`RedisIdempotencyStore` 及全部错误与事件常量。为保持根入口 `@sunxjs/idempotency`（`@Idempotent` / `IdempotencyMiddleware` / `IdempotencyModule`）的既有兼容性，包的 `dependencies` 仍保留 `@sunxjs/http`（安装本包时仍会安装 `@sunxjs/http`），但仅导入 `@sunxjs/idempotency/core` 时在运行时与 `.d.ts` 类型声明图中均不会加载或依赖 `@sunxjs/http`。
- **声明式 `@Idempotent` 装饰器**：可标注在 Controller 端点方法或整个 Controller 类上（支持 `@SkipIdempotency()` 单端点豁免），支持自定义 `key` 解析器、请求头名、`keyPrefix` 与路由隔离。
- **Redis 连接复用与严格所有权边界**：`RedisIdempotencyStore` 可直接复用外部已有的 `Bun.RedisClient`（或兼容 `ioredis` 客户端），默认 `ownsClient = false`，应用关闭或存储关闭时绝不会误关共享连接。
- **原子 Lua 脚本 + 栅栏令牌（Fencing Token）**：`acquire`、`complete`、`release`、`extend` 全部通过原子 Lua 脚本校验 `lockToken`，彻底杜绝分布式锁过期后的误覆盖与误删除。
- **长任务自动续租（Heartbeat）**：默认按 `lockTtl / 3` 自动续期，执行结束或异常时立即清理定时器。
- **请求指纹一致性校验（Fingerprint）**：对方法、路径、排序后查询串与克隆请求体（不消耗下游 `ctx.req`）计算 SHA-256；相同 Key 不同参数重放返回 `422 Unprocessable Entity`（`IdempotencyPayloadMismatchError`）。
- **并发请求控制**：支持 `onConflict: "reject"`（默认，返回 `409 Conflict` + `Retry-After`）与 `onConflict: "wait"`（等待首个请求完成后直接重放结果，响应 `AbortSignal`）。
- **两种执行模式**：`"replay"`（缓存并重放状态码、安全响应头与文本/二进制正文，自动过滤 `Set-Cookie` 等敏感/hop-by-hop 头，并附加 `Idempotency-Replayed: true`）与 `"lock-only"`（仅防重，不缓冲响应体）。
- **失败自动释放与容错降级**：异常、`5xx` 或非缓存状态码自动释放锁允许安全重试；存储故障支持 `"fail-closed"`（默认，返回 `503`）与 `"fail-open"`。

**升级注意：** 默认指纹现在使用实际请求路径，而存储键仍按路由模板隔离。旧版本写入的参数化路由记录在 TTL 内重试可能返回 422；请保留记录并核对业务结果，不要通过清库或更换幂等键重试。完成记录持久化失败返回 503，此时业务操作可能已经执行。

## 快速开始

### 1. 在 Controller 上使用 `@Idempotent`（默认请求头 & 自定义 Key）

```ts
import { createToken, defineModule, Injectable } from "@sunxjs/core";
import { Controller, HttpFactory, HttpModule, Post, type HttpContext } from "@sunxjs/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  Idempotent,
  RedisIdempotencyStore,
  type RedisIdempotencyClient,
} from "@sunxjs/idempotency";

const REDIS = createToken<RedisIdempotencyClient>("app:redis");

const redisModule = defineModule({
  name: "RedisModule",
  providers: [
    {
      provide: REDIS,
      useValue: new Bun.RedisClient(process.env.REDIS_URL ?? "redis://127.0.0.1:6379"),
    },
  ],
  exports: [REDIS],
});

@Injectable()
@Controller("/orders")
class OrdersController {
  // 方式 1：默认读取 Idempotency-Key 请求头
  @Post("/")
  @Idempotent({
    ttl: 24 * 60 * 60 * 1000,
  })
  create(ctx: HttpContext) {
    return { orderId: crypto.randomUUID() };
  }

  // 方式 2：自定义 key 函数（支持同步或异步，访问 params/headers/query/state/克隆 body）
  @Post("/:orderId/pay")
  @Idempotent({
    key: (ctx) => {
      const userId = ctx.headers.get("x-user-id");
      return userId ? `pay:${ctx.params.orderId}:${userId}` : undefined;
    },
    onConflict: "wait",
    waitTimeout: 5_000,
  })
  pay(ctx: HttpContext<{ orderId: string }>) {
    return { paid: true, orderId: ctx.params.orderId };
  }
}

const ordersModule = defineModule({ providers: [OrdersController] });

// 复用容器中的共享 Redis 连接
const idempotencyModule = IdempotencyModule.forRootAsync({
  imports: [redisModule],
  inject: [REDIS],
  useFactory: (redis) => ({
    store: new RedisIdempotencyStore({ client: redis, keyPrefix: "myapp:idempotency" }),
  }),
});

const httpModule = HttpModule.forRoot({
  imports: [idempotencyModule],
  middleware: [IdempotencyMiddleware],
});

const app = await HttpFactory.create(
  defineModule({ imports: [redisModule, ordersModule, idempotencyModule, httpModule] }),
);
await app.listen(3000);
```

### 2. 直接传入已有 Redis 连接（快捷写法）

```ts
const sharedRedis = new Bun.RedisClient("redis://127.0.0.1:6379");

// 同一连接可同时复用于 @sunxjs/queue/redis 与 @sunxjs/idempotency
const idempotencyModule = IdempotencyModule.forRoot({
  redis: sharedRedis, // 自动构造 RedisIdempotencyStore，ownsClient = false
});
```

### 3. 编程式使用 `IdempotencyService`（Service / Queue 消费者）

```ts
const result = await idempotencyService.execute(
  {
    key: `invoice:${invoiceId}`,
    fingerprint: payloadHash,
    ttl: 86_400_000,
  },
  async () => {
    return await billingGateway.charge(invoiceId);
  },
);
// result: { value, replayed, key }
```

## HTTP 状态码与错误类型

| 场景 | HTTP 状态码 | 领域异常类型 |
|---|---|---|
| 缺失必填幂等键 | `400` | `IdempotencyKeyMissingError` |
| 幂等键为空/超长/含控制字符 | `400` | `IdempotencyKeyError` |
| 并发执行中冲突或 `lock-only` 重复请求 | `409`（含 `Retry-After`） | `IdempotencyConflictError` |
| 相同 Key 携带不同请求参数/指纹 | `422` | `IdempotencyPayloadMismatchError` |
| 底层存储故障（`fail-closed`） | `503` | `IdempotencyStoreError` |
| 响应体超过上限（`onResponseTooLarge: "error"`） | `500` | `IdempotencyResponseTooLargeError` |

## 开发与测试

```sh
bun --cwd packages/idempotency typecheck
bun --cwd packages/idempotency test
bun --cwd packages/idempotency test:coverage
bun --cwd packages/idempotency example
```
