# 架构性能与基准数据

Sunx 的高性能与低内存占用并非来自牺牲可读性的黑魔法，而是源于**把编译期能做完的工作绝不留到请求期、把热路径能省掉的堆分配和系统调用彻底消除**的架构原则。本文拆解各核心包的关键热路径设计与实测基准数据，并给出生产调优清单。

## 1. 零反射与编译期依赖图（`@sunxjs/core`）

传统 Node.js DI 框架普遍依赖 `reflect-metadata` 在运行期反射读取元数据、动态遍历原型链与模块树。Sunx 在 `@sunxjs/core` 中采取了完全不同的设计：

- **AOT 依赖图编译**：`ModuleCompiler` 在 `app.init()` 阶段一次性展开模块拓扑、可见性边界、循环依赖与作用域规则（拒绝 Singleton 捕获 Scoped），运行期不再做模块树搜索。
- **同步零 Promise 快路径**：`app.get(token)` 直接从编译好的单态 `InstanceEntry`（固定三字段 `{ state, value, promise }`，利于 JavaScriptCore 内联缓存 JIT 优化）同步读取已落定的 Singleton / Value，零微任务、零 Promise 分配。
- **按需分配与共享常量**：零依赖 Provider 共享同一个冻结空数组 `EMPTY_ARGS`；作用域中的 `pending` 异步集合仅在真正出现异步创建时懒初始化；`owned` 释放列表只登记确实实现了 `dispose()` / `Symbol.asyncDispose` / `Symbol.dispose` 的受管实例，防止高频无状态 Transient 导致内存增长。

### `@sunxjs/core` 实测基准数据

测试环境：**Bun 1.4.4** · **Intel Core i5-13400**（16 逻辑 CPU）· 预热后 5 次采样取中位数（脚本位于 `packages/core/bench/core.bench.ts`，可执行 `bun run bench` 复现）：

| 基准项 | 吞吐量（中位数） | 说明 |
|---|---:|---|
| Singleton 同步热读取（`app.get`） | **231M ops/s** | 单态缓存槽直接命中，零 Promise、零分配 |
| 100-Provider 轮询同步读取（`app.get`） | **127M ops/s** | O(1) `Map` 查找，无模块树回溯 |
| 1,000-Provider 轮询同步读取（`app.get`） | **115M ops/s** | 规模扩大 10 倍后吞吐几乎持平 |
| Singleton 异步热解析（`await app.resolve`） | **29.7M ops/s** | 贴近 Bun 原生 `await Promise.resolve()` 理论上限 |
| `EventBus.emit()`（10 个监听器） | **27.4M ops/s** | 扁平监听器分发，异常隔离无冗余包装 |

## 2. Segment Trie 路由与低分配 HTTP 管线（`@sunxjs/http`）

`@sunxjs/http` 在保留完整 DI、洋葱中间件、Standard Schema 校验与优雅停机的前提下，将核心源码收敛为 13 个高内聚模块，并通过一系列编译期与零分配热路径设计逼近原生 `Bun.serve`：

