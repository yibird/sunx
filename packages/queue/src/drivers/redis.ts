import { createHash } from "node:crypto";
import { createLogger, type Logger } from "@sunxjs/core";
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
  /**
   * 延迟任务晋升（`ZSET -> Stream`）的最小间隔毫秒数，默认 `100`。
   * 空闲轮询不再每次都执行晋升脚本，避免空转时持续占用 Redis。
   */
  readonly promoteIntervalMs?: number;
  /**
   * 跨实例暂停标志（`{prefix}:{queue}:stats` 的 `paused` 字段）的缓存刷新间隔毫秒数，默认 `1_000`。
   * 本实例的 `pause()` 立即生效；其他实例写入的暂停标志最长在该间隔后才被本实例感知。
   */
  readonly pauseSyncIntervalMs?: number;
  /** 驱动内部故障日志出口；未提供时退化为直接写 `console.error`，绝不静默吞掉故障。 */
  readonly logger?: Logger;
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
  "    if redis.call('HEXISTS', KEYS[3], id) == 1 then",
  "      redis.call('XADD', KEYS[2], '*', 'jobId', id)",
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
 * ARGV[4] = startedAt (epoch ms), ARGV[5] = lease, ARGV[6] = consumerName
 */
export const START_JOB_LUA = [
  "local pending = redis.call('XPENDING', KEYS[3], ARGV[2], ARGV[3], ARGV[3], 1)",
  "if #pending == 0 or pending[1][2] ~= ARGV[6] then return nil end",
  "local raw = redis.call('HGET', KEYS[1], ARGV[1])",
  "if not raw then",
  "  if redis.call('HDEL', KEYS[2], 'lease:' .. ARGV[3]) == 1 then redis.call('HINCRBY', KEYS[2], 'active', -1) end",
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
  "if redis.call('HSET', KEYS[2], 'lease:' .. ARGV[3], ARGV[5]) == 1 then redis.call('HINCRBY', KEYS[2], 'active', 1) end",
  "return updated",
].join("\n");

/** 单次结算脚本最多淘汰的终态记录条数，避免无界 `ZRANGEBYSCORE` 阻塞 Redis 主线程。 */
const EVICT_BATCH_SIZE = 100;

/**
 * 终态索引有界淘汰公共 Lua 片段（被 `ACK_JOB_LUA` 与 `DEAD_LETTER_JOB_LUA` 共用）：
 * 按 `completedJobTtlMs` 与 `maxCompletedJobs` 淘汰最旧的终态记录，单次最多淘汰 `EVICT_BATCH_SIZE` 条。
 * 每次结算至多新增 1 条终态记录并再次触发淘汰，因此积压会在后续结算中逐步收敛，无需额外的后台清理任务。
 */
const EVICT_TERMINAL_LUA = [
  "local function evictTerminal(jobsKey, completedKey, finishedAt, maxKeep, ttlMs)",
  "  local function removeAll(ids)",
  "    local n = #ids",
  "    local i = 1",
  "    while i <= n do",
  "      local j = math.min(i + 499, n)",
  "      redis.call('HDEL', jobsKey, unpack(ids, i, j))",
  "      redis.call('ZREM', completedKey, unpack(ids, i, j))",
  "      i = j + 1",
  "    end",
  "  end",
  "  if ttlMs > 0 then",
  `    local expired = redis.call('ZRANGEBYSCORE', completedKey, '-inf', finishedAt - ttlMs, 'LIMIT', 0, ${EVICT_BATCH_SIZE})`,
  "    if #expired > 0 then removeAll(expired) end",
  "  end",
  "  local card = redis.call('ZCARD', completedKey)",
  "  if card > maxKeep then",
  `    local overflow = redis.call('ZRANGEBYSCORE', completedKey, '-inf', '+inf', 'LIMIT', 0, math.min(card - maxKeep, ${EVICT_BATCH_SIZE}))`,
  "    if #overflow > 0 then removeAll(overflow) end",
  "  end",
  "end",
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
  EVICT_TERMINAL_LUA,
  "local lease = 'lease:' .. ARGV[3]",
  "if redis.call('HGET', KEYS[2], lease) ~= ARGV[10] then return 0 end",
  "local finishedAt = tonumber(ARGV[6]) or 0",
  "if ARGV[4] == '1' then",
  "  redis.call('HDEL', KEYS[1], ARGV[1])",
  "  redis.call('ZREM', KEYS[4], ARGV[1])",
  "else",
  "  -- 任务可能已被 removeJob 原子删除：绝不复活已移除的任务记录",
  "  if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then",
  "    redis.call('HSET', KEYS[1], ARGV[1], ARGV[5])",
  "    redis.call('ZADD', KEYS[4], finishedAt, ARGV[1])",
  "    evictTerminal(KEYS[1], KEYS[4], finishedAt, tonumber(ARGV[7]) or 10000, tonumber(ARGV[8]) or 0)",
  "  end",
  "end",
  "local statField = ARGV[9] or 'completed'",
  "redis.call('HDEL', KEYS[2], lease)",
  "redis.call('HINCRBY', KEYS[2], statField, 1)",
  "redis.call('HINCRBY', KEYS[2], 'active', -1)",
  "redis.call('XACK', KEYS[3], ARGV[2], ARGV[3])",
  "redis.call('XDEL', KEYS[3], ARGV[3])",
  "return 1",
].join("\n");

