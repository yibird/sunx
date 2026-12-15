# 自定义缓存实践

在实际业务中，一个中大型服务往往不会只用一套“全局默认缓存”打天下：

- **多套独立缓存实例**：比如商品详情需要 **L1 + L2 多级缓存（TTL 5 分钟）**，用户会话需要 **纯 L2 远端缓存（TTL 7 天，绝不落本地内存）**，而全局功能开关需要 **纯 L1 极速本地缓存（零网络开销）**。
- **替换默认内存存储**：用磁盘持久化存储（例如 Bun 原生 `bun:sqlite`）替代 `MemoryStore`，实现进程重启不丢失热数据的自定义本地缓存。
- **封装领域强类型缓存**：把零散的字符串 Key 拼接、空值防穿透、Schema 校验或按标签（Tag）批量失效，收口到可注入的自定义业务缓存类中。

本节通过 **4 个可直接运行的完整 Demo**，演示如何在 `@sunxjs/cache` 与 `@sunxjs/core` 之上优雅构建各类自定义缓存。

:::tip 需要对接 Redis、Pub/Sub 或自定义压缩序列化器？

如果你希望实现底层远端 `CacheStore`（如 `Bun.RedisClient`）、跨节点失效广播 `CacheNotifier`、自定义 `CacheSerializer` 或运行官方契约测试套件，请继续阅读下一章 [自定义驱动与契约测试](./custom-extensions)。

:::

---

## 1. 自定义多实例缓存（多 Token + 独立策略）

`CacheModule.forRoot()` 默认向容器注册单个全局 `Cache` 类 Token。当你需要在同一个应用中维护**多套不同拓扑、不同 `namespace` 或不同 TTL 策略的缓存**时，推荐直接使用 `@sunxjs/core` 的 `createToken<Cache>()` 配合 `createCache()` 封装一个共享缓存基础设施模块。

因为 `Cache` 实例本身实现了 `onApplicationShutdown()`、`onModuleDestroy()` 与 `dispose()`，通过 `useFactory` 注册到 Core 容器后，**所有自定义缓存实例都会在 `app.close()` 或启动失败回滚时自动优雅关闭**，无需手动管理生命周期。

### 完整示例：三套独立缓存并存的 `CacheInfraModule`

