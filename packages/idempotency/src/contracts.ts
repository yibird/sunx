/** 幂等记录所处的生命周期状态。 */
export type IdempotencyRecordState = "processing" | "completed";

/** 幂等执行模式：`"replay"` 缓存并重放结果；`"lock-only"` 仅防重不缓存结果。 */
export type IdempotencyMode = "replay" | "lock-only";

/** 并发重复请求命中 `processing` 状态时的处理策略。 */
export type IdempotencyConflictStrategy = "reject" | "wait";

/** 底层存储故障时的降级策略：`"fail-closed"` 拒绝请求防重复执行；`"fail-open"` 记录告警后放行。 */
export type IdempotencyFailureMode = "fail-closed" | "fail-open";

/** 响应体超过 `maxResponseBytes` 时的处理策略。 */
export type IdempotencyOversizedStrategy = "skip" | "error";

/** 幂等存储中的记录快照。 */
export interface IdempotencyRecord<T = unknown> {
  /** 存储键（不含存储内部命名空间前缀）。 */
  readonly key: string;
  /** 当前状态：正在执行或已完成。 */
  readonly state: IdempotencyRecordState;
  /** 本次加锁生成的唯一栅栏令牌，用于 `complete`/`release`/`extend` 原子校验所有权。 */
  readonly lockToken: string;
  /** 可选请求指纹（如 SHA-256），用于校验重复请求参数一致性。 */
  readonly fingerprint?: string;
  /** 执行完成后的可重放结果负载（`processing` 或 `lock-only` 时为 `undefined`）。 */
  readonly value?: T;
  /** 记录创建时间戳（毫秒）。 */
  readonly createdAt: number;
  /** 记录最近更新时间戳（毫秒）。 */
  readonly updatedAt: number;
  /** 记录预计过期时间戳（毫秒）。 */
  readonly expiresAt: number;
}

/** 原子尝试获取幂等锁的输入参数。 */
export interface AcquireInput {
  readonly key: string;
  readonly lockToken: string;
  readonly lockTtlMs: number;
  readonly fingerprint?: string;
}

/** 原子获取幂等锁的返回结果。 */
export type AcquireResult<T = unknown> =
  | { readonly acquired: true; readonly record: IdempotencyRecord<T> }
  | { readonly acquired: false; readonly record: IdempotencyRecord<T> };

/** 原子提交已完成结果的输入参数。 */
export interface CompleteInput<T = unknown> {
  readonly key: string;
  readonly lockToken: string;
  readonly ttlMs: number;
  readonly value?: T;
  readonly fingerprint?: string;
  /** 可选：来自 `acquire()` 的原始创建时间戳，传入后 Redis 存储可跳过额外 `GET` 单次原子提交。 */
  readonly createdAt?: number;
}

/**
 * 幂等存储抽象协议。
 * 所有状态变更方法均通过 `lockToken` 执行栅栏校验，避免锁过期后旧工作线程覆盖或误删新请求状态。
 */
export interface IdempotencyStore {
  /** 存储名称（如 `"memory"`、`"redis"`），用于日志、错误与观测标签。 */
  readonly name: string;
  /** 原子获取锁；若键不存在则写入 `processing` 记录并返回 `acquired: true`，否则返回已有记录。 */
  acquire<T = unknown>(input: AcquireInput): Promise<AcquireResult<T>>;
  /** 仅当记录仍处于 `processing` 且 `lockToken` 匹配时，原子切换为 `completed` 并设置 `ttlMs`。 */
  complete<T = unknown>(input: CompleteInput<T>): Promise<boolean>;
  /** 仅当记录仍处于 `processing` 且 `lockToken` 匹配时，原子删除锁以允许安全重试。 */
  release(key: string, lockToken: string): Promise<boolean>;
  /** 仅当记录仍处于 `processing` 且 `lockToken` 匹配时，原子续期 `lockTtlMs`。 */
  extend(key: string, lockToken: string, lockTtlMs: number): Promise<boolean>;
  /** 读取当前未过期的记录快照（存在且未过期时返回，否则返回 `undefined`）。 */
  get<T = unknown>(key: string): Promise<IdempotencyRecord<T> | undefined>;
  /** 主动删除一条幂等记录（常用于运维人工重置或管理端清理）。 */
  delete(key: string): Promise<boolean>;
  /** 幂等关闭底层受管资源；外部复用的连接不应被关闭。 */
  close?(): void | Promise<void>;
}

/** 可注入时钟，便于 0ms 确定性测试。 */
export interface IdempotencyClock {
  now(): number;
}

/** 默认系统时钟实现。 */
export const systemIdempotencyClock: IdempotencyClock = Object.freeze({
  now: () => Date.now(),
});

/** 观测回调事件类型。 */
export type IdempotencyOperationKind =
  | "acquire"
  | "replay"
  | "complete"
  | "release"
  | "extend"
  | "conflict"
  | "mismatch"
  | "store-error";

/** 传给 `IdempotencyObserver` 的结构化观测快照。 */
export interface IdempotencyObservation {
  readonly operation: IdempotencyOperationKind;
  readonly store: string;
  readonly key: string;
  readonly durationMs: number;
  readonly replayed?: boolean;
  readonly error?: unknown;
}

/** 旁路观测接口，供 `@sunxjs/observability` 或业务指标采集接入；抛错与异步拒绝均自动隔离。 */
export interface IdempotencyObserver {
  onOperation(observation: IdempotencyObservation): void | Promise<void>;
}

/** HTTP 响应在幂等存储中的序列化结构（支持任意文本与二进制响应体）。 */
export interface SerializedHttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  /** Base64 编码的响应体字节，避免 UTF-8 损毁二进制内容。 */
  readonly bodyBase64: string;
}
