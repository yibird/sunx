# @sunxjs/http 不变量清单、形式化证明与反例账本

本文列出 `@sunxjs/http`（收敛后 13 文件架构）公开契约与请求热路径中的全部隐式不变量、代码强制位置、有限域穷举证明、属性测试矩阵与历次审计发现的反例记录。

**形式化验证边界**：TypeScript + Bun 运行时 + OS TCP 栈不具备完整的机械化证明辅助链（如 Coq/Lean）。本文采取分层验证：

1. **有限域穷举证明（Exhaustive Finite-Domain Proofs）**：在有限输入模型上遍历 100% 状态空间与排列组合，等价于该抽象模型上的完备证明（`test/property/invariants-proof.property.test.ts`，定理 1–5）。
2. **属性测试（Property-Based Testing）**：用 `fast-check` 对无限/大输入域做随机探索与最小反例收缩，将历史上修过的每一类 Bug 与本轮发现的 6 个新反例全部固化为回归属性测试（`test/property/bug-regressions.property.test.ts` 及 9 个专题属性套件）。
3. **定向回归与显式未形式化边界**：对真实时钟抖动、OS 端口调度与跨包契约保持诚实边界说明。

## 1. 有限域穷举证明（Theorem 1–5）

| 定理 / 不变量 | 强制位置 | 穷举域与证明方法 | 验证文件 |
| --- | --- | --- | --- |
| **Theorem 1 — Segment Trie ≅ 参考线性优先级规范**：按 Method 分片的 Segment Trie（含单子静态节点直比优化 `onlyKey`/`onlyChild`、零分配 `SCRATCH` 切片）对任意路由集、注册排列与请求路径，在命中路由与解码参数上与“自左向右字典序特异性（`static=2 > :param=1 > *=0`）+ 长度优先 + 注册顺序”线性参考规范**完全同构** | `src/routing/matcher.ts`（`compileRouteMatcher`、`searchTrieLazy`、`matchCompiledRoute`） | 3 组高竞争路由家族 × 4 种注册排列/逆序 × 3 种 HTTP Method × 全部深度 ≤3 路径宇宙（含 `/`、`/a/`、`/a//b`、`a%2Fb`、`%ZZ`、根通配 `/*`、中段 `*`、尾段 `*`） | `test/property/invariants-proof.property.test.ts` |
| **Theorem 2 — 路径归一化与拼接幺半群代数**：`normalizePrefix` 满足全定义、规范性（`/` 开头、无 `//`、非根无尾 `/`）与幂等性；`joinRoutePath` 满足左/右单位元（`""` / `"/"`）及结合律 `join(join(a,b),c) === join(a,join(b,c))` | `src/routing/path.ts`（`normalizePrefix`、`joinRoutePath`） | 10 元原子字母表全量一元/单位元检验 + 全部 $10^3 = 1,000$ 组三元组结合律穷举（1,010 例） | `test/property/invariants-proof.property.test.ts`、`test/property/path-matcher.property.test.ts` |
| **Theorem 3 — `HttpServer` 生命周期与排空 DFA 单调性**：状态秩 `idle(0) ≤ starting(1) ≤ listening(2) ≤ draining(3) ≤ stopped(4)` 严格单调非减；`stopped` 后 `fetch` 恒拒；`drain`/`dispose` 任意重入幂等 | `src/server/http-server.ts`（`HttpServer` 状态机与 `#teardown`） | 枚举全部 $4^3 = 64$ 条 3 步动作序列（`{fetch, start, drain, dispose}^3`） | `test/property/invariants-proof.property.test.ts` |
| **Theorem 4 — 线性 `ScopeContext` 生命周期零泄漏**：在任意 `scope` / `deferDispose` / `abort` / 多次 `dispose` 交错下，`created ∈ {0, 1}`、`disposed === created`，且 `dispose()` 完成后访问 `ctx.scope` 必抛 `HttpDefinitionError` | `src/context/request-context.ts`（`RequestContext.scope` / `dispose`）；`src/ws/socket-context.ts`（`SocketRuntime.scope` / `dispose`） | 穷举全部 $5! = 120$ 种操作排列 | `test/property/invariants-proof.property.test.ts`、`test/property/bug-regressions.property.test.ts` |
| **Theorem 5 — 真实时钟锚定超时轮的完备性与有界滞后追赶**：`tick()` 永不早于 `deadline` 触发；正常 250ms 节拍下在 `ceil((deadline - baseTime)/250)*250` 精确触发；任意多拍事件循环卡顿后单次 `tick()` 立即追赶并触发所有逾期槽位 | `src/server/tracker.ts`（`RequestTracker.scheduleTimeout` / `tick` / `#epochFor`） | 穷举 $5 \times 5 \times 5 = 125$ 组 `(注册相位 [0..249], timeoutMs, 卡顿拍数 stallTicks)` 网格 | `test/property/invariants-proof.property.test.ts` |
| 浏览器安全 Cookie 前缀组合：`__Secure-` 必 `secure`；`__Host-` 必 `secure` + `path="/"` + 无 `domain`；`SameSite=None` 必 `secure` | `src/cookies/options.ts` | 穷举属性矩阵 | `test/property/cookies.property.test.ts` |
| `null`/`undefined` 结果固定为无 body 的 `204`（显式状态优先）；框架序列化的 `204`/`205`/`304` 不携带 body | `src/routing/response.ts`（`normalizeResult`） | 状态矩阵 + 属性测试 | `test/property/responses.property.test.ts` |