```ts
import {
  createApp,
  createToken,
  defineModule,
  Injectable,
  LOGGER,
  type Logger,
} from "@sunxjs/core";
import { Cache, createCache, MemoryStore, type CacheStore } from "@sunxjs/cache";

// 1. 定义业务语义清晰的类型化 Token
export const PRODUCT_CACHE = createToken<Cache>("cache:product");
export const SESSION_CACHE = createToken<Cache>("cache:session");
export const CONFIG_CACHE = createToken<Cache>("cache:config");

// 模拟集群共享的 L2 远端 Store（生产环境替换为 RedisCacheStore）
export const SHARED_REMOTE_STORE = createToken<CacheStore>("cache:shared-remote-store");

// 2. 集中装配多套不同拓扑的自定义缓存模块
export const CacheInfraModule = defineModule({
  name: "CacheInfraModule",
  providers: [
    // 共享底层 L2 连接：集中管理，由模块统一在停机时释放
    {
      provide: SHARED_REMOTE_STORE,
      useFactory: () => new MemoryStore({ maxEntries: 100_000 }),
    },

    // ① 商品详情缓存：L1 + L2 多级缓存（高并发读多写少）
    {
      provide: PRODUCT_CACHE,
      inject: [SHARED_REMOTE_STORE, LOGGER],
      useFactory: (remoteStore: CacheStore, logger: Logger) =>
        createCache({
          namespace: "product",
          defaultTtl: 5 * 60_000, // L2 默认 5 分钟
          local: {
            maxEntries: 5_000,
            defaultTtl: 30_000, // L1 本地副本上限 30 秒
          },
          remote: {
            store: remoteStore,
            ownsStore: false, // 共享 L2，绝不由单个 Cache 实例越权关闭
          },
          logger,
        }),
    },

    // ② 用户会话缓存：纯 L2 远端模式（禁用本地 L1，登出后立即可见）
    {
      provide: SESSION_CACHE,
      inject: [SHARED_REMOTE_STORE, LOGGER],
      useFactory: (remoteStore: CacheStore, logger: Logger) =>
        createCache({
          namespace: "session",
          defaultTtl: 7 * 24 * 3_600_000, // 7 天
          local: { enabled: false },
          remote: {
            store: remoteStore,
            ownsStore: false,
          },
          logger,
        }),
    },

    // ③ 本地配置开关缓存：纯 L1 进程内高速缓存（零网络 RTT）
    {
      provide: CONFIG_CACHE,
      inject: [LOGGER],
      useFactory: (logger: Logger) =>
        createCache({
          namespace: "config",
          defaultTtl: 15_000,
          local: { maxEntries: 500, sweepIntervalMs: 30_000 },
          logger,
        }),
    },
  ],
  exports: [PRODUCT_CACHE, SESSION_CACHE, CONFIG_CACHE],
});

// 3. 业务服务按需精准注入对应的自定义缓存
@Injectable(PRODUCT_CACHE, SESSION_CACHE, CONFIG_CACHE)
class CheckoutService {
  constructor(
    private readonly productCache: Cache,
    private readonly sessionCache: Cache,
    private readonly configCache: Cache,
  ) {}

  async canCheckout(sessionId: string, sku: string) {
    const [session, product, maintenanceMode] = await Promise.all([
      this.sessionCache.get<{ userId: string }>(sessionId),
      this.productCache.getOrSet(sku, async () => ({ sku, price: 9900 })),
      this.configCache.getOrSet("maintenance", () => false),
    ]);
    return {
      allowed: Boolean(session) && !maintenanceMode,
      userId: session?.userId,
      price: product.price,
    };
  }
}

const CheckoutModule = defineModule({
  name: "CheckoutModule",
  imports: [CacheInfraModule],
  providers: [CheckoutService],
  exports: [CheckoutService],
});

const app = createApp(
  defineModule({
    name: "Root",
    imports: [CacheInfraModule, CheckoutModule],
  }),
);

await app.init();
await app.start();

// 同一 Key 在不同 namespace 下彻底隔离，互不干扰
await app.get(SESSION_CACHE).set("sess-1", { userId: "u-42" });
console.log(await app.get(CheckoutService).canCheckout("sess-1", "sku-pro"));
// => { allowed: true, userId: "u-42", price: 9900 }

await app.close(); // 自动依次关闭 3 个自定义 Cache 实例与共享 Store
```

:::info 所有权与命名空间最佳实践

- 多个自定义 `Cache` 共享同一个远端 `CacheStore`（如单个 `RedisClient`）时，**必须**为每个实例设置不同的 `namespace`，且务必保持 `remote.ownsStore: false`（默认值），由最外层资源持有者统一关闭连接。
- 这样即使对 `PRODUCT_CACHE` 调用 `clear()`，也只会清理 `product:*`，**绝不会误伤 `session:*`**。

:::

---

## 2. 自定义本地持久化缓存（`SqliteCacheStore`）

默认本地 L1 使用纯内存 `MemoryStore`，进程重启后缓存会清空。借助 Bun 原生内置的 `bun:sqlite`，你可以用不到 100 行代码实现一个**零第三方依赖、重启不丢、支持 TTL 与 Glob 批量失效**的 `SqliteCacheStore`：

- 作为**单机持久化缓存**：直接传给 `local: { store: sqliteStore, ownsStore: true }`。
- 作为**自定义本地 L1**：配合远端 Redis 组成 `SQLite L1 + Redis L2` 两级缓存，适合大容量冷启动代价高的数据（如 AI 推理结果、本地编译产物缓存）。

