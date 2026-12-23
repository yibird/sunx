---
title: 拦截器、事件、错误与自定义驱动
---

# 拦截器、事件、错误与自定义驱动

`@sunxjs/queue` 将运行时的全部横切点与扩展点抽象为正交、类型完备的接口，涵盖**全局拦截器**、**观测器与领域事件**、**结构化错误体系**、**自定义序列化器**与**自定义队列驱动**五大方向。

---

## 1. 全局拦截器（`QueueInterceptor`）

`QueueInterceptor` 包含两个可选钩子，统一覆盖**声明式 `@Processor` / `@Process`** 与 **函数式 `registerWorker()`** 两条消费路径：

```ts
export interface QueueEnqueueInterceptorContext {
  readonly queue: string;
  readonly jobName: string;
  readonly headers: Record<string, string>;
}

export interface QueueInterceptor {
  /** 入队前同步调用，可在 context.headers 中原地注入字符串头。 */
  onEnqueue?(context: QueueEnqueueInterceptorContext): void;
  /** 按洋葱模型包裹每次任务消费执行。 */
  wrapExecution?<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T>;
}
```

:::info 拦截器故障隔离保证

- `onEnqueue()` 抛错会被记录日志，**不会阻断任务入队**；写入的非字符串头字段会被自动剔除。
- `wrapExecution()` 在调用 `next()` 前抛错时，管理器会记录日志并**继续调用下游处理器**；在 `next()` 成功后抛错时，记录日志而不让任务误判失败；**下游处理器的真实业务异常绝不会被坏拦截器吞没**。

:::

### 完整示例：`TenantContextInterceptor`（跨异步边界透传多租户上下文）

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

await using manager = createQueueManager({
  interceptors: [createTenantContextInterceptor()],
});

let observedTenant: TenantContext | undefined;
manager.registerWorker<{ reportId: string }>("reports", async (job) => {
  observedTenant = getCurrentTenant();
  console.log("Worker running for tenant:", observedTenant, "report:", job.data.reportId);
});

await manager.start();

await tenantStorage.run({ tenantId: "tenant_acme", actorId: "usr_42" }, async () => {
  await manager.queue<{ reportId: string }>("reports").enqueue("export", {
    reportId: "rep_2026_q4",
  });
});

await Bun.sleep(50);
console.log("Verified restored tenantId:", observedTenant?.tenantId); // "tenant_acme"
```

### 一行接入全链路追踪与观测生态

配合 [`@sunxjs/logger`](/ops/logger) 与 [`@sunxjs/observability`](/ops/observability)，可直接挂载现成的 `queueTraceInterceptor()`、`queueLoggingObserver()` 与 `queueTelemetry()`，自动透传 W3C `traceparent` 与 `x-request-id`：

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

## 2. 观测器（`QueueObserver`）与领域事件（`QUEUE_EVENTS`）

### 自定义指标与告警观测器（`QueueObserver`）

`QueueObserver.record(observation: QueueObservation)` 接收 7 种只读冻结观测记录（`QueueObservationKind`：`enqueued`、`started`、`completed`、`retrying`、`failed`、`deadLettered`、`timedOut`），包含 `queue`、`jobId`、`jobName`、`attempt`、`maxAttempts`、`delay`、`duration`、`error`、`reason` 与 `timestamp` 字段；同步与异步异常均由运行时完全隔离：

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
        `[ALERT] ${obs.kind} queue=${obs.queue} job=${obs.jobName} (${obs.jobId}) duration=${obs.duration ?? 0}ms reason=${obs.reason ?? "unknown"}`,
      );
    }
  }
}
```

### 全部 9 个领域事件（`QUEUE_EVENTS`）

`QueueManager` 会向 `@sunxjs/core` 的 `EVENT_BUS` 发布 9 类冻结领域事件（遵循跨包点分隔 lowerCamelCase 过去时命名约定，监听器异常完全隔离）：

