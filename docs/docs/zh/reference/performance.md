# 架构性能与基准数据

Sunx 的高性能与低内存占用并非来自牺牲可读性的黑魔法，而是源于**把编译期能做完的工作绝不留到请求期、把热路径能省掉的堆分配和系统调用彻底消除**的架构原则。本文拆解各核心包的关键热路径设计与实测基准数据，并给出生产调优清单。

## 1. 零反射与编译期依赖图（`@sunxjs/core`）

传统 Node.js DI 框架普遍依赖 `reflect-metadata` 在运行期反射读取元数据、动态遍历原型链与模块树。Sunx 在 `@sunxjs/core` 中采取了完全不同的设计：

- **AOT 依赖图编译**：`ModuleCompiler` 在 `app.init()` 阶段一次性展开模块拓扑、可见性边界、循环依赖与作用域规则（拒绝 Singleton 捕获 Scoped），运行期不再做模块树搜索。
- **同步零 Promise 快路径**：`app.get(token)` 直接从编译好的单态 `InstanceEntry`（固定三字段 `{ state, value, promise }`，利于 JavaScriptCore 内联缓存 JIT 优化）同步读取已落定的 Singleton / Value，零微任务、零 Promise 分配。
- **按需分配与共享常量**：零依赖 Provider 共享同一个冻结空数组 `EMPTY_ARGS`；作用域中的 `pending` 异步集合仅在真正出现异步创建时懒初始化；`owned` 释放列表只登记确实实现了 `dispose()` / `Symbol.asyncDispose` / `Symbol.dispose` 的受管实例，防止高频无状态 Transient 导致内存增长。

### `@sunxjs/core` 实测基准数据

历史测试环境：**Bun 1.4.4** · **Intel Core i5-13400**（16 逻辑 CPU）· 预热后 5 次采样取中位数。数据仅代表旧运行时，不代表当前要求 Bun `>=1.5.0` 的 HTTP 包。原 Core 基准脚本位于 `packages/core/bench/core.bench.ts`（`bun run bench`）；结果尚未在 Bun 1.5 上复测。

| 基准项 | 吞吐量（中位数） | 说明 |
|---|---:|---|
| Singleton 同步热读取（`app.get`） | **231M ops/s** | 单态缓存槽直接命中，零 Promise、零分配 |
| 100-Provider 轮询同步读取（`app.get`） | **127M ops/s** | O(1) `Map` 查找，无模块树回溯 |
| 1,000-Provider 轮询同步读取（`app.get`） | **115M ops/s** | 规模扩大 10 倍后吞吐几乎持平 |
| Singleton 异步热解析（`await app.resolve`） | **29.7M ops/s** | 贴近 Bun 原生 `await Promise.resolve()` 理论上限 |
| `EventBus.emit()`（10 个监听器） | **27.4M ops/s** | 扁平监听器分发，异常隔离无冗余包装 |

## 2. Segment Trie 路由与低分配 HTTP 管线（`@sunxjs/http`）

`@sunxjs/http` 在启动时准备路由表和校验逻辑。对于响应状态映射，运行时只编译显式状态或方法默认状态对应的 Schema，OpenAPI 仍能读取完整映射。启动耗时与请求吞吐应分开测量。

