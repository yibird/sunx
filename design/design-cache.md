# @sunxjs/cache 设计文档

> 版本：1.0\
> 状态：设计稿\
> 目标：为 Sunx 框架提供统一、可扩展、支持多级缓存的缓存基础设施。

## 1. 项目目标

`@sunxjs/cache` 提供统一的缓存 API，屏蔽本地缓存、远程 KV
缓存以及不同缓存产品之间的差异。业务代码只依赖 `Cache`，不直接依赖
Redis、内存缓存或具体客户端。

核心目标：

-   同时支持本地缓存（L1）和远程缓存（L2）。
-   支持单层缓存和多级缓存组合。
-   提供稳定、语义清晰的
    `get`、`set`、`del`、`getOrSet`、`getTtl`、`delByPattern` 等 API。
-   通过 Store Adapter 和 Notifier Adapter
    支持用户自定义存储及失效通知机制。
-   提供 L1/L2 缓存失效传播，降低多实例部署中的数据陈旧风险。
-   支持 TTL、序列化、命名空间、并发回源合并、容量限制和生命周期管理。
-   核心包不强制依赖 Redis 客户端或其他第三方缓存产品。
-   与 `@sunxjs/core` 的 DI 和应用生命周期集成。

非目标：

-   不替代数据库事务，也不承诺缓存与数据库之间的强一致性。
-   不把缓存当作持久化存储。
-   第一版不实现通用分布式锁框架。
-   不在 HTTP 请求链路中执行 TypeScript 类型分析。
-   不把 Redis 专有命令泄漏到通用 `Cache` API。

## 2. 设计原则

1.  **统一抽象**：业务层只依赖 `Cache`。
2.  **适配器隔离**：存储、通知、序列化分别抽象。
3.  **本地优先读取**：多级模式先查 L1，再查 L2。
4.  **远程共享数据源**：L2 是多实例共享缓存；L1 是可丢弃的加速副本。
5.  **明确一致性语义**：默认最终一致，不宣称 Pub/Sub 能提供强一致性。
6.  **显式故障策略**：远程故障时是否回退到 L1 必须由配置和操作语义决定。
7.  **可控资源所有权**：只释放由当前模块拥有的资源。
8.  **按需依赖**：核心包不捆绑 Redis 客户端。
9.  **避免过度抽象**：第一版只实现真实需要的扩展点。
10. **可测试性**：核心逻辑可使用内存 Store、Fake Notifier
    和可控时钟独立测试。

## 3. 包结构与职责

建议采用以下包布局：

``` text
packages/
├── cache/
│   └── src/
│       ├── cache.ts
│       ├── cache-manager.ts
│       ├── cache-options.ts
│       ├── cache-store.ts
│       ├── cache-notifier.ts
│       ├── cache-serializer.ts
│       ├── cache-coordinator.ts
│       ├── cache-key.ts
│       ├── cache-errors.ts
│       ├── singleflight.ts
│       ├── stores/
│       │   └── memory-store.ts
│       ├── serializers/
│       │   └── json-serializer.ts
│       ├── internal/
│       │   ├── ttl.ts
│       │   ├── pattern.ts
│       │   └── clock.ts
│       └── index.ts
│
├── cache-redis/
│   └── src/
│       ├── redis-store.ts
│       ├── redis-notifier.ts
│       └── index.ts
│
└── cache-bun-redis/
    └── src/
        ├── bun-redis-store.ts
        ├── bun-redis-notifier.ts
        └── index.ts
```

### 3.1 `@sunxjs/cache`

负责：

-   `Cache` 公共 API。
-   多级缓存读写协调。
-   Store、Notifier、Serializer 契约。
-   内置 MemoryStore。
-   TTL 和 Key namespace 处理。
-   Singleflight。
-   缓存失效消息协议。
-   错误类型和生命周期。
-   与 `@sunxjs/core` 的模块注册集成（若 Core Module API 已稳定）。

不负责：

-   创建或管理具体 Redis 客户端。
-   实现 Redis Cluster 协议。
-   提供数据库查询能力。
-   提供分布式锁通用设施。
-   提供特定业务 Key 的定义。

### 3.2 Redis 适配器包

`@sunxjs/cache-redis` 负责基于用户提供的 Redis 客户端实现 Store 和
Notifier。不得强制创建独立 Redis
连接；默认使用用户传入的客户端。若适配器创建连接，必须明确资源所有权及关闭行为。

