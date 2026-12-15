# 自定义驱动、拦截器与契约测试

`@sunxjs/queue` 把运行时的每一个关键横切点都抽象成了极简、类型完备的接口，方便你按业务需求无缝扩展：

1. **`QueueInterceptor`**：全局入队与消费拦截器（上下文透传、租户恢复、链路追踪）。
2. **`QueueDriver`**：接入任意底层存储或消息中间件（SQLite、PostgreSQL、SQS、NATS 等）。
3. **`QueueSerializer`**：自定义负载编码、体积限制、压缩或 Schema 校验。
4. **`QueueObserver` & `QueueClock`**：指标与告警观测，以及 0ms 确定性单元测试时钟。
5. **`@sunxjs/queue/testing`**：官方驱动契约测试套件，依据 `capabilities` 自动验证你的自定义驱动。

---

## 1. 全局拦截器（`QueueInterceptor`）

`QueueInterceptor` 包含两个可选钩子，统一覆盖**声明式 `@Processor`/`@Process`** 与 **函数式 `registerWorker()`** 两条路径：

```ts
export interface QueueInterceptor {
  /** 入队前同步调用，可原地向 context.headers 写入只读字符串头。 */
  onEnqueue?(context: QueueEnqueueInterceptorContext): void;
  /** 按洋葱模型包裹每次任务消费执行。 */
  wrapExecution?<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T>;
}
```

:::info 拦截器故障隔离保证

`QueueManager` 对拦截器执行严格异常隔离：

- `onEnqueue()` 抛错会被记录到日志，**不会阻断任务入队**；写入的非字符串头字段会被自动剔除。
- `wrapExecution()` 在调用 `next()` 前抛错时，管理器会记录日志并**继续执行下游处理器**；在 `next()` 成功后抛错时，记录日志而不让任务误判失败；**下游处理器的真实业务异常绝不会被坏拦截器吞没**。

:::

### 完整示例：`TenantContextInterceptor`

在多租户后端中，HTTP 请求通过 `AsyncLocalStorage` 持有当前租户信息；一旦任务异步入队到后台 Worker，`AsyncLocalStorage` 上下文就会断开。下面的拦截器自动在入队时把租户信息写入 `job.headers["x-tenant-id"]`，在消费时无感还原：

```ts
// tenant-interceptor.ts — 运行命令：bun run tenant-interceptor.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { createQueueManager, type QueueInterceptor } from "@sunxjs/queue";

interface TenantContext {
  readonly tenantId: string;
  readonly actorId?: string;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function getCurrentTenant(): TenantContext | undefined {
  return tenantStorage.getStore();
}

export function createTenantContextInterceptor(): QueueInterceptor {
  return {
    onEnqueue(context) {
      const tenant = tenantStorage.getStore();
      if (!tenant) return;
      // 不覆盖调用方显式传入的头
      if (!context.headers["x-tenant-id"]) {
        context.headers["x-tenant-id"] = tenant.tenantId;
      }
      if (tenant.actorId && !context.headers["x-actor-id"]) {
        context.headers["x-actor-id"] = tenant.actorId;
      }
    },

    wrapExecution(job, next) {
      const tenantId = job.headers["x-tenant-id"];
      if (!tenantId) return next();

      const actorId = job.headers["x-actor-id"];
      const restored: TenantContext = actorId ? { tenantId, actorId } : { tenantId };
      return tenantStorage.run(restored, () => next());
    },
  };
}

// 运行验证：在 HTTP 租户上下文中入队，在独立异步 Worker 中自动还原
await using manager = createQueueManager({
  interceptors: [createTenantContextInterceptor()],
});

let observedTenant: TenantContext | undefined;
manager.registerWorker<{ reportId: string }>("reports", async (job) => {
  // 处理器内部及深层调用的 Repository 都可直接读取当前租户
  observedTenant = getCurrentTenant();
  console.log("Worker running for tenant:", observedTenant, "report:", job.data.reportId);
});

await manager.start();

// 模拟来自租户 acme 的请求链路
await tenantStorage.run({ tenantId: "tenant_acme", actorId: "usr_42" }, async () => {
  await manager.queue<{ reportId: string }>("reports").enqueue("export", {
    reportId: "rep_2026_q4",
  });
});

await Bun.sleep(50);
console.log("Verified restored tenantId:", observedTenant?.tenantId); // "tenant_acme"
```

### 内置生态：一行接入全链路追踪（`queueTraceInterceptor`）

