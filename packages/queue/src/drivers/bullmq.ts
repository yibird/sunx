import { isRecord } from "@sunxjs/core/internal";
import type {
  DriverConsumeOptions,
  DriverDeadLetterRecord,
  DriverDelivery,
  DriverEnqueueResult,
  DriverJobEnvelope,
  DriverJobRecord,
  DriverNackOptions,
  DriverSubscription,
  JobStatus,
  ListDeadLettersOptions,
  QueueBackoffOptions,
  QueueDriver,
  QueueDriverCapabilities,
  QueueStats,
} from "../contracts.ts";
import { QueueConfigurationError, QueueDriverError, QueueStoppedError } from "../errors.ts";
import { normalizeListDeadLettersOptions } from "../options.ts";

/** 与 `bullmq` `Job` 兼容的最小结构接口（无需静态安装 `bullmq` 类型即可完整校验）。 */
export interface BullMQJobLike {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade?: number;
  readonly timestamp?: number;
  readonly processedOn?: number;
  readonly finishedOn?: number;
  readonly failedReason?: string;
  readonly opts?: {
    readonly attempts?: number;
    readonly delay?: number;
    readonly priority?: number;
    readonly backoff?: number | { readonly type: string; readonly delay?: number };
    readonly jobId?: string;
  };
  getState(): Promise<string>;
  remove(): Promise<void>;
  retry(state?: "failed" | "completed"): Promise<void>;
  discard?(): Promise<void> | void;
}

/** 与 `bullmq` `Queue` 兼容的最小结构接口。 */
export interface BullMQQueueLike {
  add(name: string, data: unknown, opts?: Record<string, unknown>): Promise<BullMQJobLike>;
  addBulk?(
    jobs: readonly {
      readonly name: string;
      readonly data: unknown;
      readonly opts?: Record<string, unknown>;
    }[],
  ): Promise<readonly BullMQJobLike[]>;
  getJob(id: string): Promise<BullMQJobLike | undefined | null>;
  getFailed(start?: number, end?: number): Promise<readonly BullMQJobLike[]>;
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
  clean?(grace: number, limit: number, type?: string): Promise<readonly string[]>;
  isPaused(): Promise<boolean>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
}

/** 与 `bullmq` `Worker` 兼容的最小结构接口。 */
export interface BullMQWorkerLike {
  pause(doNotWaitActive?: boolean): Promise<void> | void;
  resume(): void | Promise<void>;
  close(force?: boolean): Promise<void>;
}

/** `bullmq` 模块导出结构（可通过 `options.bullmq` 注入以便无 Redis 单测）。 */
export interface BullMQModuleLike {
  readonly Queue: new (name: string, opts?: Record<string, unknown>) => BullMQQueueLike;
  readonly Worker: new (
    name: string,
    processor: (job: BullMQJobLike) => Promise<unknown>,
    opts?: Record<string, unknown>,
  ) => BullMQWorkerLike;
  readonly UnrecoverableError?: new (message?: string) => Error;
}

/** `BullMQQueueDriver` 配置项。 */
export interface BullMQQueueDriverOptions {
  /** 传给 BullMQ `Queue` / `Worker` 的 Redis 连接配置（例如 `{ host: "127.0.0.1", port: 6379 }`）。 */
  readonly connection?: unknown;
  /** BullMQ Redis Key 前缀，默认 `"sunx"`。 */
  readonly prefix?: string;
  /** 追加到每条任务的默认 BullMQ `JobsOptions`。 */
  readonly defaultJobOptions?: Readonly<Record<string, unknown>>;
  /** 追加到 `new Queue(name, opts)` 的额外选项。 */
  readonly queueOptions?: Readonly<Record<string, unknown>>;
  /** 追加到 `new Worker(name, processor, opts)` 的额外选项。 */
  readonly workerOptions?: Readonly<Record<string, unknown>>;
  /** 直接注入 `{ Queue, Worker, UnrecoverableError? }`，跳过动态 `import("bullmq")`，便于单测。 */
  readonly bullmq?: BullMQModuleLike;
  /** 自定义异步加载器（高级/测试扩展点）。 */
  readonly loader?: () => Promise<BullMQModuleLike>;
}

interface SunxBullPayload {
  readonly __sunx: 1;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly backoff?: QueueBackoffOptions;
  readonly timeout?: number;
  readonly createdAt: number;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
}

const BULLMQ_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  priority: true,
  deduplication: true,
  jobLookup: true,
  deadLetter: true,
  stats: true,
  // BullMQ 底层由 Redis Lua 原子引擎负责重试、退避与锁续租，声明 nativeRetry 避免双重重试。
  nativeRetry: true,
});

