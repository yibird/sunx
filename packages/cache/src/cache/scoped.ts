import type { CacheSetOptions, JsonValue } from "../contracts.ts";
import { CacheConfigurationError, CacheKeyError } from "../errors.ts";
import { assertScopePrefix, type CacheFactory, type Writable } from "./utils.ts";
import { isArray, isMap, isString } from "@sunxjs/core/internal";

/** 绑定前缀的轻量缓存视图；共享父级 `Cache` 的分层存储、Singleflight 与观测器，`clear()` 仅清理当前前缀。 */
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

/** 构造绑定子前缀的 `ScopedCache` 视图（不拥有底层连接生命周期）。 */
export function createScopedCacheView<Value>(
  root: ScopedCache<Value>,
  scopePrefix: string,
): ScopedCache<Value> {
  const withPrefix = `${scopePrefix}:`;
  const qualifyKey = (key: string): string => {
    if (!isString(key) || key.length === 0) {
      throw new CacheKeyError("Cache key must be a non-empty string.");
    }
    return `${withPrefix}${key}`;
  };
  const qualifyPattern = (pattern: string): string => {
    if (!isString(pattern) || pattern.length === 0) {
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
      if (!isArray(keys)) {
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
      if (isMap(entries)) {
        const mapped = new Map<string, Writable<Value, T>>();
        for (const [k, v] of entries) mapped.set(qualifyKey(k), v);
        return root.mset<T>(mapped, options);
      }
      if (!isArray(entries)) {
        throw new CacheConfigurationError(
          "Cache mset entries must be a Map or an array of [key, value] pairs.",
        );
      }
      const mapped = entries.map((entry) => {
        if (!isArray(entry) || entry.length < 2) {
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
      if (!isArray(keys)) {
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
