# @sunxjs/http 0.0.4 独立测试报告：公开契约与本机运行行为

日期：2026-12-24 · 版本：`e416418d99b12a7c29e04d5b2eead68311082616` · 范围：本地功能验证、契约差分及常规负载基线。**本报告不是红队安全评估。**

## 1. 测试摘要

> **修复后复验（本地工作区）**：本报告下文保留 `e416418` 的原始观测与行号。修复后，六个差异用例与 11 个独立功能用例在加载及不加载 Transform 时均为 17 通过、0 失败。HTTP-01 统一了普通结果和响应助手的无正文规则，显式 `Response` 仍按原契约透传；TYPE-01 通过编译期负例及两种运行时模式验证，未把同步路径强制改为 Promise。四项文档差异已校正。

**优先处理两项差异：`205 Reset Content` 的内存响应与 TCP 不一致；同步中间件的 `next()` 返回类型比实际值窄。** 前者影响依赖 `inject()` 的集成测试，后者影响中间件作者。另有四项文档问题。未修改生产代码、原有断言、依赖或系统设置。

| 执行组 | 文件数 | 通过 | 失败 | 说明 |
|---|---:|---:|---:|---|
| 既有功能回归 | 21 | 105 | 0 | 启动、路由、作用域、过滤器、SSE、WebSocket 等 |
| 既有属性回归 | 7 | 22 | 0 | 路径、注入、请求字段、响应、中间件、超时 |
| 既有定义与校验回归 | 6 | 28 | 0 | 定义、输入、缓冲正文、编码、静态路由编译 |
| 新增功能测试 | 1 | 11 | 0 | 每次运行 563 个断言；有、无 Transform 结果一致 |
| 新增独立差异复现 | 1 | 0 | 6 | 两种运行方式均复现相同六项差异，保留失败退出码 |
| **去重合计** | **36** | **166** | **6** | 共 172 个测试；重复运行、属性生成次数、基准请求不重复计数 |

既有测试仅运行 `packages/http/test` 下 46 个 `*.test.ts` 文件中的 34 个，不是全包或全仓库通过声明。六项失败也不等于六个运行时错误。所有新增用例均从本地 `packages/http/index.ts` 导入公开 API。

## 2. 项目架构与测试范围

下文路径除特别注明外，均相对 `packages/http/`。阅读了仓库和包 README、兼容性说明、入口、核心调用链及相关既有测试；仓库未检出自有 `AGENTS.md`。未把 `node_modules` 中的同名文件当作项目指令。没有执行工作区预存的 `test-adversarial/` 目录。