## 2. 属性测试覆盖的全部不变量与历史 Bug 回归矩阵

| 子系统 | 不变量 / 回归 Bug 类别 | 强制位置 | 验证文件 |
| --- | --- | --- | --- |
| URL 路径提取 | `extractPathname(u)` 与 `new URL(u, "http://localhost").pathname` 一致，包含无路径仅含 `?`/`#` 中带 `/` 的 authority-only URL（**CE1**） | `src/middleware/match.ts`（`extractPathname`） | `test/property/bug-regressions.property.test.ts` |
| 路由与 Method 归一化 | 任意大小写混合 HTTP Method（如 `gEt`、`pOsT`、`hEaD`）在路由分发、`ctx.method`、HEAD 回退剥体、`csrf` 与 `etag` 中均统一为大写规范值，不可绕过安全中间件（**CE4**） | `src/server/http-server.ts`（`fetch`、`#dispatch`）；`src/context/request-context.ts` | `test/property/bug-regressions.property.test.ts` |
| 路由通配与参数解码 | 根通配 `/*` 匹配 `/` 恒绑定 `params["*"] = ""`（**CE5**）；尾部 `*` 收集并拼接全部剩余段；每段解码一次且非法 `%` 转义保持原样；`:param` 拒绝空段 | `src/routing/matcher.ts`（`matchCompiledRoute`、`decodeSeg`） | `test/property/bug-regressions.property.test.ts`、`test/property/path-matcher.property.test.ts` |
| 内存注入与真实 TCP 一致性 | `server.fetch()` 与真实 `Bun.serve` TCP 监听对生成路径、Method、HEAD 回退、`%2F` 解码返回一致状态、响应体与 `content-type` | `src/server/http-server.ts`（`fetch`、`#dispatch`） | `test/property/inject-live-parity.property.test.ts` |
| Bun 原生路由表 ≡ JS 匹配器 | 仅把“规范 ASCII 静态路径”与“同 Method 下不与任何动态/非 ASCII 路由重叠的 `:param` 路径”注册进 `Bun.serve({ routes })`；其余（重叠参数、`*` 通配、非 ASCII 静态、重复参数名）一律回落 `fetch` → JS 匹配器。原生 `GET` 模板通过 `dynamicMethod` 仅在读取 `ctx.method` 时按需读取 `req.method`（Bun 原生完成 `HEAD` 剥体），因此优先级、参数解码（含 `%2F`、非法 `%ZZ`）、HEAD/显式 `@Head`、OPTIONS/尾斜杠回落与排空 503 均与 `server.fetch()` 完全一致 | `src/server/native-routes.ts`（`nativeRoutes`、`pathsOverlap`）；`src/server/dispatch.ts`（`buildNativeHandler`）；`src/context/request-context.ts`（`dynamicMethod`） | `test/property/native-routes.property.test.ts`（断言原生路由集合 + 120 组生成路径/Method 的 TCP 与注入对比 + TCP 排空） |
| 三态惰性 `RequestTracker` 精确计数与按需中止 | `RequestContext._trackIdx` 遵循 `-2`（闲置/已收尾）→ `-1`（仅计入 `#count`，零数组/零 GC 写屏障）→ `>= 0`（持有生命周期资源或中间件槽位、或无模板跟踪器时登记进 `#activeList`，仅缓存 Cookie、IP、查询串、请求体或状态时仍只计数，后续访问 `scope`/`signal`/`onAbort` 时补登记）单调演进；重复 `finish()` 幂等；`abortAll()`/`#teardown()` 同步写入 tracker 级 `aborted`/`disposed` 标志，保证延迟唤醒请求读到一致的 `ctx.signal.aborted` 且 `activeRequests` 精确归零 | `src/server/tracker.ts`（`RequestTracker`）；`src/context/request-context.ts`（`RequestContext.needsTracking`） | `test/property/native-routes.property.test.ts`（`LazyTrackerController` 并发中止与计数校验）、`test/context.test.ts`、`test/property/invariants-proof.property.test.ts` |
| 超时轮健全性与槽位复用 | 任意随机时间推进、交错登记、重复/过期取消与卡顿下：不早触发、已取消必不触发、单次追赶 `tick()` 覆盖全部逾期项、复用槽位无交叉误杀、`clear()` 清空全部待触发回调（**CE2**） | `src/server/tracker.ts`（`RequestTracker`） | `test/property/bug-regressions.property.test.ts`、`test/property/timeout-wheel.property.test.ts`、`test/property/timeout.property.test.ts` |
| 作用域与实时连接零泄漏 | `RequestContext.scope` 与 `SocketRuntime.scope` 在 `dispose()` 或 504 超时后访问恒抛 `HttpDefinitionError`，绝不延迟创建孤儿 `ScopeContext`（**CE3**） | `src/context/request-context.ts`；`src/ws/socket-context.ts` | `test/property/bug-regressions.property.test.ts`、`test/property/scope-bodylimit.property.test.ts` |
| 错误过滤、404 与 Cookie 存活 | `ErrorFilter` 位于中间件链内层，外层中间件恒观测最终错误状态码；`4xx`/`5xx`/`404` 响应均完整保留中间件与处理器写入的 `Set-Cookie` | `src/server/settlement.ts`；`src/errors/filter.ts`；`src/cookies/jar.ts` | `test/property/bug-regressions.property.test.ts` |
| 优雅排空准入 | `draining` 状态拒绝普通请求与 `/readyz` 返回 `503`（`Connection: close`、`Retry-After: 1`），放行 `/livez` 与 `allowDuringDrain` 白名单 | `src/server/dispatch.ts`；`../../middlewares/health/index.ts`（`health`） | `test/property/bug-regressions.property.test.ts` |
| 客户端 IP 防伪造 | `resolveClientIp` 在 `false`/跳数/白名单集合/谓词模式下均从右向左剥离可信代理，不可被客户端伪造 `X-Forwarded-For` 前缀欺骗 | `src/context/ip.ts`（`compileTrustedProxies`、`resolveClientIp`） | `test/property/bug-regressions.property.test.ts` |
| 流式 `bodyLimit` 与 `etag` 无死锁 | 无 `Content-Length` 的分块 `ReadableStream` 请求在任意分片切分下超限必返回 `413`、未超限完整透传；`bodyLimit` 与 `etag` 扫描 `clone().body` 超限时绝不因等待单分支 `tee()` `reader.cancel()` 而死锁，且 `bodyLimit` 立即终止上游生产者（**CE6**） | `../../middlewares/body-limit/index.ts`、`../../middlewares/etag/index.ts`（`scanBody`、`bodyLimit`、`etag`）；`src/server/route-compiler.ts`（`usesBodyLimit` 快照） | `test/property/bug-regressions.property.test.ts`、`test/property/scope-bodylimit.property.test.ts` |
| 安全与缓存中间件矩阵 | `cors` 仅反射白名单 `Origin` 并补 `Vary: Origin`；`csrf` 双重提交恒时间比对拒篡改；`etag` 弱/强 `If-None-Match` 返回无体 `304` 且保留 `ETag`；`rateLimit` 满容（`maxEntries`）时拒绝新键 `429` 且不淘汰活跃配额 | `../../middlewares/cors/index.ts`、`../../middlewares/csrf/index.ts`、`../../middlewares/etag/index.ts`、`../../middlewares/rate-limit/index.ts` | `test/property/bug-regressions.property.test.ts` |
| 输入校验防污染与脱敏 | `validateRouteInput` 免疫 `__proto__`/`constructor`/`prototype` 原型污染键，且从 `HttpValidationError.issues` 中剥离 Valibot 原始 `input`/`received`/`expected`/`kind`/`requirement` 字段 | `src/validation/route-validator.ts`（`validateRouteInput`）；`src/validation/input-parsers.ts`（`normalizeIssue`） | `test/property/bug-regressions.property.test.ts` |
| 签名 Cookie 与不可变响应 | HMAC-SHA256 签名往返与密钥轮换；任意单字符篡改拒绝；非规范 base64url 末字符（签名可塑性）拒绝；同 `name+path+domain` 覆盖、异作用域共存；`CookieJar.apply()` 对可写响应头直接追加，对只读响应头创建新响应 | `src/cookies/signing.ts`、`src/cookies/jar.ts` | `test/property/cookies.property.test.ts` |
| 中间件洋葱模型 | 任意层数（包含各路由独立复用的 `ChainSlot` 和非池化分支）严格外→内进入、内→外退出；任意前缀可短路；`next()` 二次调用必拒绝；同步抛错转为拒绝 | `src/middleware/compose.ts`（`composeMiddleware`） | `test/property/middleware.property.test.ts` |
| 响应归一化 | 字符串 → `text/plain`、对象 → 确定性 JSON、`Response` 原样透传、`POST` 未显式声明时默认 `201` | `src/routing/response.ts`（`normalizeResult`、`json`、`text`、`html`） | `test/property/responses.property.test.ts` |
| SSE 帧编码与背压关闭 | 合法事件仅含合规帧前缀无头注入；非法 `id`/`event`/`retry` 抛错且不污染 `lastEventId`；`SseStream.from` 高频突发提前 cancel 立即解锁、执行生成器 `finally`、隔离抛错 `onClose` 监听器且 `close()` 幂等 | `src/sse/stream.ts`（`SseStream`） | `test/property/sse.property.test.ts`、`test/property/bug-regressions.property.test.ts` |

