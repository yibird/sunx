# @sunxjs/cache

基于 `@sunxjs/core` 的统一缓存基础设施。支持本地 L1、远程 L2、多级组合、TTL、namespace、LRU、并发回源合并和跨实例失效通知。核心包不依赖 Redis 客户端或其他第三方缓存产品。

可运行示例见 [`examples/basic.ts`](./examples/basic.ts)：

```sh
bun --cwd packages/cache example
```

## 快速开始

```ts
import { createApp, defineModule } from "@sunxjs/core";
import { Cache, CacheModule } from "@sunxjs/cache";

const cacheModule = CacheModule.forRoot({
  namespace: "app",
  defaultTtl: 60_000,
});

const feature = defineModule({
  name: "Feature",
  imports: [cacheModule],          // 需要 Cache 的模块要导入它
  providers: [UserService],
});

const app = createApp({ name: "Root", imports: [feature, cacheModule] });
await app.init();
await app.start();

const cache = app.get(Cache);
await cache.set("user:1", { id: 1 }, { ttl: 30_000 });
const user = await cache.get<{ id: number }>("user:1");
```

`Cache` 是普通 Core Provider；`app.stop()` / `app.close()` 会关闭缓存资源。模块按 Core 的可见性规则工作：需要使用 `Cache` 的 Feature 模块必须导入同一个 `CacheModule.forRoot(...)` 返回值。

> **迁移**：过渡别名 `CacheModule.register(...)` 已移除，语义与 `forRoot(...)` 完全相同。请全局替换 `CacheModule.register(` → `CacheModule.forRoot(`；重复导入同一个 `forRoot()` 返回值仍是推荐写法。

需要从容器异步构造选项时：

```ts
CacheModule.forRootAsync({
  imports: [configModule],
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    namespace: config.name,
    defaultTtl: config.cacheTtl,
  }),
});
```

手动创建：

```ts
import { createCache } from "@sunxjs/cache";

const cache = await createCache({ namespace: "worker" });
// ...
await cache.close();
```

## 公共 API

```ts
interface Cache {
  get<T>(key: string): Promise<T | undefined>;
  mget<T>(keys: readonly string[]): Promise<Map<string, T>>;
  set<T>(key: string, value: T, options?: { ttl?: number }): Promise<void>;
  mset<T>(entries: readonly (readonly [string, T])[] | ReadonlyMap<string, T>, options?: { ttl?: number }): Promise<void>;
  del(key: string): Promise<boolean>;
  mdel(keys: readonly string[]): Promise<number>;
  has(key: string): Promise<boolean>;
  getTtl(key: string): Promise<number>;
  delByPattern(pattern: string): Promise<number>;
  getKeys(): Promise<string[]>;
  getKeysByPattern(pattern: string): Promise<string[]>;
  clear(): Promise<void>;
  getOrSet<T>(key: string, factory: () => T | Promise<T>, options?: { ttl?: number }): Promise<T>;
  close(): Promise<void>;
  onApplicationShutdown(): Promise<void>;
  onModuleDestroy(): Promise<void>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
```

- `get` 未命中返回 `undefined`；`null`、`false`、`0`、空字符串都是合法缓存值。
- `mget(keys)` 批量读取多个 Key，自动去重并按输入顺序返回包含所有命中项的 `Map<string, T>`；多级模式下 L1 未命中项并发回源 L2 并按有界 TTL 回填 L1。
- `set` 拒绝顶层 `undefined`；`null` 可缓存。
- `mset(entries, options?)` / `mdel(keys)` 批量写入/删除多个 Key：先全量校验与序列化，再统一更新代际并按 1,024 上限批量广播单条/分片失效消息，减少通知 RTT。
- `getTtl`：`> 0` 剩余毫秒，`0` 不存在/已过期，`-1` 永不过期。
- `getOrSet`：命中不执行 factory；同进程同实例内并发只执行一次（无竞争冷未命中仅执行 1 次 `get`，且检测同 Key 重入避免死锁）；factory 返回 `undefined` 时不缓存，返回 `null` 时缓存；factory 抛错不缓存并在清理 singleflight 后传播。
- `getKeys()` / `getKeysByPattern(pattern)`：返回当前 namespace 内的逻辑 Key，Pattern 使用同一套 Glob 语义；顺序不保证。多级模式以 L2 为权威，不会把只存在于 L1 的陈旧 Key 混进结果。
- 所有操作异步，单层与多层代码一致。

### TTL

- 统一毫秒。
- `defaultTtl` 缺省为 `0`（永不过期）；可用 `set(..., { ttl })` 覆盖。TTL 的单位为毫秒，上限为 `Number.MAX_SAFE_INTEGER`。
- 负数/非有限数在写入前报错。
- 多级模式下，L2 命中后 L1 回填 TTL 为 `min(local TTL 上限, L2 剩余 TTL)`；L2 永不过期时使用 L1 上限。只有 L2 能在同一次读取返回值和 TTL 时，才支持永不过期的 L1 回填。拆分读取的 Store 会在回填前复查值。
- `local.defaultTtl`（或 `consistency.localTtl`，二者同时设置时必须相等）定义 L1 回填上限，默认 30,000ms。

