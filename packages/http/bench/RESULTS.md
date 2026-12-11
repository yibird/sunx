# @sunx/http 框架基准与优化记录

**范围：**本文件只呈现 HTTP 框架对比与 HTTP 请求路径优化，与 `packages/core/bench/core.bench.ts` 的 Core 基准分开。

## 关于“100× 提速”的可达性

不可达。2026-12-11 在同机 Bun 1.4.6 / oha 1.15.0、`BENCH_QUICK=1`、c=10 下重跑，@sunx/http 相对原生 `Bun.serve` 为 GET JSON 96%、路由参数 97%、POST 128%、3 中间件 117%。进程内 `server.fetch()` 快路径约 1.9–2.3 µs/次，裸 `Bun.serve` 同构 handler 约 0.88 µs/次；即便把框架开销完全归零，上限也只有约 2×，而不是 100×。100× 需要把单次请求压到约 20 ns，这低于一次 `Response` 分配与路由分发的物理成本。任何声称达到 100× 的数字都必须改变被测对象（例如只测匹配器、不测网络栈），不属于本基准口径。

## 优化记录（2026-12-11）：热路径分配、超时轮与响应构造

本轮落实上文 P0/P1 中的可等价实施项，**只改内部实现**：公开 API、路由语义、中间件 `next()` 契约、超时精度、Cookie 合并与 dispose 顺序均未改变。口径统一为 raw `Request` 注入与同机配对 A/B，未改 harness、未放宽任何 `--update-docs` 护栏。

**改动**

1. `src/server/request-tracker.ts`：共享超时轮从「每请求一个 entry 对象 + Set 增删 + 每 250ms 全表扫描」改为**按 tick 分桶 + 可复用槽位池**。取消为 O(1) 标记与归还（带回调 token，旧取消函数不会误伤被复用槽位）；deadline 仍以真实时钟为准并做 tick 命中校验，保证不提前触发；空闲 4 个 tick 后才停 `.unref()` ticker，避免连续请求反复创建 interval；回调抛错时把剩余槽位重新入轮。
2. `src/route/responses.ts`：默认分支（无自定义响应头）先以最少参数构造 `Response`，再 `headers.set("content-type", ...)`，避免 `new Response(body, { headers })` 的一次 Headers 解析/复制；自定义/prepared 头、204/304 剥体、`SseStream` 分支不动。
3. `src/middleware/compose.ts`：逐层 `try/catch` 收敛为链顶一次；`next()` 对已是 Promise 的下游结果直接透传，对同步值仍按 `() => Promise<Response>` 包装；二次 `next()` 拒绝与错误传播顺序不变。
4. `src/server/http-server.ts`：`#withTimeout` 用 `Promise.withResolvers()` 去掉一层执行器闭包与冗余 `.then`，去掉幂等 `finish()` 的重复调用；`Bun.serve` 的 `fetch` 改为预绑定 `#dispatch`（少一层箭头调用）；无 Gateway 时不再传空的原生 `routes` 表。
5. `src/route/matcher.ts`：修复未提交版尾部通配 `*` 只收集首段的回归（`/files/*` 命中 `/files/docs/2026/spec.md` 时应为 `docs/2026/spec.md`），恢复与 HEAD 一致的语义。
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

完整分发用新增的 `bench/inproc.bench.ts`（`bun --preload @sunx/transform/preload ./bench/inproc.bench.ts`），20,000 ops × 5 轮交替、raw `Request`；`fast-json`/`fast-params` 等返回 `Response` 透传的 workload 在噪声内（±5%）。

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

RSS 归因（各为独立进程，含 Bun 运行时基线，**不可相加**）：无 preload 42.9 MiB；加 `@sunx/transform` preload 46.0 MiB；再加 `@sunx/http` 60.4 MiB。单模块入口采样：`@sunx/core` 52.9、`builtin.ts` 52.6、`http-server.ts` 60.0、`context.ts` 50.8、`validation/input.ts` 48.3、`ws/runtime.ts` 48.7 MiB。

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

**成因。** `@sunx/http` 的入口静态导入了 `@sunx/core`、middleware/builtin、context、validation、ws、sse、openapi 等整张模块图，并额外通过 `--preload @sunx/transform` 加载装饰器运行时。独立进程采样：42.9 → 46.0（preload +3.1 MiB）→ 60.4 MiB（+14.4 MiB）。快照中 Ready RSS 57.0 vs 45.7（+11.4 MiB）、Peak 72.9 vs 59.3（+13.6 MiB），即常驻比 native 高约 24%，启动到 READY 94ms vs 43ms。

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

