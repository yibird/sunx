import {
  createLogger,
  packageLogger,
  type Disposable,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type {
  CacheInvalidationMessage,
  CacheNotifier,
  CacheObservation,
  CacheObserver,
  CacheOperation,
  CacheOperationOutcome,
  CacheSerializer,
  JsonValue,
  JsonData,
  CacheSetOptions,
  CacheStore,
  CacheStoreSetEntry,
  CacheStoreValueWithTtl,
} from "./contracts.ts";
import {
  CacheConfigurationError,
  CacheError,
  CacheKeyError,
  CacheNotifierError,
  CacheSerializationError,
  CacheStoreError,
} from "./errors.ts";
import {
  assertCacheKey,
  assertCachePattern,
  matchGlob,
  namespacePattern,
  physicalKey,
  physicalPattern,
} from "./key.ts";
import {
  assertCacheTtl,
  normalizeCacheOptions,
  type CacheOptions,
  type NormalizedCacheOptions,
} from "./options.ts";
import { Singleflight } from "./singleflight.ts";
import { MemoryStore } from "./stores/memory-store.ts";

import { isInvalidationMessage, MAX_INVALIDATION_KEYS } from "./invalidation.ts";

/**
 * 在途读 / 回源操作的代际令牌（Epoch Token）。
 * 捕获当前物理 Key 代际（`version`）与 namespace 级代际（`namespaceVersion`）：
 * 只要期间发生过针对该 Key 或整个 namespace 的显式变更、范围失效或关闭，令牌即失效，
 * 用于阻止陈旧的 L2→L1 回填或滞后的 `getOrSet` factory 结果覆盖新值。
 */
interface KeyToken {
  readonly key: string;
  readonly version: number;
  readonly namespaceVersion: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as PromiseLike<T>).then === "function"
  );
}

/** 静态结果分类函数，避免热路径在每次公共调用时分配临时闭包。 */
const outcomeSuccess = (): CacheOperationOutcome => "success";
const outcomeDefined = (value: unknown): CacheOperationOutcome =>
  value === undefined ? "miss" : "hit";
const outcomeBooleanHit = (value: boolean): CacheOperationOutcome => (value ? "hit" : "miss");
const outcomeBooleanSuccess = (value: boolean): CacheOperationOutcome =>
  value ? "success" : "miss";
const outcomeCountSuccess = (count: number): CacheOperationOutcome =>
  count === 0 ? "miss" : "success";
const outcomeTtlHit = (ttl: number): CacheOperationOutcome => (ttl === 0 ? "miss" : "hit");
const outcomeMapHit = (result: Map<string, unknown>): CacheOperationOutcome =>
  result.size > 0 ? "hit" : "miss";

/**
 * 公共缓存 API；请通过 `createCache()` 或 `CacheModule` 创建实例。
 *
 * 架构与并发一致性模型：
 * 1. **分层读写**：多级模式下读路径为 L1 → L2（L2 命中后按有界 TTL 回填 L1）；
 *    写路径为 清 L1 → 写 L2 → 发布跨实例失效通知（本节点不主动写入 L1，避免双写顺序竞争）；
 * 2. **代际状态机（Epoch / Token）**：
 *    - `#keyReaders` 记录每个物理 Key 当前有多少在途读/回源，仅在计数 > 0 时按需维护 `#keyEpochs`，避免历史 Key 常驻内存；
 *    - `#keyMutations` 与 `#namespaceMutations` 记录正在执行中的变更计数，变更开始与结束都会递增代际，
 *      同时从 `#singleflight` 摘除旧飞行任务，保证变更前启动的回填/回源绝不会在变更后覆盖新值；
 * 3. **L1 串行写队列（`#localTail`）**：
 *    - 所有针对 L1 的写/删/清操作通过 Promise 链严格按入队顺序执行；
 *    - 本地读与远程 L2 操作均不被该队列阻塞，关闭时会等待已有写任务排空后再释放托管的 `MemoryStore`。
 */
/** 绑定前缀的轻量缓存视图；共享父级 `Cache` 的分层存储、Singleflight 与观测器，`clear()` 仅清理当前前缀。 */
type Accepted<Value, T> = [Value] extends [JsonValue]
  ? [JsonValue] extends [Value]
    ? JsonData<T>
    : Value
  : Value;
type Writable<Value, T> = T & ({} | null) & Accepted<Value, T>;
type CacheFactory<Value, T> = (() => T | Promise<T>) &
  ([T] extends [Accepted<Value, T> | undefined] ? unknown : never);

export interface ScopedCache<Value = JsonValue> {
  readonly namespace: string;
  readonly closed: boolean;
  get<T = unknown>(key: string): Promise<T | undefined>;
  mget<T = unknown>(keys: readonly string[]): Promise<Map<string, T>>;
  /** 写入单个逻辑 Key；拒绝顶层 `undefined`，`null` 等其他值均可正常缓存。 */
  set<T>(key: string, value: Writable<Value, T>, options?: CacheSetOptions): Promise<void>;
  /** 批量写入多个逻辑 Key（支持 `[key, value][]` 或 `Map<string, T>`）；拒绝 `undefined`。 */
  mset(
    entries:
      | readonly (readonly [string, Value & ({} | null)])[]
      | ReadonlyMap<string, Value & ({} | null)>,
    options?: CacheSetOptions,
  ): Promise<void>;
  mset<T>(
    entries:
      readonly (readonly [string, Writable<Value, T>])[] | ReadonlyMap<string, Writable<Value, T>>,
    options?: CacheSetOptions,
  ): Promise<void>;
  del(key: string): Promise<boolean>;
  mdel(keys: readonly string[]): Promise<number>;
  has(key: string): Promise<boolean>;
  getTtl(key: string): Promise<number>;
  getKeys(): Promise<string[]>;
  getKeysByPattern(pattern: string): Promise<string[]>;
  delByPattern(pattern: string): Promise<number>;
  clear(): Promise<void>;
  getOrSet<T>(key: string, factory: CacheFactory<Value, T>, options?: CacheSetOptions): Promise<T>;
  scope(prefix: string): ScopedCache<Value>;
}

const SCOPE_SEGMENT_PATTERN = /^[^:\s*?]+$/;