### 完整示例：基于 `bun:sqlite` 的 `SqliteCacheStore`

```ts
import { Database } from "bun:sqlite";
import {
  createCache,
  type CacheStore,
  type CacheStoreSetEntry,
  type CacheStoreSetOptions,
  type CacheStoreValueWithTtl,
} from "@sunxjs/cache";

/** 将 Sunx Glob（* 与 ?）线性转换为精确正则表达式（无需依赖 SQL LIKE 转义细节） */
function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (const ch of pattern) {
    if (ch === "*") out += "[\\s\\S]*";
    else if (ch === "?") out += "[\\s\\S]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`, "u");
}

export class SqliteCacheStore implements CacheStore {
  readonly #db: Database;
  #closed = false;

  constructor(filename = ":memory:") {
    this.#db = new Database(filename, { create: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run(`
      CREATE TABLE IF NOT EXISTS sunx_cache (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.#db.run("CREATE INDEX IF NOT EXISTS idx_sunx_cache_exp ON sunx_cache(expires_at)");
  }

  #readLiveRow(key: string): { value: string; expires_at: number } | undefined {
    const row = this.#db
      .query<{ value: string; expires_at: number }, [string]>(
        "SELECT value, expires_at FROM sunx_cache WHERE key = ?",
      )
      .get(key);
    if (!row) return undefined;
    if (row.expires_at > 0 && row.expires_at <= Date.now()) {
      this.#db.run("DELETE FROM sunx_cache WHERE key = ?", [key]);
      return undefined;
    }
    return row;
  }

  async get(key: string): Promise<string | undefined> {
    return this.#readLiveRow(key)?.value;
  }

  async getWithTtl(key: string): Promise<CacheStoreValueWithTtl | undefined> {
    const row = this.#readLiveRow(key);
    if (!row) return undefined;
    if (row.expires_at === 0) return { value: row.value, ttl: -1 };
    const remaining = row.expires_at - Date.now();
    return remaining > 0 ? { value: row.value, ttl: remaining } : undefined;
  }

  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> {
    const ttl = options?.ttl ?? 0;
    const expiresAt = ttl > 0 ? Date.now() + Math.ceil(ttl) : 0;
    this.#db.run(
      "INSERT OR REPLACE INTO sunx_cache (key, value, expires_at) VALUES (?, ?, ?)",
      [key, value, expiresAt],
    );
  }

  async mset(entries: readonly CacheStoreSetEntry[]): Promise<void> {
    const now = Date.now();
    const stmt = this.#db.prepare(
      "INSERT OR REPLACE INTO sunx_cache (key, value, expires_at) VALUES (?, ?, ?)",
    );
    const tx = this.#db.transaction((items: readonly CacheStoreSetEntry[]) => {
      for (const entry of items) {
        const ttl = entry.ttl ?? 0;
        stmt.run(entry.key, entry.value, ttl > 0 ? now + Math.ceil(ttl) : 0);
      }
    });
    tx(entries);
  }

  async del(key: string): Promise<boolean> {
    const live = this.#readLiveRow(key);
    if (!live) return false;
    this.#db.run("DELETE FROM sunx_cache WHERE key = ?", [key]);
    return true;
  }

  async has(key: string): Promise<boolean> {
    return this.#readLiveRow(key) !== undefined;
  }

  async getTtl(key: string): Promise<number> {
    const row = this.#readLiveRow(key);
    if (!row) return 0;
    if (row.expires_at === 0) return -1;
    return Math.max(0, row.expires_at - Date.now());
  }

  async keys(pattern: string): Promise<string[]> {
    const now = Date.now();
    this.#db.run("DELETE FROM sunx_cache WHERE expires_at > 0 AND expires_at <= ?", [now]);
    const re = globToRegExp(pattern);
    const rows = this.#db.query<{ key: string }, []>("SELECT key FROM sunx_cache").all();
    return rows.map((r) => r.key).filter((k) => re.test(k));
  }

  async delByPattern(pattern: string): Promise<number> {
    const matched = await this.keys(pattern);
    if (matched.length === 0) return 0;
    const delStmt = this.#db.prepare("DELETE FROM sunx_cache WHERE key = ?");
    const tx = this.#db.transaction((ks: readonly string[]) => {
      for (const k of ks) delStmt.run(k);
    });
    tx(matched);
    return matched.length;
  }

  async clear(): Promise<void> {
    this.#db.run("DELETE FROM sunx_cache");
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}