| 环节 | 实际行为及代码位置 |
|---|---|
| 公开入口 | `index.ts:1–180` 导出应用、路由、上下文、校验、流和错误 API；`package.json:34–43` 另有 `./typebox`。`test/public-api.test.ts:65–96` 固定根入口导出及内部边界。独立中间件包不等于 HTTP 核心。 |
| 创建与配置 | `src/module.ts:127–186` 将配置、模块注册表和 Logger 注入 `HttpServer`。`src/server/options.ts:23–100` 解析选项，普通请求默认超时为 0，关闭超时默认 10,000 ms。`src/application.ts:386–449` 完成 Core 初始化；`bootstrap()` 编译但不监听，`listen()` 启动监听。 |
| 注册与发现 | `src/server/compiler.ts:221–267,337–384` 区分显式条目、全图发现与模块范围。`src/routing/discovery.ts:109–190` 沿原型读取方法、先筛选再排除、合并类与方法元数据并冻结 `RouteInfo`。`src/routing/path.ts:3–15` 归一化声明路径，不代表请求也折叠斜杠。 |
| TCP 与注入 | `src/server/http-server.ts:471–511` 将符合条件的路由及升级处理器放入 `Bun.serve` 的 `routes` 表，其他 HTTP 请求进入 `fetch` 回退。`src/server/native-routes.ts:154–252` 筛选原生候选。`src/application.ts:230–232` 的 `inject()` 委托 `server.fetch()`，后者走 JS 分发，不经过 TCP 解析器。两者不能算两份独立实现。 |
| 路由和参数 | `src/server/http-server.ts:215–314` 先查静态缓存和匹配器，必要时归一化方法，HEAD 未匹配时回退 GET。`src/routing/matcher.ts:188–333` 按方法查静态表及 Segment Trie，优先字面段、非空参数、通配，命中后构建参数。 |
| 中间件 | `src/server/compiler.ts:143–195,269–384` 解析函数、实例和 DI 条目。全局顺序为去重后的遥测、可选 Session 钩子、显式全局配置和 `app.use()`、排序后的自动中间件；之后是 Controller 条目、类、方法级。`src/middleware/match.ts:9–43` 按声明裁剪。响应按相反顺序返回。 |
| 执行与共享状态 | `src/server/route-compiler.ts:54–120,243–373` 预编译调用器。原生无超时中间件可走融合路径（`src/server/dispatch.ts:948–956`）；通用链见 `src/middleware/compose.ts:94–187` 和 `unpooled.ts:46–85`。路由、控制器、传入的中间件实例和池由多个请求复用；请求的参数、状态、信号和作用域属于请求上下文。 |
| 输入与响应 | `src/context/request-context.ts:330–426` 提供原始字段与惰性状态；`src/validation/route-validator.ts:185,283,325` 选择校验路径；`src/context/handler-input.ts:76–155` 提供校验后的视图。处理器结果交给 `src/routing/response.ts:101–155`；响应 Schema 按状态和模式编译（`src/validation/response-serializer.ts:541–608`）。 |
| 错误和收尾 | 终端处理器的异常由内层映射，外层中间件能观察映射后的响应；中间件本身的异常由分发/结算层接管。`src/errors/filter.ts:30–67`、`src/server/settlement.ts:277–310,597–614` 处理错误与过滤器回退。`src/context/request-context.ts:492–505,589–600` 创建并释放请求作用域；`src/server/tracker.ts:95–158` 管理计数和槽位。 |
| 长连接与停止 | `src/sse/runtime.ts:20–54` 对跟踪的流延后释放请求作用域；原始 `Response` 单独透传。WebSocket 有独立的连接上下文和清理（`src/ws/runtime.ts:48–108`）。`src/server/http-server.ts:368–405,540–574` 排空、等待在途工作、关闭流和连接、清空地址；`src/application.ts:246–298` 复用关闭任务并执行关闭后钩子。 |

## 3. 测试环境及版本

- Windows 11 Pro x64，`10.0.26300`，Intel Core i5-13400，16 个逻辑 CPU，约 63.75 GiB 内存。
- `bun --version` 为 `1.5.0`；`bun test` 横幅为 `1.5.0-canary.1 (086e1593d)`。这不是跨 Bun 发行版验证。
- `@sunxjs/http`、`@sunxjs/core` 工作区版本 `0.0.4`，Core 和 Transform 使用已有本地构建；`fast-check 5.0.1`、`zod 4.6.7`、`oha 1.15.0`。未安装依赖。
- 本机解析探测时，裸 `@sunxjs/http` 可指向缓存中的 `0.0.3`。因此新增测试固定使用 `../index.ts`；README 检查只替换导入路径，不替换示例正文。未对缓存包或 npm 发布包下结论。

## 4. 测试方法与复现命令

**新增文件**（均与原测试目录分离）：

- [qa/public-contracts.test.ts](../../packages/http/qa/public-contracts.test.ts)：正常 HTTP、Schema、错误、并发、生命周期及对照用例。
- [qa/contract-repros.ts](../../packages/http/qa/contract-repros.ts)：独立运行的六项差异复现，未使用 `.skip`、`.todo` 或反向断言使其变绿。
- [qa/local-baseline.ts](../../packages/http/qa/local-baseline.ts)：只对脚本自身创建的回环服务进行有界基准，逐轮输出 JSON。

以仓库根为工作目录，已有依赖与 Core/Transform 构建可用。先运行正向测试和基准，再单独运行契约回归。下列续行采用 Git Bash 语法。

```sh
bun check -p packages/http
bun fmt --no-script --check packages/http/qa
bun lint --no-script packages/http/qa
bun test --cwd packages/http --timeout 8000 ./qa/public-contracts.test.ts
bun test --cwd packages/http --timeout 8000 --preload @sunxjs/transform/preload ./qa/public-contracts.test.ts
bun packages/http/qa/local-baseline.ts

# 原始审计时各失败 6 项；修复后以下回归命令应全部通过。
bun test --cwd packages/http --timeout 8000 ./qa/contract-repros.ts
bun test --cwd packages/http --timeout 8000 --preload @sunxjs/transform/preload ./qa/contract-repros.ts
# 仅复现单项：替换 HTTP-01 为表中任一编号
bun test --cwd packages/http --timeout 8000 -t HTTP-01 ./qa/contract-repros.ts
```

