import {
  createLogger,
  packageLogger,
  type Disposable,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import { isPromiseLike } from "@sunxjs/core/internal";
import type {
  CacheNotifier,
  CacheObservation,
  CacheObserver,
  CacheOperation,
  CacheOperationOutcome,
  CacheSerializer,
  CacheSetOptions,
  CacheStore,
  CacheStoreSetEntry,
  JsonValue,
} from "../contracts.ts";
import {
  CacheConfigurationError,
  CacheError,
  CacheNotifierError,
  CacheStoreError,
} from "../errors.ts";
import {
  assertCacheKey,
  assertCachePattern,
  matchGlob,
  physicalKey,
  physicalPattern,
} from "../key.ts";
import {
  assertCacheTtl,
  normalizeCacheOptions,
  type CacheOptions,
  type NormalizedCacheOptions,
} from "../options.ts";
import { Singleflight } from "../singleflight.ts";
import { MemoryStore } from "../stores/memory-store.ts";
import {
  assertScopePrefix,
  normalizeTtl,
  outcomeBooleanHit,
  outcomeBooleanSuccess,
  outcomeCountSuccess,
  outcomeDefined,
  outcomeMapHit,
  outcomeSuccess,
  outcomeTtlHit,
  TELEMETRY_ATTACH,
  TELEMETRY_SOURCE,
  type CacheFactory,
  type KeyToken,
  type Writable,
} from "./utils.ts";
import {
  handleInvalidationMessage,
  handleReconnectEvent,
  publishInvalidation,
  publishKeyInvalidations,
  type InvalidationContext,
} from "./invalidation.ts";
import { CacheKeyGuard } from "./key-guard.ts";
import { createScopedCacheView, type ScopedCache } from "./scoped.ts";
import {
  clearCacheStore,
  deserializeValue,
  isSyncMemoryStore,
  readRemoteWithTtl,
  readStoreBatch,
  readStoreBatchWithTtl,
  readStoreKey,
  readStoreTtl,
  serializeValue,
} from "./store-ops.ts";

/**
 * 公共缓存 API；请通过 `createCache()` 或 `CacheModule` 创建实例。
 *
 * 架构与并发一致性模型：
 * 1. **分层读写**：多级模式下读路径为 L1 → L2（L2 命中后按有界 TTL 回填 L1）；
 *    写路径为 清 L1 → 写 L2 → 发布跨实例失效通知（本节点不主动写入 L1，避免双写顺序竞争）；
 * 2. **代际状态机（`CacheKeyGuard`）**：
 *    变更开始与结束都会递增代际并按需摘除 `Singleflight` 旧任务，阻止陈旧回填/回源覆盖新值；
 * 3. **L1 串行写队列（`#localTail`）**：
 *    所有针对 L1 的写/删/清操作通过 Promise 链严格按入队顺序执行（同步 `MemoryStore` 直通免开销）。
 */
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
  readonly #guard: CacheKeyGuard;
  readonly #invalidationCtx: InvalidationContext;
  readonly #observers: CacheObserver[];
  #telemetrySources: Set<unknown> | undefined;
  readonly #logger: Logger;
  /** 本实例唯一标识，用于识别并跳过自身发出的失效广播。 */
  readonly #origin = crypto.randomUUID();
  #unsubscribeNotifier: (() => void | Promise<void>) | undefined;
  #unsubscribeReconnect: (() => void | Promise<void>) | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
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
    this.#guard = new CacheKeyGuard(this.#singleflight);
    this.#observers = [...normalized.observers];
    this.#logger = resolvedLogger;
    this.#invalidationCtx = {
      namespace: this.#namespace,
      origin: this.#origin,
      maxKeyLength: this.#maxKeyLength,
      local: this.#local,
      notifier: this.#notifier,
      onNotifyError: this.#failures.onNotifyError,
      logger: this.#logger,
      guard: this.#guard,
      isClosed: () => this.#closed,
      queueLocal: (operation) => this.#queueLocal(operation),
    };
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
      if (raw !== undefined) return deserializeValue<T>(this.#serializer, raw);
    }

    if (!this.#remote) return undefined;
    return this.#getRemoteValue<T>(target);
  }

  /** 读取 L2 并在多级模式下受代际保护地回填 L1；若 L2 实现 `getWithTtl()` 则单次 RPC 完成读取与 TTL 获取。 */
  async #getRemoteValue<T>(target: string): Promise<T | undefined> {
    const remote = this.#remote!;
    if (!this.#local) {
      const raw = await readStoreKey(remote, "remote", target, this.#readError);
      if (raw === undefined) return undefined;
      return deserializeValue<T>(this.#serializer, raw);
    }

    const token = this.#guard.capture(target);
    try {
      if (typeof remote.getWithTtl === "function") {
        const startedAt = performance.now();
        const entry = await readRemoteWithTtl(remote, target, this.#readError);
        if (entry === undefined) return undefined;

        const decoded = deserializeValue<T>(this.#serializer, entry.value);
        const value = isPromiseLike(decoded) ? await decoded : decoded;
        await this.#backfillLocalWithTtl(
          target,
          entry.value,
          normalizeTtl(entry.ttl),
          startedAt,
          token,
        );
        return value;
      }

      const raw = await readStoreKey(remote, "remote", target, this.#readError);
      if (raw === undefined) return undefined;

      const decoded = deserializeValue<T>(this.#serializer, raw);
      const value = isPromiseLike(decoded) ? await decoded : decoded;
      await this.#backfillLocal(target, raw, token);
      return value;
    } finally {
      this.#guard.release(token);
    }
  }

  /**
   * 批量读取多个逻辑 Key，返回仅包含命中项的 `Map<string, T>`（保持输入顺序，自动去重）。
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
        const raws = await readStoreBatch(
          this.#local,
          "local",
          unique.map((item) => item.target),
          this.#readError,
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
              const decoded = deserializeValue<T>(this.#serializer, raw);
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
            const raw = await readStoreKey(this.#local!, "local", item.target, this.#readError);
            if (raw !== undefined) {
              found.set(index, await deserializeValue<T>(this.#serializer, raw));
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
        const tokens = misses.map((item) => this.#guard.capture(item.target));
        const startedAt = performance.now();
        try {
          const entries = await readStoreBatchWithTtl(
            this.#remote,
            "remote",
            misses.map((item) => item.target),
            this.#readError,
          );
          if (entries !== undefined) {
            await Promise.all(
              misses.map(async (item, idx) => {
                const entry = entries[idx];
                if (entry === undefined) return;
                const decoded = deserializeValue<T>(this.#serializer, entry.value);
                const value = isPromiseLike(decoded) ? await decoded : decoded;
                found.set(item.index, value);
                await this.#backfillLocalWithTtl(
                  item.target,
                  entry.value,
                  normalizeTtl(entry.ttl),
                  startedAt,
                  tokens[idx]!,
                );
              }),
            );
          }
        } finally {
          for (const token of tokens) this.#guard.release(token);
        }
      } else if (typeof this.#remote.mget === "function") {
        const tokens = this.#local
          ? misses.map((item) => this.#guard.capture(item.target))
          : undefined;
        try {
          const raws = await readStoreBatch(
            this.#remote,
            "remote",
            misses.map((item) => item.target),
            this.#readError,
          );
          if (raws !== undefined) {
            await Promise.all(
              misses.map(async (item, idx) => {
                const raw = raws[idx];
                if (raw === undefined) return;
                const decoded = deserializeValue<T>(this.#serializer, raw);
                const value = isPromiseLike(decoded) ? await decoded : decoded;
                found.set(item.index, value);
                if (tokens) await this.#backfillLocal(item.target, raw, tokens[idx]!);
              }),
            );
          }
        } finally {
          if (tokens) {
            for (const token of tokens) this.#guard.release(token);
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
    const serialized = await serializeValue(this.#serializer, value);
    this.#assertOpen();

    await this.#guard.withKeyMutation(
      target,
      async () => {
        if (!this.#remote) {
          try {
            await this.#queueLocal(() => this.#local!.set(target, serialized, { ttl }));
          } catch (cause) {
            throw new CacheStoreError("set", "local", { cause });
          }
          await publishInvalidation(this.#invalidationCtx, { keys: [key] });
          return;
        }

        if (this.#local) await this.#invalidateLocal(target);
        try {
          await this.#remote.set(target, serialized, { ttl });
        } catch (cause) {
          throw new CacheStoreError("set", "remote", { cause });
        }
        await publishInvalidation(this.#invalidationCtx, { keys: [key] });
      },
      forgetSingleflight,
    );
  }

  /** 批量写入多个逻辑 Key（支持 `[key, value][]` 或 `Map<string, T>`）。 */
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
    const serializedValues = await Promise.all(
      items.map((item) => serializeValue(this.#serializer, item.value)),
    );
    this.#assertOpen();

    const targets = items.map((item) => item.target);
    const logicalKeys = items.map((item) => item.key);
    const toBatchEntries = (): CacheStoreSetEntry[] =>
      items.map((item, i) => ({ key: item.target, value: serializedValues[i]!, ttl }));

    await this.#guard.withKeyMutations(targets, async () => {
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
        await publishKeyInvalidations(this.#invalidationCtx, logicalKeys);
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
      await publishKeyInvalidations(this.#invalidationCtx, logicalKeys);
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
    return this.#guard.withKeyMutation(target, async () => {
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
      await publishInvalidation(this.#invalidationCtx, { keys: [key] });
      return deleted;
    });
  }

  /** 批量删除多个逻辑 Key，返回权威层实际删除的条目数（自动去重）。 */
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

    return this.#guard.withKeyMutations(targets, async () => {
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
      await publishKeyInvalidations(this.#invalidationCtx, logicalKeys);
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
        return normalizeTtl(await this.#local!.getTtl(target));
      } catch (cause) {
        this.#onReadError("getTtl", "local", cause);
        return 0;
      }
    }
    return readStoreTtl(this.#remote, "remote", target, this.#readError);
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
    return this.#guard.withNamespaceMutation(async () => {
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
      await publishInvalidation(this.#invalidationCtx, { pattern });
      return deleted;
    });
  }

  /** 清空当前 namespace 下的缓存。 */
  clear(): Promise<void> {
    if (this.#observers.length === 0) return this.#clearValue();
    return this.#observed("clear", () => this.#clearValue());
  }

  /** 返回绑定子前缀的轻量缓存视图。 */
  scope(prefix: string): ScopedCache<Value> {
    this.#assertOpen();
    const clean = assertScopePrefix(prefix);
    return createScopedCacheView(this, clean);
  }

  async #clearValue(): Promise<void> {
    this.#assertOpen();
    await this.#guard.withNamespaceMutation(async () => {
      await clearCacheStore(
        this.#local,
        this.#namespace,
        "local",
        this.#remote === undefined,
        (op) => this.#queueLocal(op),
        this.#logger,
      );
      if (this.#remote) {
        await clearCacheStore(
          this.#remote,
          this.#namespace,
          "remote",
          true,
          undefined,
          this.#logger,
        );
      }
      await publishInvalidation(this.#invalidationCtx, { clear: true });
    });
  }

  /** 读穿缓存辅助方法：命中直接返回，未命中时执行 `factory()` 回源并按代际安全写回。 */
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
      if (hasObservers) this.#report("get", "error", startedAt, error);
      throw error;
    }

    // L1 命中快路径：仅在存在 L1 且当前无在途 singleflight 时直读 L1，避免进入 Singleflight/KeyToken。
    let localChecked = false;
    let preCheckSeq = 0;
    if (this.#local && !this.#singleflight?.has(target)) {
      preCheckSeq = this.#guard.mutationSeq;
      try {
        let raw: string | undefined;
        try {
          raw = await this.#local.get(target);
        } catch (cause) {
          this.#onReadError("get", "local", cause);
        }
        if (raw !== undefined) {
          const decoded = deserializeValue<T>(this.#serializer, raw);
          const value = isPromiseLike(decoded) ? await decoded : decoded;
          if (value !== undefined) {
            if (hasObservers) this.#report("get", "hit", startedAt);
            return value;
          }
        }
        localChecked = !this.#closed && this.#guard.isCleanFor(target, preCheckSeq);
      } catch (error) {
        if (hasObservers) this.#report("get", "error", startedAt, error);
        throw error;
      }
    }

    const execute = async (): Promise<T> => {
      let token = this.#guard.capture(target);
      try {
        const skipLocal =
          localChecked && !this.#closed && this.#guard.isCleanFor(target, preCheckSeq);

        let cached: T | undefined;
        let getError: unknown;
        let hasGetError = false;
        try {
          if (skipLocal) {
            if (this.#remote) cached = await this.#getRemoteValue<T>(target);
          } else {
            cached = await this.#getValue<T>(key);
          }

          if (cached === undefined && !this.#closed && !this.#guard.isFresh(token)) {
            this.#guard.release(token);
            token = this.#guard.capture(target);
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
        // 计算期间如果发生变更或实例关闭，旧结果不得覆盖新值。
        if (value !== undefined && !this.#closed && this.#guard.isFresh(token)) {
          await this.#observed("set", () => this.#setValue(key, value, options, false));
        }
        return value;
      } finally {
        this.#guard.release(token);
      }
    };

    if (!this.#singleflight) return execute();
    return this.#singleflight.run(target, execute);
  }

  /** 取消通知订阅并关闭由 Cache 拥有的存储与通知器资源；幂等且不重复上报 `close` 观测事件。 */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (this.#observers.length === 0) return this.#closeValue();
    return this.#observed("close", () => this.#closeValue());
  }

  #closeValue(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#guard.bumpNamespaceForClose();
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

  onApplicationShutdown(): Promise<void> {
    return this.close();
  }

  onModuleDestroy(): Promise<void> {
    return this.close();
  }

  dispose(): Promise<void> {
    return this.close();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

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
        handleInvalidationMessage(this.#invalidationCtx, message),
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
        const unsubscribeReconnect = this.#notifier.onReconnect(() =>
          handleReconnectEvent(this.#invalidationCtx),
        );
        if (typeof unsubscribeReconnect !== "function") {
          throw new TypeError("Cache notifier onReconnect() must return an unsubscribe function.");
        }
        this.#unsubscribeReconnect = unsubscribeReconnect;
      } catch (cause) {
        throw new CacheNotifierError("reconnect", { cause });
      }
    }
  }

  async #backfillLocal(target: string, raw: string, token: KeyToken): Promise<void> {
    if (this.#closed || !this.#local || !this.#remote || !this.#guard.isFresh(token)) return;
    const startedAt = performance.now();
    let remaining: number;
    try {
      remaining = normalizeTtl(await this.#remote.getTtl(target));
    } catch (cause) {
      this.#logger.error("Cache L1 backfill TTL read failed.", cause, {
        event: "cache.l1BackfillFailed",
      });
      return;
    }
    await this.#backfillLocalWithTtl(target, raw, remaining, startedAt, token);
  }

  async #backfillLocalWithTtl(
    target: string,
    raw: string,
    remaining: number,
    startedAt: number,
    token: KeyToken,
  ): Promise<void> {
    if (remaining === 0 || this.#closed || !this.#local || !this.#guard.isFresh(token)) return;

    try {
      await this.#queueLocal(async () => {
        if (this.#closed || !this.#guard.isFresh(token)) return;
        let ttl: number;
        if (remaining === -1) {
          ttl = this.#localBackfillTtl;
        } else {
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

  #keyStore(): { readonly store: CacheStore; readonly label: string } {
    const store = this.#remote ?? this.#local;
    const label = this.#remote ? "remote" : "local";
    if (!store || typeof store.keys !== "function") {
      throw new CacheConfigurationError(`Cache store "${label}" does not support key iteration.`);
    }
    return { store, label };
  }

  #queueLocal<T>(operation: () => Promise<T>): Promise<T> {
    if (isSyncMemoryStore(this.#local)) {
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

  readonly #readError = (
    operation: "get" | "has" | "getTtl" | "delByPattern",
    store: string,
    cause: unknown,
  ): void => {
    this.#onReadError(operation, store, cause);
  };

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
}

Object.defineProperty(Cache.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "cache",
  enumerable: false,
});

/** 手动创建 `Cache` 实例的工厂函数；`CacheModule` 内部也通过此入口创建。 */
export const createCache: typeof Cache.create = Cache.create;