| 常量键 | 事件名 | 负载类型（`QueueEventPayloadMap`） | 关键字段 |
|---|---|---|---|
| `QUEUE_EVENTS.JobEnqueued` | `queue.job.enqueued` | `QueueJobEnqueuedEvent` | `queue`, `jobId`, `jobName`, `delay`, `deduplicated`, `timestamp` |
| `QUEUE_EVENTS.JobStarted` | `queue.job.started` | `QueueJobStartedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `startedAt` |
| `QUEUE_EVENTS.JobCompleted` | `queue.job.completed` | `QueueJobCompletedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `duration`, `finishedAt` |
| `QUEUE_EVENTS.JobRetrying` | `queue.job.retrying` | `QueueJobRetryingEvent` | `queue`, `jobId`, `jobName`, `attempt`, `nextAttempt`, `maxAttempts`, `delay`, `reason`, `timestamp` |
| `QUEUE_EVENTS.JobFailed` | `queue.job.failed` | `QueueJobFailedEvent` | `queue`, `jobId`, `jobName`, `attempt`, `maxAttempts`, `duration`, `reason`, `unrecoverable`, `finishedAt` |
| `QUEUE_EVENTS.JobDeadLettered` | `queue.job.deadLettered` | `QueueJobDeadLetteredEvent` | `queue`, `jobId`, `jobName`, `attempts`, `maxAttempts`, `reason`, `failedAt` |
| `QUEUE_EVENTS.JobTimedOut` | `queue.job.timedOut` | `QueueJobTimedOutEvent` | `queue`, `jobId`, `jobName`, `attempt`, `timeout`, `timestamp` |
| `QUEUE_EVENTS.WorkerStarted` | `queue.worker.started` | `QueueWorkerStartedEvent` | `queue`, `concurrency`, `driver`, `timestamp` |
| `QUEUE_EVENTS.WorkerStopped` | `queue.worker.stopped` | `QueueWorkerStoppedEvent` | `queue`, `driver`, `timestamp` |

```ts
import { EVENT_BUS, type EventBus } from "@sunxjs/core";
import { QUEUE_EVENTS, type QueueEventPayloadMap } from "@sunxjs/queue";

function onQueueEvent<K extends keyof QueueEventPayloadMap>(
  events: EventBus,
  event: K,
  listener: (payload: QueueEventPayloadMap[K]) => void,
): void {
  events.on(event, (payload) => listener(payload as QueueEventPayloadMap[K]));
}

const events = app.get<EventBus>(EVENT_BUS);
onQueueEvent(events, QUEUE_EVENTS.JobRetrying, (e) => {
  console.warn(`Retrying ${e.queue}/${e.jobName} (${e.attempt}->${e.nextAttempt}) in ${e.delay}ms`);
});
```

---

## 3. 错误体系参考（全部 11 个 `QueueError` 类）

`@sunxjs/queue` 导出了 1 个错误基类、10 个具体子类以及 `isUnrecoverableError()` 判定函数。调用方应始终通过 `instanceof` 与结构化字段分支处理，不要匹配错误消息字符串：

| 错误类 | 扩展属性 | 典型触发场景 |
|---|---|---|
| `QueueError` | — | 所有队列错误的基类 |
| `QueueConfigurationError` | — | 模块选项、退避配置、驱动实现非法，或缺少可选 peer 依赖（`bullmq` / `rabbitmq-client`） |
| `QueueDefinitionError` | — | `@Processor` / `@Process` 修饰目标非法、队列名/任务名/`jobId`/headers 非法、处理器缺少 `@Process` 方法、无匹配路由 |
| `QueueDriverError` | `driver?`, `operation?`, `queue?`, `cause?` | 底层驱动在入队、消费、确认、查询、连接管理或等待队列超限时失败 |
| `QueueSerializationError` | `operation: "serialize" \| "deserialize"`, `cause?` | 任务负载序列化或反序列化失败（如顶层 `undefined`、循环引用、`BigInt`、非法 JSON） |
| `QueueCapabilityError` | `driver`, `capability`, `queue?` | 在未声明对应能力的驱动上请求 `delay`、`priority`、`deduplication`、`jobLookup`、`deadLetter` 或 `stats` |
| `QueueTimeoutError` | `queue`, `jobId`, `timeout` | 任务单次执行超过 `timeout`（同时作为 `job.signal.reason` 传入） |
| `QueueNotFoundError` | `queue`, `jobId?` | 指定的队列或任务不存在 |
| `QueueStoppedError` | — | 管理器或驱动处于 `"stopping"` / `"stopped"` 时尝试入队、注册、重放死信或启动；停机取消时作为 `job.signal.reason` |
| `DuplicateProcessorError` | `queue`, `jobName` | 同一队列的同一任务名（含 `"*"`）重复注册处理器 |
| `UnrecoverableJobError` | `unrecoverable: true` | 声明不可恢复业务失败，立即跳过剩余重试并转入死信队列（配合 `isUnrecoverableError()` 使用） |