/**
 * 任务入队原子 Lua 脚本（将 `HSET` + `ZADD`/`XADD` 合并为 1 次 RTT）：
 * 杜绝进程在两步之间崩溃时留下「Hash 有记录但流中没有消息」的永久孤儿任务。
 * KEYS[1] = jobs Hash
 * KEYS[2] = delayed ZSET
 * KEYS[3] = main Stream
 * ARGV[1] = jobId
 * ARGV[2] = 任务 JSON
 * ARGV[3] = availableAt (epoch ms)
 * ARGV[4] = delayed ('1' | '0')
 */
export const ENQUEUE_JOB_LUA = [
  "if KEYS[4] then",
  "  local existing = redis.call('GET', KEYS[4])",
  "  if existing then return existing end",
  "  redis.call('SET', KEYS[4], ARGV[1], 'PX', ARGV[5])",
  "end",
  "redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
  "if ARGV[4] == '1' then",
  "  redis.call('ZADD', KEYS[2], tonumber(ARGV[3]) or 0, ARGV[1])",
  "else",
  "  redis.call('XADD', KEYS[3], '*', 'jobId', ARGV[1])",
  "end",
  "return 1",
].join("\n");

/**
 * 批量任务原子入队 Lua 脚本（N 条任务合并为 1 次 RTT）：
 * KEYS[1] = jobs Hash
 * KEYS[2] = delayed ZSET
 * KEYS[3] = main Stream
 * KEYS[4..3+K] = 去重键（按出现顺序）
 * ARGV[1] = count (N)
 * 后续每条任务 6 个参数：id, raw, availableAt, delayed('1'|'0'), dedupKeyIdx('0'|1..K), dedupTtlMs
 */
export const ENQUEUE_BATCH_LUA = [
  "local count = tonumber(ARGV[1]) or 0",
  "local results = {}",
  "local offset = 2",
  "for i = 1, count do",
  "  local id = ARGV[offset]",
  "  local raw = ARGV[offset + 1]",
  "  local availableAt = tonumber(ARGV[offset + 2]) or 0",
  "  local delayed = ARGV[offset + 3]",
  "  local dedupIdx = tonumber(ARGV[offset + 4]) or 0",
  "  local dedupTtl = ARGV[offset + 5]",
  "  offset = offset + 6",
  "  local dup = nil",
  "  if dedupIdx > 0 then",
  "    local dedupKey = KEYS[3 + dedupIdx]",
  "    local existing = redis.call('GET', dedupKey)",
  "    if existing then",
  "      dup = existing",
  "    else",
  "      redis.call('SET', dedupKey, id, 'PX', dedupTtl)",
  "    end",
  "  end",
  "  if dup then",
  "    results[i] = dup",
  "  else",
  "    redis.call('HSET', KEYS[1], id, raw)",
  "    if delayed == '1' then",
  "      redis.call('ZADD', KEYS[2], availableAt, id)",
  "    else",
  "      redis.call('XADD', KEYS[3], '*', 'jobId', id)",
  "    end",
  "    results[i] = 1",
  "  end",
  "end",
  "return results",
].join("\n");

