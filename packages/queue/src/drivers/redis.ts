import { createHash } from "node:crypto";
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
import {
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDriverError,
  QueueStoppedError,
} from "../errors.ts";
import {
  assertBoolean,
  assertInteger,
  EMPTY_HEADERS,
  isObjectLike,
  isRecord,
  normalizeListDeadLettersOptions,
} from "../options.ts";

/**
 * 最小 Redis 命令客户端接口。
 * Bun 1.4+ 原生 `Bun.RedisClient` 结构上 100% 满足该接口；同时允许测试或业务注入自定义实现。
 */
export interface RedisQueueClient {
  send(command: string, args: string[]): Promise<unknown>;
  connect?(): Promise<void>;
  close?(): void | Promise<void>;
  readonly connected?: boolean;
}

/** `RedisQueueDriver` 配置项。 */
export interface RedisQueueDriverOptions {
  /**
   * 外部传入的 `Bun.RedisClient` 或兼容客户端。
   * 遵循所有权边界：外部传入的客户端不会在 `driver.close()` 时被关闭。
   */
  readonly client?: RedisQueueClient;
  /** 连接 URL（仅在未传 `client` 时用于内部创建 `new Bun.RedisClient(url, redisOptions)`，归驱动拥有并关闭）。 */
  readonly url?: string;
  /** 传给内部 `Bun.RedisClient` 构造函数的附加选项。 */
  readonly redisOptions?: Bun.RedisOptions;
  /** Redis Key 命名空间前缀，默认 `"sunx:queue"`。 */
  readonly keyPrefix?: string;
  /** Redis Stream 消费者组名称，默认 `"sunx-workers"`。 */
  readonly consumerGroup?: string;
  /** 当前消费者实例名，默认 `"worker-<uuid>"`。 */
  readonly consumerName?: string;
  /** 消费轮询间隔毫秒数，默认 `50`。 */
  readonly pollIntervalMs?: number;
  /** PEL 未确认消息超时接管阈值（`XAUTOCLAIM` min-idle-time），默认 `30_000` 毫秒。 */
  readonly claimIdleMs?: number;
  /** 触发 `XAUTOCLAIM` 巡检的时间间隔，默认 `5_000` 毫秒。 */
  readonly claimIntervalMs?: number;
  /** 单次从延迟 ZSET 晋升回主 Stream 的最大任务数，默认 `100`。 */
  readonly promoteBatchSize?: number;
  /** 未指定 `deduplicationTtlMs` 时，去重键 `SET NX PX` 的默认过期毫秒数，默认 24 小时。 */
  readonly defaultDeduplicationTtlMs?: number;
  /**
   * 任务完成确认后是否立即从 `{prefix}:{queue}:jobs` 删除状态记录，默认 `false`（保留以支持 `getJob()`）。
   * 设为 `true` 时可彻底避免完成任务占用 Redis 内存。
   */
  readonly removeOnComplete?: boolean;
  /**
   * `removeOnComplete` 为 `false` 时，单队列在 `{prefix}:{queue}:jobs` 中最多保留的终态（已完成/失败）任务条数，
   * 默认 `10_000`（与 `MemoryQueueDriver` 对齐），超出后按完成时间淘汰最旧记录。
   */
  readonly maxCompletedJobs?: number;
  /**
   * 终态任务在 `{prefix}:{queue}:jobs` 中的最大保留毫秒数，默认 `86_400_000`（24 小时）；
   * 传 `0` 表示不按时间过期（仅受 `maxCompletedJobs` 上限约束）。
   */
  readonly completedJobTtlMs?: number;
  /** 单队列死信流最大保留条数，默认 `10_000`（写入时使用 `XADD ... MAXLEN ~ <maxDeadLetters>` 限制流长度）。 */
  readonly maxDeadLetters?: number;
  /** 可注入时钟（便于 0ms 确定性单元测试）。 */
  readonly clock?: QueueClock;
}

interface CompiledLuaScript {
  readonly source: string;
  readonly sha1: string;
}

function compileLuaScript(source: string): CompiledLuaScript {
  return Object.freeze({
    source,
    sha1: createHash("sha1").update(source).digest("hex"),
  });
}

/**
 * 延迟任务原子晋升 Lua 脚本：
 * KEYS[1] = delayed ZSET
 * KEYS[2] = main Stream
 * KEYS[3] = jobs Hash
 * ARGV[1] = current timestamp (ms)
 * ARGV[2] = max batch size
 */