### Key、namespace 与 Pattern

- Key 必须是非空字符串，默认最大 1024 字符，可通过 `maxKeyLength` 调整。
- `namespace` 非空时以 `namespace:` 前缀拼接到 Store 的物理 Key；不能包含 `:`、空白字符或 Glob 通配符 `*` / `?`。
- `delByPattern` / `clear` 只作用于当前 namespace。
- Pattern 使用无正则开销的双指针 Glob：`*` 任意字符序列（含换行符与辅助平面字符），`?` 单个 Unicode 码点；不会直接传给 Redis `KEYS`。
- `clear()` 在无 namespace 时调用 Store 的 `clear()`，有 namespace 时转换为 namespace 范围的 pattern 删除。

## 多级缓存

```ts
const cache = await createCache({
  namespace: "app",
  defaultTtl: 60_000,
  local: { maxEntries: 10_000 },
  remote: { store: redisStore },
  consistency: {
    notifier: redisNotifier,
    localTtl: 30_000,
  },
  failures: {
    onReadError: "throw",   // 或 "miss"
    onNotifyError: "log",   // 或 "throw"
  },
  observer: {               // 可选：公共 API 操作观测（也支持 observers: [...] 多观测器）
    onOperation: (observation) => metrics.record(observation),
  },
});
```

- 读取顺序为 L1 → L2；L2 命中后回填 L1（若远端 Store 实现可选 `getWithTtl()`，单次 RPC 同时返回数据与剩余 TTL）。
- 写入顺序为：清理当前 L1 → 写 L2 → 发布失效通知。本节点不主动把新值放入 L1。
- 删除/Pattern/clear 先清理本地，再操作 L2，成功后广播失效。
- 远程写失败不会静默成功；默认 `onReadError: "throw"`、`onWriteError: "throw"`、`onNotifyError: "log"`。
- 没有 Notifier 时仍可使用多级缓存，但其他实例的 L1 只能依赖 TTL 过期，属于弱一致模式。
- 一致性是**最终一致**：Pub/Sub 可能丢消息，不能承诺强一致或瞬时一致。
- `observer` 与 `observers` 可同时提供并按序合并触发，在公共 API 边界收到 `{ operation, outcome, duration, error? }`，不包含业务 Key；各 Observer 的同步异常与异步拒绝相互隔离。可直接配合 `@sunxjs/observability` 的 `cacheTelemetry(telemetry)`。

### 同实例并发保护

Cache 在单个实例内维护 Key/namespace 代际和 L1 写队列：

- L2 命中后的回填先记录代际；回填入队和真正写入前都会检查。期间发生 `set`/`del`/`delByPattern`/`clear` 或收到失效通知时，旧回填会被丢弃。
- 正在执行的 Key/namespace 变更会阻止新的回填；完成前后递增代际，使变更期间启动的读取也不能把旧值写回 L1。
- `getOrSet` 的 factory 执行期间如果发生显式 set/del 或范围失效，factory 结果会返回给调用方（符合本次调用的线性化点），但**不会写入缓存**覆盖新值。
- L1 的写入、删除和清理按入队顺序执行。写入在完成序列化后入队，本地读取和远程 Store 操作独立执行。
- 远端并发写、`clear` 与远端 set 的竞争、以及多实例间写入顺序仍由 Store 与失效通知的最终一致性决定；本保护不提供跨进程强一致。

## Store 契约

自定义后端实现 `CacheStore`：

```ts
import type { CacheStore, CacheStoreSetOptions } from "@sunxjs/cache";

class MyStore implements CacheStore {
  async get(key: string): Promise<string | undefined> { /* ... */ }
  async getWithTtl?(key: string): Promise<CacheStoreValueWithTtl | undefined> { /* ... */ } // 可选
  async mget?(keys: readonly string[]): Promise<readonly (string | undefined)[]> { /* ... */ } // 可选
  async set(key: string, value: string, options?: CacheStoreSetOptions): Promise<void> { /* ... */ }
  async mset?(entries: readonly CacheStoreSetEntry[]): Promise<void> { /* ... */ } // 可选
  async del(key: string): Promise<boolean> { /* ... */ }
  async mdel?(keys: readonly string[]): Promise<number> { /* ... */ } // 可选
  async has(key: string): Promise<boolean> { /* ... */ }
  async getTtl(key: string): Promise<number> { /* ... */ } // ms / 0 / -1
  async delByPattern(pattern: string): Promise<number> { /* ... */ }
  async keys?(pattern: string): Promise<readonly string[]> { /* ... */ } // 可选
  async clear(): Promise<void> { /* ... */ }
  async close?(): Promise<void> { /* ... */ }
}
```

