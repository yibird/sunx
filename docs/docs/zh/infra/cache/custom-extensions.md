# 自定义驱动与契约测试

`@sunx/cache` 核心包保持**零第三方运行时依赖**的秘诀在于四个正交、边界清晰的扩展契约：

1. **`CacheStore`** — 存储后端（L1 或 L2，如 Redis、Valkey、SQLite、Memcached）。
2. **`CacheNotifier`** — 跨实例 L1 失效广播器（如 Redis Pub/Sub、NATS、Kafka）。
3. **`CacheSerializer`** — 缓存值编解码器（如压缩 JSON、SuperJSON、MessagePack）。
4. **`CacheObserver`** — 低基数、零业务 Key 泄露的操作观测钩子。

配合 `@sunx/cache/testing` 导出的框架无关契约测试套件，你可以在几分钟内构建并验证任何企业级自定义适配器。

---

## 1. `CacheStore`：自定义存储驱动

无论作为 L1 还是 L2，底层存储均实现同一份 `CacheStore` 接口。`Cache` 核心统一负责 `namespace:` 前缀拼接与值的序列化/反序列化，因此 `CacheStore` 看到的永远是**物理 Key / 物理 Pattern** 与**原始序列化字符串**。

### 必选方法与可选快路径方法

| 方法 | 是否必选 | 说明与缺省降级行为 |
|---|---|---|
| `get(key)` | **必选** | 读取物理 Key 对应的序列化字符串；不存在或已过期返回 `undefined` |
| `set(key, value, options?)` | **必选** | 写入物理 Key 与字符串；`options?.ttl === 0` 或省略表示永不过期 |
| `del(key)` | **必选** | 删除物理 Key；若删除前存在且未过期返回 `true`，否则返回 `false` |
| `has(key)` | **必选** | 判断物理 Key 是否存在且未过期 |
| `getTtl(key)` | **必选** | 返回剩余 TTL（毫秒）：`> 0` 剩余时间、`0` 不存在或已过期、`-1` 永不过期 |
| `delByPattern(pattern)` | **必选** | 按 Glob 风格物理 Pattern（`*` 与 `?`）删除匹配项，返回实际删除的存活条数 |
| `clear()` | **必选** | 清空当前 Store 内全部条目（配置了 `namespace` 时 `Cache` 会改用 `delByPattern("${namespace}:*")` 而不直接调用此方法） |
| `getWithTtl?(key)` | 可选快路径 | 单次读取 `{ value, ttl }`；多级模式 L2 命中时优先调用，将 `get` + `getTtl` 两次串行 RPC 合并为一次 |
| `mget?(keys)` | 可选快路径 | 批量读取多个物理 Key，返回与输入等长的数组（未命中为 `undefined`）；未实现时 `Cache.mget()` 自动退化为并发调用 `get()` |
| `mset?(entries)` | 可选快路径 | 批量写入 `CacheStoreSetEntry[]`；未实现时 `Cache.mset()` 自动退化为并发调用 `set()` |
| `mdel?(keys)` | 可选快路径 | 批量删除多个物理 Key，返回实际删除的存活条目数；未实现时自动退化为逐条/并发调用 `del()` |
| `keys?(pattern)` | 可选能力 | 枚举匹配物理 Pattern 的存活物理 Key；未实现时调用 `Cache.getKeys()` / `getKeysByPattern()` 会抛出 `CacheConfigurationError`（`SXC3001`） |
| `close?()` | 可选生命周期 | 释放后台定时器或自有连接；仅在显式配置 `ownsStore: true` 时由 `Cache.close()` 调用 |

### 精确 TTL 语义约定

编写自定义 `CacheStore` 时，必须严格遵守读写两端的 TTL 数值语义（`verifyCacheStoreContract()` 会逐条校验）：