如果你同时使用 [`@sunxjs/logger`](/ops/logger) 与 [`@sunxjs/observability`](/ops/observability)，无需手写追踪头透传——直接挂载 `@sunxjs/logger/queue` 提供的 `queueTraceInterceptor()`，即可自动把 HTTP 链路的 W3C `traceparent` 与 `x-request-id` 透传到后台 Worker 日志（并自动生成当前消费节点的 `spanId`）：

```ts
import { QueueModule } from "@sunxjs/queue";
import { queueLoggingObserver, queueTraceInterceptor } from "@sunxjs/logger/queue";
import { queueTelemetry } from "@sunxjs/observability";

export const queueModule = QueueModule.forRoot({
  driver: redisDriver,
  ownsDriver: true,
  interceptors: [
    queueTraceInterceptor({
      extraContext: (job) => ({ tenantId: (job.data as { tenantId?: string })?.tenantId }),
    }),
    createTenantContextInterceptor(),
  ],
  observers: [
    queueTelemetry(telemetry, { driver: "redis" }),
    queueLoggingObserver(auditLogger, { events: ["completed", "deadLettered"] }),
  ],
});
```

---

## 2. 自定义队列驱动（`QueueDriver`）

当你需要把队列持久化到自研存储、SQLite、PostgreSQL（`SKIP LOCKED`）、AWS SQS 或 NATS JetStream 时，只需实现 `QueueDriver` 接口即可无缝获得 `QueueManager` 提供的装饰器发现、任务作用域、拦截器、退避重试与优雅停机能力。

### 核心契约要点

| 成员 | 必填 | 关键语义 |
|---|---|---|
| `name` | 是 | 驱动标识名（如 `"sqlite"`），用于日志、事件与错误诊断 |
| `capabilities` | 是 | 冻结的 `QueueDriverCapabilities`；**诚实声明**每项能力，`false` 的能力不得伪造 |
| `enqueue(job)` | 是 | 写入 `DriverJobEnvelope`（负载已序列化为字符串 `payload`），返回 `{ id, deduplicated? }` |
| `consume(queue, handler, options)` | 是 | 按 `options.concurrency` 拉取并投递 `DriverDelivery`，返回 `DriverSubscription` |
| `DriverDelivery` | — | `attempt` 为 **1-based**；`ack()` 确认成功，`nack({ requeue, delayMs, deadLetter, reason, error, unrecoverable })` 负责重投或进死信（两者均应幂等） |
| `DriverSubscription` | — | `close()` 必须停止拉取新任务并等待本订阅已投递的在途回调全部结束；可选 `pause()` / `resume()` |
| `enqueueBatch?` | 否 | 批量入队优化（如 SQLite 事务、Redis Pipeline）；未实现时管理器自动串行回退到 `enqueue()` |
| `getJob?` / `removeJob?` | 条件 | 当 `capabilities.jobLookup === true` 时必须实现 |
| `listDeadLetters?` / `replayDeadLetter?` / `purgeDeadLetters?` | 条件 | 当 `capabilities.deadLetter === true` 时必须实现 |
| `getStats?` | 条件 | 当 `capabilities.stats === true` 时必须实现 |
| `pause?` / `resume?` / `close?` | 否 | 队列级暂停/恢复与驱动资源清理（如关闭连接句柄） |

:::tip 何时声明 `nativeRetry: true`？

只有当底层中间件**自己负责递增尝试次数、按退避重新调度以及任务锁续租**（如 BullMQ）时，才应声明 `nativeRetry: true`。对绝大多数自定义存储驱动（如 SQLite、PostgreSQL），保持 `nativeRetry: false`，由 `QueueManager` 统一计算退避并调用 `delivery.nack({ requeue: true, delayMs })` 是最简洁可靠的做法。

:::

### 完整示例：基于 `bun:sqlite` 的持久化 `SqliteQueueDriver`

下面实现了一个生产结构清晰的本地持久化 SQLite 队列驱动：开启 WAL 模式，支持 `delay`、`deduplication`、`jobLookup`、`deadLetter`、`stats` 以及事务级 `enqueueBatch()`；由于未实现优先级排序，它**诚实声明 `priority: false`** 并在收到 `priority` 参数时立即抛出 `QueueCapabilityError`——并且可直接通过后文的官方契约测试套件！

