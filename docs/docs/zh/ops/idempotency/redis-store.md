---
title: 分布式 Redis 存储与栅栏令牌
---

# 分布式 Redis 存储与栅栏令牌

在单机开发环境中，`MemoryIdempotencyStore` 已经足够好用；但一旦部署到多实例生产集群，必须引入共享的分布式存储 **`RedisIdempotencyStore`**，并解决分布式锁最经典的「迟到请求覆盖新结果」竞态问题。

---

## 一、栅栏令牌（Fencing Token）如何消除竞态

### 为什么简单的 Redis `SET NX` 会出事故？

假设支付服务只用普通的 `SET key value NX PX 30000` 加锁、处理完直接 `SET` 写结果、报错直接 `DEL` 删锁：

```text
t = 0s   请求 A 抢到锁（有效期 30s），开始扣款
t = 2s   请求 A 遇到 GC 停顿或网络卡顿，昏睡了 35 秒……
t = 30s  锁到期自动过期，Redis 认为锁已释放
t = 31s  请求 B 合法抢到新锁，完成扣款并写下新结果
t = 35s  请求 A 醒来，浑然不知自己的锁已过期：
         ├─ 若 A 执行 SET：直接把 B 的结果覆盖成旧数据！
         └─ 若 A 报错执行 DEL：把 B 正在用的锁删掉，引发请求 C 并发双扣！
```

### 4 段原子 Lua 脚本 + UUIDv7 `lockToken`

`@sunxjs/idempotency` 为每次 `begin()` 分配全局唯一的 UUIDv7 **`lockToken`（栅栏令牌）**，并内置 **4 段原子 Lua 脚本**把「校验令牌 + 修改状态」合并为 Redis 单线程原子操作：

```text
1. ACQUIRE_LUA  ──▶ 键不存在则原子写入 { state: "processing", lockToken, fingerprint } + PX lockTtlMs；
                    键已存在则原样返回既有记录（零二次 GET 竞态）
2. EXTEND_LUA   ──▶ 后台心跳每隔 lockTtlMs / 3（默认 10s）自动续租；
                    仅当 state == "processing" 且 lockToken == ARGV[1] 才延长 PX，否则返回 0 并停心跳
3. COMPLETE_LUA ──▶ 仅当 state == "processing" 且 lockToken == ARGV[1] 才切为 state = "completed" + PX ttlMs；
                    迟到请求 A 持旧 tok-A 提交？Lua 比对失败当场返回 0 拒绝覆盖！
4. RELEASE_LUA  ──▶ 仅当 state == "processing" 且 lockToken == ARGV[1] 才原子 DEL；
                    迟到请求 A 报错退出？绝不会误删请求 B 的活跃锁！
```

:::tip 后台心跳自动续租（`renewIntervalMs`）

为了避免正常的慢接口（例如 45 秒的外部结算）误触发锁过期，`IdempotencyService` 在 `lockTtlMs >= 3000` 时会自动启动后台续租心跳，默认每 `Math.floor(lockTtlMs / 3)` 毫秒（30 秒租约对应每 10 秒）调用 `store.extend(key, lockToken, lockTtlMs)`：

- 可通过 `renewIntervalMs` 调整续租间隔，传 `0` 显式关闭。
- 一旦 `store.extend()` 返回 `false`（锁已被接管或过期），心跳立即自动停止。
- 所有心跳定时器均调用 `.unref?.()`，并在 `complete()`、`release()` 或应用停机 `close()` 时清理，绝不阻塞进程退出。

:::

---

## 二、`RedisIdempotencyStoreOptions` 配置参考