// 直接作为自定义本地缓存接入（重启后 ./data/local-cache.sqlite 中的未过期记录仍可命中）
await using cache = await createCache({
  namespace: "catalog",
  defaultTtl: 10 * 60_000,
  local: {
    store: new SqliteCacheStore("./data/local-cache.sqlite"),
    ownsStore: true, // 由 Cache.close() 自动关闭 SQLite 句柄
  },
});

await cache.set("sku:1001", { title: "Sunx T-Shirt", price: 12900 });
console.log(await cache.get("sku:1001"));
```

:::tip 用官方契约测试一键验证你的自定义存储

把 `new SqliteCacheStore(":memory:")` 传给 `@sunxjs/cache/testing` 的 `verifyCacheStoreContract(store, { close: true })`，即可自动验证读写、TTL 过期、`-1`/`0` 语义、Glob 批量删、`keys()` 与幂等关闭是否 100% 合规。

:::

---

## 3. 自定义强类型业务缓存封装（防穿透 + 统一 Key 规则）

在业务代码里到处手写 ``cache.get<User>(`user:${id}`)`` 容易出现三类线上问题：

1. **Key 拼写漂移**：一处写 `user:1`，删缓存时却写成 `users:1`，导致脏数据一直滞留。
2. **缓存穿透（Cache Penetration）**：恶意请求大量不存在的 ID，`factory()` 返回 `undefined`（`@sunxjs/cache` 默认不缓存 `undefined`），每次请求都直接打穿到数据库。
3. **缺少统一类型约束**：读与写的泛型 `T` 全靠人工对齐。

通过在 `Cache` 之上封装一个轻量的**自定义强类型领域缓存基类**，即可一次性解决上述全部痛点：

### 完整示例：`TypedCache<T>`（带短 TTL 空值防穿透）

```ts
import { Cache } from "@sunxjs/cache";

const NEGATIVE_SENTINEL = { __sunxNullCache: true } as const;
type CachedBox<T> = T | typeof NEGATIVE_SENTINEL;

function isNegativeSentinel(value: unknown): value is typeof NEGATIVE_SENTINEL {
  return (
    typeof value === "object" &&
    value !== null &&
    "__sunxNullCache" in value &&
    (value as { __sunxNullCache?: unknown }).__sunxNullCache === true
  );
}

export interface TypedCacheOptions {
  /** 业务键前缀（如 "user"），自动拼接为 "user:<id>" */
  readonly prefix: string;
  /** 命中有效数据时的默认 TTL（毫秒） */
  readonly ttlMs: number;
  /** 不存在的数据的空值哨兵缓存 TTL（毫秒），默认 10 秒，设为 0 关闭空值缓存 */
  readonly negativeTtlMs?: number;
}

/**
 * 强类型领域缓存封装：统一 Key 前缀、类型安全与空值防穿透。
 */
export class TypedCache<T> {
  readonly #cache: Cache;
  readonly #prefix: string;
  readonly #ttlMs: number;
  readonly #negativeTtlMs: number;

  constructor(cache: Cache, options: TypedCacheOptions) {
    this.#cache = cache;
    this.#prefix = options.prefix;
    this.#ttlMs = options.ttlMs;
    this.#negativeTtlMs = options.negativeTtlMs ?? 10_000;
  }