function isSunxBullPayload(value: unknown): value is SunxBullPayload {
  return (
    isRecord(value) &&
    value.__sunx === 1 &&
    typeof value.payload === "string" &&
    isRecord(value.headers)
  );
}

function unpackBullData(job: BullMQJobLike): SunxBullPayload {
  if (isSunxBullPayload(job.data)) return job.data;
  return {
    __sunx: 1,
    payload: typeof job.data === "string" ? job.data : JSON.stringify(job.data ?? null),
    headers: Object.freeze({}),
    createdAt: job.timestamp ?? Date.now(),
  };
}

function mapBullState(state: string, attemptsMade: number, maxAttempts: number): JobStatus {
  switch (state) {
    case "delayed":
      return "delayed";
    case "active":
      return "active";
    case "completed":
      return "completed";
    case "failed":
      return attemptsMade >= maxAttempts ? "dead-lettered" : "failed";
    default:
      return "waiting";
  }
}

/**
 * BullMQ 队列驱动适配器（子路径 `@sunxjs/queue/bullmq`，可选 peer `bullmq >=5.0.0`）。
 * 声明 `nativeRetry: true`，完整支持延迟、优先级、去重、任务查询/移除、死信（failed 集合重放）与统计；
 * 仅在真正使用时才延迟加载 `bullmq`，核心包零第三方依赖。
 */
export class BullMQQueueDriver implements QueueDriver {
  readonly name = "bullmq";
  readonly capabilities: QueueDriverCapabilities = BULLMQ_CAPABILITIES;

  readonly #options: BullMQQueueDriverOptions;
  readonly #prefix: string;
  readonly #queues = new Map<string, BullMQQueueLike>();
  readonly #workers = new Set<BullMQWorkerLike>();
  #modulePromise?: Promise<BullMQModuleLike>;
  #closed = false;

  constructor(options: BullMQQueueDriverOptions = {}) {
    if (!isRecord(options)) {
      throw new QueueConfigurationError("BullMQQueueDriver options must be an object.");
    }
    if (
      options.prefix !== undefined &&
      (typeof options.prefix !== "string" || options.prefix.trim() === "")
    ) {
      throw new QueueConfigurationError("BullMQQueueDriver prefix must be a non-empty string.");
    }
    this.#options = options;
    this.#prefix = options.prefix ?? "sunx";
  }

  async enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult> {
    this.#assertOpen();
    const queue = await this.#getOrCreateQueue(job.queue);
    const jobId = job.deduplicationKey ?? job.id;

    try {
      if (job.deduplicationKey !== undefined) {
        const existing = await queue.getJob(job.deduplicationKey);
        if (existing) {
          return Object.freeze({
            id: String(existing.id ?? job.deduplicationKey),
            deduplicated: true,
          });
        }
      }

      const added = await queue.add(
        job.name,
        this.#packEnvelope(job),
        this.#buildJobOptions(job, jobId),
      );
      return Object.freeze({
        id: String(added.id ?? jobId),
        deduplicated: false,
      });
    } catch (cause) {
      throw new QueueDriverError(
        `BullMQ failed to enqueue job "${job.name}" on queue "${job.queue}".`,
        {
          driver: this.name,
          operation: "enqueue",
          queue: job.queue,
          cause,
        },
      );
    }
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    if (jobs.length === 0) return Object.freeze([]);

    // 若包含去重键或跨越多个队列，逐条走 enqueue 以确保准确的 deduplicated 返回值
    const firstQueue = jobs[0]!.queue;
    const sameQueue = jobs.every((j) => j.queue === firstQueue);
    const hasDedup = jobs.some((j) => j.deduplicationKey !== undefined);

    if (!sameQueue || hasDedup) {
      const results: DriverEnqueueResult[] = [];
      for (const job of jobs) {
        results.push(await this.enqueue(job));
      }
      return Object.freeze(results);
    }

    const queue = await this.#getOrCreateQueue(firstQueue);
    if (typeof queue.addBulk !== "function") {
      const results: DriverEnqueueResult[] = [];
      for (const job of jobs) {
        results.push(await this.enqueue(job));
      }
      return Object.freeze(results);
    }

    try {
      const added = await queue.addBulk(
        jobs.map((job) => ({
          name: job.name,
          data: this.#packEnvelope(job),
          opts: this.#buildJobOptions(job, job.id),
        })),
      );
      return Object.freeze(
        added.map((item, idx) =>
          Object.freeze({
            id: String(item.id ?? jobs[idx]!.id),
            deduplicated: false,
          }),
        ),
      );
    } catch (cause) {
      throw new QueueDriverError(`BullMQ addBulk failed for queue "${firstQueue}".`, {
        driver: this.name,
        operation: "enqueueBatch",
        queue: firstQueue,
        cause,
      });
    }
  }

