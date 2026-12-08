# 多级一致性与生产配置

当服务水平扩展到多个实例时，单纯依赖进程内 `MemoryStore` 会导致各节点数据割裂，而每次都直连 Redis 又会带来额外的网络往返与序列化开销。`@sunx/cache` 的 **L1 + L2 多级模式**结合了本地内存的亚微秒延迟与远端共享缓存的全局视野，并通过代际状态机、串行写队列与跨节点广播协议守住一致性底线。

## 多级生产配置全景

一份典型的多级生产配置会同时声明 `local`、`remote`、`consistency`、`singleflight`、`failures` 与 `observers`：

```ts
import { RedisClient } from "bun";
import { CacheModule } from "@sunx/cache";
import { cacheTelemetry } from "@sunx/observability";
import { RedisCacheStore, RedisPubSubCacheNotifier } from "./redis-cache";

const redis = new RedisClient(process.env.REDIS_URL!);
const subRedis = new RedisClient(process.env.REDIS_URL!);

export const cacheModule = CacheModule.forRoot({
  namespace: "catalog",
  defaultTtl: 5 * 60_000, // 业务写入默认 TTL：5 分钟
  maxKeyLength: 1024,
  local: {
    enabled: true,
    maxEntries: 50_000,
    defaultTtl: 30_000, // L2 命中回填到 L1 的最大寿命上限：30 秒
    sweepIntervalMs: 60_000,
  },
  remote: {
    enabled: true,
    store: new RedisCacheStore({ client: redis, ownsClient: false }),
    ownsStore: false, // 共享 RedisClient 由应用根层统一关闭
  },
  consistency: {
    notifier: new RedisPubSubCacheNotifier({ pub: redis, sub: subRedis }),
    ownsNotifier: false,
    onReconnect: "clear-local",
  },
  singleflight: {
    enabled: true,
  },
  failures: {
    onReadError: "miss", // 远端读抖动时记录日志并退回业务源，保障接口可用
    onWriteError: "throw", // 权威写入失败必须抛出，绝不静默成功
    onNotifyError: "log", // 广播瞬时失败记录日志，靠 local.defaultTtl 兜底收敛
  },
  observers: [
    cacheTelemetry(telemetry, { namespace: "catalog" }),
  ],
});
```

### 完整配置项参考（`CacheOptions`）

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `namespace` | `string` | `""` | 逻辑命名空间；非空时禁止包含 `:`、空白字符、`*` 或 `?` |
| `defaultTtl` | `number` | `0` | 业务写入未指定 `ttl` 时的默认 TTL（毫秒）；`0` 表示永不过期 |
| `maxKeyLength` | `number` | `1024` | 逻辑 Key 与 Pattern 的最大字符长度（正整数） |
| `serializer` | `CacheSerializer` | `JsonCacheSerializer` | 同步或异步自定义序列化器 |
| `local.enabled` | `boolean` | `true` | 是否启用本地 L1 缓存；设为 `false` 时必须启用 `remote` |
| `local.store` | `CacheStore` | 自动创建 `MemoryStore` | 自定义本地 L1 存储实例 |
| `local.ownsStore` | `boolean` | `false`（自定义 Store） | 是否由 `Cache.close()` 关闭外部传入的 `local.store`（仅自定义 Store 时可设） |
| `local.maxEntries` | `number` | `10_000` | 仅作用于自动创建的内部 `MemoryStore` 最大条目数 |
| `local.defaultTtl` | `number` | `30_000` | 多级模式下 L2 命中回填 L1 的 TTL 上限（毫秒）；`0` 表示当 L2 永不过期时 L1 也永不过期 |
| `local.sweepIntervalMs` | `number` | `0` | 仅作用于内部 `MemoryStore` 的后台定期清理间隔（毫秒，上限 `2,147,483,647`） |
| `remote.enabled` | `boolean` | 推断自 `remote.store` | 是否启用远程 L2 缓存 |
| `remote.store` | `CacheStore` | `undefined` | 远程 L2 `CacheStore` 实例；`remote.enabled` 为 `true` 时必填 |
| `remote.ownsStore` | `boolean` | `false` | 是否由 `Cache.close()` 关闭外部传入的 `remote.store` |
| `consistency.notifier` | `CacheNotifier` | `undefined` | 跨实例 L1 失效广播器；多级模式缺省时会输出 `cache.notifierMissing` 告警并退化为 TTL 收敛 |
| `consistency.ownsNotifier` | `boolean` | `false` | 是否由 `Cache.close()` 关闭外部传入的 `notifier`（仅提供 `notifier` 时可设） |
| `consistency.localTtl` | `number` | — | `local.defaultTtl` 的向后兼容别名（`@deprecated`）；二者同时设置时必须相等 |
| `consistency.onReconnect` | `"clear-local"` | `"clear-local"` | Notifier 断线重连时自动清空当前 `namespace` 的 L1 |
| `singleflight.enabled` | `boolean` | `true` | 是否在 `getOrSet()` 中启用同进程同实例并发回源合并 |
| `failures.onReadError` | `"throw" \| "miss"` | `"throw"` | L1/L2 读取失败策略：抛出 `CacheStoreError` 或记录日志并按未命中继续 |
| `failures.onWriteError` | `"throw"` | `"throw"` | 权威写入失败策略：仅允许 `"throw"`，杜绝静默写丢失 |
| `failures.onNotifyError` | `"log" \| "throw"` | `"log"` | 跨实例失效广播发布失败策略：记录日志或抛出 `CacheNotifierError` |
| `observer` / `observers` | `CacheObserver` / `readonly CacheObserver[]` | `[]` | 公共 API 边界操作观测钩子（`observer` 在前按序合并触发，异常彼此隔离） |
| `logger` | `Logger` | 静默 Logger（DI 模式自动复用 `LOGGER`） | 日志器；提供时会通过 `packageLogger(logger, "cache")` 自动附加 `package: "cache"` |

