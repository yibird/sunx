import { isNonArrayObject } from "@sunxjs/core/internal";
import {
  systemQueueClock,
  type DriverConsumeOptions,
  type DriverDeadLetterRecord,
  type DriverDelivery,
  type DriverEnqueueResult,
  type DriverJobEnvelope,
  type DriverJobRecord,
  type DriverSubscription,
  type ListDeadLettersOptions,
  type QueueClock,
  type QueueDriver,
  type QueueDriverCapabilities,
  type QueueStats,
} from "../../contracts.ts";
import { QueueConfigurationError, QueueDriverError, QueueStoppedError } from "../../errors.ts";
import { assertInteger } from "../../options/validation.ts";
import { normalizeListDeadLettersOptions } from "../../options/jobs.ts";
import { MemoryDelivery } from "./delivery.ts";
import {
  type MemoryJobEntry,
  type MemoryConsumer,
  type MemoryQueueState,
  compareReady,
  compareDelayed,
  toJobRecord,
} from "./state.ts";
import { MinHeap } from "./heap.ts";

/** 默认去重键 TTL（24 小时，与 `RedisQueueDriver` 对齐）。 */
const DEFAULT_DEDUPLICATION_TTL_MS = 86_400_000;

/** `MemoryQueueDriver` 配置项。 */
export interface MemoryQueueDriverOptions {
  /** 可注入时钟（默认系统时钟），测试中可用假时钟实现 0ms 确定性延迟推进。 */
  readonly clock?: QueueClock;
  /** 单队列保留已完成/失败任务记录的最大条数（用于 `getJob` 查询，默认 10,000）。 */
  readonly maxCompletedJobs?: number;
  /** 单队列最大死信保留条数（默认 10,000）。 */
  readonly maxDeadLetters?: number;
  /** 单队列最大等待任务数上限；省略表示不限制，超限时 `enqueue()` 抛出 `QueueDriverError`。 */
  readonly maxWaitingJobs?: number;
  /** 未显式指定 `deduplicationTtlMs` 时使用的默认去重键过期毫秒数（默认 86,400,000）。 */
  readonly defaultDeduplicationTtlMs?: number;
}

const DEDUP_PRUNE_THRESHOLD = 256;

const MEMORY_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  priority: true,
  deduplication: true,
  jobLookup: true,
  deadLetter: true,
  stats: true,
  nativeRetry: false,
});

/**
 * 零依赖进程内队列驱动。
 * 使用二叉最小堆管理就绪与延迟队列（O(log N) 入队、移除与晋升），
 * 完整支持延迟、优先级、带默认 TTL 的去重、可选等待队列上限、任务查询/移除、死信列表/重放/清空、统计快照与暂停/恢复；
 * 所有内部定时器均支持 `unref()` 并在 `close()` 时彻底清理，适合本地开发与确定性单测。
 */
export class MemoryQueueDriver implements QueueDriver {
  readonly #delivery: MemoryDelivery;

  readonly name = "memory";
  readonly capabilities: QueueDriverCapabilities = MEMORY_CAPABILITIES;

  readonly #clock: QueueClock;
  readonly #maxCompletedJobs: number;
  readonly #maxDeadLetters: number;
  readonly #maxWaitingJobs: number | undefined;
  readonly #defaultDeduplicationTtlMs: number;
  readonly #queues = new Map<string, MemoryQueueState>();
  #closed = false;