起点是上一轮完整对比中的约 87% native（GET JSON c=50）。本轮只改 `@sunx/http` 内部实现，不改变公开 API：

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

## 当前六方对比

最新实测见[中文文档](../../../docs/docs/zh/reference/benchmarks.mdx)及[共用数据快照](../../../docs/components/http-benchmark.json)。对比包括 Elysia `2.0.0-rc.7`、Hono `5.0.1`、NestJS `12.6.3`（Express），以及 Bun.serve、Sunx、dunx；并发覆盖 `10/50/100/1000`。

基准同时记录每个独立进程的 Ready RSS 与峰值 RSS（Windows `PeakWorkingSet64` / Linux `VmHWM`）。`c=1000` 每次采样创建 1000 个客户端连接，Windows 默认临时端口不足以连续运行，因此使用较少的高并发独立采样，并按批等待 TIME_WAIT 过期；快照中的 `config.heavySamples` / `heavyBatch` / `heavyCooldownMs` 记录实际口径。运行 `bun run --cwd packages/http bench:http --update-docs` 可重新生成图表和表格使用的数据。

### 2026-12-11 运行要点（当前快照：`2026-12-11T04:34:59.789Z`）

3 样本 × 1.5s（c≥1000 为 1 样本），全部 96 个单元错误率 0%。由 `--update-docs` 护栏校验通过后由 harness 直接生成 `docs/components/http-benchmark.json`，未手工编辑任何数值。

- **内存（RSS，Ready / Peak）**：Bun.serve 47.2 / 61.8 MiB；@sunx/http 58.6 / 76.2 MiB；dunx 54.8 / 69.9 MiB；Elysia 53.4 / 73.8 MiB；Hono 49.6 / 70.8 MiB；NestJS (Express) 76.2 / 148.7 MiB。RSS 包含 Bun 运行时与依赖，不等同于堆内存。
- **启动到 READY**：native 62ms、sunx 125ms、dunx 105ms、elysia 85ms、hono 69ms、nest 332ms（单次观测）。
- **c=100**：@sunx/http 为 native 的 96.1%（JSON）、89.7%（参数）、88.7%（POST）、91.7%（中间件）。
- **c=1000**：@sunx/http 为 native 的 100.0%（JSON）、101.8%（参数）、87.8%（POST）、89.8%（中间件）；单个 oha 进程与服务器同机竞争 CPU，且高并发只有 1 个采样，这组绝对值噪声明显，不应据此做稳定排名。

#### 与当日 `00:58Z` 快照的对比（**重测，不是优化成果**）

两次运行的环境元数据完全相同（win32 10.0.26300 x64、i5-13400、16 逻辑 CPU、Bun 1.4.6、oha 1.15.0、`config` 与 `versions` 逐字段一致），**实现代码未改变**，因此没有任何性能改进可归因于此快照：

- 绝对吞吐普遍上升，例如 GET JSON c=50 的 native 29,585 → 38,691 req/s、sunx 24,625 → 37,142 req/s。这是同机后台负载状态的差异，与"跨运行说明"中记录的绝对值可变化约 2 倍一致；**不得解读为框架变快**。
- `@sunx/http` 相对 native 的 16 个单元均值 94.7% → 94.8%，几乎不变；极值范围由 80.0–107.1% 收窄到 87.8–103.3%，说明本次运行更稳定、离群值更少。
- 各框架 RSS 普遍小幅抬升（native Ready +1.5 MiB、sunx +1.6 MiB），属系统层面波动；sunx 相对 native 的 Ready 差距 11.4 → 11.4 MiB、Peak 差距 13.6 → 14.4 MiB，结论未变。

发布前另有两次完整运行被护栏拒绝，**均未写入快照**：第一次未留下错误明细；第二次是 `sunx post c=50` 与 `hono middleware c=50` 各 0.001%（约 13 万请求中 1–2 个偶发连接错误）。独立诊断（仅 c=1000、无 TIME_WAIT 冷却）确认 Windows 临时端口耗尽的机制：系统 `TIME_WAIT` 达 18006 个，超过默认临时端口范围，此时 Hono/Nest/Elysia 在 c=1000 出现 90%+ 连接错误而 sunx/native 为 0；这是负载生成器与操作系统限制，不是框架缺陷。护栏要求绝对零错误，未做任何放宽。为便于诊断，仅在 `http-framework.bench.ts` 的护栏分支增加了错误明细打印与被拒运行的 `results.json` 落盘，不改动测量、汇总或发布逻辑。

