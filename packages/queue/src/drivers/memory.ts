import { errorMessage, isNonArrayObject } from "@sunxjs/core/internal";
import {
  systemQueueClock,
  type DriverConsumeOptions,
  type DriverDeadLetterRecord,
  type DriverDelivery,
  type DriverEnqueueResult,
  type DriverJobEnvelope,
  type DriverJobRecord,
  type DriverNackOptions,
  type DriverSubscription,
  type ListDeadLettersOptions,
  type QueueClock,
  type QueueDriver,
  type QueueDriverCapabilities,
  type QueueStats,
  type QueueTimerHandle,
} from "../contracts.ts";
import { QueueConfigurationError, QueueDriverError, QueueStoppedError } from "../errors.ts";
import { assertInteger, normalizeListDeadLettersOptions } from "../options.ts";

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

interface MemoryJobEntry {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  delayMs: number;
  readonly backoff?: DriverJobEnvelope["backoff"];
  readonly timeout?: number;
  readonly deduplicationKey?: string;
  readonly createdAt: number;
  availableAt: number;
  startedAt?: number;
  finishedAt?: number;
  failedReason?: string;
  status: DriverJobRecord["status"];
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  sequence: number;
  heapIndex: number;
}

interface DedupEntry {
  readonly jobId: string;
  readonly expiresAt: number;
}

interface MemoryConsumer {
  readonly concurrency: number;
  readonly handler: (delivery: DriverDelivery) => Promise<void>;
  inFlight: number;
  paused: boolean;
  closed: boolean;
  readonly activePromises: Set<Promise<void>>;
}

class MinHeap<T extends { heapIndex: number }> {
  readonly #items: T[] = [];
  readonly #compare: (left: T, right: T) => number;

  constructor(compare: (left: T, right: T) => number) {
    this.#compare = compare;
  }

  get size(): number {
    return this.#items.length;
  }

  peek(): T | undefined {
    return this.#items[0];
  }

  push(item: T): void {
    const index = this.#items.length;
    item.heapIndex = index;
    this.#items.push(item);
    this.#siftUp(index);
  }

  pop(): T | undefined {
    const items = this.#items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    top.heapIndex = -1;
    const last = items.pop()!;
    if (items.length > 0) {
      last.heapIndex = 0;
      items[0] = last;
      this.#siftDown(0);
    }
    return top;
  }

  removeAt(index: number): boolean {
    const items = this.#items;
    if (index < 0 || index >= items.length) return false;
    const target = items[index]!;
    target.heapIndex = -1;
    const last = items.pop()!;
    if (index < items.length) {
      last.heapIndex = index;
      items[index] = last;
      this.#siftUp(index);
      this.#siftDown(last.heapIndex);
    }
    return true;
  }

  #siftUp(index: number): void {
    const items = this.#items;
    const compare = this.#compare;
    const item = items[index]!;
    let current = index;
    while (current > 0) {
      const parentIndex = (current - 1) >>> 1;
      const parent = items[parentIndex]!;
      if (compare(item, parent) >= 0) break;
      items[current] = parent;
      parent.heapIndex = current;
      current = parentIndex;
    }
    items[current] = item;
    item.heapIndex = current;
  }

  #siftDown(index: number): void {
    const items = this.#items;
    const compare = this.#compare;
    const length = items.length;
    const item = items[index]!;
    let current = index;
    while (true) {
      const leftIndex = (current << 1) + 1;
      if (leftIndex >= length) break;
      const rightIndex = leftIndex + 1;
      let smallestIndex = leftIndex;
      if (rightIndex < length && compare(items[rightIndex]!, items[leftIndex]!) < 0) {
        smallestIndex = rightIndex;
      }
      const smallest = items[smallestIndex]!;
      if (compare(smallest, item) >= 0) break;
      items[current] = smallest;
      smallest.heapIndex = current;
      current = smallestIndex;
    }
    items[current] = item;
    item.heapIndex = current;
  }
}