```ts
// sqlite-queue-driver.ts
import { Database } from "bun:sqlite";
import {
  QueueCapabilityError,
  QueueStoppedError,
  systemQueueClock,
  type DriverConsumeOptions,
  type DriverDeadLetterRecord,
  type DriverDelivery,
  type DriverEnqueueResult,
  type DriverJobEnvelope,
  type DriverJobRecord,
  type DriverNackOptions,
  type DriverSubscription,
  type JobStatus,
  type ListDeadLettersOptions,
  type QueueClock,
  type QueueDriver,
  type QueueDriverCapabilities,
  type QueueStats,
  type QueueTimerHandle,
} from "@sunxjs/queue";

export interface SqliteQueueDriverOptions {
  /** SQLite 文件路径，默认 `":memory:"`（生产可传如 `"./data/jobs.sqlite"`）。 */
  readonly filename?: string;
  /** 消费者轮询间隔毫秒数，默认 `25`。 */
  readonly pollIntervalMs?: number;
  /** 可注入时钟，支持 0ms 确定性单元测试。 */
  readonly clock?: QueueClock;
}

const SQLITE_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  priority: false, // 诚实声明：该示例不按优先级插队
  deduplication: true,
  jobLookup: true,
  deadLetter: true,
  stats: true,
  nativeRetry: false,
});

interface JobRow {
  id: string;
  queue: string;
  name: string;
  payload: string;
  headers: string;
  status: JobStatus;
  attempt: number;
  max_attempts: number;
  delay_ms: number;
  backoff: string | null;
  timeout: number | null;
  created_at: number;
  available_at: number;
  started_at: number | null;
  finished_at: number | null;
  failed_reason: string | null;
}

interface DeadLetterRow {
  id: string;
  queue: string;
  name: string;
  payload: string;
  headers: string;
  attempts: number;
  max_attempts: number;
  reason: string;
  failed_at: number;
  created_at: number;
}

export class SqliteQueueDriver implements QueueDriver {
  readonly name = "sqlite";
  readonly capabilities: QueueDriverCapabilities = SQLITE_CAPABILITIES;

  readonly #db: Database;
  readonly #clock: QueueClock;
  readonly #pollIntervalMs: number;
  readonly #pausedQueues = new Set<string>();
  readonly #subscriptions = new Set<DriverSubscription>();
  #closed = false;

  constructor(options: SqliteQueueDriverOptions = {}) {
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#clock = options.clock ?? systemQueueClock;
    this.#pollIntervalMs = options.pollIntervalMs ?? 25;

    this.#db.run("PRAGMA journal_mode = WAL;");
    this.#db.run("PRAGMA busy_timeout = 5000;");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS queue_jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        queue TEXT NOT NULL,
        name TEXT NOT NULL,
        payload TEXT NOT NULL,
        headers TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL,
        delay_ms INTEGER NOT NULL DEFAULT 0,
        backoff TEXT,
        timeout INTEGER,
        created_at INTEGER NOT NULL,
        available_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        failed_reason TEXT,
        UNIQUE(queue, id)
      );
      CREATE INDEX IF NOT EXISTS idx_queue_jobs_poll
        ON queue_jobs(queue, status, available_at, seq);

      CREATE TABLE IF NOT EXISTS queue_dedup (
        queue TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        job_id TEXT NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (queue, dedup_key)
      );

      CREATE TABLE IF NOT EXISTS queue_dead_letters (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL,
        queue TEXT NOT NULL,
        name TEXT NOT NULL,
        payload TEXT NOT NULL,
        headers TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        reason TEXT NOT NULL,
        failed_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(queue, id)
      );
    `);
  }

  #assertOpen(): void {
    if (this.#closed) throw new QueueStoppedError("SqliteQueueDriver is closed.");
  }

  #enqueueOneSync(job: DriverJobEnvelope): DriverEnqueueResult {
    if (job.priority !== undefined) {
      throw new QueueCapabilityError(this.name, "priority", job.queue);
    }

    const now = this.#clock.now();
    if (job.deduplicationKey !== undefined) {
      const existing = this.#db
        .query<{ job_id: string; expires_at: number | null }, [string, string]>(
          "SELECT job_id, expires_at FROM queue_dedup WHERE queue = ? AND dedup_key = ?",
        )
        .get(job.queue, job.deduplicationKey);

      if (existing && (existing.expires_at === null || existing.expires_at > now)) {
        return Object.freeze({ id: existing.job_id, deduplicated: true });
      }

      const expiresAt =
        job.deduplicationTtlMs !== undefined ? now + job.deduplicationTtlMs : null;
      this.#db.run(
        `INSERT OR REPLACE INTO queue_dedup (queue, dedup_key, job_id, expires_at)
         VALUES (?, ?, ?, ?)`,
        [job.queue, job.deduplicationKey, job.id, expiresAt],
      );
    }

    const delayMs = Math.max(0, job.delayMs);
    const status: JobStatus = delayMs > 0 ? "delayed" : "waiting";
    const availableAt = now + delayMs;

    this.#db.run(
      `INSERT INTO queue_jobs (
         id, queue, name, payload, headers, status, attempt, max_attempts,
         delay_ms, backoff, timeout, created_at, available_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        job.id,
        job.queue,
        job.name,
        job.payload,
        JSON.stringify(job.headers),
        status,
        job.attempt,
        job.maxAttempts,
        delayMs,
        job.backoff ? JSON.stringify(job.backoff) : null,
        job.timeout ?? null,
        job.createdAt,
        availableAt,
      ],
    );

    return Object.freeze({ id: job.id, deduplicated: false });
  }

  async enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult> {
    this.#assertOpen();
    return this.#db.transaction(() => this.#enqueueOneSync(job))();
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    const runBatch = this.#db.transaction((items: readonly DriverJobEnvelope[]) =>
      items.map((item) => this.#enqueueOneSync(item)),
    );
    return Object.freeze(runBatch(jobs));
  }

  async consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription> {
    this.#assertOpen();
    const concurrency = Math.max(1, options.concurrency);
    const intervalMs = options.pollIntervalMs ?? this.#pollIntervalMs;

    let paused = false;
    let closed = false;
    let inFlight = 0;
    let timer: QueueTimerHandle | undefined;
    const activePromises = new Set<Promise<void>>();

    const claimNext = (): JobRow | undefined => {
      const now = this.#clock.now();
      return this.#db.transaction(() => {
        const row = this.#db
          .query<JobRow, [string, number]>(
            `SELECT * FROM queue_jobs
             WHERE queue = ? AND status IN ('waiting', 'delayed') AND available_at <= ?
             ORDER BY available_at ASC, seq ASC
             LIMIT 1`,
          )
          .get(queue, now);
        if (!row) return undefined;

        const nextAttempt = row.attempt + 1;
        this.#db.run(
          `UPDATE queue_jobs SET status = 'active', attempt = ?, started_at = ?
           WHERE queue = ? AND id = ?`,
          [nextAttempt, now, queue, row.id],
        );
        return { ...row, status: "active" as const, attempt: nextAttempt, started_at: now };
      })();
    };

    const dispatch = (row: JobRow): void => {
      inFlight += 1;
      let settled = false;

      const delivery: DriverDelivery = Object.freeze({
        id: row.id,
        queue: row.queue,
        name: row.name,
        payload: row.payload,
        headers: Object.freeze(JSON.parse(row.headers) as Record<string, string>),
        attempt: row.attempt,
        maxAttempts: row.max_attempts,
        ...(row.backoff ? { backoff: JSON.parse(row.backoff) } : {}),
        ...(row.timeout !== null ? { timeout: row.timeout } : {}),
        createdAt: row.created_at,

        ack: async () => {
          if (settled || this.#closed) return;
          settled = true;
          this.#db.run(
            `UPDATE queue_jobs SET status = 'completed', finished_at = ?
             WHERE queue = ? AND id = ?`,
            [this.#clock.now(), row.queue, row.id],
          );
        },

        nack: async (nackOpts: DriverNackOptions) => {
          if (settled || this.#closed) return;
          settled = true;
          const now = this.#clock.now();
          const reason = nackOpts.reason ?? "Job failed";

          if (nackOpts.requeue) {
            const delayMs = Math.max(0, nackOpts.delayMs ?? 0);
            const nextStatus: JobStatus = delayMs > 0 ? "delayed" : "waiting";
            this.#db.run(
              `UPDATE queue_jobs
               SET status = ?, delay_ms = ?, available_at = ?, failed_reason = ?
               WHERE queue = ? AND id = ?`,
              [nextStatus, delayMs, now + delayMs, reason, row.queue, row.id],
            );
            return;
          }

          if (nackOpts.deadLetter) {
            this.#db.transaction(() => {
              this.#db.run(
                `UPDATE queue_jobs
                 SET status = 'dead-lettered', finished_at = ?, failed_reason = ?
                 WHERE queue = ? AND id = ?`,
                [now, reason, row.queue, row.id],
              );
              this.#db.run(
                `INSERT OR REPLACE INTO queue_dead_letters (
                   id, queue, name, payload, headers, attempts, max_attempts,
                   reason, failed_at, created_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  row.id,
                  row.queue,
                  row.name,
                  row.payload,
                  row.headers,
                  row.attempt,
                  row.max_attempts,
                  reason,
                  now,
                  row.created_at,
                ],
              );
            })();
            return;
          }

          this.#db.run(
            `UPDATE queue_jobs SET status = 'failed', finished_at = ?, failed_reason = ?
             WHERE queue = ? AND id = ?`,
            [now, reason, row.queue, row.id],
          );
        },
      });

      const task = Promise.resolve()
        .then(() => handler(delivery))
        .catch(() => {})
        .finally(() => {
          inFlight -= 1;
          activePromises.delete(task);
          if (!closed && !this.#closed) scheduleTick(0);
        });
      activePromises.add(task);
    };

    const tick = (): void => {
      timer = undefined;
      if (closed || this.#closed) return;
      if (!paused && !this.#pausedQueues.has(queue)) {
        while (inFlight < concurrency) {
          const next = claimNext();
          if (!next) break;
          dispatch(next);
        }
      }
      if (!closed && !this.#closed) scheduleTick(intervalMs);
    };

    const scheduleTick = (delay: number): void => {
      if (timer !== undefined || closed || this.#closed) return;
      timer = this.#clock.setTimeout(tick, delay);
      timer.unref?.();
    };

    scheduleTick(0);

    const subscription: DriverSubscription = {
      pause: () => {
        paused = true;
      },
      resume: () => {
        paused = false;
        scheduleTick(0);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) {
          this.#clock.clearTimeout(timer);
          timer = undefined;
        }
        this.#subscriptions.delete(subscription);
        await Promise.allSettled(activePromises);
      },
    };

    this.#subscriptions.add(subscription);
    return subscription;
  }

  async getJob(queue: string, id: string): Promise<DriverJobRecord | undefined> {
    this.#assertOpen();
    const row = this.#db
      .query<JobRow, [string, string]>("SELECT * FROM queue_jobs WHERE queue = ? AND id = ?")
      .get(queue, id);
    if (!row) return undefined;

    return Object.freeze({
      id: row.id,
      queue: row.queue,
      name: row.name,
      payload: row.payload,
      headers: Object.freeze(JSON.parse(row.headers) as Record<string, string>),
      status: row.status,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      ...(row.delay_ms > 0 ? { delayMs: row.delay_ms } : {}),
      createdAt: row.created_at,
      availableAt: row.available_at,
      ...(row.started_at !== null ? { startedAt: row.started_at } : {}),
      ...(row.finished_at !== null ? { finishedAt: row.finished_at } : {}),
      ...(row.failed_reason !== null ? { failedReason: row.failed_reason } : {}),
    });
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    return this.#db.transaction(() => {
      this.#db.run("DELETE FROM queue_dedup WHERE queue = ? AND job_id = ?", [queue, id]);
      const result = this.#db.run("DELETE FROM queue_jobs WHERE queue = ? AND id = ?", [queue, id]);
      return result.changes > 0;
    })();
  }

  async getStats(queue: string): Promise<QueueStats> {
    this.#assertOpen();
    const rows = this.#db
      .query<{ status: JobStatus; count: number }, [string]>(
        "SELECT status, COUNT(*) as count FROM queue_jobs WHERE queue = ? GROUP BY status",
      )
      .all(queue);

    const counts: Record<JobStatus, number> = {
      waiting: 0,
      delayed: 0,
      active: 0,
      completed: 0,
      failed: 0,
      "dead-lettered": 0,
    };
    for (const row of rows) counts[row.status] = row.count;

    const dlqRow = this.#db
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) as count FROM queue_dead_letters WHERE queue = ?",
      )
      .get(queue);

    return Object.freeze({
      queue,
      waiting: counts.waiting,
      delayed: counts.delayed,
      active: counts.active,
      completed: counts.completed,
      failed: counts.failed,
      deadLettered: dlqRow?.count ?? 0,
      paused: this.#pausedQueues.has(queue),
    });
  }

  async listDeadLetters(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    this.#assertOpen();
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;
    const rows = this.#db
      .query<DeadLetterRow, [string, number, number]>(
        `SELECT * FROM queue_dead_letters
         WHERE queue = ? ORDER BY failed_at DESC, seq DESC LIMIT ? OFFSET ?`,
      )
      .all(queue, limit, offset);

    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          id: row.id,
          queue: row.queue,
          name: row.name,
          payload: row.payload,
          headers: Object.freeze(JSON.parse(row.headers) as Record<string, string>),
          attempts: row.attempts,
          maxAttempts: row.max_attempts,
          reason: row.reason,
          failedAt: row.failed_at,
          createdAt: row.created_at,
        }),
      ),
    );
  }

  async replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    const now = this.#clock.now();
    return this.#db.transaction(() => {
      const dlq = this.#db
        .query<DeadLetterRow, [string, string]>(
          "SELECT * FROM queue_dead_letters WHERE queue = ? AND id = ?",
        )
        .get(queue, id);
      if (!dlq) return false;

      this.#db.run("DELETE FROM queue_dead_letters WHERE queue = ? AND id = ?", [queue, id]);
      this.#db.run(
        `INSERT OR REPLACE INTO queue_jobs (
           id, queue, name, payload, headers, status, attempt, max_attempts,
           delay_ms, created_at, available_at, started_at, finished_at, failed_reason
         ) VALUES (?, ?, ?, ?, ?, 'waiting', 0, ?, 0, ?, ?, NULL, NULL, NULL)`,
        [dlq.id, dlq.queue, dlq.name, dlq.payload, dlq.headers, dlq.max_attempts, dlq.created_at, now],
      );
      return true;
    })();
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    this.#assertOpen();
    const result = this.#db.run("DELETE FROM queue_dead_letters WHERE queue = ?", [queue]);
    return result.changes;
  }

  async pause(queue: string): Promise<void> {
    this.#pausedQueues.add(queue);
  }

  async resume(queue: string): Promise<void> {
    this.#pausedQueues.delete(queue);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([...this.#subscriptions].map((sub) => sub.close()));
    this.#db.close();
  }
}
```

---

## 3. 自定义序列化器（`QueueSerializer`）

驱动层只存储字符串负载，默认使用 `JsonQueueSerializer`（显式拒绝顶层 `undefined`、函数、Symbol、循环引用与 `BigInt` 并抛出 `QueueSerializationError`）。

实现 `QueueSerializer` 可以在不改动任何业务代码的情况下加入**体积上限保护**、**大负载透明 Gzip 压缩**或 **Schema 校验**：

```ts
// bounded-compressed-serializer.ts
import {
  JsonQueueSerializer,
  QueueSerializationError,
  type QueueSerializer,
} from "@sunxjs/queue";