### 3.3 Bun Redis 适配器包

`@sunxjs/cache-bun-redis` 负责适配 Bun 原生 Redis 能力。API 以实际 Bun
版本提供的 Redis Client 能力为准，不得假定所有 Redis
命令、集群能力或订阅能力均可用。能力不足时应明确报告不支持，不得静默模拟。

## 4. 总体架构

``` text
Application / Service
        |
        v
      Cache
        |
        v
  CacheCoordinator
        |
        +-----------------------+
        |                       |
        v                       v
    L1 Store                L2 Store
  MemoryStore              RedisStore
        |                       |
        +-----------+-----------+
                    |
                    v
              CacheNotifier
          Redis Pub/Sub / Custom
```

职责说明：

-   `Cache`：稳定的业务 API。
-   `CacheCoordinator`：决定读取顺序、写入顺序、失效传播和故障策略。
-   `CacheStore`：单个存储后端的基础读写能力。
-   `CacheNotifier`：跨进程/实例传递失效事件。
-   `CacheSerializer`：统一值序列化。
-   `Singleflight`：同一进程内合并相同 Key 的并发回源任务。

`Cache` 不应直接暴露 L1/L2 内部对象。可通过诊断 API
暴露只读状态，但不允许业务代码绕过协调器直接写入某一层。

## 5. 公共 API

### 5.1 Cache

``` ts
export interface Cache {
  get<T>(key: string): Promise<T | undefined>;

  set<T>(
    key: string,
    value: T,
    options?: CacheSetOptions,
  ): Promise<void>;

  del(key: string): Promise<boolean>;

  has(key: string): Promise<boolean>;

  getOrSet<T>(
    key: string,
    factory: () => T | Promise<T>,
    options?: CacheSetOptions,
  ): Promise<T>;

  getTtl(key: string): Promise<number>;

  delByPattern(pattern: string): Promise<number>;

  clear(): Promise<void>;
}
```

所有 API 均为异步 Promise API，即使仅使用 MemoryStore
也保持一致，避免单层/多层模式切换导致业务代码变化。

### 5.2 Key 约束

-   Key 必须是非空字符串。
-   默认不对业务 Key 做隐式大小写转换或字符替换。
-   Key 经过 namespace 处理后，才传给 Store。
-   对超长 Key 可提供可配置校验；默认应给出清晰错误。
-   不允许把 `undefined` 作为缓存值。
-   `null` 是合法缓存值，必须与未命中区分。

### 5.3 TTL 约定

统一使用毫秒。

``` ts
export interface CacheSetOptions {
  /**
   * 生存时间，单位毫秒。
   * 未提供时使用 Cache 默认 TTL。
   * 0 表示永不过期。
   */
  ttl?: number;
}
```

约定：

  TTL        语义
  ---------- --------------------
  未提供     使用配置的默认 TTL
  `0`        永不过期
  正整数     指定毫秒数
  负数       参数错误
  非有限数   参数错误

默认 TTL 应由用户配置。框架不应擅自为所有业务规定固定
TTL。若没有配置默认
TTL，则默认不自动过期，或者在初始化时要求用户明确选择；实现时应在 API
文档中保持唯一、明确的行为，不能让不同 Store 各自决定。

### 5.4 get

``` ts
const user = await cache.get<User>('user:1001');
```

-   未命中返回 `undefined`。
-   缓存值为 `null` 时返回 `null`。
-   不应通过 truthy 判断缓存命中。
-   多级模式按 L1 → L2 顺序读取。
-   L2 命中后，按剩余 TTL 回填 L1。

### 5.5 set

``` ts
await cache.set('user:1001', user, { ttl: 60_000 });
```

-   统一序列化后写入 Store。
-   多级模式以 L2 成功写入作为写入成功的必要条件。
-   写入完成后清除当前节点 L1，并发布远程失效事件。
-   若配置为仅本地模式，则写入 L1 即可。
-   不应因 L1 写入失败而掩盖 L2 写入结果；需按明确的错误策略处理。
-   写入过程中应避免把尚未确认成功的数据作为可命中的 L1 值。

### 5.6 del

``` ts
const deleted = await cache.del('user:1001');
```

-   返回值表示协调器确认的远程/当前 Store 是否删除了目标 Key。
-   多级模式先使当前节点 L1 失效，再删除 L2，成功后发布失效事件。
-   删除远程失败时应抛出错误，不得假装删除成功。
-   对不存在的 Key 返回 `false`。

