# 栅栏令牌、后台任务与自定义存储

上一章我们用内存存储跑通了单机 HTTP 幂等。一旦走向多节点生产集群、长耗时后台队列和第三方 Webhook，就会遇到三个真正的工程难题：

1. 多节点共享 Redis 锁时，如果**旧请求卡顿导致锁过期，醒来后把新请求刚写好的结果覆盖了**怎么办？
2. 后台队列消费者和第三方 Webhook 没有 HTTP 中间件，怎么做编程式幂等？
3. 如果想用 SQLite、PostgreSQL 或自研 KV 作为幂等存储，怎么保证不漏掉并发和过期的边界细节？

这一章把这三个问题一次讲透，并给出全部可直接运行的完整代码。

---

## 通俗讲透：什么是栅栏令牌（Fencing Token）？

很多人第一次听到“分布式锁 + 栅栏令牌（Fencing Token）”觉得特别晦涩，其实用一个**酒店房卡**的故事一听就懂：

### 没有栅栏令牌时，灾难是如何发生的？

假设你在做一台分布式支付服务，只用了传统的 Redis `SET key value NX PX 30000` 加锁，处理完直接 `SET` 写结果、报错直接 `DEL` 删锁：

```text
t = 0s   请求 A 抢到锁（锁有效期 30s），拿到房卡进房间开始扣款
t = 2s   请求 A 遇到 Full GC 或网络卡顿，在半路昏睡了 35 秒……
t = 30s  锁到期自动过期！Redis 认为房间已经空了
t = 31s  请求 B 合法抢到新锁，迅速完成扣款，写下新结果（或正在执行扣款）
t = 35s  请求 A 突然醒过来，完全不知道自己的锁早就过期了！
         ├─ 如果 A 恰好结束了：A 执行 SET，直接把 B 的新结果盖成旧数据！
         └─ 如果 A 报错退出：A 执行 DEL，把 B 正在用的锁给删了，瞬间引发请求 C 并发双扣！
```

问题的根源在于：**客户端以为自己还持有锁，但 Redis 早就把锁分给别人了**。

### `@sunx/idempotency` 如何用栅栏令牌彻底终结竞态？

解决办法就像现代酒店的智能门锁：**每次办理入住（调用 `begin()`），系统都会生成一张全球唯一的房卡编号——UUIDv7 `lockToken`（栅栏令牌）**，把它写进当前锁记录中。只要换了新住客（锁过期被请求 B 重新抢占），门锁里的合法编号就变成了 `tok-B`，旧房卡 `tok-A` 瞬间作废！

`RedisIdempotencyStore` 内置了 **4 段原子 Lua 脚本**，把「校验令牌 + 修改状态」合并成 Redis 单线程里不可分割的原子操作：

```text
1. ACQUIRE_LUA  ──▶ 键不存在则原子写入 { state: "processing", lockToken, fingerprint } + PX lockTtlMs；
                    键已存在则原样返回既有记录（零二次 GET 竞态）
2. EXTEND_LUA   ──▶ 后台心跳每隔 lockTtlMs / 3（默认 10s）自动续租；
                    仅当 state == "processing" 且 lockToken == ARGV[1] 才延长 PX，否则返回 0 并立即停心跳
3. COMPLETE_LUA ──▶ 仅当 state == "processing" 且 lockToken == ARGV[1] 才原子切为 state = "completed" + PX ttlMs；
                    迟到的请求 A 拿着旧 tok-A 来提交？Lua 脚本比对不匹配，当场返回 0 拒绝覆盖！
4. RELEASE_LUA  ──▶ 仅当 state == "processing" 且 lockToken == ARGV[1] 才原子 DEL；
                    迟到的请求 A 报错退出？绝对不会误删请求 B 的活跃锁！
```

:::tip 后台心跳自动续租（`renewIntervalMs`）