| 场景 | 返回值 / 参数值 | 含义 |
|---|---|---|
| **写入**（`set` / `mset`） | `ttl > 0` | 在指定毫秒数后过期 |
| **写入**（`set` / `mset`） | `ttl === 0`（或 `mset` 省略 `ttl`） | **永不过期**（写入时不设过期时间） |
| **读取**（`getTtl`） | `> 0` | 剩余过期时间（毫秒） |
| **读取**（`getTtl`） | `0` | Key **不存在或已过期** |
| **读取**（`getTtl`） | `-1` | Key 存在且**永不过期** |
| **读取**（`getWithTtl`） | `undefined` | Key 不存在或已过期 |
| **读取**（`getWithTtl`） | `{ value, ttl }` | `ttl > 0` 表示剩余毫秒；`-1` 表示永不过期；`0` 表示已过期/跳过 L1 回填 |

:::warning Redis 适配器严禁使用 `KEYS` 命令

实现 `delByPattern()` 与可选 `keys()` 时，**必须**使用增量游标 `SCAN cursor MATCH pattern COUNT 200` 配合异步非阻塞删除 `UNLINK`（分批删除），**绝不能**调用会阻塞 Redis 单线程主循环的 `KEYS` 命令。

:::

### 完整可运行示例：基于原生 `Bun.RedisClient` 的 `RedisCacheStore`

下面的生产级实现基于 Bun 原生 `RedisClient`，同时实现了全部必选方法、所有可选快路径（`getWithTtl`、`mget`、`mset`、`mdel`、`keys`），以及 `ownsClient` 所有权保护：

```ts
import { RedisClient } from "bun";
import type {
  CacheStore,
  CacheStoreSetEntry,
  CacheStoreSetOptions,
  CacheStoreValueWithTtl,
} from "@sunx/cache";

export interface RedisCacheStoreOptions {
  /** 外部传入的 Bun.RedisClient 实例 */
  readonly client: RedisClient;
  /** 是否在 store.close() 时关闭底层 RedisClient；共享客户端默认 false */
  readonly ownsClient?: boolean;
  /** SCAN 每轮扫描建议条数，默认 200 */
  readonly scanCount?: number;
}

export class RedisCacheStore implements CacheStore {
  readonly #client: RedisClient;
  readonly #ownsClient: boolean;
  readonly #scanCount: string;
  #closed = false;

  constructor(options: RedisCacheStoreOptions) {
    this.#client = options.client;
    this.#ownsClient = options.ownsClient ?? false;
    this.#scanCount = String(options.scanCount ?? 200);
  }

  async get(key: string): Promise<string | undefined> {
    const value = await this.#client.get(key);
    return value === null ? undefined : value;
  }

  /** 可选快路径：并行取回值与 PTTL，减少多级回填 L1 的往返开销 */
  async getWithTtl(key: string): Promise<CacheStoreValueWithTtl | undefined> {
    const [raw, pttl] = await Promise.all([
      this.#client.get(key),
      this.#client.send("PTTL", [key]) as Promise<number>,
    ]);
    if (raw === null || pttl === -2) return undefined;
    if (pttl === -1) return { value: raw, ttl: -1 };
    return { value: raw, ttl: pttl > 0 ? pttl : 0 };
  }

  async mget(keys: readonly string[]): Promise<(string | undefined)[]> {
    if (keys.length === 0) return [];
    const values = (await this.#client.send("MGET", [...keys])) as (string | null)[];
    return values.map((v) => (v === null ? undefined : v));
  }

  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> {
    const ttl = options?.ttl ?? 0;
    if (ttl > 0) {
      await this.#client.send("SET", [key, value, "PX", String(Math.ceil(ttl))]);
    } else {
      await this.#client.send("SET", [key, value]);
    }
  }

  async mset(entries: readonly CacheStoreSetEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // 无 TTL 条目可合并单次 MSET；带 TTL 条目并行发送 SET PX（Bun.RedisClient 自动流水线化）
    const persistent: string[] = [];
    const expiring: CacheStoreSetEntry[] = [];
    for (const entry of entries) {
      if ((entry.ttl ?? 0) > 0) {
        expiring.push(entry);
      } else {
        persistent.push(entry.key, entry.value);
      }
    }
    const tasks: Promise<unknown>[] = [];
    if (persistent.length > 0) {
      tasks.push(this.#client.send("MSET", persistent));
    }
    for (const entry of expiring) {
      tasks.push(this.#client.send("SET", [entry.key, entry.value, "PX", String(Math.ceil(entry.ttl!))]));
    }
    await Promise.all(tasks);
  }

  async del(key: string): Promise<boolean> {
    const removed = (await this.#client.send("UNLINK", [key])) as number;
    return removed > 0;
  }

  async mdel(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    return (await this.#client.send("UNLINK", [...keys])) as number;
  }

  async has(key: string): Promise<boolean> {
    return ((await this.#client.send("EXISTS", [key])) as number) > 0;
  }

  async getTtl(key: string): Promise<number> {
    const pttl = (await this.#client.send("PTTL", [key])) as number;
    // Redis PTTL 语义：-2 不存在，-1 永不过期，>= 0 剩余毫秒数
    if (pttl === -2) return 0;
    if (pttl === -1) return -1;
    return pttl > 0 ? pttl : 0;
  }

  /** 安全 SCAN 遍历，严禁使用 KEYS；使用 Set 去重应对 SCAN 重复返回同一 Key */
  async keys(pattern: string): Promise<string[]> {
    const found = new Set<string>();
    let cursor = "0";
    do {
      const [next, batch] = (await this.#client.send("SCAN", [
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        this.#scanCount,
      ])) as [string, string[]];
      cursor = next;
      for (const item of batch) found.add(item);
    } while (cursor !== "0");
    return [...found];
  }

  async delByPattern(pattern: string): Promise<number> {
    const matched = await this.keys(pattern);
    if (matched.length === 0) return 0;
    let deleted = 0;
    for (let i = 0; i < matched.length; i += 500) {
      deleted += await this.mdel(matched.slice(i, i + 500));
    }
    return deleted;
  }

  async clear(): Promise<void> {
    await this.#client.send("FLUSHDB", []);
  }

  /** 仅在显式 ownsClient: true 时关闭底层连接，保障共享客户端安全 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ownsClient) {
      this.#client.close();
    }
  }
}
```

