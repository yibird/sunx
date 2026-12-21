import type { AsyncModuleConfig, Logger, ProviderDependency } from "@sunxjs/core";
import type {
  CacheNotifier,
  CacheObserver,
  CacheSerializer,
  CacheStore,
  JsonValue,
} from "./contracts.ts";
import { CacheConfigurationError } from "./errors.ts";
import { assertNamespace } from "./key.ts";
import { JsonCacheSerializer } from "./serializers/json.ts";

/**
 * `setInterval` 允许的 32 位有符号整型毫秒上限（约 24.8 天）。
 * 超过此值在 Node/Bun 中会溢出并退化为 1ms 高频空转，必须在配置阶段拦截。
 */
export const MAX_SWEEP_INTERVAL_MS = 2_147_483_647;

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

/** 校验 TTL 参数：必须是非负有限毫秒数（`0` 表示永不过期）。 */
export function assertCacheTtl(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new CacheConfigurationError(
      `${name} must be a non-negative finite number of milliseconds.`,
    );
  }
  return value;
}

/** 校验 Store 实例是否具备契约要求的全部必选方法。 */
function assertStore(store: unknown, label: string): void {
  if (typeof store !== "object" || store === null) {
    throw new CacheConfigurationError(`${label} store must be an object implementing CacheStore.`);
  }
  const candidate = store as Record<string, unknown>;
  const methods = ["get", "set", "del", "has", "getTtl", "delByPattern", "clear"] as const;
  for (const method of methods) {
    if (typeof candidate[method] !== "function") {
      throw new CacheConfigurationError(`${label} store must implement ${method}().`);
    }
  }
}

/** 校验序列化器实例是否实现 `serialize()` 与 `deserialize()`。 */
function assertSerializer(serializer: CacheSerializer): void {
  if (
    typeof serializer?.serialize !== "function" ||
    typeof serializer?.deserialize !== "function"
  ) {
    throw new CacheConfigurationError(
      "Cache serializer must implement serialize() and deserialize().",
    );
  }
}

/** 校验通知器实例是否实现 `publish()`、`subscribe()`，以及可选的 `onReconnect()` 类型是否正确。 */
function assertNotifier(notifier: CacheNotifier): void {
  if (typeof notifier?.publish !== "function" || typeof notifier?.subscribe !== "function") {
    throw new CacheConfigurationError("Cache notifier must implement publish() and subscribe().");
  }
  if (notifier.onReconnect !== undefined && typeof notifier.onReconnect !== "function") {
    throw new CacheConfigurationError(
      "Cache notifier onReconnect must be a function when provided.",
    );
  }
}

/** 校验正整数配置项并应用默认值。 */
function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new CacheConfigurationError(`${name} must be a positive integer.`);
  }
  return resolved;
}

/** 校验单个观测器对象结构及其 `onOperation` 类型。 */
function assertObserver(observer: unknown, label: string): void {
  if (typeof observer !== "object" || observer === null || Array.isArray(observer)) {
    throw new CacheConfigurationError(`${label} must be an object when provided.`);
  }
  const candidate = observer as CacheObserver;
  if (candidate.onOperation !== undefined && typeof candidate.onOperation !== "function") {
    throw new CacheConfigurationError(`${label}.onOperation must be a function when provided.`);
  }
}

/** 校验布尔配置项（未提供时返回 `undefined`）。 */
function assertOptionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new CacheConfigurationError(`${name} must be a boolean.`);
  }
  return value;
}