  #key(id: string): string {
    return `${this.#prefix}:${id}`;
  }

  async getOrLoad(id: string, loader: (id: string) => Promise<T | undefined>): Promise<T | undefined> {
    const physicalKey = this.#key(id);

    // 1. 先查缓存（复用底层 Singleflight 与多级一致性）
    const cached = await this.#cache.get<CachedBox<T>>(physicalKey);
    if (cached !== undefined) {
      return isNegativeSentinel(cached) ? undefined : cached;
    }

    // 2. 利用 getOrSet 合并同 Key 并发回源；不存在时写入短 TTL 空值哨兵挡住穿透流量
    let loadedMissing = false;
    const result = await this.#cache.getOrSet<CachedBox<T> | undefined>(
      physicalKey,
      async () => {
        const entity = await loader(id);
        if (entity === undefined) {
          loadedMissing = true;
          return this.#negativeTtlMs > 0 ? NEGATIVE_SENTINEL : undefined;
        }
        return entity;
      },
      { ttl: this.#ttlMs },
    );

    // 若写入了空值哨兵且希望比正常值更短过期，立刻缩紧其 TTL
    if (loadedMissing && this.#negativeTtlMs > 0 && this.#negativeTtlMs < this.#ttlMs) {
      await this.#cache.set(physicalKey, NEGATIVE_SENTINEL, { ttl: this.#negativeTtlMs });
    }

    if (result === undefined || isNegativeSentinel(result)) return undefined;
    return result;
  }

  async set(id: string, value: T, ttlMs = this.#ttlMs): Promise<void> {
    await this.#cache.set(this.#key(id), value, { ttl: ttlMs });
  }

  async invalidate(id: string): Promise<boolean> {
    return await this.#cache.del(this.#key(id));
  }

  async invalidateAll(): Promise<number> {
    return await this.#cache.delByPattern(`${this.#prefix}:*`);
  }
}
```

接入业务模块时，可直接把领域缓存类注册为普通 Provider：

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import { Cache, CacheModule } from "@sunxjs/cache";

interface UserProfile {
  readonly id: string;
  readonly nickname: string;
}

@Injectable(Cache)
export class UserProfileCache extends TypedCache<UserProfile> {
  constructor(cache: Cache) {
    super(cache, {
      prefix: "user-profile",
      ttlMs: 5 * 60_000,
      negativeTtlMs: 10_000, // 不存在的用户缓存 10 秒空值哨兵，挡住刷库穿透
    });
  }
}

const cacheModule = CacheModule.forRoot({ namespace: "app" });

export const UsersCacheModule = defineModule({
  name: "UsersCacheModule",
  imports: [cacheModule],
  providers: [UserProfileCache],
  exports: [UserProfileCache],
});
```

---

## 4. 自定义标签失效缓存（`TaggedCache`）

当同一份数据既按商品 ID 缓存，又希望在**类目改价**或**商家下架**时把关联的几十个不同前缀 Key 一键失效时，简单的 `delByPattern("product:*")` 粒度过粗。你可以在 `Cache` 之上组合一个轻量的 **版本代际标签缓存（Tag Generation Pattern）**：

- 每个标签维护一个单调版本号（如 `tag:v:category:books -> 3`）；
- 读取或写入时，将关联标签的当前版本号拼入物理 Key；
- 失效某个标签只需**自增该标签版本号**（`O(1)` 复杂度，无需扫描全库 Key），所有关联旧缓存立刻逻辑失效并随 TTL 自然回收！

### 完整示例：`TaggedCache`

