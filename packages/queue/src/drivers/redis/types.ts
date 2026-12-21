import { createLogger, type Logger } from "@sunxjs/core";
import type {
  DriverDelivery,
  DriverJobEnvelope,
  DriverJobRecord,
  QueueClock,
  QueueDriverCapabilities,
  QueueTimerHandle,
} from "../../contracts.ts";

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
  /** 外部传入的 `Bun.RedisClient` 或兼容客户端（外部传入的客户端不会在 `driver.close()` 时被关闭）。 */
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
  /** 任务完成确认后是否立即从 `{prefix}:{queue}:jobs` 删除状态记录，默认 `false`。 */
  readonly removeOnComplete?: boolean;
  /** 单队列在 `{prefix}:{queue}:jobs` 中最多保留的终态任务条数，默认 `10_000`。 */
  readonly maxCompletedJobs?: number;
  /** 终态任务在 `{prefix}:{queue}:jobs` 中的最大保留毫秒数，默认 `86_400_000`；传 `0` 表示不按时间过期。 */
  readonly completedJobTtlMs?: number;
  /** 单队列死信流最大保留条数，默认 `10_000`。 */
  readonly maxDeadLetters?: number;
  /** 延迟任务晋升（`ZSET -> Stream`）的最小间隔毫秒数，默认 `100`。 */
  readonly promoteIntervalMs?: number;
  /** 跨实例暂停标志的缓存刷新间隔毫秒数，默认 `1_000`。 */
  readonly pauseSyncIntervalMs?: number;
  /** 驱动内部故障日志出口；未提供时退化为默认 error 级 logger。 */
  readonly logger?: Logger;
  /** 可注入时钟（便于 0ms 确定性单元测试）。 */
  readonly clock?: QueueClock;
}

export interface CompiledLuaScript {
  readonly source: string;
  readonly sha1: string;
}

export interface StoredRedisJob {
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

export interface ParsedStreamEntry {
  readonly entryId: string;
  readonly fields: Record<string, string>;
}

export interface RedisSubscriptionRuntime {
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

export const SET_DEFAULT_LOGGER = Symbol.for("sunx:queue:setDefaultLogger");

/** 连续零延迟紧接轮询的上限，防止 `nextDelay = 0` 无限忙等。 */
export const MAX_FAST_POLLS = 3;
/** 轮询连续失败时的退避上限毫秒数。 */
export const MAX_POLL_ERROR_BACKOFF_MS = 5_000;
/** 连续失败计数上限，避免 `2 ** streak` 溢出。 */
export const MAX_POLL_ERROR_STREAK = 6;

export const FALLBACK_LOGGER = createLogger({ level: "error" }).child({ package: "queue" });

export const REDIS_CAPABILITIES: QueueDriverCapabilities = Object.freeze({
  delay: true,
  // Redis Stream 为严格按 ID 排序的追加日志，原生不支持按优先级插队，诚实声明为 false。
  priority: false,
  deduplication: true,
  jobLookup: true,
  deadLetter: true,
  stats: true,
  nativeRetry: false,
});
