# 架构性能与基准数据

Sunx 的高性能与低内存占用并非来自牺牲可读性的黑魔法，而是源于**把编译期能做完的工作绝不留到请求期、把热路径能省掉的堆分配和系统调用彻底消除**的架构原则。本文拆解各核心包的关键热路径设计与实测基准数据，并给出生产调优清单。

## 1. 零反射与编译期依赖图（`@sunx/core`）

传统 Node.js DI 框架普遍依赖 `reflect-metadata` 在运行期反射读取元数据、动态遍历原型链与模块树。Sunx 在 `@sunx/core` 中采取了完全不同的设计：

- **AOT 依赖图编译**：`ModuleCompiler` 在 `app.init()` 阶段一次性展开模块拓扑、可见性边界、循环依赖与作用域规则（拒绝 Singleton 捕获 Scoped），运行期不再做模块树搜索。
- **同步零 Promise 快路径**：`app.get(token)` 直接从编译好的单态 `InstanceEntry`（固定三字段 `{ state, value, promise }`，利于 JavaScriptCore 内联缓存 JIT 优化）同步读取已落定的 Singleton / Value，零微任务、零 Promise 分配。
- **按需分配与共享常量**：零依赖 Provider 共享同一个冻结空数组 `EMPTY_ARGS`；作用域中的 `pending` 异步集合仅在真正出现异步创建时懒初始化；`owned` 释放列表只登记确实实现了 `dispose()` / `Symbol.asyncDispose` / `Symbol.dispose` 的受管实例，防止高频无状态 Transient 导致内存增长。

### `@sunx/core` 实测基准数据

测试环境：**Bun 1.4.4** · **Intel Core i5-13400**（16 逻辑 CPU）· 预热后 5 次采样取中位数（脚本位于 `packages/core/bench/core.bench.ts`，可执行 `bun run bench` 复现）：

| 基准项 | 吞吐量（中位数） | 说明 |
|---|---:|---|
| Singleton 同步热读取（`app.get`） | **231M ops/s** | 单态缓存槽直接命中，零 Promise、零分配 |
| 100-Provider 轮询同步读取（`app.get`） | **127M ops/s** | O(1) `Map` 查找，无模块树回溯 |
| 1,000-Provider 轮询同步读取（`app.get`） | **115M ops/s** | 规模扩大 10 倍后吞吐几乎持平 |
| Singleton 异步热解析（`await app.resolve`） | **29.7M ops/s** | 贴近 Bun 原生 `await Promise.resolve()` 理论上限 |
| `EventBus.emit()`（10 个监听器） | **27.4M ops/s** | 扁平监听器分发，异常隔离无冗余包装 |

## 2. 零 JS 路由器与低分配 HTTP 管线（`@sunx/http`）

`@sunx/http` 在保留完整 DI、中间件、校验与优雅停机的前提下，将请求热路径逼近原生 `Bun.serve`：

- **原生 `Bun.serve` 静态路由编译**：启动阶段直接把全部 Controller 与全局前缀编译为 `Bun.serve({ routes })` 路由表，路径匹配与 `:param` 提取完全由 Bun 原生底层路由器执行，**零 JavaScript 路由树开销**。
- **同步路由快路径（`route.fast`）**：当路由无中间件、无输入校验 Schema 且非 `@Sse` 时，同步处理器直接返回 `Response`，彻底绕过 `async` 包装 Promise 与请求超时计时器；无自定义 `responseHeaders` 的 JSON/文本响应直接复用常量头，不再分配临时 `Headers`。
- **按需懒创建 `RequestContext`**：`query`（按 `?`/`#` 直接切片而不构造完整 `new URL()`）、`cookies`、`ip`、`state`、`scope` 与 `AbortController` 全部延迟到首次访问时才创建；静态路由共享冻结的 `EMPTY_PARAMS`。
- **零 Promise `RequestTracker` 与共享 250ms 粗粒度超时轮**：在途请求仅通过单一 `Set` 增删追踪（不再为每个请求分配 Promise 与 resolve 闭包）；请求超时 `< 1000ms` 使用精确 `.unref()` `setTimeout`，而常见的 `>= 1000ms` 超时（默认 `30_000ms`）全部登记到共享超时集合，由**单一 `.unref()` 250ms `setInterval`** 批量扫描，彻底消除高并发下每请求创建/销毁定时器的开销。
- **被动式 `ctx.onAbort()`**：注册中止回调时**不会**主动创建 `AbortController`，仅在必要时挂载单一入站 `request.signal` 监听；最后一个回调取消且未访问 `ctx.signal` 时立即摘除监听。
- **零克隆 `decodeBody()`**：输入校验解码请求体时默认直接消费 `request`，省去 `request.clone()` 带来的 2–3 倍内存拷贝；仅在路由显式开启 `preserveRawBody: true`（如 Webhook HMAC 验签场景）时才克隆请求体。
- **原地 `CookieJar.apply()`**：读取请求 Cookie 时按需惰性解析；下发 `Set-Cookie` 时优先直接向返回对象的 `response.headers` 原地 `append`，仅在遇到不可变响应头时才回退克隆 `Headers`。