/**
 * 任务重投原子 Lua 脚本（将状态写回 + 重新投递 + `XACK` + `XDEL` + active 递减合并为 1 次 RTT）：
 * KEYS[1] = jobs Hash
 * KEYS[2] = delayed ZSET
 * KEYS[3] = main Stream
 * KEYS[4] = stats Hash
 * ARGV[1] = jobId
 * ARGV[2] = updated job JSON
 * ARGV[3] = availableAt (epoch ms)
 * ARGV[4] = delayed ('1' | '0')
 * ARGV[5] = consumerGroup
 * ARGV[6] = stream entryId
 */
export const REQUEUE_JOB_LUA = [
  "local lease = 'lease:' .. ARGV[6]",
  "if redis.call('HGET', KEYS[4], lease) ~= ARGV[7] then return 0 end",
  "redis.call('HDEL', KEYS[4], lease)",
  "-- 任务可能已被 removeJob 原子删除：绝不复活已移除的任务记录",
  "if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then",
  "  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
  "  if ARGV[4] == '1' then",
  "    redis.call('ZADD', KEYS[2], tonumber(ARGV[3]) or 0, ARGV[1])",
  "  else",
  "    redis.call('XADD', KEYS[3], '*', 'jobId', ARGV[1])",
  "  end",
  "end",
  "redis.call('HINCRBY', KEYS[4], 'active', -1)",
  "redis.call('XACK', KEYS[3], ARGV[5], ARGV[6])",
  "redis.call('XDEL', KEYS[3], ARGV[6])",
  "return 1",
].join("\n");

/**
 * 死信归档原子 Lua 脚本（将状态写回 + 终态索引登记 + 死信流写入 + 统计更新 + `XACK` + `XDEL` 合并为 1 次 RTT）：
 * 死信任务同样登记进 `{prefix}:{queue}:completed` 有界索引，使其可被 `evictTerminal` 淘汰，
 * 否则 jobs Hash 会随死信量无界增长，与「有界内存」承诺相悖。
 * KEYS[1] = jobs Hash
 * KEYS[2] = completed ZSET (终态任务有界索引)
 * KEYS[3] = dlq Stream
 * KEYS[4] = stats Hash
 * KEYS[5] = main Stream
 * ARGV[1] = jobId
 * ARGV[2] = updated job JSON
 * ARGV[3] = finishedAt (epoch ms)
 * ARGV[4] = 死信记录 JSON
 * ARGV[5] = maxCompletedJobs
 * ARGV[6] = completedJobTtlMs (0 表示不按时间过期)
 * ARGV[7] = maxDeadLetters
 * ARGV[8] = consumerGroup
 * ARGV[9] = stream entryId
 */
export const DEAD_LETTER_JOB_LUA = [
  EVICT_TERMINAL_LUA,
  "local lease = 'lease:' .. ARGV[9]",
  "if redis.call('HGET', KEYS[4], lease) ~= ARGV[10] then return 0 end",
  "redis.call('HDEL', KEYS[4], lease)",
  "local finishedAt = tonumber(ARGV[3]) or 0",
  "-- 任务可能已被 removeJob 原子删除：绝不复活已移除的任务记录",
  "if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then",
  "  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])",
  "  redis.call('ZADD', KEYS[2], finishedAt, ARGV[1])",
  "  evictTerminal(KEYS[1], KEYS[2], finishedAt, tonumber(ARGV[5]) or 10000, tonumber(ARGV[6]) or 0)",
  "end",
  "local dlqEntryId = redis.call('XADD', KEYS[3], 'MAXLEN', '~', ARGV[7], '*', 'jobId', ARGV[1], 'record', ARGV[4])",
  "if KEYS[6] then redis.call('HSET', KEYS[6], ARGV[1], dlqEntryId) end",
  "redis.call('HINCRBY', KEYS[4], 'failed', 1)",
  "redis.call('HINCRBY', KEYS[4], 'active', -1)",
  "redis.call('XACK', KEYS[5], ARGV[8], ARGV[9])",
  "redis.call('XDEL', KEYS[5], ARGV[9])",
  "return 1",
].join("\n");

/**
 * 任务移除原子 Lua 脚本（读取 + 删除合并为 1 次 RTT，并与结算脚本同处一个原子边界）：
 * 由于 Redis 单线程串行执行脚本，`REMOVE_JOB_LUA` 与 `ACK_JOB_LUA` 不会交错，
 * 再配合结算脚本中的 `HEXISTS` 守卫，并发 ack 无法复活刚被移除的任务。
 * KEYS[1] = jobs Hash
 * KEYS[2] = delayed ZSET
 * KEYS[3] = completed ZSET
 * ARGV[1] = jobId
 * ARGV[2] = 去重键前缀（`{prefix}:{queue}:dedup:`）
 */
