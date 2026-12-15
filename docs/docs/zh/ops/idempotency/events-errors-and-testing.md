---
title: 事件、错误、自定义存储与契约测试
---

# 事件、错误、自定义存储与契约测试

本章汇总 `@sunxjs/idempotency` 的扩展与运维参考：如何编写自定义 `IdempotencyStore`（附零依赖 `bun:sqlite` 完整实现）、如何用官方契约测试一键验证，以及全部领域错误类、Core `EventBus` 事件与观测器契约。

---

## 一、自定义 `IdempotencyStore` 与官方契约测试

### 1. `IdempotencyStore` 协议契约

| 方法 / 属性 | 必须遵守的核心语义 |
|---|---|
| `readonly name: string` | 存储名称（如 `"sqlite"`、`"postgres"`），用于日志、错误与观测标签 |
| `acquire(input)` | **原子抢锁**：键不存在或已过期时写入 `state: "processing"`、`lockToken`、`fingerprint` 与 `expiresAt = now + lockTtlMs`，返回 `{ acquired: true, record }`；否则返回 `{ acquired: false, record: existing }` |
| `complete(input)` | **栅栏原子提交**：仅当未过期、`state === "processing"` 且 `lockToken` 完全匹配时切换为 `state: "completed"`、保留原有 `fingerprint`、写入 `value` 并更新 `expiresAt = now + ttlMs`，返回 `true`；否则返回 `false` |
| `release(key, lockToken)` | **栅栏原子解锁**：仅当未过期、`state === "processing"` 且 `lockToken` 匹配时删除记录并返回 `true`；否则返回 `false` |
| `extend(key, lockToken, lockTtlMs)` | **栅栏原子续租**：仅当未过期、`state === "processing"` 且 `lockToken` 匹配时延长 `expiresAt = now + lockTtlMs` 并返回 `true`；否则返回 `false` |
| `get(key)` | 读取未过期记录快照；不存在或 `expiresAt <= now` 返回 `undefined` |
| `delete(key)` | 主动删除活跃记录（运维人工重置）；存在且未过期时返回 `true`，否则返回 `false` |
| `close?()` | 幂等关闭受管资源；关闭后任何操作必须抛出 `IdempotencyClosedError` |

### 2. 完整示例：基于 `bun:sqlite` 的 `SqliteIdempotencyStore`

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
} from "@sunxjs/idempotency";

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

export class SqliteIdempotencyStore implements IdempotencyStore {
  readonly name = "sqlite";
  readonly #db: Database;
  readonly #clock: IdempotencyClock;
  #closed = false;