const GZIP_PREFIX = "gz:";

/**
 * 生产增强序列化器：
 * 1. 限制最大单条任务字节数，防止超大负载打爆 Redis / Broker 内存；
 * 2. 超过压缩阈值时自动使用 Bun 原生 gzipSync 压缩并打标，反序列化透明还原。
 */
export class BoundedCompressedSerializer implements QueueSerializer {
  readonly #json = new JsonQueueSerializer();
  readonly #maxBytes: number;
  readonly #compressThresholdBytes: number;

  constructor(options: { maxBytes?: number; compressThresholdBytes?: number } = {}) {
    this.#maxBytes = options.maxBytes ?? 256 * 1024; // 默认 256 KB 上限
    this.#compressThresholdBytes = options.compressThresholdBytes ?? 4 * 1024; // 超过 4 KB 自动压缩
  }

  serialize(value: unknown): string {
    const raw = this.#json.serialize(value);
    const bytes = Buffer.byteLength(raw, "utf8");
    if (bytes > this.#maxBytes) {
      throw new QueueSerializationError(
        "serialize",
        `Job payload size (${bytes} bytes) exceeds maxBytes limit (${this.#maxBytes} bytes).`,
      );
    }

    if (bytes >= this.#compressThresholdBytes) {
      const compressed = Bun.gzipSync(Buffer.from(raw, "utf8"));
      return `${GZIP_PREFIX}${Buffer.from(compressed).toString("base64")}`;
    }
    return raw;
  }