:::warning 多级模式未配置 `consistency.notifier` 的行为

当同时启用了 `local` 与 `remote`，但未配置 `consistency.notifier` 时，`Cache` 在初始化阶段会输出一条 `event: "cache.notifierMissing"` 告警日志。此时节点 A 的写入不会通知节点 B，其他节点的 L1 只能等待 `local.defaultTtl` 到期自然失效。生产多实例部署强烈建议接入 `CacheNotifier`（如 Redis Pub/Sub）。

:::

## 为什么写路径不主动回填本节点 L1？

在多级模式下，`set()` 与 `mset()` 的执行顺序严格固定为：

**1. 递增代际并摘除旧 Singleflight → 2. 清空本节点 L1 → 3. 写入权威 L2 → 4. 广播失效通知给其他节点**

注意：**本节点刻意不把刚写入的新值直接塞回本地 L1**。设想两个并发写请求（写 A = `"v1"` 与写 B = `"v2"`）在毫秒内同时到达：

1. 如果写入同时回填本地 L1，网络调度可能让远端 L2 的落盘顺序为 `v1 → v2`（最终权威值为 `v2`），而本地 L1 的更新顺序却为 `v2 → v1`（最终残留旧值 `v1`）。
2. 这会导致本节点在接下来的整个 L1 TTL 窗口内持续读到与权威 L2 相反的脏数据，且外部任何广播都无法自动纠偏（因为广播会跳过自身 `origin`）。

通过“清 L1 → 写 L2 → 广播”，并发写入绝不会把冲突的顺序固化进本节点 L1；下一次读请求未命中 L1 时，会从权威 L2 读取最终胜出值，经代际令牌校验新鲜后按有界 TTL 安全回填。

## 同实例并发一致性：代际令牌（`KeyToken`）与 L1 串行写队列

跨节点靠 `CacheNotifier` 同步，而**同一个节点内**的高并发读写交错（例如一个慢 L2 读取或慢 `factory()` 回源与一次并发 `set()`/`del()`/`clear()` 同时发生），则由内置的**代际状态机**与 **L1 串行写队列**精确防护：

### 1. 防止陈旧的 L2 回填覆盖新值

`Cache` 在实例内维护两级代际版本号与在途变更计数：

- **物理 Key 级代际**：仅在存在在途读/回源（`#keyReaders > 0`）时按需维护 `#keyEpochs`，最后一个读者离开时立刻清理 Map 条目，绝不会随历史 Key 无限增长内存。
- **Namespace 级代际**：发生 `delByPattern()`、`clear()`、收到模式/全清失效广播、Notifier 重连或 `close()` 时递增 `#namespaceEpoch`，瞬间让当前命名空间下的全部在途令牌失效。

当多级读取在 L1 未命中、准备查询 L2 时：