```ts
import { QueueCapabilityError, QueueDriverError, QueueStoppedError } from "@sunxjs/queue";

try {
  await ordersQueue.enqueue("sync", payload, { priority: 1 });
} catch (error) {
  if (error instanceof QueueCapabilityError) {
    console.error(`Driver "${error.driver}" does not support "${error.capability}"`);
  } else if (error instanceof QueueStoppedError) {
    console.warn("Queue is shutting down; reject new HTTP request with 503");
  } else if (error instanceof QueueDriverError) {
    console.error(`Driver "${error.driver}" failed on ${error.operation}:`, error.cause);
  } else {
    throw error;
  }
}
```

---

## 4. 自定义序列化器（`QueueSerializer`）

驱动层仅存储字符串负载，默认使用 `JsonQueueSerializer`（显式拒绝顶层 `undefined`、函数、Symbol、循环引用与 `BigInt` 并抛出 `QueueSerializationError`）。实现 `QueueSerializer` 可无侵入地增加**体积上限保护**、**透明压缩**或 **Schema 校验**：

```ts
// bounded-compressed-serializer.ts
import {
  JsonQueueSerializer,
  QueueSerializationError,
  type QueueSerializer,
} from "@sunxjs/queue";

const GZIP_PREFIX = "gz:";

export class BoundedCompressedSerializer implements QueueSerializer {
  readonly #json = new JsonQueueSerializer();
  readonly #maxBytes: number;
  readonly #compressThresholdBytes: number;

  constructor(options: { maxBytes?: number; compressThresholdBytes?: number } = {}) {
    this.#maxBytes = options.maxBytes ?? 256 * 1024;
    this.#compressThresholdBytes = options.compressThresholdBytes ?? 4 * 1024;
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
```

---

## 5. 自定义队列驱动（`QueueDriver`）

接入 SQLite、PostgreSQL（`FOR UPDATE SKIP LOCKED`）、AWS SQS 或 NATS JetStream 时，只需实现 `QueueDriver` 即可自动复用 `QueueManager` 的装饰器发现、惰性任务作用域、拦截器、退避重试与优雅停机能力。

### 核心契约清单

| 成员 | 必填 | 关键语义 |
|---|---|---|
| `name` | 是 | 驱动标识名（如 `"sqlite"`），用于日志、事件与错误诊断 |
| `capabilities` | 是 | 冻结的 `QueueDriverCapabilities`；**诚实声明**每项能力，`false` 的能力不得伪造 |
| `enqueue(job)` | 是 | 写入 `DriverJobEnvelope`（`payload` 已序列化为字符串），返回 `{ id, deduplicated? }` |
| `consume(queue, handler, options)` | 是 | 按 `options.concurrency` 拉取并投递 `DriverDelivery`，返回 `DriverSubscription` |
| `DriverDelivery` | — | `attempt` 为 **1-based**；`ack()` 与 `nack({ requeue, delay, deadLetter, reason, error, unrecoverable })` 均应幂等 |
| `DriverSubscription` | — | `close()` 停止拉取新任务并等待本订阅全部在途回调结束；可选 `pause()` / `resume()` |
| `enqueueBatch?` | 否 | 批量入队优化（如 SQLite 事务、Redis Pipeline）；未实现时管理器自动串行回退 |
| `getJob?` / `removeJob?` | 条件 | 当 `capabilities.jobLookup === true` 时必须实现 |
| `listDeadLetters?` / `replayDeadLetter?` / `purgeDeadLetters?` | 条件 | 当 `capabilities.deadLetter === true` 时必须实现 |
| `getStats?` | 条件 | 当 `capabilities.stats === true` 时必须实现 |
| `pause?` / `resume?` / `close?` | 否 | 队列级暂停/恢复与驱动资源清理 |

:::tip 何时设置 `nativeRetry: true`？

仅当底层引擎**自己负责递增尝试次数、调度退避延迟并续租任务锁**（如 BullMQ）时才应声明 `nativeRetry: true`。对绝大多数自定义存储驱动（SQLite、PostgreSQL、SQS），保持 `nativeRetry: false`，由 `QueueManager` 统一计算退避并调用 `delivery.nack({ requeue: true, delay })` 最简洁可靠。