  constructor(options: MemoryQueueDriverOptions = {}) {
    if (!isNonArrayObject(options)) {
      throw new QueueConfigurationError("MemoryQueueDriver options must be an object.");
    }
    this.#clock = options.clock ?? systemQueueClock;
    this.#maxCompletedJobs =
      options.maxCompletedJobs === undefined
        ? 10_000
        : assertInteger(options.maxCompletedJobs, 1, Number.MAX_SAFE_INTEGER, "maxCompletedJobs");
    this.#maxDeadLetters =
      options.maxDeadLetters === undefined
        ? 10_000
        : assertInteger(options.maxDeadLetters, 1, Number.MAX_SAFE_INTEGER, "maxDeadLetters");
    this.#maxWaitingJobs =
      options.maxWaitingJobs === undefined
        ? undefined
        : assertInteger(options.maxWaitingJobs, 1, Number.MAX_SAFE_INTEGER, "maxWaitingJobs");
    this.#defaultDeduplicationTtlMs =
      options.defaultDeduplicationTtlMs === undefined
        ? DEFAULT_DEDUPLICATION_TTL_MS
        : assertInteger(
            options.defaultDeduplicationTtlMs,
            1,
            Number.MAX_SAFE_INTEGER,
            "defaultDeduplicationTtlMs",
          );

    this.#delivery = new MemoryDelivery({
      clock: this.#clock,
      maxCompletedJobs: this.#maxCompletedJobs,
      maxDeadLetters: this.#maxDeadLetters,
      isClosed: () => this.#closed,
      pruneDedupForJob: this.#pruneDedupForJob.bind(this),
    });
  }

  async enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult> {
    this.#assertOpen();
    const state = this.#queueState(job.queue);
    const now = this.#clock.now();

    if (
      state.earliestDedupExpiry <= now &&
      (state.dedup.size <= DEDUP_PRUNE_THRESHOLD ||
        state.dedupOpsSincePrune >= DEDUP_PRUNE_THRESHOLD ||
        state.dedup.size >= state.dedupNextPruneSize)
    ) {
      this.#pruneExpiredDedup(state, now);
    }

    if (job.deduplicationKey !== undefined) {
      const existing = state.dedup.get(job.deduplicationKey);
      if (existing !== undefined) {
        if (existing.expiresAt > now) {
          return Object.freeze({ id: existing.jobId, deduplicated: true });
        }
        state.dedup.delete(job.deduplicationKey);
      }
    }

    if (
      job.delayMs <= 0 &&
      this.#maxWaitingJobs !== undefined &&
      state.readyHeap.size >= this.#maxWaitingJobs
    ) {
      throw new QueueDriverError(
        `Queue "${job.queue}" reached maxWaitingJobs limit (${this.#maxWaitingJobs}).`,
        { driver: this.name, operation: "enqueue", queue: job.queue },
      );
    }

    if (job.deduplicationKey !== undefined) {
      const ttlMs = job.deduplicationTtlMs ?? this.#defaultDeduplicationTtlMs;
      const expiresAt = now + ttlMs;
      state.dedup.set(job.deduplicationKey, {
        jobId: job.id,
        expiresAt,
      });
      state.dedupOpsSincePrune += 1;
      if (expiresAt < state.earliestDedupExpiry) {
        state.earliestDedupExpiry = expiresAt;
      }
    }

    const availableAt = now + Math.max(0, job.delayMs);
    const entry: MemoryJobEntry = {
      id: job.id,
      queue: job.queue,
      name: job.name,
      payload: job.payload,
      headers: job.headers,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      ...(job.priority === undefined ? {} : { priority: job.priority }),
      delayMs: job.delayMs,
      ...(job.backoff === undefined ? {} : { backoff: job.backoff }),
      ...(job.timeout === undefined ? {} : { timeout: job.timeout }),
      ...(job.deduplicationKey === undefined ? {} : { deduplicationKey: job.deduplicationKey }),
      createdAt: job.createdAt,
      availableAt,
      status: job.delayMs > 0 ? "delayed" : "waiting",
      ...(job.driverOptions === undefined ? {} : { driverOptions: job.driverOptions }),
      sequence: ++this.#delivery.sequence,
      heapIndex: -1,
    };

    state.jobs.set(entry.id, entry);

    if (job.delayMs > 0) {
      state.delayedHeap.push(entry);
      this.#delivery.scheduleDelayed(job.queue, state);
    } else {
      state.readyHeap.push(entry);
      this.#delivery.dispatch(job.queue, state);
    }

    return Object.freeze({ id: entry.id, deduplicated: false });
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    const results: DriverEnqueueResult[] = [];
    for (const job of jobs) {
      results.push(await this.enqueue(job));
    }
    return Object.freeze(results);
  }

  async consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription> {
    this.#assertOpen();
    const state = this.#queueState(queue);
    const consumer: MemoryConsumer = {
      concurrency: Math.max(1, options.concurrency),
      handler,
      inFlight: 0,
      paused: false,
      closed: false,
      activePromises: new Set(),
    };
    state.consumers.add(consumer);
    if (state.delayedHeap.size > 0) {
      this.#delivery.promoteDue(queue, state);
    }
    this.#delivery.dispatch(queue, state);

    return {
      pause: () => {
        consumer.paused = true;
      },
      resume: () => {
        if (consumer.closed) return;
        consumer.paused = false;
        if (state.delayedHeap.size > 0) {
          this.#delivery.promoteDue(queue, state);
        }
        this.#delivery.dispatch(queue, state);
      },
      close: async () => {
        if (consumer.closed) return;
        consumer.closed = true;
        state.consumers.delete(consumer);
        if (consumer.activePromises.size > 0) {
          await Promise.allSettled([...consumer.activePromises]);
        }
      },
    };
  }

  async getJob(queue: string, id: string): Promise<DriverJobRecord | undefined> {
    const state = this.#queues.get(queue);
    if (!state) return undefined;
    const entry = state.jobs.get(id);
    return entry === undefined ? undefined : toJobRecord(entry);
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    const state = this.#queues.get(queue);
    if (!state) return false;
    const entry = state.jobs.get(id);
    if (!entry) return false;

    state.jobs.delete(id);
    this.#pruneDedupForJob(state, entry);

    if (entry.status === "delayed") {
      state.delayedHeap.removeAt(entry.heapIndex);
      this.#delivery.scheduleDelayed(queue, state);
    } else if (entry.status === "waiting") {
      state.readyHeap.removeAt(entry.heapIndex);
    } else if (entry.status === "dead-lettered") {
      state.deadLetters.delete(id);
    }

    return true;
  }

  async getStats(queue: string): Promise<QueueStats> {
    const state = this.#queues.get(queue);
    if (!state) {
      return Object.freeze({
        queue,
        waiting: 0,
        delayed: 0,
        active: 0,
        completed: 0,
        failed: 0,
        deadLettered: 0,
        paused: false,
      });
    }
    if (state.delayedHeap.size > 0) {
      this.#delivery.promoteDue(queue, state);
    }
    return Object.freeze({
      queue,
      waiting: state.readyHeap.size,
      delayed: state.delayedHeap.size,
      active: state.active.size,
      completed: state.completedCount,
      failed: state.failedCount,
      deadLettered: state.deadLetters.size,
      paused: state.paused,
    });
  }

  async listDeadLetters(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    const { limit, offset } = normalizeListDeadLettersOptions(options);
    const state = this.#queues.get(queue);
    if (!state) return Object.freeze([]);
    const all = [...state.deadLetters.values()];
    return Object.freeze(all.slice(offset, offset + limit));
  }

  async replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    const state = this.#queues.get(queue);
    if (!state) return false;
    const record = state.deadLetters.get(id);
    if (!record) return false;

    state.deadLetters.delete(id);
    const now = this.#clock.now();
    const existing = state.jobs.get(id);
    const entry: MemoryJobEntry = existing ?? {
      id: record.id,
      queue: record.queue,
      name: record.name,
      payload: record.payload,
      headers: record.headers,
      attempt: 0,
      maxAttempts: record.maxAttempts,
      delayMs: 0,
      createdAt: record.createdAt,
      availableAt: now,
      status: "waiting",
      sequence: ++this.#delivery.sequence,
      heapIndex: -1,
    };

    entry.attempt = 0;
    entry.delayMs = 0;
    entry.availableAt = now;
    entry.startedAt = undefined;
    entry.finishedAt = undefined;
    entry.failedReason = undefined;
    entry.status = "waiting";
    entry.sequence = ++this.#delivery.sequence;
    entry.heapIndex = -1;

    state.jobs.set(entry.id, entry);
    state.readyHeap.push(entry);
    this.#delivery.dispatch(queue, state);
    return true;
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    const state = this.#queues.get(queue);
    if (!state) return 0;
    const count = state.deadLetters.size;
    for (const id of state.deadLetters.keys()) {
      const entry = state.jobs.get(id);
      if (entry?.status === "dead-lettered") {
        this.#pruneDedupForJob(state, entry);
        state.jobs.delete(id);
      }
    }
    state.deadLetters.clear();
    return count;
  }

  async pause(queue: string): Promise<void> {
    const state = this.#queueState(queue);
    state.paused = true;
  }

  async resume(queue: string): Promise<void> {
    const state = this.#queueState(queue);
    state.paused = false;
    if (state.delayedHeap.size > 0) {
      this.#delivery.promoteDue(queue, state);
    }
    this.#delivery.dispatch(queue, state);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const pending: Promise<void>[] = [];
    for (const state of this.#queues.values()) {
      if (state.nextTimer !== undefined) {
        this.#clock.clearTimeout(state.nextTimer);
        state.nextTimer = undefined;
        state.nextTimerAt = undefined;
      }
      for (const consumer of state.consumers) {
        consumer.closed = true;
        for (const p of consumer.activePromises) pending.push(p);
      }
      state.consumers.clear();
    }
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new QueueStoppedError("MemoryQueueDriver has been closed.");
    }
  }

  #queueState(queue: string): MemoryQueueState {
    let state = this.#queues.get(queue);
    if (!state) {
      state = {
        readyHeap: new MinHeap(compareReady),
        delayedHeap: new MinHeap(compareDelayed),
        active: new Map(),
        jobs: new Map(),
        terminalOrder: [],
        terminalHead: 0,
        dedup: new Map(),
        earliestDedupExpiry: Number.POSITIVE_INFINITY,
        dedupOpsSincePrune: 0,
        dedupNextPruneSize: DEDUP_PRUNE_THRESHOLD,
        deadLetters: new Map(),
        consumers: new Set(),
        paused: false,
        completedCount: 0,
        failedCount: 0,
      };
      this.#queues.set(queue, state);
    }
    return state;
  }

  #pruneDedupForJob(state: MemoryQueueState, entry: MemoryJobEntry): void {
    if (entry.deduplicationKey === undefined) return;
    const dedup = state.dedup.get(entry.deduplicationKey);
    if (dedup?.jobId === entry.id) {
      state.dedup.delete(entry.deduplicationKey);
    }
  }

  /** 清理已过期的去重键并刷新下一次最早过期时间戳，避免唯一幂等键长期泄漏内存。 */
  #pruneExpiredDedup(state: MemoryQueueState, now: number): void {
    let nextEarliest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of state.dedup) {
      if (entry.expiresAt <= now) {
        state.dedup.delete(key);
      } else if (entry.expiresAt < nextEarliest) {
        nextEarliest = entry.expiresAt;
      }
    }
    state.earliestDedupExpiry = nextEarliest;
    state.dedupOpsSincePrune = 0;
    state.dedupNextPruneSize = Math.max(DEDUP_PRUNE_THRESHOLD, state.dedup.size * 2);
  }
}