`@sunxjs/idempotency/redis`（同时在根入口 `@sunxjs/idempotency` 重新导出）原生基于 Bun 1.4+ `Bun.RedisClient` 实现，零第三方依赖，同时也兼容 `ioredis`（支持 `send(command, args)` 与 `call(command, ...args)` 双协议）。

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `client` | `RedisIdempotencyClient` | `undefined` | 复用外部共享的 `Bun.RedisClient` 或 `ioredis` 实例（生产强烈推荐） |
| `url` | `string` | `undefined` | 未传 `client` 时用于内部创建 `new Bun.RedisClient(url)` 的连接串 |
| `ownsClient` | `boolean` | 传 `client` 时 `false`；内部新建时 `true` | 控制 `store.close()` 是否关闭底层 Redis 连接，防止误关共享连接 |
| `keyPrefix` | `string` | `"sunx:idempotency"` | Redis 键命名空间前缀，便于多服务/多环境隔离 |

---

## 三、生产级接线示例（复用共享 `Bun.RedisClient`）

生产环境建议让幂等、限流、队列等模块**共享同一个 `Bun.RedisClient`**，避免连接数膨胀：

```ts
import { createToken, defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  type RedisIdempotencyClient,
} from "@sunxjs/idempotency";
import { RedisIdempotencyStore } from "@sunxjs/idempotency/redis";

const SHARED_REDIS = createToken<RedisIdempotencyClient>("app:redis");
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisModule = defineModule({
  name: "RedisModule",
  providers: [{ provide: SHARED_REDIS, useValue: sharedRedis }],
  exports: [SHARED_REDIS],
});

// 写法 1（简洁）：直接传入共享客户端，内部自动创建 RedisIdempotencyStore 且 ownsClient = false
const simpleIdempotencyModule = IdempotencyModule.forRoot({
  redis: sharedRedis,
  ttlMs: 24 * 60 * 60 * 1000, // 完成态结果保留 24 小时
  lockTtlMs: 30_000,          // 处理中锁租约 30 秒
});

// 写法 2（推荐用于生产 DI 架构）：通过 forRootAsync 注入共享 Redis 并自定义 keyPrefix
const idempotencyModule = IdempotencyModule.forRootAsync({
  imports: [redisModule],
  inject: [SHARED_REDIS],
  useFactory: (redis) => ({
    store: new RedisIdempotencyStore({
      client: redis,
      ownsClient: false,                   // 外部共享连接：停机时绝不误关
      keyPrefix: "myapp:prod:idempotency", // 隔离生产与预发环境键空间
    }),
    ttlMs: 24 * 60 * 60 * 1000,
    lockTtlMs: 30_000,
    renewIntervalMs: 10_000,               // 每 10 秒后台心跳续租
    failureMode: "fail-closed",            // 资金接口宁可 503 也不冒双扣风险
  }),
});

const httpModule = HttpModule.forRoot({
  imports: [idempotencyModule],
  middleware: [IdempotencyMiddleware],
});

const app = await HttpFactory.create(
  defineModule({
    name: "AppModule",
    imports: [redisModule, idempotencyModule, httpModule],
  }),
);
```

:::warning 严格连接所有权边界（`ownsClient` / `ownsStore`）

- 复用外部连接（`new RedisIdempotencyStore({ client })` 或 `IdempotencyModule.forRoot({ redis })`）时，`ownsClient` 默认为 **`false`**，`store.close()` 不会关闭共享连接。
- 仅当你通过 `url` 让 Store 自己新建连接（或显式设 `ownsClient: true`）时，`close()` 才会关闭底层客户端。
- 同样地，`IdempotencyService` 收到外部 `store` 时 `ownsStore` 默认为 `false`；自动创建的内部存储 `ownsStore` 默认为 `true`。

:::

---

## 下一步

- [编程式幂等与后台任务](./programmatic-and-workers) —— 在 `@sunxjs/queue` 消费者与 Stripe Webhook 中使用 `IdempotencyService.execute()`。
- [事件、错误、自定义存储与契约测试](./events-errors-and-testing) —— 编写自定义 `IdempotencyStore`（含 `bun:sqlite` 完整实现）并运行契约测试。