export const PROMOTE_DELAYED_LUA = [
  "local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])",
  "local count = 0",
  "for _, id in ipairs(ids) do",
  "  if redis.call('ZREM', KEYS[1], id) == 1 then",
  "    local raw = redis.call('HGET', KEYS[3], id)",
  "    if raw then",
  "      redis.call('XADD', KEYS[2], '*', 'jobId', id, 'envelope', raw)",
  "      count = count + 1",
  "    end",
  "  end",
  "end",
  "return count",
].join("\n");

/**
 * 任务开始执行原子 Lua 脚本（将 `HGET` + `HSET` + `HINCRBY` 或缺失时的 `XACK` + `XDEL` 合并为 1 次 RTT）：
 * KEYS[1] = jobs Hash
 * KEYS[2] = stats Hash
 * KEYS[3] = main Stream
 * ARGV[1] = jobId
 * ARGV[2] = consumerGroup
 * ARGV[3] = stream entryId
 * ARGV[4] = startedAt (epoch ms)
 */
export const START_JOB_LUA = [
  "local raw = redis.call('HGET', KEYS[1], ARGV[1])",
  "if not raw then",
  "  redis.call('XACK', KEYS[3], ARGV[2], ARGV[3])",
  "  redis.call('XDEL', KEYS[3], ARGV[3])",
  "  return nil",
  "end",
  "local job = cjson.decode(raw)",
  "job.attempt = (tonumber(job.attempt) or 0) + 1",
  "job.status = 'active'",
  "job.startedAt = tonumber(ARGV[4])",
  "local updated = cjson.encode(job)",
  "redis.call('HSET', KEYS[1], ARGV[1], updated)",
  "redis.call('HINCRBY', KEYS[2], 'active', 1)",
  "return updated",
].join("\n");

/**
 * 任务终态确认原子 Lua 脚本（将状态更新/清理 + 有界淘汰 + 统计更新 + `XACK` + `XDEL` 合并为 1 次 RTT）：
 * KEYS[1] = jobs Hash
 * KEYS[2] = stats Hash
 * KEYS[3] = main Stream
 * KEYS[4] = completed ZSET (终态任务有界索引)
 * ARGV[1] = jobId
 * ARGV[2] = consumerGroup
 * ARGV[3] = stream entryId
 * ARGV[4] = removeOnComplete ('1' | '0')
 * ARGV[5] = updated job JSON (仅 ARGV[4] == '0' 时写入)
 * ARGV[6] = finishedAt (epoch ms)
 * ARGV[7] = maxCompletedJobs
 * ARGV[8] = completedJobTtlMs (0 表示不按时间过期)
 * ARGV[9] = statField ('completed' | 'failed')
 */
export const ACK_JOB_LUA = [
  "local function evict(jobsKey, completedKey, ids)",
  "  local n = #ids",
  "  local i = 1",
  "  while i <= n do",
  "    local j = math.min(i + 499, n)",
  "    redis.call('HDEL', jobsKey, unpack(ids, i, j))",
  "    redis.call('ZREM', completedKey, unpack(ids, i, j))",
  "    i = j + 1",
  "  end",
  "end",
  "if ARGV[4] == '1' then",
  "  redis.call('HDEL', KEYS[1], ARGV[1])",
  "  redis.call('ZREM', KEYS[4], ARGV[1])",
  "else",
  "  redis.call('HSET', KEYS[1], ARGV[1], ARGV[5])",
  "  local finishedAt = tonumber(ARGV[6]) or 0",
  "  redis.call('ZADD', KEYS[4], finishedAt, ARGV[1])",
  "  local ttlMs = tonumber(ARGV[8]) or 0",
  "  if ttlMs > 0 then",
  "    local expired = redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', finishedAt - ttlMs)",
  "    if #expired > 0 then",
  "      evict(KEYS[1], KEYS[4], expired)",
  "    end",
  "  end",
  "  local maxKeep = tonumber(ARGV[7]) or 10000",
  "  local card = redis.call('ZCARD', KEYS[4])",
  "  if card > maxKeep then",
  "    local overflow = redis.call('ZRANGE', KEYS[4], 0, card - maxKeep - 1)",
  "    if #overflow > 0 then",
  "      evict(KEYS[1], KEYS[4], overflow)",
  "    end",
  "  end",
  "end",
  "local statField = ARGV[9] or 'completed'",
  "redis.call('HINCRBY', KEYS[2], statField, 1)",
  "redis.call('HINCRBY', KEYS[2], 'active', -1)",
  "redis.call('XACK', KEYS[3], ARGV[2], ARGV[3])",
  "redis.call('XDEL', KEYS[3], ARGV[3])",
  "return 1",
].join("\n");

