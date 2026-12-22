import { isNonArrayObject } from "@sunxjs/core/internal";
import type { Logger } from "@sunxjs/core";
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
import { QueueCapabilityError, QueueConfigurationError, QueueStoppedError } from "../../errors.ts";
import { assertBoolean, assertInteger } from "../../options/validation.ts";
import { normalizeListDeadLettersOptions } from "../../options/jobs.ts";
import { RedisCommands } from "./commands.ts";
import { RedisConsumer } from "./consumer.ts";
import {
  ENQUEUE_BATCH_SCRIPT,
  ENQUEUE_JOB_SCRIPT,
  PROMOTE_DELAYED_SCRIPT,
  REMOVE_JOB_SCRIPT,
} from "./lua-scripts.ts";
import {
  assertPrefix,
  parseEntryList,
  parseFieldMap,
  RedisKeySpace,
  toDriverJobRecord,
} from "./protocol.ts";
import {
  FALLBACK_LOGGER,
  REDIS_CAPABILITIES,
  SET_DEFAULT_LOGGER,
  type RedisQueueClient,
  type RedisQueueDriverOptions,
  type RedisSubscriptionRuntime,
  type StoredRedisJob,
} from "./types.ts";

/**
 * 基于 Bun 1.4+ 原生 `Bun.RedisClient`（零第三方依赖）的 Redis Streams 队列驱动。
 * 原子 Lua 脚本位于 `./lua-scripts.ts`，RESP2/3 解析与 Key 布局位于 `./protocol.ts`。
 */
export class RedisQueueDriver implements QueueDriver {
  readonly #consumer: RedisConsumer;

  readonly name = "redis";
  readonly capabilities: QueueDriverCapabilities = REDIS_CAPABILITIES;

  readonly #client: RedisQueueClient;
  readonly #ownsClient: boolean;
  readonly #keys: RedisKeySpace;
  readonly #consumerGroup: string;
  readonly #consumerName: string;
  readonly #pollIntervalMs: number;
  readonly #promoteBatchSize: number;
  readonly #defaultDeduplicationTtlMs: number;
  readonly #hasExplicitLogger: boolean;
  #logger: Logger;
  readonly #clock: QueueClock;

  readonly #commands: RedisCommands;
  readonly #subscriptions = new Set<RedisSubscriptionRuntime>();
  #closed = false;