- **Bun 原生路由表 + JS Segment Trie 双层路由**：启动时把“规范 ASCII 静态路径”与“同 Method 下不与其他动态路由重叠的 `:param` 路径”直接注册进 `Bun.serve({ routes })`，由 Bun 原生（Rust）路由器完成匹配与参数提取，请求不再经过 JS 的 `request.url` 读取、路径切分与匹配；重叠参数、`*` 通配、非 ASCII 路径以及 Method 不一致的请求（如 HEAD 走 GET 处理器）自动回落 `fetch` 与 JS 匹配器。JS 侧静态路由使用每 Method 独立的 `Map`，动态路由使用按 Method 分片的 Segment Trie（共享 `Int32Array` 段偏移缓冲、单子静态节点 `onlyKey` 直比），2,500 条动态路由下比线性扫描快 **111.5×–152.4×**。`app.inject()` 和 `server.fetch()` 走 JS 分派，不经过 TCP 解析。属性测试和回环测试核对覆盖到的优先级、解码、HEAD 和排空场景。测量时应分开报告原生命中和 JS 回退，不要将匹配器微基准直接换算成 HTTP 吞吐。
- **三层特化原生处理器、零 `#private` FTL 逃逸分析与单槽融合中间件**：启动期按路由特性编译专用原生处理器（Tier 1 零参快路由直接 `rawHandler.call(controller)` 跳过 `RequestContext` 与包装闭包；Tier 2 快路由在编译期按同步函数与 `AsyncFunction` 拆分独立 `FunctionExecutable` 避免 JSC 内联缓存多态退化——同步路由内联 `ctx._bag === undefined` 零开销关闭，异步路由免 `try/catch` 与 `instanceof Response` 并通过每路由独立 `Tier2SettleSlot` 池内联递减追踪计数；Tier 3 无超时中间件路由将 `ChainSlot` 与 `AsyncSettleSlot` 融合为单个每路由 `FusedChainSlot`，对 `AsyncFunction` 中间件跳过冗余 `try/catch` 与 `Promise.resolve` 包装并直接调用控制器终端）。核心热路径类（`RequestContext`、`HandlerInput`、`HttpDispatcher`、`RequestTracker`、`RequestSettlement`）全部采用普通单态内联字段替代 ES `#private` 字段与私有品牌检查，并将可选 `params`/`remoteAddress` 迁入惰性 `ContextBag`，使 `RequestContext` 收缩至 6 个内联槽位并触发 JavaScriptCore FTL 标量替换（escape analysis）。
- **共享 `RouteContextTemplate` 与单态 `_isTpl` 构造快路径**：每条路由在启动期共享不可变模板对象（持有 `route`、`method`、`path`、`moduleRef`、`serverRef`、`trustedProxies`、`dynamicMethod`、`tracker`），`RequestContext` 构造函数用 `_isTpl === true` 替代 `instanceof` 原型链遍历，且在原生路由构建期本地捕获 `RequestContext` 消除跨 ESM 模块活绑定解引用；未触碰任何惰性状态时内联完成关闭并跳过 Cookie/Scope/Abort 清理。
- **三态惰性在途追踪 + 墙钟锚定 250ms 分桶超时轮**：在途异步请求通过 `RequestContext._trackIdx` 三态设计（`-2` 闲置 / `-1` 仅 O(1) 计数，**零数组写入与零 JSC 分代 GC 写屏障** / `>= 0` 仅在触碰 `scope`/`signal`/`onAbort` 时按需登记进 `#activeList`）兼顾精确 `activeRequests`/排空/中止语义与高并发零晋升开销；`< 1000ms` 超时使用精确 `.unref()` `setTimeout`，显式配置的 `>= 1000ms` 超时（请求超时默认 `0`，即关闭）登记至以真实墙钟锚定的 250ms 分桶时间轮，取消为 O(1) 槽位池归还（带回调 token 防误杀），10,000 条在途请求下 `tick()` 维护较旧 `Set` 全扫提速 **468.5×**，多拍卡顿后单次 `tick()` 自动追赶。
- **零常驻解析器开销与按需内置模块加载**：`@sunxjs/transform` 懒加载 `oxc-parser` 并为纯零参顶层类提供词法安全快路径，库源码标注 `// @sunxjs/transform-ignore`；`@sunxjs/core` 仅在调用 `loadConfig()` 时动态加载 `node:fs/promises` 与 `node:path`，大幅降低默认启动时间与 Ready/Peak RSS。
- **被动式 `ctx.onAbort()`**：注册中止回调时**不会**主动创建 `AbortController`，仅在必要时挂载单一入站 `request.signal` 监听；最后一个回调取消且未访问 `ctx.signal` 时立即摘除监听。
- **零克隆 `decodeBody()`**：输入校验解码请求体时默认直接消费 `request`，省去 `request.clone()` 带来的 2–3 倍内存拷贝；仅在路由显式开启 `preserveRawBody: true`（如 Webhook HMAC 验签场景）时才克隆请求体。
- **不可变安全 `CookieJar.apply()`**：读取请求 Cookie 时按需惰性解析；无待写 Cookie 时零开销原样透传 `Response`；有待写 `Set-Cookie` 时始终基于新 `Headers` 构造新 `Response`，彻底杜绝共享/缓存 `Response` 实例跨请求泄漏 `Set-Cookie`。