function assertScopePrefix(prefix: unknown): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new CacheKeyError("Cache scope prefix must be a non-empty string.");
  }
  const segments = prefix.split(":");
  for (const segment of segments) {
    if (!SCOPE_SEGMENT_PATTERN.test(segment)) {
      throw new CacheKeyError(
        "Cache scope prefix must not contain empty segments, whitespace, '*', or '?'.",
      );
    }
  }
  return prefix;
}

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/** 读取单个逻辑 Key；未命中返回 `undefined`，`null`/`false`/`0`/`""` 均原样返回。 */
export class Cache<Value = JsonValue>
  implements OnApplicationShutdown, OnModuleDestroy, Disposable, AsyncDisposable
{
  readonly #namespace: string;
  readonly #defaultTtl: number;
  readonly #maxKeyLength: number;
  readonly #serializer: CacheSerializer;
  readonly #local: CacheStore | undefined;
  readonly #remote: CacheStore | undefined;
  readonly #ownsLocal: boolean;
  readonly #ownsRemote: boolean;
  readonly #notifier: CacheNotifier | undefined;
  readonly #ownsNotifier: boolean;
  readonly #localBackfillTtl: number;
  readonly #failures: NormalizedCacheOptions["failures"];
  readonly #singleflight: Singleflight | undefined;
  readonly #observers: CacheObserver[];
  #telemetrySources: Set<unknown> | undefined;
  readonly #logger: Logger;
  /** 本实例唯一标识，用于识别并跳过自身发出的失效广播。 */
  readonly #origin = crypto.randomUUID();
  #unsubscribeNotifier: (() => void | Promise<void>) | undefined;
  #unsubscribeReconnect: (() => void | Promise<void>) | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
  /** 物理 Key 级代际版本号（仅存在活跃读/回源时保留，释放最后一个读者时自动清理）。 */
  readonly #keyEpochs = new Map<string, number>();
  /** 物理 Key 级在途读者/回源引用计数。 */
  readonly #keyReaders = new Map<string, number>();
  /** 物理 Key 级在途变更引用计数（> 0 时禁止任何回填或陈旧回源写入）。 */
  readonly #keyMutations = new Map<string, number>();
  /** namespace 级代际版本号（用于 `delByPattern`、`clear`、重连及关闭）。 */
  #namespaceEpoch = 0;
  /** namespace 级在途变更引用计数。 */
  #namespaceMutations = 0;
  /** 单调变更序号（任意写/删/失效/关闭开始与结束时递增），用于 `getOrSet` L1 快路径低开销并发检测。 */
  #mutationSeq = 0;
  /** L1 写操作串行队列尾节点。 */
  #localTail: Promise<void> = Promise.resolve();

  /**
   * 构造 `Cache` 实例。
   * 推荐通过 `createCache()` 或 `CacheModule` 创建；直接 `new Cache(options)` 时会同步规范化配置，
   * 若配置了需要异步订阅的 `consistency.notifier` 则抛出 `CacheConfigurationError`。
   */
  constructor(options?: CacheOptions<Value>);
  /** @internal 供 `Cache.create()` 传入已规范化配置与初始化资源。 */
  constructor(
    options: NormalizedCacheOptions,
    local: CacheStore | undefined,
    remote: CacheStore | undefined,
    logger: Logger,
  );
  constructor(
    options?: CacheOptions<Value> | NormalizedCacheOptions,
    local?: CacheStore | undefined,
    remote?: CacheStore | undefined,
    logger?: Logger,
  ) {
    let normalized: NormalizedCacheOptions;
    let resolvedLocal: CacheStore | undefined;
    let resolvedRemote: CacheStore | undefined;
    let resolvedLogger: Logger;
    if (arguments.length >= 4 && logger !== undefined) {
      normalized = options as NormalizedCacheOptions;
      resolvedLocal = local;
      resolvedRemote = remote;
      resolvedLogger = logger;
    } else {
      const rawOptions = (options ?? {}) as CacheOptions<Value>;
      normalized = normalizeCacheOptions(rawOptions as CacheOptions<unknown>);
      if (normalized.notifier !== undefined) {
        throw new CacheConfigurationError(
          "Use createCache() or Cache.create() when configuring consistency.notifier.",
        );
      }
      resolvedLocal = normalized.localStore;
      if (normalized.localEnabled && resolvedLocal === undefined) {
        resolvedLocal = new MemoryStore({
          maxEntries: normalized.localMaxEntries,
          sweepIntervalMs: normalized.localSweepIntervalMs,
        });
      }
      resolvedRemote = normalized.remoteStore;
      resolvedLogger = rawOptions.logger
        ? packageLogger(rawOptions.logger, "cache")
        : createLogger({ level: "silent" });
    }
    this.#namespace = normalized.namespace;
    this.#defaultTtl = normalized.defaultTtl;
    this.#maxKeyLength = normalized.maxKeyLength;
    this.#serializer = normalized.serializer;
    this.#local = resolvedLocal;
    this.#remote = resolvedRemote;
    this.#ownsLocal = normalized.ownsLocalStore;
    this.#ownsRemote = normalized.ownsRemoteStore;
    this.#notifier = normalized.notifier;
    this.#ownsNotifier = normalized.ownsNotifier;
    this.#localBackfillTtl = normalized.localBackfillTtl;
    this.#failures = normalized.failures;
    this.#singleflight = normalized.singleflightEnabled ? new Singleflight() : undefined;
    this.#observers = [...normalized.observers];
    this.#logger = resolvedLogger;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `CacheObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: CacheObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.onOperation !== "function"
    ) {
      throw new CacheConfigurationError("Cache observer must implement onOperation().");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#observers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }

  /** 规范化配置、创建默认本地 `MemoryStore`（如需要）并建立 Notifier 订阅；初始化失败时自动回滚资源。 */
  static create(
    options?: CacheOptions & { readonly serializer?: undefined },
  ): Promise<Cache<JsonValue>>;
  static create<Value>(
    options: CacheOptions<Value> & { readonly serializer: CacheSerializer<Value> },
  ): Promise<Cache<Value>>;
  static create(options: CacheOptions): Promise<Cache>;
  static async create(options: CacheOptions = {}): Promise<Cache> {
    const normalized = normalizeCacheOptions(options);
    // 与 CacheModule 保持一致：凡提供外部 logger 均附加 `package: "cache"` 结构化字段。
    const logger = options.logger
      ? packageLogger(options.logger, "cache")
      : createLogger({ level: "silent" });
    let local = normalized.localStore;
    if (normalized.localEnabled && local === undefined) {
      local = new MemoryStore({
        maxEntries: normalized.localMaxEntries,
        sweepIntervalMs: normalized.localSweepIntervalMs,
      });
    }

    const cache = new Cache(normalized, local, normalized.remoteStore, logger);

    try {
      await cache.#initialize();
      return cache;
    } catch (cause) {
      // 初始化失败回滚时直接清理内部资源，避免向 observer 上报虚假的 `close:success` 事件。
      try {
        await cache.#closeValue();
      } catch {
        /* 保留原始初始化错误 */
      }
      throw cause;
    }
  }

  /** 当前实例使用的逻辑命名空间（无命名空间时为 `""`）。 */
  get namespace(): string {
    return this.#namespace;
  }
  /** 当前实例是否已关闭（或正在关闭）。 */
  get closed(): boolean {
    return this.#closed;
  }

  /** 读取单个逻辑 Key；未命中返回 `undefined`，`null`/`false`/`0`/`""` 均原样返回。 */
  get<T = unknown>(key: string): Promise<T | undefined> {
    if (this.#observers.length === 0) return this.#getValue<T>(key);
    return this.#observed("get", () => this.#getValue<T>(key), outcomeDefined);
  }

  async #getValue<T>(key: string): Promise<T | undefined> {
    this.#assertOpen();
    const target = this.#physicalKey(key);

    if (this.#local) {
      let raw: string | undefined;
      try {
        raw = await this.#local.get(target);
      } catch (cause) {
        this.#onReadError("get", "local", cause);
      }
      if (raw !== undefined) return this.#deserialize<T>(raw);
    }

    if (!this.#remote) return undefined;
    return this.#getRemoteValue<T>(target);
  }

  /** 读取 L2 并在多级模式下受代际保护地回填 L1；若 L2 实现 `getWithTtl()` 则单次 RPC 完成读取与 TTL 获取。 */
  async #getRemoteValue<T>(target: string): Promise<T | undefined> {
    const remote = this.#remote!;
    if (!this.#local) {
      const raw = await this.#readRemote("get", target);
      if (raw === undefined) return undefined;
      return this.#deserialize<T>(raw);
    }

    const token = this.#captureKeyToken(target);
    try {
      if (typeof remote.getWithTtl === "function") {
        const startedAt = performance.now();
        const entry = await this.#readRemoteWithTtl(remote, target);
        if (entry === undefined) return undefined;

        const decoded = this.#deserialize<T>(entry.value);
        const value = isPromiseLike(decoded) ? await decoded : decoded;
        await this.#backfillLocalWithTtl(
          target,
          entry.value,
          this.#normalizeTtl(entry.ttl),
          startedAt,
          token,
        );
        return value;
      }

      const raw = await this.#readRemote("get", target);
      if (raw === undefined) return undefined;

      const decoded = this.#deserialize<T>(raw);
      const value = isPromiseLike(decoded) ? await decoded : decoded;
      await this.#backfillLocal(target, raw, token);
      return value;
    } finally {
      this.#releaseKeyToken(token);
    }
  }

  /**
   * 批量读取多个逻辑 Key，返回仅包含命中项的 `Map<string, T>`（保持输入顺序，自动去重）。
   * - L1 命中的 Key 直接反序列化返回，不访问 L2；
   * - Store 支持原生 `mget()` 时走单次批量调用，否则自动回退并发单键读取；
   * - L1 未命中的 Key 查询 L2，并在代际新鲜时按有界 TTL 回填 L1。
   */
  mget<T = unknown>(keys: readonly string[]): Promise<Map<string, T>> {
    if (this.#observers.length === 0) return this.#mgetValue<T>(keys);
    return this.#observed("mget", () => this.#mgetValue<T>(keys), outcomeMapHit);
  }

  async #mgetValue<T>(keys: readonly string[]): Promise<Map<string, T>> {
    this.#assertOpen();
    if (!Array.isArray(keys)) {
      throw new CacheConfigurationError("Cache mget keys must be an array.");
    }

    // 先全量校验并去重，确保存在非法 Key 时快速失败且不产生重复底层读。
    const unique: Array<{ readonly key: string; readonly target: string }> = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const target = this.#physicalKey(key);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ key, target });
    }
    if (unique.length === 0) return new Map<string, T>();

    const found = new Map<number, T>();
    const misses: Array<{ readonly index: number; readonly key: string; readonly target: string }> =
      [];

    if (this.#local) {
      if (typeof this.#local.mget === "function") {
        const raws = await this.#readStoreBatch(
          this.#local,
          "local",
          unique.map((item) => item.target),
        );
        if (raws === undefined) {
          for (let i = 0; i < unique.length; i++) {
            const item = unique[i]!;
            misses.push({ index: i, key: item.key, target: item.target });
          }
        } else {
          for (let i = 0; i < unique.length; i++) {
            const raw = raws[i];
            if (raw !== undefined) {
              const decoded = this.#deserialize<T>(raw);
              found.set(i, isPromiseLike(decoded) ? await decoded : decoded);
            } else {
              const item = unique[i]!;
              misses.push({ index: i, key: item.key, target: item.target });
            }
          }
        }
      } else {
        await Promise.all(
          unique.map(async (item, index) => {
            const raw = await this.#readLocal("get", item.target);
            if (raw !== undefined) {
              found.set(index, await this.#deserialize<T>(raw));
            } else {
              misses.push({ index, key: item.key, target: item.target });
            }
          }),
        );
      }
    } else {
      for (let i = 0; i < unique.length; i++) {
        const item = unique[i]!;
        misses.push({ index: i, key: item.key, target: item.target });
      }
    }

    if (this.#remote && misses.length > 0) {
      if (this.#local && typeof this.#remote.mgetWithTtl === "function") {
        const tokens = misses.map((item) => this.#captureKeyToken(item.target));
        const startedAt = performance.now();
        try {
          const entries = await this.#readStoreBatchWithTtl(
            this.#remote,
            "remote",
            misses.map((item) => item.target),
          );
          if (entries !== undefined) {
            await Promise.all(
              misses.map(async (item, idx) => {
                const entry = entries[idx];
                if (entry === undefined) return;
                const decoded = this.#deserialize<T>(entry.value);
                const value = isPromiseLike(decoded) ? await decoded : decoded;
                found.set(item.index, value);
                await this.#backfillLocalWithTtl(
                  item.target,
                  entry.value,
                  this.#normalizeTtl(entry.ttl),
                  startedAt,
                  tokens[idx]!,
                );
              }),
            );
          }
        } finally {
          for (const token of tokens) this.#releaseKeyToken(token);
        }
      } else if (typeof this.#remote.mget === "function") {
        const tokens = this.#local
          ? misses.map((item) => this.#captureKeyToken(item.target))
          : undefined;
        try {
          const raws = await this.#readStoreBatch(
            this.#remote,
            "remote",
            misses.map((item) => item.target),
          );
          if (raws !== undefined) {
            await Promise.all(
              misses.map(async (item, idx) => {
                const raw = raws[idx];
                if (raw === undefined) return;
                const decoded = this.#deserialize<T>(raw);
                const value = isPromiseLike(decoded) ? await decoded : decoded;
                found.set(item.index, value);
                if (tokens) await this.#backfillLocal(item.target, raw, tokens[idx]!);
              }),
            );
          }
        } finally {
          if (tokens) {
            for (const token of tokens) this.#releaseKeyToken(token);
          }
        }
      } else {
        await Promise.all(
          misses.map(async (item) => {
            const value = await this.#getRemoteValue<T>(item.target);
            if (value !== undefined) found.set(item.index, value);
          }),
        );
      }
    }

    // 按原始输入顺序组装结果 Map，确保迭代顺序稳定可预期。
    const result = new Map<string, T>();
    for (let i = 0; i < unique.length; i++) {
      if (found.has(i)) result.set(unique[i]!.key, found.get(i)!);
    }
    return result;
  }

  /** 写入单个逻辑 Key；拒绝顶层 `undefined`，`null` 等其他值均可正常缓存。 */
  set<T>(key: string, value: Writable<Value, T>, options?: CacheSetOptions): Promise<void> {
    if (this.#observers.length === 0) return this.#setValue(key, value, options);
    return this.#observed("set", () => this.#setValue(key, value, options));
  }

  async #setValue<T>(
    key: string,
    value: T,
    options?: CacheSetOptions,
    forgetSingleflight = true,
  ): Promise<void> {
    this.#assertOpen();
    const target = this.#physicalKey(key);
    const ttl = this.#resolveTtl(options);
    // 在进入变更代际前先完成值校验与序列化，避免非法写入误递增代际或摘除 singleflight。
    if (value === undefined) throw new CacheConfigurationError("Cache values cannot be undefined.");
    const serialized = await this.#serialize(value);
    this.#assertOpen();

    await this.#withKeyMutation(
      target,
      async () => {
        if (!this.#remote) {
          try {
            await this.#queueLocal(() => this.#local!.set(target, serialized, { ttl }));
          } catch (cause) {
            throw new CacheStoreError("set", "local", { cause });
          }
          await this.#notify({ keys: [key] });
          return;
        }

        if (this.#local) await this.#invalidateLocal(target);
        try {
          await this.#remote.set(target, serialized, { ttl });
        } catch (cause) {
          throw new CacheStoreError("set", "remote", { cause });
        }
        await this.#notify({ keys: [key] });
      },
      forgetSingleflight,
    );
  }

  /**
   * 批量写入多个逻辑 Key（支持 `[key, value][]` 或 `Map<string, T>`）。
   * - 全部 Key、TTL 与序列化均在进入变更代际前完成校验，非法条目不会导致部分写入或误递增代际；
   * - 重复 Key 以最后一次出现的值为准；Store 支持原生 `mset()` 时走批量写入；
   * - 写入成功后通过单条（或按上限分片的）`CacheInvalidationMessage` 批量广播失效，大幅减少通知 RTT。
   */
  mset(
    entries:
      | readonly (readonly [string, Value & ({} | null)])[]
      | ReadonlyMap<string, Value & ({} | null)>,
    options?: CacheSetOptions,
  ): Promise<void>;
  mset<T>(
    entries:
      readonly (readonly [string, Writable<Value, T>])[] | ReadonlyMap<string, Writable<Value, T>>,
    options?: CacheSetOptions,
  ): Promise<void>;
  mset<T>(
    entries: readonly (readonly [string, T])[] | ReadonlyMap<string, T>,
    options?: CacheSetOptions,
  ): Promise<void> {
    if (this.#observers.length === 0) return this.#msetValue(entries, options);
    return this.#observed("mset", () => this.#msetValue(entries, options));
  }

  async #msetValue<T>(
    entries: readonly (readonly [string, T])[] | ReadonlyMap<string, T>,
    options?: CacheSetOptions,
  ): Promise<void> {
    this.#assertOpen();
    const ttl = this.#resolveTtl(options);
    if (!(entries instanceof Map) && !Array.isArray(entries)) {
      throw new CacheConfigurationError(
        "Cache mset entries must be a Map or an array of [key, value] pairs.",
      );
    }

    // 校验所有条目并按逻辑 Key 去重（后者覆盖前者）。
    const deduped = new Map<
      string,
      { readonly key: string; readonly target: string; readonly value: T }
    >();
    if (entries instanceof Map) {
      for (const [key, value] of entries) {
        const target = this.#physicalKey(key);
        if (value === undefined)
          throw new CacheConfigurationError("Cache values cannot be undefined.");
        deduped.set(key, { key, target, value });
      }
    } else {
      for (const entry of entries) {
        if (!Array.isArray(entry) || entry.length < 2) {
          throw new CacheConfigurationError("Each Cache mset entry must be a [key, value] pair.");
        }
        const [key, value] = entry;
        const target = this.#physicalKey(key);
        if (value === undefined)
          throw new CacheConfigurationError("Cache values cannot be undefined.");
        deduped.set(key, { key, target, value });
      }
    }
    if (deduped.size === 0) return;

    const items = [...deduped.values()];
    const serializedValues = await Promise.all(items.map((item) => this.#serialize(item.value)));
    this.#assertOpen();

    const targets = items.map((item) => item.target);
    const logicalKeys = items.map((item) => item.key);
    const toBatchEntries = (): CacheStoreSetEntry[] =>
      items.map((item, i) => ({ key: item.target, value: serializedValues[i]!, ttl }));

    await this.#withKeyMutations(targets, async () => {
      if (!this.#remote) {
        try {
          await this.#queueLocal(async () => {
            if (typeof this.#local!.mset === "function") {
              await this.#local!.mset(toBatchEntries());
              return;
            }
            for (let i = 0; i < items.length; i++) {
              await this.#local!.set(items[i]!.target, serializedValues[i]!, { ttl });
            }
          });
        } catch (cause) {
          throw new CacheStoreError("set", "local", { cause });
        }
        await this.#notifyKeys(logicalKeys);
        return;
      }

      if (this.#local) await this.#invalidateLocalKeys(targets);
      try {
        if (typeof this.#remote.mset === "function") {
          await this.#remote.mset(toBatchEntries());
        } else {
          await Promise.all(
            items.map((item, i) => this.#remote!.set(item.target, serializedValues[i]!, { ttl })),
          );
        }
      } catch (cause) {
        throw new CacheStoreError("set", "remote", { cause });
      }
      await this.#notifyKeys(logicalKeys);
    });
  }

  /** 删除单个逻辑 Key；返回权威层在删除前是否存在该 Key。 */
  del(key: string): Promise<boolean> {
    if (this.#observers.length === 0) return this.#delValue(key);
    return this.#observed("del", () => this.#delValue(key), outcomeBooleanSuccess);
  }

  async #delValue(key: string): Promise<boolean> {
    this.#assertOpen();
    const target = this.#physicalKey(key);
    return this.#withKeyMutation(target, async () => {
      let localDeleted = false;

      if (this.#local) {
        try {
          localDeleted = await this.#queueLocal(() => this.#local!.del(target));
        } catch (cause) {
          if (!this.#remote) throw new CacheStoreError("del", "local", { cause });
          this.#logger.error("Cache L1 delete failed.", cause, { event: "cache.l1DeleteFailed" });
        }
      }

      let deleted = localDeleted;
      if (this.#remote) {
        try {
          deleted = await this.#remote.del(target);
        } catch (cause) {
          throw new CacheStoreError("del", "remote", { cause });
        }
      }
      await this.#notify({ keys: [key] });
      return deleted;
    });
  }

  /**
   * 批量删除多个逻辑 Key，返回权威层实际删除的条目数（自动去重）。
   * Store 支持原生 `mdel()` 时走批量删除；完成后通过批量 `CacheInvalidationMessage` 广播失效。
   */
  mdel(keys: readonly string[]): Promise<number> {
    if (this.#observers.length === 0) return this.#mdelValue(keys);
    return this.#observed("mdel", () => this.#mdelValue(keys), outcomeCountSuccess);
  }

  async #mdelValue(keys: readonly string[]): Promise<number> {
    this.#assertOpen();
    if (!Array.isArray(keys)) {
      throw new CacheConfigurationError("Cache mdel keys must be an array.");
    }

    const logicalKeys: string[] = [];
    const targets: string[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const target = this.#physicalKey(key);
      if (seen.has(key)) continue;
      seen.add(key);
      logicalKeys.push(key);
      targets.push(target);
    }
    if (targets.length === 0) return 0;

    return this.#withKeyMutations(targets, async () => {
      let localDeleted = 0;
      if (this.#local) {
        try {
          localDeleted = await this.#queueLocal(async () => {
            if (typeof this.#local!.mdel === "function") {
              return this.#local!.mdel(targets);
            }
            let count = 0;
            for (const target of targets) {
              if (await this.#local!.del(target)) count++;
            }
            return count;
          });
        } catch (cause) {
          if (!this.#remote) throw new CacheStoreError("del", "local", { cause });
          this.#logger.error("Cache L1 delete failed.", cause, { event: "cache.l1DeleteFailed" });
        }
      }

      let deleted = localDeleted;
      if (this.#remote) {
        try {
          if (typeof this.#remote.mdel === "function") {
            deleted = await this.#remote.mdel(targets);
          } else {
            const results = await Promise.all(targets.map((target) => this.#remote!.del(target)));
            deleted = results.reduce((sum, existed) => sum + (existed ? 1 : 0), 0);
          }
        } catch (cause) {
          throw new CacheStoreError("del", "remote", { cause });
        }
      }
      await this.#notifyKeys(logicalKeys);
      return deleted;
    });
  }

  /** 判断逻辑 Key 是否存在（优先查 L1，未命中再查 L2）。 */
  has(key: string): Promise<boolean> {
    if (this.#observers.length === 0) return this.#hasValue(key);
    return this.#observed("has", () => this.#hasValue(key), outcomeBooleanHit);
  }

  async #hasValue(key: string): Promise<boolean> {
    this.#assertOpen();
    const target = this.#physicalKey(key);
    if (this.#local) {
      try {
        if (await this.#local.has(target)) return true;
      } catch (cause) {
        this.#onReadError("has", "local", cause);
      }
    }
    if (!this.#remote) return false;
    try {
      return await this.#remote.has(target);
    } catch (cause) {
      this.#onReadError("has", "remote", cause);
      return false;
    }
  }

  /** 查询逻辑 Key 的剩余 TTL（毫秒）：`> 0` 剩余时间，`0` 不存在/已过期，`-1` 永不过期；多级模式以 L2 为权威。 */
  getTtl(key: string): Promise<number> {
    if (this.#observers.length === 0) return this.#getTtlValue(key);
    return this.#observed("getTtl", () => this.#getTtlValue(key), outcomeTtlHit);
  }

  async #getTtlValue(key: string): Promise<number> {
    this.#assertOpen();
    const target = this.#physicalKey(key);
    if (!this.#remote) {
      try {
        return this.#normalizeTtl(await this.#local!.getTtl(target));
      } catch (cause) {
        this.#onReadError("getTtl", "local", cause);
        return 0;
      }
    }
    return this.#readStoreTtl(this.#remote, "remote", target);
  }

  /** 返回当前 namespace 下所有逻辑 Key；顺序不保证。 */
  getKeys(): Promise<string[]> {
    return this.getKeysByPattern("*");
  }

  /** 按 Glob pattern 返回当前 namespace 的逻辑 Key；多级模式以 L2 为权威，不会混入仅存于 L1 的陈旧 Key。 */
  getKeysByPattern(pattern: string): Promise<string[]> {
    if (this.#observers.length === 0) return this.#getKeysByPatternValue(pattern);
    return this.#observed("keys", () => this.#getKeysByPatternValue(pattern));
  }

  async #getKeysByPatternValue(pattern: string): Promise<string[]> {
    this.#assertOpen();
    assertCachePattern(pattern, this.#maxKeyLength);
    const store = this.#keyStore();
    const physical = physicalPattern(this.#namespace, pattern);

    let raw: readonly string[];
    try {
      raw = await store.store.keys!(physical);
    } catch (cause) {
      throw new CacheStoreError("keys", store.label, { cause });
    }
    if (!Array.isArray(raw)) {
      throw new CacheStoreError("keys", store.label, {
        cause: new TypeError("Cache store keys() must return an array."),
      });
    }

    const prefix = this.#namespace === "" ? "" : `${this.#namespace}:`;

    // 原生 MemoryStore.keys() 已按 matchGlob(physical, key) 精确过滤且无重复，跳过冗余 Glob 复核与 Set 去重。
    if (store.store instanceof MemoryStore && store.store.keys === MemoryStore.prototype.keys) {
      const result: string[] = [];
      for (const physicalKeyValue of raw) {
        const key = prefix === "" ? physicalKeyValue : physicalKeyValue.slice(prefix.length);
        if (key.length > 0 && key.length <= this.#maxKeyLength) result.push(key);
      }
      return result;
    }

    // 第三方/自定义 Store 仍执行防御性前缀、Glob 与去重校验，防止异常实现越界返回其他 namespace 的 Key。
    const keys = new Set<string>();
    for (const physicalKeyValue of raw) {
      if (typeof physicalKeyValue !== "string" || !physicalKeyValue.startsWith(prefix)) continue;
      if (!matchGlob(physical, physicalKeyValue)) continue;
      const key = prefix === "" ? physicalKeyValue : physicalKeyValue.slice(prefix.length);
      if (key.length > 0 && key.length <= this.#maxKeyLength) keys.add(key);
    }
    return [...keys];
  }

  /** 按 Glob pattern 删除当前 namespace 下匹配的 Key，并返回权威层删除数量。 */
  delByPattern(pattern: string): Promise<number> {
    if (this.#observers.length === 0) return this.#delByPatternValue(pattern);
    return this.#observed(
      "delByPattern",
      () => this.#delByPatternValue(pattern),
      outcomeCountSuccess,
    );
  }

  async #delByPatternValue(pattern: string): Promise<number> {
    this.#assertOpen();
    assertCachePattern(pattern, this.#maxKeyLength);
    const target = physicalPattern(this.#namespace, pattern);
    return this.#withNamespaceMutation(async () => {
      let localCount = 0;

      if (this.#local) {
        try {
          localCount = await this.#queueLocal(() => this.#local!.delByPattern(target));
        } catch (cause) {
          if (!this.#remote) throw new CacheStoreError("delByPattern", "local", { cause });
          this.#logger.error("Cache L1 pattern delete failed.", cause, {
            event: "cache.l1PatternDeleteFailed",
          });
        }
      }

      let deleted = localCount;
      if (this.#remote) {
        try {
          deleted = await this.#remote.delByPattern(target);
        } catch (cause) {
          throw new CacheStoreError("delByPattern", "remote", { cause });
        }
      }
      await this.#notify({ pattern });
      return deleted;
    });
  }

  /** 清空当前 namespace 下的缓存；无 namespace 时调用底层 `store.clear()`，有 namespace 时按前缀安全删除。 */
  clear(): Promise<void> {
    if (this.#observers.length === 0) return this.#clearValue();
    return this.#observed("clear", () => this.#clearValue());
  }

  /**
   * 返回绑定子前缀的轻量缓存视图（等价于所有 Key 自动加 `${prefix}:` 前缀）；
   * `clear()` 仅清理该前缀下的条目，不会影响同实例的其他前缀，也不拥有底层连接生命周期。
   */
  scope(prefix: string): ScopedCache<Value> {
    this.#assertOpen();
    const clean = assertScopePrefix(prefix);
    return createScopedCacheView(this, clean);
  }

  async #clearValue(): Promise<void> {
    this.#assertOpen();
    await this.#withNamespaceMutation(async () => {
      await this.#clearStore(this.#local, "local", this.#remote === undefined, true);
      if (this.#remote) await this.#clearStore(this.#remote, "remote", true, false);
      await this.#notify({ clear: true });
    });
  }

  /**
   * 读穿缓存辅助方法：命中直接返回，未命中时执行 `factory()` 回源并按代际安全写回。
   * - 无在途回源时优先直读 L1，命中时完全绕过 `Singleflight`、`AsyncLocalStorage` 与 `KeyToken`；
   * - 启用 Singleflight 时，同进程同实例内对同一 Key 的并发未命中只执行一次回源（无竞争冷未命中仅执行 1 次 L1/L2 读）；
   * - `factory` 返回 `undefined` 时不写入缓存，返回 `null` 等合法值时会写入；
   * - 若 `del()` / `clear()` 在 `factory()` 开始前已完成，仍会正常缓存 `factory()` 产出的最新值；
   * - 若在 `factory()` 执行期间发生 `set`/`del`/`delByPattern`/`clear`/远端失效，旧回源结果仍返回给当前调用方但绝不写回覆盖新值。
   */
  async getOrSet<T>(
    key: string,
    factory: CacheFactory<Value, T>,
    options?: CacheSetOptions,
  ): Promise<T> {
    const hasObservers = this.#observers.length > 0;
    const startedAt = hasObservers ? performance.now() : 0;
    let target: string;
    try {
      this.#assertOpen();
      target = this.#physicalKey(key);
      this.#resolveTtl(options);
      if (typeof factory !== "function") {
        throw new CacheConfigurationError("Cache getOrSet factory must be a function.");
      }
    } catch (error) {
      // 参数校验或已关闭状态失败同样通过观测钩子以 `get:error` 上报，与 get()/set() 行为保持一致。
      if (hasObservers) this.#report("get", "error", startedAt, error);
      throw error;
    }

    // L1 命中快路径：仅在存在 L1 且当前无在途 singleflight 时直读 L1，避免进入 Singleflight/ALS/KeyToken。
    let localChecked = false;
    let preCheckSeq = 0;
    if (this.#local && !this.#singleflight?.has(target)) {
      preCheckSeq = this.#mutationSeq;
      try {
        let raw: string | undefined;
        try {
          raw = await this.#local.get(target);
        } catch (cause) {
          this.#onReadError("get", "local", cause);
        }
        if (raw !== undefined) {
          const decoded = this.#deserialize<T>(raw);
          const value = isPromiseLike(decoded) ? await decoded : decoded;
          if (value !== undefined) {
            if (hasObservers) this.#report("get", "hit", startedAt);
            return value;
          }
        }
        localChecked =
          this.#mutationSeq === preCheckSeq &&
          !this.#closed &&
          this.#namespaceMutations === 0 &&
          (this.#keyMutations.get(target) ?? 0) === 0;
      } catch (error) {
        if (hasObservers) this.#report("get", "error", startedAt, error);
        throw error;
      }
    }

    const execute = async (): Promise<T> => {
      // 探测读取阶段先记录代际，用于识别读取期间是否发生并发写入或删除。
      let token = this.#captureKeyToken(target);
      try {
        const skipLocal =
          localChecked &&
          this.#mutationSeq === preCheckSeq &&
          !this.#closed &&
          this.#namespaceMutations === 0 &&
          (this.#keyMutations.get(target) ?? 0) === 0;

        let cached: T | undefined;
        let getError: unknown;
        let hasGetError = false;
        try {
          if (skipLocal) {
            if (this.#remote) {
              cached = await this.#getRemoteValue<T>(target);
            }
          } else {
            cached = await this.#getValue<T>(key);
          }

          // 若读取期间未发生变更，无需第二次读取，直接复用当前新鲜代际进入 factory；
          // 若读取期间发生了变更（如并发 set 或在 factory 前完成的 del/clear），
          // 释放旧令牌、捕获最新代际并复查一次缓存，全程仅上报一次 "get" 观测事件。
          if (cached === undefined && !this.#closed && !this.#tokenFresh(token)) {
            this.#releaseKeyToken(token);
            token = this.#captureKeyToken(target);
            cached = await this.#getValue<T>(key);
          }
        } catch (error) {
          hasGetError = true;
          getError = error;
        }
        if (hasObservers) {
          if (hasGetError) this.#report("get", "error", startedAt, getError);
          else this.#report("get", cached === undefined ? "miss" : "hit", startedAt);
        }
        if (hasGetError) throw getError;
        if (cached !== undefined) return cached;

        const value = await factory();
        // 计算期间如果发生 set/del/pattern/clear/失效通知或实例关闭，旧结果不得覆盖新值。
        if (value !== undefined && !this.#closed && this.#tokenFresh(token)) {
          // 内部提交不提前 forget singleflight，让在途写入期间的并发调用继续合并，待整个任务结束后自然清理。
          await this.#observed("set", () => this.#setValue(key, value, options, false));
        }
        return value;
      } finally {
        this.#releaseKeyToken(token);
      }
    };

    if (!this.#singleflight) return execute();
    return this.#singleflight.run(target, execute);
  }

  /**
   * 取消通知订阅并关闭由 Cache 拥有的存储与通知器资源；幂等且不重复上报 `close` 观测事件。
   * 外部传入的 Store / Notifier 默认不由此方法关闭，除非显式配置 `ownsStore: true` / `ownsNotifier: true`。
   */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (this.#observers.length === 0) return this.#closeValue();
    return this.#observed("close", () => this.#closeValue());
  }

  #closeValue(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#mutationSeq++;
    // 递增 namespace 代际并清空 Singleflight，阻止任何滞后的在途回填或回源结果继续写入。
    this.#bumpNamespace();
    this.#singleflight?.clear();
    this.#closing = (async () => {
      const errors: unknown[] = [];
      const unsubscribers = [this.#unsubscribeReconnect, this.#unsubscribeNotifier];
      this.#unsubscribeReconnect = undefined;
      this.#unsubscribeNotifier = undefined;
      for (const unsubscribe of unsubscribers) {
        if (!unsubscribe) continue;
        try {
          await unsubscribe();
        } catch (cause) {
          errors.push(cause);
        }
      }
      await this.#localTail.catch(() => undefined);
      if (this.#ownsLocal && typeof this.#local?.close === "function") {
        try {
          await this.#local.close();
        } catch (cause) {
          errors.push(cause);
        }
      }
      if (
        this.#ownsRemote &&
        typeof this.#remote?.close === "function" &&
        !(this.#ownsLocal && this.#remote === this.#local)
      ) {
        try {
          await this.#remote.close();
        } catch (cause) {
          errors.push(cause);
        }
      }
      if (this.#ownsNotifier && typeof this.#notifier?.close === "function") {
        try {
          await this.#notifier.close();
        } catch (cause) {
          errors.push(cause);
        }
      }
      if (errors.length > 0)
        throw new AggregateError(errors, "Errors while closing cache resources.");
    })();
    return this.#closing;
  }

  /** Core 生命周期：应用停止时关闭缓存资源。 */
  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  /** Core 生命周期：模块销毁或 `init()`/`start()` 失败回滚时释放订阅与托管资源，防止资源泄漏。 */
  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  /** Core 生命周期：显式释放缓存资源，与 `close()` 完全幂等。 */
  dispose(): Promise<void> {
    return this.close();
  }

  /** 标准异步释放协议（支持 `await using cache = await createCache(...)`），与 `close()` 完全幂等。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /** 建立 Notifier 订阅与可选重连监听；多级无 Notifier 时输出弱一致告警日志。 */
  async #initialize(): Promise<void> {
    if (!this.#notifier) {
      if (this.#local && this.#remote) {
        this.#logger.warn(
          "Multi-level cache has no notifier; L1 invalidation relies on TTL only.",
          {
            event: "cache.notifierMissing",
          },
        );
      }
      return;
    }
    if (!this.#local) return;

    try {
      const unsubscribe = await this.#notifier.subscribe((message) =>
        this.#handleInvalidation(message),
      );
      if (typeof unsubscribe !== "function") {
        throw new TypeError("Cache notifier subscribe() must return an unsubscribe function.");
      }
      this.#unsubscribeNotifier = unsubscribe;
    } catch (cause) {
      throw new CacheNotifierError("subscribe", { cause });
    }

    if (this.#notifier.onReconnect) {
      try {
        const unsubscribeReconnect = this.#notifier.onReconnect(() => this.#handleReconnect());
        if (typeof unsubscribeReconnect !== "function") {
          throw new TypeError("Cache notifier onReconnect() must return an unsubscribe function.");
        }
        this.#unsubscribeReconnect = unsubscribeReconnect;
      } catch (cause) {
        throw new CacheNotifierError("reconnect", { cause });
      }
    }
  }

  /** L2 命中后执行有界 TTL 的 L1 回填：自动跳过过期/失效/关闭状态，并隔离 `remote.getTtl()` 与 L1 写入异常。 */
  async #backfillLocal(target: string, raw: string, token: KeyToken): Promise<void> {
    // 读取 remote.getTtl() 之前先判断关闭与代际新鲜度，已失效时直接跳过，避免浪费一次远程 RPC。
    if (this.#closed || !this.#local || !this.#remote || !this.#tokenFresh(token)) return;

    const startedAt = performance.now();
    let remaining: number;
    try {
      remaining = this.#normalizeTtl(await this.#remote.getTtl(target));
    } catch (cause) {
      // L1 回填是尽力优化，远程 TTL 查询瞬时异常不应导致已经成功的 L2 读取失败。
      this.#logger.error("Cache L1 backfill TTL read failed.", cause, {
        event: "cache.l1BackfillFailed",
      });
      return;
    }

    await this.#backfillLocalWithTtl(target, raw, remaining, startedAt, token);
  }

  /** 使用已获取的剩余 TTL 执行受代际保护的 L1 回填，并扣减远端读取与队列等待耗时。 */
  async #backfillLocalWithTtl(
    target: string,
    raw: string,
    remaining: number,
    startedAt: number,
    token: KeyToken,
  ): Promise<void> {
    if (remaining === 0 || this.#closed || !this.#local || !this.#tokenFresh(token)) return;

    try {
      await this.#queueLocal(async () => {
        // 在 L1 写队列内再次检查关闭与代际，防止排队期间发生 close/set/del/pattern/clear。
        if (this.#closed || !this.#tokenFresh(token)) return;
        let ttl: number;
        if (remaining === -1) {
          ttl = this.#localBackfillTtl;
        } else {
          // 扣减远端读取与队列等待耗时，且保证有限 TTL 绝不会因耗尽而误变成 0（永不过期）。
          const elapsed = Math.max(0, performance.now() - startedAt);
          const adjusted = remaining - elapsed;
          if (adjusted <= 0) return;
          ttl = this.#localBackfillTtl > 0 ? Math.min(this.#localBackfillTtl, adjusted) : adjusted;
        }
        await this.#local!.set(target, raw, { ttl });
      });
    } catch (cause) {
      this.#logger.error("Cache L1 backfill failed.", cause, { event: "cache.l1BackfillFailed" });
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new CacheError("Cache is closed.");
  }

  /** 观测钩子是旁路能力：逐个触发并独立隔离同步异常与异步拒绝，不得影响其余观测器或缓存主流程。 */
  #report(
    operation: CacheOperation,
    outcome: CacheOperationOutcome,
    startedAt: number,
    error?: unknown,
  ): void {
    const observers = this.#observers;
    if (observers.length === 0) return;
    const observation: CacheObservation = Object.freeze({
      operation,
      outcome,
      durationMs: Math.max(0, performance.now() - startedAt),
      ...(error === undefined ? {} : { error }),
    });
    for (let i = 0; i < observers.length; i++) {
      try {
        const result: unknown = observers[i]!.onOperation!(observation);
        if (isPromiseLike(result)) {
          Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // 忽略单个观测器同步异常，保障其余观测器与主路径稳定。
      }
    }
  }

  #observed<T>(
    operation: CacheOperation,
    run: () => Promise<T>,
    outcome: (value: T) => CacheOperationOutcome = outcomeSuccess,
  ): Promise<T> {
    if (this.#observers.length === 0) return run();
    return this.#runObserved(operation, run, outcome);
  }

  async #runObserved<T>(
    operation: CacheOperation,
    run: () => Promise<T>,
    outcome: (value: T) => CacheOperationOutcome,
  ): Promise<T> {
    const startedAt = performance.now();
    try {
      const value = await run();
      this.#report(operation, outcome(value), startedAt);
      return value;
    } catch (error) {
      this.#report(operation, "error", startedAt, error);
      throw error;
    }
  }

  #physicalKey(key: string): string {
    assertCacheKey(key, this.#maxKeyLength);
    return physicalKey(this.#namespace, key);
  }

  #resolveTtl(options: CacheSetOptions | undefined): number {
    return options?.ttl === undefined ? this.#defaultTtl : assertCacheTtl(options.ttl, "ttl");
  }

  /** 多级模式以远程 Store 为 Key 枚举权威；单级本地模式退化为本地 Store。 */
  #keyStore(): { readonly store: CacheStore; readonly label: string } {
    const store = this.#remote ?? this.#local;
    const label = this.#remote ? "remote" : "local";
    if (!store || typeof store.keys !== "function") {
      throw new CacheConfigurationError(`Cache store "${label}" does not support key iteration.`);
    }
    return { store, label };
  }

  /** 捕获物理 Key 与当前 namespace 的代际快照，并递增该 Key 的在途读者计数。 */
  #captureKeyToken(key: string): KeyToken {
    this.#keyReaders.set(key, (this.#keyReaders.get(key) ?? 0) + 1);
    return {
      key,
      version: this.#keyEpochs.get(key) ?? 0,
      namespaceVersion: this.#namespaceEpoch,
    };
  }

  /** 释放代际令牌；当该 Key 最后一个在途读者离开时清理对应 Map 条目，避免内存随历史 Key 增长。 */
  #releaseKeyToken(token: KeyToken): void {
    const readers = this.#keyReaders.get(token.key) ?? 0;
    if (readers <= 1) {
      this.#keyReaders.delete(token.key);
      this.#keyEpochs.delete(token.key);
    } else {
      this.#keyReaders.set(token.key, readers - 1);
    }
  }

  /** 仅在存在在途读取/回源时递增物理 Key 代际，避免为无竞争的历史 Key 分配常驻状态。 */
  #bumpKey(key: string): void {
    if ((this.#keyReaders.get(key) ?? 0) === 0) return;
    this.#keyEpochs.set(key, (this.#keyEpochs.get(key) ?? 0) + 1);
  }

  /** 递增 namespace 级代际，使当前 namespace 下所有在途令牌立即失效。 */
  #bumpNamespace(): void {
    this.#namespaceEpoch++;
  }

  /** 校验令牌是否仍新鲜：要求无在途变更且 Key 级与 namespace 级代际均未前进。 */
  #tokenFresh(token: KeyToken): boolean {
    if (this.#namespaceMutations > 0) return false;
    if ((this.#keyMutations.get(token.key) ?? 0) > 0) return false;
    return (
      token.namespaceVersion === this.#namespaceEpoch &&
      (this.#keyEpochs.get(token.key) ?? 0) === token.version
    );
  }

  /**
   * 单 Key 变更保护包裹：
   * - 进入前递增代际、增加在途变更计数，并按需从 Singleflight 摘除旧任务；
   * - 退出时（无论成败）再次递增代际并摘除变更期间可能新建的旧回源任务，防止中间态读结果回写污染缓存。
   */
  async #withKeyMutation<T>(
    key: string,
    operation: () => Promise<T>,
    forgetSingleflight = true,
  ): Promise<T> {
    this.#mutationSeq++;
    this.#bumpKey(key);
    if (forgetSingleflight) this.#singleflight?.forget(key);
    this.#keyMutations.set(key, (this.#keyMutations.get(key) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      this.#mutationSeq++;
      this.#bumpKey(key);
      if (forgetSingleflight) this.#singleflight?.forget(key);
      const remaining = (this.#keyMutations.get(key) ?? 1) - 1;
      if (remaining > 0) this.#keyMutations.set(key, remaining);
      else this.#keyMutations.delete(key);
    }
  }

  /** 批量 Key 变更保护包裹（用于 `mset`、`mdel` 以及收到批量失效通知时）。 */
  async #withKeyMutations<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T> {
    this.#mutationSeq++;
    for (const key of keys) {
      this.#bumpKey(key);
      this.#singleflight?.forget(key);
      this.#keyMutations.set(key, (this.#keyMutations.get(key) ?? 0) + 1);
    }
    try {
      return await operation();
    } finally {
      this.#mutationSeq++;
      for (const key of keys) {
        this.#bumpKey(key);
        this.#singleflight?.forget(key);
        const remaining = (this.#keyMutations.get(key) ?? 1) - 1;
        if (remaining > 0) this.#keyMutations.set(key, remaining);
        else this.#keyMutations.delete(key);
      }
    }
  }

  /** namespace 级变更保护包裹（用于 `delByPattern`、`clear`、模式失效通知及断线重连清 L1）。 */
  async #withNamespaceMutation<T>(operation: () => Promise<T>): Promise<T> {
    this.#mutationSeq++;
    this.#bumpNamespace();
    this.#singleflight?.clear();
    this.#namespaceMutations++;
    try {
      return await operation();
    } finally {
      this.#mutationSeq++;
      this.#bumpNamespace();
      this.#singleflight?.clear();
      this.#namespaceMutations--;
    }
  }

  #isSyncMemoryLocal(): boolean {
    const local = this.#local;
    return (
      local instanceof MemoryStore &&
      local.set === MemoryStore.prototype.set &&
      local.mset === MemoryStore.prototype.mset &&
      local.del === MemoryStore.prototype.del &&
      local.mdel === MemoryStore.prototype.mdel &&
      local.delByPattern === MemoryStore.prototype.delByPattern &&
      local.clear === MemoryStore.prototype.clear
    );
  }

  /** L1 写操作串行队列：同步 `MemoryStore` 直通免去 Promise 链开销；异步自定义 Store 严格按入队顺序执行。 */
  #queueLocal<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#isSyncMemoryLocal()) {
      try {
        return operation();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const result = this.#localTail.then(operation);
    this.#localTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #serialize(value: unknown): Promise<string> {
    try {
      const serialized = await this.#serializer.serialize(value);
      if (typeof serialized !== "string") {
        throw new CacheSerializationError("serialize", {
          cause: new TypeError("Serializer must return a string."),
        });
      }
      return serialized;
    } catch (cause) {
      if (cause instanceof CacheSerializationError) throw cause;
      throw new CacheSerializationError("serialize", { cause });
    }
  }

  /** 反序列化缓存值；同步序列化器直接同步返回，避免额外 Promise 分配与微任务切换。 */
  #deserialize<T>(value: string): T | Promise<T> {
    try {
      const result = this.#serializer.deserialize<T>(value);
      if (isPromiseLike<T>(result)) {
        return Promise.resolve(result).catch((cause) => {
          if (cause instanceof CacheSerializationError) throw cause;
          throw new CacheSerializationError("deserialize", { cause });
        });
      }
      return result;
    } catch (cause) {
      if (cause instanceof CacheSerializationError) throw cause;
      throw new CacheSerializationError("deserialize", { cause });
    }
  }

  #onReadError(
    operation: "get" | "has" | "getTtl" | "delByPattern",
    store: string,
    cause: unknown,
  ): void {
    if (this.#failures.onReadError === "throw") {
      throw new CacheStoreError(operation, store, { cause });
    }
    this.#logger.error(`Cache ${store} ${operation} failed; treating as a miss.`, cause, {
      event: "cache.readFailed",
      store,
      operation,
    });
  }

  async #readLocal(operation: "get", key: string): Promise<string | undefined> {
    try {
      return await this.#local!.get(key);
    } catch (cause) {
      this.#onReadError(operation, "local", cause);
      return undefined;
    }
  }

  async #readRemote(operation: "get", key: string): Promise<string | undefined> {
    try {
      return await this.#remote!.get(key);
    } catch (cause) {
      this.#onReadError(operation, "remote", cause);
      return undefined;
    }
  }

  async #readRemoteWithTtl(
    remote: CacheStore,
    key: string,
  ): Promise<CacheStoreValueWithTtl | undefined> {
    try {
      const entry = await remote.getWithTtl!(key);
      if (entry === undefined) return undefined;
      if (
        typeof entry !== "object" ||
        entry === null ||
        typeof entry.value !== "string" ||
        typeof entry.ttl !== "number"
      ) {
        throw new TypeError(
          "Cache store getWithTtl() must return { value: string, ttl: number } or undefined.",
        );
      }
      return entry;
    } catch (cause) {
      this.#onReadError("get", "remote", cause);
      return undefined;
    }
  }

  async #readStoreBatchWithTtl(
    store: CacheStore,
    label: string,
    targets: readonly string[],
  ): Promise<readonly (CacheStoreValueWithTtl | undefined)[] | undefined> {
    try {
      const result = await store.mgetWithTtl!(targets);
      if (!Array.isArray(result) || result.length !== targets.length) {
        throw new TypeError(
          "Cache store mgetWithTtl() must return an array matching the requested key count.",
        );
      }
      for (const entry of result) {
        if (entry === undefined) continue;
        if (
          typeof entry !== "object" ||
          entry === null ||
          typeof entry.value !== "string" ||
          typeof entry.ttl !== "number"
        ) {
          throw new TypeError(
            "Cache store mgetWithTtl() entries must be { value: string, ttl: number } or undefined.",
          );
        }
      }
      return result;
    } catch (cause) {
      this.#onReadError("get", label, cause);
      return undefined;
    }
  }

  async #readStoreBatch(
    store: CacheStore,
    label: string,
    targets: readonly string[],
  ): Promise<readonly (string | undefined)[] | undefined> {
    try {
      const result = await store.mget!(targets);
      if (!Array.isArray(result) || result.length !== targets.length) {
        throw new TypeError(
          "Cache store mget() must return an array matching the requested key count.",
        );
      }
      return result;
    } catch (cause) {
      this.#onReadError("get", label, cause);
      return undefined;
    }
  }

  async #readStoreTtl(store: CacheStore, label: string, key: string): Promise<number> {
    try {
      return this.#normalizeTtl(await store.getTtl(key));
    } catch (cause) {
      this.#onReadError("getTtl", label, cause);
      return 0;
    }
  }

  #normalizeTtl(value: number): number {
    if (value === -1) return -1;
    if (Number.isFinite(value) && value > 0) return value;
    return 0;
  }

  async #invalidateLocal(key: string): Promise<void> {
    if (this.#closed || !this.#local) return;
    try {
      await this.#queueLocal(async () => {
        if (this.#closed || !this.#local) return;
        await this.#local.del(key);
      });
    } catch (cause) {
      this.#logger.error("Cache L1 invalidation failed.", cause, {
        event: "cache.l1InvalidationFailed",
      });
    }
  }

  async #invalidateLocalKeys(keys: readonly string[]): Promise<void> {
    if (this.#closed || !this.#local || keys.length === 0) return;
    try {
      await this.#queueLocal(async () => {
        if (this.#closed || !this.#local) return;
        if (typeof this.#local.mdel === "function") {
          await this.#local.mdel(keys);
          return;
        }
        for (const key of keys) await this.#local.del(key);
      });
    } catch (cause) {
      this.#logger.error("Cache L1 invalidation failed.", cause, {
        event: "cache.l1InvalidationFailed",
      });
    }
  }

  async #clearStore(
    store: CacheStore | undefined,
    label: string,
    required: boolean,
    queued: boolean,
  ): Promise<void> {
    if (!store) return;
    const operation = async () => {
      if (this.#namespace === "") await store.clear();
      else await store.delByPattern(namespacePattern(this.#namespace));
    };
    try {
      if (queued) await this.#queueLocal(operation);
      else await operation();
    } catch (cause) {
      if (required) throw new CacheStoreError("clear", label, { cause });
      this.#logger.error(`Cache ${label} clear failed.`, cause, {
        event: "cache.clearFailed",
        store: label,
      });
    }
  }

  /** 发送单条失效消息；遵守 `failures.onNotifyError` 策略（`"log"` 或 `"throw"`）。 */
  async #notify(
    change:
      | { readonly keys: readonly string[] }
      | { readonly pattern: string }
      | { readonly clear: true },
  ): Promise<void> {
    if (!this.#notifier) return;
    const message: CacheInvalidationMessage = Object.freeze({
      version: 1 as const,
      id: crypto.randomUUID(),
      namespace: this.#namespace,
      origin: this.#origin,
      createdAt: Date.now(),
      ...change,
    });
    try {
      await this.#notifier.publish(message);
    } catch (cause) {
      if (this.#failures.onNotifyError === "throw")
        throw new CacheNotifierError("publish", { cause });
      this.#logger.error("Cache invalidation publish failed.", cause, {
        event: "cache.notifyPublishFailed",
      });
    }
  }

  /** 按 `MAX_INVALIDATION_KEYS` 自动分片广播批量 Key 失效消息，保证每条消息均符合协议上限。 */
  async #notifyKeys(keys: readonly string[]): Promise<void> {
    if (!this.#notifier || keys.length === 0) return;
    if (keys.length <= MAX_INVALIDATION_KEYS) {
      await this.#notify({ keys });
      return;
    }
    for (let offset = 0; offset < keys.length; offset += MAX_INVALIDATION_KEYS) {
      await this.#notify({ keys: keys.slice(offset, offset + MAX_INVALIDATION_KEYS) });
    }
  }

  /** 处理来自其他节点的失效通知：跳过异命名空间与自身消息；消息非法或处理失败时降级清空当前 L1 namespace。 */
  async #handleInvalidation(value: unknown): Promise<void> {
    if (this.#closed || !this.#local) return;
    const namespace = isRecord(value) ? value.namespace : undefined;
    if (typeof namespace === "string" && namespace !== this.#namespace) return;

    if (!isInvalidationMessage(value, this.#maxKeyLength)) {
      this.#logger.warn(
        "Cache received an invalid invalidation message; clearing the local namespace.",
        {
          event: "cache.invalidationMessageInvalid",
        },
      );
      await this.#clearLocalSafely("invalid message");
      return;
    }
    if (value.origin === this.#origin) return;

    try {
      if (value.clear) {
        await this.#withNamespaceMutation(() => this.#clearLocal());
      } else if (value.pattern !== undefined) {
        const pattern = value.pattern;
        await this.#withNamespaceMutation(() =>
          this.#queueLocal(async () => {
            if (this.#closed || !this.#local) return;
            await this.#local.delByPattern(physicalPattern(this.#namespace, pattern));
          }),
        );
      } else if (value.keys) {
        const targets = value.keys.map((key) => physicalKey(this.#namespace, key));
        await this.#withKeyMutations(targets, () =>
          this.#queueLocal(async () => {
            if (this.#closed || !this.#local) return;
            if (typeof this.#local.mdel === "function") {
              await this.#local.mdel(targets);
              return;
            }
            for (const target of targets) await this.#local.del(target);
          }),
        );
      }
    } catch (cause) {
      if (this.#closed || !this.#local) return;
      this.#logger.error(
        "Cache invalidation handling failed; clearing the local namespace.",
        cause,
        {
          event: "cache.invalidationFailed",
        },
      );
      await this.#clearLocalSafely("invalidation failure");
    }
  }

  /** 处理 Notifier 订阅重连事件：若实例仍开启，安全清空当前 L1 namespace 以防断线期间遗漏失效消息。 */
  async #handleReconnect(): Promise<void> {
    if (this.#closed || !this.#local) return;
    this.#logger.warn("Cache notifier reconnected; clearing the local namespace.", {
      event: "cache.notifierReconnected",
    });
    await this.#clearLocalSafely("notifier reconnect");
  }

  async #clearLocal(): Promise<void> {
    if (this.#closed || !this.#local) return;
    await this.#queueLocal(async () => {
      if (this.#closed || !this.#local) return;
      if (this.#namespace === "") await this.#local.clear();
      else await this.#local.delByPattern(namespacePattern(this.#namespace));
    });
  }

  async #clearLocalSafely(reason: string): Promise<void> {
    if (this.#closed || !this.#local) return;
    try {
      await this.#withNamespaceMutation(() => this.#clearLocal());
    } catch (cause) {
      this.#logger.error(`Cache failed to clear L1 after ${reason}.`, cause, {
        event: "cache.clearLocalFailed",
        reason,
      });
    }
  }
}