为了避免正常的慢接口（比如跑 45 秒的批处理）误触发锁过期，`IdempotencyService` 会在 `lockTtlMs >= 3000` 时自动开启后台续租心跳，默认每 `Math.floor(lockTtlMs / 3)` 毫秒（30 秒锁租约对应每 10 秒）调用一次 `store.extend(key, lockToken, lockTtlMs)` 续命：

- 可通过 `renewIntervalMs` 调整续租频率，传 `0` 显式关闭。
- 一旦 `store.extend()` 返回 `false`（说明锁已被接管或过期），心跳会自动停止。
- 所有心跳定时器均调用 `.unref?.()`，并在 `complete()`、`release()` 或应用停机 `close()` 时立即清理，绝不阻塞进程优雅退出。

:::

---

## 生产级 `RedisIdempotencyStore` 配置（复用 `Bun.RedisClient`）

`@sunx/idempotency/redis`（同时在根入口 `@sunx/idempotency` 重新导出）直接基于 Bun 1.4+ 原生 `Bun.RedisClient` 实现，零第三方依赖，同时也兼容 `ioredis`（支持 `send(command, args)` 与 `call(command, ...args)` 双协议）。

生产环境强烈建议让幂等存储、限流、队列等模块**复用同一个共享的 `Bun.RedisClient` 连接**，避免连接数膨胀：

```ts
import { createToken, defineModule } from "@sunx/core";
import { HttpFactory, HttpModule } from "@sunx/http";
import {
  IdempotencyMiddleware,
  IdempotencyModule,
  type RedisIdempotencyClient,
} from "@sunx/idempotency";
import { RedisIdempotencyStore } from "@sunx/idempotency/redis";

const SHARED_REDIS = createToken<RedisIdempotencyClient>("app:redis");
const sharedRedis = new Bun.RedisClient(Bun.env.REDIS_URL ?? "redis://127.0.0.1:6379");

const redisModule = defineModule({
  name: "RedisModule",
  providers: [{ provide: SHARED_REDIS, useValue: sharedRedis }],
  exports: [SHARED_REDIS],
});

// 写法 1（最简洁）：直接传入共享客户端，内部自动创建 RedisIdempotencyStore 且 ownsClient = false
const simpleIdempotencyModule = IdempotencyModule.forRoot({
  redis: sharedRedis,
  ttlMs: 24 * 60 * 60 * 1000,
  lockTtlMs: 30_000,
});

// 写法 2（推荐用于生产 DI 架构）：通过 forRootAsync 注入共享 Redis 并自定义 keyPrefix
const idempotencyModule = IdempotencyModule.forRootAsync({
  imports: [redisModule],
  inject: [SHARED_REDIS],
  useFactory: (redis) => ({
    store: new RedisIdempotencyStore({
      client: redis,
      ownsClient: false, // 外部传入 client 时默认即为 false，应用停机绝不误关共享连接
      keyPrefix: "myapp:prod:idempotency", // 默认 "sunx:idempotency"
    }),
    ttlMs: 24 * 60 * 60 * 1000,
    lockTtlMs: 30_000,
    renewIntervalMs: 10_000,
    failureMode: "fail-closed", // 资金类接口宁可 503 也不冒双扣风险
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

- 当你通过 `new RedisIdempotencyStore({ client: sharedRedis })` 或 `IdempotencyModule.forRoot({ redis: sharedRedis })` 复用外部连接时，`ownsClient` 默认为 **`false`**——应用停机调用 `store.close()` 时**绝不会**把共享 Redis 连接关掉。
- 只有当你省略 `client`、通过 `new RedisIdempotencyStore({ url: "redis://..." })` 由存储自己新建连接（或显式传入 `ownsClient: true`）时，`close()` 才会关闭底层客户端。
- 同样地，`IdempotencyService` 收到外部 `store` 时 `ownsStore` 默认为 `false`；自动创建的内部存储 `ownsStore` 默认为 `true`。

:::

---

## 非 HTTP 场景：后台任务与 Webhook 幂等（`IdempotencyService`）

很多重复执行根本不发生在 HTTP 入口：

- **后台消息队列（`@sunx/queue`）**天生是「至少一次投递（at-least-once）」。哪怕上游只入队了一次，Worker 崩溃、超时重试或 Redis Stream `XAUTOCLAIM` 跨节点接管，都会把同一个任务再次投递给消费者。
- **第三方 Webhook**（如 Stripe、微信支付、GitHub）只要在超时窗口内没收到 `200 OK`，就会在接下来数小时到 72 小时内反复重推同一个事件 ID。

在这些场景中，直接注入或创建 `IdempotencyService`，用 **`idempotency.execute(options, fn)`** 包裹副作用代码，即可实现**精确一次（effectively-once）**执行！

### 场景 A：在 `@sunx/queue` 消费者中防止重复发信 / 重复入账

下面的 `@Processor` 将 `IdempotencyService` 注入后台任务处理器。长耗时任务执行期间，服务会自动按 `renewIntervalMs` 调用底层 `store.extend()` 为锁续租，同时联动 `job.signal`；若中途抛错，锁会自动释放让队列安全重试：

```ts
import { Injectable } from "@sunx/core";
import { IdempotencyService } from "@sunx/idempotency";
import { Process, Processor, type JobContext } from "@sunx/queue";