:::

### 完整示例：基于 `bun:sqlite` 的持久化 `SqliteQueueDriver`

下面的 SQLite 驱动开启 WAL 模式，完整支持 `delay`、`deduplication`、`jobLookup`、`deadLetter`、`stats` 与事务级 `enqueueBatch()`，并诚实声明 `priority: false`（可在下一章直接通过 `@sunxjs/queue/testing` 官方契约验证）：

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
  readonly filename?: string;
  readonly pollInterval?: number;
  readonly clock?: QueueClock;
}

const SQLITE_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  priority: false,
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
  delay: number;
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
  readonly #pollInterval: number;
  readonly #pausedQueues = new Set<string>();
  readonly #subscriptions = new Set<DriverSubscription>();
  #closed = false;

  constructor(options: SqliteQueueDriverOptions = {}) {
    this.#db = new Database(options.filename ?? ":memory:", { create: true });
    this.#clock = options.clock ?? systemQueueClock;
    this.#pollInterval = options.pollInterval ?? 25;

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
        delay INTEGER NOT NULL DEFAULT 0,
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

      const expiresAt = job.deduplicationTtl !== undefined ? now + job.deduplicationTtl : null;
      this.#db.run(
        "INSERT OR REPLACE INTO queue_dedup (queue, dedup_key, job_id, expires_at) VALUES (?, ?, ?, ?)",
        [job.queue, job.deduplicationKey, job.id, expiresAt],
      );
    }

    const delay = Math.max(0, job.delay);
    const status: JobStatus = delay > 0 ? "delayed" : "waiting";
    this.#db.run(
      `INSERT INTO queue_jobs (
         id, queue, name, payload, headers, status, attempt, max_attempts,
         delay, backoff, timeout, created_at, available_at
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
        delay,
        job.backoff ? JSON.stringify(job.backoff) : null,
        job.timeout ?? null,
        job.createdAt,
        now + delay,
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
    const interval = options.pollInterval ?? this.#pollInterval;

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
             ORDER BY available_at ASC, seq ASC LIMIT 1`,
          )
          .get(queue, now);
        if (!row) return undefined;

        const nextAttempt = row.attempt + 1;
        this.#db.run(
          "UPDATE queue_jobs SET status = 'active', attempt = ?, started_at = ? WHERE queue = ? AND id = ?",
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
            "UPDATE queue_jobs SET status = 'completed', finished_at = ? WHERE queue = ? AND id = ?",
            [this.#clock.now(), row.queue, row.id],
          );
        },
        nack: async (nackOpts: DriverNackOptions) => {
          if (settled || this.#closed) return;
          settled = true;
          const now = this.#clock.now();
          const reason = nackOpts.reason ?? "Job failed";

          if (nackOpts.requeue) {
            const delay = Math.max(0, nackOpts.delay ?? 0);
            const nextStatus: JobStatus = delay > 0 ? "delayed" : "waiting";
            this.#db.run(
              "UPDATE queue_jobs SET status = ?, delay = ?, available_at = ?, failed_reason = ? WHERE queue = ? AND id = ?",
              [nextStatus, delay, now + delay, reason, row.queue, row.id],
            );
            return;
          }

          if (nackOpts.deadLetter) {
            this.#db.transaction(() => {
              this.#db.run(
                "UPDATE queue_jobs SET status = 'dead-lettered', finished_at = ?, failed_reason = ? WHERE queue = ? AND id = ?",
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
            "UPDATE queue_jobs SET status = 'failed', finished_at = ?, failed_reason = ? WHERE queue = ? AND id = ?",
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
      if (!closed && !this.#closed) scheduleTick(interval);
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
      ...(row.delay > 0 ? { delay: row.delay } : {}),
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
        "SELECT * FROM queue_dead_letters WHERE queue = ? ORDER BY failed_at DESC, seq DESC LIMIT ? OFFSET ?",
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
           delay, created_at, available_at, started_at, finished_at, failed_reason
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

## 下一步

- **[契约测试](/infra/queue/testing)**：用 `@sunxjs/queue/testing` 的 `verifyQueueDriverContract()` 与 `FakeQueueClock` 在 0ms 内验证自定义驱动与重试逻辑。