  constructor(options: RedisQueueDriverOptions = {}) {
    if (!isNonArrayObject(options)) {
      throw new QueueConfigurationError("RedisQueueDriver options must be an object.");
    }

    const prefix =
      options.keyPrefix === undefined ? "sunx:queue" : assertPrefix(options.keyPrefix, "keyPrefix");
    this.#keys = new RedisKeySpace(prefix);
    this.#consumerGroup =
      options.consumerGroup === undefined
        ? "sunx-workers"
        : assertPrefix(options.consumerGroup, "consumerGroup");
    this.#consumerName =
      options.consumerName === undefined
        ? `worker-${crypto.randomUUID().slice(0, 8)}`
        : assertPrefix(options.consumerName, "consumerName");
    this.#pollIntervalMs =
      options.pollIntervalMs === undefined
        ? 50
        : assertInteger(options.pollIntervalMs, 1, 60_000, "pollIntervalMs");
    const claimIdleMs =
      options.claimIdleMs === undefined
        ? 30_000
        : assertInteger(options.claimIdleMs, 1, 86_400_000, "claimIdleMs");
    const claimIntervalMs =
      options.claimIntervalMs === undefined
        ? 5_000
        : assertInteger(options.claimIntervalMs, 1, 86_400_000, "claimIntervalMs");
    this.#promoteBatchSize =
      options.promoteBatchSize === undefined
        ? 100
        : assertInteger(options.promoteBatchSize, 1, 10_000, "promoteBatchSize");
    this.#defaultDeduplicationTtlMs =
      options.defaultDeduplicationTtlMs === undefined
        ? 86_400_000
        : assertInteger(
            options.defaultDeduplicationTtlMs,
            1,
            2_147_483_647,
            "defaultDeduplicationTtlMs",
          );
    const removeOnComplete =
      options.removeOnComplete === undefined
        ? false
        : assertBoolean(options.removeOnComplete, "removeOnComplete");
    const maxCompletedJobs =
      options.maxCompletedJobs === undefined
        ? 10_000
        : assertInteger(options.maxCompletedJobs, 1, Number.MAX_SAFE_INTEGER, "maxCompletedJobs");
    const completedJobTtlMs =
      options.completedJobTtlMs === undefined
        ? 86_400_000
        : assertInteger(options.completedJobTtlMs, 0, Number.MAX_SAFE_INTEGER, "completedJobTtlMs");
    const maxDeadLetters =
      options.maxDeadLetters === undefined
        ? 10_000
        : assertInteger(options.maxDeadLetters, 1, Number.MAX_SAFE_INTEGER, "maxDeadLetters");
    const promoteIntervalMs =
      options.promoteIntervalMs === undefined
        ? 100
        : assertInteger(options.promoteIntervalMs, 1, 60_000, "promoteIntervalMs");
    const pauseSyncIntervalMs =
      options.pauseSyncIntervalMs === undefined
        ? 1_000
        : assertInteger(options.pauseSyncIntervalMs, 1, 60_000, "pauseSyncIntervalMs");
    this.#hasExplicitLogger = options.logger !== undefined;
    if (options.logger !== undefined) {
      if (!isNonArrayObject(options.logger) || typeof options.logger.error !== "function") {
        throw new QueueConfigurationError(
          "RedisQueueDriver logger must implement the @sunxjs/core Logger interface.",
        );
      }
      this.#logger = options.logger;
    } else {
      this.#logger = FALLBACK_LOGGER;
    }
    this.#clock = options.clock ?? systemQueueClock;

    if (options.client !== undefined) {
      if (!isNonArrayObject(options.client) || typeof options.client.send !== "function") {
        throw new QueueConfigurationError(
          "RedisQueueDriver client must implement send(command, args).",
        );
      }
      this.#client = options.client;
      this.#ownsClient = false;
    } else {
      if (typeof Bun === "undefined" || typeof Bun.RedisClient !== "function") {
        throw new QueueConfigurationError(
          "Bun.RedisClient is unavailable in this runtime; pass a custom RedisQueueClient via options.client.",
        );
      }
      this.#client = new Bun.RedisClient(
        options.url,
        options.redisOptions,
      ) as unknown as RedisQueueClient;
      this.#ownsClient = true;
    }