Object.defineProperty(Cache.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "cache",
  enumerable: false,
});

/** 手动创建 `Cache` 实例的工厂函数；`CacheModule` 内部也通过此入口创建。 */
export const createCache: typeof Cache.create = Cache.create;

function createScopedCacheView<Value>(root: Cache<Value>, scopePrefix: string): ScopedCache<Value> {
  const withPrefix = `${scopePrefix}:`;
  const qualifyKey = (key: string): string => {
    if (typeof key !== "string" || key.length === 0) {
      throw new CacheKeyError("Cache key must be a non-empty string.");
    }
    return `${withPrefix}${key}`;
  };
  const qualifyPattern = (pattern: string): string => {
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new CacheKeyError("Cache pattern must be a non-empty string.");
    }
    return `${withPrefix}${pattern}`;
  };

  return {
    get namespace(): string {
      return root.namespace === "" ? scopePrefix : `${root.namespace}:${scopePrefix}`;
    },
    get closed(): boolean {
      return root.closed;
    },
    get<T = unknown>(key: string): Promise<T | undefined> {
      return root.get<T>(qualifyKey(key));
    },
    async mget<T = unknown>(keys: readonly string[]): Promise<Map<string, T>> {
      if (!Array.isArray(keys)) {
        throw new CacheConfigurationError("Cache mget keys must be an array.");
      }
      const qualified = keys.map(qualifyKey);
      const raw = await root.mget<T>(qualified);
      const stripped = new Map<string, T>();
      for (const [k, v] of raw) {
        if (k.startsWith(withPrefix)) stripped.set(k.slice(withPrefix.length), v);
      }
      return stripped;
    },
    set<T>(key: string, value: Writable<Value, T>, options?: CacheSetOptions): Promise<void> {
      return root.set(qualifyKey(key), value, options);
    },
    mset<T>(
      entries:
        | readonly (readonly [string, Writable<Value, T>])[]
        | ReadonlyMap<string, Writable<Value, T>>,
      options?: CacheSetOptions,
    ): Promise<void> {
      if (entries instanceof Map) {
        const mapped = new Map<string, Writable<Value, T>>();
        for (const [k, v] of entries) mapped.set(qualifyKey(k), v);
        return root.mset<T>(mapped, options);
      }
      if (!Array.isArray(entries)) {
        throw new CacheConfigurationError(
          "Cache mset entries must be a Map or an array of [key, value] pairs.",
        );
      }
      const mapped = entries.map((entry) => {
        if (!Array.isArray(entry) || entry.length < 2) {
          throw new CacheConfigurationError("Each Cache mset entry must be a [key, value] pair.");
        }
        return [qualifyKey(entry[0]), entry[1] as Writable<Value, T>] as const;
      });
      return root.mset<T>(mapped, options);
    },
    del(key: string): Promise<boolean> {
      return root.del(qualifyKey(key));
    },
    mdel(keys: readonly string[]): Promise<number> {
      if (!Array.isArray(keys)) {
        throw new CacheConfigurationError("Cache mdel keys must be an array.");
      }
      return root.mdel(keys.map(qualifyKey));
    },
    has(key: string): Promise<boolean> {
      return root.has(qualifyKey(key));
    },
    getTtl(key: string): Promise<number> {
      return root.getTtl(qualifyKey(key));
    },
    getKeys(): Promise<string[]> {
      return this.getKeysByPattern("*");
    },
    async getKeysByPattern(pattern: string): Promise<string[]> {
      const matched = await root.getKeysByPattern(qualifyPattern(pattern));
      const stripped: string[] = [];
      for (const k of matched) {
        if (k.startsWith(withPrefix)) stripped.push(k.slice(withPrefix.length));
      }
      return stripped;
    },
    delByPattern(pattern: string): Promise<number> {
      return root.delByPattern(qualifyPattern(pattern));
    },
    async clear(): Promise<void> {
      await root.delByPattern(`${withPrefix}*`);
    },
    getOrSet<T>(
      key: string,
      factory: CacheFactory<Value, T>,
      options?: CacheSetOptions,
    ): Promise<T> {
      return root.getOrSet(qualifyKey(key), factory, options);
    },
    scope(subPrefix: string): ScopedCache<Value> {
      const cleanSub = assertScopePrefix(subPrefix);
      return createScopedCacheView(root, `${scopePrefix}:${cleanSub}`);
    },
  };
}