interface MemoryQueueState {
  readonly readyHeap: MinHeap<MemoryJobEntry>;
  readonly delayedHeap: MinHeap<MemoryJobEntry>;
  readonly active: Map<string, MemoryJobEntry>;
  readonly jobs: Map<string, MemoryJobEntry>;
  readonly terminalOrder: string[];
  terminalHead: number;
  readonly dedup: Map<string, DedupEntry>;
  earliestDedupExpiry: number;
  dedupOpsSincePrune: number;
  dedupNextPruneSize: number;
  readonly deadLetters: Map<string, DriverDeadLetterRecord>;
  readonly consumers: Set<MemoryConsumer>;
  paused: boolean;
  completedCount: number;
  failedCount: number;
  nextTimer?: QueueTimerHandle;
  nextTimerAt?: number;
}

const COMPACT_HEAD_THRESHOLD = 256;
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

function compareReady(left: MemoryJobEntry, right: MemoryJobEntry): number {
  const leftPriority = left.priority ?? Number.POSITIVE_INFINITY;
  const rightPriority = right.priority ?? Number.POSITIVE_INFINITY;
  if (leftPriority !== rightPriority) return leftPriority - rightPriority;
  if (left.availableAt !== right.availableAt) return left.availableAt - right.availableAt;
  return left.sequence - right.sequence;
}

function compareDelayed(left: MemoryJobEntry, right: MemoryJobEntry): number {
  if (left.availableAt !== right.availableAt) return left.availableAt - right.availableAt;
  return left.sequence - right.sequence;
}

function toJobRecord(entry: MemoryJobEntry): DriverJobRecord {
  return Object.freeze({
    id: entry.id,
    queue: entry.queue,
    name: entry.name,
    payload: entry.payload,
    headers: entry.headers,
    status: entry.status,
    attempt: entry.attempt,
    maxAttempts: entry.maxAttempts,
    ...(entry.priority === undefined ? {} : { priority: entry.priority }),
    ...(entry.delayMs > 0 ? { delayMs: entry.delayMs } : {}),
    createdAt: entry.createdAt,
    availableAt: entry.availableAt,
    ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
    ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
    ...(entry.failedReason === undefined ? {} : { failedReason: entry.failedReason }),
  });
}

/**
 * 零依赖进程内队列驱动。
 * 使用二叉最小堆管理就绪与延迟队列（O(log N) 入队、移除与晋升），
 * 完整支持延迟、优先级、带默认 TTL 的去重、可选等待队列上限、任务查询/移除、死信列表/重放/清空、统计快照与暂停/恢复；
 * 所有内部定时器均支持 `unref()` 并在 `close()` 时彻底清理，适合本地开发与确定性单测。
 */
export class MemoryQueueDriver implements QueueDriver {
  readonly name = "memory";
  readonly capabilities: QueueDriverCapabilities = MEMORY_CAPABILITIES;

