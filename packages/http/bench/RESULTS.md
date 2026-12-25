# @sunxjs/http 框架基准与优化记录

**范围：**本文件只呈现 HTTP 框架对比与 HTTP 请求路径优化，与 `packages/core/bench/core.bench.ts` 的 Core 基准分开。

**如何选取数据**：下方带日期的跨框架快照只代表当时的环境和代码，不是当前工作树的回归依据。比较同一实现修改前后的路由编译、响应校验和 TCP 行为，请看[独立评估与配对复验](../../../evaluation/http/REPORT.md)；不要把组件微基准差值当成请求吞吐变化。

此前独立工作区的对比和异步回退复测见[HTTP 独立工作区优化实测](./worktree-performance.md)。

上一轮的优化前后对照见[请求路径性能与内存实测](./request-paths.md)，包含组合请求、四类常规负载、在途请求堆占用和进程工作集。

## 最新全量零错误快照（2026-12-24 死代码清理、ES2024–2025 / Bun 1.5 原生 API 升级与中间件 `canElideThis` 直调：WSL2 Linux 6.6 + Bun 1.5.0 正式版 + `taskset` 核隔离，7 场景，七框架，并发 `10 / 32 / 50 / 100`）

本轮围绕**死代码/重复校验全面清理 + ES2024–2025 / Bun 1.5 高性能原生 API 替换 + 中间件无 `this` 直调**完成改造（公开 API、`INVARIANTS.md` 全部不变量与 265 项 HTTP 测试 100% 通过）：

1. **实测正向收益的现代 API 替换**：`cookies/signing.ts` 改用 `Bun.CryptoHasher.digest("base64url")`（`signCookie` **−19.1%**）、ES2025 `Uint8Array.fromBase64(..., { alphabet: "base64url", lastChunkHandling: "strict" })` + 复用 32B 摘要缓冲（`decodeMac` **−53.3%**、`verifyCookie` **−22.8%**）；`session/manager.ts` 改用 ES2025 `toBase64`（`defaultGenId` **−23.6%**）并配合 `CookieJar` 预校验内部快路径消除逐请求重复校验（签名读取 **−19.5%**）；`sse/stream.ts` 提升单个 ES2024 `Promise.withResolvers` + `Promise.race`（逐事件等待 **−32.4%**）；`input-parsers.ts` 二进制读取改用 `req.bytes()`（**−13.6%**）；`typebox.ts` 指针反转义改用 `replaceAll`（**−36.5%**）。
2. **热/冷路径死逻辑与中间件无 `this` 直调**：`dispatch.ts` 为 `buildFusedNativeMiddlewareHandler` / `buildIgnoreNextNativeMiddlewareHandler` 接入 `canElideThis` 直调（省去每跳 `.call(current, ...)`），消除无 `await` 异步非 `Response` 路由的无效对象池往返（**−12.2%**）与不可达 `try/catch`；移除 `ws/runtime.ts` 死 `bytes()` 包装、`session/manager.ts` 死字段 `#ownsDefaultStore`、`tracker.ts` 重复 `_place`、`matcher.ts` 不可达 `root.leaf` 与零引用 `EMPTY_ROUTE_MATCHER`、`unpooled.ts` 零引用 `callPromised`/`callDirect`（并改用 ES2025 `RegExp.escape`）、`native-routes.ts` 死字段 `tail` 等。
3. **规避 JSC 1.5.0 尚未内联的反向劣化新 API**：微基准实证 `Promise.try`（慢 4.0×）、逐请求 `Promise.withResolvers`（慢 2.9×）、`Map.prototype.getOrInsertComputed`（慢 2.1×–2.7×）与 `Iterator.prototype.map`（慢 2.8×）均在热路径刻意避免使用。

**全量零错误复测结果**（**WSL2 Linux `6.6.87.2-microsoft-standard-WSL2` x64，ext4，13th Gen Intel Core i5-13400，正式版 `Bun 1.5.0`，`oha 1.17.0`，`taskset` 核隔离实测生效：`Server CPUs 0–3` / `oha CPUs 4–15`，`3 samples × 1.5s`，预热 `1s`，JIT 与 AOT 之间冷却 45 秒**）。全部 **196 单元/模式错误率 `0.000%`**，已通过 `--update-docs` 严格护栏自动写入：

- JIT 快照：`docs/components/http-benchmark.json`（`2026-12-24T03:05:44.720Z`，`cpuPinning: active`）
- AOT 快照：`docs/components/http-benchmark-aot.json`（`2026-12-24T03:24:14.711Z`，`cpuPinning: active`）

### 内存（Linux VmRSS / VmHWM）、启动/编译产物与 28 单元综合排名