### 5.7 has

``` ts
const exists = await cache.has('user:1001');
```

-   `has` 表示 Key 是否存在，不应通过 `get` 的返回值 truthy 判断。
-   必须正确识别 `null`、`false`、`0`、空字符串等合法缓存值。
-   Store
    契约应提供明确的存在性语义，或通过不会混淆空值的内部结果类型实现。

### 5.8 getOrSet

``` ts
const user = await cache.getOrSet(
  'user:1001',
  () => userRepository.findById('1001'),
  { ttl: 60_000 },
);
```

要求：

-   先执行正常缓存读取。
-   缓存命中时不执行 factory。
-   缓存未命中时执行 factory。
-   同一进程内同一最终 Key 的并发调用合并为一次 factory 执行。
-   factory 抛错时不缓存结果，并将错误传递给调用方。
-   factory 返回 `undefined` 时默认不缓存，并应明确 API
    约定；推荐拒绝缓存 `undefined`，但仍将 `undefined` 返回调用方。
-   factory 返回 `null` 时允许缓存。
-   成功计算后调用统一 set 流程，保证 L1/L2 与通知行为一致。
-   Singleflight Map 必须在成功或失败后清理，避免内存泄漏。

分布式锁不是第一版必需能力。多实例在同一时刻发生缓存击穿时，可能各自执行一次
factory；可在后续提供可选的跨进程回源协调机制。

### 5.9 getTtl

``` ts
const ttl = await cache.getTtl('user:1001');
```

统一返回毫秒：

    返回值 含义
  -------- --------------------
     `> 0` 剩余 TTL
       `0` Key 不存在或已过期
      `-1` 永不过期

多级模式应以 L2 的 TTL 作为权威结果。L1 命中不能延长 L2 的有效期。具体
Store 的 TTL 精度可能低于毫秒，适配器应向上层转换为毫秒，并避免把已过期
Key 报告为正 TTL。

### 5.10 delByPattern

``` ts
await cache.delByPattern('user:*');
await cache.delByPattern('user:1001:*');
await cache.delByPattern('session:????');
```

采用 Glob 风格通配符：

  字符   含义
  ------ ------------------
  `*`    匹配任意数量字符
  `?`    匹配单个字符

要求：

-   返回删除的 Key 数量。
-   同时删除 L1 和 L2 中匹配的 Key。
-   发布可供其他节点清理 L1 的失效通知。
-   不允许将通配符模式直接传给 Redis `KEYS`。
-   Redis 适配器使用 `SCAN` 分批扫描，并使用 `UNLINK` 或批量 `DEL`
    删除。
-   必须限制每批扫描/删除数量，避免大批量操作阻塞服务。
-   Pattern 匹配应在统一 namespace 后执行，避免误删其他应用的数据。
-   对 Redis
    Cluster，适配器必须明确支持范围；若实现全节点扫描，应遍历所有主节点并汇总结果。
-   模式匹配语义应在 MemoryStore 与 RedisStore 之间保持一致。

通知消息不能只携带一个可能被不同适配器解释不同的原始模式。推荐消息携带规范化后的
pattern，并约定统一 Glob 语义；接收节点使用相同匹配器清理 L1。若 pattern
可能过宽或本地无法安全枚举，接收节点可以清空整个 L1
namespace，确保不漏删。

### 5.11 clear

`clear()` 只清理当前 Cache 实例所属 namespace，不得清空共享 Redis
数据库中的其他应用 Key。

多级模式下清理 L1、L2，并广播 namespace 级失效事件。清理操作可能影响大量
Key，应在文档中提示其成本。

## 6. Store Adapter

### 6.1 契约

建议内部统一存储字符串，序列化由 Cache 核心层处理。

``` ts
export interface CacheStore {
  get(key: string): Promise<string | undefined>;

  set(
    key: string,
    value: string,
    options?: CacheStoreSetOptions,
  ): Promise<void>;

  del(key: string): Promise<boolean>;

  has(key: string): Promise<boolean>;

  getTtl(key: string): Promise<number>;

  delByPattern(pattern: string): Promise<number>;

  /** 可选：按物理 Key 的 Glob 枚举；Redis 使用 SCAN + MATCH */
  keys?(pattern: string): Promise<readonly string[]>;

  clear(): Promise<void>;

  close?(): Promise<void>;
}

export interface CacheStoreSetOptions {
  /** 毫秒；0 表示永不过期 */
  ttl: number;
}
```

