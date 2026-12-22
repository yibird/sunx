import type { AsyncModuleConfig, Logger, ProviderDependency } from "@sunxjs/core";
import type {
  CacheNotifier,
  CacheObserver,
  CacheSerializer,
  CacheStore,
  JsonValue,
} from "./contracts.ts";

/** 缓存故障处理策略配置。 */
export interface CacheFailureOptions {
  /** 读取（L1/L2）失败策略：`"throw"` 抛出 `CacheStoreError`，或 `"miss"` 记录日志并按未命中继续；默认 `"throw"`。 */
  readonly onReadError?: "throw" | "miss";
  /** 写入失败策略：远程/权威写入失败必须抛出，不允许静默成功；默认 `"throw"`。 */
  readonly onWriteError?: "throw";
  /** 失效通知发布失败策略：`"log"` 记录错误日志，或 `"throw"` 抛出 `CacheNotifierError`；默认 `"log"`。 */
  readonly onNotifyError?: "throw" | "log";
}

/** 本地 L1 缓存配置。 */
export interface CacheLocalOptions {
  /** 是否启用本地 L1 缓存，默认 `true`。关闭后必须启用 `remote`。 */
  readonly enabled?: boolean;
  /** 自定义本地 Store；未提供时由 `Cache` 创建并托管一个 `MemoryStore`。 */
  readonly store?: CacheStore;
  /**
   * 是否由 `Cache.close()` 关闭外部传入的 `local.store`，默认 `false`（由调用方自行管理生命周期）。
   * 仅在提供自定义 `local.store` 时可配置；未提供时由 `Cache` 自动创建的默认 `MemoryStore` 始终由 `Cache` 负责关闭。
   */
  readonly ownsStore?: boolean;
  /** 仅用于内部托管的 `MemoryStore` 最大条目数，默认 `10_000`。 */
  readonly maxEntries?: number;
  /**
   * 多级模式下 L2 命中后回填 L1 的 TTL 上限（毫秒），推荐优先配置此项。
   * 默认 `30_000`；`0` 表示当 L2 永不过期时 L1 也永不过期。
   * 若同时设置兼容别名 `consistency.localTtl`，二者必须相等。
   */
  readonly defaultTtl?: number;
  /** 仅用于内部托管的 `MemoryStore` 定期清理间隔（毫秒）；默认 `0`（仅惰性清理），上限为 32 位定时器最大值。 */
  readonly sweepIntervalMs?: number;
}

/** 远程 L2 缓存配置。 */
export interface CacheRemoteOptions {
  /** 是否启用远程 L2 缓存；未显式指定时根据是否提供 `remote.store` 自动推断。 */
  readonly enabled?: boolean;
  /** 远程 Store 实例（如 Redis Store）；默认由调用方管理关闭生命周期。 */
  readonly store?: CacheStore;
  /** 是否由 `Cache.close()` 关闭外部传入的 `remote.store`；默认 `false`。 */
  readonly ownsStore?: boolean;
}

/** 多级一致性与失效通知配置。 */
export interface CacheConsistencyOptions {
  /** 跨实例失效通知器；多级模式下缺省会记录告警，L1 失效退化为仅依赖 TTL。 */
  readonly notifier?: CacheNotifier;
  /** 是否由 `Cache.close()` 关闭外部传入的 `consistency.notifier`；默认 `false`。 */
  readonly ownsNotifier?: boolean;
  /**
   * `local.defaultTtl` 的兼容别名；同时设置时二者必须相等。
   * @deprecated 请优先使用 `local.defaultTtl` 配置 L1 回填 TTL 上限；本别名继续保留以保证向后兼容。
   */
  readonly localTtl?: number;
  /** Notifier 订阅重连后的处理策略；当前仅支持 `"clear-local"`（清空当前 namespace 的 L1）。 */
  readonly onReconnect?: "clear-local";
}

/** 并发回源合并（Singleflight）配置。 */
export interface CacheSingleflightOptions {
  /** 是否在 `getOrSet()` 中启用同进程同实例并发合并，默认 `true`。 */
  readonly enabled?: boolean;
}

/** 创建 `Cache` 实例的完整配置项。 */
export interface CacheOptions<Value = JsonValue> {
  /** 命名空间，默认 `""`。非空时不能包含 `:`、空白字符、`*` 或 `?`。 */
  readonly namespace?: string;
  /** 业务写入未显式指定 `ttl` 时使用的默认 TTL（毫秒）；默认 `0`（永不过期）。 */
  readonly defaultTtl?: number;
  /** 逻辑 Key 与 Pattern 的最大字符长度，默认 `1024`。 */
  readonly maxKeyLength?: number;
  /** 自定义序列化器；默认 `JsonCacheSerializer`。 */
  readonly serializer?: CacheSerializer<Value>;
  readonly local?: CacheLocalOptions;
  readonly remote?: CacheRemoteOptions;
  readonly consistency?: CacheConsistencyOptions;
  readonly singleflight?: CacheSingleflightOptions;
  readonly failures?: CacheFailureOptions;
  /** 单个公共 API 操作观测钩子；与 `observers` 同时提供时按顺序合并触发（`observer` 在前）。 */
  readonly observer?: CacheObserver;
  /** 多个公共 API 操作观测钩子；按数组顺序依次触发，单个观测器的同步异常与异步拒绝彼此隔离。 */
  readonly observers?: readonly CacheObserver[];
  /** 日志器；提供时会通过 `packageLogger(logger, "cache")` 附带 `package: "cache"` 字段。 */
  readonly logger?: Logger;
}

/** `CacheModule.forRoot()` 配置类型。 */
export interface CacheModuleOptions extends CacheOptions {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
}

/** `CacheModule.forRootAsync()` 异步配置类型；`imports` 用于引入工厂依赖所在模块。 */
export type CacheModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<CacheOptions, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

/** 经过完整校验与默认值填充后的内部规范化配置。 */
export interface NormalizedCacheOptions {
  readonly namespace: string;
  readonly defaultTtl: number;
  readonly maxKeyLength: number;
  readonly serializer: CacheSerializer;
  readonly localEnabled: boolean;
  readonly localStore: CacheStore | undefined;
  readonly ownsLocalStore: boolean;
  readonly localMaxEntries: number;
  readonly localSweepIntervalMs: number;
  readonly localBackfillTtl: number;
  readonly remoteEnabled: boolean;
  readonly remoteStore: CacheStore | undefined;
  readonly ownsRemoteStore: boolean;
  readonly notifier: CacheNotifier | undefined;
  readonly ownsNotifier: boolean;
  readonly singleflightEnabled: boolean;
  readonly failures: Required<CacheFailureOptions>;
  readonly observers: readonly CacheObserver[];
}