## 历史五方对比（2026-11-26，非当前版本）

以下环境、启动表、完整结果与限制由 `packages/http/bench/http-framework.bench.ts` 直接生成。绝对值仍受同机后台负载影响；优先看 `vs native` 列。本表来自优化后的运行。


- 日期: 2026-11-26T07:50:35.096Z
- 机器: win32 10.0.26200 x64, 16 logical CPUs, 63.7 GiB
- CPU: 13th Gen Intel(R) Core(TM) i5-13400
- Bun: 1.4.4
- oha: oha 1.15.0
- 版本: @sunx/http=workspace (pre-1.0), @sunx/core=workspace (pre-1.0), @dunx/core=3.10.6, @dunx/http=3.10.6, @dunx/transform=3.10.6, elysia=2.0.0-beta.32, hono=4.13.22, bun=1.4.4, oha=oha 1.15.0
- 配置: 5 samples × 1.5s, warmup 1s, concurrency 10/50, 127.0.0.1:0, HTTP/1.1 keep-alive
- 启动到 READY（单次观测，不参与吞吐统计）: native=43ms, sunx=94ms, dunx=87ms, elysia=61ms, hono=50ms

## Startup / shutdown / differences

| Framework | Startup | Shutdown | DI | Middleware | Default logging |
|---|---|---|---|---|---|
| Bun.serve | `Bun.serve({ routes, fetch })` | `server.stop(false)` on SIGTERM | 无 | 手工组合 3 层包装 | 无 |
| @sunx/http | `createApp().init()/start()`，`HttpModule` bootstrap 构建路由表 | `app.stop()` drain + `app.close()` | Core 模块/构造注入 | `HttpMiddleware`，Controller 级 3 层 | 应用 Logger 默认 silent；启动一条 info |
| @dunx/http | `HttpFactory.create()` 编译 DI/路由，`listen(0)` | `app.shutdown()` | @dunx/core DI | `Middleware`，模块级 3 层 | 评测关闭 requestLogging/bootLogging |
| ElysiaJS 2 beta | `new Elysia()` 链式注册，`listen({ port, hostname })` | `app.stop()` | 无容器（插件/装饰器） | 路由级 `afterHandle` ×3，非 next 风格 | 无 |
| Hono | `new Hono()`，`Bun.serve({ fetch: app.fetch })` | `server.stop(false)` | 无 | `app.use` 3 层 next 中间件 | 无 |

## Results

每个单元是 5 次采样的中位数；错误率按全部测量请求汇总。