1. 先捕获一个 `KeyToken`（记录当前物理 Key 代际与 namespace 代际）。
2. 查询 L2（若 Store 实现了可选 `getWithTtl()`，则单次 RPC 同时拿到值与剩余 TTL；否则先 `get()`，在校验令牌仍然新鲜后再调 `getTtl()`，避免浪费无效 RPC）。
3. 进入 L1 串行写队列执行回填前，**再次核对 `KeyToken` 新鲜度与在途变更计数**。只要期间发生过针对该 Key 或整个 namespace 的 `set` / `mset` / `del` / `mdel` / `delByPattern` / `clear`、收到远端失效广播或实例正在关闭，这次陈旧回填立即丢弃。
4. 回填 TTL 会扣减远端读取与队列等待的实际耗时，并受 `local.defaultTtl` 封顶（且保证有限 TTL 绝不会因耗尽而变成 `0` 永不过期），确保本地 L1 绝不会活得比权威 L2 更久。

### 2. 防止滞后的 `getOrSet()` 回源覆盖新值

设想以下时间线：

1. 请求 1 调用 `getOrSet("price:1", loadFromDb)`，缓存未命中，开始查库（耗时 150ms，查到旧价格 `100`）。
2. 第 50ms 时，运营后台修改价格为 `80`，并调用 `cache.del("price:1")` 或 `cache.set("price:1", 80)`。
3. 第 150ms 时，请求 1 的 `factory()` 返回 `100`。

`@sunx/cache` 的处理严格满足线性化与防脏写语义：

- 请求 1 **仍会收到 `100`**（符合其发起时刻的合法线性化结果）；
- 但 `Cache` 检测到 `KeyToken` 已过期，**绝不会把 `100` 写回缓存**覆盖新值 `80`；
- 另外，如果 `del()` / `clear()` 是在 `factory()` 启动**之前**（探测读阶段）就已经完成，`getOrSet()` 会自动释放旧令牌、重新捕获最新代际并复查一次缓存——因此删除之后发起的正常回源仍能顺利写入缓存，不会误伤。

### 3. L1 串行写队列：读不阻塞、L2 并发

所有针对 L1 的写、删、回填与清空操作都会排入 `#localTail` 串行 Promise 链按入队顺序执行，杜绝 L1 内部异步交错；同时：

- **本地 L1 读取完全无锁、不被写队列阻塞**；
- **远程 L2 网络读写完全并发、不经过该队列**；
- `close()` 会先排空 `#localTail` 中已入队的 L1 任务，再关闭托管的 `MemoryStore`。

## `Singleflight` 并发回源合并与重入死锁检测

高并发热点 Key 突然过期时，如果没有请求合并，成百上千个并发请求会同时击穿缓存直打数据库。`getOrSet()` 内置四重生产级机制：

1. **L1 命中零开销快路径**：只要启用了 L1 且当前物理 Key 没有在途 Singleflight，直接读取 L1——命中即返回，完全跳过 `Singleflight`、`AsyncLocalStorage` 与 `KeyToken` 分配。
2. **同实例并发合并（`Singleflight`）**：同一进程、同一 `Cache` 实例内对同一 Key 的并发 `getOrSet()` 未命中，只执行一次 `factory()`，所有等待者共享同一个 Promise；无竞争冷未命中也仅触发 1 次底层读取。
3. **重入死锁自动检测**：`Singleflight` 借助 `AsyncLocalStorage` 追踪当前异步调用链中活跃的飞行任务。如果在 `factory()` 内部直接（`A → A`）或间接（`A → B → A`）再次 `getOrSet()` 同一个 Key，会立即抛出 `CacheError`（`SXC3000`），而不是让请求永久挂死：

```ts
import { CACHE_ERROR_CODES, CacheError } from "@sunx/cache";

try {
  await cache.getOrSet("node:a", async () => {
    // 间接环路：node:a -> node:b -> node:a
    return cache.getOrSet("node:b", async () => {
      return cache.getOrSet("node:a", async () => "never-reached");
    });
  });
} catch (error) {
  if (error instanceof CacheError && error.code === CACHE_ERROR_CODES.Cache) {
    // 立即拦截重入死锁："Reentrant getOrSet detected for the same cache key."
    console.error("Detected cyclic cache loader:", error.message);
  }
}
```

4. **安全值语义与异常隔离**：
   - `factory()` 返回 `undefined` 时**跳过写入缓存**；返回 `null`、`false`、`0`、`""` 均会正常写入（便于主动缓存空结果防穿透）。
   - `factory()` 抛出异常时**绝不写入缓存**，飞行表在 `finally` 中立即清理，并将原始业务异常传播给所有合并等待的调用方。
   - 写/删/失效操作会调用 `singleflight.forget(key)` 或 `clear()`，确保失效之后到达的新请求不会合并到旧的过期飞行任务上。