### `@sunxjs/http` 相对原生 `Bun.serve` 基准表现（WSL2 Linux 6.6，Bun 1.5.0，`taskset` 核隔离，非 AOT 与 AOT 独立实测）

测试环境：**WSL2 Linux `6.6.87.2` x64** · **Bun 1.5.0** · **Intel Core i5-13400**（`taskset` 物理核隔离：服务端 `CPUs 0–3` / `oha` `CPUs 4–15`）· **oha 1.17.0** · 本机 loopback HTTP/1.1 keep-alive · 3 次采样 × 1.5s（预热 1s，同机交错轮换，7 类工作负载 × 4 并发 `10 / 32 / 50 / 100`，两套独立七框架运行各 196 单元均为 `0.000%` 错误率；完整七框架交互图表、分位延迟与编译产物数据见[框架基准测试对比](/reference/benchmarks)，非 AOT 与 AOT 分章独立呈现）：

#### 1. 非 AOT 模式（JIT 运行时，`bun run`）

| 工作负载 | `c = 10` | `c = 32` | `c = 50` | `c = 100` | 关键表现 |
| --- | ---: | ---: | ---: | ---: | --- |
| GET `/hello`（`"hello"`） | **64,244 req/s（114%）** | **80,240 req/s（109%）** | **87,464 req/s（135%）** | **106,426 req/s（135%）** | **四档并发全部第 1**，突破 `106k req/s` |
| GET `/json` | **62,274 req/s（109%）** | 74,133 req/s（108%） | **86,989 req/s（109%）** | **84,520 req/s（113%）** | `c = 10 / 50 / 100` 三档第 1，`c = 32` 第 2（`108%–113% native`） |
| GET `/users/:id` | 57,909 req/s（96%） | **73,042 req/s（98%）** | **81,411 req/s（98%）** | 73,349 req/s（89%） | `c = 32 / 50` 第 1，`c = 10` 第 2 |
| POST `/hello`（`"hello"`） | 57,990 req/s（90%） | 72,594 req/s（94%） | 76,145 req/s（98%） | 89,262 req/s（97%） | `c = 10 / 32 / 100` 第 2，`c = 100` 达 `97% native` |
| POST `/json`（无体） | **61,080 req/s（101%）** | **73,579 req/s（100%）** | **87,516 req/s（97%）** | **85,466 req/s（97%）** | **四档并发全部第 1**（`97%–101% native`） |
| POST `/json/large`（~4 KiB） | **25,919 req/s（95%）** | 26,975 req/s（99%） | **25,753 req/s（94%）** | **25,054 req/s（88%）** | `c = 10 / 50 / 100` 三档第 1，`c = 32` 第 2 |
| GET `/mw`（3 层中间件） | **53,906 req/s（97%）** | **62,653 req/s（92%）** | **67,141 req/s（97%）** | **66,188 req/s（94%）** | **四档并发全部第 1**（`92%–97% native`） |

> **非 AOT（JIT）综合表现与内存**：`@sunxjs/http` 28 单元平均吞吐 **`67,472 req/s`（原生 `101.5%`，全部 6 框架总榜第 1，领先第 2 名 `@dunx/http` +10.8%，20 项第 1 / 6 项第 2 = 26/28 前二）**，随并发 `10 → 32 → 50 → 100` 单调攀升（`54.8k → 66.2k → 73.2k → 75.8k`），启动 **`41 ms`**，内存 **41.8 / 60.3 MiB**（比 `@dunx/http` `50.7 / 67.5 MiB` 低 `8.9 / 7.2 MiB`，峰值低于 `ElysiaJS` `62.1 MiB`）。

#### 2. AOT 模式（`Bun.build({ compile: { aot: true, trim: true } })` 单文件原生二进制）

