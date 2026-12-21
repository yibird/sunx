import type { Logger } from "@sunxjs/core";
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
} from "../../contracts.ts";
import {
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
} from "../../errors.ts";
import {
  assertBoolean,
  assertInteger,
  EMPTY_HEADERS,
  isObjectLike,
  isRecord,
  normalizeListDeadLettersOptions,
} from "../../options.ts";
import {
  ACK_JOB_SCRIPT,
  DEAD_LETTER_JOB_SCRIPT,
  ENQUEUE_BATCH_SCRIPT,
  ENQUEUE_JOB_SCRIPT,
  PROMOTE_DELAYED_SCRIPT,
  REMOVE_JOB_SCRIPT,
  REQUEUE_JOB_SCRIPT,
  START_JOB_SCRIPT,
} from "./lua-scripts.ts";
import {
  assertPrefix,
  parseEntryList,
  parseFieldMap,
  parseXAutoClaimReply,
  parseXReadGroupReply,
  RedisKeySpace,
  toDriverJobRecord,
} from "./protocol.ts";
import {
  FALLBACK_LOGGER,
  MAX_FAST_POLLS,
  MAX_POLL_ERROR_BACKOFF_MS,
  MAX_POLL_ERROR_STREAK,
  REDIS_CAPABILITIES,
  SET_DEFAULT_LOGGER,
  type CompiledLuaScript,
  type ParsedStreamEntry,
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
  readonly name = "redis";
  readonly capabilities: QueueDriverCapabilities = REDIS_CAPABILITIES;

  readonly #client: RedisQueueClient;
  readonly #ownsClient: boolean;
  readonly #keys: RedisKeySpace;
  readonly #consumerGroup: string;
  readonly #consumerName: string;
  readonly #pollIntervalMs: number;
  readonly #claimIdleMs: number;
  readonly #claimIntervalMs: number;
  readonly #promoteBatchSize: number;
  readonly #defaultDeduplicationTtlMs: number;
  readonly #removeOnComplete: boolean;
  readonly #maxCompletedJobs: number;
  readonly #completedJobTtlMs: number;
  readonly #maxDeadLetters: number;
  readonly #promoteIntervalMs: number;
  readonly #pauseSyncIntervalMs: number;
  readonly #hasExplicitLogger: boolean;
  #logger: Logger;
  readonly #clock: QueueClock;

  readonly #initializedGroups = new Set<string>();
  readonly #subscriptions = new Set<RedisSubscriptionRuntime>();
  #closed = false;

  constructor(options: RedisQueueDriverOptions = {}) {
    if (!isObjectLike(options)) {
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
    this.#claimIdleMs =
      options.claimIdleMs === undefined
        ? 30_000
        : assertInteger(options.claimIdleMs, 1, 86_400_000, "claimIdleMs");
    this.#claimIntervalMs =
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
    this.#removeOnComplete =
      options.removeOnComplete === undefined
        ? false
        : assertBoolean(options.removeOnComplete, "removeOnComplete");
    this.#maxCompletedJobs =
      options.maxCompletedJobs === undefined
        ? 10_000
        : assertInteger(options.maxCompletedJobs, 1, Number.MAX_SAFE_INTEGER, "maxCompletedJobs");
    this.#completedJobTtlMs =
      options.completedJobTtlMs === undefined
        ? 86_400_000
        : assertInteger(options.completedJobTtlMs, 0, Number.MAX_SAFE_INTEGER, "completedJobTtlMs");
    this.#maxDeadLetters =
      options.maxDeadLetters === undefined
        ? 10_000
        : assertInteger(options.maxDeadLetters, 1, Number.MAX_SAFE_INTEGER, "maxDeadLetters");
    this.#promoteIntervalMs =
      options.promoteIntervalMs === undefined
        ? 100
        : assertInteger(options.promoteIntervalMs, 1, 60_000, "promoteIntervalMs");
    this.#pauseSyncIntervalMs =
      options.pauseSyncIntervalMs === undefined
        ? 1_000
        : assertInteger(options.pauseSyncIntervalMs, 1, 60_000, "pauseSyncIntervalMs");
    this.#hasExplicitLogger = options.logger !== undefined;
    if (options.logger !== undefined) {
      if (!isObjectLike(options.logger) || typeof options.logger.error !== "function") {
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
      if (!isObjectLike(options.client) || typeof options.client.send !== "function") {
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
    const result = await this.#evalScript(ENQUEUE_JOB_SCRIPT, keys, args, "enqueue", job.queue);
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

    const reply = await this.#evalScript(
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
    const reply = await this.#evalScript(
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
    await this.#ensureGroup(queue);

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
    this.#schedulePoll(sub, 0);

    return {
      pause: () => {
        sub.paused = true;
      },
      resume: () => {
        if (sub.closed) return;
        sub.paused = false;
        this.#schedulePoll(sub, 0);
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
    const raw = await this.#send("HGET", [this.#keys.jobs(queue), id], "getJob", queue);
    if (typeof raw !== "string") return undefined;
    return toDriverJobRecord(JSON.parse(raw) as StoredRedisJob);
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    // 原子移除（1 次 RTT）：与结算脚本的 `HEXISTS` 守卫配合，并发 ack 无法复活已移除的任务。
    const reply = await this.#evalScript(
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
      this.#send("XLEN", [this.#keys.stream(queue)], "getStats", queue),
      this.#send("ZCARD", [this.#keys.delayed(queue)], "getStats", queue),
      this.#send("XLEN", [this.#keys.dlq(queue)], "getStats", queue),
      this.#send("HGETALL", [this.#keys.stats(queue)], "getStats", queue),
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
    const raw = await this.#send(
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
    const entryIdRaw = await this.#send("HGET", [dlqIndexKey, id], "replayDeadLetter", queue);
    if (typeof entryIdRaw !== "string" || entryIdRaw.length === 0) return false;

    const raw = await this.#send(
      "XRANGE",
      [dlqKey, entryIdRaw, entryIdRaw, "COUNT", "1"],
      "replayDeadLetter",
      queue,
    );
    const match = parseEntryList(raw)[0];
    if (!match || !match.fields.record) {
      await this.#send("HDEL", [dlqIndexKey, id], "replayDeadLetter", queue);
      return false;
    }

    const record = JSON.parse(match.fields.record) as DriverDeadLetterRecord;
    await this.#send("HDEL", [dlqIndexKey, id], "replayDeadLetter", queue);
    await this.#send("XDEL", [dlqKey, match.entryId], "replayDeadLetter", queue);

    const existingRaw = await this.#send(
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

    await this.#send("ZREM", [this.#keys.completed(queue), id], "replayDeadLetter", queue);
    await this.#send(
      "HSET",
      [this.#keys.jobs(queue), id, JSON.stringify(replayed)],
      "replayDeadLetter",
      queue,
    );
    await this.#send(
      "XADD",
      [this.#keys.stream(queue), "*", "jobId", id],
      "replayDeadLetter",
      queue,
    );
    return true;
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    const count = Number(
      (await this.#send("XLEN", [this.#keys.dlq(queue)], "purgeDeadLetters", queue)) ?? 0,
    );
    if (count > 0) {
      await this.#send(
        "DEL",
        [this.#keys.dlq(queue), this.#keys.dlqIndex(queue)],
        "purgeDeadLetters",
        queue,
      );
    } else {
      await this.#send("DEL", [this.#keys.dlqIndex(queue)], "purgeDeadLetters", queue);
    }
    return count;
  }

  async pause(queue: string): Promise<void> {
    await this.#send("HSET", [this.#keys.stats(queue), "paused", "1"], "pause", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue === queue) {
        sub.remotePaused = true;
        sub.lastPauseSyncAt = this.#clock.now();
      }
    }
  }

  async resume(queue: string): Promise<void> {
    await this.#send("HSET", [this.#keys.stats(queue), "paused", "0"], "resume", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue !== queue || sub.closed) continue;
      sub.remotePaused = false;
      sub.lastPauseSyncAt = this.#clock.now();
      if (!sub.paused) this.#schedulePoll(sub, 0);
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

  async #send(
    command: string,
    args: string[],
    operation: string,
    queue?: string,
  ): Promise<unknown> {
    try {
      return await this.#client.send(command, args);
    } catch (cause) {
      throw new QueueDriverError(`Redis command "${command}" failed during "${operation}".`, {
        driver: this.name,
        operation,
        queue,
        cause,
      });
    }
  }

  /** 优先通过 `EVALSHA` 执行预编译 Lua 脚本，命中 `NOSCRIPT` 时自动回退 `EVAL` 并缓存脚本。 */
  async #evalScript(
    script: CompiledLuaScript,
    keys: readonly string[],
    args: readonly string[],
    operation: string,
    queue?: string,
  ): Promise<unknown> {
    const tail = [String(keys.length), ...keys, ...args];
    try {
      return await this.#client.send("EVALSHA", [script.sha1, ...tail]);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes("NOSCRIPT")) {
        return await this.#send("EVAL", [script.source, ...tail], operation, queue);
      }
      throw new QueueDriverError(`Redis command "EVALSHA" failed during "${operation}".`, {
        driver: this.name,
        operation,
        queue,
        cause,
      });
    }
  }

  async #ensureGroup(queue: string): Promise<void> {
    if (this.#initializedGroups.has(queue)) return;
    try {
      await this.#client.send("XGROUP", [
        "CREATE",
        this.#keys.stream(queue),
        this.#consumerGroup,
        "0",
        "MKSTREAM",
      ]);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (!msg.includes("BUSYGROUP")) {
        throw new QueueDriverError(`Failed to initialize Redis consumer group for "${queue}".`, {
          driver: this.name,
          operation: "consume",
          queue,
          cause,
        });
      }
    }
    this.#initializedGroups.add(queue);
  }

  #schedulePoll(sub: RedisSubscriptionRuntime, delayMs: number): void {
    if (this.#closed || sub.closed) return;
    if (sub.timer !== undefined) this.#clock.clearTimeout(sub.timer);
    const handle = this.#clock.setTimeout(() => {
      sub.timer = undefined;
      void this.#pollOnce(sub);
    }, delayMs);
    handle.unref?.();
    sub.timer = handle;
  }

  async #isPaused(sub: RedisSubscriptionRuntime): Promise<boolean> {
    if (sub.paused) return true;
    const now = this.#clock.now();
    if (now - sub.lastPauseSyncAt >= this.#pauseSyncIntervalMs) {
      const raw = await this.#send(
        "HGET",
        [this.#keys.stats(sub.queue), "paused"],
        "pauseCheck",
        sub.queue,
      );
      sub.remotePaused = raw === "1";
      sub.lastPauseSyncAt = now;
    }
    return sub.remotePaused;
  }

  #nextPollDelay(sub: RedisSubscriptionRuntime, receivedCount: number, failed: boolean): number {
    if (failed) {
      sub.fastPollStreak = 0;
      sub.errorStreak = Math.min(sub.errorStreak + 1, MAX_POLL_ERROR_STREAK);
      return Math.min(
        sub.pollIntervalMs * 2 ** sub.errorStreak,
        Math.max(MAX_POLL_ERROR_BACKOFF_MS, sub.pollIntervalMs),
      );
    }
    sub.errorStreak = 0;
    if (
      receivedCount > 0 &&
      sub.inFlight < sub.concurrency &&
      sub.fastPollStreak < MAX_FAST_POLLS
    ) {
      sub.fastPollStreak += 1;
      return 0;
    }
    sub.fastPollStreak = 0;
    return sub.pollIntervalMs;
  }

  async #pollOnce(sub: RedisSubscriptionRuntime): Promise<void> {
    if (this.#closed || sub.closed || sub.polling) return;

    sub.polling = true;
    let receivedCount = 0;
    let failed = false;

    try {
      if (!(await this.#isPaused(sub)) && sub.concurrency - sub.inFlight > 0) {
        const now = this.#clock.now();
        if (now - sub.lastPromoteAt >= this.#promoteIntervalMs) {
          sub.lastPromoteAt = now;
          await this.promoteDelayed(sub.queue);
        }

        let remaining = sub.concurrency - sub.inFlight;
        if (remaining > 0 && now - sub.lastClaimAt >= this.#claimIntervalMs) {
          sub.lastClaimAt = now;
          const claimRaw = await this.#send(
            "XAUTOCLAIM",
            [
              this.#keys.stream(sub.queue),
              this.#consumerGroup,
              this.#consumerName,
              String(this.#claimIdleMs),
              sub.claimCursor,
              "COUNT",
              String(remaining),
            ],
            "xautoclaim",
            sub.queue,
          );
          const { nextCursor, entries: claimed } = parseXAutoClaimReply(claimRaw);
          sub.claimCursor = nextCursor;
          for (const entry of claimed) {
            this.#dispatchStreamEntry(sub, entry);
            receivedCount += 1;
          }
        }

        remaining = sub.concurrency - sub.inFlight;
        if (remaining > 0 && !this.#closed && !sub.closed && !sub.paused && !sub.remotePaused) {
          const streamKey = this.#keys.stream(sub.queue);
          const readRaw = await this.#send(
            "XREADGROUP",
            [
              "GROUP",
              this.#consumerGroup,
              this.#consumerName,
              "COUNT",
              String(remaining),
              "STREAMS",
              streamKey,
              ">",
            ],
            "xreadgroup",
            sub.queue,
          );
          const entries = parseXReadGroupReply(readRaw, streamKey);
          for (const entry of entries) {
            this.#dispatchStreamEntry(sub, entry);
            receivedCount += 1;
          }
        }
      }
    } catch (cause) {
      failed = true;
      this.#logError(
        "queue.driver.redis.pollFailed",
        `Redis poll failed for queue "${sub.queue}"; backing off.`,
        cause,
        { queue: sub.queue, errorStreak: sub.errorStreak + 1 },
      );
    } finally {
      sub.polling = false;
      if (!this.#closed && !sub.closed) {
        this.#schedulePoll(sub, this.#nextPollDelay(sub, receivedCount, failed));
      }
    }
  }

  #logError(
    event: string,
    message: string,
    error: unknown,
    context: Record<string, unknown>,
  ): void {
    try {
      this.#logger.error(message, error, { event, driver: this.name, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  #dispatchStreamEntry(sub: RedisSubscriptionRuntime, entry: ParsedStreamEntry): void {
    let jobId = entry.fields.jobId;
    if (!jobId && entry.fields.envelope) {
      try {
        const parsed = JSON.parse(entry.fields.envelope) as { id?: unknown };
        if (typeof parsed.id === "string" && parsed.id.length > 0) jobId = parsed.id;
      } catch {
        // 忽略损坏信封，由下方统一 XACK 清理
      }
    }
    if (!jobId) {
      void this.#send(
        "XACK",
        [this.#keys.stream(sub.queue), this.#consumerGroup, entry.entryId],
        "ack",
        sub.queue,
      ).catch((cause: unknown) => {
        this.#logError(
          "queue.driver.redis.ackFailed",
          `Failed to acknowledge malformed stream entry on queue "${sub.queue}".`,
          cause,
          { queue: sub.queue, entryId: entry.entryId },
        );
      });
      return;
    }

    const resolvedJobId = jobId;
    const queue = sub.queue;
    const streamKey = this.#keys.stream(queue);
    const jobsKey = this.#keys.jobs(queue);
    const statsKey = this.#keys.stats(queue);
    const completedKey = this.#keys.completed(queue);
    const dlqKey = this.#keys.dlq(queue);
    const dlqIndexKey = this.#keys.dlqIndex(queue);

    sub.inFlight += 1;
    // 领取或接管同一 PEL 消息会替换租约，过期的投递不能结算新所有者的任务。
    const lease = crypto.randomUUID();

    const execution = (async () => {
      const startedRaw = await this.#evalScript(
        START_JOB_SCRIPT,
        [jobsKey, statsKey, streamKey],
        [
          resolvedJobId,
          this.#consumerGroup,
          entry.entryId,
          String(this.#clock.now()),
          lease,
          this.#consumerName,
        ],
        "consume",
        queue,
      );
      if (typeof startedRaw !== "string") return;

      const stored = JSON.parse(startedRaw) as StoredRedisJob;
      const headers = isRecord(stored.headers) ? stored.headers : EMPTY_HEADERS;

      let settled = false;
      let settling = false;
      let heartbeatStopped = false;
      let heartbeatTimer: QueueTimerHandle | undefined;
      const stopHeartbeat = (): void => {
        heartbeatStopped = true;
        if (heartbeatTimer !== undefined) {
          this.#clock.clearTimeout(heartbeatTimer);
          heartbeatTimer = undefined;
        }
      };
      const heartbeatIntervalMs = Math.max(1_000, Math.floor(this.#claimIdleMs / 3));
      const scheduleHeartbeat = (): void => {
        if (heartbeatStopped || settled || this.#closed || sub.closed) return;
        const handle = this.#clock.setTimeout(() => {
          heartbeatTimer = undefined;
          if (heartbeatStopped || settled || this.#closed || sub.closed) return;
          void this.#send(
            "XCLAIM",
            [streamKey, this.#consumerGroup, this.#consumerName, "0", entry.entryId, "JUSTID"],
            "heartbeat",
            queue,
          )
            .catch((cause: unknown) => {
              this.#logError(
                "queue.driver.redis.heartbeatFailed",
                `Failed to renew PEL lease for job "${resolvedJobId}" on queue "${queue}".`,
                cause,
                { queue, jobId: resolvedJobId, entryId: entry.entryId },
              );
            })
            .finally(() => {
              scheduleHeartbeat();
            });
        }, heartbeatIntervalMs);
        handle.unref?.();
        heartbeatTimer = handle;
      };
      scheduleHeartbeat();

      const settle = async (run: () => Promise<void>): Promise<void> => {
        if (settled || settling) return;
        settling = true;
        try {
          await run();
          settled = true;
          stopHeartbeat();
        } finally {
          settling = false;
        }
      };

      const delivery: DriverDelivery = Object.freeze({
        id: stored.id,
        queue: stored.queue,
        name: stored.name,
        payload: stored.payload,
        headers,
        attempt: stored.attempt,
        maxAttempts: stored.maxAttempts,
        ...(stored.backoff === undefined ? {} : { backoff: stored.backoff }),
        ...(stored.timeout === undefined ? {} : { timeout: stored.timeout }),
        createdAt: stored.createdAt,
        ...(stored.driverOptions === undefined ? {} : { driverOptions: stored.driverOptions }),
        ack: () =>
          settle(async () => {
            const finishedAt = this.#clock.now();
            stored.status = "completed";
            stored.finishedAt = finishedAt;
            await this.#evalScript(
              ACK_JOB_SCRIPT,
              [jobsKey, statsKey, streamKey, completedKey],
              [
                stored.id,
                this.#consumerGroup,
                entry.entryId,
                this.#removeOnComplete ? "1" : "0",
                this.#removeOnComplete ? "" : JSON.stringify(stored),
                String(finishedAt),
                String(this.#maxCompletedJobs),
                String(this.#completedJobTtlMs),
                "completed",
                lease,
              ],
              "ack",
              queue,
            );
          }),
        nack: (options: DriverNackOptions) =>
          settle(async () => {
            const now = this.#clock.now();
            const reason = options.reason ?? "Job failed";

            if (options.requeue) {
              const delayMs = Math.max(0, options.delayMs ?? 0);
              stored.delayMs = delayMs;
              stored.availableAt = now + delayMs;
              stored.failedReason = reason;
              stored.status = delayMs > 0 ? "delayed" : "waiting";
              await this.#evalScript(
                REQUEUE_JOB_SCRIPT,
                [jobsKey, this.#keys.delayed(queue), streamKey, statsKey],
                [
                  stored.id,
                  JSON.stringify(stored),
                  String(stored.availableAt),
                  delayMs > 0 ? "1" : "0",
                  this.#consumerGroup,
                  entry.entryId,
                  lease,
                ],
                "nack",
                queue,
              );
              return;
            }

            stored.finishedAt = now;
            stored.failedReason = reason;

            if (options.deadLetter) {
              stored.status = "dead-lettered";
              const dlqRecord: DriverDeadLetterRecord = Object.freeze({
                id: stored.id,
                queue: stored.queue,
                name: stored.name,
                payload: stored.payload,
                headers,
                attempts: stored.attempt,
                maxAttempts: stored.maxAttempts,
                reason,
                failedAt: now,
                createdAt: stored.createdAt,
              });
              await this.#evalScript(
                DEAD_LETTER_JOB_SCRIPT,
                [jobsKey, completedKey, dlqKey, statsKey, streamKey, dlqIndexKey],
                [
                  stored.id,
                  JSON.stringify(stored),
                  String(now),
                  JSON.stringify(dlqRecord),
                  String(this.#maxCompletedJobs),
                  String(this.#completedJobTtlMs),
                  String(this.#maxDeadLetters),
                  this.#consumerGroup,
                  entry.entryId,
                  lease,
                ],
                "nack",
                queue,
              );
            } else {
              stored.status = "failed";
              await this.#evalScript(
                ACK_JOB_SCRIPT,
                [jobsKey, statsKey, streamKey, completedKey],
                [
                  stored.id,
                  this.#consumerGroup,
                  entry.entryId,
                  "0",
                  JSON.stringify(stored),
                  String(now),
                  String(this.#maxCompletedJobs),
                  String(this.#completedJobTtlMs),
                  "failed",
                  lease,
                ],
                "nack",
                queue,
              );
            }
          }),
      });

      try {
        await sub.handler(delivery);
      } catch (cause) {
        if (!settled && !settling) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: cause instanceof Error ? cause.message : String(cause),
            error: cause,
          });
        }
      } finally {
        stopHeartbeat();
      }
    })()
      .catch((cause: unknown) => {
        this.#logError(
          "queue.driver.redis.deliveryFailed",
          `Failed to settle job "${resolvedJobId}" on queue "${queue}".`,
          cause,
          { queue, jobId: resolvedJobId },
        );
      })
      .finally(() => {
        sub.inFlight -= 1;
        sub.activePromises.delete(execution);
        if (!this.#closed && !sub.closed && !sub.paused && !sub.remotePaused) {
          this.#schedulePoll(sub, this.#nextPollDelay(sub, 1, false));
        }
      });

    sub.activePromises.add(execution);
  }
}
