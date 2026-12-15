# @sunxjs/cache 兼容性说明

**状态：pre-1.0。当前不承诺 semver。**

## 公共入口

只有 `packages/cache/index.ts` 是公共 API；`src/` 深路径与 `Cache` 构造参数不属于稳定契约。公共运行时导出由 `test/public-api.test.ts` 固定：`Cache`、`createCache`、`CacheModule`、`MemoryStore`、`JsonCacheSerializer` 和错误类型。

## 配置契约

- `namespace` 默认空；非空时必须是字符串，且不能包含 `:`、空白字符或 Glob 通配符 `*` / `?`。
- `defaultTtl` 默认 `0`（永不过期），单位毫秒。`set` 的 `ttl` 覆盖默认值。
- `maxKeyLength` 默认 1024，同时约束逻辑 Key 和 Pattern。
- 默认启用本地缓存；没有自定义 `local.store` 时创建由 Cache 拥有的 `MemoryStore`。
- `remote.enabled` 默认由是否提供 `remote.store` 决定；启用时必须提供 Store。
- `local.defaultTtl` 定义 L1 回填上限，默认 30,000ms；`consistency.localTtl` 为历史兼容别名（推荐优先使用 `local.defaultTtl`），同时设置时二者必须相等。
- 多级缓存没有 Notifier 时允许运行，但 L1 失效只能依赖 TTL，文档明确为弱一致。
- 失败策略默认：`onReadError: "throw"`、`onWriteError: "throw"`、`onNotifyError: "log"`。
- 观测钩子支持 `observer` 与 `observers`（可同时提供，按 `observer` 在前、`observers` 依次在后的顺序合并触发），单个观测器的同步异常或异步拒绝均相互隔离。

## TTL 与 Key 语义

- TTL 单位毫秒；`0` 永不过期，负数/非有限数报错。
- `getTtl`：`>0` 剩余 TTL，`0` 不存在/过期，`-1` 永不过期。
- `get` 未命中 `undefined`；`null`/`false`/`0`/空字符串都是有效缓存值。
- `set` 拒绝顶层 `undefined`；`getOrSet` 的 factory 返回 `undefined` 时不缓存。
- `mget(keys)` / `mset(entries, options?)` / `mdel(keys)` 提供批量读写删能力：全量校验并去重后执行，多级写/删通过单条（或按 1,024 上限分片的）`CacheInvalidationMessage` 广播失效。
- Pattern 使用迭代式双指针 Glob：`*` 任意字符序列（含换行符与 Unicode 辅助平面字符），`?` 任意单个 Unicode 码点（代理对计作 1 个字符）；Store 收到 namespace 后的物理 Pattern。
- `getKeys()` / `getKeysByPattern(pattern)` 返回当前 namespace 的逻辑 Key；多级模式以 L2 为权威，不混入只在 L1 的陈旧 Key。顺序不保证。
- Key 枚举依赖 Store 的可选 `keys(pattern)` 能力。缺失时抛 `CacheConfigurationError`，枚举失败抛 `CacheStoreError`，不受 `onReadError: "miss"` 影响；不会退化为只返回 L1 的部分结果。
- `clear` 有 namespace 时使用 namespace 范围删除，不调用共享 Store 的全量 `clear()`。

## Store 契约