### `@sunx/http` 相对原生 `Bun.serve` 基准表现

测试环境：**Bun 1.4.4** · **Intel Core i5-13400** · **oha 1.15.0** · 本机 loopback HTTP/1.1 keep-alive · 5 次采样 × 1.5s（预热 1s，同机交错采样，以同一次采样内相对原生 `Bun.serve` 的配对比值衡量，完整记录见 `packages/http/bench/RESULTS.md`，可执行 `bun run bench:http` 复现）：

| 工作负载 | 并发 `c = 10`（vs `Bun.serve`） | 并发 `c = 50`（vs `Bun.serve`） | 关键说明 |
|---|---:|---:|---|
| GET JSON | **99%** | **101%** | 同步快路径零多余 Promise，基本追平原生 |
| GET 路由参数（`/users/:id`） | **100%** | **99%** | 参数直接由 Bun 原生路由器提取 |
| POST JSON | **100%** | **99%** | 无克隆直接消费请求体 |
| GET + 3 层中间件 | **92%** | **97%** | 含完整 `HttpMiddleware` `next()` 洋葱模型与响应头写入 |

:::info 基准公平性说明

上述对比中，为匹配不含默认请求超时器的其他框架与原生 `Bun.serve`，`@sunx/http` 设置了 `timeout: 0`；请求处理器均返回相同的极小 JSON 且不包含数据库或外部 I/O。该指标衡量的是框架自身运行时开销，实际生产延迟仍由业务 I/O 主导。

:::

## 3. O(1) 缓存淘汰与 L1 快路径（`@sunx/cache`）

- **O(1) 稳态 LRU 淘汰**：`MemoryStore` 利用 `Map` 插入顺序维护 LRU，读取命中时通过 `delete + set` 刷新队尾。内部维护 `#expirableCount` 计数器：
  - 当缓存中没有任何带 TTL 的条目（`#expirableCount === 0`）时，读写零时钟调用，满容写入直接 O(1) 淘汰队头最旧条目。
  - 当存在带 TTL 条目时，满容写入只检查队头至多 `EVICTION_SWEEP_LIMIT = 64` 条最老记录以优先回收已过期条目，仍满则立即淘汰 LRU 队头，保证高水位写入严格 **O(1)**，不会退化为 O(N) 全表扫描。
- **`getOrSet()` L1 命中快路径**：在存在 L1 且当前 Key 没有在途 Singleflight 回源（`!this.#singleflight?.has(target)`）时，`getOrSet()` 直接读取 L1 并反序列化返回，**完全绕过 `Singleflight` Map 管理、`AsyncLocalStorage` 与 `KeyToken` 代际锁开销**。
- **批量单次时钟与零冗余复核**：`mget` / `mset` / `mdel` 与 `getWithTtl` 整批操作最多读取一次单调时钟 `performance.now()`；原生 `MemoryStore.keys()` 已做精确 Glob 过滤与去重，`Cache.getKeysByPattern()` 会直接跳过二次正则复核。

## 4. 低开销结构化日志管线（`@sunx/logger`）

生产环境高频日志最怕“级别被过滤却仍构造上下文与脱敏”。`@sunx/logger` 在 7 步管线的每一步都针对吞吐与内存做了精细优化：

- **零分配 Level Gate**：Stage 1 在读取 `AsyncLocalStorage`、调用 `contextProviders` 或构建 `LogEntry` 之前，先按顺序检查 `state.closed`、`transports.length === 0`、预计算的 `minTransportWeight`（所有传输器的最低接收级别权重）以及按包覆盖的 `packageLevels`。被过滤的 `debug` 日志在函数入口直接短路返回，**零堆分配**。
- **静态上下文预合并 + `__proto__` 特判 `defineProperty`**：`base` 与 `child()` 上下文在创建子 Logger 时即完成预合并；内部 `setProp()` 对所有常规属性执行普通直接赋值 `target[key] = value` 以保持 JavaScriptCore fast-property 内联缓存（IC），**仅当 `key === "__proto__"` 时才回退 `Object.defineProperty`** 防范原型污染。
- **单趟脱敏与惰性 `WeakSet`**：`createSanitizer()` 在单次深度优先遍历中同时完成敏感字段脱敏、深度/长度截断与循环引用检测；原始值、日期、正则、URL、二进制等叶子类型零 `WeakSet` 分配，仅在真正进入嵌套对象/数组时才惰性创建祖先集合；纯小写 ASCII 键名通过无正则字符码快路径直接 `O(1)` 命中 `fieldSet`。
- **均摊 CSPRNG 随机池**：W3C `traceId`（16 字节）与 `spanId`（8 字节）生成共用一块 4 KiB（`4096` 字节）`Uint8Array` 池，单次 `crypto.getRandomValues` 系统调用可服务约 **170 次 HTTP 请求**，并配合预计算 256 项 `HEX_TABLE` 转十六进制。
- **跨日边界缓存的 `FileTransport`**：按天轮转缓存当前自然日的 `[startMs, nextBoundaryMs)` 时间戳区间，热路径只需做一次整数比较，无需逐条 `new Date()` 格式化日期；写入经微任务合并批量落盘，兼顾顺序追加与 Windows 轮转安全。