## 3. 定向回归（不适合属性生成）

| 不变量 | 证据 |
| --- | --- |
| 公开导出面零破坏：精确 58 个运行时导出（独立中间件抽离至 `@sunxjs/http-*`）、无 `default`、私有实现不泄漏、`@sunxjs/http/typebox` 子路径完好 | `test/public-api.test.ts` |
| 已启动后 `listen(port)` 不得改写实际端口（P0-1） | `test/factory.test.ts`、`test/definition.test.ts` |
| `onReady` 不得在容器锁内触发（P0-4） | `@sunxjs/core` 生命周期测试 |
| 优雅停机：新请求 `503`、在途请求完成后关闭、超时抛 `HttpShutdownTimeoutError` | `test/http.test.ts`、`test/upgrade-p0-p2.test.ts`、`test/upgrade-live.test.ts` |
| 请求超时固定 `504` 胜出；`input.signal` 中止；SSE/WS 不受请求超时影响 | `test/http.test.ts`、`test/streams.test.ts` |
| WebSocket 升级前后双重排空检查，关闭码 `1001`，异步 `@OnClose` 完成后释放作用域 | `test/streams.test.ts`、`test/upgrade-live.test.ts` |
| 路由/中间件/Controller 定义冲突在启动期抛 `HttpDefinitionError` | `test/definition.test.ts`、`test/module-inference.test.ts` |

