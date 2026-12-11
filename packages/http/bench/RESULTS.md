# @sunx/http 框架基准与优化记录

**范围：**本文件只呈现 HTTP 框架对比与 HTTP 请求路径优化，与 `packages/core/bench/core.bench.ts` 的 Core 基准分开。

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

### 2026-12-11 运行要点

3 样本 × 1.5s（c≥1000 为 1 样本），全部 96 个单元错误率 0%。

- **内存（RSS，Ready / Peak）**：Bun.serve 45.7 / 59.3 MiB；@sunx/http 57.0 / 72.9 MiB；dunx 53.2 / 66.8 MiB；Elysia 51.3 / 70.8 MiB；Hono 48.3 / 65.8 MiB；NestJS (Express) 74.5 / 135.4 MiB。RSS 包含 Bun 运行时与依赖，不等同于堆内存。
- **c=100**：@sunx/http 为 native 的 106.0%（JSON）、91.7%（参数）、93.6%（POST）、91.5%（中间件）。
- **c=1000**：@sunx/http 为 native 的 95.7%（JSON）、89.8%（参数）、107.1%（POST）、80.0%（中间件）；单个 oha 进程与服务器同机竞争 CPU，且高并发只有 1 个采样，这组绝对值噪声明显，不应据此做稳定排名。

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