- **Bun 原生路由表 + JS Segment Trie 双层路由**：启动时把“规范 ASCII 静态路径”与“同 Method 下不与其他动态路由重叠的 `:param` 路径”直接注册进 `Bun.serve({ routes })`，由 Bun 原生（Rust）路由器完成匹配与参数提取，请求不再经过 JS 的 `request.url` 读取、路径切分与匹配；重叠参数、`*` 通配、非 ASCII 路径以及 Method 不一致的请求（如 HEAD 走 GET 处理器）自动回落 `fetch` 与 JS 匹配器。JS 侧静态路由使用每 Method 独立的 `Map`，动态路由使用按 Method 分片的 Segment Trie（共享 `Int32Array` 段偏移缓冲、单子静态节点 `onlyKey` 直比），2,500 条动态路由下比线性扫描快 **111.5×–152.4×**。两层路由由 `native-routes.property.test.ts` 保证优先级、解码、HEAD 与排空行为和 `app.inject()` / `server.fetch()` 100% 一致。
- **三层特化原生处理器与展开中间件链**：启动期按路由特性编译 3 档专用原生处理器（Tier 1 零参快路由跳过 `RequestContext` 构造；Tier 2 快路由通过 `RouteContextTemplate.dynamicMethod` 消除原生 `GET` 的 `req.method` FFI 校验，并零拷贝直读 Bun 原生 `req.params`；Tier 3 中间件/Schema 路由采用 1/2/3 层位掩码展开），异步收尾采用 `.then()`（`#settleFast` / `#settleChain`）避免在 `c=1000` 突发并发下于堆中钉住数千个 `JSAsyncGenerator` 状态机（存活对象数减少 **48.3%**），并通过 `usesBodyLimit` `WeakSet` 确保未挂载 `bodyLimit` 的路由跳过 `Content-Length` 头读取。
- **共享 `RouteContextTemplate` 与 `fastClose()`**：每条路由在启动期共享不可变模板对象（持有 `route`、`method`、`path`、`moduleRef`、`serverRef`、`trustedProxies`、`dynamicMethod`、`tracker`），请求期 `new RequestContext(req, tpl)` 仅分配紧凑槽位；`query`、`cookies`、`ip`、`state`、`scope` 与 `AbortController` 全部懒创建；未触碰任何惰性状态时 `fastClose()` 单分支完成关闭并跳过 Cookie/Scope/Abort 清理。
- **三态惰性在途追踪 + 墙钟锚定 250ms 分桶超时轮**：在途异步请求通过 `RequestContext._trackIdx` 三态设计（`-2` 闲置 / `-1` 仅 O(1) 计数，**零数组写入与零 JSC 分代 GC 写屏障** / `>= 0` 仅在触碰 `scope`/`signal`/`onAbort` 时按需登记进 `#activeList`）兼顾精确 `activeRequests`/排空/中止语义与高并发零晋升开销；`< 1000ms` 超时使用精确 `.unref()` `setTimeout`，常见的 `>= 1000ms` 超时（默认 `30_000ms`）登记至以真实墙钟锚定的 250ms 分桶时间轮，取消为 O(1) 槽位池归还（带回调 token 防误杀），10,000 条在途请求下 `tick()` 维护较旧 `Set` 全扫提速 **468.5×**，多拍卡顿后单次 `tick()` 自动追赶。
- **零常驻解析器开销与按需内置模块加载**：`@sunxjs/transform` 懒加载 `oxc-parser` 并为纯零参顶层类提供词法安全快路径，库源码标注 `// @sunxjs/transform-ignore`；`@sunxjs/core` 仅在调用 `loadConfig()` 时动态加载 `node:fs/promises` 与 `node:path`，大幅降低默认启动时间与 Ready/Peak RSS。
- **被动式 `ctx.onAbort()`**：注册中止回调时**不会**主动创建 `AbortController`，仅在必要时挂载单一入站 `request.signal` 监听；最后一个回调取消且未访问 `ctx.signal` 时立即摘除监听。
- **零克隆 `decodeBody()`**：输入校验解码请求体时默认直接消费 `request`，省去 `request.clone()` 带来的 2–3 倍内存拷贝；仅在路由显式开启 `preserveRawBody: true`（如 Webhook HMAC 验签场景）时才克隆请求体。
- **不可变安全 `CookieJar.apply()`**：读取请求 Cookie 时按需惰性解析；无待写 Cookie 时零开销原样透传 `Response`；有待写 `Set-Cookie` 时始终基于新 `Headers` 构造新 `Response`，彻底杜绝共享/缓存 `Response` 实例跨请求泄漏 `Set-Cookie`。

### `@sunxjs/http` 相对原生 `Bun.serve` 基准表现（Bun 1.5.0，P 核隔离绑核，非 AOT 与 AOT 独立实测）

测试环境：**Bun 1.5.0** · **Intel Core i5-13400**（物理 P 核隔离：服务端 `CPUs 0–3` / `oha` `CPUs 4–11`，禁用后台 EcoQoS）· **oha 1.15.0** · 本机 loopback HTTP/1.1 keep-alive · 3 次采样 × 1.5s（`c = 1000` 为 1 次采样，预热 1s，同机交错轮换，两套独立运行各 96 单元均为 `0.000%` 错误率；完整六框架交互图表、分位延迟与编译产物数据见[框架基准测试对比](/reference/benchmarks)，非 AOT 与 AOT 分章独立呈现）：