---

## 2. `CacheNotifier`：自定义跨实例失效广播器

在多实例 L1 + L2 部署中，`CacheNotifier` 负责在任意节点执行写入、删除、模式删除或清空操作后，将轻量级失效消息广播给同集群的其他节点。

### 协议 v1 消息格式（`CacheInvalidationMessage`）

```ts
export interface CacheInvalidationMessage {
  readonly version: 1;                 // 固定协议版本 1
  readonly id: string;                 // 唯一消息 ID（UUID）
  readonly namespace: string;          // 发送方命名空间；接收方只处理与自身一致的 namespace
  readonly origin: string;             // 发送节点唯一标识；接收方自动跳过与自身 origin 一致的消息
  readonly keys?: readonly string[];   // 逻辑 Key 列表（单条最多 1,024 个，超出自动分片广播）
  readonly pattern?: string;           // 逻辑 Glob Pattern（由 delByPattern 产生）
  readonly clear?: boolean;            // 恒为 true（由 clear 产生）
  readonly createdAt: number;          // 发送时间戳（Unix 毫秒）
}
```

接收方内置三项核心安全保证：

- **三选一严格互斥**：`keys`、`pattern`、`clear` 必须有且仅有一个存在；任何非法或损坏的消息都会触发降级清空当前 `namespace` 的 L1，宁可短暂降级回源也绝不脏读。
- **逻辑键传递**：`keys` 与 `pattern` 均传递不含前缀的业务逻辑值，接收方按自身 `namespace` 拼接物理前缀执行 L1 失效。
- **重连自动兜底（`onReconnect`）**：Pub/Sub 链路在网络抖动断线期间可能丢失广播消息。当适配器实现可选的 `onReconnect(handler)` 并在底层连接重新建立后触发回调时，`Cache` 会立即清空当前 `namespace` 的全部 L1，彻底消除“断线失联期脏读”。

