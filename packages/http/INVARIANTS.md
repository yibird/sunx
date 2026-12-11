# @sunx/http 不变量清单与验证边界

本文列出 `@sunx/http` 公开契约与请求热路径中的隐式不变量、强制位置与验证证据。

**形式化证明边界**：TypeScript + Bun 运行时 + HTTP/TCP 栈不具备可用的形式化验证链，本文**不做**数学意义上的形式化证明。对有限输入域使用穷举测试（视为该域上的穷举证明）；其余使用属性测试、定向回归测试或明确标注为“未形式化”。属性测试使用 `fast-check`，失败会打印 seed 与最小反例。

## 1. 有限域穷举

| 不变量 | 强制位置 | 验证 |
| --- | --- | --- |
| 归一化路径始终以 `/` 开头、不含 `//`、非根路径无尾 `/`；`normalizePrefix` 幂等；`joinRoutePath(p, "/") = normalizePrefix(p)` | `src/route/metadata.ts:207,215` | 穷举：小字母表（`a`、`b`、`:id`、`*`、`%2F`、空段）长度 ≤3，含前导/尾随/重复斜杠变体；见 `test/property/path-matcher.property.test.ts` |
| 静态路由优先于 `:param`，`:param` 优先于 `*`；与注册顺序无关 | `src/route/matcher.ts:28-61` | 穷举：3 条路由的全部 6 种注册排列 × 4 类请求路径 |
| 浏览器安全前缀组合：`__Secure-` 必须 `secure`；`__Host-` 必须 `secure`、`path="/"` 且无 `domain`；`SameSite=None` 必须 `secure` | `src/cookies.ts:60-72` | 穷举属性矩阵；见 `cookies.property.test.ts` |
| `null`/`undefined` 处理器结果固定为无 body 的 `204`（显式状态优先）；`204`/`304` 永不携带 body | `src/route/responses.ts:101-163` | 状态矩阵 + 属性测试；见 `responses.property.test.ts` |

## 2. 属性测试覆盖的不变量

| 不变量 | 强制位置 | 验证 |
| --- | --- | --- |
| `server.fetch()`（内存注入）与真实 TCP 监听在相同方法/路径下返回相同状态、响应体与 content-type；HEAD 回退 GET；`%2F` 只解码一次 | `src/server/http-server.ts:483,495,1109` | `inject-live-parity.property.test.ts`（真实 `fetch` 对比 `server.fetch`） |
| 动态参数只解码命中段；无 `%` 时不调用 `decodeURIComponent`；非法转义保留原文；`:param` 不匹配空段 | `src/route/matcher.ts:20-25,71-101` | `path-matcher.property.test.ts` |
| 签名 Cookie：任意名称/值/密钥往返成功；篡改、错误密钥、跨名称搬运均返回 `undefined`；数组首密钥签名、全部参与验签 | `src/cookies.ts:133-209` | `cookies.property.test.ts` |
| 签名的 base64url 编码必须规范：末字符未使用位变化（如 `A`→`B`，解码仍为同一摘要）必须被拒绝，杜绝签名可塑性 | `src/cookies.ts:89-96` | `cookies.property.test.ts`（篡改属性测试的种子反例 `-803090771` + 定向枚举末字符）；**本轮发现的反例**：原解码只校验长度，已修复 |
| 同 `name+path+domain` 后写覆盖，不同 path/domain 共存；响应状态、statusText 与 body 保持不变 | `src/cookies.ts:194-216` | `cookies.property.test.ts` |
| `CookieJar.apply()` 不修改调用方传入的 `Response`；共享/缓存响应在任意次合并后仍无 `Set-Cookie`（无跨请求 Cookie 泄漏） | `src/cookies.ts:194-216` | `cookies.property.test.ts`（覆盖 1–8 个值 × 状态矩阵）；`upgrade-p0-p2.test.ts`（克隆语义）。**本轮发现的反例**：此前原地 `append` 使缓存 `Response` 累积每个请求的 Cookie，已修复 |
| SSE 帧每行只以 `id|event|retry|data|:` 开头；`id` 禁 `\r\n\0`，`event` 禁换行；拒绝发送时 `lastEventId` 不变；`close()` 幂等 | `src/sse/stream.ts:33-70,218-245` | `sse.property.test.ts` |
| 中间件严格由外向内进入、由内向外退出；`next()` 第二次调用必须拒绝；同步抛错转为拒绝 | `src/middleware/compose.ts:11-34` | `middleware.property.test.ts` |
| 请求作用域最多释放一次；未访问 `ctx.scope` 时不创建、不释放 | `src/context/context.ts:372-390`；`src/server/http-server.ts:1240-1270` | `scope-bodylimit.property.test.ts` |
| `bodyLimit` 的 Content-Length 快拒与流式计数在注入/真实 TCP 下产生相同的 413/成功结果 | `src/middleware/builtin.ts:856-905`；`src/context/context.ts:203-218` | `scope-bodylimit.property.test.ts` |
| 含中间件链的路由在构造期捕获传输层 Content-Length，后续中间件修改请求头不能改变 `bodyLimit` 的判定；无中间件的快路径不承担该读取 | `src/server/http-server.ts:1098-1130`；`src/context/context.ts:186-215` | 定向测试 + `scope-bodylimit.property.test.ts` |
| 字符串 → `text/plain`，对象 → `application/json`；`Response` 原样透传；POST 未显式声明时默认 `201` | `src/route/responses.ts` | `responses.property.test.ts` |
| 共享超时轮：≥1000ms 登记按 250ms tick 分桶扫描、不提前于 deadline 触发；槽位复用后旧取消函数不得影响新登记；已取消、`clear()` 后及回调抛错时剩余登记均不得泄漏或丢失 | `src/server/request-tracker.ts` | `timeout-wheel.property.test.ts`（槽位复用/交错取消/重复取消/clear）；`timeout.property.test.ts`、`upgrade-p0-p2.test.ts`（504 与精确 <1000ms 分支） |
| 尾部通配 `*` 收集从第 1 个通配段起的**全部**剩余段并按 `/` 连接（每段各解码一次）；非尾部 `*` 只匹配单层 | `src/route/matcher.ts` | `path-matcher.property.test.ts`；`upgrade-p0-p2.test.ts`（`/files/*` 多级路径回归） |