| 工作负载 | `c = 10` | `c = 32` | `c = 50` | `c = 100` | 关键表现 |
| --- | ---: | ---: | ---: | ---: | --- |
| GET `/hello`（`"hello"`） | 59,071 req/s（102%） | 76,640 req/s（92%） | 85,696 req/s（116%） | **101,919 req/s（128%）** | `c = 100` 全榜第 1（突破 `101k`），`c = 32 / 50` 第 2 |
| GET `/json` | **61,111 req/s（99%）** | **82,786 req/s（102%）** | **88,323 req/s（103%）** | 89,169 req/s（90%） | **四档全部前二**（`c = 10 / 32 / 50` 三档第 1） |
| GET `/users/:id` | 58,907 req/s（98%） | **80,398 req/s（107%）** | **88,943 req/s（98%）** | **86,295 req/s（102%）** | **四档全部前二**（`c = 32 / 50 / 100` 三档第 1，`98%–107% native`） |
| POST `/hello`（`"hello"`） | **64,494 req/s（106%）** | **87,514 req/s（97%）** | **87,661 req/s（99%）** | **101,628 req/s（111%）** | **四档并发全部第 1**，突破 `101k req/s` |
| POST `/json`（无体） | **63,616 req/s（101%）** | **82,069 req/s（108%）** | 85,338 req/s（98%） | 87,985 req/s（85%） | **四档全部前二**（`c = 10 / 32` 第 1、`c = 50 / 100` 第 2） |
| POST `/json/large`（~4 KiB） | 28,925 req/s（92%） | **32,623 req/s（101%）** | **32,439 req/s（107%）** | **30,673 req/s（108%）** | **四档全部前二**（`c = 32 / 50 / 100` 三档第 1） |
| GET `/mw`（3 层中间件） | 53,050 req/s（98%） | **67,213 req/s（92%）** | 69,228 req/s（94%） | 71,159 req/s（99%） | **四档全部前二**（`c = 32` 第 1，`c = 100` 达 `99% native`） |

> **AOT 内存（Linux VmRSS / VmHWM）与构建产物**：`@sunxjs/http` 编译耗时 **`953 ms`**（体积 **`57.3 MiB`**），启动 **`11 ms`**，常驻内存降至 **27.3 / 43.0 MiB**（较 JIT 降低 **Ready −34.7% / Peak −28.7%**，Ready/Peak 与体积均优于 `ElysiaJS` 与 `@dunx/http`）；28 单元平均吞吐 **`71,603 req/s`（原生 `101.1%`，全部 6 框架总榜第 1，17 项第 1 / 10 项第 2 = 27/28 前二）**，随并发 `10 → 32 → 50 → 100` 单调攀升至 **`81,261 req/s`（原生 `103.3%`）**。

:::info 基准公平性说明

上述对比中，为匹配不含默认请求超时器的其他框架与原生 `Bun.serve`，`@sunxjs/http` 设置了 `timeout: 0`；请求处理器均返回相同的极小 JSON 且不包含数据库或外部 I/O。该指标衡量的是框架自身运行时开销，实际生产延迟仍由业务 I/O 主导。

:::

## 3. O(1) 缓存淘汰与 L1 快路径（`@sunxjs/cache`）

- **O(1) 稳态 LRU 淘汰**：`MemoryStore` 利用 `Map` 插入顺序维护 LRU，读取命中时通过 `delete + set` 刷新队尾。内部维护 `#expirableCount` 计数器：
  - 当缓存中没有任何带 TTL 的条目（`#expirableCount === 0`）时，读写零时钟调用，满容写入直接 O(1) 淘汰队头最旧条目。
  - 当存在带 TTL 条目时，满容写入只检查队头至多 `EVICTION_SWEEP_LIMIT = 64` 条最老记录以优先回收已过期条目，仍满则立即淘汰 LRU 队头，保证高水位写入严格 **O(1)**，不会退化为 O(N) 全表扫描。