  deserialize<T = unknown>(raw: string): T {
    if (typeof raw !== "string") {
      throw new QueueSerializationError("deserialize", "Serialized payload must be a string.");
    }
    if (raw.startsWith(GZIP_PREFIX)) {
      try {
        const compressed = Buffer.from(raw.slice(GZIP_PREFIX.length), "base64");
        const inflated = new TextDecoder().decode(Bun.gunzipSync(compressed));
        return this.#json.deserialize<T>(inflated);
      } catch (cause) {
        if (cause instanceof QueueSerializationError) throw cause;
        throw new QueueSerializationError("deserialize", "Failed to decompress job payload.", {
          cause,
        });
      }
    }
    return this.#json.deserialize<T>(raw);
  }
}

// 接入模块：QueueModule.forRoot({ serializer: new BoundedCompressedSerializer({ maxBytes: 128 * 1024 }) })
```

---

## 4. 观测器（`QueueObserver`）与确定性时钟（`QueueClock`）

### 自定义指标与告警观测器（`QueueObserver`）

`QueueObserver.record(observation: QueueObservation)` 会接收 7 种冻结观测事件：`enqueued`、`started`、`completed`、`retrying`、`failed`、`deadLettered`、`timedOut`。同步与异步异常均由运行时完全隔离：

```ts
import type { QueueObservation, QueueObserver } from "@sunxjs/queue";