const PROMOTE_DELAYED_SCRIPT = compileLuaScript(PROMOTE_DELAYED_LUA);
const START_JOB_SCRIPT = compileLuaScript(START_JOB_LUA);
const ACK_JOB_SCRIPT = compileLuaScript(ACK_JOB_LUA);

const REDIS_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  // Redis Stream 为严格按 ID 排序的追加日志，原生不支持按优先级插队，诚实声明为 false。
  priority: false,
  deduplication: true,
  jobLookup: true,
  deadLetter: true,
  stats: true,
  nativeRetry: false,
});

interface StoredRedisJob {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  attempt: number;
  readonly maxAttempts: number;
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
}

interface ParsedStreamEntry {
  readonly entryId: string;
  readonly fields: Record<string, string>;
}

interface RedisSubscriptionRuntime {
  readonly queue: string;
  readonly concurrency: number;
  readonly pollIntervalMs: number;
  readonly handler: (delivery: DriverDelivery) => Promise<void>;
  inFlight: number;
  paused: boolean;
  closed: boolean;
  polling: boolean;
  lastClaimAt: number;
  timer?: QueueTimerHandle;
  readonly activePromises: Set<Promise<void>>;
}

function assertPrefix(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || /\s/.test(value)) {
    throw new QueueConfigurationError(`${label} must be a non-empty string without whitespace.`);
  }
  return value;
}

/** 将 Redis Hash / Stream 字段数组（RESP2）或 Map/Object（RESP3）统一解析为字符串字典。 */
function parseFieldMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      result[String(raw[i])] = String(raw[i + 1]);
    }
    return result;
  }
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      result[String(k)] = String(v);
    }
    return result;
  }
  if (raw !== null && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      result[k] = String(v);
    }
  }
  return result;
}

/** 将 `XRANGE` 风格的 `[entryId, fields][]` 统一解析。 */
function parseEntryList(raw: unknown): ParsedStreamEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ParsedStreamEntry[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    entries.push({
      entryId: String(item[0]),
      fields: parseFieldMap(item[1]),
    });
  }
  return entries;
}

/**
 * 兼容 RESP2（`[[streamKey, [[id, fields], ...]]]`）与 RESP3（`{ [streamKey]: [[id, fields], ...] }`）
 * 解析 `XREADGROUP` 的返回值。
 */
function parseXReadGroupReply(raw: unknown, streamKey: string): ParsedStreamEntry[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) {
    const entries: ParsedStreamEntry[] = [];
    for (const streamReply of raw) {
      if (!Array.isArray(streamReply) || streamReply.length < 2) continue;
      entries.push(...parseEntryList(streamReply[1]));
    }
    return entries;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (streamKey in obj) {
      return parseEntryList(obj[streamKey]);
    }
    const entries: ParsedStreamEntry[] = [];
    for (const value of Object.values(obj)) {
      entries.push(...parseEntryList(value));
    }
    return entries;
  }
  return [];
}

/** 解析 `XAUTOCLAIM` 返回值 `[nextStartId, [[id, fields], ...], deletedIds?]`。 */
function parseXAutoClaimReply(raw: unknown): ParsedStreamEntry[] {
  if (!Array.isArray(raw) || raw.length < 2) return [];
  return parseEntryList(raw[1]);
}

function toDriverJobRecord(stored: StoredRedisJob): DriverJobRecord {
  return Object.freeze({
    id: stored.id,
    queue: stored.queue,
    name: stored.name,
    payload: stored.payload,
    headers: stored.headers,
    status: stored.status,
    attempt: stored.attempt,
    maxAttempts: stored.maxAttempts,
    ...(stored.delayMs > 0 ? { delayMs: stored.delayMs } : {}),
    createdAt: stored.createdAt,
    availableAt: stored.availableAt,
    ...(stored.startedAt === undefined ? {} : { startedAt: stored.startedAt }),
    ...(stored.finishedAt === undefined ? {} : { finishedAt: stored.finishedAt }),
    ...(stored.failedReason === undefined ? {} : { failedReason: stored.failedReason }),
  });
}