原测试按以下三个互不重叠的文件集合运行：

```sh
bun test --cwd packages/http --preload @sunxjs/transform/preload --timeout 10000 \
  ./test/public-api.test.ts ./test/http.test.ts ./test/factory.test.ts ./test/serve.test.ts \
  ./test/module.test.ts ./test/module-inference.test.ts ./test/controllers-from-modules.test.ts \
  ./test/controller-options.test.ts ./test/routing.test.ts ./test/lifecycle.test.ts \
  ./test/error-filter.test.ts ./test/validation-continuation.test.ts ./test/response-schema.test.ts \
  ./test/scope-cleanup.test.ts ./test/settlement-reuse.test.ts ./test/sync-fast-path.test.ts \
  ./test/group-b-regressions.test.ts ./test/streams.test.ts ./test/sse.test.ts \
  ./test/status.test.ts ./test/design-upgrades.test.ts
bun test --cwd packages/http --preload @sunxjs/transform/preload --timeout 10000 \
  ./test/property/middleware.property.test.ts ./test/property/responses.property.test.ts \
  ./test/property/inject-live-parity.property.test.ts ./test/property/path-matcher.property.test.ts \
  ./test/property/timeout-wheel.property.test.ts ./test/property/timeout.property.test.ts \
  ./test/property/request-fields.property.test.ts
bun test --cwd packages/http --preload @sunxjs/transform/preload --timeout 10000 \
  ./test/definition.test.ts ./test/validation.test.ts ./test/input.test.ts \
  ./test/buffered-body.test.ts ./test/static-route-compilation.test.ts ./test/string-encoding.test.ts
```

`bun check -p packages/http` 通过（新增文件后检查 204 个文件）。三个 QA 文件通过格式检查和当前配置的 lint；lint 提示跳过 15 条依赖类型信息的规则。没有运行覆盖率命令，不报告行或函数覆盖率。

## 5. 测试覆盖情况

| 主题 | 实际执行与判据 | 结果 |
|---|---|---|
| HTTP、路由与返回值 | `qa/public-contracts.test.ts:41–77,359–376`；两种注册顺序，静态、参数、尾通配、POST 默认 201、显式 OPTIONS 和 Allow、HEAD 显式/回退、空响应。两个入口均对照预先写明的状态及正文。 | 对照通过；另见 HTTP-01 |
| 查询与请求字段 | `qa/public-contracts.test.ts:79–112`；`URLSearchParams` 编码，按原数组校验重复键顺序、空值、中英文、空格和符号，并验证请求别名与头名称大小写。 | 固定 seed `240412`，32 组，4 秒中断视为失败；未触发收缩 |
| 中间件与元数据 | `qa/public-contracts.test.ts:114–187,378–409`；五层进入/退出轨迹、方法元数据覆盖、短路、`next` 前后异常、后续正常请求；既有 `test/property/middleware.property.test.ts:19–117` 包含重复调用及同步/异步组合。 | 执行顺序和计数通过；类型见 TYPE-01 |
| Schema 与扩展 | `qa/public-contracts.test.ts:189–245`；异步参数适配器、Zod 正整数、保留原始正文，订单数量依次 1、0、2。每个入口状态依次 201、400、201。 | 六次请求中四次执行处理器；两次 400 的问题路径均为 `body.quantity` |
| 异常处理 | `qa/public-contracts.test.ts:247–286`；自定义异步过滤器分别处理同步和异步领域异常，委托普通 HTTP 错误；既有 `test/error-filter.test.ts:106–154` 验证过滤器回退。 | 409、409、410、200；后续请求正常 |
| 作用域、复用与启动关闭 | `qa/public-contracts.test.ts:288–357,411–441`；请求交叠、资源身份与释放清单、重复引导及关闭。 | 见第 9 节 |
| SSE / WebSocket | 已运行 `test/streams.test.ts:201–496` 等既有用例，覆盖正常流、消息收发、排空、异步关闭。 | 既有回归通过；无新增长连接压力用例 |

## 6. 已确认缺陷与契约差异

下列六项均有可单独运行的用例，已分别在加载和不加载 Transform 的进程中复现。严重度描述功能和开发体验影响，不是安全漏洞评级。代码片段为触发差异的核心语句；完整建服、断言和清理见对应文件。

### HTTP-01 · Medium · 内存注入返回 205 正文，与实际 HTTP 交付不同