如果某个场景明确要求每次调用独立执行 `factory()`（例如不同调用方依赖各自不同的上下文闭包），可关闭并发合并：

```ts
const cache = await createCache({
  singleflight: { enabled: false },
});
```

## 故障处理策略（`failures`）

缓存是性能加速层，而不是不可降级的单点故障。`@sunx/cache` 通过 `CacheFailureOptions`（配置键为 `failures`）对读、写、广播三类失败分别提供清晰可控的边界：

| 策略项 | 可选值 | 默认值 | 行为说明与选型建议 |
|---|---|---|---|
| `failures.onReadError` | `"throw"` \| `"miss"` | `"throw"` | `"throw"`（Fail-Closed）：L1/L2 读取报错时抛出 `CacheStoreError`（`SXC3003`），适合对缓存异常高度敏感的调试或强告警场景；`"miss"`（Fail-Open / 降级）：记录 `event: "cache.readFailed"` 错误日志并按未命中处理——L1 失败会自动继续查 L2，L2 失败则返回 `undefined` 并让 `getOrSet()` 透明回退数据库，**生产高可用服务推荐设为 `"miss"`** |
| `failures.onWriteError` | `"throw"` | `"throw"` | 权威写入/删除（多级模式下为 L2，单级模式下为 L1）失败**必须**抛出 `CacheStoreError`（`SXC3003`），刻意不支持静默吞错，防止调用方误以为缓存已更新或已失效而产生长期脏读 |
| `failures.onNotifyError` | `"log"` \| `"throw"` | `"log"` | `"log"`（默认）：跨实例广播发布失败时记录 `event: "cache.notifyPublishFailed"` 日志，不阻断已完成权威写入的业务请求，由其他节点的 `local.defaultTtl` 兜底最终收敛；`"throw"`：立即抛出 `CacheNotifierError`（`SXC3005`），适合需要显式感知广播链路的强监控场景 |

:::tip 多级模式下的隐式韧性兜底

除上述显式配置外，`Cache` 在多级模式下还内置了三层自动防脏读兜底：

1. **L2 命中后的 L1 回填失败隔离**：回填 L1 仅是尽力优化，若 `remote.getTtl()` 或 `local.set()` 发生瞬时异常，会记录 `cache.l1BackfillFailed` 日志并正常把 L2 的值返回给调用方。
2. **远端失效消息格式异常或处理失败**：收到损坏、超限（单条消息超过 `1,024` 个 Key）或结构非法的 `CacheInvalidationMessage`，或清理局部 Key 时 L1 抛错，都会自动降级为**清空当前 `namespace` 的全部 L1**（记录 `cache.invalidationMessageInvalid` / `cache.invalidationFailed`）。
3. **Notifier 断线重连**：只要自定义 `CacheNotifier` 实现了可选 `onReconnect()`，订阅链路重连后会立即按 `consistency.onReconnect: "clear-local"` 清空当前 `namespace` 的 L1，消除断线期间遗漏广播带来的脏读风险。

:::

## 优雅停机与资源所有权（`ownsStore` / `ownsNotifier`）

在生产应用中，多个业务模块往往共享同一个底层 `RedisClient` 或消息连接。为防止某个 `Cache` 实例关闭时误把共享连接池一起关掉，`@sunx/cache` 严格执行统一所有权约定：

- **默认托管**：未传 `local.store` 时由 `Cache` 自动创建的 `MemoryStore` **始终由 `Cache` 拥有**，会在 `close()` 时自动停止后台定时器并清空内存表。
- **外部默认不接管**：所有由调用方传入的 `local.store`、`remote.store` 与 `consistency.notifier`，其对应 `local.ownsStore`、`remote.ownsStore`、`consistency.ownsNotifier` **默认均为 `false`**。只有当该适配器专属于此 `Cache` 实例时，才显式设为 `true`。
- **非法所有权快速失败**：未传自定义 `local.store` 却设置 `local.ownsStore`、未传 `consistency.notifier` 却设置 `consistency.ownsNotifier`、或 `remote.enabled: false` 时设置 `remote.ownsStore`，都会在创建阶段立刻抛出 `CacheConfigurationError`（`SXC3001`）。

### `close()` 的确定性停机顺序

`Cache` 完整实现了 `@sunx/core` 与 TC39 标准释放契约（`onApplicationShutdown()`、`onModuleDestroy()`、`dispose()`、`[Symbol.asyncDispose]()`），四者全部委托至幂等的 `close()`：