  constructor(options: { readonly filename?: string; readonly clock?: IdempotencyClock } = {}) {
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
      // 先清理已过期记录，避免阻挡后续合法抢锁
      this.#db.run("DELETE FROM idempotency_records WHERE key = ? AND expires_at <= ?", [
        input.key,
        now,
      ]);
      const existing = this.#db
        .query<IdempotencyRow, [string]>("SELECT * FROM idempotency_records WHERE key = ?")
        .get(input.key);
      if (existing !== null) return { acquired: false, record: this.#toRecord<T>(existing) };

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

    // BEGIN IMMEDIATE 保证并发写事务严格串行
    return tx.immediate();
  }

  async complete<T = unknown>(input: CompleteInput<T>): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const valueJson = input.value === undefined ? null : JSON.stringify(input.value);
    const result = this.#db.run(
      `UPDATE idempotency_records
       SET state = 'completed', fingerprint = COALESCE(?, fingerprint),
           value_json = ?, updated_at = ?, expires_at = ?
       WHERE key = ? AND state = 'processing' AND lock_token = ? AND expires_at > ?`,
      [input.fingerprint ?? null, valueJson, now, now + input.ttlMs, input.key, input.lockToken, now],
    );
    return result.changes > 0;
  }

  async release(key: string, lockToken: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const result = this.#db.run(
      "DELETE FROM idempotency_records WHERE key = ? AND state = 'processing' AND lock_token = ? AND expires_at > ?",
      [key, lockToken, now],
    );
    return result.changes > 0;
  }

  async extend(key: string, lockToken: string, lockTtlMs: number): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    const result = this.#db.run(
      "UPDATE idempotency_records SET updated_at = ?, expires_at = ? WHERE key = ? AND state = 'processing' AND lock_token = ? AND expires_at > ?",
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
    if (this.#closed) throw new IdempotencyClosedError("SqliteIdempotencyStore is closed.");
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

### 3. 一键运行契约测试与 Redis 离线仿真（`@sunxjs/idempotency/testing`）

```ts
import { verifyIdempotencyStoreContract } from "@sunxjs/idempotency/testing";
import { SqliteIdempotencyStore } from "./sqlite-idempotency-store.ts";

// 自动验证首次抢锁、重复返回、栅栏令牌防覆盖、释放重抢、TTL 过期、delete() 与幂等 close()
verifyIdempotencyStoreContract({
  name: "SqliteIdempotencyStore",
  createStore: (clock) => new SqliteIdempotencyStore({ clock }),
});
```

`@sunxjs/idempotency/testing` 还导出 `createFakeRedisClient()`（完整仿真 `Bun.RedisClient` / `ioredis`、PX TTL 与 4 段 Lua 脚本），并支持 `failNext(error)` 注入故障，方便在无 Redis 的 CI 环境测试 `fail-closed` / `fail-open` 降级逻辑。

---

## 二、领域错误体系（`IdempotencyError`）

所有错误均继承自 `IdempotencyError`，请通过 `instanceof` 与结构化属性判断：

| 错误类 | HTTP 映射 | 关键属性与触发场景 |
|---|---|---|
| `IdempotencyError` | — | 所有幂等错误的基类；`cause` 保留底层异常 |
| `IdempotencyConfigurationError` | — | 选项、TTL、装饰器参数、Redis 前缀或存储实例不合法（启动期快速失败） |
| `IdempotencyKeyMissingError` | `400` | `header?`；必填幂等键缺失或自定义 `key` 解析器返回空值 |
| `IdempotencyKeyError` | `400` | 幂等键为空白、超过 `maxKeyLength`（默认 `256`）或包含控制字符（`\r`、`\n`、`\0`） |
| `IdempotencyConflictError` | `409`（`in-flight` 附 `Retry-After`） | `key`、`reason`（`"in-flight"` 并发执行中 / `"completed"` 为 `lock-only` 重复命中） |
| `IdempotencyPayloadMismatchError` | `422` | `key`；同 Key 携带了不同的请求参数或 SHA-256 指纹 |
| `IdempotencyStoreError` | `503` | `store`、`operation`；底层存储读写失败且处于 `fail-closed` 模式 |
| `IdempotencyClosedError` | — | 对已关闭的 `IdempotencyService` 或 `IdempotencyStore` 执行操作 |
| `IdempotencyResponseTooLargeError` | `500`（`expose: false`） | `size`、`maxBytes`；响应体超过 `maxResponseBytes` 且 `onResponseTooLarge: "error"` |

---

## 三、Core `EventBus` 事件与观测器（`IDEMPOTENCY_EVENTS`）

通过 `IdempotencyModule` 注册时会自动接入 `EVENT_BUS` 与 `LOGGER`，全部事件负载均为冻结对象，监听器异常完全隔离：

| 常量键 | 事件名 | 负载字段 | 触发时机 |
|---|---|---|---|
| `RecordAcquired` | `idempotency.record.acquired` | `{ key, store, lockTtlMs, timestamp }` | 首次成功获取处理中锁 |
| `RecordReplayed` | `idempotency.record.replayed` | `{ key, store, waited, durationMs, timestamp }` | 命中已完成记录并重放缓存结果 |
| `RecordCompleted` | `idempotency.record.completed` | `{ key, store, ttlMs, durationMs, timestamp }` | 成功以匹配 `lockToken` 提交完成态 |
| `RecordReleased` | `idempotency.record.released` | `{ key, store, reason, timestamp }` | 异常、非缓存状态码、SSE 流或响应过大时释放锁 |
| `RecordConflict` | `idempotency.record.conflict` | `{ key, store, reason, strategy, timestamp }` | 并发冲突（`"in-flight"`）或 `lock-only` 已完成冲突（`"completed"`） |
| `RecordMismatch` | `idempotency.record.mismatch` | `{ key, store, timestamp }` | 同 Key 请求指纹不一致（`422` 拦截前触发） |
| `StoreFailed` | `idempotency.store.failed` | `{ key, store, operation, failureMode, reason, timestamp }` | 底层存储访问失败（`fail-closed` 与 `fail-open` 均触发） |

此外，还可在 `IdempotencyModule.forRoot({ observer })` 中传入 `IdempotencyObserver`，每次操作回调 `{ operation, store, key, durationMs, replayed?, error? }`（`operation` 为 `"acquire" | "replay" | "complete" | "release" | "extend" | "conflict" | "mismatch" | "store-error"`），同步抛错与异步拒绝均自动隔离。
