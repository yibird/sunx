import type { EventBus, Logger } from "@sunxjs/core";
import type {
  IdempotencyClock,
  IdempotencyConflictStrategy,
  IdempotencyFailureMode,
  IdempotencyMode,
  IdempotencyObserver,
  IdempotencyRecord,
  IdempotencyStore,
} from "../contracts.ts";
import type {
  RedisIdempotencyClient,
  RedisIdempotencyStoreOptions,
} from "../stores/redis/index.ts";

/** `IdempotencyService` 公共配置字段。 */
export interface IdempotencyServiceBaseOptions {
  /**
   * 当前服务在 `close()` 时是否同时关闭 `store`。
   * 默认：自动创建的 store 为 `true`，外部传入的 `store` 为 `false`。
   */
  readonly ownsStore?: boolean;
  /** 已完成结果的默认保留时长（毫秒），默认 24 小时（`86_400_000`）。 */
  readonly ttlMs?: number;
  /** 处理中锁的默认租约时长（毫秒），默认 30 秒（`30_000`）。 */
  readonly lockTtlMs?: number;
  /**
   * 自动续租心跳间隔（毫秒）。
   * 默认为 `Math.floor(lockTtlMs / 3)`（当 `lockTtlMs >= 3000` 时开启）；传 `0` 关闭自动续租。
   */
  readonly renewIntervalMs?: number;
  /** 默认执行模式：`"replay"`（缓存并重放）或 `"lock-only"`（仅防重）。默认 `"replay"`。 */
  readonly mode?: IdempotencyMode;
  /** 并发冲突默认策略：`"reject"`（立即冲突）或 `"wait"`（轮询等待完成后重放）。默认 `"reject"`。 */
  readonly onConflict?: IdempotencyConflictStrategy;
  /** `onConflict: "wait"` 模式的最大等待时长（毫秒），默认 `5_000`。 */
  readonly waitTimeoutMs?: number;
  /** `onConflict: "wait"` 模式的轮询间隔（毫秒），默认 `50`。 */
  readonly pollIntervalMs?: number;
  /** 存储故障降级策略：`"fail-closed"`（默认）或 `"fail-open"`。 */
  readonly failureMode?: IdempotencyFailureMode;
  /** 幂等键最大字符长度，默认 `256`。 */
  readonly maxKeyLength?: number;
  /** 可选结构化日志器（经 `packageLogger(logger, "idempotency")` 包装）。 */
  readonly logger?: Logger;
  /** 可选 `@sunxjs/core` 事件总线，用于发布 `IDEMPOTENCY_EVENTS`。 */
  readonly eventBus?: EventBus;
  /** 可选旁路观测器（指标/追踪）。 */
  readonly observer?: IdempotencyObserver;
  /** 可注入时钟，便于 0ms 确定性单元测试。 */
  readonly clock?: IdempotencyClock;
}

/** `IdempotencyService` 配置选项；`store` 与 `redis` 在编译期与运行期均互斥。 */
export type IdempotencyServiceOptions = IdempotencyServiceBaseOptions &
  (
    | {
        /**
         * 自定义幂等存储（如 `MemoryIdempotencyStore`、`RedisIdempotencyStore` 或自定义实现）。
         * 若省略且未提供 `redis`，默认创建进程内 `MemoryIdempotencyStore`。
         */
        readonly store?: IdempotencyStore;
        readonly redis?: never;
      }
    | {
        readonly store?: never;
        /**
         * 便捷配置：直接传入已有 `Bun.RedisClient` / `ioredis` 客户端或 `RedisIdempotencyStoreOptions`，
         * 自动构造 `RedisIdempotencyStore` 并复用外部连接（不可与 `store` 同时传入）。
         */
        readonly redis?: RedisIdempotencyClient | RedisIdempotencyStoreOptions;
      }
  );

/** 编程式 `IdempotencyService.execute()` 的调用参数。 */
export interface IdempotencyExecuteOptions {
  /** 幂等键（不能为空白或含控制字符）。 */
  readonly key: string;
  /** 可选业务/接口命名前缀（如 `"orders:create"`），自动拼接为 `${keyPrefix}:${key}`。 */
  readonly keyPrefix?: string;
  /** 可选请求指纹；若与已有记录指纹不一致，抛出 `IdempotencyPayloadMismatchError`。 */
  readonly fingerprint?: string;
  /** 覆盖默认完成态 TTL（毫秒）。 */
  readonly ttlMs?: number;
  /** 覆盖默认处理中锁租约（毫秒）。 */
  readonly lockTtlMs?: number;
  /** 覆盖默认自动续租间隔（毫秒）；`0` 表示关闭。 */
  readonly renewIntervalMs?: number;
  /** 覆盖默认模式：`"replay"` 或 `"lock-only"`。 */
  readonly mode?: IdempotencyMode;
  /** 覆盖默认并发冲突策略：`"reject"` 或 `"wait"`。 */
  readonly onConflict?: IdempotencyConflictStrategy;
  /** 覆盖 `"wait"` 模式最大等待时长（毫秒）。 */
  readonly waitTimeoutMs?: number;
  /** 覆盖 `"wait"` 模式轮询间隔（毫秒）。 */
  readonly pollIntervalMs?: number;
  /** 覆盖存储故障策略：`"fail-closed"` 或 `"fail-open"`。 */
  readonly failureMode?: IdempotencyFailureMode;
  /** 可选取消信号；`"wait"` 轮询期间立即响应中止。 */
  readonly signal?: AbortSignal;
}

/** `IdempotencyService.execute()` 的返回值。 */
export interface IdempotencyExecuteResult<T> {
  readonly value: T;
  readonly replayed: boolean;
  readonly key: string;
}

/** 活跃锁句柄，供 HTTP 中间件等上层编排精细控制提交/释放与自动续租。 */
export interface IdempotencyLockHandle<T = unknown> {
  readonly key: string;
  readonly lockToken: string;
  readonly createdAt: number;
  readonly fingerprint?: string;
  /** 停止后台续租定时器（幂等）。 */
  stopHeartbeat(): void;
  /**
   * 原子提交完成态并停止续租。
   * - 返回 `false`：句柄已结算、服务已关闭或锁所有权已丢失（栅栏令牌校验失败），完成态**未**写入；
   * - 底层存储抛错时抛出 `IdempotencyStoreError`（绝不静默吞掉），调用方必须据此拒绝本次请求。
   */
  complete(value: T | undefined, ttlMs?: number): Promise<boolean>;
  /** 原子释放锁并停止续租；存储异常仅记录日志并返回 `false`，避免掩盖调用方原始错误。 */
  release(reason?: string): Promise<boolean>;
}

/** 上层调用 `begin()` 尝试进入幂等执行的结果联合类型。 */
export type IdempotencyBeginResult<T = unknown> =
  | { readonly status: "acquired"; readonly lock: IdempotencyLockHandle<T> }
  | { readonly status: "replayed"; readonly record: IdempotencyRecord<T>; readonly waited: boolean }
  | { readonly status: "bypassed"; readonly reason: "store-error"; readonly error: unknown };