这是适配器契约的第一版建议。若某些后端无法高效实现 `has` 或
`delByPattern`，不应悄悄返回错误结果。

### 6.2 可选能力

不维护独立的 `CacheStoreCapabilities` 对象。能力直接由可选方法是否存在表达：

-   第一版要求实现核心读写、TTL、`delByPattern`、`clear` 方法。
-   `keys(pattern)` 是可选方法，用于 `Cache.getKeys()` /
    `getKeysByPattern()`；未实现时调用方明确报错，不静默降级。
-   Redis 等适配器实现 Key 枚举时必须使用 `SCAN` + `MATCH`，不得使用
    `KEYS`。

这样避免出现“声明支持但方法缺失”或“声明不支持但方法可用”的双重事实来源。

### 6.3 MemoryStore

功能：

-   Map 存储。
-   TTL 过期判断。
-   最大条目数。
-   LRU 淘汰。
-   惰性过期清理。
-   定期清理可选。
-   Pattern 删除。
-   关闭时释放清理任务。

要求：

-   不允许无限增长。
-   默认容量由配置决定。
-   对过期 Key 的读取必须视为未命中并清理。
-   LRU 更新策略应明确：读取命中时更新最近使用时间。
-   清理任务使用可控时钟和可关闭的调度器，避免测试挂起。
-   不得在每次 get 时扫描整个 Map。

建议使用 Map 的插入顺序实现基础
LRU：命中后删除再插入；容量超限时删除最早条目。若性能测试证明不满足需求，再考虑更复杂的数据结构。

### 6.4 RedisStore

职责：

-   将 CacheStore 操作映射到 Redis 命令。
-   使用 Redis TTL 命令时正确转换毫秒。
-   使用安全的批量扫描删除。
-   处理连接错误和 Redis 返回值。
-   不负责 L1 一致性协调。
-   不应将客户端特有对象暴露给 Cache 核心。

Redis Key 应采用统一 namespace 前缀。Redis Cluster 的 Pattern
删除必须明确处理集群节点扫描，不能把单节点 `SCAN` 误当作全局扫描。

### 6.5 自定义 Store

用户可实现 `CacheStore` 并注册到 Cache。需要提供：

-   完整接口类型导出。
-   最小自定义适配器示例。
-   Adapter Contract Test，供用户验证自定义实现。
-   对 TTL 单位、过期语义、Pattern 语义和 `clear` namespace
    范围的明确约定。

## 7. Notifier Adapter

### 7.1 契约

``` ts
export interface CacheInvalidationMessage {
  id: string;
  namespace: string;
  origin: string;
  keys?: string[];
  pattern?: string;
  clear?: boolean;
  createdAt: number;
}

export interface CacheNotifier {
  publish(message: CacheInvalidationMessage): Promise<void>;

  subscribe(
    handler: (
      message: CacheInvalidationMessage,
    ) => void | Promise<void>,
  ): Promise<() => Promise<void>>;

  close?(): Promise<void>;
}
```

约束：

-   `keys`、`pattern`、`clear` 应互斥，避免消息语义不明确。
-   单条消息应设置合理大小上限。
-   `id` 用于诊断和有限期去重。
-   `origin` 用于识别来源节点，但不能仅依赖 origin 去重。
-   收到自身消息时可忽略，因为本节点已经执行本地失效。
-   handler 应快速完成；不能在通知回调中执行数据库查询等重活。
-   订阅断开、重连必须有明确行为。

### 7.2 Redis Pub/Sub

Redis Pub/Sub 是第一版默认通知实现，但它是尽力投递：

-   订阅断开期间发布的消息可能丢失。
-   不提供持久化消息队列语义。
-   不保证跨节点严格顺序。
-   重连后无法自动补齐丢失消息。

因此，节点订阅恢复后必须清空本地 namespace 缓存，再继续信任
L1。通知处理失败或消息格式版本不兼容时，也应采取安全策略，优先清空本地缓存而不是继续返回可能过期的数据。

如果业务要求更高的通知可靠性，后续可提供 Redis Streams
或用户自定义可靠通知适配器，但不能把 Pub/Sub 描述成可靠消息系统。

## 8. 一致性模型

### 8.1 默认模型：Eventual Consistency

多级缓存默认采用最终一致性：