- Store 值统一为字符串；默认 `createCache()` 只接受 JSON 值。`Date` 请先转为字符串，`Map` / `Set` 请显式转换；默认序列化器只写普通数据属性，不接受 getter。普通 DTO 接口无需声明索引签名；需要保留富类型时传入 `CacheSerializer<Value>`。读取旧记录不会将字符串还原为 `Date`。
- Store 收到 namespace 处理后的物理 Key。
- `getTtl` 必须返回毫秒语义；已过期 Key 不得返回正 TTL。
- `keys?()` 是可选方法，返回物理 Key；实现应支持 Glob pattern，Redis 应使用 SCAN/MATCH。
- `mget?()`、`mset?()`、`mdel?()` 与 `getWithTtl?()` 均为可选性能增强方法：`Cache` 在 Store 实现这些方法时自动走原生批量调用或单次 RPC 回填，未实现时透明退化到单键并发/串行逻辑。
- 第一版要求实现除可选方法（`keys?`、`mget?`、`mset?`、`mdel?`、`getWithTtl?`、`close?`）外的完整方法；能力判断只依据方法是否存在，不维护额外的 capabilities 对象。
- 用户传入的 Store 默认不由 Cache 关闭；仅当显式配置 `local.ownsStore: true` 或 `remote.ownsStore: true` 时由 `Cache.close()` 关闭。Cache 自己创建的默认 `MemoryStore` 始终由 Cache 关闭。
- 实现 `delByPattern` 时不得使用 Redis `KEYS`；Redis 适配器应使用 SCAN/UNLINK 或等价安全机制。

## Notifier 契约

- 消息固定 `version: 1`，并携带 `id`、`namespace`、`origin`、`createdAt`。
- `keys`、`pattern`、`clear` 严格三选一；收到自身 origin 跳过；重复消息必须幂等。
- 订阅恢复时若 Notifier 提供 `onReconnect`，Cache 会清空当前 namespace 的 L1。
- 消息无效/不兼容或本地失效处理失败时，Cache 的安全策略是清空当前 namespace 的 L1。
- Pub/Sub 是尽力投递；不承诺强一致、严格顺序或断线消息补偿。
- 用户传入的 Notifier 默认不由 Cache 关闭；显式配置 `consistency.ownsNotifier: true` 时由 `Cache.close()` 关闭。

## 一致性与生命周期

- 默认多级模型为最终一致；L2 是共享权威副本，L1 是可丢弃副本。
- 同一 Cache 实例内，L2 回填和 `getOrSet` factory 结果受 Key/namespace 代际与 L1 写队列保护：显式 set/del、范围失效或通知发生后，旧回填/旧 factory 结果不会覆盖新值。读可以返回与写并发的旧值，但不能把旧值重新写入 L1。
- 该保护只覆盖当前实例；远端写入顺序、跨实例并发以及 `clear` 与远端写竞争仍遵循 Store/通知的最终一致性。
- 写入顺序：清 L1 → 写 L2 → 发布失效。当前节点不把新值主动放入 L1。
- 远程写入失败必须抛出，不能静默成功；通知失败可按配置记录或抛出。
- `CacheModule.forRoot()` / `forRootAsync()` 是普通 Core Module + Provider，`forRootAsync()` 调用时即刻校验外层对象及 `useFactory` / `imports` / `inject` 类型。需要注入 `Cache` 的模块必须导入同一个 DynamicModule。
- **迁移**：`CacheModule.register()` 已移除，请替换为 `CacheModule.forRoot()`；参数与返回值语义不变。
- `app.stop()` / `app.close()` 会触发 `Cache.onApplicationShutdown()` / `onModuleDestroy()` / `dispose()`，`Cache` 同时实现标准 `[Symbol.asyncDispose]()`（支持 `await using`），`app.init()` / `app.start()` 失败回滚时也会自动释放订阅与托管资源；`close()` 幂等且不重复上报观测事件，先取消订阅，再关闭自己拥有的资源。

## 错误类型

`CacheError`、`CacheConfigurationError`、`CacheKeyError`、`CacheStoreError`、`CacheSerializationError`、`CacheNotifierError`。错误对象保留 `cause`，Store 错误携带操作名和 store 标识；不要在日志中默认打印原始业务 Key。

## 未包含能力

Redis Store/Notifier、Bun Redis 适配器、分布式锁、严格一致性模式、可靠通知（Streams）和 Metrics Adapter 尚未在第一版核心包中提供。Store/Notifier 契约测试由 `@sunxjs/cache/testing` 提供；相关适配器应作为独立包实现，不向 `@sunxjs/cache` 增加第三方运行时依赖。