- **位置**：`src/routing/response.ts:116–155`、`src/server/http-server.ts:215–238`、`src/application.ts:230–232`。复现：`qa/contract-repros.ts:20–51`。
- **触发**：使用框架的声明式状态码，并从处理器返回普通字符串。

```ts
const Reset = defineController("/reset", r => {
  r.get("/", { status: 205 }, () => "ok");
});
// 注册并监听后，分别读取 app.inject("/reset") 和真实 fetch 的正文。
```

| 观测点 | 状态 | 正文 |
|---|---:|---|
| Bun 直接构造 `new Response("ok", {status:205})` | 205 | `ok` |
| `app.inject()` / `server.fetch()` | 205 | `ok` |
| 原生 `Bun.serve` / Sunx 真实 TCP | 205 | 空；两者均由独立 curl 观察到 `Content-Length: 0` |

- **预期与影响**：[RFC 9110 §15.3.6](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.3.6) 禁止为 205 生成内容。内存集成测试应反映 HTTP 客户端能读取的结果。**没有观察到线上传输层发出 205 正文**，差异属于内存模拟和普通返回值归一化。
- **原因**：`serializeBody` 对空值、204、304 构造空正文，未包括 205；`#fetchSlow` 另处理 HEAD。Bun 的内存 `Response` 构造与实际 TCP 发送在这个版本上行为不同。独立 `node:http` 客户端与 curl 对 TCP 的观察一致。
- **建议与回归**：统一声明式无正文状态的处理，并核对响应 Schema 分支。保留 204、304 和 `205 + null` 对照；增加 205 的字符串、对象、同步/异步和双入口矩阵。显式 `Response` 的透传约定应另行裁定。

### TYPE-01 · Medium · `sync: true` 的 `next()` 静态签名不覆盖同步结果

- **位置**：`src/types.ts:37–38,102–115`、`src/middleware/compose.ts:68–89`、`src/middleware/unpooled.ts:57–76`、`src/server/dispatch.ts:233–235,302–372`。复现：`qa/contract-repros.ts:53–86`。

```ts
const mw: HttpMiddleware = {
  sync: true,
  handle(_ctx, next) {
    const result: Promise<Response> = next(); // 0.0.4 类型检查允许，无断言转换
    return result;
  },
};
```

- **触发与实际**：同步终端 `() => "ok"`。`sync: false` 时，注入和 TCP 均观察到 Promise；`sync: true` 时两者都直接得到 `Response`。四个响应均为 200，正文 `ok`。
- **预期、原因与影响**：运行时符合 `sync` 的注释，**缺陷在类型而非同步返回本身**。已有 `HttpSyncNext` 联合返回类型，但 `HttpMiddleware.handle` 和 `HttpMiddlewareFn` 仍以 `HttpNext` 描述 `next`。类型系统会允许调用者把同步值当作 Promise。本次直接运行的是对象形态，函数形态仅核对声明。
- **建议与回归**：让同步模式的入参体现联合返回值，保留普通模式的 Promise 保证。现复现断言检查当前类型承诺，不能以取消快路径为修复。修正声明后应把错误赋值转为编译期负例，并保留运行时双模式对照。当前可使用 `await next()`。

### DOC-01 · Low · 包 README 快速开始不能通过类型检查

- **位置 / 复现**：`README.md:31–73`，具体为 `:45–52`；`qa/contract-repros.ts:88–111`。提取原始代码块，将包名指向本地源码，运行 `bun check`，不执行示例监听或信号钩子。
- **最小片段**：`find(ctx: RouteContext<"/:id">) { return this.users.find(input.params.id); }`。
- **预期 / 实际**：示例应能独立编译；实际 `TS2304: Cannot find name 'input'` 两处。`find` 和 `list` 都声明了 `ctx` 却引用 `input`，影响复制示例的用户，并非 DI 失败。
- **建议与回归**：统一参数名，持续对完整示例执行独立类型检查。检查脚本仅删除本次生成的临时片段。

### DOC-02 · Low · `CookieJar.apply` 的响应对象所有权说明相互矛盾