Store 收到的是已经加上 namespace 的物理 Key 和序列化后的字符串。TTL 单位为毫秒。`clear()` 是 Store 全量清理，Cache 在有 namespace 时不会直接调用它。

`keys(pattern)` 是可选方法，用于 `Cache.getKeys()` / `getKeysByPattern()`；Redis 实现应使用 SCAN + MATCH，不得使用 `KEYS`。Store 不支持时调用会抛出 `CacheConfigurationError`，不会静默只返回 L1 的部分结果。

缓存核心**默认不关闭用户传入的 Store 或 Notifier**；只关闭自己创建的默认 `MemoryStore`。如需交由 `Cache.close()` 托管关闭，可显式配置 `local.ownsStore: true`、`remote.ownsStore: true` 或 `consistency.ownsNotifier: true`。

## Notifier 契约

```ts
interface CacheNotifier {
  publish(message: CacheInvalidationMessage): Promise<void>;
  subscribe(handler: (message: CacheInvalidationMessage) => void | Promise<void>): Promise<() => void | Promise<void>>;
  onReconnect?(handler: () => void | Promise<void>): () => void | Promise<void>;
  close?(): Promise<void>;
}
```

- 消息版本为 `version: 1`；`keys`、`pattern`、`clear` 严格互斥。
- Key/pattern 是逻辑值；接收方按自己的 namespace 生成物理 Key。
- 收到自身 origin 的消息会跳过；重复消息幂等。
- 无效/不兼容消息、处理失败或订阅重连时，接收方会清空当前 namespace 的 L1，优先避免脏读。
- Pub/Sub 不是可靠消息系统；断线期间丢失的失效消息由 L1 TTL 兜底。

## MemoryStore

```ts
import { MemoryStore } from "@sunxjs/cache";

const local = new MemoryStore({
  maxEntries: 10_000,
  sweepInterval: 0, // 0 = 只惰性清理
});
```

- Map 插入顺序实现 LRU；达到容量上限时先清理已过期条目，仅当仍满时才淘汰最久未使用的存活项。
- TTL 使用单调时钟；读取命中刷新 LRU。
- 支持无 ReDoS 风险的双指针 Glob pattern 删除、Glob 通配的 Key 枚举和显式 close（关闭后再操作抛出 `CacheError`）。
- 定期清理默认关闭（上限 2,147,483,647ms）；开启后 timer 使用 `unref()`。

## 错误与资源

- `CacheConfigurationError`：配置/Store 能力非法。
- `CacheKeyError`：Key/Pattern/namespace 非法。
- `CacheStoreError`：Store 操作失败，保留 `cause` 和 store 标识。
- `CacheSerializationError`：序列化/反序列化失败。
- `CacheNotifierError`：订阅/发布/重连失败。
- `CacheError`：已关闭 Cache 等一般错误。

调用方应使用 `instanceof` 区分具体错误类型，不要依赖错误消息文本。模块通过 Core Logger 输出结构化日志，带 `package: "cache"` 和稳定 `event`（如 `cache.l1BackfillFailed`、`cache.clearFailed`）。

默认 JSON 序列化；Date 变字符串，Map/Set/BigInt/循环引用等遵循 JSON 限制。可通过 `serializer` 替换为同步或异步实现。

## 适配器契约测试

第三方 Store/Notifier 用 `@sunxjs/cache/testing` 验证契约；函数不依赖测试框架，失败抛出带用例名的错误：

```ts
import { verifyCacheNotifierContract, verifyCacheStoreContract } from "@sunxjs/cache/testing";

test("my store contract", async () => {
  await verifyCacheStoreContract(new MyStore(), {
    ttl: 20,            // 验证 set({ ttl }) 与过期（毫秒，默认 20）；不支持 TTL 的 Store 传 false
    keys: true,         // 验证可选 keys(); 默认在实现时自动验证
    close: true,        // 同时验证可选 close()（先清理残余测试 Key 再关闭）
  });
});

test("my notifier contract", async () => {
  await verifyCacheNotifierContract(new MyNotifier(), {
    reconnect: () => myNotifier.simulateReconnect(), // 提供时验证 onReconnect
  });
});
```

契约测试使用随机物理 Key/namespace，不调用全局 `clear()`；结束后按前缀清理。

## 演进状态

当前核心包包含 P0/P1 的核心能力（MemoryStore、多级协调、Notifier 契约、Singleflight、Pattern、LRU）。Redis Store/Notifier 与 Bun Redis 适配器尚未加入仓库，后续作为独立包接入，不污染 `@sunxjs/cache` 依赖。

## 测试与覆盖率

```sh
bun --cwd packages/cache test
bun --cwd packages/cache test:coverage
```

覆盖率门槛为函数与行均 ≥90%，仅统计本包源码；当前为 100%。