interface ReceiptJob {
  readonly orderId: string;
  readonly email: string;
  readonly amountCents: number;
}

@Injectable(IdempotencyService)
@Processor("receipts")
export class ReceiptProcessor {
  constructor(private readonly idempotency: IdempotencyService) {}

  @Process("send-receipt")
  async handle(job: JobContext<ReceiptJob>): Promise<void> {
    const result = await this.idempotency.execute(
      {
        key: `worker:receipt:${job.data.orderId}`,
        fingerprint: `${job.data.email}:${job.data.amountCents}`,
        ttlMs: 7 * 24 * 60 * 60 * 1000, // 7 天内不重复开具收据
        lockTtlMs: 30_000,              // 处理中锁租约 30s
        renewIntervalMs: 10_000,        // 长任务期间每 10s 自动调用 store.extend() 续租
        signal: job.signal,             // 联动队列停机 / 任务超时取消信号
      },
      async () => {
        // 仅首次抢锁成功时真正生成 PDF 收据并发送邮件
        // 若此处抛错，IdempotencyService 会自动 release 锁，队列下次重试可重新执行
        return { sentAt: new Date().toISOString() };
      },
    );

    if (result.replayed) {
      job.log("Receipt already issued; skipped duplicate delivery", {
        orderId: job.data.orderId,
      });
    }
  }
}
```

### 场景 B：Stripe Webhook 事件去重（完整可运行示例）

无 DI 容器的轻量脚本或 Webhook 处理器也可以直接调用 `createIdempotencyService()`。下面演示如何以 Stripe `event.id` 作为幂等键实现安全去重，以及运维排障用的 `get()` / `delete()` 方法：

```ts
import { createIdempotencyService } from "@sunx/idempotency";

interface StripeWebhookEvent {
  readonly id: string;
  readonly type: "payment_intent.succeeded";
  readonly orderId: string;
  readonly amountCents: number;
}

const idempotency = createIdempotencyService({
  ttlMs: 72 * 60 * 60 * 1000, // 覆盖 Stripe 最长 72 小时重试窗口
  lockTtlMs: 30_000,          // 默认每 10s 自动调用 store.extend() 续租
});

let fulfillCount = 0;

async function handleStripeWebhook(event: StripeWebhookEvent) {
  return idempotency.execute(
    {
      key: `webhook:stripe:${event.id}`,
      fingerprint: `${event.type}:${event.orderId}:${event.amountCents}`,
    },
    async () => {
      fulfillCount += 1;
      return { fulfilled: true, orderId: event.orderId, attempt: fulfillCount };
    },
  );
}