## 5. 队列原子脚本与本地存储低 Syscall 设计

### `@sunx/queue`（`RedisQueueDriver`）

- **`EVALSHA` 预编译 Lua 脚本**：启动期预计算 `PROMOTE_DELAYED_LUA`、`START_JOB_LUA`、`ACK_JOB_LUA` 的 SHA-1 摘要，运行期优先发送 `EVALSHA` 节省脚本正文带宽，遇到 `NOSCRIPT` 时自动无缝回退 `EVAL` 并重新缓存。
- **单任务 2-RTT 原子执行周期**：
  1. 消费拉取后，**1 次 RTT** 通过 `START_JOB_LUA` 原子完成任务读取、递增 `attempt`、状态切换 `active`、写回 Hash 与累加活跃计数（或在任务已被移除时自动 `XACK` + `XDEL`）。
  2. 执行完毕后，**1 次 RTT** 通过 `ACK_JOB_LUA` 原子完成终态写回（或 `removeOnComplete` 删除）、基于 ZSET 的 `completedJobTtlMs` / `maxCompletedJobs` 有界淘汰、统计计数更新与 `XACK` + `XDEL`。

### `@sunx/storage`（`LocalStorageDriver`）

- **缓存根目录 `realpath` 与最小化软链校验**：根目录真实路径 `#realRoot` 首次解析后即缓存；逐段路径检查优先使用 `lstat`，**仅在目录段确为软链接时才调用 `realpath`**，大幅减少常规路径访问的系统调用次数。
- **字典序剪枝与早停 `list()`**：列举带目录前缀的 Key 时通过 `#resolveListStartDir` 直接跳至最深静态目录；遍历过程按严格字典序排序并结合 `cursor` 跳过、`delimiter` 目录折叠与 `limit` 达标立即早停，避免全目录树 `stat()`；对象 `etag` 基于 `size` 与 `mtimeMs` O(1) 生成，写入大文件无需全量读取计算哈希。

## 6. 生产调优检查清单

上线前建议逐项核对以下关键容量与超时参数，确保服务在高并发和异常流量下内存有界、停机可收敛：

| 子系统 | 关键配置项 | 默认值 | 生产调优建议 |
|---|---|---|---|
| **HTTP 超时与请求限制** | `HttpModuleOptions.timeout`、`server.idleTimeout`、`server.maxRequestBodySize` | `timeout: 30_000`ms | 为上传/导出等长耗时路由单独设置路由级 `timeoutMs`，避免拉高全局阈值；显式设置 `maxRequestBodySize` 防御超大请求体攻击 |
| **优雅停机预算层级** | `shutdown.drainDelay`、`shutdown.timeout`、`ApplicationOptions.closeTimeout` | `drainDelay: 0`、`shutdown.timeout: 10_000`ms | 必须满足 **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**；K8s 环境建议 `drainDelay` 设 `3_000`–`5_000`ms 供负载均衡摘流 |
| **内存缓存上限** | `MemoryStore` 的 `maxEntries`、`sweepIntervalMs`；多级缓存 `localBackfillTtl` | `maxEntries: 10_000`、`sweepIntervalMs: 0` | 按单条值平均体积估算 `maxEntries`；若缓存较大对象且短 TTL 为主，可开启 `sweepIntervalMs`（如 `60_000`ms）定期释放惰性过期内存 |
| **幂等与限流内存界** | `MemoryIdempotencyStore.maxEntries`、`MemoryRateLimitStore.maxKeys` | 均为 `10_000` | 多实例部署优先切换为 `@sunx/idempotency/redis` 与 `@sunx/resilience/redis`；单实例高流量场景结合内存配额合理设定上限，避免无限增长 |
| **Redis 队列历史有界化** | `RedisQueueDriver` 的 `removeOnComplete`、`maxCompletedJobs`、`completedJobTtlMs`、`maxDeadLetters` | `removeOnComplete: false`、`maxCompletedJobs: 10_000`、`completedJobTtlMs: 86_400_000`、`maxDeadLetters: 10_000` | 无需事后通过 `getJob()` 查询已完成任务的高吞吐队列建议直接开启 `removeOnComplete: true`；需保留排查窗口时适当收紧 `maxCompletedJobs` 与 `completedJobTtlMs` |
| **文件日志轮转与反压** | `FileTransport` 的 `rotate.maxSize`、`rotate.daily`、`rotate.maxFiles`、`highWaterMark`、`maxBufferBytes` | `highWaterMark: 64 KiB`、`maxBufferBytes: 16 MiB` | 容器直采 stdout 推荐仅用 `ConsoleTransport`；落盘部署务必同时配置 `maxSize`（如 `"50mb"`）、`daily: true` 与 `maxFiles`（如 `14`），并挂接 `onError` 监控反压丢弃 |
| **Prometheus 基数保护** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` 不限制 | 生产环境强烈建议配置 `maxSeries`（如 `10_000`–`50_000`）防止高基数动态标签撑爆内存；对字节类指标（如 `storage.operation.bytes`）覆盖专用 `histogramBuckets` |