### 完整可运行示例：`RedisPubSubCacheNotifier`

Redis Pub/Sub 要求订阅端使用**独立连接**（进入订阅态后不能执行常规 KV 命令），因此生产实践应为 `pub` 与 `sub` 分别传入两个 `RedisClient`：

```ts
import { RedisClient } from "bun";
import {
  CacheModule,
  type CacheInvalidationMessage,
  type CacheNotifier,
} from "@sunx/cache";
import { RedisCacheStore } from "./redis-cache-store";

export interface RedisPubSubNotifierOptions {
  /** 用于 PUBLISH 的客户端（可与业务 Redis 复用） */
  readonly pub: RedisClient;
  /** 专用于 SUBSCRIBE 的独立客户端 */
  readonly sub: RedisClient;
  /** Pub/Sub 频道名，默认 "sunx:cache:invalidation" */
  readonly channel?: string;
  /** 是否由 close() 关闭底层 pub/sub 客户端，默认 false */
  readonly ownsClients?: boolean;
}

export class RedisPubSubCacheNotifier implements CacheNotifier {
  readonly #pub: RedisClient;
  readonly #sub: RedisClient;
  readonly #channel: string;
  readonly #ownsClients: boolean;
  readonly #handlers = new Set<(message: CacheInvalidationMessage) => void | Promise<void>>();
  readonly #reconnectHandlers = new Set<() => void | Promise<void>>();
  #subscribed = false;
  #hasConnectedOnce = false;
  #closed = false;

  constructor(options: RedisPubSubNotifierOptions) {
    this.#pub = options.pub;
    this.#sub = options.sub;
    this.#channel = options.channel ?? "sunx:cache:invalidation";
    this.#ownsClients = options.ownsClients ?? false;

    // 监听订阅连接的重建事件：首次建连不触发，断线重连后通知 Cache 清空本节点 L1
    const prevOnConnect = this.#sub.onconnect;
    this.#sub.onconnect = () => {
      prevOnConnect?.();
      if (this.#hasConnectedOnce) {
        this.emitReconnect();
      } else {
        this.#hasConnectedOnce = true;
      }
    };
  }

  async publish(message: CacheInvalidationMessage): Promise<void> {
    await this.#pub.publish(this.#channel, JSON.stringify(message));
  }

  async subscribe(
    handler: (message: CacheInvalidationMessage) => void | Promise<void>,
  ): Promise<() => Promise<void>> {
    this.#handlers.add(handler);
    if (!this.#subscribed) {
      await this.#sub.subscribe(this.#channel, (raw) => {
        let parsed: CacheInvalidationMessage;
        try {
          parsed = JSON.parse(raw) as CacheInvalidationMessage;
        } catch {
          // 传给 Cache 触发畸形消息降级清 L1 保护
          parsed = raw as unknown as CacheInvalidationMessage;
        }
        for (const listener of this.#handlers) {
          void Promise.resolve(listener(parsed)).catch(() => undefined);
        }
      });
      this.#subscribed = true;
    }

    return async () => {
      this.#handlers.delete(handler);
      if (this.#handlers.size === 0 && this.#subscribed) {
        this.#subscribed = false;
        await this.#sub.unsubscribe(this.#channel);
      }
    };
  }

  /** 注册断线重连回调，返回取消监听函数 */
  onReconnect(handler: () => void | Promise<void>): () => void {
    this.#reconnectHandlers.add(handler);
    return () => {
      this.#reconnectHandlers.delete(handler);
    };
  }

  /** 供连接状态监听或契约测试主动触发重连通知 */
  emitReconnect(): void {
    for (const handler of this.#reconnectHandlers) {
      void Promise.resolve(handler()).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#handlers.clear();
    this.#reconnectHandlers.clear();
    if (this.#subscribed) {
      this.#subscribed = false;
      try {
        await this.#sub.unsubscribe(this.#channel);
      } catch {
        // 忽略关闭阶段退订错误
      }
    }
    if (this.#ownsClients) {
      this.#sub.close();
      if (this.#pub !== this.#sub) this.#pub.close();
    }
  }
}

// 完整多级装配示例
const redis = new RedisClient(process.env.REDIS_URL!);
const subRedis = new RedisClient(process.env.REDIS_URL!);

export const cacheModule = CacheModule.forRoot({
  namespace: "catalog",
  defaultTtl: 5 * 60_000,
  local: { maxEntries: 50_000, defaultTtl: 30_000 },
  remote: {
    store: new RedisCacheStore({ client: redis, ownsClient: false }),
    ownsStore: false,
  },
  consistency: {
    notifier: new RedisPubSubCacheNotifier({ pub: redis, sub: subRedis }),
    ownsNotifier: false,
  },
  failures: {
    onReadError: "miss",
    onNotifyError: "log",
  },
});
```