const event: StripeWebhookEvent = {
  id: "evt_1Qx8a92eZvKYlo2C",
  type: "payment_intent.succeeded",
  orderId: "ord_2026",
  amountCents: 19900,
};

try {
  // 1. 首次投递：真实发货一次
  const first = await handleStripeWebhook(event);
  console.log("1st:", first);
  // -> { key: "webhook:stripe:evt_1Qx8a92eZvKYlo2C", replayed: false, value: { fulfilled: true, orderId: "ord_2026", attempt: 1 } }

  // 2. Stripe 重推同一事件：直接重放上次结果，不重复发货！
  const duplicate = await handleStripeWebhook(event);
  console.log("2nd:", duplicate);
  // -> { key: "webhook:stripe:evt_1Qx8a92eZvKYlo2C", replayed: true, value: { fulfilled: true, orderId: "ord_2026", attempt: 1 } }

  // 3. 运维诊断与人工重置
  const snapshot = await idempotency.get(`webhook:stripe:${event.id}`);
  console.log("State:", snapshot?.state, "Fulfill count:", fulfillCount); // -> "completed", 1
  await idempotency.delete(`webhook:stripe:${event.id}`);
} finally {
  await idempotency.close();
}
```

:::info 需要手动编排提交与释放？

如果你正在编写自定义的 RPC / WebSocket / gRPC 中间件，可以调用底层 `await idempotency.begin(options)`，它会返回 `{ status: "acquired", lock }`、`{ status: "replayed", record, waited }` 或 `{ status: "bypassed", reason, error }`。其中的 `lock`（`IdempotencyLockHandle`）会在后台持续按 `renewIntervalMs` 自动调用 `store.extend()` 续租，供你在合适时机手动调用 `lock.complete(value, ttlMs)`、`lock.release(reason)` 或 `lock.stopHeartbeat()`。

:::

---

## 自定义 `IdempotencyStore` 与官方契约测试

如果团队不希望引入 Redis（例如边缘单机服务想直接持久化到 SQLite，或已有 PostgreSQL / DynamoDB），只需实现极简的 `IdempotencyStore` 协议即可无缝接入 `@sunx/idempotency`。

### `IdempotencyStore` 协议一览

| 方法 / 属性 | 必须遵守的核心语义 |
|---|---|
| `readonly name: string` | 存储名称（如 `"sqlite"`、`"postgres"`），用于日志、错误与观测标签 |
| `acquire(input)` | **原子抢锁**：若键不存在或已过期，写入 `state: "processing"`、`lockToken`、`fingerprint` 与 `expiresAt = now + lockTtlMs`，返回 `{ acquired: true, record }`；否则返回 `{ acquired: false, record: existing }` |
| `complete(input)` | **栅栏原子提交**：仅当记录未过期、`state === "processing"` 且 `lockToken` 完全匹配时，切换为 `state: "completed"`、保留原有 `fingerprint`（若未传新值）、写入 `value` 并更新 `expiresAt = now + ttlMs`，返回 `true`；否则返回 `false` |
| `release(key, lockToken)` | **栅栏原子解锁**：仅当记录未过期、`state === "processing"` 且 `lockToken` 匹配时删除记录并返回 `true`；否则返回 `false` |
| `extend(key, lockToken, lockTtlMs)` | **栅栏原子续租**：仅当记录未过期、`state === "processing"` 且 `lockToken` 匹配时更新 `updatedAt = now`、`expiresAt = now + lockTtlMs` 并返回 `true`；否则返回 `false` |
| `get(key)` | 读取当前未过期记录快照；不存在或已过期（`expiresAt <= now`）返回 `undefined` |
| `delete(key)` | 主动删除任意活跃记录（用于运维人工重置）；存在且未过期时返回 `true`，否则返回 `false` |
| `close?()` | 幂等关闭底层受管资源；关闭后的任何操作必须抛出 `IdempotencyClosedError`（`SXI10007`） |

### 完整可运行示例：基于 `bun:sqlite` 的 `SqliteIdempotencyStore`

下面的实现零外部依赖，直接基于 Bun 内置 `bun:sqlite` 与 SQL `WHERE state = 'processing' AND lock_token = ? AND expires_at > ?` 实现原子栅栏校验：

```ts
import { Database } from "bun:sqlite";
import {
  IdempotencyClosedError,
  systemIdempotencyClock,
  type AcquireInput,
  type AcquireResult,
  type CompleteInput,
  type IdempotencyClock,
  type IdempotencyRecord,
  type IdempotencyStore,
} from "@sunx/idempotency";

