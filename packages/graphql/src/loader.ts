export type LoaderBatchResult<K, V> =
  readonly (V | Error | null | undefined)[] | ReadonlyMap<K, V | Error | null | undefined>;

export type LoaderBatchFn<K, V, Ctx = any> = (
  keys: readonly K[],
  context: Ctx,
) => Promise<LoaderBatchResult<K, V>> | LoaderBatchResult<K, V>;

export interface LoaderOptions<K> {
  /** 单次批处理最大键数量；超出时自动拆分为多批。 */
  readonly maxBatchSize?: number;
  /** 是否在当前请求内缓存已解析结果，默认 `true`。 */
  readonly cache?: boolean;
  /** 非原始类型键的自定义缓存键函数。 */
  readonly cacheKey?: (key: K) => unknown;
}

export interface LoaderDefinition<K, V, Ctx = any> {
  readonly batchFn: LoaderBatchFn<K, V, Ctx>;
  readonly options: LoaderOptions<K>;
}

/**
 * 声明一个可在服务单例上复用的 Loader 定义；实际缓存与批处理按请求隔离（`context.loader(def)`）。
 */
export function defineLoader<K, V, Ctx = any>(
  batchFn: LoaderBatchFn<K, V, Ctx>,
  options: LoaderOptions<K> = {},
): LoaderDefinition<K, V, Ctx> {
  if (typeof batchFn !== "function") {
    throw new TypeError("defineLoader() requires a batch function.");
  }
  if (
    options.maxBatchSize !== undefined &&
    (!Number.isInteger(options.maxBatchSize) || options.maxBatchSize <= 0)
  ) {
    throw new RangeError("Loader maxBatchSize must be a positive integer.");
  }
  return Object.freeze({ batchFn, options: Object.freeze({ ...options }) });
}

interface PendingEntry<K, V> {
  readonly key: K;
  readonly cacheKey: unknown;
  readonly resolve: (value: V) => void;
  readonly reject: (err: unknown) => void;
}

/**
 * 轻量高性能请求级 DataLoader：
 * - 同一微任务事件循环内收集所有 `load()` 并单次派发批量函数；
 * - 失败键自动从缓存移除，允许后续重试；
 * - 支持返回数组（顺序对齐）或 `Map`；数组长度不匹配时整批失败；
 * - 支持 `maxBatchSize` 分片、`cacheKey` 自定义键、`prime()` 与 `clear()`。
 */
export class Loader<K, V, Ctx = any> {
  readonly #def: LoaderDefinition<K, V, Ctx>;
  readonly #context: Ctx;
  readonly #cacheEnabled: boolean;
  readonly #cacheKeyFn: (key: K) => unknown;
  readonly #cache = new Map<unknown, Promise<V>>();
  #queue: PendingEntry<K, V>[] = [];
  #scheduled = false;

  constructor(def: LoaderDefinition<K, V, Ctx>, context: Ctx) {
    this.#def = def;
    this.#context = context;
    this.#cacheEnabled = def.options.cache !== false;
    this.#cacheKeyFn = def.options.cacheKey ?? ((k: K) => k);
  }

  /** 按键加载单个值（同请求自动批处理与记忆化）。 */
  load(key: K): Promise<V> {
    const ck = this.#cacheKeyFn(key);
    if (this.#cacheEnabled) {
      const hit = this.#cache.get(ck);
      if (hit) return hit;
    }

    const promise = new Promise<V>((resolve, reject) => {
      this.#queue.push({ key, cacheKey: ck, resolve, reject });
      if (!this.#scheduled) {
        this.#scheduled = true;
        queueMicrotask(() => {
          this.#dispatch();
        });
      }
    });

    if (this.#cacheEnabled) {
      this.#cache.set(ck, promise);
      // 失败键不留在缓存中，允许后续重试
      void promise.catch(() => {
        if (this.#cache.get(ck) === promise) {
          this.#cache.delete(ck);
        }
      });
    }

    return promise;
  }

  /** 批量加载多个键；单个键失败时在结果对应位置返回 `Error`。 */
  loadMany(keys: readonly K[]): Promise<Array<V | Error>> {
    return Promise.all(
      keys.map((key) =>
        this.load(key).catch((error) =>
          error instanceof Error ? error : new Error(String(error)),
        ),
      ),
    );
  }

  /** 向当前请求缓存预热已知值（键已存在时无副作用）。 */
  prime(key: K, value: V | Error): this {
    if (!this.#cacheEnabled) return this;
    const ck = this.#cacheKeyFn(key);
    if (this.#cache.has(ck)) return this;
    const promise = value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    if (value instanceof Error) {
      void promise.catch(() => {});
    }
    this.#cache.set(ck, promise);
    return this;
  }

  /** 清除指定键或全部缓存。 */
  clear(key?: K): this {
    if (arguments.length === 0) {
      this.#cache.clear();
    } else {
      this.#cache.delete(this.#cacheKeyFn(key as K));
    }
    return this;
  }

  #dispatch(): void {
    this.#scheduled = false;
    const batch = this.#queue;
    this.#queue = [];
    if (batch.length === 0) return;

    const maxBatchSize = this.#def.options.maxBatchSize;
    if (maxBatchSize && batch.length > maxBatchSize) {
      for (let i = 0; i < batch.length; i += maxBatchSize) {
        this.#runChunk(batch.slice(i, i + maxBatchSize));
      }
      return;
    }
    this.#runChunk(batch);
  }

  #runChunk(chunk: PendingEntry<K, V>[]): void {
    const keys = chunk.map((entry) => entry.key);
    Promise.resolve()
      .then(() => this.#def.batchFn(keys, this.#context))
      .then(
        (results) => {
          if (results instanceof Map) {
            for (const entry of chunk) {
              const value = results.get(entry.key);
              if (value instanceof Error) {
                entry.reject(value);
              } else {
                entry.resolve(value as V);
              }
            }
            return;
          }

          if (!Array.isArray(results) || results.length !== chunk.length) {
            const err = new TypeError(
              `Loader batch function must return an array of length ${chunk.length} or a Map (received ${Array.isArray(results) ? `array of length ${results.length}` : typeof results}).`,
            );
            for (const entry of chunk) {
              entry.reject(err);
            }
            return;
          }

          for (let i = 0; i < chunk.length; i++) {
            const value = results[i];
            if (value instanceof Error) {
              chunk[i]!.reject(value);
            } else {
              chunk[i]!.resolve(value as V);
            }
          }
        },
        (error) => {
          for (const entry of chunk) {
            entry.reject(error);
          }
        },
      );
  }
}