---

## 3. `CacheSerializer`：自定义序列化器

默认序列化器 `JsonCacheSerializer` 使用原生 `JSON.stringify` / `JSON.parse`，零额外开销，适合绝大多数纯 JSON DTO。当遇到以下两类场景时，适合替换为自定义 `CacheSerializer`：

- **保留富类型**：默认 JSON 会把 `Date` 转为字符串，且不支持 `BigInt`、`Map`、`Set`（会抛出 `CacheSerializationError` `SXC3004`）。你可以封装 SuperJSON 或自定义类型标签（replacer/reviver）。
- **大对象压缩**：缓存数十 KB 的文章正文、配置树或报表快照时，对超过阈值的值自动执行 Gzip 压缩，显著节省 Redis 内存占用与内网带宽。

`CacheSerializer` 同时支持**同步**与**异步**实现；当 `deserialize()` 为同步函数时，`Cache` 热路径会直接同步解包，避免额外 Promise 分配与微任务切换。

### 完整可运行示例：`CompressedJsonSerializer`（原生 `Bun.gzipSync` 阈值压缩）

```ts
import { createCache, type CacheSerializer } from "@sunx/cache";

const RAW_PREFIX = "raw:";
const GZIP_PREFIX = "gz:";

export interface CompressedJsonSerializerOptions {
  /** 触发 Gzip 压缩的 UTF-8 字节阈值，默认 1,024 字节 */
  readonly thresholdBytes?: number;
}

export class CompressedJsonSerializer implements CacheSerializer {
  readonly #thresholdBytes: number;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();

  constructor(options: CompressedJsonSerializerOptions = {}) {
    this.#thresholdBytes = options.thresholdBytes ?? 1_024;
  }

  serialize(value: unknown): string {
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      throw new TypeError("Value cannot be represented as JSON.");
    }

    const rawBytes = this.#encoder.encode(json);
    if (rawBytes.byteLength < this.#thresholdBytes) {
      return `${RAW_PREFIX}${json}`;
    }

    const compressed = Bun.gzipSync(rawBytes);
    // 仅当压缩后确实更小才存储压缩体，避免高熵短文本反而膨胀
    if (compressed.byteLength >= rawBytes.byteLength) {
      return `${RAW_PREFIX}${json}`;
    }
    return `${GZIP_PREFIX}${Buffer.from(compressed).toString("base64")}`;
  }

  deserialize<T>(payload: string): T {
    if (payload.startsWith(RAW_PREFIX)) {
      return JSON.parse(payload.slice(RAW_PREFIX.length)) as T;
    }
    if (payload.startsWith(GZIP_PREFIX)) {
      const compressed = Buffer.from(payload.slice(GZIP_PREFIX.length), "base64");
      const restored = this.#decoder.decode(Bun.gunzipSync(compressed));
      return JSON.parse(restored) as T;
    }
    throw new TypeError("Unknown CompressedJsonSerializer payload prefix.");
  }
}

// 接入 Cache
await using cache = await createCache({
  namespace: "articles",
  serializer: new CompressedJsonSerializer({ thresholdBytes: 1_024 }),
});

await cache.set("doc:1", { title: "Sunx Guide", body: "Bun-native cache ".repeat(200) });
const doc = await cache.get<{ title: string; body: string }>("doc:1");
```