interface IdempotencyRow {
  readonly key: string;
  readonly state: "processing" | "completed";
  readonly lock_token: string;
  readonly fingerprint: string | null;
  readonly value_json: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly expires_at: number;
}

export interface SqliteIdempotencyStoreOptions {
  /** 默认 `":memory:"`；生产持久化可传入磁盘路径，如 `"./data/idempotency.sqlite"`。 */
  readonly filename?: string;
  /** 可注入时钟，供 `verifyIdempotencyStoreContract()` 做 0ms 确定性 TTL 测试。 */
  readonly clock?: IdempotencyClock;
}

export class SqliteIdempotencyStore implements IdempotencyStore {
  readonly name = "sqlite";
  readonly #db: Database;
  readonly #clock: IdempotencyClock;
  #closed = false;

  constructor(options: SqliteIdempotencyStoreOptions = {}) {
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#clock = options.clock ?? systemIdempotencyClock;

    this.#db.run("PRAGMA journal_mode = WAL;");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS idempotency_records (
        key TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        lock_token TEXT NOT NULL,
        fingerprint TEXT,
        value_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    this.#db.run(
      "CREATE INDEX IF NOT EXISTS idx_idempotency_expires_at ON idempotency_records (expires_at);",
    );
  }

  async acquire<T = unknown>(input: AcquireInput): Promise<AcquireResult<T>> {
    this.#assertOpen();
    const now = this.#clock.now();

    const tx = this.#db.transaction((): AcquireResult<T> => {
      // 先清理同键上已过期的旧记录，避免阻挡后续合法抢锁
      this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [
        input.key,
        now,
      ]);

      const existing = this.#db
        .query<IdempotencyRow, [string]>("SELECT * FROM idempotency_records WHERE key = ?")
        .get(input.key);

      if (existing !== null) {
        return { acquired: false, record: this.#toRecord<T>(existing) };
      }

      const expiresAt = now + input.lockTtlMs;
      this.#db.run(
        `INSERT INTO idempotency_records
          (key, state, lock_token, fingerprint, value_json, created_at, updated_at, expires_at)
         VALUES (?, 'processing', ?, ?, NULL, ?, ?, ?)`,
        [input.key, input.lockToken, input.fingerprint ?? null, now, now, expiresAt],
      );

      return {
        acquired: true,
        record: Object.freeze({
          key: input.key,
          state: "processing" as const,
          lockToken: input.lockToken,
          ...(input.fingerprint === undefined ? {} : { fingerprint: input.fingerprint }),
          createdAt: now,
          updatedAt: now,
          expiresAt,
        }),
      };
    });

    // BEGIN IMMEDIATE 保证并发写事务严格串行，杜绝竞态
    return tx.immediate();
  }

  async complete<T = unknown>(input: CompleteInput<T>): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const valueJson = input.value === undefined ? null : JSON.stringify(input.value);

    // 栅栏令牌原子校验：状态必须为 processing、未过期且 lock_token 完全一致
    const result = this.#db.run(
      `UPDATE idempotency_records
       SET state = 'completed',
           fingerprint = COALESCE(?, fingerprint),
           value_json = ?,
           updated_at = ?,
           expires_at = ?
       WHERE key = ?
         AND state = 'processing'
         AND lock_token = ?
         AND expires_at > ?`,
      [
        input.fingerprint ?? null,
        valueJson,
        now,
        now + input.ttlMs,
        input.key,
        input.lockToken,
        now,
      ],
    );

    return result.changes > 0;
  }

  async release(key: string, lockToken: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();

    const result = this.#db.run(
      `DELETE FROM idempotency_records
       WHERE key = ?
         AND state = 'processing'
         AND lock_token = ?
         AND expires_at > ?`,
      [key, lockToken, now],
    );

    return result.changes > 0;
  }

  async extend(key: string, lockToken: string, lockTtlMs: number): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();

    const result = this.#db.run(
      `UPDATE idempotency_records
       SET updated_at = ?, expires_at = ?
       WHERE key = ?
         AND state = 'processing'
         AND lock_token = ?
         AND expires_at > ?`,
      [now, now + lockTtlMs, key, lockToken, now],
    );

    return result.changes > 0;
  }

  async get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined> {
    this.#assertOpen();
    const now = this.#clock.now();

    const row = this.#db
      .query<IdempotencyRow, [string]>("SELECT * FROM idempotency_records WHERE key = ?")
      .get(key);

    if (row === null) return undefined;
    if (row.expires_at <= now) {
      this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [key, now]);
      return undefined;
    }
    return this.#toRecord<T>(row);
  }

  async delete(key: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();

    const result = this.#db.run(
      "DELETE FROM idempotency_records WHERE key = ? AND expires_at > ?",
      [key, now],
    );
    this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [key, now]);
    return result.changes > 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new IdempotencyClosedError("SqliteIdempotencyStore is closed.");
    }
  }

  #toRecord<T>(row: IdempotencyRow): IdempotencyRecord<T> {
    return Object.freeze({
      key: row.key,
      state: row.state,
      lockToken: row.lock_token,
      ...(row.fingerprint === null ? {} : { fingerprint: row.fingerprint }),
      ...(row.value_json === null ? {} : { value: JSON.parse(row.value_json) as T }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    });
  }
}
```

### 一键运行官方契约测试（`@sunx/idempotency/testing`）

写完自定义 Store 后，只需三行代码即可接入官方 `verifyIdempotencyStoreContract()`，在 `bun test` 中自动验证首次抢锁、重复返回、栅栏令牌防覆盖、释放后重抢、TTL 精确过期、主动 `delete()` 与幂等 `close()` 共 6 项完整契约：

```ts
// sqlite-idempotency-store.test.ts
import { verifyIdempotencyStoreContract } from "@sunx/idempotency/testing";
import { SqliteIdempotencyStore } from "./sqlite-idempotency-store.ts";

