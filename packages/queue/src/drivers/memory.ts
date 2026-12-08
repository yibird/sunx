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
import { QueueConfigurationError, QueueStoppedError } from "../errors.ts";
import { assertInteger, isObjectLike, normalizeListDeadLettersOptions } from "../options.ts";

/** `MemoryQueueDriver` 配置项。 */
export interface MemoryQueueDriverOptions {
  /** 可注入时钟（默认系统时钟），测试中可用假时钟实现 0ms 确定性延迟推进。 */
  readonly clock?: QueueClock;
  /** 单队列保留已完成/失败任务记录的最大条数（用于 `getJob` 查询，默认 10,000）。 */
  readonly maxCompletedJobs?: number;
  /** 单队列最大死信保留条数（默认 10,000）。 */
  readonly maxDeadLetters?: number;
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
}

interface DedupEntry {
  readonly jobId: string;
  readonly expiresAt?: number;
}

interface MemoryConsumer {
  readonly concurrency: number;
  readonly handler: (delivery: DriverDelivery) => Promise<void>;
  inFlight: number;
  paused: boolean;
  closed: boolean;
  readonly activePromises: Set<Promise<void>>;
}

interface MemoryQueueState {
  readonly ready: MemoryJobEntry[];
  readyHead: number;
  readonly delayed: Map<string, MemoryJobEntry>;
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
  nextDelayedAt: number;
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
 * 完整支持延迟、优先级、去重、任务查询/移除、死信列表/重放/清空、统计快照与暂停/恢复；
 * 所有内部定时器均支持 `unref()` 并在 `close()` 时彻底清理，适合本地开发与确定性单测。
 */
export class MemoryQueueDriver implements QueueDriver {
  readonly name = "memory";
  readonly capabilities: QueueDriverCapabilities = MEMORY_CAPABILITIES;

  readonly #clock: QueueClock;
  readonly #maxCompletedJobs: number;
  readonly #maxDeadLetters: number;
  readonly #queues = new Map<string, MemoryQueueState>();
  #sequence = 0;
  #closed = false;