:::info 异常自动包装与版本演进

`CacheSerializer` 抛出的任何异常（或 `serialize()` 返回非字符串）都会由 `Cache` 自动包装为 `CacheSerializationError`（`SXC3004`），并保留原始异常在 `error.cause` 中。像上例这样在编码串前加上版本/算法前缀（`raw:` / `gz:`），还能在未来平滑升级压缩算法（如切换 `zstd`）而不破坏存量缓存。

:::

---

## 4. `CacheObserver`：自定义观测与慢查询监控

`Cache` 在每次公共 API 边界上会向 `observer` 与 `observers[]` 发送一份**冻结对象** `CacheObservation`：

```ts
export interface CacheObservation {
  readonly operation:
    | "get" | "set" | "del"
    | "mget" | "mset" | "mdel"
    | "has" | "getTtl" | "keys" | "delByPattern"
    | "clear" | "close";
  readonly outcome: "hit" | "miss" | "success" | "error";
  readonly durationMs: number;
  readonly error?: unknown;
}
```

- **零业务 Key 泄露**：`CacheObservation` 刻意不暴露原始业务 Key，彻底避免 Prometheus 等指标系统发生高基数爆炸（Cardinality Explosion）或泄露用户邮箱、Token 等敏感信息。
- **多观测器顺序触发与异常隔离**：`observer` 与 `observers[]` 会按顺序合并执行；任意观测器的同步抛错或异步 Promise 拒绝均会被独立捕获隔离，绝不影响其他观测器或缓存主路径。

### 示例：桥接 `@sunx/observability` 与自定义慢操作告警

```ts
import { CacheModule, type CacheObservation, type CacheObserver } from "@sunx/cache";
import { cacheTelemetry } from "@sunx/observability";

function createSlowLogObserver(thresholdMs: number): CacheObserver {
  let hits = 0;
  let misses = 0;

  return {
    onOperation(obs: CacheObservation): void {
      if (obs.operation === "get") {
        if (obs.outcome === "hit") hits++;
        else if (obs.outcome === "miss") misses++;
      }

      if (obs.outcome === "error") {
        console.error("[cache:error]", {
          operation: obs.operation,
          durationMs: Number(obs.durationMs.toFixed(2)),
          error: obs.error,
        });
        return;
      }

      if (obs.durationMs >= thresholdMs) {
        const total = hits + misses;
        const hitRate = total > 0 ? ((hits / total) * 100).toFixed(1) : "n/a";
        console.warn("[cache:slow]", {
          operation: obs.operation,
          outcome: obs.outcome,
          durationMs: Number(obs.durationMs.toFixed(2)),
          localHitRatePct: hitRate,
        });
      }
    },
  };
}

export const cacheModule = CacheModule.forRoot({
  namespace: "catalog",
  observers: [
    // 官方指标桥接：上报 cache.operations、cache.errors、cache.operation.duration
    cacheTelemetry(telemetry, { namespace: "catalog" }),
    // 自定义慢操作与命中率监控
    createSlowLogObserver(25),
  ],
});
```

---

## 5. 契约测试套件（`@sunx/cache/testing`）

编写完自定义 `CacheStore` 或 `CacheNotifier` 后，无需自己手写繁琐的边界用例。`@sunx/cache/testing` 导出两个框架无关的异步验证函数，可在 `bun:test`、Vitest 或任意脚本中直接 `await`，失败时会抛出带具体用例名的错误消息：

### `verifyCacheStoreContract(store, options?)`