```ts
import { Cache, createCache } from "@sunxjs/cache";

export class TaggedCache {
  readonly #cache: Cache;

  constructor(cache: Cache) {
    this.#cache = cache;
  }

  #tagVersionKey(tag: string): string {
    return `__tag_ver:${tag}`;
  }

  async #buildTaggedKey(key: string, tags: readonly string[]): Promise<string> {
    if (tags.length === 0) return key;
    const sorted = [...new Set(tags)].sort();
    const versionKeys = sorted.map((t) => this.#tagVersionKey(t));
    const versionMap = await this.#cache.mget<number>(versionKeys);
    const stamp = sorted
      .map((tag, i) => `${tag}=${versionMap.get(versionKeys[i]!) ?? 1}`)
      .join(",");
    return `${key}|tags:${stamp}`;
  }

  async getOrSet<T>(
    key: string,
    tags: readonly string[],
    factory: () => T | Promise<T>,
    options?: { ttl?: number },
  ): Promise<T> {
    const taggedKey = await this.#buildTaggedKey(key, tags);
    return await this.#cache.getOrSet(taggedKey, factory, options);
  }

  /** O(1) 精准失效指定标签关联的全部缓存，不扫描、不阻塞 */
  async invalidateTag(tag: string): Promise<number> {
    const verKey = this.#tagVersionKey(tag);
    const current = (await this.#cache.get<number>(verKey)) ?? 1;
    const next = current + 1;
    await this.#cache.set(verKey, next, { ttl: 0 }); // 版本号永不过期（或设大于最长数据 TTL）
    return next;
  }
}

// 运行验证
await using cache = await createCache({ namespace: "mall", defaultTtl: 60_000 });
const tagged = new TaggedCache(cache);

let dbHits = 0;
const loadSku = () =>
  tagged.getOrSet(
    "sku:book-42",
    ["category:books", "merchant:m-9"],
    async () => ({ id: "book-42", version: ++dbHits }),
    { ttl: 60_000 },
  );

console.log(await loadSku()); // { id: "book-42", version: 1 }
console.log(await loadSku()); // { id: "book-42", version: 1 }（命中缓存）

// 商家 m-9 下架或调价：O(1) 失效该商家下所有关联缓存
await tagged.invalidateTag("merchant:m-9");

console.log(await loadSku()); // { id: "book-42", version: 2 }（自动回源拿最新数据）
```

:::warning 使用版本标签模式时的容量规划

由于 `invalidateTag()` 是 O(1) 逻辑失效，旧版本 Key 会留在底层 Store 直到 TTL 到期或被 LRU 淘汰。因此给带标签的条目**务必设置合理的有限 `ttl`**（不要设 `ttl: 0`），避免旧版本 Key 长期占用内存。

:::

---

## 自定义缓存方案选型

| 你的需求 | 推荐方案 | 对应章节 |
|---|---|---|
| 同一应用里区分业务缓存（不同 TTL / 拓扑 / 命名空间） | `createToken<Cache>()` + `createCache()` 多实例模块 | 本页第 1 节 |
| 替换本地 L1 为磁盘持久化（进程重启不丢） | 实现 `CacheStore`（如 `SqliteCacheStore`）并注入 `local.store` | 本页第 2 节 |
| 统一业务 Key 前缀、强类型与防空值穿透 | 组合/继承 `Cache` 封装 `TypedCache<T>` | 本页第 3 节 |
| 按类目/租户/商家等多维标签 O(1) 批量失效 | 基于 `Cache` 封装 `TaggedCache` 版本标签模式 | 本页第 4 节 |
| 接入 Redis / Valkey / Memcached、跨节点广播或压缩编解码 | 实现 `CacheStore` / `CacheNotifier` / `CacheSerializer` 并跑契约测试 | [自定义驱动与契约测试](./custom-extensions) |

## 下一步

- [自定义驱动与契约测试](./custom-extensions) — 学习如何实现生产级 `RedisCacheStore`、`RedisPubSubCacheNotifier`、`CompressedJsonSerializer` 并用 `@sunxjs/cache/testing` 验证合规性。
- [多级一致性与生产配置](./multi-tier) — 深入理解 L1 + L2 写路径防脏写、代际保护与故障降级策略。