- **`getOrSet()` L1 命中快路径**：在存在 L1 且当前 Key 没有在途 Singleflight 回源（`!this.#singleflight?.has(target)`）时，`getOrSet()` 直接读取 L1 并反序列化返回，**完全绕过 `Singleflight` Map 管理、`AsyncLocalStorage` 与 `KeyToken` 代际锁开销**。
- **批量单次时钟与零冗余复核**：`mget` / `mset` / `mdel` 与 `getWithTtl` 整批操作最多读取一次单调时钟 `performance.now()`；原生 `MemoryStore.keys()` 已做精确 Glob 过滤与去重，`Cache.getKeysByPattern()` 会直接跳过二次正则复核。

## 4. 低开销结构化日志管线（`@sunxjs/logger`）

生产环境高频日志最怕“级别被过滤却仍构造上下文与脱敏”。`@sunxjs/logger` 在 7 步管线的每一步都针对吞吐与内存做了精细优化：

- **零分配 Level Gate**：Stage 1 在读取 `AsyncLocalStorage`、调用 `contextProviders` 或构建 `LogEntry` 之前，先按顺序检查 `state.closed`、`transports.length === 0`、预计算的 `minTransportWeight`（所有传输器的最低接收级别权重）以及按包覆盖的 `packageLevels`。被过滤的 `debug` 日志在函数入口直接短路返回，**零堆分配**。
- **静态上下文预合并 + `__proto__` 特判 `defineProperty`**：`base` 与 `child()` 上下文在创建子 Logger 时即完成预合并；内部 `setProp()` 对所有常规属性执行普通直接赋值 `target[key] = value` 以保持 JavaScriptCore fast-property 内联缓存（IC），**仅当 `key === "__proto__"` 时才回退 `Object.defineProperty`** 防范原型污染。
- **单趟脱敏与惰性 `WeakSet`**：`createSanitizer()` 在单次深度优先遍历中同时完成敏感字段脱敏、深度/长度截断与循环引用检测；原始值、日期、正则、URL、二进制等叶子类型零 `WeakSet` 分配，仅在真正进入嵌套对象/数组时才惰性创建祖先集合；纯小写 ASCII 键名通过无正则字符码快路径直接 `O(1)` 命中 `fieldSet`。
- **均摊 CSPRNG 随机池**：W3C `traceId`（16 字节）与 `spanId`（8 字节）生成共用一块 4 KiB（`4096` 字节）`Uint8Array` 池，单次 `crypto.getRandomValues` 系统调用可服务约 **170 次 HTTP 请求**，并配合预计算 256 项 `HEX_TABLE` 转十六进制。
- **跨日边界缓存的 `FileTransport`**：按天轮转缓存当前自然日的 `[startMs, nextBoundaryMs)` 时间戳区间，热路径只需做一次整数比较，无需逐条 `new Date()` 格式化日期；写入经微任务合并批量落盘，兼顾顺序追加与 Windows 轮转安全。

## 5. 队列原子脚本与本地存储低 Syscall 设计

### `@sunxjs/queue`（`RedisQueueDriver`）

- **`EVALSHA` 预编译 Lua 脚本**：启动期预计算 `PROMOTE_DELAYED_LUA`、`START_JOB_LUA`、`ACK_JOB_LUA` 的 SHA-1 摘要，运行期优先发送 `EVALSHA` 节省脚本正文带宽，遇到 `NOSCRIPT` 时自动无缝回退 `EVAL` 并重新缓存。
- **单任务 2-RTT 原子执行周期**：
  1. 消费拉取后，**1 次 RTT** 通过 `START_JOB_LUA` 原子完成任务读取、递增 `attempt`、状态切换 `active`、写回 Hash 与累加活跃计数（或在任务已被移除时自动 `XACK` + `XDEL`）。
  2. 执行完毕后，**1 次 RTT** 通过 `ACK_JOB_LUA` 原子完成终态写回（或 `removeOnComplete` 删除）、基于 ZSET 的 `completedJobTtl` / `maxCompletedJobs` 有界淘汰、统计计数更新与 `XACK` + `XDEL`。

### `@sunxjs/storage`（`LocalStorageDriver`）