/**
 * 基于 Bun 1.4+ 原生 `Bun.RedisClient`（零第三方依赖）的 Redis Streams 队列驱动。
 *
 * Key 布局（以 `{prefix}` 为命名空间，默认 `sunx:queue`）：
 * - `{prefix}:{queue}:stream` — 主任务流（`XADD` / `XGROUP` / `XREADGROUP` / `XACK` / `XAUTOCLAIM`）
 * - `{prefix}:{queue}:delayed` — 延迟任务有序集合（ZSET，score = 可执行时间戳 + Lua 原子晋升）
 * - `{prefix}:{queue}:jobs` — 任务状态表（Hash，支持 `getJob` / `removeJob`，受 `removeOnComplete` / `maxCompletedJobs` / `completedJobTtlMs` 有界控制）
 * - `{prefix}:{queue}:completed` — 终态任务有界索引（ZSET，score = 完成时间戳，用于自动淘汰旧记录防止内存泄漏）
 * - `{prefix}:{queue}:stats` — 队列计数与暂停状态（Hash）
 * - `{prefix}:{queue}:dedup:{jobId}` — 去重键（`SET ... NX PX`）
 * - `{prefix}:{queue}:dlq` — 死信流（Stream，写入使用 `MAXLEN ~ maxDeadLetters` 限制长度，支持列表/重放/清空）
 */
export class RedisQueueDriver implements QueueDriver {
  readonly name = "redis";
  readonly capabilities: QueueDriverCapabilities = REDIS_CAPABILITIES;

  readonly #client: RedisQueueClient;
  readonly #ownsClient: boolean;
  readonly #keyPrefix: string;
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
  readonly #clock: QueueClock;

  readonly #initializedGroups = new Set<string>();
  readonly #pausedQueues = new Set<string>();
  readonly #subscriptions = new Set<RedisSubscriptionRuntime>();
  #closed = false;

  constructor(options: RedisQueueDriverOptions = {}) {
    if (!isObjectLike(options)) {
      throw new QueueConfigurationError("RedisQueueDriver options must be an object.");
    }

    this.#keyPrefix =
      options.keyPrefix === undefined ? "sunx:queue" : assertPrefix(options.keyPrefix, "keyPrefix");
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
    if (job.deduplicationKey !== undefined) {
      const dedupKey = this.#dedupKey(job.queue, job.deduplicationKey);
      const ttl = job.deduplicationTtlMs ?? this.#defaultDeduplicationTtlMs;
      const setReply = await this.#send(
        "SET",
        [dedupKey, job.id, "NX", "PX", String(ttl)],
        "enqueue",
        job.queue,
      );
      if (setReply !== "OK") {
        const existingId = await this.#send("GET", [dedupKey], "enqueue", job.queue);
        return Object.freeze({
          id: typeof existingId === "string" && existingId.length > 0 ? existingId : job.id,
          deduplicated: true,
        });
      }
    }

    const stored: StoredRedisJob = {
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

    const raw = JSON.stringify(stored);
    await this.#send("HSET", [this.#jobsKey(job.queue), job.id, raw], "enqueue", job.queue);

    if (job.delayMs > 0) {
      await this.#send(
        "ZADD",
        [this.#delayedKey(job.queue), String(stored.availableAt), job.id],
        "enqueue",
        job.queue,
      );
    } else {
      await this.#send(
        "XADD",
        [this.#streamKey(job.queue), "*", "jobId", job.id, "envelope", raw],
        "enqueue",
        job.queue,
      );
    }

    return Object.freeze({ id: job.id, deduplicated: false });
  }

  async enqueueBatch(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]> {
    this.#assertOpen();
    const results: DriverEnqueueResult[] = [];
    for (const job of jobs) {
      results.push(await this.enqueue(job));
    }
    return Object.freeze(results);
  }