verifyIdempotencyStoreContract({
  name: "SqliteIdempotencyStore",
  createStore: (clock) => new SqliteIdempotencyStore({ clock }),
});
```

此外，`@sunx/idempotency/testing` 还导出了 `createFakeRedisClient()`（完整仿真 `Bun.RedisClient` / `ioredis`、PX TTL 以及全部 4 段 Lua 脚本），支持通过 `failNext(error)` 注入故障，方便在无真实 Redis 的 CI 环境中测试 `RedisIdempotencyStore` 与 `fail-closed` / `fail-open` 降级逻辑。

---

## 参考速查：错误码、事件与观测接口

### 1. 稳定错误码（`IDEMPOTENCY_ERROR_CODES`）

所有错误均继承自 `IdempotencyError`，`SXI10xxx` 错误码发布后永久稳定，调用方应通过 `error.code` 或 `instanceof` 判断，不要匹配错误消息文本：

| 错误码 | 常量键 | 错误类 | HTTP 映射 | 关键属性与触发场景 |
|---|---|---|---|---|
| `SXI10000` | `Idempotency` | `IdempotencyError` | — | 所有幂等错误的基类；`cause` 保留底层异常 |
| `SXI10001` | `Configuration` | `IdempotencyConfigurationError` | — | 选项、TTL、装饰器参数、Redis 前缀或存储实例不合法（启动期立即暴露） |
| `SXI10002` | `KeyMissing` | `IdempotencyKeyMissingError` | `400` | `header?`；必填幂等键缺失或自定义 `key` 解析器返回空值 |
| `SXI10003` | `InvalidKey` | `IdempotencyKeyError` | `400` | 幂等键为空白、超过 `maxKeyLength`（默认 `256`）或包含控制字符（`\r`、`\n`、`\0`） |
| `SXI10004` | `Conflict` | `IdempotencyConflictError` | `409`（`in-flight` 附 `Retry-After`） | `key`、`reason`（`"in-flight"` 并发执行中 / `"completed"` 为 `lock-only` 重复命中） |
| `SXI10005` | `PayloadMismatch` | `IdempotencyPayloadMismatchError` | `422` | `key`；相同幂等键携带了不同的请求参数或 SHA-256 指纹 |
| `SXI10006` | `Store` | `IdempotencyStoreError` | `503` | `store`、`operation`；底层存储读写失败且处于 `fail-closed` 模式 |
| `SXI10007` | `Closed` | `IdempotencyClosedError` | — | 对已关闭的 `IdempotencyService` 或 `IdempotencyStore` 执行操作 |
| `SXI10008` | `ResponseTooLarge` | `IdempotencyResponseTooLargeError` | `500`（`expose: false`） | `size`、`maxBytes`；响应体超过 `maxResponseBytes` 且配置 `onResponseTooLarge: "error"` |

### 2. Core `EventBus` 事件表（`IDEMPOTENCY_EVENTS`）

通过 `IdempotencyModule` 注册时会自动接入 `@sunx/core` 的 `EVENT_BUS` 与 `LOGGER`。全部事件负载均为冻结普通对象，监听器异常完全隔离：

| 常量键 | 事件名 | 负载字段 | 触发时机 |
|---|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | `{ key, store, lockTtlMs, timestamp }` | 首次成功获取处理中锁（含 `"wait"` 模式前序失败后重新抢锁成功） |
| `RecordReplayed` | `idempotency.record.replayed` | `{ key, store, waited, durationMs, timestamp }` | 命中已完成记录并重放缓存结果（`waited` 标记是否经 `"wait"` 等待后重放） |
| `RecordCompleted` | `idempotency.record.completed` | `{ key, store, ttlMs, durationMs, timestamp }` | 成功以匹配 `lockToken` 提交完成态 |
| `RecordReleased` | `idempotency.record.released` | `{ key, store, reason, timestamp }` | 异常、非缓存状态码、SSE 流或响应过大时释放锁 |
| `RecordConflict` | `idempotency.record.conflict` | `{ key, store, reason, strategy, timestamp }` | 并发冲突（`"in-flight"`）或 `lock-only` 已完成冲突（`"completed"`） |
| `RecordMismatch` | `idempotency.record.mismatch` | `{ key, store, timestamp }` | 同 Key 请求指纹不一致（`422` 拦截前触发） |
| `StoreFailed` | `idempotency.store.failed` | `{ key, store, operation, failureMode, reason, timestamp }` | 底层存储访问失败（无论 `fail-closed` 还是 `fail-open` 均发出告警事件） |

### 3. 旁路指标观测器（`IdempotencyObserver`）

除了事件总线，还可在 `IdempotencyServiceOptions` / `IdempotencyModule.forRoot()` 中传入 `observer` 采集 Prometheus / OpenTelemetry 指标（每次操作回调 `{ operation, store, key, durationMs, replayed?, error? }`，其中 `operation` 为 `"acquire" | "replay" | "complete" | "release" | "extend" | "conflict" | "mismatch" | "store-error"`，同步抛错与异步拒绝均自动隔离，绝不影响业务主链路）。
