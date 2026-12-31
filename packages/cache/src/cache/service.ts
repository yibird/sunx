import { AsyncLocalStorage } from "node:async_hooks";
import { isFunc, isPromiseLike } from "@sunxjs/core/internal";
import {
  createLogger,
  packageLogger,
  type Disposable,
  type Logger,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type {
  CacheNotifier,
  CacheObserver,
  CacheSerializer,
  CacheSetOptions,
  CacheStore,
  JsonData,
  JsonValue,
} from "../contracts.ts";
import {
  CacheConfigurationError,
  CacheError,
  CacheNotifierError,
  CacheStoreError,
} from "../errors.ts";
import { assertCacheKey, physicalKey } from "../key.ts";
import { assertCacheTtl } from "../validation.ts";
import { normalizeCacheOptions } from "../options.ts";
import type { CacheOptions, NormalizedCacheOptions } from "../config.ts";
import { Singleflight } from "../singleflight.ts";
import { MemoryStore } from "../stores/memory-store.ts";
import { CacheTelemetry } from "./telemetry.ts";
import type { CacheStoreContext } from "./store-context.ts";
import { CacheWriter } from "./writer.ts";
import { CacheReader } from "./reader.ts";
import {
  assertScopePrefix,
  outcomeBooleanHit,
  outcomeBooleanSuccess,
  outcomeCountSuccess,
  outcomeDefined,
  outcomeMapHit,
  outcomeTtlHit,
  TELEMETRY_ATTACH,
  type CacheFactory,
  type Writable,
} from "./utils.ts";
import { handleInvalidationMessage, handleReconnectEvent } from "./invalidation.ts";
import { CacheKeyGuard } from "./key-guard.ts";
import { createScopedCacheView, type ScopedCache } from "./scoped.ts";
import { deserializeValue, isSyncMemoryStore } from "./store-ops.ts";

const closingCache = new AsyncLocalStorage<object>();
const normalizedCacheOptions = Symbol("normalized cache options");

type CacheConstructorArgs<Value> = [Value] extends [JsonData<Value>]
  ? [options?: CacheOptions<Value>]
  : [options: CacheOptions<Value> & { readonly serializer: CacheSerializer<Value> }];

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
  readonly #writer: CacheWriter;

  readonly #reader: CacheReader;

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
  readonly #failures: NormalizedCacheOptions["failures"];
  readonly #singleflight: Singleflight | undefined;
  readonly #guard: CacheKeyGuard;
  readonly #context: CacheStoreContext;
  readonly #telemetry: CacheTelemetry;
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
  constructor(...args: CacheConstructorArgs<Value>);
  /** @internal 供 `Cache.create()` 传入已规范化配置与初始化资源。 */
  constructor(
    options: NormalizedCacheOptions,
    mode: typeof normalizedCacheOptions,
    local: CacheStore | undefined,
    remote: CacheStore | undefined,
    logger: Logger,
  );
  constructor(
    options?: CacheOptions<Value> | NormalizedCacheOptions,
    mode?: typeof normalizedCacheOptions,
    local?: CacheStore | undefined,
    remote?: CacheStore | undefined,
    logger?: Logger,
  ) {
    let normalized: NormalizedCacheOptions;
    let resolvedLocal: CacheStore | undefined;
    let resolvedRemote: CacheStore | undefined;
    let resolvedLogger: Logger;
    if (mode === normalizedCacheOptions && logger !== undefined) {
      normalized = options as NormalizedCacheOptions;
      resolvedLocal = local;
      resolvedRemote = remote;
      resolvedLogger = logger;
    } else {
      const rawOptions = (options === undefined ? {} : options) as CacheOptions<Value>;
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
          sweepInterval: normalized.localSweepInterval,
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
    this.#failures = normalized.failures;
    this.#singleflight = normalized.singleflightEnabled ? new Singleflight() : undefined;
    this.#guard = new CacheKeyGuard(
      this.#singleflight,
      this.#remote !== undefined || this.#notifier !== undefined || !isSyncMemoryStore(this.#local),
    );
    this.#telemetry = new CacheTelemetry(normalized.observers);
    this.#logger = resolvedLogger;
    this.#context = {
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
      assertOpen: () => this.#assertOpen(),
      physicalKey: (key) => this.#physicalKey(key),
      resolveTtl: (options) => this.#resolveTtl(options),
      readError: (operation, store, cause) => this.#onReadError(operation, store, cause),
      serializer: this.#serializer,
      remote: this.#remote,
      localBackfillTtl: normalized.localBackfillTtl,
    };
    this.#reader = new CacheReader(this.#context);
    this.#writer = new CacheWriter(this.#context);
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `CacheObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: CacheObserver): void {
    this.#telemetry.attach(observer);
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
        sweepInterval: normalized.localSweepInterval,
      });
    }

    const cache = new Cache(
      normalized,
      normalizedCacheOptions,
      local,
      normalized.remoteStore,
      logger,
    );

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
    if (!this.#telemetry.enabled) return this.#reader.getValue<T>(key);
    return this.#telemetry.run("get", () => this.#reader.getValue<T>(key), outcomeDefined);
  }

  /**
   * 批量读取多个逻辑 Key，返回仅包含命中项的 `Map<string, T>`（保持输入顺序，自动去重）。
   */
  mget<T = unknown>(keys: readonly string[]): Promise<Map<string, T>> {
    if (!this.#telemetry.enabled) return this.#reader.mgetValue<T>(keys);
    return this.#telemetry.run("mget", () => this.#reader.mgetValue<T>(keys), outcomeMapHit);
  }

  /** 写入单个逻辑 Key；拒绝顶层 `undefined`，`null` 等其他值均可正常缓存。 */
  set<T>(key: string, value: Writable<Value, T>, options?: CacheSetOptions): Promise<void> {
    if (!this.#telemetry.enabled) return this.#writer.setValue(key, value, options);
    return this.#telemetry.run("set", () => this.#writer.setValue(key, value, options));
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
    if (!this.#telemetry.enabled) return this.#writer.msetValue(entries, options);
    return this.#telemetry.run("mset", () => this.#writer.msetValue(entries, options));
  }

  /** 删除单个逻辑 Key；返回权威层在删除前是否存在该 Key。 */
  del(key: string): Promise<boolean> {
    if (!this.#telemetry.enabled) return this.#writer.delValue(key);
    return this.#telemetry.run("del", () => this.#writer.delValue(key), outcomeBooleanSuccess);
  }

  /** 批量删除多个逻辑 Key，返回权威层实际删除的条目数（自动去重）。 */
  mdel(keys: readonly string[]): Promise<number> {
    if (!this.#telemetry.enabled) return this.#writer.mdelValue(keys);
    return this.#telemetry.run("mdel", () => this.#writer.mdelValue(keys), outcomeCountSuccess);
  }

  /** 判断逻辑 Key 是否存在（优先查 L1，未命中再查 L2）。 */
  has(key: string): Promise<boolean> {
    if (!this.#telemetry.enabled) return this.#reader.hasValue(key);
    return this.#telemetry.run("has", () => this.#reader.hasValue(key), outcomeBooleanHit);
  }

  /** 查询逻辑 Key 的剩余 TTL（毫秒）：`> 0` 剩余时间，`0` 不存在/已过期，`-1` 永不过期；多级模式以 L2 为权威。 */
  getTtl(key: string): Promise<number> {
    if (!this.#telemetry.enabled) return this.#reader.getTtlValue(key);
    return this.#telemetry.run("getTtl", () => this.#reader.getTtlValue(key), outcomeTtlHit);
  }

  /** 返回当前 namespace 下所有逻辑 Key；顺序不保证。 */
  getKeys(): Promise<string[]> {
    return this.getKeysByPattern("*");
  }

  /** 按 Glob pattern 返回当前 namespace 的逻辑 Key；多级模式以 L2 为权威，不会混入仅存于 L1 的陈旧 Key。 */
  getKeysByPattern(pattern: string): Promise<string[]> {
    if (!this.#telemetry.enabled) return this.#writer.getKeysByPatternValue(pattern);
    return this.#telemetry.run("keys", () => this.#writer.getKeysByPatternValue(pattern));
  }

  /** 按 Glob pattern 删除当前 namespace 下匹配的 Key，并返回权威层删除数量。 */
  delByPattern(pattern: string): Promise<number> {
    if (!this.#telemetry.enabled) return this.#writer.delByPatternValue(pattern);
    return this.#telemetry.run(
      "delByPattern",
      () => this.#writer.delByPatternValue(pattern),
      outcomeCountSuccess,
    );
  }

  /** 清空当前 namespace 下的缓存。 */
  clear(): Promise<void> {
    if (!this.#telemetry.enabled) return this.#writer.clearValue();
    return this.#telemetry.run("clear", () => this.#writer.clearValue());
  }

  /** 返回绑定子前缀的轻量缓存视图。 */
  scope(prefix: string): ScopedCache<Value> {
    this.#assertOpen();
    const clean = assertScopePrefix(prefix);
    return createScopedCacheView(this, clean);
  }

  /** 读穿缓存辅助方法：命中直接返回，未命中时执行 `factory()` 回源并按代际安全写回。 */
  async getOrSet<T>(
    key: string,
    factory: CacheFactory<Value, T>,
    options?: CacheSetOptions,
  ): Promise<T> {
    const hasObservers = this.#telemetry.enabled;
    const startedAt = hasObservers ? performance.now() : 0;
    let target: string;
    try {
      this.#assertOpen();
      target = this.#physicalKey(key);
      this.#resolveTtl(options);
      if (!isFunc(factory)) {
        throw new CacheConfigurationError("Cache getOrSet factory must be a function.");
      }
    } catch (error) {
      if (hasObservers) this.#telemetry.report("get", "error", startedAt, error);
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
            if (hasObservers) this.#telemetry.report("get", "hit", startedAt);
            return value;
          }
        }
        localChecked = !this.#closed && this.#guard.isCleanFor(target, preCheckSeq);
      } catch (error) {
        if (hasObservers) this.#telemetry.report("get", "error", startedAt, error);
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
            if (this.#remote) cached = await this.#reader.getRemoteValue<T>(target);
          } else {
            cached = await this.#reader.getValue<T>(key);
          }

          if (cached === undefined && !this.#closed && !this.#guard.isFresh(token)) {
            this.#guard.release(token);
            token = this.#guard.capture(target);
            cached = await this.#reader.getValue<T>(key);
          }
        } catch (error) {
          hasGetError = true;
          getError = error;
        }
        if (hasObservers) {
          if (hasGetError) this.#telemetry.report("get", "error", startedAt, getError);
          else this.#telemetry.report("get", cached === undefined ? "miss" : "hit", startedAt);
        }
        if (hasGetError) throw getError;
        if (cached !== undefined) return cached;

        const value = await factory();
        // 计算期间如果发生变更或实例关闭，旧结果不得覆盖新值。
        if (value !== undefined && !this.#closed && this.#guard.isFresh(token)) {
          await this.#telemetry.run("set", () => this.#writer.setValue(key, value, options, token));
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
    if (closingCache.getStore() === this) return Promise.resolve();
    const closing =
      this.#closing ??
      (this.#telemetry.enabled
        ? this.#telemetry.run("close", () => this.#closeValue())
        : this.#closeValue());
    if (this.#guard.isInResourceCallback()) {
      // The drain is waiting for the current callback to return.
      void closing.catch(() => undefined);
      return Promise.resolve();
    }
    return closing;
  }

  #closeValue(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#guard.bumpNamespaceForClose();
    this.#closing = Promise.resolve().then(() =>
      closingCache.run(this, async () => {
        await this.#guard.drainMutations();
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
        if (this.#ownsLocal && isFunc(this.#local?.close)) {
          try {
            await this.#local.close();
          } catch (cause) {
            errors.push(cause);
          }
        }
        if (
          this.#ownsRemote &&
          isFunc(this.#remote?.close) &&
          !(this.#ownsLocal && this.#remote === this.#local)
        ) {
          try {
            await this.#remote.close();
          } catch (cause) {
            errors.push(cause);
          }
        }
        if (this.#ownsNotifier && isFunc(this.#notifier?.close)) {
          try {
            await this.#notifier.close();
          } catch (cause) {
            errors.push(cause);
          }
        }
        if (errors.length > 0)
          throw new AggregateError(errors, "Errors while closing cache resources.");
      }),
    );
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
        handleInvalidationMessage(this.#context, message),
      );
      if (!isFunc(unsubscribe)) {
        throw new TypeError("Cache notifier subscribe() must return an unsubscribe function.");
      }
      this.#unsubscribeNotifier = unsubscribe;
    } catch (cause) {
      throw new CacheNotifierError("subscribe", { cause });
    }

    if (this.#notifier.onReconnect) {
      try {
        const unsubscribeReconnect = this.#notifier.onReconnect(() =>
          handleReconnectEvent(this.#context),
        );
        if (!isFunc(unsubscribeReconnect)) {
          throw new TypeError("Cache notifier onReconnect() must return an unsubscribe function.");
        }
        this.#unsubscribeReconnect = unsubscribeReconnect;
      } catch (cause) {
        throw new CacheNotifierError("reconnect", { cause });
      }
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new CacheError("Cache is closed.");
  }

  #physicalKey(key: string): string {
    assertCacheKey(key, this.#maxKeyLength);
    return physicalKey(this.#namespace, key);
  }

  #resolveTtl(options: CacheSetOptions | undefined): number {
    return options?.ttl === undefined ? this.#defaultTtl : assertCacheTtl(options.ttl, "ttl");
  }

  #queueLocal<T>(operation: () => Promise<T>): Promise<T> {
    if (isSyncMemoryStore(this.#local)) {
      try {
        return operation();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const result = this.#localTail.then(() => this.#guard.runResourceCallback(operation));
    this.#localTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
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
}

Object.defineProperty(Cache.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "cache",
  enumerable: false,
});

/** 手动创建 `Cache` 实例的工厂函数；`CacheModule` 内部也通过此入口创建。 */
export const createCache: typeof Cache.create = Cache.create;