-   L2 是共享缓存的权威副本。
-   L1 是有 TTL 的本地副本。
-   写入/删除 L2 后发布失效事件。
-   其他实例收到事件后清除相应 L1。
-   事件丢失时，L1 TTL 限制最大陈旧时间。
-   节点订阅恢复时清空 L1。

必须在文档中说明：失效事件传播存在延迟窗口，Pub/Sub
也可能丢消息，因此无法保证瞬时一致。

### 8.2 读取流程

``` text
get(key)
  |
  v
L1 lookup
  | hit
  +--------------------> return value
  |
  | miss
  v
L2 lookup
  | miss
  +--------------------> return undefined
  |
  | hit
  v
calculate remaining L2 TTL
  |
  v
populate L1 with bounded TTL
  |
  v
return value
```

L1 回填 TTL：

``` ts
const localTtl = Math.min(
  configuredLocalTtl,
  remoteRemainingTtl,
);
```

规则：

-   L2 剩余 TTL 为正数时，L1 TTL 不得超过它。
-   L2 永不过期时，L1 使用配置的本地 TTL。
-   L2 剩余 TTL 已耗尽时，不回填 L1。
-   不能因为 L1 命中而续期 L2。
-   TTL 计算应使用单调时钟，避免系统时钟回拨影响本地过期判断。

### 8.3 写入流程

推荐流程：

1.  清除当前节点对应 L1。
2.  写入 L2。
3.  L2 成功后发布失效消息。
4.  其他节点收到消息后清除 L1。
5.  当前节点不主动把写入值放入 L1，后续读取从 L2 回填。

不直接广播新值的原因是减少消息载荷和多版本冲突，并保持"写入即失效"的简单语义。

并发边界：仅靠"先清 L1、写
L2、再发布事件"仍然存在并发窗口。例如，另一个请求可能在 L2 写入前读取旧
L2 并回填旧值。要降低这种竞态，可在本地对同 Key
读写使用短时协调/版本检查；但跨进程仍无法仅凭 Pub/Sub
获得强一致性。第一版必须通过测试覆盖本地并发窗口，并在设计中明确最终一致性边界。

### 8.4 删除流程

1.  清除当前节点 L1。
2.  删除 L2。
3.  L2 删除成功后发布失效消息。
4.  其他节点清除 L1。

若 L2 删除失败，操作抛出错误。当前节点 L1
已经清除是安全的；其他节点可能在通知未发布时保留旧值，最终由 TTL
兜底。可选地在失败时发布额外失效消息，但不能声称这能解决远程写入状态未知的问题。

### 8.5 失效消息处理

-   单 Key 删除：清除对应 L1 Key。
-   Pattern 删除：按统一 Glob 规则清理匹配项；无法安全处理时清空
    namespace L1。
-   Namespace 清空：清空该 namespace 的整个 L1。
-   重复消息：允许重复执行，操作必须幂等。
-   旧消息：可通过消息
    ID/版本信息诊断；不要仅凭时间戳拒绝可能仍有效的失效消息。
-   未知消息版本：清空本地 namespace，并记录诊断信息。

### 8.6 Strict 模式的定位

严格模式不应在第一版承诺实现。真正的强一致读写需要远程协调、版本校验或集中式读取，单纯关闭
L1 或使用 Pub/Sub 并不等于完整的强一致性协议。

后续若实现，可定义为"绕过 L1
的远程读取模式"或更精确的读写一致性策略，并明确它提供的保证。不要简单使用
`strict` 名称却没有可验证的语义。

## 9. 错误与降级策略

不要用一个笼统的 `fallback` 开关掩盖读、写、通知等不同失败语义。

建议把错误策略拆分为明确选项：

``` ts
export interface CacheFailureOptions {
  /** 远程读取失败时的行为 */
  onReadError?: 'throw' | 'miss';

  /** 远程写入失败时的行为 */
  onWriteError?: 'throw';

  /** 失效通知发布失败时的行为 */
  onNotifyError?: 'throw' | 'log';
}
```

第一版推荐默认：

-   Read error：`throw`。若配置 `miss`，必须明确这是可能返回旧 L1
    或触发回源的降级行为。
-   Write error：`throw`，不允许静默成功。
-   Notify error：可选择 `throw`
    或记录错误；若选择记录错误，必须接受其他实例 L1 依赖 TTL 过期。
-   本地 Store 错误：记录并按对应操作语义处理；不能把 L1 失败伪装成 L2
    成功失败。

错误类型建议：