  /** 手动或定时触发指定队列的到期延迟任务原子晋升（ZSET -> Stream，优先使用 `EVALSHA` 降低带宽）。 */
  async promoteDelayed(queue: string): Promise<number> {
    if (this.#closed) return 0;
    const now = this.#clock.now();
    const reply = await this.#evalScript(
      PROMOTE_DELAYED_SCRIPT,
      [this.#delayedKey(queue), this.#streamKey(queue), this.#jobsKey(queue)],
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
    const raw = await this.#send("HGET", [this.#jobsKey(queue), id], "getJob", queue);
    if (typeof raw !== "string") return undefined;
    const parsed = JSON.parse(raw) as StoredRedisJob;
    return toDriverJobRecord(parsed);
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    const raw = await this.#send("HGET", [this.#jobsKey(queue), id], "removeJob", queue);
    if (typeof raw !== "string") return false;
    const parsed = JSON.parse(raw) as StoredRedisJob;
    await this.#send("HDEL", [this.#jobsKey(queue), id], "removeJob", queue);
    await this.#send("ZREM", [this.#delayedKey(queue), id], "removeJob", queue);
    await this.#send("ZREM", [this.#completedKey(queue), id], "removeJob", queue);
    if (parsed.deduplicationKey !== undefined) {
      await this.#send("DEL", [this.#dedupKey(queue, parsed.deduplicationKey)], "removeJob", queue);
    }
    return true;
  }

  async getStats(queue: string): Promise<QueueStats> {
    const [streamLen, delayedLen, dlqLen, statsRaw] = await Promise.all([
      this.#send("XLEN", [this.#streamKey(queue)], "getStats", queue),
      this.#send("ZCARD", [this.#delayedKey(queue)], "getStats", queue),
      this.#send("XLEN", [this.#dlqKey(queue)], "getStats", queue),
      this.#send("HGETALL", [this.#statsKey(queue)], "getStats", queue),
    ]);
    const stats = parseFieldMap(statsRaw);
    const active = Math.max(0, Number(stats.active ?? 0));
    const totalInStream = Math.max(0, Number(streamLen ?? 0));
    const waiting = Math.max(0, totalInStream - active);
    const paused = this.#pausedQueues.has(queue) || stats.paused === "1";

    return Object.freeze({
      queue,
      waiting,
      delayed: Math.max(0, Number(delayedLen ?? 0)),
      active,
      completed: Math.max(0, Number(stats.completed ?? 0)),
      failed: Math.max(0, Number(stats.failed ?? 0)),
      deadLettered: Math.max(0, Number(dlqLen ?? 0)),
      paused,
    });
  }

  async listDeadLetters(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]> {
    const { limit, offset } = normalizeListDeadLettersOptions(options);
    const raw = await this.#send(
      "XRANGE",
      [this.#dlqKey(queue), "-", "+", "COUNT", String(offset + limit)],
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
    const raw = await this.#send(
      "XRANGE",
      [this.#dlqKey(queue), "-", "+"],
      "replayDeadLetter",
      queue,
    );
    const entries = parseEntryList(raw);
    const match = entries.find((entry) => entry.fields.jobId === id);
    if (!match || !match.fields.record) return false;

    const record = JSON.parse(match.fields.record) as DriverDeadLetterRecord;
    await this.#send("XDEL", [this.#dlqKey(queue), match.entryId], "replayDeadLetter", queue);

    const existingRaw = await this.#send(
      "HGET",
      [this.#jobsKey(queue), id],
      "replayDeadLetter",
      queue,
    );
    const existing =
      typeof existingRaw === "string" ? (JSON.parse(existingRaw) as StoredRedisJob) : undefined;
    const now = this.#clock.now();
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
      availableAt: now,
      status: "waiting",
      ...(existing?.driverOptions === undefined ? {} : { driverOptions: existing.driverOptions }),
    };

    const serialized = JSON.stringify(replayed);
    await this.#send("ZREM", [this.#completedKey(queue), id], "replayDeadLetter", queue);
    await this.#send("HSET", [this.#jobsKey(queue), id, serialized], "replayDeadLetter", queue);
    await this.#send(
      "XADD",
      [this.#streamKey(queue), "*", "jobId", id, "envelope", serialized],
      "replayDeadLetter",
      queue,
    );
    return true;
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    const count = Number(
      (await this.#send("XLEN", [this.#dlqKey(queue)], "purgeDeadLetters", queue)) ?? 0,
    );
    if (count > 0) {
      await this.#send("DEL", [this.#dlqKey(queue)], "purgeDeadLetters", queue);
    }
    return count;
  }

  async pause(queue: string): Promise<void> {
    this.#pausedQueues.add(queue);
    await this.#send("HSET", [this.#statsKey(queue), "paused", "1"], "pause", queue);
  }

  async resume(queue: string): Promise<void> {
    this.#pausedQueues.delete(queue);
    await this.#send("HSET", [this.#statsKey(queue), "paused", "0"], "resume", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue === queue && !sub.closed && !sub.paused) {
        this.#schedulePoll(sub, 0);
      }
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
    if (active.length > 0) {
      await Promise.allSettled(active);
    }
    if (this.#ownsClient && typeof this.#client.close === "function") {
      await this.#client.close();
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new QueueStoppedError("RedisQueueDriver has been closed.");
    }
  }

  #streamKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:stream`;
  }

  #delayedKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:delayed`;
  }