## 3. 定向回归（不适合属性生成）

| 不变量 | 证据 |
| --- | --- |
| 已启动后 `listen(port)` 不得改写实际端口（P0-1） | `test/factory.test.ts`、`test/definition.test.ts` 中的端口优先级用例 |
| `onReady` 不得在容器锁内触发（P0-4） | Core 生命周期测试 |
| 优雅停机：新请求 `503`、在途请求完成后关闭、超时抛 `HttpShutdownTimeoutError` | `test/http.test.ts`、`test/upgrade-p0-p2.test.ts`、`test/upgrade-live.test.ts` |
| 请求超时固定 504 胜出；`input.signal` 中止；SSE/WS 不受请求超时影响 | `test/http.test.ts`、`test/streams.test.ts` |
| WebSocket 升级前后双重排空检查，关闭码 `1001`，异步 `@OnClose` 完成后释放作用域 | `test/streams.test.ts`、`test/upgrade-live.test.ts` |
| 路由/中间件/Controller 定义冲突在启动期抛 `HttpDefinitionError` | `test/definition.test.ts`、`test/module-inference.test.ts` |

## 4. 未形式化或超出本包验证范围

- TCP 栈、Bun 调度器与 `oha` 负载生成器本身的行为；性能结论以同机 A/B 与进程 CPU 时间双重衡量。
- 真实时间相关的排空/超时边界：`timeout.property.test.ts` 对生成的超时/延迟组合做 504 与 200 断言，但计时抖动、drain 窗口与微秒级竞态仍靠定向测试，不构成数学证明。
- 签名 Cookie 的 HMAC 输入 `name + "=" + value` 在理论上不是无歧义编码（`("a", "b=c")` 与 `("a=b", "c")` 摘要相同）。但 RFC 6265 的 `Cookie` 头按首个 `=` 切分，含 `=` 的名称无法从请求头往返，因此该歧义在当前公开 API 中不可达；未变更签名格式以保持兼容。若将来允许任意名称，需改为长度前缀编码。
- 路由模板中的非尾部 `*`（如 `/a/*/b`）未做启动期校验，当前只匹配单层并写入 `"*"` 参数；文档与测试仅约定尾部通配，该情形属于未定义而非已证明的语义。
- `@sunx/core`、队列、幂等、RPC、缓存等包的不变量（各自有测试与契约套件）。

## 5. 审计中发现的“属性预期”反例

1. `:param` **不匹配空段**：`/plain/` 不匹配 `/plain/:id`；生成器已限制为非空值，并记录为匹配器语义。
2. `Bun.Cookie` 序列化会自动补 `SameSite=Lax`，测试按属性前缀匹配而非全字符串相等。
3. POST 成功默认 `201`（非 `200`），`bodyLimit` 成功用例已按默认状态断言。
4. **实现 bug（已修复）**：`CookieJar.apply()` 曾原地修改传入的 `Response`，共享/缓存响应会跨请求累积 `Set-Cookie`。现已改为返回新响应，并补属性测试与定向回归（见第 2 节）。
5. **实现回归（已修复）**：匹配器无段数组优化的未提交版本把尾部 `*` 限制为只收集首个剩余段（`/files/*` 命中 `/files/docs/2026/spec.md` 时得到 `docs`）。已改为拼接通配段起的全部剩余段并补回归用例。
6. **属性预期过强**：`responses.property.test.ts` 曾把生成值直接与 `JSON.parse(body)` 比对，fast-check 随机到 `-0` 时误判为框架缺陷；`JSON.stringify` 依规范把 `-0` 序列化为 `0`。已改为与序列化后的期望值比对，断言强度不降低。

若属性测试发现新的反例，处理顺序为：最小化 → 判定实现 bug 或属性过强 → 实现 bug 修复并补定向回归；属性过强则收紧生成器并在此文件记录原因。

## 复现

```sh
bun --cwd packages/http test ./test/property        # 仅属性测试（需 preload）
bun --cwd packages/http test                        # 全量测试
bun --cwd packages/http test --coverage ./test      # 覆盖率模式（不加载 Transform）
```

> 覆盖率配置对每个文件单独要求行/函数 ≥90%。`src/server/http-server.ts` 的函数覆盖率在本次改动前后均为 87.22%，属于既有基线，不是本次引入的回归。