## 4. 未形式化或超出本包验证范围

- TCP 协议栈、Bun 事件循环调度器与 `oha` 负载生成器自身行为；性能结论以同机组件微基准 + 同机六方对比双重衡量。
- 真实墙钟相关的微秒级排空/超时竞态：`Theorem 5` 在确定性虚拟时钟模型下完成穷举证明，真实时钟抖动仍由 `timeout.property.test.ts` 与定向集成测试守护。
- 签名 Cookie 的 HMAC 输入 `name + "=" + value` 在理论上非无歧义编码（`("a", "b=c")` 与 `("a=b", "c")` 摘要相同）；因 RFC 6265 `Cookie` 头按首个 `=` 切分，含 `=` 的名称在公开 HTTP 契约中不可达，保留原格式以确保向后兼容。
- 路由模板中的非尾部 `*`（如 `/a/*/b`）在 Trie 与参考线性规范中已保持一致（匹配单层并写入 `params["*"]`），但文档仅推荐尾部通配。
- `@sunxjs/core`、`@sunxjs/queue`、`@sunxjs/idempotency`、`@sunxjs/rpc`、`@sunxjs/cache`、`@sunxjs/auth` 等其他包的不变量由各自契约测试套件独立验证。

## 5. 审计发现的反例与修复账本