export class QueueAlertObserver implements QueueObserver {
  readonly completedByQueue = new Map<string, number>();

  constructor(private readonly notifyOps: (text: string) => Promise<void>) {}

  async record(obs: QueueObservation): Promise<void> {
    if (obs.kind === "completed") {
      this.completedByQueue.set(obs.queue, (this.completedByQueue.get(obs.queue) ?? 0) + 1);
      return;
    }

    if (obs.kind === "deadLettered" || obs.kind === "timedOut") {
      await this.notifyOps(
        `[ALERT] ${obs.kind} queue=${obs.queue} job=${obs.jobName} (${obs.jobId}) reason=${obs.reason ?? "unknown"}`,
      );
    }
  }
}
```

### 可注入虚拟时钟（`QueueClock`）：0ms 确定性测试延迟与重试

真实生产中，一条任务可能延迟 10 分钟或经历 `1s → 2s → 4s` 指数退避。通过实现 `QueueClock`（默认实现为 `SystemQueueClock` / `systemQueueClock`）并注入到 `MemoryQueueDriver` 与 `createQueueManager()`，单元测试可以在 **0 毫秒**内确定性推进几十分钟的逻辑时间，告别 `Bun.sleep()` 带来的测试慢与偶发抖动：

```ts
// fake-queue-clock.ts
import type { QueueClock, QueueTimerHandle } from "@sunxjs/queue";