  async consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription> {
    this.#assertOpen();
    const mod = await this.#loadModule();

    const workerOpts: Record<string, unknown> = {
      ...this.#options.workerOptions,
      ...(this.#options.connection === undefined ? {} : { connection: this.#options.connection }),
      prefix: this.#prefix,
      concurrency: Math.max(1, options.concurrency),
      ...(options.lockDurationMs === undefined ? {} : { lockDuration: options.lockDurationMs }),
    };

    const worker = new mod.Worker(
      queue,
      async (bullJob: BullMQJobLike) => {
        const unpacked = unpackBullData(bullJob);
        const attempt = (bullJob.attemptsMade ?? 0) + 1;
        const maxAttempts = bullJob.opts?.attempts ?? 1;

        let nackResult: DriverNackOptions | undefined;
        let settled = false;

        const delivery: DriverDelivery = Object.freeze({
          id: String(bullJob.id ?? ""),
          queue,
          name: bullJob.name,
          payload: unpacked.payload,
          headers: unpacked.headers,
          attempt,
          maxAttempts,
          ...(bullJob.opts?.priority === undefined ? {} : { priority: bullJob.opts.priority }),
          ...(unpacked.backoff === undefined ? {} : { backoff: unpacked.backoff }),
          ...(unpacked.timeout === undefined ? {} : { timeout: unpacked.timeout }),
          createdAt: unpacked.createdAt,
          ...(unpacked.driverOptions === undefined
            ? {}
            : { driverOptions: unpacked.driverOptions }),
          ack: async () => {
            settled = true;
          },
          nack: async (nackOptions: DriverNackOptions) => {
            if (settled) return;
            settled = true;
            nackResult = nackOptions;
          },
        });

        await handler(delivery);

        if (nackResult !== undefined) {
          const message = nackResult.reason ?? "Job failed";
          // 不可恢复失败或显式不再重试时，先 discard 通知 BullMQ 跳过剩余原生重试直接转入 failed
          if (nackResult.unrecoverable || !nackResult.requeue) {
            await bullJob.discard?.();
            if (mod.UnrecoverableError) {
              throw new mod.UnrecoverableError(message);
            }
          }
          if (nackResult.error instanceof Error) {
            throw nackResult.error;
          }
          throw new Error(message);
        }
      },
      workerOpts,
    );

    this.#workers.add(worker);
    let closed = false;

    return {
      pause: async () => {
        await worker.pause();
      },
      resume: async () => {
        await worker.resume();
      },
      close: async () => {
        if (closed) return;
        closed = true;
        this.#workers.delete(worker);
        await worker.close();
      },
    };
  }

  async getJob(queueName: string, id: string): Promise<DriverJobRecord | undefined> {
    const queue = await this.#getOrCreateQueue(queueName);
    const job = await queue.getJob(id);
    if (!job) return undefined;

    const unpacked = unpackBullData(job);
    const state = await job.getState();
    const maxAttempts = job.opts?.attempts ?? 1;
    const attemptsMade = job.attemptsMade ?? 0;
    const delayMs = job.opts?.delay ?? 0;
    const createdAt = unpacked.createdAt;

    return Object.freeze({
      id: String(job.id ?? id),
      queue: queueName,
      name: job.name,
      payload: unpacked.payload,
      headers: unpacked.headers,
      status: mapBullState(state, attemptsMade, maxAttempts),
      attempt: attemptsMade,
      maxAttempts,
      ...(job.opts?.priority === undefined ? {} : { priority: job.opts.priority }),
      ...(delayMs > 0 ? { delayMs } : {}),
      createdAt,
      availableAt: createdAt + delayMs,
      ...(job.processedOn === undefined ? {} : { startedAt: job.processedOn }),
      ...(job.finishedOn === undefined ? {} : { finishedAt: job.finishedOn }),
      ...(job.failedReason === undefined ? {} : { failedReason: job.failedReason }),
    });
  }

  async removeJob(queueName: string, id: string): Promise<boolean> {
    const queue = await this.#getOrCreateQueue(queueName);
    const job = await queue.getJob(id);
    if (!job) return false;
    await job.remove();
    return true;
  }

  async getStats(queueName: string): Promise<QueueStats> {
    const queue = await this.#getOrCreateQueue(queueName);
    const [counts, paused] = await Promise.all([
      queue.getJobCounts("waiting", "delayed", "active", "completed", "failed"),
      queue.isPaused(),
    ]);
    const failed = counts.failed ?? 0;
    return Object.freeze({
      queue: queueName,
      waiting: counts.waiting ?? 0,
      delayed: counts.delayed ?? 0,
      active: counts.active ?? 0,
      completed: counts.completed ?? 0,
      failed,
      // BullMQ 将最终失败的任务保留在 failed 集合，映射为死信队列。
      deadLettered: failed,
      paused,
    });
  }

  async listDeadLetters(
    queueName: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    const { limit, offset } = normalizeListDeadLettersOptions(options);
    const queue = await this.#getOrCreateQueue(queueName);
    const failedJobs = await queue.getFailed(offset, offset + limit - 1);

    return Object.freeze(
      failedJobs.map((job) => {
        const unpacked = unpackBullData(job);
        return Object.freeze({
          id: String(job.id ?? ""),
          queue: queueName,
          name: job.name,
          payload: unpacked.payload,
          headers: unpacked.headers,
          attempts: job.attemptsMade ?? 1,
          maxAttempts: job.opts?.attempts ?? 1,
          reason: job.failedReason ?? "Job failed",
          failedAt: job.finishedOn ?? unpacked.createdAt,
          createdAt: unpacked.createdAt,
        });
      }),
    );
  }

  async replayDeadLetter(queueName: string, id: string): Promise<boolean> {
    this.#assertOpen();
    const queue = await this.#getOrCreateQueue(queueName);
    const job = await queue.getJob(id);
    if (!job) return false;
    const state = await job.getState();
    if (state !== "failed") return false;
    await job.retry("failed");
    return true;
  }

  async purgeDeadLetters(queueName: string): Promise<number> {
    const queue = await this.#getOrCreateQueue(queueName);
    if (typeof queue.clean === "function") {
      const removed = await queue.clean(0, 100_000, "failed");
      return removed.length;
    }
    const failedJobs = await queue.getFailed(0, 100_000);
    for (const job of failedJobs) {
      await job.remove();
    }
    return failedJobs.length;
  }

  async pause(queueName: string): Promise<void> {
    const queue = await this.#getOrCreateQueue(queueName);
    await queue.pause();
  }

  async resume(queueName: string): Promise<void> {
    const queue = await this.#getOrCreateQueue(queueName);
    await queue.resume();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const workers = [...this.#workers];
    this.#workers.clear();
    await Promise.allSettled(workers.map((worker) => worker.close()));

    const queues = [...this.#queues.values()];
    this.#queues.clear();
    await Promise.allSettled(queues.map((queue) => queue.close()));
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new QueueStoppedError("BullMQQueueDriver has been closed.");
    }
  }

  #packEnvelope(job: DriverJobEnvelope): SunxBullPayload {
    return {
      __sunx: 1,
      payload: job.payload,
      headers: job.headers,
      ...(job.backoff === undefined ? {} : { backoff: job.backoff }),
      ...(job.timeout === undefined ? {} : { timeout: job.timeout }),
      createdAt: job.createdAt,
      ...(job.driverOptions === undefined ? {} : { driverOptions: job.driverOptions }),
    };
  }

  #buildJobOptions(job: DriverJobEnvelope, jobId: string): Record<string, unknown> {
    const opts: Record<string, unknown> = {
      ...this.#options.defaultJobOptions,
      ...job.driverOptions,
      jobId,
      attempts: job.maxAttempts,
    };
    if (job.delayMs > 0) opts.delay = job.delayMs;
    if (job.priority !== undefined) opts.priority = job.priority;
    if (job.backoff !== undefined) {
      opts.backoff = {
        type: job.backoff.type,
        delay: job.backoff.delayMs,
      };
    }
    return opts;
  }

  async #loadModule(): Promise<BullMQModuleLike> {
    if (this.#options.bullmq) return this.#options.bullmq;
    if (!this.#modulePromise) {
      this.#modulePromise = (async () => {
        try {
          if (this.#options.loader) {
            return await this.#options.loader();
          }
          const specifier: string = "bullmq";
          return (await import(specifier)) as BullMQModuleLike;
        } catch (cause) {
          this.#modulePromise = undefined;
          throw new QueueConfigurationError(
            'Optional peer dependency "bullmq" could not be loaded. Install it with "bun add bullmq" or pass options.bullmq.',
            { cause },
          );
        }
      })();
    }
    return this.#modulePromise;
  }

  async #getOrCreateQueue(name: string): Promise<BullMQQueueLike> {
    let queue = this.#queues.get(name);
    if (!queue) {
      const mod = await this.#loadModule();
      const queueOpts: Record<string, unknown> = {
        ...this.#options.queueOptions,
        ...(this.#options.connection === undefined ? {} : { connection: this.#options.connection }),
        prefix: this.#prefix,
      };
      queue = new mod.Queue(name, queueOpts);
      this.#queues.set(name, queue);
    }
    return queue;
  }
}