### 本轮新发现并修复的 6 个真实实现反例（CE1–CE6）

1. **CE1 — `extractPathname` 在 authority-only URL 的 `?`/`#` 中误截断路径（已修复）**
   - **反例输入**：`"http://localhost?a=/admin"`、`"http://localhost#a/b"`、`"http://localhost:3000?redirect=/users/1#frag/2"`
   - **违反不变量**：`extractPathname(u) === new URL(u, "http://localhost").pathname`
   - **根因**：旧实现用 `url.indexOf("/", scheme + 3)` 查找路径起点，跨过 `?` 或 `#` 误命中查询串/片段内的斜杠，返回 `"/admin"` 或 `"/b"` 而非 `"/"`（可造成路由/健康检查误判）。
   - **修复与回归**：`src/middleware/match.ts` 改为单遍字符扫描，在 authority 段遇到 `?`（63）或 `#`（35）先于 `/`（47）时立即返回 `"/"`；由 `bug-regressions.property.test.ts` 守护。

2. **CE2 — 粗粒度超时轮在事件循环多拍卡顿后永久延迟超时（已修复）**
   - **反例输入**：`timeoutMs = 1_000` 注册后事件循环阻塞 `2_000ms` 再触发 1 次 `setInterval` 回调
   - **违反不变量**：逾期请求必须在恢复后的首次 `tick()` 立即超时
   - **根因**：旧版 `RequestTracker.tick()` 每次回调仅把 `#epoch` 递增 1，若主线程卡顿 8 个 250ms 周期，后续全部超时被顺延 2 秒。
   - **修复与回归**：`src/server/tracker.ts` 改为以真实时钟 `#baseTime` 锚定 `targetEnd = Math.max(#epoch, Math.floor((now - #baseTime) / 250) - 1)`，单次 `tick()` 追赶并排空全部逾期桶（并提供可注入时钟 `nowFn`）；由 `Theorem 5` 与 `bug-regressions.property.test.ts` 守护。

3. **CE3 — `dispose()` / 504 超时后延迟访问 `ctx.scope` / `wsCtx.scope` 泄漏孤儿 `ScopeContext`（已修复）**
   - **反例输入**：请求因 504 超时完成 `ctx.dispose()` 后，仍在后台恢复执行的 handler 首次访问 `ctx.scope`（或 WebSocket 关闭后异步回调访问 `wsCtx.scope`）
   - **违反不变量**：`created ∈ {0, 1}` 且 `disposed === created`
   - **根因**：`#closed` 标志仅阻止二次 `dispose()`，但 `get scope()` 未检查 `#closed`，导致在已关闭上下文上按需新建一个永不被释放的 `ScopeContext`。
   - **修复与回归**：`src/context/request-context.ts`（`RequestContext.scope`）与 `src/ws/socket-context.ts`（`SocketRuntime.scope`）在 `#closed` 时立即抛 `HttpDefinitionError`；由 `Theorem 4`（120 种排列）与 `bug-regressions.property.test.ts` 守护。

4. **CE4 — 大小写混合 HTTP Method 导致 `ctx.method` 非规范化、安全中间件与 HEAD 剥体被绕过（已修复）**
   - **反例输入**：`method = "pOsT"` 绕过 `csrf`、`method = "gEt"` 绕过 `etag`、`method = "hEaD"` 命中 `HttpServer.fetch()` 快路径跳过响应体剥离
   - **违反不变量**：同一 HTTP Method 的任意大小写变体语义完全等价
   - **根因**：`#dispatch` 路由匹配时将局部 `method` 大写，但未同步传入 `RequestContext`，且 `fetch()` 仅排除了 `"HEAD"` / `"head"` 两种拼写。
   - **修复与回归**：`src/server/http-server.ts` 将规范化大写 `method` 透传至 `RequestContext` 与 `handleUnmatched`，并将 `fetch()` 快路径判定修正为 `m.length !== 4 || m === "POST" || m.toUpperCase() !== "HEAD"`；由 `bug-regressions.property.test.ts` 守护。