- **位置 / 复现**：`COMPATIBILITY.md:83` 对照 `README.md:150`、`src/cookies/jar.ts:174–188`、`test/group-b-regressions.test.ts:109–128`；`qa/contract-repros.ts:113–126`。
- **最小片段**：`const original = new Response("ok"); const result = jar.set("theme", "light").apply(original);`。
- **预期 / 实际**：兼容性说明承诺生成新对象且原响应不变；可写响应上实际 `result === original`，原响应新增 1 条 `Set-Cookie`。README 和既有测试明确要求原地追加，**归类为文档冲突**，不是两个运行时实现相互冲突。
- **影响、原因与建议**：依赖原响应不变的扩展作者可能误判对象所有权。实现先追加，写入失败才复制。统一说明，以有无待写项、可写/只读响应分别断言身份和头部。

### DOC-03 · Low · 覆盖率脚本的 Transform 说明已过期

- **位置 / 复现**：`README.md:20–27`、`package.json:54–55`；`qa/contract-repros.ts:128–134`。
- **最小检查**：`pkg.scripts["test:coverage"].includes("--preload")` 为 `true`，README 明确写为不加载。
- **预期、原因与影响**：文档与实际命令应一致。脚本包含 `--preload @sunxjs/transform/preload`，说明未同步，影响覆盖率复现。只确认了命令差异，未推断覆盖率升降。
- **建议与回归**：按实际脚本维护说明；将 preload 配置纳入文档检查。

### DOC-04 · Informational · 官方中间件数量与工作区不一致

- **位置 / 复现**：`README.md:3,197–216`、`COMPATIBILITY.md:105`；`qa/contract-repros.ts:136–143`。
- **最小检查**：比较 `README` 中的 `官方 (\d+) 个 HTTP 中间件` 与仓库 `middlewares/*/package.json` 数量。
- **预期 / 实际**：当前官方清单和工作区有 16 个 `@sunxjs/http-*` 包，概述写 14 个。手工计数未同步，只影响阅读，不影响路由执行。
- **建议与回归**：避免重复维护固定数字，或在发布时与官方包清单核对；未来如引入非中间件目录，检查应改用显式包清单。

## 7. 潜在风险与待确认项

- 内存注入与真实 TCP 在 205 上存在已知差异。缺乏其它版本的实测，不推断每个 Bun 版本或每个响应生成分支都会如此。
- `sync` 声明的调整可能影响既有中间件实现的类型兼容性，需要消费者编译检查。未将性能优化意图本身视为缺陷。
- 短样本中的 CPU 与内存变化还不足以归因于某个对象池或 GC。未证明长期泄漏，也未证明没有泄漏。

## 8. 安全性测试结果

本次没有执行以发现漏洞、绕过防护、会话滥用、构造攻击流量或耗尽资源为目的的红队测试。普通错误映射、输入字段校验和响应对象身份属于功能契约验证，不能折算为 OWASP 覆盖率。**安全性未评估，不提供安全通过结论。**

## 9. 并发与生命周期测试结果

`qa/public-contracts.test.ts:288–357` 对 `timeout=0` 和 `timeout=2000` 各运行一组注入和一组 TCP。每组 4 批，每批 6 个请求，每次套件共 96 个请求。复用同一中间件实例，分别检查路径 ID、状态键、响应头、作用域内两次解析的对象身份和异步销毁标签。每组都断言观测到请求重叠，返回后的活动数为 0，销毁清单与请求 ID 多重集一致。没有把并发请求顺序当作完成顺序。

`qa/public-contracts.test.ts:411–441` 确认两次 `bootstrap()` 不绑定端口，注入后仍为 idle，重复兼容 `listen()` 返回同一服务，`server.close()` 与 `app.close()` 并发调用后只执行一次 `onAfterClose`。`test/lifecycle.test.ts:72–116` 覆盖在途工作和 503；`test/group-b-regressions.test.ts:55–107` 确认 504 返回与底层处理器完成并非同一时点，后者完成后才释放作用域并归零。

这些观察针对指定交叠，不是对所有调度、系统句柄或定时器的完备证明。

## 10. 性能与资源测试结果

**方法**：`qa/local-baseline.ts:4–145`。原生 Bun 与 Sunx 每轮各启一个全新进程，串行 AB / BA / AB / BA，后两轮交换场景顺序。HTTP/1.1 keep-alive、仅 `127.0.0.1:0`、不跟随重定向、不开压缩。两边相同的 11 字节 JSON `Response`；`/mw` 额外使用同三层异步函数，每层设置一个响应头。先校验状态、正文、类型和头，再对每个场景预热 500 次、测量 8,000 次，并发 6。每请求及建连各限 2 秒，每次 `oha` 子进程限 6 秒，每个服务子进程限 32 秒。总计 8 个服务进程，128,000 次正式请求、8,000 次预热、16 次功能探测。未调用需安装第三方框架的仓库对比脚本。