    this.#commands = new RedisCommands(this.#client, this.#keys, this.#consumerGroup);
    this.#consumer = new RedisConsumer({
      name: this.name,
      keys: this.#keys,
      consumerGroup: this.#consumerGroup,
      consumerName: this.#consumerName,
      claimIdleMs,
      claimIntervalMs,
      removeOnComplete,
      maxCompletedJobs,
      completedJobTtlMs,
      maxDeadLetters,
      promoteIntervalMs,
      pauseSyncIntervalMs,
      getLogger: () => this.#logger,
      clock: this.#clock,
      isClosed: () => this.#closed,
      promoteDelayed: this.promoteDelayed.bind(this),
      commands: this.#commands,
    });
  }

  /** @internal 未显式配置 logger 时由 `QueueManager` 注入统一包级 logger。 */
  [SET_DEFAULT_LOGGER](logger: Logger): void {
    if (!this.#hasExplicitLogger) {
      this.#logger = logger;
    }
  }

  /** 返回当前驱动是否拥有并负责关闭内部 Redis 客户端（供诊断与测试校验）。 */
  get ownsClient(): boolean {
    return this.#ownsClient;
  }

  async enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult> {
    this.#assertOpen();
    if (job.priority !== undefined) {
      throw new QueueCapabilityError(this.name, "priority", job.queue);
    }

    const now = this.#clock.now();
    const stored = this.#toStoredJob(job, now);
    const raw = JSON.stringify(stored);
    // 原子入队（1 次 RTT）：HSET 与 ZADD/XADD 必须在同一个脚本内完成，避免孤儿任务。
    const keys = [
      this.#keys.jobs(job.queue),
      this.#keys.delayed(job.queue),
      this.#keys.stream(job.queue),
    ];
    const args = [job.id, raw, String(stored.availableAt), job.delayMs > 0 ? "1" : "0"];
    if (job.deduplicationKey !== undefined) {
      keys.push(this.#keys.dedup(job.queue, job.deduplicationKey));
      args.push(String(job.deduplicationTtlMs ?? this.#defaultDeduplicationTtlMs));
    }
    const result = await this.#commands.evalScript(
      ENQUEUE_JOB_SCRIPT,
      keys,
      args,
      "enqueue",
      job.queue,
    );
    return typeof result === "string"
      ? Object.freeze({ id: result, deduplicated: true })
      : Object.freeze({ id: job.id, deduplicated: false });
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    if (jobs.length === 0) return Object.freeze([]);
    if (jobs.length === 1) return Object.freeze([await this.enqueue(jobs[0]!)]);

    const firstQueue = jobs[0]!.queue;
    const sameQueue = jobs.every((job) => job.queue === firstQueue);
    for (const job of jobs) {
      if (job.priority !== undefined) {
        throw new QueueCapabilityError(this.name, "priority", job.queue);
      }
    }
    if (!sameQueue) {
      const results: DriverEnqueueResult[] = [];
      for (const job of jobs) results.push(await this.enqueue(job));
      return Object.freeze(results);
    }

    const now = this.#clock.now();
    const keys = [
      this.#keys.jobs(firstQueue),
      this.#keys.delayed(firstQueue),
      this.#keys.stream(firstQueue),
    ];
    const dedupKeyIndex = new Map<string, number>();
    const args: string[] = [String(jobs.length)];
    for (const job of jobs) {
      const stored = this.#toStoredJob(job, now);
      let dedupIdx = 0;
      let dedupTtl = 0;
      if (job.deduplicationKey !== undefined) {
        const dedupKey = this.#keys.dedup(job.queue, job.deduplicationKey);
        const existingIdx = dedupKeyIndex.get(dedupKey);
        if (existingIdx !== undefined) {
          dedupIdx = existingIdx;
        } else {
          dedupIdx = keys.length - 2;
          keys.push(dedupKey);
          dedupKeyIndex.set(dedupKey, dedupIdx);
        }
        dedupTtl = job.deduplicationTtlMs ?? this.#defaultDeduplicationTtlMs;
      }
      args.push(
        job.id,
        JSON.stringify(stored),
        String(stored.availableAt),
        job.delayMs > 0 ? "1" : "0",
        String(dedupIdx),
        String(dedupTtl),
      );
    }

    const reply = await this.#commands.evalScript(
      ENQUEUE_BATCH_SCRIPT,
      keys,
      args,
      "enqueueBatch",
      firstQueue,
    );
    const items = Array.isArray(reply) ? reply : [];
    const results: DriverEnqueueResult[] = [];
    for (let i = 0; i < jobs.length; i++) {
      const outcome = items[i];
      if (typeof outcome === "string") {
        results.push(Object.freeze({ id: outcome, deduplicated: true }));
      } else {
        results.push(Object.freeze({ id: jobs[i]!.id, deduplicated: false }));
      }
    }
    return Object.freeze(results);
  }

  /** 手动或定时触发指定队列的到期延迟任务原子晋升（ZSET -> Stream）。 */
  async promoteDelayed(queue: string): Promise<number> {
    if (this.#closed) return 0;
    const now = this.#clock.now();
    const reply = await this.#commands.evalScript(
      PROMOTE_DELAYED_SCRIPT,
      [this.#keys.delayed(queue), this.#keys.stream(queue), this.#keys.jobs(queue)],
      [String(now), String(this.#promoteBatchSize)],
      "promoteDelayed",
      queue,
    );
    return typeof reply === "number" ? reply : Number(reply ?? 0);
  }

  async consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription> {
    this.#assertOpen();
    await this.#commands.ensureGroup(queue);

    const sub: RedisSubscriptionRuntime = {
      queue,
      concurrency: Math.max(1, options.concurrency),
      pollIntervalMs: options.pollIntervalMs ?? this.#pollIntervalMs,
      handler,
      inFlight: 0,
      paused: false,
      closed: false,
      polling: false,
      lastClaimAt: 0,
      claimCursor: "0-0",
      lastPromoteAt: 0,
      lastPauseSyncAt: Number.NEGATIVE_INFINITY,
      remotePaused: false,
      fastPollStreak: 0,
      errorStreak: 0,
      activePromises: new Set(),
    };
    this.#subscriptions.add(sub);
    this.#consumer.schedulePoll(sub, 0);

    return {
      pause: () => {
        sub.paused = true;
      },
      resume: () => {
        if (sub.closed) return;
        sub.paused = false;
        this.#consumer.schedulePoll(sub, 0);
      },
      close: async () => {
        if (sub.closed) return;
        sub.closed = true;
        if (sub.timer !== undefined) {
          this.#clock.clearTimeout(sub.timer);
          sub.timer = undefined;
        }
        this.#subscriptions.delete(sub);
        if (sub.activePromises.size > 0) {
          await Promise.allSettled([...sub.activePromises]);
        }
      },
    };
  }

  async getJob(queue: string, id: string): Promise<DriverJobRecord | undefined> {
    const raw = await this.#commands.send("HGET", [this.#keys.jobs(queue), id], "getJob", queue);
    if (typeof raw !== "string") return undefined;
    return toDriverJobRecord(JSON.parse(raw) as StoredRedisJob);
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    // 原子移除（1 次 RTT）：与结算脚本的 `HEXISTS` 守卫配合，并发 ack 无法复活已移除的任务。
    const reply = await this.#commands.evalScript(
      REMOVE_JOB_SCRIPT,
      [this.#keys.jobs(queue), this.#keys.delayed(queue), this.#keys.completed(queue)],
      [id, this.#keys.dedup(queue, "")],
      "removeJob",
      queue,
    );
    return reply !== null && reply !== undefined && reply !== false;
  }

  async getStats(queue: string): Promise<QueueStats> {
    const [streamLen, delayedLen, dlqLen, statsRaw] = await Promise.all([
      this.#commands.send("XLEN", [this.#keys.stream(queue)], "getStats", queue),
      this.#commands.send("ZCARD", [this.#keys.delayed(queue)], "getStats", queue),
      this.#commands.send("XLEN", [this.#keys.dlq(queue)], "getStats", queue),
      this.#commands.send("HGETALL", [this.#keys.stats(queue)], "getStats", queue),
    ]);
    const stats = parseFieldMap(statsRaw);
    const active = Math.max(0, Number(stats.active ?? 0));
    const totalInStream = Math.max(0, Number(streamLen ?? 0));
    return Object.freeze({
      queue,
      waiting: Math.max(0, totalInStream - active),
      delayed: Math.max(0, Number(delayedLen ?? 0)),
      active,
      completed: Math.max(0, Number(stats.completed ?? 0)),
      failed: Math.max(0, Number(stats.failed ?? 0)),
      deadLettered: Math.max(0, Number(dlqLen ?? 0)),
      paused: stats.paused === "1",
    });
  }

  async listDeadLetters(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    const { limit, offset } = normalizeListDeadLettersOptions(options);
    const raw = await this.#commands.send(
      "XRANGE",
      [this.#keys.dlq(queue), "-", "+", "COUNT", String(offset + limit)],
      "listDeadLetters",
      queue,
    );
    const entries = parseEntryList(raw);
    const records: DriverDeadLetterRecord[] = [];
    let validIndex = 0;
    for (const entry of entries) {
      const recordJson = entry.fields.record;
      if (!recordJson) continue;
      if (validIndex >= offset) {
        records.push(Object.freeze(JSON.parse(recordJson) as DriverDeadLetterRecord));
        if (records.length >= limit) break;
      }
      validIndex += 1;
    }
    return Object.freeze(records);
  }

  async replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.#assertOpen();
    const dlqKey = this.#keys.dlq(queue);
    const dlqIndexKey = this.#keys.dlqIndex(queue);
    const entryIdRaw = await this.#commands.send(
      "HGET",
      [dlqIndexKey, id],
      "replayDeadLetter",
      queue,
    );
    if (typeof entryIdRaw !== "string" || entryIdRaw.length === 0) return false;

    const raw = await this.#commands.send(
      "XRANGE",
      [dlqKey, entryIdRaw, entryIdRaw, "COUNT", "1"],
      "replayDeadLetter",
      queue,
    );
    const match = parseEntryList(raw)[0];
    if (!match || !match.fields.record) {
      await this.#commands.send("HDEL", [dlqIndexKey, id], "replayDeadLetter", queue);
      return false;
    }

    const record = JSON.parse(match.fields.record) as DriverDeadLetterRecord;
    await this.#commands.send("HDEL", [dlqIndexKey, id], "replayDeadLetter", queue);
    await this.#commands.send("XDEL", [dlqKey, match.entryId], "replayDeadLetter", queue);

    const existingRaw = await this.#commands.send(
      "HGET",
      [this.#keys.jobs(queue), id],
      "replayDeadLetter",
      queue,
    );
    const existing =
      typeof existingRaw === "string" ? (JSON.parse(existingRaw) as StoredRedisJob) : undefined;
    const replayed: StoredRedisJob = {
      id: record.id,
      queue: record.queue,
      name: record.name,
      payload: record.payload,
      headers: record.headers,
      attempt: 0,
      maxAttempts: record.maxAttempts,
      delayMs: 0,
      ...(existing?.backoff === undefined ? {} : { backoff: existing.backoff }),
      ...(existing?.timeout === undefined ? {} : { timeout: existing.timeout }),
      ...(existing?.deduplicationKey === undefined
        ? {}
        : { deduplicationKey: existing.deduplicationKey }),
      createdAt: record.createdAt,
      availableAt: this.#clock.now(),
      status: "waiting",
      ...(existing?.driverOptions === undefined ? {} : { driverOptions: existing.driverOptions }),
    };

    await this.#commands.send("ZREM", [this.#keys.completed(queue), id], "replayDeadLetter", queue);
    await this.#commands.send(
      "HSET",
      [this.#keys.jobs(queue), id, JSON.stringify(replayed)],
      "replayDeadLetter",
      queue,
    );
    await this.#commands.send(
      "XADD",
      [this.#keys.stream(queue), "*", "jobId", id],
      "replayDeadLetter",
      queue,
    );
    return true;
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    const count = Number(
      (await this.#commands.send("XLEN", [this.#keys.dlq(queue)], "purgeDeadLetters", queue)) ?? 0,
    );
    if (count > 0) {
      await this.#commands.send(
        "DEL",
        [this.#keys.dlq(queue), this.#keys.dlqIndex(queue)],
        "purgeDeadLetters",
        queue,
      );
    } else {
      await this.#commands.send("DEL", [this.#keys.dlqIndex(queue)], "purgeDeadLetters", queue);
    }
    return count;
  }

  async pause(queue: string): Promise<void> {
    await this.#commands.send("HSET", [this.#keys.stats(queue), "paused", "1"], "pause", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue === queue) {
        sub.remotePaused = true;
        sub.lastPauseSyncAt = this.#clock.now();
      }
    }
  }

  async resume(queue: string): Promise<void> {
    await this.#commands.send("HSET", [this.#keys.stats(queue), "paused", "0"], "resume", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue !== queue || sub.closed) continue;
      sub.remotePaused = false;
      sub.lastPauseSyncAt = this.#clock.now();
      if (!sub.paused) this.#consumer.schedulePoll(sub, 0);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const active: Promise<void>[] = [];
    for (const sub of this.#subscriptions) {
      sub.closed = true;
      if (sub.timer !== undefined) {
        this.#clock.clearTimeout(sub.timer);
        sub.timer = undefined;
      }
      for (const promise of sub.activePromises) active.push(promise);
    }
    this.#subscriptions.clear();
    if (active.length > 0) await Promise.allSettled(active);
    if (this.#ownsClient && typeof this.#client.close === "function") {
      await this.#client.close();
    }
  }

  #toStoredJob(job: DriverJobEnvelope, now: number): StoredRedisJob {
    return {
      id: job.id,
      queue: job.queue,
      name: job.name,
      payload: job.payload,
      headers: job.headers,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      delayMs: job.delayMs,
      ...(job.backoff === undefined ? {} : { backoff: job.backoff }),
      ...(job.timeout === undefined ? {} : { timeout: job.timeout }),
      ...(job.deduplicationKey === undefined ? {} : { deduplicationKey: job.deduplicationKey }),
      createdAt: job.createdAt,
      availableAt: now + Math.max(0, job.delayMs),
      status: job.delayMs > 0 ? "delayed" : "waiting",
      ...(job.driverOptions === undefined ? {} : { driverOptions: job.driverOptions }),
    };
  }

  #assertOpen(): void {
    if (this.#closed) throw new QueueStoppedError("RedisQueueDriver has been closed.");
  }
}