| 框架 | JIT 28 单元均值（相对原生） | JIT Ready / Peak (MiB) | JIT 启动 | AOT 28 单元均值（相对原生） | AOT Ready / Peak (MiB) | AOT 启动 | AOT 编译 / 体积 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `Bun.serve` | 66,136 (100.0%) | 26.4 / 50.3 | 12 ms | 71,041 (100.0%) | 21.5 / 38.1 | 12 ms | 242 ms / 34.7 MiB |
| **`@sunxjs/http`** | **67,472 (101.5%, #1)** | **41.8 / 60.3** | **41 ms** | **71,603 (101.1%, #1)** | **27.3 / 43.0** | **11 ms** | **953 ms / 57.3 MiB** |
| `@dunx/http 3.10.8` | 60,869 (91.7%, #2) | 50.7 / 67.5 | 72 ms | 68,016 (96.4%, #2) | 29.8 / 45.9 | 11 ms | 1,034 ms / 59.7 MiB |
| `Hono 5.0.4` | 56,427 (84.5%, #3) | 33.0 / 59.1 | 22 ms | 59,796 (84.9%, #4) | 24.0 / 41.6 | 11 ms | 261 ms / 35.0 MiB |
| `Hyper 1.1.0@521954a` | 53,686 (81.0%, #4) | 32.6 / 59.3 | 21 ms | 61,466 (87.4%, #3) | 23.5 / 41.4 | 11 ms | 280 ms / 35.1 MiB |
| `ElysiaJS 2.0.0-rc.10` | 52,195 (79.0%, #5) | 39.0 / 62.1 | 62 ms | 59,407 (84.8%, #5) | 29.4 / 44.2 | 11 ms | 960 ms / 59.5 MiB |
| `NestJS (Express) 12.7.4` | 24,350 (37.5%, #6) | 70.4 / 137.5 | 561 ms | 21,486 (31.4%, #6) | 46.0 / 70.6 | 41 ms | 2,089 ms / 75.2 MiB |

> **关键亮点**：开启 `taskset` 核隔离与中间件 `canElideThis` 直调后，`@sunxjs/http` 在 **JIT（28 单元均值 `67,472 req/s` / `101.5% native`，20 项 #1 / 6 项 #2 = 26/28 前二，领先第 2 名 `@dunx/http` +10.8%）** 与 **AOT（28 单元均值 `71,603 req/s` / `101.1% native`，17 项 #1 / 10 项 #2 = 27/28 前二，Peak RSS 降至 `43.0 MiB`）** 下均蝉联全部 6 个框架 **总榜第 1**；并发 `10 → 32 → 50 → 100` 均呈单调上升（JIT `54.8k → 66.2k → 73.2k → 75.8k`，AOT `55.6k → 72.7k → 76.8k → 81.3k` / `103.3% native`），`GET /mw` 在 JIT 实现四档全第 1、AOT `c = 100` 达 `71,159 req/s`（`99% native`）。

### `@sunxjs/http` 吞吐中位数（req/s，括号内为相对 `Bun.serve` 比例）

| 模式 | 场景 | `c = 10` | `c = 32` | `c = 50` | `c = 100` |
| --- | --- | ---: | ---: | ---: | ---: |
| JIT | `GET /hello` | **64,244 (114%)** | **80,240 (109%)** | **87,464 (135%)** | **106,426 (135%)** |
| JIT | `GET /json` | **62,274 (109%)** | 74,133 (108%) | **86,989 (109%)** | **84,520 (113%)** |
| JIT | `GET /users/:id` | 57,909 (96%) | **73,042 (98%)** | **81,411 (98%)** | 73,349 (89%) |
| JIT | `POST /hello` | 57,990 (90%) | 72,594 (94%) | 76,145 (98%) | 89,262 (97%) |
| JIT | `POST /json` | **61,080 (101%)** | **73,579 (100%)** | **87,516 (97%)** | **85,466 (97%)** |
| JIT | `POST /json/large` (~4 KiB) | **25,919 (95%)** | 26,975 (99%) | **25,753 (94%)** | **25,054 (88%)** |
| JIT | `GET /mw` | **53,906 (97%)** | **62,653 (92%)** | **67,141 (97%)** | **66,188 (94%)** |
| AOT | `GET /hello` | 59,071 (102%) | 76,640 (92%) | 85,696 (116%) | **101,919 (128%)** |
| AOT | `GET /json` | **61,111 (99%)** | **82,786 (102%)** | **88,323 (103%)** | 89,169 (90%) |
| AOT | `GET /users/:id` | 58,907 (98%) | **80,398 (107%)** | **88,943 (98%)** | **86,295 (102%)** |
| AOT | `POST /hello` | **64,494 (106%)** | **87,514 (97%)** | **87,661 (99%)** | **101,628 (111%)** |
| AOT | `POST /json` | **63,616 (101%)** | **82,069 (108%)** | 85,338 (98%) | 87,985 (85%) |
| AOT | `POST /json/large` (~4 KiB) | 28,925 (92%) | **32,623 (101%)** | **32,439 (107%)** | **30,673 (108%)** |
| AOT | `GET /mw` | 53,050 (98%) | **67,213 (92%)** | 69,228 (94%) | 71,159 (99%) |

完整 7 框架逐单元格吞吐、分位延迟与环境元数据见 `docs/components/http-benchmark.json` 与 `docs/components/http-benchmark-aot.json`（及文档站 `/reference/benchmarks`）。

---

## 关于“100× 提速”的可达性

必须区分**算法/组件级复杂度加速**与**端到端 HTTP/TCP 吞吐上限**：

- **算法与组件级：已达成 >100×**。将动态路由匹配从 O(N) 全表线性扫描重构为按 Method 分片的 O(depth) Segment Trie（带单子静态节点直比 `onlyKey`/`onlyChild` 与零分配 `Int32Array` 段切片）后，2,500 条动态路由匹配耗时从 `21,430 ns` 降至 `192 ns`（**111.5×**），未命中路径降至 `110.5 ns`（**152.4×**）；高并发超时轮 `tick()` 维护（10,000 条在途请求）从旧版 `Set` 全表扫描 `14,430 ns` 降至分桶 O(1) 检查 `30.8 ns`（**468.5×**）。见下方 `bench/algorithmic.bench.ts`。
- **端到端 HTTP/TCP 吞吐：物理上不可达 100×（理论上限约 ~1.1–2×）**。同机 Bun 1.4.6 / oha 1.15.0 下，裸 `Bun.serve` 在 loopback 上已接近单次请求 ~0.88 µs 的物理下界，`@sunxjs/http` 在主流场景已达 `Bun.serve` 的 **85%–93%**（3 中间件场景在 c=10/50/100 均超过 Hono 5 与 Elysia 2 RC）。即便将框架开销完全归零，端到端吞吐也不可能超过裸 `Bun.serve` 100 倍。任何宣称端到端 HTTP 提速 100× 的数字都必然改变了被测对象，本文严格区分两种口径。

## 优化记录（2026-12-14 高并发 c=1000 专项）：三态惰性追踪器、零生成器 `.then()` 与全路线零 FFI 方法读取

针对 `c=1000` 高并发下 `GET /users/:id`（前快照 `80% native`）与 `POST /echo`（前快照 `82% native`，定向实测 `12,693 req/s` / `76.4 µs CPU`）落后于原生 `Bun.serve` 的问题，通过 `bun:jsc` 堆对象消融与服务端 `process.cpuUsage()` 采样定位出 3 个高并发放大瓶颈并完成改造（公开 API、排空与超时语义 100% 不变）：

1. **三态惰性 `RequestTracker`（`src/server/tracker.ts`、`src/context/request-context.ts`）**：高并发消融显示，把 1,000 条同时在途的 `RequestContext` 全部推入老生代 `#activeList` 会触发 JavaScriptCore 分代 GC 写屏障（`rememberedSet`）与 Eden→Old 晋升抖动（`p95 2,039 → 1,481 ns`）。将 `_trackIdx` 升级为三态：`-2`（未计入/已完成）、`-1`（仅 O(1) 递增 `#count`，**零数组写入、零 GC 写屏障**）、`>= 0`（仅当处理器/中间件实际触碰 `ctx.scope`、`ctx.signal` 或 `ctx.onAbort()` 时才按需登记进 `#activeList`，`beginFast`/`begin` 同时检查 `req.hasBag` 兼容 `await` 前同步注册）。`RequestTracker` 持有 `aborted`/`abortReason`/`disposed` 标志供上下文懒查询，确保 `activeRequests`、`drain()`、`abortAll()` 与 `#teardown()` 行为完全等价（由 `test/property/native-routes.property.test.ts` 的 `LazyTrackerController` 用例验证）。
2. **`#settleFast` / `#settleChain` 从 `async/await` 改回 `.then()`（`src/server/settlement.ts`）**：`bun:jsc` 在 `c=1000` 下实测，外层 `async` 包装会在堆中同时钉住 1,000 个 `JSAsyncGenerator` 状态机（`objsΔ = 51,516`、`p95 = 2,471 ns`、`heap = 5.8 MiB`）；改为直接返回 `Promise.then()` 回调后存活对象数下降 **48.3%**（`objsΔ = 26,618`、`p95 = 2,039 ns`、`heap = 4.8 MiB`）。
3. **原生 `GET` 路由零 FFI 方法读取（`src/context/request-context.ts`、`src/server/route-compiler.ts`）**：为原生 `GET` 路由模板增加 `dynamicMethod: true`，仅当用户代码实际读取 `ctx.method` 时才读取 `this.request.method`，彻底消除 Tier 2 原生 `GET`（如 `GET /users/:id`）每请求的 `req.method !== "GET"` Zig FFI 开销；Bun 原生 `HEAD` 回退剥体语义不受影响。

**1. 同机受控 `c=1000` 实时 TCP 诊断（5 轮 × 2s，0 错误，含服务端 `CPU µs/req` 与峰值 RSS）**

| 场景（`c = 1000`） | `sunx`（本轮前） | **`sunx`（本轮后）** | `Bun.serve` | `Hono 5.0.1` | `Elysia 2 RC` | `@dunx/http` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /users/:id`（req/s · p50 · CPU µs · RSS） | — | **22,290 · 24.0ms · 43.5 µs · 46.2 MiB** | 21,465 · 32.0ms · 46.2 µs · 40.3 MiB | 20,691 · 37.3ms · 45.6 µs · 48.2 MiB | 20,181 · 38.0ms · 47.6 µs · 49.0 MiB | 19,109 · 40.9ms · 48.8 µs · 51.7 MiB |
| `POST /echo`（req/s · p50 · p95 · CPU µs · RSS） | 12,693 · 62.4ms · 125.0ms · 76.4 µs · 48.5 MiB | **19,006 (+49.7%) · 44.1ms · 95.3ms · 49.5 µs (−35.2%) · 46.8 MiB** | 19,070 · 43.4ms · 97.6ms · 47.4 µs · 40.9 MiB | 19,271 · 44.2ms · 97.2ms · 51.7 µs · 48.1 MiB | 18,813 · 45.2ms · 99.6ms · 51.4 µs · 49.2 MiB | 17,824 · 47.7ms · 101.0ms · 53.0 µs · 51.9 MiB |

> 结论：在 `c=1000` 下，`GET /users/:id` 的 `@sunxjs/http` 吞吐（`22,290 req/s`，`103.8% native`）、服务端 CPU（`43.5 µs/req`）与框架侧 RSS（`46.2 MiB`）均位列第 1；`POST /echo` 吞吐提升 **+49.7%** 至原生的 `99.7%`，服务端 CPU 下降 **−35.2%** 至 `49.5 µs/req`（全部 4 个框架中最低），峰值 RSS `46.8 MiB`（全部 4 个框架中最低）。

**2. 六方全量 `bench:http --update-docs` 连续三次复测记录（与正式快照护栏说明）**

在 `c=1000` 改造后执行了 3 次完整 6 框架全并发复测（`BENCH_SAMPLES=3`, `BENCH_HEAVY_SAMPLES=1`）：

- **Run A（`2026-12-14T07:18:49Z`）**：`@sunxjs/http` 全部 16 单元 **0.000% 错误**；`GET /users/:id c=1000` 提升至 `10,988 req/s`（**93% native**，`p50 68.5ms` 优于 native `75.4ms`），`POST /echo c=1000` 提升至 `9,808 req/s`（**92% native**，领先 Elysia `7,861` +24.8%、Hono `7,485` +31.0%）；启动 `75ms`（快于 Elysia `77ms`、dunx `104ms`），RSS `40.7 / 58.5 MiB`。因第 3 轮第三方 `hono json c=50` 出现 2 次 Windows 回环瞬时错误（`0.003%`），`--update-docs` 护栏拒绝覆写快照。
- **Run B（`2026-12-14T07:37:28Z`）**：`POST /echo c=1000` 达 `10,342 req/s`（**110% native，全榜第 1**）；因第 2 轮 `sunx middleware c=100` 出现 2 次回环瞬时错误（`0.003%`）被护栏拒绝。
- **Run C（`2026-12-14T07:57:09Z`，`BENCH_HEAVY_BATCH=8`）**：`@sunxjs/http` 全部 16 单元 **0.000% 错误**；启动 **`72ms`**，RSS **`40.8 / 58.2 MiB`**（Ready 与 Peak 均低于 `@dunx/http` `45.2 / 59.6` 与 Elysia `41.9 / 60.6`）；4 个 `c=1000` 场景全部位列框架第 1：`GET /json 21,688`（**112% native**）、`GET /users/:id 21,421`（**92% native**，`p50 45.9ms`）、`POST /echo 20,227`（**93% native**，`p50 47.5ms`）、`GET /mw 13,933`（`p50 41.6ms`）；全部 12 个 `c=10/50/100` 单元均达原生的 `96%–117%`。因第 2 轮第三方 `elysia params/post c=100` 出现 1/5 次 Windows 回环瞬时错误（`0.001%/0.009%`），`--update-docs` 护栏按规范保持 `docs/components/http-benchmark.json` 为此前零错误的 `06:55:30.050Z` 快照（我们严格遵循不放宽护栏、不手改快照 JSON 的原则；在 Linux 或空闲环境运行 `bun run --cwd packages/http bench:http --update-docs` 即可刷新交互图表快照）。

**验证**：`bun --cwd packages/http test` **204 pass / 0 fail**（含 `LazyTrackerController` 惰性追踪/中止回归测试）。

## 优化记录（2026-12-14 深度优化）：原生路由表特化、共享上下文模板、侵入式追踪与懒加载转换

针对上一轮（`02:30:30Z`）在 `c=50` 端到端实测中吞吐落后 `@dunx/http` 且 Ready/Peak RSS 偏高（`47.1 / 72.5 MiB`）的问题，本轮基于同机交错 A/B + 服务端 `CPU µs/req` 与分模块 RSS 归因，落地 6 项直接命中端到端热路径与常驻内存的结构性改造（公开 API、路由语义与 `INVARIANTS.md` 全不变量保持 100% 等价）：

1. **三层特化 `Bun.serve({ routes })` 原生路由处理器（`src/server/dispatch.ts`）**：`nativeRoutes()` 将规范 ASCII 静态路径与同 Method 无重叠 `:param` 路径直接注册到 Bun 原生（Zig）路由表，重叠参数、`*` 通配、非 ASCII 路径与保留参数名（`__proto__`/`constructor`/`prototype`）继续走 JS Segment Trie，保证 TCP 与 `app.inject()` 100% 语义等价（由 `test/property/native-routes.property.test.ts` 120 组随机属性测试守护）。按路由类型编译 3 档专用处理器：
   - **Tier 1（零参快路由，如 `GET /json`）**：单布尔 `#draining` 检查 + 预绑定 `invokeZero()` + `instanceof Response` 直出，跳过 `req.method` FFI 与 `RequestContext` 构造；
   - **Tier 2（带上下文快路由，如 `GET /users/:id`、`POST /echo`）**：非 `GET` 跳过 `req.method` FFI，零拷贝直读 Bun 原生 `req.params`（消除每请求 `Object.create(null)` 与循环复制），同步返回 `Response` 走 `ctx.fastClose()` 直出；
   - **Tier 3（中间件/Schema 路由，如 `GET /mw`）**：无 Schema/SSE 终端直接透传 `Response`，异步收尾改用零闭包 `async/await`（`#awaitFast` / `#awaitChain`）替代每请求 2 个 `.then()` 闭包。
2. **共享 `RouteContextTemplate` + 6 槽位 `RequestContext` + `fastClose()`（`src/context/request-context.ts`）**：将路由恒定字段（`route`、`method`、`path`、`moduleRef`、`serverRef`、`trustedProxies`）抽离为每路由共享模板，请求期 `new RequestContext(req, tpl)` 从 11 参数/11 字段缩减至 2 参数/6 槽位（`30.6 → 10.0 ns/op`）；未触碰 `#bag` 时 `fastClose()` 单分支标记关闭并跳过 Cookie/Scope/Abort 检查。
3. **侵入式 O(1) 数组交换 `RequestTracker`（`src/server/tracker.ts`）**：以 `RequestContext._trackIdx` + 尾部交换弹出替代每请求 `Set.add`/`Set.delete`（`33.7 → 4.8 ns/op`，**7× 提速**，零哈希表分配）。
4. **`@sunxjs/transform` 懒加载 `oxc-parser` + 零依赖快路径（`packages/transform/src/transform.ts`）**：移除顶层 `oxc-parser` 静态导入，为纯零参顶层类提供词法安全快路径（遇 `constructor`/`extends`/`declare`/`.tsx`/正则/模板插值即回落完整 `oxc-parser`），并对 `@sunxjs/core`/`@sunxjs/http` 库源码标注 `// @sunxjs/transform-ignore`，消除常驻 ~5 MiB 原生 `.node` 内存与 ~45 ms 启动解析开销。
5. **`@sunxjs/core` 懒加载 `node:fs/promises`、`node:path` 与 `Bun.pathToFileURL`（`packages/core/src/config/loader.ts`）**：仅在调用 `loadConfig()` 时加载文件模块，减少默认进程常驻内存约 ~1 MiB。

**1. 进程内完整分发（`bench/inproc.bench.ts`，Bun 1.4.6，20,000 ops × 5 轮）**

| Workload | 优化前 (ns/op · heapΔ) | 优化后中位 (ns/op · heapΔ) | 最小 (ns/op) | 耗时 / 堆分配变化 |
| --- | ---: | ---: | ---: | --- |
| `fast-json` | 1,198.4 · 173 KiB | **1,133.0 · 2 KiB** | 1,001.7 | −5.5% · **−98.8% heapΔ** |
| `fast-params` | 1,456.8 · 4 KiB | **1,213.9 · 2 KiB** | 1,153.6 | **−16.7%** · −50.0% heapΔ |
| `fast-object` | 989.2 · 4 KiB | **867.9 · 3 KiB** | 787.2 | **−12.3%** · −25.0% heapΔ |
| `mw(3 sync)` | 1,651.1 · 954 KiB | **1,264.7 · 3 KiB** | 1,186.6 | **−23.4%** · **−99.7% heapΔ** |
| `mw(3 async)` | 2,250.3 · 1,027 KiB | **1,995.3 · 13 KiB** | 1,830.1 | **−11.3%** · **−98.7% heapΔ** |
| `mw(3 async) + timeout 30s` | 2,619.9 · 1,227 KiB | **2,329.1 · 52 KiB** | 2,226.0 | **−11.1%** · **−95.8% heapΔ** |
| `post(echo)` | 2,373.3 · 1,076 KiB | **2,036.4 · 5 KiB** | 1,953.2 | **−14.2%** · **−99.5% heapΔ** |

**2. 低噪声同机交错 A/B（`c=50`，5 轮 × 2s，含服务端 `CPU µs/req` 与 RSS）**

| 场景 | `sunx-prev`（改造前） | **`sunx`（改造后）** | `@dunx/http` | `ElysiaJS` | `Hono` | `Bun.serve` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /users/:id`（req/s · p99 · CPU µs） | 19,481 · 4.80ms · 49.0 | **20,637 · 4.62ms · 46.8** | 20,533 · 4.77ms · 47.6 | 19,708 · 5.12ms · 50.3 | 19,284 · 5.07ms · 50.7 | 19,860 · 4.76ms · 46.4 |
| `POST /echo`（req/s · p99 · CPU µs） | 15,717 · 6.15ms · 61.8 | **17,523 · 5.42ms · 55.3** | 16,502 · 5.89ms · 58.0 | 15,220 · 6.42ms · 57.8 | 15,345 · 6.49ms · 57.8 | 17,156 · 5.56ms · 55.6 |
| `GET /mw`（req/s · p99 · CPU µs） | 16,160 · 6.33ms · 57.7 | **17,876 · 5.89ms · 53.7** | 17,404 · 6.10ms · 53.0 | 16,646 · 6.18ms · 57.0 | 15,143 · 6.01ms · 62.8 | 18,982 · 5.21ms · 51.5 |
| `RSS / Peak`（MiB） | 44.7 / 59.0 | **41.8 / 52.5** | 44.3 / 54.2 | 47.5 / 61.5 | 43.1 / 54.3 | 34.9 / 45.0 |

> 注：该轮 `GET /json` 中 `sunx` CPU 从 `48.28` 降至 `45.68 µs/req`（接近 `Bun.serve` `44.27 µs/req`）；同组 `dunx`/`elysia` 受 i5-13400 大小核调度跳变至 ~40k req/s，不作跨态排名。

**3. 端到端六方全量重测（当前正式快照：`2026-12-14T06:55:30.050Z`，通过 `--update-docs` 全护栏写入 `docs/components/http-benchmark.json`）**

配置：3 samples × 1.5s（`c=1000` 为 1 sample + 250s 冷却），全部 96 单元 **0.000%** 错误率。

- **内存（RSS，Ready / Peak）**：**@sunxjs/http `40.4 / 58.0 MiB`**（较前次 `47.1 / 72.5 MiB` 下降 **Ready −6.7 MiB / Peak −14.5 MiB**），**峰值 RSS 在全部五个框架中最低**（优于 Hono `38.0 / 58.1`、dunx `45.0 / 59.6`、Elysia `42.0 / 63.1`、NestJS `70.1 / 129.0`；`Bun.serve` 基线 `35.2 / 49.7 MiB`）。
- **启动到 READY**：**sunx `91ms`**（较前次 `152ms` 提速 **40%**；对比 native `56ms`、hono `56ms`、elysia `77ms`、dunx `87ms`、nest `306ms`）。
- **相对原生均值与亮点**：全部 16 个 `(workload × concurrency)` 单元均值达原生 `Bun.serve` 的 **99.4%**（其中 `GET /users/:id` 在 `c=10/50/100` 均居全部框架第 1：`18,458 / 18,766 / 17,820 req/s`；`GET /mw` `c=50` 达 `17,018 req/s`，`p50 2.425ms`、`p99 6.201ms` 均居第 1；`GET /json` `c=10/1000` 与 `POST /echo` `c=10` 均居第 1）。受 Windows 混合核同机波动影响，部分单元格（如 `GET /json c=50`、`POST /echo c=50`、`GET /mw c=100`）仍存在 ±5–10% 同机抖动，完整数据见 `docs/components/http-benchmark.json`。

## 优化记录（2026-12-14）：13 文件架构收敛、Segment Trie、热路径零分配与六方重测

本轮在不破坏任何公开契约的前提下（`test/public-api.test.ts` 精确 63 个运行时导出、`@sunxjs/http/typebox` 子路径与全部公开 TypeScript 类型零变更），完成了结构精简、算法升级、热路径零分配改造以及 6 个反例 Bug（CE1–CE6）的修复与形式化验证。

**源码瘦身（`packages/http/index.ts` + `packages/http/src/**`，`vp fmt` 统一格式化后）**

| 指标 | 重构前 | 重构后 | 变化 |
| --- | ---: | ---: | ---: |
| 源文件数（`src` 子目录数） | 33 文件（9 目录） | **13 文件（1 目录）** | **−60.6%**（删除 20 文件 / 8 目录） |
| 源码字节数 | 282,356 B | **201,737 B** | **−28.6%** |
| 格式化总行数（`vp fmt`, `printWidth: 100`） | 7,409 行 | **5,854 行** | **−21.0%** |

> 说明：`package.json` 导出 `./typebox` 固定保留 `src/validation/typebox.ts` 1 个子目录；所有热路径特化（1/2/3 层中间件位掩码展开、单子 Trie 直比、无参数 handler 省略 `RequestContext`、静态路由零分配表）与 `vp fmt` 风格均完整保留，未通过牺牲可读性或热路径性能来人工压缩行数。

**关键实现改动**

1. **按 Method 分片的 Segment Trie + 单子静态直比（`src/routing/matcher.ts`）**：取代原 O(N) 线性动态路由扫描；使用可复用 `Int32Array` `SCRATCH` 切片消除每请求段数组分配；单子静态节点用 `onlyKey` + `path.startsWith(k, s)` 直接比较，跳过 `Map.get()` 与 `path.slice()`；由 `Theorem 1` 穷举证明与旧线性优先级规范完全同构。
2. **中间件与零分配热路径（`src/middleware/compose.ts`、`src/server/route-compiler.ts`、`src/context/request-context.ts`）**：1/2/3 层中间件位掩码展开；`usesBodyLimit` WeakSet 标记使非 `bodyLimit` 路由跳过 `Content-Length` FFI 读取；无参数 handler 省略 `RequestContext` 构造；`RequestContext` 位置快速参数消除 options 对象分配；移除 `cookies.ts` / `middleware.ts` 顶层 `node:crypto` 导入改用 `Bun.CryptoHasher` + 懒加载 `timingSafeEqual`。
3. **修复 6 个新发现反例（CE1–CE6，详见 `INVARIANTS.md`）**：authority-only URL `extractPathname` 截断（CE1）、超时轮多拍事件循环卡顿追赶（CE2）、`dispose()` 后访问 `ctx.scope`/`wsCtx.scope` 泄漏（CE3）、大小写混合 HTTP Method 绕过安全中间件与 `HEAD` 剥体（CE4）、根通配 `/*` 匹配 `/` 缺失 `params["*"]`（CE5）、`bodyLimit`/`etag` 在 `clone().body` 超限时 `await reader.cancel()` 触发 WHATWG `tee()` 永久死锁（CE6）。

**1. 算法级组件微基准（`bench/algorithmic.bench.ts`，Bun 1.4.6，5 轮中位数）**

| 基准项 | 旧实现基线 | 新实现 | 加速比 |
| --- | ---: | ---: | ---: |
| 动态路由匹配（250 路由，尾部命中） | 2,442.9 ns | 190.6 ns | **12.8×** |
| 动态路由匹配（250 路由，未命中） | 1,733.8 ns | 112.4 ns | **15.4×** |
| 动态路由匹配（1,000 路由，尾部命中） | 8,204.1 ns | 175.4 ns | **46.8×** |
| 动态路由匹配（1,000 路由，未命中） | 6,649.2 ns | 125.8 ns | **52.9×** |
| 动态路由匹配（2,500 路由，尾部命中） | 21,430.3 ns | 192.2 ns | **111.5×** |
| 动态路由匹配（2,500 路由，未命中） | 16,827.5 ns | 110.5 ns | **152.4×** |
| 超时轮 `tick()` 维护（10,000 在途请求，分桶 O(1) vs `Set` 全扫） | 14,430.5 ns | 30.8 ns | **468.5×** |
| `extractPathname` vs `new URL().pathname` | 141.6 ns | 53.6 ns | **2.6×** |

**2. 进程内完整分发微基准（`bench/inproc.bench.ts`，Bun 1.4.6，20,000 ops × 5 轮中位数）**

| Workload | 优化前基线 (ns/op) | 优化后中位 (ns/op) | 最小值 (ns/op) | 堆增量 (KiB) | 变化 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `fast-json` | 1,198.4 | **1,162.2** | 1,051.3 | 173 | −3.0%（前次单测最低 1,035.7） |
| `fast-params` | 1,456.8 | **1,265.1** | 1,233.0 | **4** | **−13.2%** |
| `fast-object` | 989.2 | **911.8** | 821.6 | **4** | **−7.8%** |
| `mw(3 sync)` | 1,651.1 | **1,367.3** | 1,346.5 | 954 | **−17.2%** |
| `mw(3 async)` | 2,250.3 | **2,055.6** | 1,877.8 | 1,027 | **−8.7%** |
| `mw(3 async) + timeout 30s` | 2,619.9 | **2,590.4** | 2,450.8 | 1,227 | −1.1% |
| `post(echo)` | 2,373.3 | **2,288.2** | 2,130.5 | 1,076 | −3.6% |

**3. 端到端六方全量重测（快照 `2026-12-14T02:30:30.498Z`，已通过 `--update-docs` 全护栏写入 `docs/components/http-benchmark.json`）**

配置：3 samples × 1.5s（`c=1000` 为 1 sample + Windows `TIME_WAIT` 250s 冷却），全部 96 个单元错误率 **0.000%**。

- **3 中间件（`GET /mw`，含完整 next 洋葱链）**：`@sunxjs/http` 在 `c=10/50/100` 均**超越 Hono 5.0.1 与 ElysiaJS 2.0.0-rc.7**：
  - `c=10`：@sunxjs/http **19,999 req/s**（p50 `0.408 ms`）vs Elysia `18,862`（`0.431 ms`）vs Hono `17,274`（`0.464 ms`）vs NestJS `10,702`；
  - `c=50`：@sunxjs/http **19,511 req/s**（p50 `2.174 ms`）vs Elysia `18,292`（`2.381 ms`）vs Hono `17,182`（`2.513 ms`）；
  - `c=100`：@sunxjs/http **18,254 req/s**（p50 `5.156 ms` / p99 `9.005 ms`）vs Elysia `17,231`（`5.278 / 9.792 ms`）vs Hono `15,477`（`6.026 / 11.141 ms`）；
  - `c=1000`：@sunxjs/http **11,471 req/s**（`91% native`，p50 `66.6 ms`）优于 Hono `10,690`（`76.5 ms`）与 dunx `10,802`（`73.5 ms`）。
- **GET JSON / 路由参数 / POST JSON（c=10/50/100）**：
  - `GET JSON c=10`：@sunxjs/http **50,168 req/s**（`92% native`，p50 `0.159 ms`），领先 Hono `43,988`（**+14.0%**）与 dunx `49,251`；
  - `GET route params c=10/50`：@sunxjs/http **21,980 / 21,439 req/s**（`87% / 93% native`），均小幅领先 Elysia（`21,567 / 20,377`）与 Hono（`21,374 / 20,873`）；
  - `POST JSON c=10/50/100`：@sunxjs/http **16,937 / 17,826 / 17,238 req/s**，全部领先 Hono（`15,803 / 17,604 / 16,298`），且 `c=100` p99 `9.460 ms` 优于 Hono `10.947 ms` 与 dunx `14.878 ms`；
  - `c=1000` 单样本噪声说明：`c=1000` 仅有 1 次采样且与 `oha` 同机竞争 CPU，本轮 `@sunxjs/http` 在 `GET route params c=1000`（`4,150 req/s`）与 `POST JSON c=1000`（`5,904 req/s`）出现 Windows 单样本调度抖动离群值，完整保留在快照中不做修饰。
- **内存（RSS，Ready / Peak）**：Bun.serve `35.5 / 50.8 MiB`；**@sunxjs/http `47.1 / 72.5 MiB`**（较 2026-12-11 快照 `58.6 / 76.2 MiB` 下降，但同机 Bun.serve 基线亦从 `47.2` 降至 `35.5 MiB`，`@sunxjs/http - native` Ready 差值约 `+11.6 MiB`，与 `@dunx/http` `45.6 / 62.3 MiB` 的 `+10.1 MiB` 接近，主要来自 `--preload @sunxjs/transform` + `@sunxjs/core` DI 容器）；Elysia `42.6 / 67.8 MiB`；Hono `38.9 / 59.4 MiB`；NestJS `70.5 / 134.7 MiB`。
- **启动到 READY**：native `51ms`、hono `68ms`、elysia `75ms`、**sunx `152ms`**、dunx `258ms`、nest `505ms`。

**验证**：`bun --cwd packages/http test` **201 pass / 0 fail**（19,628 断言，含 5 项有限域穷举证明 + 12 项历史 Bug/CE1–CE6 属性回归套件）。

## 优化记录（2026-12-11）：热路径分配、超时轮与响应构造

本轮落实上文 P0/P1 中的可等价实施项，**只改内部实现**：公开 API、路由语义、中间件 `next()` 契约、超时精度、Cookie 合并与 dispose 顺序均未改变。口径统一为 raw `Request` 注入与同机配对 A/B，未改 harness、未放宽任何 `--update-docs` 护栏。

**改动**

1. `src/server/tracker.ts`：共享超时轮从「每请求一个 entry 对象 + Set 增删 + 每 250ms 全表扫描」改为**按 tick 分桶 + 可复用槽位池**。取消为 O(1) 标记与归还（带回调 token，旧取消函数不会误伤被复用槽位）；deadline 仍以真实时钟为准并做 tick 命中校验，保证不提前触发；空闲 4 个 tick 后才停 `.unref()` ticker，避免连续请求反复创建 interval；回调抛错时把剩余槽位重新入轮。
2. `src/routing/response.ts`：默认分支（无自定义响应头）先以最少参数构造 `Response`，再 `headers.set("content-type", ...)`，避免 `new Response(body, { headers })` 的一次 Headers 解析/复制；自定义/prepared 头、204/304 剥体、`SseStream` 分支不动。
3. `src/middleware/compose.ts`：逐层 `try/catch` 收敛为链顶一次；`next()` 对已是 Promise 的下游结果直接透传，对同步值仍按 `() => Promise<Response>` 包装；二次 `next()` 拒绝与错误传播顺序不变。
4. `src/server/http-server.ts`：`#withTimeout` 用 `Promise.withResolvers()` 去掉一层执行器闭包与冗余 `.then`，去掉幂等 `finish()` 的重复调用；`Bun.serve` 的 `fetch` 改为预绑定 `#dispatch`（少一层箭头调用）；无 Gateway 时不再传空的原生 `routes` 表。
5. `src/routing/matcher.ts`：修复未提交版尾部通配 `*` 只收集首段的回归（`/files/*` 命中 `/files/docs/2026/spec.md` 时应为 `docs/2026/spec.md`），恢复与 HEAD 一致的语义。
6. 测试守护：新增 `test/property/timeout-wheel.property.test.ts`（槽位复用/交错取消/重复取消/clear 边界），修正 `responses.property.test.ts` 对 `-0` 的过强属性预期（JSON 序列化本就把 `-0` 规范化为 `0`，与框架行为无关）。

**组件级 A/B**（同机同进程交替多轮取中位，ns/op）

| 组件 | before | after | 变化 |
| --- | ---: | ---: | ---: |
| `scheduleTimeout(30s)` + cancel | 183.5 | 79.2 | 2.32× |
| 同上，1000 条在途交错取消 | 75.2 | 50.4 | 1.49× |
| 3 层 async 中间件链（含 await） | 696.1 | 677.5 | +2.7% |
| 3 层同步中间件链 | 230.5 | 214.2 | +7.1% |
| JSON 响应默认构造 | 343.1 | 247.6 | −27.8% |
| 完整分发 `fast-object` | 1305.7 | 995.8–1128.6 | −14～24% |
| 完整分发 `mw(3 async) + 30s 超时` | 2919.4 | 2579.3–2599.8 | −11% |

完整分发用新增的 `bench/inproc.bench.ts`（`bun --preload @sunxjs/transform/preload ./bench/inproc.bench.ts`），20,000 ops × 5 轮交替、raw `Request`；`fast-json`/`fast-params` 等返回 `Response` 透传的 workload 在噪声内（±5%）。

**端到端配对 A/B**：两轮独立运行，各 4 轮 × 4 workload × c=10/50，1s 采样 + 0.5s 预热，优化前/后两个服务常驻并交替测量、顺序轮换。吞吐比中位约 **+3～5%**，多数单元 +1～9%，个别单元出现 −9%～+31% 的同机噪声；p50 多数 ≤100%，p99 波动更大。Ready RSS 50.1/50.7 → 50.4/50.3 MiB、Peak 65.6/66.0 → 66.0/67.9 MiB，**均在噪声内，不宣称常驻/峰值内存下降**；内存收益体现在每请求分配率（稳态超时槽位零分配、少一层 Promise/闭包与 Headers 解析）而非 1s 采样的 RSS。第一轮 1 次连接错误，第二轮 0 次。

**未采纳的候选**（同进程 A/B 实测）：把 `#executeChain` 的 async 改写为 `.then` 链（80.7 → 110.7 ns/op，更慢）；缓存 `ResponseInit` 模板（差异在噪声内）；原生 `routes` wholesale 替换、CookieJar 克隆回退、按 feature lazy import（分别破坏 inject/TCP parity、Cookie 安全性与公共导出面）。

**验证**：`bun --cwd packages/http test` 184 pass / 0 fail（8,620 断言）；`bun check -p packages/http` 无类型错误；`vp check` 格式与 lint 通过；`bun run verify` 全阶段通过。本轮**未**重生成 `docs/components/http-benchmark.json`：该快照需满足 `--update-docs` 的 3 samples × 1.5s × 全并发且零错误护栏，短时 A/B 不足以替代，写回会构成口径造假。

## 当前瓶颈量化分析（2026-12-11）

本节基于分析时的 `docs/components/http-benchmark.json` 快照（`2026-12-11T00:58Z`）、组件级微基准与独立进程 RSS 采样，定位**当时**未达最优的具体瓶颈，给出措施、三项指标的预期改善、权衡与验证方式。所有 ns/op 为同机 Bun 1.4.6 进程内注入测量（warmup 后多轮交替），仅用于相对比较；端到端结论仍以 `vs native` 与 A/B 配对为准。**该快照随后被 `04:34Z` 的同口径重测替换，见下方"2026-12-11 运行要点"；本节引用的绝对值与百分比是分析时的基线，不代表当前快照，也不构成已实施的优化。**

### 口径校正：先排除一个假瓶颈

`server.fetch(input)` 支持三种入参，`toInjectRequest()`（`http-server.ts:260`）在非 `Request` 入参时要构造 `new URL` / `new Request` / `new Headers`：

| 注入形态 | 耗时 |
|---|---:|
| `fetch(options)` | 1961.4 ns/op |
| `fetch(string)` | 1269.4 ns/op |
| `fetch(raw Request)` | 904.0 ns/op |

因此此前记录的"快路径 1.9–2.3 µs/次"里约 **1 µs 是注入请求构造，不是框架热路径开销**。改用 raw `Request` 后，`#dispatch` + 路由匹配 + `RequestContext` + 响应构造合计约 904 ns/op，与裸 `Bun.serve` 同构 handler 的约 878 ns/op 几乎持平。结论：**纯分发层已经压得很薄，剩余差距集中在可选特性（中间件链、超时、响应归一化）与高并发下的分配/GC 放大**；任何以"重写 dispatcher"为目标的优化收益上限都只有几十纳秒。后续微基准统一使用 raw `Request`。

### 组件级耗时与分配基线

| 组件 | ns/op |
|---|---:|
| `extractPathname` | 40.0 |
| 静态匹配 / 动态匹配 | 16.5 / 90.0 |
| `new RequestContext`（GET / POST+snapshot） | 39.6 / 49.0 |
| `ctx.dispose()`（无 scope） | 46.6 |
| `tracker.begin+finish` | 40.2 |
| `scheduleTimeout` coarse + cancel | 431.2 |
| `composeMiddleware` 0 / 1 / 3 层（调用不 await） | 395.1 / 696.2 / 982.4 |
| `normalizeResult`（对象）/ `new Response(JSON.stringify(...))` | 459.8 / 389.6 |
| `Response.json(v)` / `JSON.stringify` only | 209.5 / 51.4 |
| `CookieJar.apply()` 写 Cookie / 无 pending / 裸 `new Response` | 1080.6 / 139.9 / 136.6 |

| 完整分发（raw `Request` 口径换算前的 A/B 对照） | ns/op |
|---|---:|
| FAST static-Response / dynamic-Response / object-result | 1939.8 / 2371.8 / 1923.7 |
| MW(3 层) static-Response / dynamic-Response / object-result | 2923.3 / 3237.0 / 3027.7 |

堆分配（同一次数循环，delta KiB）：FAST 16–53、MW 1014–1055，即三层中间件使分配量放大约 20–60×。

RSS 归因（各为独立进程，含 Bun 运行时基线，**不可相加**）：无 preload 42.9 MiB；加 `@sunxjs/transform` preload 46.0 MiB；再加 `@sunxjs/http` 60.4 MiB。单模块入口采样：`@sunxjs/core` 52.9、`builtin.ts` 52.6、`http-server.ts` 60.0、`context.ts` 50.8、`validation/input.ts` 48.3、`ws/runtime.ts` 48.7 MiB。

### 瓶颈 1：中间件链强制 Promise 化（收益最大）

**成因。** `composeMiddleware()`（`middleware/compose.ts:11`）用 `reduceRight` 逐层生成闭包，每层持有独立的 `called` 标志与 `try/catch`，且 `next()` 恒通过 `Promise.resolve(downstream(ctx))` 返回 `Promise<Response>`。即使三层中间件与 handler 全部同步，仍产生 3 个 Promise、3 个微任务边界和 3 组闭包对象。实测每层约 +200 ns，`server.fetch()` 快路径与三层中间件差 +0.98～1.10 µs；堆分配放大 20–60×。

**影响。** 吞吐：中间件 workload 是快照里最弱的一项（c=100 91.5%、c=1000 80.0%，10,707 vs 13,391 req/s）；延迟：c=1000 p50 67.98 vs 39.52 ms；内存：高并发分配率推高 GC 频率与 Peak RSS，并放大 p99 长尾。这是"并发越高差距越大"曲线的主要解释。

**优化措施。** 启动期编译**同步链分支**：按 `HttpMiddleware` 是否声明异步、是否在 `next()` 之后还有逻辑分类；对全同步且无 after-next 的链生成直线函数（无 Promise、无逐层 `called`、`try/catch` 上移到链顶一层），仅在真正需要跨异步边界处保留一个 `Promise.resolve`。以 opt-in 编译分支实现，保留原链作为语义参照与回退；不改动 `next()` 的公开返回类型。

**预期改善。** 三层中间件额外成本 +1.09 µs → +0.2～0.3 µs（约 −0.8 µs/req）；分配量降一个数量级；中间件 workload 预计 80% → 88–93% native，p50 67.98 → 50–58 ms，p99 降 15–25%；Peak RSS 降 2–5 MiB。纯 JSON 快路径不受影响。

**权衡。** `next()` 恒为 `Promise<Response>` 是 `COMPATIBILITY.md` 固定的契约，不能用"返回同步值"的破坏式改法；错误传播顺序、`next()` 二次调用拒绝、after-next 逻辑、Cookie 合并与 dispose 顺序必须逐位等价。编译分支会略微增加启动期复杂度（历史优化记录第 41 行已否决"改写异步 `#executeResult` 的 Promise 链"，本措施限定在**启动期编译同步链**，不动异步执行与清理顺序，是不同方案）。

**验证。** `fast-check` 生成 0–5 层、同步/异步混排、抛错/二次 next/after-next 组合，对旧链与新链双跑断言状态码、响应头、调用顺序、dispose 时序完全一致；复用 `/tmp/profile2.ts` 类微基准与堆分配脚本；`BENCH_QUICK=1` 前后对比中间件 workload；`bun run verify`。

### 瓶颈 2：默认 30s 超时轮在每次异步请求上登记

**成因。** `#timeout = options.timeout ?? 30_000`（`http-server.ts:394`），`#runChain` 与 `#handleRoute` 在 `timeout > 0` 时统一套 `#withTimeout`。`RequestTracker.scheduleTimeout()` 对 ≥1000ms 复用 250ms 共享 ticker，但每请求仍要 `Date.now()`、构造 `CoarseTimeoutEntry` 对象、Set 增删与取消闭包，实测 431.2 ns/op；异步路由开 30s 超时比 `timeout: 0` 多 0.58～0.69 µs/op（2052/2187 → 2635/2876 ns）。

**影响。** 该成本**不出现在基准里**：harness 的 `sunxServer()` 设了 `timeout: 0`（`http-framework.bench.ts:908`，`RESULTS.md` fairness 段亦注明），因此基准吞吐未反映生产默认配置。生产环境异步路由每请求多约 0.6 µs 与若干小对象，间接推高 p50/p99 与 GC 压力；对吞吐影响约 3–8%（异步密集场景）。

**优化措施。** (a) 惰性登记：仅在 work 确实进入异步等待时注册超时，已 settle 的同步值不建 entry；(b) 桶化：用 epoch 环形桶数组替代 `#timeouts` Set + 每请求对象，取消改为索引置空，250ms tick 只扫描当前桶；(c) 保留 <1000ms 的精确 `setTimeout` 分支不变。**不建议**关闭默认超时（削弱慢请求防护）。

**预期改善。** 异步路径 −0.3～0.5 µs/req，生产 p50/p99 −2～5%，异步吞吐 +3～8%；内存分配略降（非主要收益）。

**权衡。** 桶化后超时精度仍是 250ms 粒度（不劣于现状）；drain 期间 `abortAll()`、`clear()` 与 `#stopTimeoutTicker()` 的时序、以及 504 与 body cancel 的竞态必须保持；惰性登记要小心不漏掉"同步返回但 body 是流"的 SSE 分支（当前 `route.sse` 已强制 `timeout = 0`，见 `http-server.ts:922`）。

**验证。** 扩展 `test/property/timeout.property.test.ts`（现覆盖 fc 生成 timeout 1–25ms vs delay 40–90ms 断言 504/200）到大延迟、并发取消、同桶多请求；`RequestTracker` 单测断言取消后 ticker 停止与 drain 收敛；新增"默认配置"对照 workload 与 `timeout: 0` A/B。

### 瓶颈 3：对象响应的 `Response` 构造成本

**成因。** `normalizeResult()`（`route/responses.ts:101`）对对象走 `JSON.stringify` + `new Response(serialized, { status, headers })`。即使状态是默认 200、头是冻结常量 `JSON_HEADERS`，显式 `ResponseInit` 仍触发一次 `Headers` 解析/构造：`JSON.stringify` 仅 51.4 ns，而完整构造 389.6～459.8 ns；`Response.json(v)` 无 init 时 209.5 ns，加上 `{status, headers}` 后回到 417.4 ns，说明 **init 本身约 +190 ns**。

**影响。** JSON workload c=50 为 83.2%（24,625 vs 29,585 req/s），p50 2.08 vs 1.34 ms；每请求多一个 `Headers` 对象与一次头解析，高并发下放大分配率。

**优化措施。** 对"默认状态 + 无自定义 `responseHeaders`"的常见分支使用无 init 构造再补 `content-type`（或缓存可复用的 `ResponseInit` 模板，但只复用 init/Headers 模板，**绝不复用 `Response` 实例**）；`prepareResponseHeaders()` 已为自定义头做过启动期预处理，可把同样的"启动期归一化、热路径零额外 Headers"思路推广到默认分支。

**预期改善。** −180～250 ns/req；JSON workload 吞吐 +2–5%，p50 小幅下降；每请求少一个 `Headers` 分配。

**权衡。** `Response.json()` 的 content-type 是 `application/json`（无 charset），而当前公开契约为 `application/json; charset=utf-8`，**必须先验证头等价性**，不能直接用 `Response.json()` 替换；204/304 剥体、`SseStream`、null/string 分支的 parity 需逐项覆盖。共享/缓存 `Response` 实例是刚修复的跨请求 `Set-Cookie` 泄漏的根因（`INVARIANTS.md`），此优化不得引入任何响应实例复用。

**验证。** 响应归一化 parity 属性测试（对象/字符串/null/Response/SseStream × 显式状态 204/304/自定义头）；raw `Request` 注入 A/B；oha JSON workload 的 rps/p50/p99；`COMPATIBILITY.md` 头契约核对。

### 瓶颈 4：原生 `routes` 未用于 HTTP（**不是主要瓶颈，不建议 wholesale 替换**）

`Bun.serve({ routes: table, fetch: (request, server) => this.#dispatch(...) })` 中 `table` 只注册 gateway 的 GET upgrade，所有 HTTP 请求仍走 JS `fetch`。但路由解析实测仅 `extractPathname` 40 ns + 静态匹配 16.5 ns / 动态 90 ns，即**收益上限约 100 ns/req**。更关键的是语义探测显示原生 routes 与现有 `#dispatch` 在 raw path、尾斜杠、dot-segment、HEAD/小写方法归一化以及 inject/TCP parity 上不一致；`RESULTS.md` 第 41 行已明确否决该方案。

**可选措施。** 仅将"纯静态、无中间件、无超时、无 Cookie、返回固定字节"的极少数路由（如健康检查）以 **opt-in** 方式注册到原生 routes，其余保持单一 `#dispatch`；并保留 inject parity 回归。预期仅该类路由 −0.3～0.6 µs，整体吞吐 <2%，内存无改善，权衡却是两套路由语义与长期 parity 维护成本。**优先级 P3，默认不做。**

### 瓶颈 5：启动期模块图 / 常驻内存

**成因。** `@sunxjs/http` 的入口静态导入了 `@sunxjs/core`、middleware/builtin、context、validation、ws、sse、openapi 等整张模块图，并额外通过 `--preload @sunxjs/transform` 加载装饰器运行时。独立进程采样：42.9 → 46.0（preload +3.1 MiB）→ 60.4 MiB（+14.4 MiB）。快照中 Ready RSS 57.0 vs 45.7（+11.4 MiB）、Peak 72.9 vs 59.3（+13.6 MiB），即常驻比 native 高约 24%，启动到 READY 94ms vs 43ms。

**影响。** 直接决定内存指标落后；更大的模块图与堆基线影响缓存局部性与 GC 阈值，在高并发下间接影响 p99 与吞吐（约 1–3%）。

**优化措施。** (a) 按 feature 拆分入口，未使用 validation/ws/sse/openapi 时改为 lazy import；(b) 把装饰器元数据从运行时 `--preload` 改为 build-time AOT 生成，消除 preload 成本与部分启动时间；(c) 可选依赖按需解析，用 re-export + lazy getter 保持 `COMPATIBILITY.md` 的导出面不变。

**预期改善。** Ready −8～12 MiB（+11.4 → +2～4 MiB）、Peak −8～14 MiB（+13.6 → +3～6 MiB）；启动时间缩短；吞吐/p99 间接受益 1–3%。

**权衡。** AOT 引入构建步骤，牺牲"直接 `bun run`"的开发体验；lazy import 让首次命中该 feature 的请求变慢（冷启动延迟尖峰），并可能改变 DI 注册顺序与启动期错误时机；导出面不能收缩（`COMPATIBILITY.md` 与 `test/public-api.test.ts` 固定）。

**验证。** 把现有独立进程 RSS 采样脚本扩成 CI 回归门槛；冷/热首请求延迟对比；`--update-docs` 重新生成快照后核对内存列（docs 已新增 `使用内存 (MiB)`）；完整 `bun run verify` 与 docs build。

### 瓶颈 6：基准口径本身会误导优化方向（测量问题）

`sunxServer()` 的 `timeout: 0` 隐藏默认超时成本，且 sunx 是少数需要 `--preload` 的框架；进程内微基准若用 `fetch(options)` 会把注入构造算进框架开销（1961 vs 904 ns）。**措施：** harness 显式记录 `timeout` 配置并新增"默认配置"对照 workload；微基准统一 raw `Request`；快照注明 sunx 带 preload 与 `timeout: 0`。**预期：** 不改善产品指标，但避免把预算投错地方；**权衡：** 口径变化使历史快照不可直接比较；**验证：** 同一 commit 双口径跑并解释差异。

### 瓶颈 7：`CookieJar.apply()` 克隆（正确性换性能，建议保持）

为修复共享/缓存 `Response` 跨请求累积 `Set-Cookie`，`apply()` 现在总是构造新 `Response`：写 Cookie 路径 1080.6 ns/op，无 pending 路径 139.9 ns/op（与裸 `new Response` 的 136.6 ns 基本持平）。即**只影响写 Cookie 的路由，热路径不受影响**；约 +0.94 µs 是必要的安全成本。不建议再优化，仅在 `INVARIANTS.md` / `COMPATIBILITY.md` 记录为已知权衡，由 `cookies.property.test.ts` 与 `upgrade-p0-p2.test.ts` 守护。

### 组合预期与优先级

| 优先级 | 措施 | 吞吐 | 内存 | 延迟 |
|---|---|---|---|---|
| P0 | 同步中间件链编译 | 中间件 80% → 88–93% native | Peak −2～5 MiB | −0.8 µs/req，p99 −15～25% |
| P0 | 默认分支响应快速路径 | JSON +2～5% | 每请求少 1 个 Headers | −0.2 µs/req |
| P1 | 超时轮惰性登记 + 桶化 | 异步 +3～8%（生产配置） | 略降 | −0.3～0.5 µs/req |
| P1 | 模块图 lazy / AOT 元数据 | 间接 +1～3% | Ready −8～12 MiB、Peak −8～14 MiB | 启动缩短，首请求可能变慢 |
| P2 | 基准口径修正 | 无（防误判） | 无 | 无 |
| P3 | 原生 routes opt-in 快速通道 | <2% | 无 | 仅该类路由 −0.3～0.6 µs |
| — | `CookieJar.apply()` 克隆 | 保持 | 保持 | 保持（正确性优先） |

保守组合目标：中间件 workload 80% → 88–93%，JSON 83% → 86–90%，参数 90% → 92–95% native；Ready/Peak 差距从 +11.4/+13.6 MiB 收敛到 +2～4/+3～6 MiB；生产全特性异步路径约 2.6～2.9 µs → 1.3～1.6 µs。**上限仍是约 2×**（见"关于 100× 提速的可达性"），且 `RESULTS.md` 的 A/A 噪声下限为 ±5–10%，端到端小于 5% 的提升不应宣称。

### 统一验证方式

1. **语义 parity（先于性能）**：`fast-check` 对旧/新实现双跑同一生成输入，比对 status/body/headers/中间件调用顺序/dispose 时序；覆盖中间件组合、响应归一化、超时、Cookie。任何新增快路径都必须补一条属性测试（沿用"把修过的 bug 变成属性测试"的纪律）。
2. **微基准**：统一 `server.fetch(raw Request)`，固定 warmup + 交替块多轮，同时报告 ns/op 与 heap delta，避免只看耗时忽略分配。
3. **端到端**：`BENCH_QUICK=1 bun run bench:http`，六方框架、c=10/50/100/1000，记录 rps、p50/p95/p99、错误率、Ready/Peak RSS；用同一次运行内 `vs native` 与 A/B 配对比值，跨运行绝对值不作为结论。
4. **内存**：独立进程 RSS 采样（Ready + Peak），CI 设回归阈值；docs `--update-docs` 重生成快照并核对新增内存列。
5. **契约与文档**：`bun run verify`（`vp:check` → `typecheck` → `docs:typecheck` → `test` → `build`），并同步更新 `COMPATIBILITY.md`、`INVARIANTS.md`、本节与 `docs` 基准页说明。
6. **反例纪律**：若某措施改变了已记录不变量，先在 `INVARIANTS.md` 记录新边界或反例，再合入实现。

## 优化记录（2026-12-10）：请求分发与上下文微优化

本轮只改内部实现，不改变公开 API、路由语义或基准口径：

- **静态路由零分配命中**：`compileRouteMatcher` 在编译期为每个静态路由创建一次匹配结果；动态参数解码增加无 `%` 快速路径。
- **方法归一化延后**：先按原始 `request.method` 匹配，仅未命中时才 `toUpperCase()` 重试；HEAD → GET 回退语义不变。
- **参数描述符复用**：动态参数写入沿用同一 `PropertyDescriptor`，仅更新 `value`。
- **`transportBodyLength` 按路由计算**：含中间件链的路由仍在构造期捕获 Content-Length（保持传输层事实不受后续 header 修改影响）；无中间件的快路径跳过读取，仅直接读取 getter 时才解析。

### 组件级测量（同机、before = 本轮改动前快照）

| 微基准 | before | after | 提升 |
|---|---:|---:|---:|
| 动态匹配 `GET /users/123` | 217.8 ns/op | 154.1 ns/op | 1.41× |
| 静态匹配 `GET /json` | 19.3 ns/op | 14.5 ns/op | 1.33× |
| `RequestContext` POST 构造 | 157.1 ns/op | 34.6 ns/op | 4.54× |
| `transportBodyLength` 首次读取 | 5.2 ns | 7.0 ns | 0.75×（仅 bodyLimit 路径） |

进程内完整分发（`server.fetch()`，20,000 次 × 12 个交替块，两轮）：

- `GET /users/:id`：+3.9% 与 +6.1%（两轮一致改善）。
- `GET /json`：+0.8% 与 +1.4%；`GET /mw`：+1.0%（单轮）。
- `POST /echo`：+2.2% 与 −1.2%（落在噪声内）。

### 端到端 oha A/B

before/after 各自独立进程，响应字节校验通过，单服务器轮换顺序、5 样本 × 1.5s、c=10/50；同时用 `Get-Process.TotalProcessorTime` 记录服务端 CPU/请求。

- 吞吐配对中位数：POST c=10 **+4.7%**（3/5 胜）、c=50 **+2.0%**（4/5 胜）；GET JSON、动态参数与中间件场景在 ±5% 噪声内。
- CPU/请求配对中位数：POST c=50 **−1.6%**，其余场景 −2%～+1%，与“每请求少一次 header 解析与若干小对象分配”的预期一致。
- 本机 A/A 噪声下限约 ±5–10%，因此**不宣称整体 ≥5% 的端到端提升**；可靠证据是组件级分配/耗时下降与动态参数路径的稳定改善。

未采用的候选：改写异步 `#executeResult` 的 Promise 链（收益低于噪声、清理顺序风险高）、将静态路由直接注册进 Bun 原生 `routes`（会破坏 inject/TCP 等价与尾斜杠语义）。两者均未进入实现。

## 优化记录（2026-11-26）

起点是上一轮完整对比中的约 87% native（GET JSON c=50）。本轮只改 `@sunxjs/http` 内部实现，不改变公开 API：

- **同步路由快路径**：无中间件、非 `@Sse` 的同步处理器直接从 Bun 路由返回 `Response`，不再经过 `async #execute` → `await` → `normalizeResult` 的多层 Promise；同步完成时也不创建请求超时计时器。
- **请求跟踪零 Promise**：`RequestTracker` 从“每请求一个 Promise + resolve 闭包 + handle 对象”改为单 Set 增删；同一集合直接用于 drain 超时的强制释放，删除了重复的请求上下文 Set。
- **RequestContext 懒创建**：`query`（URL 解析）、`cookies`、`signal`/`AbortController`、`state` 和模块作用域只在首次访问时创建；不读 query、不读写 Cookie、不使用取消信号的普通请求不再承担这些分配。关闭时若无作用域，`dispose()` 不产生 Promise。
- **响应归一化少分配**：无 `RouteOptions.headers` 的 JSON/字符串响应直接使用常量 content-type，不再先创建空的 `Headers` 再建 `Response`；自定义头仍保留覆盖语义。
- 中间件路由和异步处理器保留原有语义（tracker、超时、错误映射、Cookie、SSE、请求作用域释放顺序不变）。

### A/B：优化前快照 vs 优化后 vs Bun.serve

同一临时目录、同一 Bun 1.4.4、同一 oha 1.15.0；优化前实现对当前源码做快照，优化后直接加载仓库源码，三个服务器并行启动、按样本轮转交错执行。5 次采样 × 1.5s，并发 10/50，每组合预热 1s。

表中是**逐样本配对比值的中位数**（同一次采样内 optimized / before、optimized / native），比跨负载阶段取绝对中位数更能抵抗主机后台负载波动；>100% 的微小超出属于同机噪声。

| Workload | c | after / before | after / native |
|---|---:|---:|---:|
| GET JSON | 10 | 107.0% | 101.1% |
| GET JSON | 50 | 114.5% | 99.8% |
| GET route params | 10 | 107.2% | 92.3% |
| GET route params | 50 | 115.2% | 101.3% |
| POST JSON | 10 | 106.1% | 98.1% |
| POST JSON | 50 | 104.0% | 99.7% |
| GET + 3 middleware | 10 | 111.9% | 94.3% |
| GET + 3 middleware | 50 | 106.9% | 98.1% |

同配置共完成两轮最终 A/B：另一轮为 after/before 105–126%、after/native 95–108%。两轮都显示请求路径提升约 4–26%，GET 路由与 POST 基本追平 native，3 中间件仍低约 0–8%；表中个别单元（如 params c=10 的 92.3%）受同机后台负载影响，应结合两轮区间看。收益主要来自去掉多余 Promise/URL-Cookie-Abort 分配。

## 当前六方对比（Bun 1.5.0：非 AOT 与 AOT 独立快照）

最新实测见[中文文档](../../../docs/docs/zh/reference/benchmarks.mdx)、[非 AOT（JIT）数据快照](../../../docs/components/http-benchmark.json)与[AOT 单文件二进制数据快照](../../../docs/components/http-benchmark-aot.json)。两套基准完全分开测量、互不混用，对比版本包括 Bun `1.5.0`、`@sunxjs/http`（`workspace`）、`@dunx/http 3.10.8`、ElysiaJS `2.0.0-rc.10`、Hono `5.0.4`、NestJS `12.7.4`（Express）与原生 `Bun.serve`；并发覆盖 `10/50/100/1000`。

基准同时记录每个独立进程的 Ready RSS 与峰值 RSS（Windows `PeakWorkingSet64` / Linux `VmHWM`），AOT 模式额外记录 `Bun.build({ compile: { aot: true, trim: true } })` 的编译耗时与单文件体积。`c=1000` 每次采样创建 1000 个客户端连接，Windows 默认临时端口不足以连续运行，因此使用较少的高并发独立采样，并按批等待 TIME_WAIT 过期；快照中的 `config.heavySamples` / `heavyBatch` / `heavyCooldownMs` 记录实际口径。运行 `bun run --cwd packages/http bench:http --update-docs`（非 AOT / JIT）或 `bun run --cwd packages/http bench:http:aot --update-docs`（Bun 1.5 AOT）可分别重新生成各自章节使用的快照数据。

### 历史快照：2026-12-11 运行要点（快照：`2026-12-11T04:34:59.789Z`，已被上方 2026-12-14 快照替代）

3 样本 × 1.5s（c≥1000 为 1 样本），全部 96 个单元错误率 0%。由 `--update-docs` 护栏校验通过后由 harness 直接生成 `docs/components/http-benchmark.json`，未手工编辑任何数值。

- **内存（RSS，Ready / Peak）**：Bun.serve 47.2 / 61.8 MiB；@sunxjs/http 58.6 / 76.2 MiB；dunx 54.8 / 69.9 MiB；Elysia 53.4 / 73.8 MiB；Hono 49.6 / 70.8 MiB；NestJS (Express) 76.2 / 148.7 MiB。RSS 包含 Bun 运行时与依赖，不等同于堆内存。
- **启动到 READY**：native 62ms、sunx 125ms、dunx 105ms、elysia 85ms、hono 69ms、nest 332ms（单次观测）。
- **c=100**：@sunxjs/http 为 native 的 96.1%（JSON）、89.7%（参数）、88.7%（POST）、91.7%（中间件）。
- **c=1000**：@sunxjs/http 为 native 的 100.0%（JSON）、101.8%（参数）、87.8%（POST）、89.8%（中间件）；单个 oha 进程与服务器同机竞争 CPU，且高并发只有 1 个采样，这组绝对值噪声明显，不应据此做稳定排名。

#### 与当日 `00:58Z` 快照的对比（**重测，不是优化成果**）

两次运行的环境元数据完全相同（win32 10.0.26300 x64、i5-13400、16 逻辑 CPU、Bun 1.4.6、oha 1.15.0、`config` 与 `versions` 逐字段一致），**实现代码未改变**，因此没有任何性能改进可归因于此快照：

- 绝对吞吐普遍上升，例如 GET JSON c=50 的 native 29,585 → 38,691 req/s、sunx 24,625 → 37,142 req/s。这是同机后台负载状态的差异，与"跨运行说明"中记录的绝对值可变化约 2 倍一致；**不得解读为框架变快**。
- `@sunxjs/http` 相对 native 的 16 个单元均值 94.7% → 94.8%，几乎不变；极值范围由 80.0–107.1% 收窄到 87.8–103.3%，说明本次运行更稳定、离群值更少。
- 各框架 RSS 普遍小幅抬升（native Ready +1.5 MiB、sunx +1.6 MiB），属系统层面波动；sunx 相对 native 的 Ready 差距 11.4 → 11.4 MiB、Peak 差距 13.6 → 14.4 MiB，结论未变。

发布前另有两次完整运行被护栏拒绝，**均未写入快照**：第一次未留下错误明细；第二次是 `sunx post c=50` 与 `hono middleware c=50` 各 0.001%（约 13 万请求中 1–2 个偶发连接错误）。独立诊断（仅 c=1000、无 TIME_WAIT 冷却）确认 Windows 临时端口耗尽的机制：系统 `TIME_WAIT` 达 18006 个，超过默认临时端口范围，此时 Hono/Nest/Elysia 在 c=1000 出现 90%+ 连接错误而 sunx/native 为 0；这是负载生成器与操作系统限制，不是框架缺陷。护栏要求绝对零错误，未做任何放宽。为便于诊断，仅在 `http-framework.bench.ts` 的护栏分支增加了错误明细打印与被拒运行的 `results.json` 落盘，不改动测量、汇总或发布逻辑。

## 历史五方对比（2026-11-26，非当前版本）

以下环境、启动表、完整结果与限制由 `packages/http/bench/http-framework.bench.ts` 直接生成。绝对值仍受同机后台负载影响；优先看 `vs native` 列。本表来自优化后的运行。


- 日期: 2026-11-26T07:50:35.096Z
- 机器: win32 10.0.26200 x64, 16 logical CPUs, 63.7 GiB
- CPU: 13th Gen Intel(R) Core(TM) i5-13400
- Bun: 1.4.4
- oha: oha 1.15.0
- 版本: @sunxjs/http=workspace (pre-1.0), @sunxjs/core=workspace (pre-1.0), @dunx/core=3.10.6, @dunx/http=3.10.6, @dunx/transform=3.10.6, elysia=2.0.0-beta.32, hono=4.13.22, bun=1.4.4, oha=oha 1.15.0
- 配置: 5 samples × 1.5s, warmup 1s, concurrency 10/50, 127.0.0.1:0, HTTP/1.1 keep-alive
- 启动到 READY（单次观测，不参与吞吐统计）: native=43ms, sunx=94ms, dunx=87ms, elysia=61ms, hono=50ms

## Startup / shutdown / differences

| Framework | Startup | Shutdown | DI | Middleware | Default logging |
|---|---|---|---|---|---|
| Bun.serve | `Bun.serve({ routes, fetch })` | `server.stop(false)` on SIGTERM | 无 | 手工组合 3 层包装 | 无 |
| @sunxjs/http | `createApp().init()/start()`，`HttpModule` bootstrap 构建路由表 | `app.stop()` drain + `app.close()` | Core 模块/构造注入 | `HttpMiddleware`，Controller 级 3 层 | 应用 Logger 默认 silent；启动一条 info |
| @dunx/http | `HttpFactory.create()` 编译 DI/路由，`listen(0)` | `app.shutdown()` | @dunx/core DI | `Middleware`，模块级 3 层 | 评测关闭 requestLogging/bootLogging |
| ElysiaJS 2 beta | `new Elysia()` 链式注册，`listen({ port, hostname })` | `app.stop()` | 无容器（插件/装饰器） | 路由级 `afterHandle` ×3，非 next 风格 | 无 |
| Hono | `new Hono()`，`Bun.serve({ fetch: app.fetch })` | `server.stop(false)` | 无 | `app.use` 3 层 next 中间件 | 无 |

## Results

每个单元是 5 次采样的中位数；错误率按全部测量请求汇总。

| Workload | Concurrency | Framework | req/s (median) | vs native | p50 ms | p95 ms | p99 ms | error rate |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| GET JSON | 10 | Bun.serve Bun 1.4.4 | 25,771 | 100% | 0.366 | 0.505 | 0.716 | 0.000% |
| GET JSON | 10 | @sunxjs/http 0.0.1 | 25,530 | 99% | 0.367 | 0.508 | 0.793 | 0.000% |
| GET JSON | 10 | @dunx/http 3.10.6 | 25,971 | 101% | 0.360 | 0.504 | 0.709 | 0.000% |
| GET JSON | 10 | ElysiaJS 2.0.0-beta.32 | 25,421 | 99% | 0.371 | 0.508 | 0.708 | 0.000% |
| GET JSON | 10 | Hono 4.13.22 | 25,185 | 98% | 0.374 | 0.512 | 0.698 | 0.000% |
| GET JSON | 50 | Bun.serve Bun 1.4.4 | 14,974 | 100% | 3.092 | 4.871 | 6.466 | 0.000% |
| GET JSON | 50 | @sunxjs/http 0.0.1 | 15,164 | 101% | 3.058 | 4.949 | 6.256 | 0.000% |
| GET JSON | 50 | @dunx/http 3.10.6 | 14,895 | 99% | 3.040 | 5.100 | 8.211 | 0.000% |
| GET JSON | 50 | ElysiaJS 2.0.0-beta.32 | 13,192 | 88% | 3.396 | 5.833 | 7.646 | 0.000% |
| GET JSON | 50 | Hono 4.13.22 | 14,169 | 95% | 3.253 | 5.351 | 6.994 | 0.000% |
| GET route params | 10 | Bun.serve Bun 1.4.4 | 25,519 | 100% | 0.371 | 0.506 | 0.673 | 0.000% |
| GET route params | 10 | @sunxjs/http 0.0.1 | 25,607 | 100% | 0.370 | 0.505 | 0.683 | 0.000% |
| GET route params | 10 | @dunx/http 3.10.6 | 28,805 | 113% | 0.328 | 0.453 | 0.649 | 0.000% |
| GET route params | 10 | ElysiaJS 2.0.0-beta.32 | 25,213 | 99% | 0.375 | 0.508 | 0.716 | 0.000% |
| GET route params | 10 | Hono 4.13.22 | 24,909 | 98% | 0.379 | 0.524 | 0.724 | 0.000% |
| GET route params | 50 | Bun.serve Bun 1.4.4 | 25,308 | 100% | 1.899 | 2.369 | 2.722 | 0.000% |
| GET route params | 50 | @sunxjs/http 0.0.1 | 25,161 | 99% | 1.896 | 2.433 | 2.825 | 0.000% |
| GET route params | 50 | @dunx/http 3.10.6 | 25,536 | 101% | 1.880 | 2.366 | 2.777 | 0.000% |
| GET route params | 50 | ElysiaJS 2.0.0-beta.32 | 24,874 | 98% | 1.932 | 2.441 | 2.840 | 0.000% |
| GET route params | 50 | Hono 4.13.22 | 24,447 | 97% | 1.959 | 2.470 | 2.856 | 0.000% |
| POST JSON | 10 | Bun.serve Bun 1.4.4 | 24,166 | 100% | 0.387 | 0.544 | 0.761 | 0.000% |
| POST JSON | 10 | @sunxjs/http 0.0.1 | 24,212 | 100% | 0.386 | 0.545 | 0.768 | 0.000% |
| POST JSON | 10 | @dunx/http 3.10.6 | 24,638 | 102% | 0.381 | 0.537 | 0.763 | 0.000% |
| POST JSON | 10 | ElysiaJS 2.0.0-beta.32 | 23,842 | 99% | 0.393 | 0.549 | 0.783 | 0.000% |
| POST JSON | 10 | Hono 4.13.22 | 23,747 | 98% | 0.396 | 0.554 | 0.771 | 0.000% |
| POST JSON | 50 | Bun.serve Bun 1.4.4 | 23,552 | 100% | 2.034 | 2.635 | 3.047 | 0.000% |
| POST JSON | 50 | @sunxjs/http 0.0.1 | 23,351 | 99% | 2.042 | 2.708 | 3.109 | 0.000% |
| POST JSON | 50 | @dunx/http 3.10.6 | 23,846 | 101% | 1.997 | 2.595 | 2.926 | 0.000% |
| POST JSON | 50 | ElysiaJS 2.0.0-beta.32 | 23,007 | 98% | 2.067 | 2.731 | 3.196 | 0.000% |
| POST JSON | 50 | Hono 4.13.22 | 13,250 | 56% | 3.617 | 5.762 | 8.975 | 0.000% |
| GET + 3 middleware | 10 | Bun.serve Bun 1.4.4 | 13,965 | 100% | 0.638 | 1.226 | 1.904 | 0.000% |
| GET + 3 middleware | 10 | @sunxjs/http 0.0.1 | 12,897 | 92% | 0.664 | 1.405 | 2.236 | 0.000% |
| GET + 3 middleware | 10 | @dunx/http 3.10.6 | 13,646 | 98% | 0.640 | 1.199 | 1.946 | 0.000% |
| GET + 3 middleware | 10 | ElysiaJS 2.0.0-beta.32 | 12,788 | 92% | 0.684 | 1.412 | 2.069 | 0.000% |
| GET + 3 middleware | 10 | Hono 4.13.22 | 11,742 | 84% | 0.723 | 1.573 | 2.457 | 0.000% |
| GET + 3 middleware | 50 | Bun.serve Bun 1.4.4 | 12,932 | 100% | 3.472 | 6.135 | 7.854 | 0.000% |
| GET + 3 middleware | 50 | @sunxjs/http 0.0.1 | 12,578 | 97% | 3.662 | 6.269 | 8.597 | 0.000% |
| GET + 3 middleware | 50 | @dunx/http 3.10.6 | 13,031 | 101% | 3.531 | 5.646 | 7.415 | 0.000% |
| GET + 3 middleware | 50 | ElysiaJS 2.0.0-beta.32 | 12,077 | 93% | 3.817 | 6.242 | 8.872 | 0.000% |
| GET + 3 middleware | 50 | Hono 4.13.22 | 12,130 | 94% | 3.962 | 6.787 | 8.497 | 0.000% |

## Fairness / limitations

- 本机 loopback、HTTP/1.1 keep-alive、无 TLS、无压缩；请求/响应都是极小 JSON，不包含数据库或外部 I/O。结果只测量框架在该配置下的运行时开销，不能外推为整体框架性能。
- 所有框架使用同一个 oha 进程模型和同一台 16 逻辑 CPU 机器；没有 CPU pinning，oha 与服务器同机竞争 CPU，最快框架可能受负载生成器上限影响。
- 响应均由各处理器手工构造相同的 JSON 字节和 `application/json`，因此比较的是路由、参数、请求体解析和中间件链路，而不是 JSON 序列化实现。
- 中间件请求：native/sunx/dunx/Hono 都是 next 风格的三层包装；Elysia 2 的路由钩子不是 next 风格，等价实现是 3 个 route-local `afterHandle`（`beforeHandle` 留空），因此中间件成本的含义不同。
- dunx 关闭了默认的 `requestLogging` 和 `bootLogging`（否则会包含日志/trace 开销），sunx 关闭请求超时计时器（`timeout: 0`）以匹配其他没有超时器的框架。Elysia 2 仍是 beta，不能代表 1.4 稳定版。
- Sunx、dunx 启动时包含 DI/模块初始化；Elysia 也有插件注册；Hono 和原生 Bun.serve 没有 DI。请求阶段不解析 Scoped 服务，因此 DI 只影响启动，不影响这些请求吞吐。
- 请求日志默认值不同：dunx 默认开启 request logging（本评测关闭），sunx 的应用 Logger 默认 silent 且只记录一条启动日志，Hono/Elysia/原生没有默认请求日志。
- 中间件函数形态不同：Elysia 用 3 个路由级 `afterHandle` 表达同样的三个响应头，但不存在 next() 链；其成本含义不能与其他框架的 3 层包装逐指令比较。
- 版本与机器绑定；升级 Bun/依赖、换操作系统、改变容器/CPU 限制或并发模型都会改变结果。

## 跨运行说明

优化前后的完整五方运行都显示绝对 req/s 会随主机后台负载变化约 2 倍；本文件的结论以同一次运行内的 `vs native` 和 A/B 配对比值为准，不把某一次的绝对 req/s 当作硬件上限。优化后一轮完整五方对比中 @sunxjs/http 达到 native 的 99–101%（GET JSON、路由参数、POST）和 92–97%（3 中间件）；A/B 表给出更细的逐负载结果。

A/B 脚本与快照属临时测量工具，不进入仓库；可复现对照使用 `bun run bench:http` 与 `packages/http/bench/http-framework.bench.ts`，第三方框架仍只安装在系统临时目录。