export const REMOVE_JOB_LUA = [
  "local raw = redis.call('HGET', KEYS[1], ARGV[1])",
  "if not raw then return nil end",
  "redis.call('HDEL', KEYS[1], ARGV[1])",
  "redis.call('ZREM', KEYS[2], ARGV[1])",
  "redis.call('ZREM', KEYS[3], ARGV[1])",
  "local job = cjson.decode(raw)",
  "if type(job.deduplicationKey) == 'string' then",
  "  redis.call('DEL', ARGV[2] .. job.deduplicationKey)",
  "end",
  "return 1",
].join("\n");

const PROMOTE_DELAYED_SCRIPT = compileLuaScript(PROMOTE_DELAYED_LUA);
const START_JOB_SCRIPT = compileLuaScript(START_JOB_LUA);
const ACK_JOB_SCRIPT = compileLuaScript(ACK_JOB_LUA);
const ENQUEUE_JOB_SCRIPT = compileLuaScript(ENQUEUE_JOB_LUA);
const ENQUEUE_BATCH_SCRIPT = compileLuaScript(ENQUEUE_BATCH_LUA);
const REQUEUE_JOB_SCRIPT = compileLuaScript(REQUEUE_JOB_LUA);
const DEAD_LETTER_JOB_SCRIPT = compileLuaScript(DEAD_LETTER_JOB_LUA);
const REMOVE_JOB_SCRIPT = compileLuaScript(REMOVE_JOB_LUA);

const SET_DEFAULT_LOGGER = Symbol.for("sunx:queue:setDefaultLogger");

/** 连续零延迟紧接轮询的上限，防止 `nextDelay = 0` 无限忙等。 */
const MAX_FAST_POLLS = 3;
/** 轮询连续失败时的退避上限毫秒数。 */
const MAX_POLL_ERROR_BACKOFF_MS = 5_000;
/** 连续失败计数上限，避免 `2 ** streak` 溢出。 */
const MAX_POLL_ERROR_STREAK = 6;