  constructor(options: MemoryQueueDriverOptions = {}) {
    if (!isObjectLike(options)) {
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
        if (existing.expiresAt === undefined || existing.expiresAt > now) {
          return Object.freeze({ id: existing.jobId, deduplicated: true });
        }
        state.dedup.delete(job.deduplicationKey);
      }
      const expiresAt =
        job.deduplicationTtlMs === undefined ? undefined : now + job.deduplicationTtlMs;
      state.dedup.set(job.deduplicationKey, {
        jobId: job.id,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      state.dedupOpsSincePrune += 1;
      if (expiresAt !== undefined && expiresAt < state.earliestDedupExpiry) {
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
    };

    state.jobs.set(entry.id, entry);

    if (job.delayMs > 0) {
      state.delayed.set(entry.id, entry);
      this.#scheduleDelayed(job.queue, state, entry.availableAt);
    } else {
      this.#insertReady(state, entry);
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
    // 立即尝试排空已就绪任务，并按需推进已到期延迟任务
    if (state.delayed.size > 0) {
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
        if (state.delayed.size > 0) {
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
    if (entry.deduplicationKey !== undefined) {
      const dedup = state.dedup.get(entry.deduplicationKey);
      if (dedup?.jobId === id) state.dedup.delete(entry.deduplicationKey);
    }

    if (entry.status === "delayed") {
      state.delayed.delete(id);
      this.#scheduleDelayed(queue, state);
    } else if (entry.status === "waiting") {
      for (let i = state.readyHead; i < state.ready.length; i++) {
        if (state.ready[i]!.id === id) {
          if (i === state.readyHead) {
            this.#shiftReady(state);
          } else {
            state.ready.splice(i, 1);
          }
          break;
        }
      }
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
    if (state.delayed.size > 0) {
      this.#promoteDue(queue, state);
    }
    return Object.freeze({
      queue,
      waiting: state.ready.length - state.readyHead,
      delayed: state.delayed.size,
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
    };

    entry.attempt = 0;
    entry.delayMs = 0;
    entry.availableAt = now;
    entry.startedAt = undefined;
    entry.finishedAt = undefined;
    entry.failedReason = undefined;
    entry.status = "waiting";
    entry.sequence = ++this.#sequence;

    state.jobs.set(entry.id, entry);
    this.#insertReady(state, entry);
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
    if (state.delayed.size > 0) {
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
        ready: [],
        readyHead: 0,
        delayed: new Map(),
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
        nextDelayedAt: Number.POSITIVE_INFINITY,
      };
      this.#queues.set(queue, state);
    }
    return state;
  }

  /** 清理已过期的去重键并刷新下一次最早过期时间戳，避免唯一幂等键长期泄漏内存。 */
  #pruneExpiredDedup(state: MemoryQueueState, now: number): void {
    let nextEarliest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of state.dedup) {
      if (entry.expiresAt === undefined) continue;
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

  #insertReady(state: MemoryQueueState, entry: MemoryJobEntry): void {
    // 常规 FIFO / 尾部追加快路径：O(1) push，避免无优先级场景的二分与 splice
    if (
      state.readyHead === state.ready.length ||
      compareReady(state.ready[state.ready.length - 1]!, entry) <= 0
    ) {
      state.ready.push(entry);
      return;
    }
    // 按 (priority asc, availableAt asc, sequence asc) 在有效区间 [readyHead, length) 内二分插入
    let low = state.readyHead;
    let high = state.ready.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareReady(state.ready[mid]!, entry) <= 0) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    state.ready.splice(low, 0, entry);
  }

  /** O(1) 摊还出队：推进队头指针并在空洞超过阈值时批量压缩。 */
  #shiftReady(state: MemoryQueueState): MemoryJobEntry | undefined {
    if (state.readyHead >= state.ready.length) return undefined;
    const entry = state.ready[state.readyHead]!;
    state.ready[state.readyHead] = undefined!;
    state.readyHead += 1;
    if (state.readyHead === state.ready.length) {
      state.ready.length = 0;
      state.readyHead = 0;
    } else if (
      state.readyHead >= COMPACT_HEAD_THRESHOLD &&
      state.readyHead * 2 >= state.ready.length
    ) {
      state.ready.splice(0, state.readyHead);
      state.readyHead = 0;
    }
    return entry;
  }

  #scheduleDelayed(queue: string, state: MemoryQueueState, addedAvailableAt?: number): void {
    if (this.#closed) return;
    if (state.delayed.size === 0) {
      state.nextDelayedAt = Number.POSITIVE_INFINITY;
      if (state.nextTimer !== undefined) {
        this.#clock.clearTimeout(state.nextTimer);
        state.nextTimer = undefined;
        state.nextTimerAt = undefined;
      }
      return;
    }

    // 新增延迟任务晚于当前已预约定时器时直接返回，避免全量扫描 delayed 集合
    if (
      addedAvailableAt !== undefined &&
      state.nextTimer !== undefined &&
      state.nextTimerAt !== undefined &&
      addedAvailableAt >= state.nextTimerAt
    ) {
      return;
    }

    let earliest: number;
    if (addedAvailableAt !== undefined && addedAvailableAt < state.nextDelayedAt) {
      earliest = addedAvailableAt;
    } else {
      earliest = Number.POSITIVE_INFINITY;
      for (const entry of state.delayed.values()) {
        if (entry.availableAt < earliest) earliest = entry.availableAt;
      }
    }

    state.nextDelayedAt = earliest;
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
    if (state.delayed.size === 0) return;
    const now = this.#clock.now();
    if (now < state.nextDelayedAt) return;
    const promoted: MemoryJobEntry[] = [];
    for (const entry of state.delayed.values()) {
      if (entry.availableAt <= now) {
        promoted.push(entry);
      }
    }
    for (const entry of promoted) {
      state.delayed.delete(entry.id);
      entry.status = "waiting";
      entry.delayMs = 0;
      this.#insertReady(state, entry);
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
    if (
      this.#closed ||
      state.paused ||
      state.readyHead >= state.ready.length ||
      state.consumers.size === 0
    ) {
      return;
    }

    for (const consumer of state.consumers) {
      while (!this.#closed && !state.paused && !consumer.closed && !consumer.paused) {
        if (consumer.inFlight >= consumer.concurrency || state.readyHead >= state.ready.length)
          break;
        const entry = this.#shiftReady(state);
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
            state.delayed.set(entry.id, entry);
            this.#scheduleDelayed(queue, state, entry.availableAt);
          } else {
            entry.status = "waiting";
            this.#insertReady(state, entry);
          }
          return;
        }

        state.failedCount += 1;
        entry.finishedAt = finishedAt;
        entry.failedReason = reason;

        if (options.deadLetter) {
          entry.status = "dead-lettered";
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
        // 消费者回调若未主动 ack/nack 而抛出异常，则兜底按非重投失败处理，避免任务永久滞留 active
        if (!settled) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: cause instanceof Error ? cause.message : String(cause),
            error: cause,
          });
        }
      })
      .finally(() => {
        consumer.inFlight -= 1;
        consumer.activePromises.delete(execution);
        if (!this.#closed) {
          if (state.delayed.size > 0) {
            this.#promoteDue(queue, state);
          }
          this.#dispatch(queue, state);
        }
      });

    consumer.activePromises.add(execution);
  }
}