5. **CE5 — 根通配路由 `/*` 匹配 `/` 时缺失 `params["*"]`（已修复）**
   - **反例输入**：路由 `GET /*`，请求 `GET /`
   - **违反不变量**：命中通配路由时 `params["*"]` 恒为 `string`（空尾为 `""`）
   - **根因**：`matchCompiledRoute` 在 `leaf.tailStart >= count`（根路径 `count === 0`）时跳过了 `params["*"]` 赋值，导致 `params["*"] === undefined`。
   - **修复与回归**：`src/routing/matcher.ts` 显式在 `leaf.tailStart >= count` 分支写入 `params["*"] = ""`；由 `Theorem 1` 与 `bug-regressions.property.test.ts` 守护。

6. **CE6 — `bodyLimit` / `etag` 在流式 `Request.clone()` / `Response.clone()` 超限时 `await reader.cancel()` 永久死锁（已修复）**
   - **反例输入**：无 `Content-Length` 的分块 `ReadableStream` 请求体长度超过 `bodyLimit.maxBytes`（如 48B > 32B），或流式 `Response` 长度超过 `etag.maxBytes`
   - **违反不变量**：超限流式请求必须在读到第 1 个超限块后立即返回 `413` 并终止上游生产者；超限流式响应必须立即跳过 ETag 并无损流式返回原始 `Response`
   - **根因**：依据 WHATWG Streams `ReadableStreamDefaultTee` 规范，`clone()` 产生的双分支 `tee()` 中，单分支的 `reader.cancel()` Promise 会**一直挂起直到另一分支也被取消或关闭**。`scanBody` 中 `await reader.cancel()` 等待分支 2 取消完成，而分支 1（`ctx.request.body` 或 `res.body`）此时尚未被任何消费者读取/取消，导致永久死锁直到 30s 超时 504！
   - **修复与回归**：`../../middlewares/body-limit/index.ts`、`../../middlewares/etag/index.ts` 中 `scanBody` 改为非阻塞 `void reader.cancel().catch(() => undefined)`（立即标记分支 2 取消停止缓冲）；`bodyLimit` 在超限抛 `413` 前同步触发 `void ctx.request.body.cancel().catch(() => undefined)` 使双分支同时取消、立即唤醒上游 `ReadableStream.cancel()`；`etag` 直接返回未取消的原始 `res`（分支 1）供客户端正常流式消费。由 `bug-regressions.property.test.ts` 的分块 `bodyLimit` 与超限流式 `etag` 用例守护（从 5,000ms 超时死锁降至 4.4ms 通过）。

### 历史审计记录的反例与属性边界

7. **签名 Cookie base64url 末字符可塑性（已修复）**：非规范末字符（如 `A`→`B` 解码同字节）曾被接受；已在 `src/cookies/signing.ts` 强制重编码校验，由 `cookies.property.test.ts`（seed `-803090771`）守护。
8. **`CookieJar.apply()` 处理只读响应头**：响应头可写时直接追加 `Set-Cookie`，只读时复制响应头并返回新响应。由 `cookies.property.test.ts` 与 `upgrade-p0-p2.test.ts` 守护。
9. **尾部通配 `*` 截断回归（已修复）**：`/files/*` 命中 `/files/docs/2026/spec.md` 曾只返回 `docs`；已修复为拼接全部剩余段并由 `path-matcher.property.test.ts` 与 `bug-regressions.property.test.ts` 守护。
10. **已确认契约边界（非 Bug）**：`:param` 不匹配空段（`/plain/` 不匹配 `/plain/:id`）；`Bun.Cookie` 默认补 `SameSite=Lax`；`POST` 成功默认 `201`；`JSON.stringify(-0) === "0"`；`extractPathname` 不执行 RFC 3986 点段（`/./`、`../`）折叠。

## 复现命令

```sh
bun --cwd packages/http test ./test/property/invariants-proof.property.test.ts  # 5 项有限域穷举证明
bun --cwd packages/http test ./test/property/bug-regressions.property.test.ts   # 12 项历史 Bug 与 CE1-CE6 属性回归
bun --cwd packages/http test ./test/property                                    # 全部 12 个属性测试套件
bun --cwd packages/http test                                                    # 全量测试（204 用例）
```
