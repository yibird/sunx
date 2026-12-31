/** 写入底层 Store 时的选项。 */
export interface CacheStoreSetOptions {
  /** 过期时间（毫秒）；`0` 表示永不过期。 */
  readonly ttl: number;
}

/** 批量写入底层 Store 时的单条记录。 */
export interface CacheStoreSetEntry {
  /** 已拼接 `namespace:` 前缀的物理 Key。 */
  readonly key: string;
  /** 序列化后的字符串值。 */
  readonly value: string;
  /** 过期时间（毫秒）；省略或 `0` 表示永不过期。 */
  readonly ttl?: number;
}

/** 单次读取物理 Key 值及其剩余 TTL 的联合结果（用于单次 RPC 完成 L2 读取与 L1 回填）。 */
export interface CacheStoreValueWithTtl {
  /** 序列化后的字符串值。 */
  readonly value: string;
  /** 剩余过期时间（毫秒）：`> 0` 表示剩余 TTL，`-1` 表示永不过期，`0` 表示已过期/跳过回填。 */
  readonly ttl: number;
}

/**
 * 单层存储契约（L1 或 L2 Store 均实现此接口）。
 * - 所有入参 Key 与 Pattern 都是已拼接 `namespace:` 前缀的物理键；
 * - 存储值统一为序列化后的字符串，序列化与反序列化由 `Cache` 核心统一完成；
 * - 用户传入的 Store 默认不由 `Cache.close()` 关闭，仅在显式开启 `ownsStore: true` 时由 `Cache` 接管关闭。
 */
export interface CacheStore {
  /** 读取物理 Key 对应的原始序列化字符串；不存在或已过期返回 `undefined`。 */
  get(key: string): Promise<string | undefined>;
  /**
   * 可选能力：单次读取物理 Key 的值及其剩余 TTL（毫秒）。
   * 多级缓存 L2 命中时优先调用此方法，将 `get` + `getTtl` 两次串行 RPC 合并为一次。
   */
  getWithTtl?(key: string): Promise<CacheStoreValueWithTtl | undefined>;
  /**
   * 可选能力：批量读取多个物理 Key；返回与输入等长的数组，不存在或已过期位置为 `undefined`。
   * 未实现时 `Cache.mget()` 自动退化为并发调用 `get()`。
   */
  mget?(keys: readonly string[]): Promise<readonly (string | undefined)[]>;
  /**
   * 可选能力：批量读取多个物理 Key 的值及其剩余 TTL（毫秒）。
   * 多级缓存 `mget()` 在 L2 支持此方法时优先调用，避免为每个命中键再单独调用 `getTtl()`。
   */
  mgetWithTtl?(keys: readonly string[]): Promise<readonly (CacheStoreValueWithTtl | undefined)[]>;
  /** 写入物理 Key 与原始序列化字符串；`options.ttl === 0` 表示永不过期。 */
  set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void>;
  /**
   * 可选能力：批量写入多条物理记录。
   * 未实现时 `Cache.mset()` 自动退化为逐条/并发调用 `set()`。
   * 允许部分提交。实现必须等待该批所有变更完成或失败后再结算 Promise，以便 Cache 广播失效。
   */
  mset?(entries: readonly CacheStoreSetEntry[]): Promise<void>;
  /** 删除物理 Key；若删除前存在且未过期返回 `true`，否则返回 `false`。 */
  del(key: string): Promise<boolean>;
  /**
   * 可选能力：批量删除多个物理 Key，返回实际删除的存活条目数。
   * 未实现时 `Cache.mdel()` 与批量 L1 失效自动退化为逐条/并发调用 `del()`。
   */
  mdel?(keys: readonly string[]): Promise<number>;
  /** 判断物理 Key 是否存在且未过期。 */
  has(key: string): Promise<boolean>;
  /** 返回剩余过期时间（毫秒）：`> 0` 表示剩余 TTL，`0` 表示不存在或已过期，`-1` 表示永不过期。 */
  getTtl(key: string): Promise<number>;
  /** 按 Glob 风格物理 Pattern 删除匹配项（`*` 任意字符序列，`?` 单个码点）；Redis 适配器不得使用 `KEYS`。 */
  delByPattern(pattern: string): Promise<number>;
  /** 清空当前 Store 内的全部条目；存在 namespace 时 `Cache` 不会直接调用此方法。 */
  clear(): Promise<void>;
  /**
   * 可选能力：枚举匹配物理 Pattern 的全部存活物理 Key。
   * Redis 适配器应使用 `SCAN + MATCH`，不得使用 `KEYS`。
   * 未实现时调用 `Cache.getKeys()` / `Cache.getKeysByPattern()` 会抛出 `CacheConfigurationError`。
   */
  keys?(pattern: string): Promise<readonly string[]>;
  /** 可选能力：释放 Store 内部资源（如后台清理定时器或连接）。 */
  close?(): Promise<void>;
}