/** 校验并规范化 `CacheOptions`；任何非法配置在创建阶段即快速失败（Fail-Closed）。 */
export function normalizeCacheOptions(options: CacheOptions<unknown> = {}): NormalizedCacheOptions {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new CacheConfigurationError("Cache options must be a plain object.");
  }

  let namespace: string;
  try {
    // 显式区分 `undefined` 与 `null`/非字符串，防止 `null ?? ""` 静默吞掉非法配置。
    namespace = assertNamespace(options.namespace === undefined ? "" : options.namespace);
  } catch (cause) {
    throw new CacheConfigurationError("Invalid cache namespace.", { cause });
  }

  const defaultTtl =
    options.defaultTtl === undefined ? 0 : assertCacheTtl(options.defaultTtl, "defaultTtl");
  const maxKeyLength = positiveInteger(options.maxKeyLength, 1024, "maxKeyLength");
  const serializer =
    options.serializer === undefined ? new JsonCacheSerializer() : options.serializer;
  assertSerializer(serializer);

  const local = options.local;
  const remote = options.remote;
  const localEnabled = local?.enabled ?? true;
  const remoteEnabled = remote?.enabled ?? remote?.store !== undefined;
  const localOwnsOption = assertOptionalBoolean(local?.ownsStore, "local.ownsStore");
  const remoteOwnsOption = assertOptionalBoolean(remote?.ownsStore, "remote.ownsStore");
  const notifierOwnsOption = assertOptionalBoolean(
    options.consistency?.ownsNotifier,
    "consistency.ownsNotifier",
  );

  if (localEnabled) {
    if (local?.store !== undefined) {
      assertStore(local.store, "local");
      if (local.maxEntries !== undefined || local.sweepIntervalMs !== undefined) {
        throw new CacheConfigurationError(
          "local.maxEntries/sweepIntervalMs only apply to a Cache-created MemoryStore.",
        );
      }
    } else if (localOwnsOption !== undefined) {
      throw new CacheConfigurationError("local.ownsStore only applies to a custom local.store.");
    }
  } else if (
    local?.store !== undefined ||
    localOwnsOption !== undefined ||
    local?.defaultTtl !== undefined ||
    local?.maxEntries !== undefined ||
    local?.sweepIntervalMs !== undefined
  ) {
    throw new CacheConfigurationError(
      "local options cannot be provided when local.enabled is false.",
    );
  }

  if (remoteEnabled) {
    if (remote?.store === undefined) {
      throw new CacheConfigurationError("remote.store is required when remote caching is enabled.");
    }
    assertStore(remote.store, "remote");
  } else if (remote?.store !== undefined || remoteOwnsOption !== undefined) {
    throw new CacheConfigurationError("remote.store/ownsStore requires remote.enabled to be true.");
  }

  if (!localEnabled && !remoteEnabled) {
    throw new CacheConfigurationError("Cache requires at least one of local or remote caching.");
  }

  const localTtl = local?.defaultTtl;
  const consistencyTtl = options.consistency?.localTtl;
  if (localTtl !== undefined) assertCacheTtl(localTtl, "local.defaultTtl");
  if (consistencyTtl !== undefined) assertCacheTtl(consistencyTtl, "consistency.localTtl");
  if (localTtl !== undefined && consistencyTtl !== undefined && localTtl !== consistencyTtl) {
    throw new CacheConfigurationError(
      "local.defaultTtl and consistency.localTtl must match when both are provided.",
    );
  }
  if (!localEnabled && consistencyTtl !== undefined) {
    throw new CacheConfigurationError(
      "consistency.localTtl cannot be provided when local caching is disabled.",
    );
  }
  const localBackfillTtl = consistencyTtl ?? localTtl ?? 30_000;

  const localMaxEntries = positiveInteger(local?.maxEntries, 10_000, "local.maxEntries");
  const localSweepIntervalMs = local?.sweepIntervalMs ?? 0;
  if (
    typeof localSweepIntervalMs !== "number" ||
    !Number.isFinite(localSweepIntervalMs) ||
    localSweepIntervalMs < 0 ||
    localSweepIntervalMs > MAX_SWEEP_INTERVAL_MS
  ) {
    throw new CacheConfigurationError(
      `local.sweepIntervalMs must be a finite number between 0 and ${MAX_SWEEP_INTERVAL_MS}.`,
    );
  }

  const notifier = options.consistency?.notifier;
  if (notifier !== undefined) {
    assertNotifier(notifier);
  } else if (notifierOwnsOption !== undefined) {
    throw new CacheConfigurationError("consistency.ownsNotifier requires consistency.notifier.");
  }
  if (
    options.consistency?.onReconnect !== undefined &&
    options.consistency.onReconnect !== "clear-local"
  ) {
    throw new CacheConfigurationError(
      'consistency.onReconnect currently supports only "clear-local".',
    );
  }

  const observers: CacheObserver[] = [];
  if (options.observer !== undefined) {
    assertObserver(options.observer, "Cache observer");
    if (options.observer.onOperation !== undefined) observers.push(options.observer);
  }
  if (options.observers !== undefined) {
    if (!Array.isArray(options.observers)) {
      throw new CacheConfigurationError("Cache observers must be an array when provided.");
    }
    for (let i = 0; i < options.observers.length; i++) {
      const candidate = options.observers[i];
      assertObserver(candidate, `Cache observers[${i}]`);
      if (candidate!.onOperation !== undefined) observers.push(candidate!);
    }
  }

  const failures: Required<CacheFailureOptions> = {
    onReadError: options.failures?.onReadError ?? "throw",
    onWriteError: options.failures?.onWriteError ?? "throw",
    onNotifyError: options.failures?.onNotifyError ?? "log",
  };
  if (failures.onReadError !== "throw" && failures.onReadError !== "miss") {
    throw new CacheConfigurationError('failures.onReadError must be "throw" or "miss".');
  }
  if (failures.onWriteError !== "throw") {
    throw new CacheConfigurationError('failures.onWriteError must be "throw".');
  }
  if (failures.onNotifyError !== "throw" && failures.onNotifyError !== "log") {
    throw new CacheConfigurationError('failures.onNotifyError must be "throw" or "log".');
  }

  return {
    namespace,
    defaultTtl,
    maxKeyLength,
    serializer,
    localEnabled,
    localStore: local?.store,
    ownsLocalStore: localEnabled
      ? local?.store === undefined
        ? true
        : (localOwnsOption ?? false)
      : false,
    localMaxEntries,
    localSweepIntervalMs,
    localBackfillTtl,
    remoteEnabled,
    remoteStore: remote?.store,
    ownsRemoteStore: remoteEnabled ? (remoteOwnsOption ?? false) : false,
    notifier,
    ownsNotifier: notifier !== undefined ? (notifierOwnsOption ?? false) : false,
    singleflightEnabled: options.singleflight?.enabled ?? true,
    failures,
    observers,
  };
}