``` ts
export class CacheError extends Error {}
export class CacheStoreError extends CacheError {}
export class CacheSerializationError extends CacheError {}
export class CacheNotifierError extends CacheError {}
export class CacheConfigurationError extends CacheError {}
```

错误应保留 `cause`，并携带操作名称、Store 标识和脱敏后的 Key
信息。避免日志泄露 session、token 等敏感 Key。

## 10. 序列化

### 10.1 Serializer 契约

``` ts
export interface CacheSerializer {
  serialize(value: unknown): string | Promise<string>;

  deserialize<T>(value: string): T | Promise<T>;
}
```

第一版可要求同步实现以减少复杂度；若支持异步
Serializer，则所有路径必须一致地 await，不能出现部分 API
同步、部分异步的行为差异。推荐第一版采用同步接口。

默认 `JsonCacheSerializer`。

JSON 的限制必须在文档中说明：

-   `Date` 读取后通常变为字符串。
-   `Map`、`Set`、`BigInt` 需要定制处理。
-   `undefined` 不适合作为顶层缓存值。
-   循环引用无法直接 JSON 序列化。
-   不支持函数、Symbol 等运行时值。

不要默认使用 `eval`、`Function` 或不安全反序列化。

## 11. Namespace 与 Key 管理

配置：

``` ts
export interface CacheOptions {
  namespace?: string;
}
```

示例：

``` ts
const cache = createCache({
  namespace: 'sunx',
});
```

最终 Key 例如：

``` text
sunx:user:1001
sunx:session:abc
sunx:product:100
```

要求：

-   namespace 只应用一次，避免重复前缀。
-   namespace 应参与失效通知隔离。
-   `clear()` 只清理当前 namespace。
-   Pattern 删除只能匹配当前 namespace 内的 Key。
-   对 namespace 分隔符、转义和空值制定统一规则。
-   适配器内部应区分逻辑 Key 与物理 Key，避免重复拼接前缀。

## 12. 配置设计

建议配置形态：

``` ts
export interface CacheModuleOptions {
  namespace?: string;

  defaultTtl?: number;

  serializer?: CacheSerializer;

  local?: {
    enabled: boolean;
    store?: CacheStore;
    maxEntries?: number;
    defaultTtl?: number;
    maxTtl?: number;
  };

  remote?: {
    enabled: boolean;
    store: CacheStore;
  };

  consistency?: {
    mode?: 'eventual';
    notifier?: CacheNotifier;
    localTtl?: number;
    onReconnect?: 'clear-local';
  };

  singleflight?: {
    enabled?: boolean;
  };

  failures?: CacheFailureOptions;
}
```

这只是配置草案。最终实现应避免让用户同时配置多个互相矛盾的
TTL。建议明确：

-   `defaultTtl`：业务写入未指定 TTL 时的默认 TTL。
-   `local.defaultTtl` 或 `consistency.localTtl`：L1 回填 TTL 上限。
-   显式 `set(..., { ttl })`：L2 TTL。
-   L1 回填 TTL：`min(L1 上限, L2 剩余 TTL)`。

配置校验：

-   多级模式必须配置 remote Store。
-   若启用多实例 L1 一致性，必须配置 Notifier，或明确选择仅依赖短 TTL
    的弱一致模式。
-   `local.maxEntries` 必须为正整数。
-   TTL 不得为负数或非有限数。
-   `clear` 和 `delByPattern` 的 namespace 范围必须确定。
-   不支持的能力在初始化时尽早报错。

## 13. 与 `@sunxjs/core` 集成

目标使用体验：

``` ts
import { Cache } from '@sunxjs/cache';

export class UserService {
  constructor(
    private readonly cache: Cache,
  ) {}

  async getUser(userId: string) {
    return this.cache.getOrSet(
      `user:${userId}`,
      () => this.userRepository.findById(userId),
      { ttl: 60_000 },
    );
  }
}
```

模块注册 API 示例：

``` ts
CacheModule.forRoot({
  namespace: 'sunx',
  local: {
    enabled: true,
    maxEntries: 10_000,
    defaultTtl: 30_000,
  },
  remote: {
    enabled: true,
    store: redisStore,
  },
  consistency: {
    mode: 'eventual',
    notifier: redisNotifier,
  },
});
```

注意：此 API 是设计示意，必须与 `@sunxjs/core` 最终 Module/Provider API
对齐，不要为了 Cache 单独发明一套 DI 注册语法。

生命周期：