| Workload | Concurrency | Framework | req/s (median) | vs native | p50 ms | p95 ms | p99 ms | error rate |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| GET JSON | 10 | Bun.serve Bun 1.4.4 | 25,771 | 100% | 0.366 | 0.505 | 0.716 | 0.000% |
| GET JSON | 10 | @sunx/http workspace | 25,530 | 99% | 0.367 | 0.508 | 0.793 | 0.000% |
| GET JSON | 10 | @dunx/http 3.10.6 | 25,971 | 101% | 0.360 | 0.504 | 0.709 | 0.000% |
| GET JSON | 10 | ElysiaJS 2.0.0-beta.32 | 25,421 | 99% | 0.371 | 0.508 | 0.708 | 0.000% |
| GET JSON | 10 | Hono 4.13.22 | 25,185 | 98% | 0.374 | 0.512 | 0.698 | 0.000% |
| GET JSON | 50 | Bun.serve Bun 1.4.4 | 14,974 | 100% | 3.092 | 4.871 | 6.466 | 0.000% |
| GET JSON | 50 | @sunx/http workspace | 15,164 | 101% | 3.058 | 4.949 | 6.256 | 0.000% |
| GET JSON | 50 | @dunx/http 3.10.6 | 14,895 | 99% | 3.040 | 5.100 | 8.211 | 0.000% |
| GET JSON | 50 | ElysiaJS 2.0.0-beta.32 | 13,192 | 88% | 3.396 | 5.833 | 7.646 | 0.000% |
| GET JSON | 50 | Hono 4.13.22 | 14,169 | 95% | 3.253 | 5.351 | 6.994 | 0.000% |
| GET route params | 10 | Bun.serve Bun 1.4.4 | 25,519 | 100% | 0.371 | 0.506 | 0.673 | 0.000% |
| GET route params | 10 | @sunx/http workspace | 25,607 | 100% | 0.370 | 0.505 | 0.683 | 0.000% |
| GET route params | 10 | @dunx/http 3.10.6 | 28,805 | 113% | 0.328 | 0.453 | 0.649 | 0.000% |
| GET route params | 10 | ElysiaJS 2.0.0-beta.32 | 25,213 | 99% | 0.375 | 0.508 | 0.716 | 0.000% |
| GET route params | 10 | Hono 4.13.22 | 24,909 | 98% | 0.379 | 0.524 | 0.724 | 0.000% |
| GET route params | 50 | Bun.serve Bun 1.4.4 | 25,308 | 100% | 1.899 | 2.369 | 2.722 | 0.000% |
| GET route params | 50 | @sunx/http workspace | 25,161 | 99% | 1.896 | 2.433 | 2.825 | 0.000% |
| GET route params | 50 | @dunx/http 3.10.6 | 25,536 | 101% | 1.880 | 2.366 | 2.777 | 0.000% |
| GET route params | 50 | ElysiaJS 2.0.0-beta.32 | 24,874 | 98% | 1.932 | 2.441 | 2.840 | 0.000% |
| GET route params | 50 | Hono 4.13.22 | 24,447 | 97% | 1.959 | 2.470 | 2.856 | 0.000% |
| POST JSON | 10 | Bun.serve Bun 1.4.4 | 24,166 | 100% | 0.387 | 0.544 | 0.761 | 0.000% |
| POST JSON | 10 | @sunx/http workspace | 24,212 | 100% | 0.386 | 0.545 | 0.768 | 0.000% |
| POST JSON | 10 | @dunx/http 3.10.6 | 24,638 | 102% | 0.381 | 0.537 | 0.763 | 0.000% |
| POST JSON | 10 | ElysiaJS 2.0.0-beta.32 | 23,842 | 99% | 0.393 | 0.549 | 0.783 | 0.000% |
| POST JSON | 10 | Hono 4.13.22 | 23,747 | 98% | 0.396 | 0.554 | 0.771 | 0.000% |
| POST JSON | 50 | Bun.serve Bun 1.4.4 | 23,552 | 100% | 2.034 | 2.635 | 3.047 | 0.000% |
| POST JSON | 50 | @sunx/http workspace | 23,351 | 99% | 2.042 | 2.708 | 3.109 | 0.000% |
| POST JSON | 50 | @dunx/http 3.10.6 | 23,846 | 101% | 1.997 | 2.595 | 2.926 | 0.000% |
| POST JSON | 50 | ElysiaJS 2.0.0-beta.32 | 23,007 | 98% | 2.067 | 2.731 | 3.196 | 0.000% |
| POST JSON | 50 | Hono 4.13.22 | 13,250 | 56% | 3.617 | 5.762 | 8.975 | 0.000% |
| GET + 3 middleware | 10 | Bun.serve Bun 1.4.4 | 13,965 | 100% | 0.638 | 1.226 | 1.904 | 0.000% |
| GET + 3 middleware | 10 | @sunx/http workspace | 12,897 | 92% | 0.664 | 1.405 | 2.236 | 0.000% |
| GET + 3 middleware | 10 | @dunx/http 3.10.6 | 13,646 | 98% | 0.640 | 1.199 | 1.946 | 0.000% |
| GET + 3 middleware | 10 | ElysiaJS 2.0.0-beta.32 | 12,788 | 92% | 0.684 | 1.412 | 2.069 | 0.000% |
| GET + 3 middleware | 10 | Hono 4.13.22 | 11,742 | 84% | 0.723 | 1.573 | 2.457 | 0.000% |
| GET + 3 middleware | 50 | Bun.serve Bun 1.4.4 | 12,932 | 100% | 3.472 | 6.135 | 7.854 | 0.000% |
| GET + 3 middleware | 50 | @sunx/http workspace | 12,578 | 97% | 3.662 | 6.269 | 8.597 | 0.000% |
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

优化前后的完整五方运行都显示绝对 req/s 会随主机后台负载变化约 2 倍；本文件的结论以同一次运行内的 `vs native` 和 A/B 配对比值为准，不把某一次的绝对 req/s 当作硬件上限。优化后一轮完整五方对比中 @sunx/http 达到 native 的 99–101%（GET JSON、路由参数、POST）和 92–97%（3 中间件）；A/B 表给出更细的逐负载结果。

A/B 脚本与快照属临时测量工具，不进入仓库；可复现对照使用 `bun run bench:http` 与 `packages/http/bench/http-framework.bench.ts`，第三方框架仍只安装在系统临时目录。