  readonly #clock: QueueClock;
  readonly #maxCompletedJobs: number;
  readonly #maxDeadLetters: number;
  readonly #maxWaitingJobs: number | undefined;
  readonly #defaultDeduplicationTtlMs: number;
  readonly #queues = new Map<string, MemoryQueueState>();
  #sequence = 0;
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
      sequence: ++this.#sequence,
      heapIndex: -1,
    };

    state.jobs.set(entry.id, entry);

    if (job.delayMs > 0) {
      state.delayedHeap.push(entry);
      this.#scheduleDelayed(job.queue, state);
    } else {
      state.readyHeap.push(entry);
      this.#dispatch(job.queue, state);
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
      this.#promoteDue(queue, state);
    }
    this.#dispatch(queue, state);

    return {
      pause: () => {
        consumer.paused = true;
      },
      resume: () => {
        if (consumer.closed) return;
        consumer.paused = false;
        if (state.delayedHeap.size > 0) {
          this.#promoteDue(queue, state);
        }
        this.#dispatch(queue, state);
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
      this.#scheduleDelayed(queue, state);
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
      this.#promoteDue(queue, state);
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
      sequence: ++this.#sequence,
      heapIndex: -1,
    };

    entry.attempt = 0;
    entry.delayMs = 0;
    entry.availableAt = now;
    entry.startedAt = undefined;
    entry.finishedAt = undefined;
    entry.failedReason = undefined;
    entry.status = "waiting";
    entry.sequence = ++this.#sequence;
    entry.heapIndex = -1;

    state.jobs.set(entry.id, entry);
    state.readyHeap.push(entry);
    this.#dispatch(queue, state);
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
      this.#promoteDue(queue, state);
    }
    this.#dispatch(queue, state);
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

  #scheduleDelayed(queue: string, state: MemoryQueueState): void {
    if (this.#closed) return;
    const earliestEntry = state.delayedHeap.peek();
    if (!earliestEntry) {
      if (state.nextTimer !== undefined) {
        this.#clock.clearTimeout(state.nextTimer);
        state.nextTimer = undefined;
        state.nextTimerAt = undefined;
      }
      return;
    }

    const earliest = earliestEntry.availableAt;
    if (state.nextTimer !== undefined && state.nextTimerAt === earliest) {
      return;
    }
    if (state.nextTimer !== undefined) {
      this.#clock.clearTimeout(state.nextTimer);
    }

    const waitMs = Math.max(0, earliest - this.#clock.now());
    state.nextTimerAt = earliest;
    const handle = this.#clock.setTimeout(() => {
      state.nextTimer = undefined;
      state.nextTimerAt = undefined;
      if (this.#closed) return;
      this.#promoteDue(queue, state);
      this.#dispatch(queue, state);
    }, waitMs);
    handle.unref?.();
    state.nextTimer = handle;
  }

  #promoteDue(queue: string, state: MemoryQueueState): void {
    const earliest = state.delayedHeap.peek();
    if (!earliest) return;
    const now = this.#clock.now();
    if (now < earliest.availableAt) return;
    while (state.delayedHeap.size > 0) {
      const next = state.delayedHeap.peek()!;
      if (next.availableAt > now) break;
      state.delayedHeap.pop();
      next.status = "waiting";
      next.delayMs = 0;
      state.readyHeap.push(next);
    }
    this.#scheduleDelayed(queue, state);
  }

  #recordTerminal(state: MemoryQueueState, id: string): void {
    state.terminalOrder.push(id);
    while (state.terminalOrder.length - state.terminalHead > this.#maxCompletedJobs) {
      const oldest = state.terminalOrder[state.terminalHead]!;
      state.terminalOrder[state.terminalHead] = "";
      state.terminalHead += 1;
      const entry = state.jobs.get(oldest);
      if (entry && (entry.status === "completed" || entry.status === "failed")) {
        this.#pruneDedupForJob(state, entry);
        state.jobs.delete(oldest);
      }
    }
    if (state.terminalHead === state.terminalOrder.length) {
      state.terminalOrder.length = 0;
      state.terminalHead = 0;
    } else if (
      state.terminalHead >= COMPACT_HEAD_THRESHOLD &&
      state.terminalHead * 2 >= state.terminalOrder.length
    ) {
      state.terminalOrder.splice(0, state.terminalHead);
      state.terminalHead = 0;
    }
  }

  #dispatch(queue: string, state: MemoryQueueState): void {
    if (this.#closed || state.paused || state.readyHeap.size === 0 || state.consumers.size === 0) {
      return;
    }

    for (const consumer of state.consumers) {
      while (!this.#closed && !state.paused && !consumer.closed && !consumer.paused) {
        if (consumer.inFlight >= consumer.concurrency || state.readyHeap.size === 0) break;
        const entry = state.readyHeap.pop();
        if (!entry) break;
        this.#deliver(queue, state, consumer, entry);
      }
    }
  }

  #deliver(
    queue: string,
    state: MemoryQueueState,
    consumer: MemoryConsumer,
    entry: MemoryJobEntry,
  ): void {
    const now = this.#clock.now();
    entry.attempt += 1;
    entry.status = "active";
    entry.startedAt = now;
    state.active.set(entry.id, entry);
    consumer.inFlight += 1;

    let settled = false;
    const releaseActive = (): void => {
      state.active.delete(entry.id);
    };

    const delivery: DriverDelivery = Object.freeze({
      id: entry.id,
      queue: entry.queue,
      name: entry.name,
      payload: entry.payload,
      headers: entry.headers,
      attempt: entry.attempt,
      maxAttempts: entry.maxAttempts,
      ...(entry.priority === undefined ? {} : { priority: entry.priority }),
      ...(entry.backoff === undefined ? {} : { backoff: entry.backoff }),
      ...(entry.timeout === undefined ? {} : { timeout: entry.timeout }),
      createdAt: entry.createdAt,
      ...(entry.driverOptions === undefined ? {} : { driverOptions: entry.driverOptions }),
      ack: async () => {
        if (settled) return;
        settled = true;
        releaseActive();
        entry.status = "completed";
        entry.finishedAt = this.#clock.now();
        state.completedCount += 1;
        this.#recordTerminal(state, entry.id);
      },
      nack: async (options: DriverNackOptions) => {
        if (settled) return;
        settled = true;
        releaseActive();
        const finishedAt = this.#clock.now();
        const reason = options.reason ?? "Job failed";

        if (options.requeue) {
          const delayMs = Math.max(0, options.delayMs ?? 0);
          entry.failedReason = reason;
          entry.delayMs = delayMs;
          entry.availableAt = finishedAt + delayMs;
          entry.sequence = ++this.#sequence;
          if (delayMs > 0) {
            entry.status = "delayed";
            state.delayedHeap.push(entry);
            this.#scheduleDelayed(queue, state);
          } else {
            entry.status = "waiting";
            state.readyHeap.push(entry);
          }
          return;
        }

        state.failedCount += 1;
        entry.finishedAt = finishedAt;
        entry.failedReason = reason;

        if (options.deadLetter) {
          entry.status = "dead-lettered";
          // 复用不可变 payload 字符串与冻结 headers 引用，避免死信记录重复分配大对象。
          const dlqRecord: DriverDeadLetterRecord = Object.freeze({
            id: entry.id,
            queue: entry.queue,
            name: entry.name,
            payload: entry.payload,
            headers: entry.headers,
            attempts: entry.attempt,
            maxAttempts: entry.maxAttempts,
            reason,
            failedAt: finishedAt,
            createdAt: entry.createdAt,
          });
          state.deadLetters.set(entry.id, dlqRecord);
          while (state.deadLetters.size > this.#maxDeadLetters) {
            const firstKey = state.deadLetters.keys().next().value;
            if (firstKey === undefined) break;
            state.deadLetters.delete(firstKey);
            const evicted = state.jobs.get(firstKey);
            if (evicted?.status === "dead-lettered") {
              this.#pruneDedupForJob(state, evicted);
              state.jobs.delete(firstKey);
            }
          }
        } else {
          entry.status = "failed";
          this.#recordTerminal(state, entry.id);
        }
      },
    });

    const execution = Promise.resolve()
      .then(() => consumer.handler(delivery))
      .catch(async (cause) => {
        if (!settled) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: errorMessage(cause),
            error: cause,
          });
        }
      })
      .finally(() => {
        consumer.inFlight -= 1;
        consumer.activePromises.delete(execution);
        if (!this.#closed) {
          if (state.delayedHeap.size > 0) {
            this.#promoteDue(queue, state);
          }
          this.#dispatch(queue, state);
        }
      });

    consumer.activePromises.add(execution);
  }
}