const TIMER_ID = Symbol("fake-timer-id");

interface TimerEntry {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export class FakeQueueClock implements QueueClock {
  #now: number;
  #mono = 0;
  #nextId = 1;
  readonly #timers = new Map<number, TimerEntry>();

  constructor(initialNow = 1_700_000_000_000) {
    this.#now = initialNow;
  }

  now(): number {
    return this.#now;
  }

  monotonicNow(): number {
    return this.#mono;
  }

  setTimeout(callback: () => void, delayMs: number): QueueTimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, {
      id,
      dueAt: this.#now + Math.max(0, delayMs),
      callback,
      cancelled: false,
    });
    return {
      unref() {},
      [TIMER_ID]: id,
    } as unknown as QueueTimerHandle;
  }

  clearTimeout(handle: QueueTimerHandle): void {
    const id = (handle as Record<symbol, number | undefined>)[TIMER_ID];
    if (id === undefined) return;
    const entry = this.#timers.get(id);
    if (entry) {
      entry.cancelled = true;
      this.#timers.delete(id);
    }
  }

  /** 按到期顺序推进虚拟时间并触发所有到期回调，每步让出微任务队列。 */
  async advance(ms: number): Promise<void> {
    const target = this.#now + Math.max(0, ms);
    while (true) {
      let next: TimerEntry | undefined;
      for (const timer of this.#timers.values()) {
        if (timer.cancelled) continue;
        if (
          timer.dueAt <= target &&
          (!next || timer.dueAt < next.dueAt || (timer.dueAt === next.dueAt && timer.id < next.id))
        ) {
          next = timer;
        }
      }
      if (!next) break;
      const delta = Math.max(0, next.dueAt - this.#now);
      this.#now = next.dueAt;
      this.#mono += delta;
      this.#timers.delete(next.id);
      next.callback();
      await flushMicrotasks();
    }
    if (target > this.#now) {
      this.#mono += target - this.#now;
      this.#now = target;
    }
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}
```

配合 `bun:test` 在 0ms 内验证 60 秒延迟任务 + 指数退避重试：

```ts
// retry-clock.test.ts
import { expect, test } from "bun:test";
import { createQueueManager, MemoryQueueDriver } from "@sunxjs/queue";
import { FakeQueueClock } from "./fake-queue-clock.ts";

test("60s delayed job with exponential retry runs deterministically in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });
  await using manager = createQueueManager({ driver, ownsDriver: true, clock });

  const attempts: number[] = [];
  manager.registerWorker(
    "billing",
    async (job) => {
      attempts.push(job.attempt);
      if (job.attempt === 1) throw new Error("transient failure");
    },
    {
      maxAttempts: 2,
      backoff: { type: "exponential", delayMs: 5_000 },
    },
  );

  await manager.start();
  await manager.queue("billing").enqueue("sync", { ok: true }, { delayMs: 60_000 });

  await clock.advance(59_999);
  expect(attempts).toEqual([]); // 尚未到期

  await clock.advance(1);
  expect(attempts).toEqual([1]); // 第 60_000ms 触发首次消费并失败

  await clock.advance(5_000);
  expect(attempts).toEqual([1, 2]); // 退避 5_000ms 后第二次重试成功
});
```

---

## 5. 官方驱动契约测试套件（`@sunxjs/queue/testing`）

只要你的自定义驱动通过了 `verifyQueueDriverContract(driver, options?)`，就可以确信它与 `@sunxjs/queue` 全部内置驱动遵循完全一致的语义契约。

### 自动适配能力矩阵的 9 项契约验证

`verifyQueueDriverContract()` 会读取 `driver.capabilities` 并动态决定每项用例的断言方向：

1. **基础入队、消费与 `ack()`**：校验任务名、序列化负载、Headers 透传与 1-based `attempt`。
2. **失败重试与 `nack({ requeue: true })`**：验证重新投递后 `attempt` 严格递增至 `2`。
3. **延迟投递（自适应 `capabilities.delay`）**：
   - `true` 时验证延迟到期前不提前消费、到期后准时投递；
   - `false` 时做**反向诚实验证**，断言传入 `delayMs > 0` 必须抛出 `QueueCapabilityError`。
4. **优先级排序**（`capabilities.priority === true` 时）：验证数值更小的 `priority` 先被消费。
5. **去重**（`capabilities.deduplication === true` 时）：验证同 `deduplicationKey` 第二次入队返回 `deduplicated: true` 且仅消费一次。
6. **任务查询与移除**（`capabilities.jobLookup === true` 时）：验证 `getJob()` 与幂等 `removeJob()`。
7. **死信队列全链路**（`capabilities.deadLetter === true` 时）：验证入死信、`listDeadLetters()`、`replayDeadLetter()` 成功重放与 `purgeDeadLetters()` 清空。
8. **统计快照**（`capabilities.stats === true` 时）：验证 `getStats()` 字段完整性与非负计数。
9. **优雅关闭**（`options.close === true` 时）：验证 `driver.close()` 可顺利结束并释放资源。

### `QueueDriverContractOptions` 参数说明

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `queuePrefix` | `string` | 随机前缀 | 测试使用的物理队列名前缀，避免与真实数据冲突 |
| `timeoutMs` | `number` | `2_000` | 单项断言等待消费的最大毫秒数 |
| `delayMs` | `number` | `40` | 延迟投递用例使用的延迟毫秒数 |
| `advanceClock` | `(ms: number) => void \| Promise<void>` | `undefined` | 虚拟时钟推进钩子，配合 `FakeQueueClock` 实现 0ms 契约测试 |
| `close` | `boolean` | `false` | 是否在末尾调用并验证 `driver.close()` |

### `bun test` 完整验证示例

```ts
// sqlite-queue-driver.test.ts — 运行命令：bun test sqlite-queue-driver.test.ts
import { test } from "bun:test";
import { MemoryQueueDriver } from "@sunxjs/queue";
import { verifyQueueDriverContract } from "@sunxjs/queue/testing";
import { FakeQueueClock } from "./fake-queue-clock.ts";
import { SqliteQueueDriver } from "./sqlite-queue-driver.ts";

test("SqliteQueueDriver satisfies official QueueDriver contract", async () => {
  const clock = new FakeQueueClock();
  const driver = new SqliteQueueDriver({
    filename: ":memory:",
    pollIntervalMs: 10,
    clock,
  });

  await verifyQueueDriverContract(driver, {
    timeoutMs: 2_000,
    delayMs: 50,
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});

test("MemoryQueueDriver satisfies contract with FakeQueueClock in 0ms", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });

  await verifyQueueDriverContract(driver, {
    advanceClock: (ms) => clock.advance(ms),
    close: true,
  });
});
```