各列取四轮中位数，延迟是**每轮分位数的中位数**，不是合并原始请求重新计算。正式请求全部 HTTP 200，`oha` 的错误分布为空，响应总字节校验通过。

| 场景 | 实现 | req/s | p50 ms | p95 ms | p99 ms | CPU µs/请求 | 错误率 |
|---|---|---:|---:|---:|---:|---:|---:|
| GET /json | Bun.serve | 32,597 | 0.146 | 0.304 | 0.3905 | 31.25 | 0% |
| GET /json | Sunx | 32,310 | 0.148 | 0.305 | 0.387 | 32.225 | 0% |
| GET /mw | Bun.serve | 30,846 | 0.155 | 0.3235 | 0.413 | 32.225 | 0% |
| GET /mw | Sunx | 30,363.5 | 0.158 | 0.327 | 0.409 | 33.20 | 0% |

| 场景 | Bun 四轮 req/s | Sunx 四轮 req/s | 每轮 Sunx / Bun | 配对比值中位数 |
|---|---|---|---|---:|
| `/json` | 33610 / 32289 / 32905 / 32133 | 32430 / 33390 / 32190 / 31417 | 96.49% / 103.41% / 97.83% / 97.77% | 97.80% |
| `/mw` | 30872 / 30948 / 29506 / 30820 | 32943 / 31362 / 29365 / 28725 | 106.71% / 101.34% / 99.52% / 93.20% | 100.43% |

| 实现 | 校验后 Heap Used / RSS（MiB） | 两场景结束后 Heap Used / RSS（MiB） |
|---|---:|---:|
| Bun.serve | 0.27 / 17.09 | 7.815 / 31.945 |
| Sunx | 1.41 / 25.935 | 9.385 / 39.435 |

内存值来自 `process.memoryUsage()` 的时点采样，每轮结束值只取该进程最后一个场景结束时的读数，不是峰值或强制 GC 后存活量。CPU 为服务进程 `process.cpuUsage()` 的用户和系统时间增量除以请求数，包含测量进程的少量编排开销，不含 `oha` 子进程。单轮时间短、Windows 计时有粒度限制；第四轮 Sunx 两场景 CPU 分别为 41.02、46.88 µs/请求，不能用中位数抹去波动。

两组配对比值均跨过 100%，不能据此断言 Sunx 比原生快或慢，也不代表版本间回归。`/mw` 的配对比值中位数与表中两个吞吐中位数之比不同，源于先配对与先汇总的运算顺序不同。

## 11. 未覆盖范围及原因

- 未做攻击性协议探测、漏洞挖掘、恶意输入模糊测试或资源耗尽测试；未把独立中间件、应用授权或代理的行为归为核心能力。
- 新增属性测试只生成有界的普通查询参数，不是全输入域证明；未枚举所有注册组合、应用插件、并发时序或全部 Schema 库版本。
- 未运行全包 46 个测试文件、全仓库 CI、发布包验证、跨平台与跨版本测试。既有测试、代码阅读和本轮独立执行是不同证据。
- 未做长时间浸泡、系统句柄普查、TLS、HTTP/2 或生产容量推断。此 Bun 构建的 `PerformanceObserver.supportedEntryTypes` 不含 `gc`，未记录自然 GC 频率和停顿；没有以显式 GC 的耗时替代。

## 12. 缺陷优先级及修复建议

1. **HTTP-01**：先统一 205 的声明式响应语义，确保线上行为和内存断言一致；验证显式 `Response` 的边界。
2. **TYPE-01**：校正类型声明而非改变同步执行约定。分别用静态负例和运行时正例验证。
3. **DOC-01、DOC-02**：修正会阻断示例编译或误导扩展实现的文档。**DOC-03、DOC-04** 可在同一轮文档校对中处理。

以上仅是建议。未实施生产修复、调整已有断言、提交或推送。

## 13. 总体质量评估

本轮有直接证据支持常规路由优先级、五层中间件顺序、异步输入变换、错误返回后的后续请求以及测量负载内的作用域释放。对于使用内存注入替代真实 HTTP 的项目，205 已足以说明两者不能无条件等同；对中间件作者，返回类型也不能替代 `sync` 的运行时约定。两项应在下一次兼容性确认前优先处理。安全性、长时间稳定性和更高并发容量不在本结论之内。