- **缓存根目录 `realpath` 与最小化软链校验**：根目录真实路径 `#realRoot` 首次解析后即缓存；逐段路径检查优先使用 `lstat`，**仅在目录段确为软链接时才调用 `realpath`**，大幅减少常规路径访问的系统调用次数。
- **字典序剪枝与早停 `list()`**：列举带目录前缀的 Key 时通过 `#resolveListStartDir` 直接跳至最深静态目录；遍历过程按严格字典序排序并结合 `cursor` 跳过、`delimiter` 目录折叠与 `limit` 达标立即早停，避免全目录树 `stat()`；对象 `etag` 基于 `size` 与 `mtimeMs` O(1) 生成，写入大文件无需全量读取计算哈希。

## 6. 生产调优检查清单

上线前建议逐项核对以下关键容量与超时参数，确保服务在高并发和异常流量下内存有界、停机可收敛：

| 子系统 | 关键配置项 | 默认值 | 生产调优建议 |
|---|---|---|---|
| **HTTP 超时与请求限制** | `HttpModuleOptions.timeout`、`server.idleTimeout`、`server.maxRequestBodySize` | `timeout: 0`（关闭） | 按服务预算设置请求超时，为上传、导出等长耗时路由单独覆盖 `timeout`，并限制 `maxRequestBodySize` |
| **HTTP 无状态轻量化** | `HttpModuleOptions.session` | 默认开启（`MemorySessionStore`） | 纯无状态 REST / 微服务 API（如 Bearer Token / JWT 认证）建议显式配置 `session: false`，可跳过内置 Session Store 与 Cookie 签名路径，降低冷启动耗时与空载 RSS |
| **优雅停机预算层级** | `shutdown.drainDelay`、`shutdown.timeout`、`ApplicationOptions.closeTimeout` | `drainDelay: 0`、`shutdown.timeout: 10_000`ms | 必须满足 **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**；K8s 环境建议 `drainDelay` 设 `3_000`–`5_000`ms 供负载均衡摘流 |
| **内存缓存上限** | `MemoryStore` 的 `maxEntries`、`sweepInterval`；多级缓存 `localBackfillTtl` | `maxEntries: 10_000`、`sweepInterval: 0` | 按单条值平均体积估算 `maxEntries`；若缓存较大对象且短 TTL 为主，可开启 `sweepInterval`（如 `60_000`ms）定期释放惰性过期内存 |
| **幂等与限流内存界** | `MemoryIdempotencyStore.maxEntries`、`MemoryRateLimitStore.maxKeys` | 均为 `10_000` | 多实例部署优先切换为 `@sunxjs/idempotency/redis` 与 `@sunxjs/resilience/redis`；单实例高流量场景结合内存配额合理设定上限，避免无限增长 |
| **Redis 队列历史有界化** | `RedisQueueDriver` 的 `removeOnComplete`、`maxCompletedJobs`、`completedJobTtl`、`maxDeadLetters` | `removeOnComplete: false`、`maxCompletedJobs: 10_000`、`completedJobTtl: 86_400_000`、`maxDeadLetters: 10_000` | 无需事后通过 `getJob()` 查询已完成任务的高吞吐队列建议直接开启 `removeOnComplete: true`；需保留排查窗口时适当收紧 `maxCompletedJobs` 与 `completedJobTtl` |
| **文件日志轮转与反压** | `FileTransport` 的 `rotate.maxSize`、`rotate.daily`、`rotate.maxFiles`、`highWaterMark`、`maxBufferBytes` | `highWaterMark: 64 KiB`、`maxBufferBytes: 16 MiB` | 容器直采 stdout 推荐仅用 `ConsoleTransport`；落盘部署务必同时配置 `maxSize`（如 `"50mb"`）、`daily: true` 与 `maxFiles`（如 `14`），并挂接 `onError` 监控反压丢弃 |
| **Prometheus 基数保护** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` 不限制 | 生产环境强烈建议配置 `maxSeries`（如 `10_000`–`50_000`）防止高基数动态标签撑爆内存；对字节类指标（如 `storage.operation.bytes`）覆盖专用 `histogramBuckets` |