自动验证空键读取、读写删、无 TTL 时 `getTtl() === -1`、带 TTL 写入与过期清理、`delByPattern()` 精确隔离匹配、以及可选 `keys()` 与 `close()`，并在 `finally` 中自动清理本次随机前缀下的测试数据：

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `prefix` | `string` | 随机 `sunx-contract:<uuid>:` | 本次运行的物理 Key 前缀，避免污染共享后端的真实数据 |
| `ttl` | `boolean` | `true` | 是否验证 TTL 写入与过期（不支持 TTL 的 Store 可设为 `false`，仍校验无 TTL 返回 `-1`） |
| `ttlMs` | `number` | `20` | TTL 过期验证的等待基数（毫秒）；网络型后端（如 Redis）建议设为 `80`–`150` 以减少抖动 |
| `keys` | `boolean` | 自动推断（是否实现 `keys()`） | 是否强制验证可选 `keys()` 能力 |
| `close` | `boolean` | `false` | 是否先清理测试 Key 再验证可选 `close()` |
| `sleep` | `(ms: number) => Promise<void>` | `setTimeout` | 自定义等待函数（单元测试中可注入虚拟时钟推进函数） |

### `verifyCacheNotifierContract(notifier, options?)`

自动验证订阅与发布、消息 `id`/`namespace`/`keys` 完整透传、取消订阅后不再收到消息，以及可选的 `onReconnect()` 重连回调与 `close()`：

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `namespace` | `string` | 随机合法命名空间 | 测试消息使用的 `namespace`（不含 `:`、`*`、`?` 与空白） |
| `timeoutMs` | `number` | `2_000` | 等待消息与重连回调的超时上限（毫秒） |
| `reconnect` | `() => void \| Promise<void>` | `undefined` | 提供时验证可选 `onReconnect()`：调用该函数应触发已注册的重连回调 |
| `close` | `boolean` | `false` | 是否验证可选 `close()` |

### 完整可运行 `bun test` 契约验证示例

```ts
import { afterAll, describe, test } from "bun:test";
import { RedisClient } from "bun";
import {
  verifyCacheNotifierContract,
  verifyCacheStoreContract,
} from "@sunx/cache/testing";
import { RedisCacheStore } from "./redis-cache-store";
import { RedisPubSubCacheNotifier } from "./redis-pubsub-notifier";

const redisUrl = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";

describe("Redis cache adapters contract verification", () => {
  const redis = new RedisClient(redisUrl);
  const subRedis = new RedisClient(redisUrl);

  afterAll(() => {
    subRedis.close();
    redis.close();
  });

  test("RedisCacheStore 满足完整 CacheStore 契约", async () => {
    const store = new RedisCacheStore({ client: redis, ownsClient: false });
    await verifyCacheStoreContract(store, {
      ttl: true,
      ttlMs: 100, // 针对网络往返放宽 TTL 验证窗口
      keys: true,
      close: true, // ownsClient: false，安全验证 store.close() 不会关闭共享 client
    });
  });

  test("RedisPubSubCacheNotifier 满足完整 CacheNotifier 契约（含重连）", async () => {
    const notifier = new RedisPubSubCacheNotifier({
      pub: redis,
      sub: subRedis,
      channel: `sunx:contract:${crypto.randomUUID()}`,
      ownsClients: false,
    });

    await verifyCacheNotifierContract(notifier, {
      timeoutMs: 3_000,
      reconnect: () => notifier.emitReconnect(),
      close: true,
    });
  });
});
```

执行测试：

```bash
REDIS_URL=redis://127.0.0.1:6379 bun test ./redis-cache.contract.test.ts
```

## 相关阅读

- [架构与快速上手](./) — 快速接入 `CacheModule`、`ProductCacheService` 完整演示与 `MemoryStore` 调优。
- [多级一致性与生产配置](./multi-tier) — 深入代际保护、Singleflight、故障降级策略与错误码处理。