-   初始化时校验配置和 Store 能力。
-   初始化 L1/L2 Store。
-   建立 Notifier 订阅。
-   订阅成功后才允许依赖跨实例一致性的 L1 命中。
-   订阅重连后清空本地 namespace。
-   应用关闭时先取消订阅，再关闭由模块拥有的资源。
-   对用户传入且共享的 Redis Client，默认不负责关闭。
-   close 必须幂等。

## 14. 性能设计

-   高频 Key 查找使用 Map。
-   不在每次读取时扫描全量本地缓存。
-   MemoryStore 过期清理采用惰性清理 + 有界周期清理。
-   LRU 操作保持 O(1)。
-   Singleflight 仅在同一进程、同一 Cache 实例内合并。
-   Redis Pattern 删除采用游标扫描和批量删除。
-   失效通知尽量使用紧凑消息。
-   避免每个请求都创建不必要的闭包、定时器或连接。
-   避免每个 Key 建立独立定时器。
-   对大批量 Pattern 删除设置批次大小和最大处理时间/数量配置。
-   序列化开销应通过基准测试评估。
-   不在请求路径中执行昂贵的全量诊断或类型分析。

## 15. 可观测性

第一版可提供可选事件钩子或 Metrics Adapter，不强制依赖特定监控系统。

建议指标：

-   `cache_hit_total`：命中数，按 L1/L2 区分。
-   `cache_miss_total`：未命中数。
-   `cache_operation_duration`：操作耗时。
-   `cache_error_total`：错误数，按操作/Store 分类。
-   `cache_eviction_total`：L1 淘汰数。
-   `cache_invalidation_received_total`：收到的失效通知数。
-   `cache_invalidation_publish_error_total`：通知发布失败数。
-   `cache_singleflight_join_total`：加入已有回源任务的请求数。
-   `cache_pattern_delete_keys_total`：Pattern 删除 Key 数。

标签必须限制基数。禁止将原始 Key、用户 ID 等高基数字段作为默认 Metrics
标签。

## 16. 测试策略

### 16.1 公共 API 测试

-   get 命中和未命中。
-   正确缓存 `null`、`false`、`0`、空字符串。
-   set 默认 TTL、显式 TTL、永不过期。
-   del 存在和不存在的 Key。
-   has 对各种 falsy 值的行为。
-   getTtl 的正数、0、-1 语义。
-   getOrSet 命中不执行 factory。
-   getOrSet 并发请求只执行一次 factory。
-   factory 抛错不缓存结果。
-   factory 返回 undefined 的约定。
-   delByPattern 的 `*`、`?` 和边界情况。
-   clear 只影响当前 namespace。

### 16.2 Store Contract Tests

同一套契约测试必须应用于：

-   MemoryStore。
-   RedisStore。
-   BunRedisStore。
-   FakeStore。
-   用户自定义 Store 示例。

### 16.3 多级缓存测试

-   L1 命中时不访问 L2。
-   L1 未命中、L2 命中时回填 L1。
-   L1 回填 TTL 不超过 L2 剩余 TTL。
-   L2 未命中时不回填 L1。
-   set 后当前节点 L1 失效。
-   del 后当前节点 L1 失效。
-   远程失效消息到达后其他节点 L1 失效。
-   重复消息幂等。
-   Pattern 消息正确清理本地缓存。
-   clear 消息清理当前 namespace。
-   Notifier 断线重连后清空 L1。
-   通知发布失败时符合配置策略。
-   L2 读写失败时符合错误策略。
-   并发读写竞态测试。
-   两个 Cache 实例模拟两个服务节点。

### 16.4 Redis 集成测试

-   TTL 单位和精度。
-   SCAN 分页。
-   Pattern 删除批处理。
-   大量 Key 删除。
-   Redis 连接断开和恢复。
-   Pub/Sub 订阅重连。
-   Cluster 行为（若宣称支持）。
-   不使用 KEYS 命令。

### 16.5 性能测试

至少比较：

-   MemoryStore get/set。
-   L1 命中与 L2 命中。
-   多级缓存读取开销。
-   Singleflight 合并效果。
-   MemoryStore 在容量上限附近的吞吐。
-   Pattern 删除不同 Key 数量下的耗时。
-   序列化/反序列化开销。

性能测试必须使用可重复的数据规模和环境说明，不应只给出单次运行结果。

## 17. 实施阶段

### P0：核心缓存能力