  #jobsKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:jobs`;
  }

  #completedKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:completed`;
  }

  #statsKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:stats`;
  }

  #dedupKey(queue: string, key: string): string {
    return `${this.#keyPrefix}:${queue}:dedup:${key}`;
  }

  #dlqKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:dlq`;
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
        this.#streamKey(queue),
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
    if (sub.timer !== undefined) {
      this.#clock.clearTimeout(sub.timer);
    }
    const handle = this.#clock.setTimeout(() => {
      sub.timer = undefined;
      void this.#pollOnce(sub);
    }, delayMs);
    handle.unref?.();
    sub.timer = handle;
  }

  async #pollOnce(sub: RedisSubscriptionRuntime): Promise<void> {
    if (this.#closed || sub.closed || sub.polling) return;
    if (sub.paused || this.#pausedQueues.has(sub.queue)) {
      this.#schedulePoll(sub, sub.pollIntervalMs);
      return;
    }

    const available = sub.concurrency - sub.inFlight;
    if (available <= 0) {
      this.#schedulePoll(sub, sub.pollIntervalMs);
      return;
    }

    sub.polling = true;
    let receivedCount = 0;

    try {
      // 1. 将到期延迟任务从 ZSET 原子晋升回主 Stream
      await this.promoteDelayed(sub.queue);

      // 2. 定期通过 XAUTOCLAIM 接管崩溃消费者遗留的超时 PEL 消息
      const now = this.#clock.now();
      let remaining = sub.concurrency - sub.inFlight;
      if (remaining > 0 && now - sub.lastClaimAt >= this.#claimIntervalMs) {
        sub.lastClaimAt = now;
        const claimRaw = await this.#send(
          "XAUTOCLAIM",
          [
            this.#streamKey(sub.queue),
            this.#consumerGroup,
            this.#consumerName,
            String(this.#claimIdleMs),
            "0-0",
            "COUNT",
            String(remaining),
          ],
          "xautoclaim",
          sub.queue,
        );
        const claimed = parseXAutoClaimReply(claimRaw);
        for (const entry of claimed) {
          this.#dispatchStreamEntry(sub, entry);
          receivedCount += 1;
        }
      }

      // 3. 读取主 Stream 新任务
      remaining = sub.concurrency - sub.inFlight;
      if (
        remaining > 0 &&
        !this.#closed &&
        !sub.closed &&
        !sub.paused &&
        !this.#pausedQueues.has(sub.queue)
      ) {
        const streamKey = this.#streamKey(sub.queue);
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
    } catch {
      // 轮询瞬态故障不终止订阅循环，下个周期自动重试
    } finally {
      sub.polling = false;
      if (!this.#closed && !sub.closed) {
        const nextDelay =
          receivedCount > 0 && sub.inFlight < sub.concurrency ? 0 : sub.pollIntervalMs;
        this.#schedulePoll(sub, nextDelay);
      }
    }
  }

  #dispatchStreamEntry(sub: RedisSubscriptionRuntime, entry: ParsedStreamEntry): void {
    // 优先直接读取 `jobId` 字段，避免为提取 ID 而对 `envelope` 执行二次 JSON.parse
    let jobId = entry.fields.jobId;
    if (!jobId && entry.fields.envelope) {
      try {
        const parsed = JSON.parse(entry.fields.envelope) as { id?: unknown };
        if (typeof parsed.id === "string" && parsed.id.length > 0) {
          jobId = parsed.id;
        }
      } catch {
        // 忽略损坏信封，由下方统一 XACK 清理
      }
    }
    if (!jobId) {
      void this.#send(
        "XACK",
        [this.#streamKey(sub.queue), this.#consumerGroup, entry.entryId],
        "ack",
        sub.queue,
      ).catch(() => {});
      return;
    }

    const resolvedJobId = jobId;
    sub.inFlight += 1;
    const execution = (async () => {
      const queue = sub.queue;
      const streamKey = this.#streamKey(queue);
      const jobsKey = this.#jobsKey(queue);
      const statsKey = this.#statsKey(queue);
      const completedKey = this.#completedKey(queue);

      // 原子开始任务（1 次 RTT）：校验存在性 + attempt 自增 + 标记 active + active 计数 +1；
      // 若任务已被 removeJob 删除，脚本内自动完成 XACK + XDEL 并返回 nil。
      const startedRaw = await this.#evalScript(
        START_JOB_SCRIPT,
        [jobsKey, statsKey, streamKey],
        [resolvedJobId, this.#consumerGroup, entry.entryId, String(this.#clock.now())],
        "consume",
        queue,
      );
      if (typeof startedRaw !== "string") {
        return;
      }

      const stored = JSON.parse(startedRaw) as StoredRedisJob;
      const headers = isRecord(stored.headers) ? stored.headers : EMPTY_HEADERS;

      let settled = false;
      const finishDelivery = async (): Promise<void> => {
        await this.#send("XACK", [streamKey, this.#consumerGroup, entry.entryId], "ack", queue);
        await this.#send("XDEL", [streamKey, entry.entryId], "xdel", queue);
        await this.#send("HINCRBY", [statsKey, "active", "-1"], "ack", queue);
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
        ack: async () => {
          if (settled) return;
          settled = true;
          const finishedAt = this.#clock.now();
          stored.status = "completed";
          stored.finishedAt = finishedAt;
          // 原子确认完成（1 次 RTT）：按配置删除或写入并有界淘汰 jobs + 更新统计 + XACK + XDEL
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
            ],
            "ack",
            queue,
          );
        },
        nack: async (options: DriverNackOptions) => {
          if (settled) return;
          settled = true;
          const now = this.#clock.now();
          const reason = options.reason ?? "Job failed";

          if (options.requeue) {
            const delayMs = Math.max(0, options.delayMs ?? 0);
            stored.delayMs = delayMs;
            stored.availableAt = now + delayMs;
            stored.failedReason = reason;
            stored.status = delayMs > 0 ? "delayed" : "waiting";
            const updatedJson = JSON.stringify(stored);
            await this.#send("HSET", [jobsKey, stored.id, updatedJson], "nack", queue);
            if (delayMs > 0) {
              await this.#send(
                "ZADD",
                [this.#delayedKey(queue), String(stored.availableAt), stored.id],
                "nack",
                queue,
              );
            } else {
              await this.#send(
                "XADD",
                [streamKey, "*", "jobId", stored.id, "envelope", updatedJson],
                "nack",
                queue,
              );
            }
            await finishDelivery();
            return;
          }

          stored.finishedAt = now;
          stored.failedReason = reason;

          if (options.deadLetter) {
            await this.#send("HINCRBY", [statsKey, "failed", "1"], "nack", queue);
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
            await this.#send("HSET", [jobsKey, stored.id, JSON.stringify(stored)], "nack", queue);
            await this.#send(
              "XADD",
              [
                this.#dlqKey(queue),
                "MAXLEN",
                "~",
                String(this.#maxDeadLetters),
                "*",
                "jobId",
                stored.id,
                "record",
                JSON.stringify(dlqRecord),
              ],
              "nack",
              queue,
            );
            await finishDelivery();
          } else {
            stored.status = "failed";
            // 非 DLQ 终态失败同样纳入有界终态索引并原子清理，防止 jobs Hash 无界增长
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
              ],
              "nack",
              queue,
            );
          }
        },
      });

      try {
        await sub.handler(delivery);
      } catch (cause) {
        if (!settled) {
          await delivery.nack({
            requeue: false,
            deadLetter: true,
            reason: cause instanceof Error ? cause.message : String(cause),
            error: cause,
          });
        }
      }
    })()
      .catch(() => {
        // 防止未捕获的 Promise rejection 终止进程
      })
      .finally(() => {
        sub.inFlight -= 1;
        sub.activePromises.delete(execution);
        if (!this.#closed && !sub.closed && !sub.paused && !this.#pausedQueues.has(sub.queue)) {
          this.#schedulePoll(sub, 0);
        }
      });

    sub.activePromises.add(execution);
  }
}