#### 1. 非 AOT 模式（JIT 运行时，`bun run`）

| 工作负载 | `c = 10` | `c = 50` | `c = 100` | `c = 1000` | 关键表现 |
| --- | ---: | ---: | ---: | ---: | --- |
| GET JSON | 33,771 req/s（99.8%） | 32,152 req/s（104.1%） | 30,190 req/s（103.7%） | 21,595 req/s（108.9%） | `c = 10 / 50 / 1000` 均居框架第 2，`c = 50 / 1000` 全场最低 `p50` |
| GET 路由参数（`/users/:id`） | 32,829 req/s（101.6%） | 33,521 req/s（105.3%） | **34,097 req/s（97.2%）** | **21,098 req/s（120.0%）** | `c = 100` 居全部框架第 1，`c = 1000` 全榜第 1 |
| POST JSON（`/echo`） | **30,852 req/s（101.7%）** | **30,876 req/s（104.3%）** | 28,745 req/s（102.7%） | 19,421 req/s（90.2%） | `c = 10 / 50` 全榜第 1 且分位延迟最低，`c = 100` 全场最低 `p99 4.665 ms` |
| GET + 3 层中间件（`/mw`） | **40,821 req/s（131.6%）** | 30,039 req/s（97.4%） | 29,781 req/s（103.8%） | 18,048 req/s（94.4%） | `c = 10` 全榜第 1，`c = 50 / 100` 领先 `ElysiaJS` 与 `Hono` |

> **非 AOT（JIT）内存（RSS，Ready / Peak）**：`@sunxjs/http` 为 **36.1 / 56.5 MiB**（启动到 READY `90 ms`；Ready RSS 低于 `ElysiaJS 2.0.0-rc.10` `36.9 / 56.5` 与 `@dunx/http 3.10.8` `40.0 / 55.7`；同期 `Bun.serve` `30.4 / 44.0`、`Hono 5.0.4` `33.4 / 54.1`、`NestJS (Express) 12.7.4` `61.7 / 131.8 MiB`）。

#### 2. AOT 模式（`Bun.build({ compile: { aot: true, trim: true } })` 单文件原生二进制）

| 工作负载 | `c = 10` | `c = 50` | `c = 100` | `c = 1000` | 关键表现 |
| --- | ---: | ---: | ---: | ---: | --- |
| GET JSON | **37,682 req/s（100.0%）** | **37,048 req/s（101.9%）** | 32,698 req/s（95.9%） | 19,361 req/s（85.0%） | 较 JIT 提升 **+11.6% ~ +15.2%**，`c = 10 / 50` 跃居全榜第 1 |
| GET 路由参数（`/users/:id`） | 36,166 req/s（83.0%） | **36,717 req/s（101.8%）** | 38,016 req/s（101.1%） | 20,691 req/s（104.9%） | `c = 50` 并列第 1，`c = 100` 全场最低 `p95 3.124 ms` |
| POST JSON（`/echo`） | **33,715 req/s（100.8%）** | **33,345 req/s（107.6%）** | 30,108 req/s（97.9%） | 19,211 req/s（96.4%） | `c = 10 / 50` 全榜第 1，`c = 1000` 全场最低 `p95 51.333 ms` |
| GET + 3 层中间件（`/mw`） | 32,622 req/s（90.3%） | **33,691 req/s（97.3%）** | 29,937 req/s（92.3%） | 21,132 req/s（96.6%） | `c = 50` 并列框架第 1（全场最低 `p50 1.416 ms`），全档领先 `Hono` 与 `ElysiaJS` |

> **AOT 内存（RSS，Ready / Peak）与构建产物**：`@sunxjs/http` 编译耗时 **`851 ms`**（体积 **`73.0 MiB`**），常驻内存降至 **16.5 / 28.6 MiB**（较 JIT 降低 **Ready −54.3% / Peak −49.4%**，在所有 DI / 装饰器 / Schema 框架中 **Ready 与 Peak 双双最低**，优于 `ElysiaJS` `18.0 / 29.6`、`@dunx/http` `18.8 / 29.7`、`NestJS` `35.4 / 59.6 MiB`；无 DI 的 `Hono` 为 `15.1 / 27.7`，裸 `Bun.serve` 为 `12.9 / 25.3 MiB`）。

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
  2. 执行完毕后，**1 次 RTT** 通过 `ACK_JOB_LUA` 原子完成终态写回（或 `removeOnComplete` 删除）、基于 ZSET 的 `completedJobTtlMs` / `maxCompletedJobs` 有界淘汰、统计计数更新与 `XACK` + `XDEL`。