const FALLBACK_LOGGER = createLogger({ level: "error" }).child({ package: "queue" });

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
  /** `XAUTOCLAIM` 分页游标，避免 PEL 头部阻塞导致后续消息饥饿。 */
  claimCursor: string;
  /** 上次执行延迟任务晋升脚本的时间戳。 */
  lastPromoteAt: number;
  /** 上次同步 Redis 中跨实例暂停标志的时间戳。 */
  lastPauseSyncAt: number;
  /** 缓存的跨实例暂停标志（`{prefix}:{queue}:stats` 的 `paused` 字段）。 */
  remotePaused: boolean;
  /** 连续零延迟紧接轮询次数。 */
  fastPollStreak: number;
  /** 连续轮询失败次数，用于指数退避。 */
  errorStreak: number;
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
function parseXAutoClaimReply(raw: unknown): {
  readonly nextCursor: string;
  readonly entries: ParsedStreamEntry[];
} {
  if (!Array.isArray(raw) || raw.length < 2) {
    return { nextCursor: "0-0", entries: [] };
  }
  const nextCursor = typeof raw[0] === "string" && raw[0].length > 0 ? raw[0] : "0-0";
  return { nextCursor, entries: parseEntryList(raw[1]) };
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
    // 原子入队（1 次 RTT）：HSET 与 ZADD/XADD 必须在同一个脚本内完成，
    // 否则进程在两次往返之间崩溃会留下「Hash 有记录但流中没有消息」的永久孤儿任务。
    const keys = [
      this.#jobsKey(job.queue),
      this.#delayedKey(job.queue),
      this.#streamKey(job.queue),
    ];
    const args = [job.id, raw, String(stored.availableAt), job.delayMs > 0 ? "1" : "0"];
    if (job.deduplicationKey !== undefined) {
      keys.push(this.#dedupKey(job.queue, job.deduplicationKey));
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
      for (const job of jobs) {
        results.push(await this.enqueue(job));
      }
      return Object.freeze(results);
    }

    const now = this.#clock.now();
    const keys = [
      this.#jobsKey(firstQueue),
      this.#delayedKey(firstQueue),
      this.#streamKey(firstQueue),
    ];
    const dedupKeyIndex = new Map<string, number>();
    const args: string[] = [String(jobs.length)];
    for (const job of jobs) {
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
      let dedupIdx = 0;
      let dedupTtl = 0;
      if (job.deduplicationKey !== undefined) {
        const dedupKey = this.#dedupKey(job.queue, job.deduplicationKey);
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
    const raw = await this.#send("HGET", [this.#jobsKey(queue), id], "getJob", queue);
    if (typeof raw !== "string") return undefined;
    const parsed = JSON.parse(raw) as StoredRedisJob;
    return toDriverJobRecord(parsed);
  }

  async removeJob(queue: string, id: string): Promise<boolean> {
    // 原子移除（1 次 RTT）：读取 + HDEL + ZREM + 去重键清理在同一个脚本内完成。
    // 结算脚本（ACK / 重投 / 死信）均带 `HEXISTS` 守卫，因此并发 ack 无法复活已移除的任务。
    const reply = await this.#evalScript(
      REMOVE_JOB_SCRIPT,
      [this.#jobsKey(queue), this.#delayedKey(queue), this.#completedKey(queue)],
      [id, this.#dedupKey(queue, "")],
      "removeJob",
      queue,
    );
    return reply !== null && reply !== undefined && reply !== false;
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
    const paused = stats.paused === "1";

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
    const dlqKey = this.#dlqKey(queue);
    const dlqIndexKey = this.#dlqIndexKey(queue);
    const entryIdRaw = await this.#send("HGET", [dlqIndexKey, id], "replayDeadLetter", queue);
    if (typeof entryIdRaw !== "string" || entryIdRaw.length === 0) {
      return false;
    }

    const raw = await this.#send(
      "XRANGE",
      [dlqKey, entryIdRaw, entryIdRaw, "COUNT", "1"],
      "replayDeadLetter",
      queue,
    );
    const entries = parseEntryList(raw);
    const match = entries[0];
    if (!match || !match.fields.record) {
      await this.#send("HDEL", [dlqIndexKey, id], "replayDeadLetter", queue);
      return false;
    }

    const record = JSON.parse(match.fields.record) as DriverDeadLetterRecord;
    await this.#send("HDEL", [dlqIndexKey, id], "replayDeadLetter", queue);
    await this.#send("XDEL", [dlqKey, match.entryId], "replayDeadLetter", queue);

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
    await this.#send("XADD", [this.#streamKey(queue), "*", "jobId", id], "replayDeadLetter", queue);
    return true;
  }

  async purgeDeadLetters(queue: string): Promise<number> {
    const count = Number(
      (await this.#send("XLEN", [this.#dlqKey(queue)], "purgeDeadLetters", queue)) ?? 0,
    );
    if (count > 0) {
      await this.#send(
        "DEL",
        [this.#dlqKey(queue), this.#dlqIndexKey(queue)],
        "purgeDeadLetters",
        queue,
      );
    } else {
      await this.#send("DEL", [this.#dlqIndexKey(queue)], "purgeDeadLetters", queue);
    }
    return count;
  }

  async pause(queue: string): Promise<void> {
    await this.#send("HSET", [this.#statsKey(queue), "paused", "1"], "pause", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue === queue) {
        sub.remotePaused = true;
        sub.lastPauseSyncAt = this.#clock.now();
      }
    }
  }

  async resume(queue: string): Promise<void> {
    await this.#send("HSET", [this.#statsKey(queue), "paused", "0"], "resume", queue);
    for (const sub of this.#subscriptions) {
      if (sub.queue !== queue || sub.closed) continue;
      // 本实例刚刚写入 resumed：立即失效缓存，避免旧的 remotePaused 快照继续阻塞消费
      sub.remotePaused = false;
      sub.lastPauseSyncAt = this.#clock.now();
      if (!sub.paused) {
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

  #dlqIndexKey(queue: string): string {
    return `${this.#keyPrefix}:${queue}:dlq:index`;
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

  /**
   * 判断当前订阅是否应停止拉取。
   * 本实例的 `pause()` / 订阅级 `pause()` 立即生效；Redis 中的跨实例暂停标志按
   * `pauseSyncIntervalMs` 缓存刷新，因此其他实例写入的暂停最长在该间隔后才被感知（默认 1s），
   * 空闲轮询不会为此多出一次往返。
   */
  async #isPaused(sub: RedisSubscriptionRuntime): Promise<boolean> {
    if (sub.paused) return true;
    const now = this.#clock.now();
    if (now - sub.lastPauseSyncAt >= this.#pauseSyncIntervalMs) {
      const raw = await this.#send(
        "HGET",
        [this.#statsKey(sub.queue), "paused"],
        "pauseCheck",
        sub.queue,
      );
      sub.remotePaused = raw === "1";
      sub.lastPauseSyncAt = now;
    }
    return sub.remotePaused;
  }

  /**
   * 计算下一次轮询延迟：本次有产出且仍有余量时允许最多 `MAX_FAST_POLLS` 次零延迟紧接轮询，
   * 之后一律退避到 `pollIntervalMs`，避免 `nextDelay = 0` 无地板忙等；
   * 轮询失败时按连续失败次数指数退避，避免故障期间继续全速冲击 Redis。
   */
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
        // 1. 将到期延迟任务从 ZSET 原子晋升回主 Stream（按 promoteIntervalMs 节流，避免空闲空转）
        const now = this.#clock.now();
        if (now - sub.lastPromoteAt >= this.#promoteIntervalMs) {
          sub.lastPromoteAt = now;
          await this.promoteDelayed(sub.queue);
        }

        // 2. 定期通过 XAUTOCLAIM 接管崩溃消费者遗留的超时 PEL 消息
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

        // 3. 读取主 Stream 新任务
        remaining = sub.concurrency - sub.inFlight;
        if (remaining > 0 && !this.#closed && !sub.closed && !sub.paused && !sub.remotePaused) {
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
      }
    } catch (cause) {
      // 轮询瞬态故障不终止订阅循环，但必须可见：记录日志并进入指数退避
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

  /** 记录驱动内部故障；日志实现自身抛错时隔离，避免日志旁路反过来打断消费循环。 */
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
    const streamKey = this.#streamKey(queue);
    const jobsKey = this.#jobsKey(queue);
    const statsKey = this.#statsKey(queue);
    const completedKey = this.#completedKey(queue);
    const dlqKey = this.#dlqKey(queue);
    const dlqIndexKey = this.#dlqIndexKey(queue);

    sub.inFlight += 1;
    // 领取或接管同一 PEL 消息会替换租约，过期的投递不能结算新所有者的任务。
    const lease = crypto.randomUUID();

    const execution = (async () => {
      // 原子开始任务（1 次 RTT）：校验存在性 + attempt 自增 + 标记 active + active 计数 +1；
      // 若任务已被 removeJob 删除，脚本内自动完成 XACK + XDEL 并返回 nil。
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
      if (typeof startedRaw !== "string") {
        return;
      }

      const stored = JSON.parse(startedRaw) as StoredRedisJob;
      const headers = isRecord(stored.headers) ? stored.headers : EMPTY_HEADERS;

      // settled 只在 Redis 结算真正成功之后才置 true，失败时外层 catch 才能进入兜底恢复；
      // settling 仅用于并发互斥，避免同一次投递被并发结算两次。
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
              // 原子重投（1 次 RTT）：写回状态 + 重新投递 + XACK + XDEL + active 递减
              await this.#evalScript(
                REQUEUE_JOB_SCRIPT,
                [jobsKey, this.#delayedKey(queue), streamKey, statsKey],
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
              // 原子死信归档（1 次 RTT）：写回状态 + 登记终态有界索引（否则 jobs Hash 无界泄漏）
              // + 写入死信流 + 统计更新 + XACK + XDEL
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
        // 处理器抛出且尚未成功结算（例如 ack 脚本失败）时兜底归档死信，
        // 避免任务永久滞留 PEL 并在后续 XAUTOCLAIM 时被重复执行。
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
        // 防止未捕获的 Promise rejection 终止进程，但绝不静默：任务将滞留 PEL 等待 XAUTOCLAIM 接管
        this.#logError(
          "queue.driver.redis.deliveryFailed",
          `Failed to settle job "${resolvedJobId}" on queue "${queue}".`,
          cause,
          { queue, jobId: resolvedJobId },
        );
      })
      .finally(() => {
        // active 由持有租约的 Redis 脚本更新；客户端不能根据响应丢失推断脚本没有提交。
        sub.inFlight -= 1;
        sub.activePromises.delete(execution);
        if (!this.#closed && !sub.closed && !sub.paused && !sub.remotePaused) {
          this.#schedulePoll(sub, this.#nextPollDelay(sub, 1, false));
        }
      });

    sub.activePromises.add(execution);
  }
}