-   Cache 公共 API。
-   CacheStore 契约。
-   MemoryStore。
-   JSON Serializer。
-   TTL 语义。
-   namespace。
-   get/set/del/has/getTtl。
-   getOrSet 和进程内 Singleflight。
-   clear。
-   基础测试。

### P1：远程缓存与多级缓存

-   RedisStore Adapter。
-   L1/L2 读写协调。
-   L2 TTL 驱动 L1 回填 TTL。
-   写入和删除失效流程。
-   CacheNotifier 契约。
-   Redis Pub/Sub Notifier。
-   两实例一致性测试。
-   断线重连清空 L1。

### P2：生产能力完善

-   delByPattern。
-   SCAN 分批删除。
-   Redis Cluster 支持评估和实现。
-   LRU 和容量管理。
-   TTL Jitter。
-   Metrics/诊断。
-   故障策略细化。
-   自定义 Adapter Contract Test。

### P3：增强能力

-   更可靠的通知机制（如 Streams Adapter）。
-   可选分布式回源协调。
-   更完善的版本/代际失效机制。
-   严格读取策略（明确保证后再命名和发布）。
-   基准测试和性能优化。

## 18. AI Agent 实施约束

开发过程中必须遵循：

1.  先阅读仓库现有 `AGENTS.md`、包结构、Core Module/DI API 和测试规范。
2.  优先复用仓库已有的错误类型、生命周期、Logger、配置和测试设施。
3.  不要擅自引入第二套 DI 或生命周期系统。
4.  不要在核心包中直接依赖 Redis 客户端。
5.  不要使用 Redis `KEYS` 命令实现 Pattern 删除。
6.  不要声称 Pub/Sub 可以保证强一致或可靠投递。
7.  不要让 L1 TTL 超过对应 L2 的剩余 TTL。
8.  不要在远程写入失败时静默返回成功。
9.  不要将 `null` 与缓存未命中混为一谈。
10. 不要把 `getOrSet` 的 Singleflight Map 永久保留。
11. 不要在每个 Key 上创建独立定时器。
12. 不要关闭非本模块拥有的用户共享连接。
13. 不要为了抽象而引入无实际需求的复杂继承层次。
14. 所有公开 API、配置项和错误语义必须有类型、文档和测试。
15. 每个阶段完成后运行项目规定的 typecheck、lint、unit test 和 build。
16. 新增依赖前说明必要性，并优先使用 Bun 原生能力或已有依赖。
17. 若仓库当前 API
    与本设计示例冲突，以已确定的仓库架构为准，并先说明差异，不得擅自大规模改造。

## 19. 第一版验收标准

第一版至少满足：

-   业务只需注入 `Cache` 即可完成常见缓存操作。
-   MemoryStore 可以独立工作。
-   用户可通过 CacheStore 实现自定义后端。
-   Redis 适配器不污染核心包依赖。
-   L1/L2 读取顺序和 TTL 回填行为正确。
-   `getOrSet` 在单进程并发下合并回源。
-   `delByPattern` 不使用 Redis `KEYS`。
-   多实例通过 Notifier 传播失效事件。
-   Notifier 断线恢复后清空 L1。
-   对最终一致性窗口和 Pub/Sub 丢消息有明确文档说明。
-   资源关闭遵循所有权规则。
-   公共 API、错误语义、配置和测试完整。
-   所有核心功能具备单元测试和必要的集成测试。

------------------------------------------------------------------------

## 20. 关键架构决策摘要

  决策                结论
  ------------------- -------------------------------------
  核心包名称          `@sunxjs/cache`
  远程 Redis 适配器   `@sunxjs/cache-redis`
  Bun Redis 适配器    `@sunxjs/cache-bun-redis`
  统一业务入口        `Cache`
  存储抽象            `CacheStore`
  通知抽象            `CacheNotifier`
  序列化抽象          `CacheSerializer`
  默认本地缓存        MemoryStore
  默认一致性模型      Eventual Consistency
  跨实例失效通知      Redis Pub/Sub Adapter
  Pattern 删除        Glob 语义，Redis 使用 SCAN 分批处理
  并发回源            进程内 Singleflight
  默认序列化          JSON
  TTL 单位            毫秒
  未命中              `undefined`
  合法空值            `null`
  严格一致性          第一版不承诺
  资源释放            仅释放模块拥有的资源

**最终定位：`@sunxjs/cache`
是一套可组合、可扩展、支持多级缓存和跨实例失效传播的缓存基础设施，而不是对某个
Redis 客户端的简单封装。**