### `@sunxjs/storage`（`LocalStorageDriver`）

- **缓存根目录 `realpath` 与最小化软链校验**：根目录真实路径 `#realRoot` 首次解析后即缓存；逐段路径检查优先使用 `lstat`，**仅在目录段确为软链接时才调用 `realpath`**，大幅减少常规路径访问的系统调用次数。
- **字典序剪枝与早停 `list()`**：列举带目录前缀的 Key 时通过 `#resolveListStartDir` 直接跳至最深静态目录；遍历过程按严格字典序排序并结合 `cursor` 跳过、`delimiter` 目录折叠与 `limit` 达标立即早停，避免全目录树 `stat()`；对象 `etag` 基于 `size` 与 `mtimeMs` O(1) 生成，写入大文件无需全量读取计算哈希。

## 6. 生产调优检查清单

上线前建议逐项核对以下关键容量与超时参数，确保服务在高并发和异常流量下内存有界、停机可收敛：

| 子系统 | 关键配置项 | 默认值 | 生产调优建议 |
|---|---|---|---|
| **HTTP 超时与请求限制** | `HttpModuleOptions.timeout`、`server.idleTimeout`、`server.maxRequestBodySize` | `timeout: 30_000`ms | 为上传/导出等长耗时路由单独设置路由级 `timeoutMs`，避免拉高全局阈值；显式设置 `maxRequestBodySize` 防御超大请求体攻击 |
| **优雅停机预算层级** | `shutdown.drainDelay`、`shutdown.timeout`、`ApplicationOptions.closeTimeout` | `drainDelay: 0`、`shutdown.timeout: 10_000`ms | 必须满足 **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**；K8s 环境建议 `drainDelay` 设 `3_000`–`5_000`ms 供负载均衡摘流 |
| **内存缓存上限** | `MemoryStore` 的 `maxEntries`、`sweepIntervalMs`；多级缓存 `localBackfillTtl` | `maxEntries: 10_000`、`sweepIntervalMs: 0` | 按单条值平均体积估算 `maxEntries`；若缓存较大对象且短 TTL 为主，可开启 `sweepIntervalMs`（如 `60_000`ms）定期释放惰性过期内存 |
| **幂等与限流内存界** | `MemoryIdempotencyStore.maxEntries`、`MemoryRateLimitStore.maxKeys` | 均为 `10_000` | 多实例部署优先切换为 `@sunxjs/idempotency/redis` 与 `@sunxjs/resilience/redis`；单实例高流量场景结合内存配额合理设定上限，避免无限增长 |
| **Redis 队列历史有界化** | `RedisQueueDriver` 的 `removeOnComplete`、`maxCompletedJobs`、`completedJobTtlMs`、`maxDeadLetters` | `removeOnComplete: false`、`maxCompletedJobs: 10_000`、`completedJobTtlMs: 86_400_000`、`maxDeadLetters: 10_000` | 无需事后通过 `getJob()` 查询已完成任务的高吞吐队列建议直接开启 `removeOnComplete: true`；需保留排查窗口时适当收紧 `maxCompletedJobs` 与 `completedJobTtlMs` |
| **文件日志轮转与反压** | `FileTransport` 的 `rotate.maxSize`、`rotate.daily`、`rotate.maxFiles`、`highWaterMark`、`maxBufferBytes` | `highWaterMark: 64 KiB`、`maxBufferBytes: 16 MiB` | 容器直采 stdout 推荐仅用 `ConsoleTransport`；落盘部署务必同时配置 `maxSize`（如 `"50mb"`）、`daily: true` 与 `maxFiles`（如 `14`），并挂接 `onError` 监控反压丢弃 |
| **Prometheus 基数保护** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` 不限制 | 生产环境强烈建议配置 `maxSeries`（如 `10_000`–`50_000`）防止高基数动态标签撑爆内存；对字节类指标（如 `storage.operation.bytes`）覆盖专用 `histogramBuckets` |