1. 标记实例已关闭，递增 `namespace` 代际并清空 `Singleflight`，立即阻断所有滞后的在途回填与回源写回；
2. 取消 `onReconnect` 与 `notifier.subscribe` 订阅监听；
3. 等待 L1 串行写队列（`#localTail`）中已入队的任务排空；
4. 仅对拥有所有权的资源依次调用 `close()`（若 `local.store` 与 `remote.store` 为同一对象引用，自动去重只关闭一次）；
5. 若关闭过程中任意步骤抛错，会继续完成其余资源的清理，最后统一汇总为 `AggregateError` 抛出。

在 `@sunx/core` 应用中，无论是正常调用 `app.stop()` / `app.close()`，还是 `app.init()` / `app.start()` 中途失败触发启动回滚，托管缓存资源都会被自动释放，零定时器与订阅泄漏。

## 错误码全景（`CACHE_ERROR_CODES`）

`@sunx/cache` 独占 `SXC3xxx` 稳定错误码段。所有错误类均继承自 `CacheError` 并携带只读 `code` 与底层 `cause`（**日志与异常消息默认绝不拼接原始业务 Key**，防止敏感信息泄露）。业务分支判断请始终依据 `error.code` 或 `instanceof`，不要匹配英文消息文本：

| 错误码 | 常量名（`CACHE_ERROR_CODES.*`） | 错误类 | 附加属性 | 典型触发场景 |
|---|---|---|---|---|
| `SXC3000` | `CACHE_ERROR_CODES.Cache` | `CacheError` | `cause?` | 在已关闭的 `Cache` / `MemoryStore` 上执行操作、或 `getOrSet()` 检测到同 Key 重入死锁 |
| `SXC3001` | `CACHE_ERROR_CODES.Configuration` | `CacheConfigurationError` | `cause?` | 配置项非法、写入顶层 `undefined`、非法 TTL、`mget`/`mset`/`mdel` 入参结构非法、或 Store 未实现 `keys()` 却调用 `getKeys()` |
| `SXC3002` | `CACHE_ERROR_CODES.Key` | `CacheKeyError` | — | 逻辑 Key 或 Pattern 为空/非字符串/超过 `maxKeyLength`，或 `namespace` 包含 `:`、空白、`*`、`?` |
| `SXC3003` | `CACHE_ERROR_CODES.Store` | `CacheStoreError` | `operation`、`store`、`cause?` | L1 或 L2 Store 的读写删、枚举、清空操作失败（`store` 为 `"local"` 或 `"remote"`） |
| `SXC3004` | `CACHE_ERROR_CODES.Serialization` | `CacheSerializationError` | `operation`（`"serialize" \| "deserialize"`）、`cause?` | `CacheSerializer.serialize()` 返回非字符串或抛错，或 `deserialize()` 解析失败 |
| `SXC3005` | `CACHE_ERROR_CODES.Notifier` | `CacheNotifierError` | `operation`（`"subscribe" \| "publish" \| "unsubscribe" \| "reconnect"`）、`cause?` | Notifier 订阅、重连钩子注册失败，或在 `failures.onNotifyError: "throw"` 下广播发布失败 |

### 按稳定错误码分类处理示例

```ts
import {
  CACHE_ERROR_CODES,
  CacheError,
  CacheStoreError,
  CacheSerializationError,
} from "@sunx/cache";

try {
  await cache.set("session:42", payload, { ttl: 60_000 });
} catch (error) {
  if (error instanceof CacheStoreError) {
    logger.error("Cache store unavailable", error.cause, {
      code: error.code,       // "SXC3003"
      store: error.store,     // "local" | "remote"
      operation: error.operation,
    });
  } else if (error instanceof CacheSerializationError) {
    logger.error("Invalid cache payload", error.cause, {
      code: error.code,       // "SXC3004"
      phase: error.operation, // "serialize" | "deserialize"
    });
  } else if (error instanceof CacheError && error.code === CACHE_ERROR_CODES.Key) {
    // 业务侧 Key 格式不合法（"SXC3002"）
    throw new BadRequestError("Invalid cache key");
  } else {
    throw error;
  }
}
```

## 下一步

- [自定义缓存实战](./custom-cache) — 实战多 Token 独立缓存、SQLite 本地持久化缓存、强类型防穿透缓存与标签批量失效。
- [自定义驱动与契约测试](./custom-extensions) — 编写生产级 Redis `CacheStore`、`CacheNotifier`、压缩 `CacheSerializer`、自定义 `CacheObserver`，并用 `@sunx/cache/testing` 一键验证契约合规性。
- [返回架构与快速上手](./) — 回顾核心 API、单级快速接入与 `MemoryStore` 调优。