/** 调用 `Cache.set()` / `Cache.mset()` / `Cache.getOrSet()` 时的写入选项。 */
export interface CacheSetOptions {
  /** 过期毫秒数，上限为 `Number.MAX_SAFE_INTEGER`；缺省使用 `defaultTtl`，`0` 表示永不过期。 */
  readonly ttl?: number;
}

/** 缓存值序列化器契约；支持同步或异步实现。 */
export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/** 按已知属性检查 DTO，不要求业务接口额外声明字符串索引签名。 */
export type JsonData<T> = T extends JsonValue
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends object
      ? { [K in keyof T]: JsonData<T[K]> }
      : never;

export interface CacheSerializer<Value = unknown> {
  /** 将业务值序列化为字符串，以便写入底层 Store。 */
  serialize(value: Value): string | Promise<string>;
  /** 将底层 Store 返回的字符串反序列化为业务值。 */
  deserialize<T>(value: string): T | Promise<T>;
}

/**
 * 可观测的公共缓存操作类型。
 * `getOrSet` 会以其内部执行的 `get` / `set`（或校验失败时的 `get:error`）记录到观测钩子中。
 */
export type CacheOperation =
  | "get"
  | "set"
  | "del"
  | "mget"
  | "mset"
  | "mdel"
  | "has"
  | "getTtl"
  | "keys"
  | "delByPattern"
  | "clear"
  | "close";

/** 单次缓存操作的观测结果分类。 */
export type CacheOperationOutcome = "hit" | "miss" | "success" | "error";

/** 公共 API 边界上的单次操作观测快照（冻结对象）；不包含业务 Key，避免泄露敏感信息。 */
export interface CacheObservation {
  readonly operation: CacheOperation;
  readonly outcome: CacheOperationOutcome;
  readonly duration: number;
  readonly error?: unknown;
}

/** 可选观测钩子（如接入 Metrics/Tracing）；同步抛错与异步拒绝都会被隔离，不影响缓存主流程。 */
export interface CacheObserver {
  onOperation?(observation: CacheObservation): void;
}

interface CacheInvalidationMessageBase {
  readonly version: 1;
  readonly id: string;
  readonly namespace: string;
  readonly origin: string;
  readonly createdAt: number;
}

/**
 * 跨实例 L1 失效广播消息（协议版本 1）。
 * - `keys`、`pattern`、`clear` 三者严格互斥且必须三选一；
 * - `keys` 与 `pattern` 均传递业务逻辑值，接收方按自身 `namespace` 拼接物理前缀；
 * - `origin` 标识发送节点，接收方收到与自身 `origin` 一致的消息会跳过。
 */
export type CacheInvalidationMessage =
  | (CacheInvalidationMessageBase & {
      readonly keys: readonly string[];
      readonly pattern?: never;
      readonly clear?: never;
    })
  | (CacheInvalidationMessageBase & {
      readonly pattern: string;
      readonly keys?: never;
      readonly clear?: never;
    })
  | (CacheInvalidationMessageBase & {
      readonly clear: true;
      readonly keys?: never;
      readonly pattern?: never;
    });

/** 跨实例 L1 失效通知器契约（如基于 Redis Pub/Sub）。 */
export interface CacheNotifier {
  /** 广播一条失效消息给同集群的其他缓存节点。 */
  publish(message: CacheInvalidationMessage): Promise<void>;
  /** 订阅失效消息，返回用于取消订阅的函数（支持同步或异步）。 */
  subscribe(
    handler: (message: CacheInvalidationMessage) => void | Promise<void>,
  ): Promise<() => void | Promise<void>>;
  /**
   * 可选能力：订阅链路断线重连后触发。
   * `Cache` 会在重连回调中清空当前 namespace 的 L1，避免断线期间丢失失效消息导致脏读。
   */
  onReconnect?(handler: () => void | Promise<void>): () => void | Promise<void>;
  /** 可选能力：释放 Notifier 资源；默认不由 `Cache.close()` 关闭，除非配置 `consistency.ownsNotifier: true`。 */
  close?(): Promise<void>;
}
