# Agent D｜@sunxjs/http 独立架构评审

基线 `f203c20` · `@sunxjs/http 0.0.4` · Windows x64 · Bun `1.5.0-canary.1+086e1593d`。下文短路径相对 `packages/http/src/`；`T` 指同目录 [probes.mjs](./probes.mjs) 的输出编号，非框架测试编号。未修改框架、依赖或发布配置。

## 后续修复与稳定性复测（工作区）

以下是修复后的实测，后文 §1–8 保留初始评审及原始评分。复测 Windows x64，Bun `1.5.0-canary.1+086e1593d`，HTTP 源码、工作区 Core。本机回环，未操作业务环境。

```bash
ROUNDS=100 bun evaluation/http-architecture-d/probes.mjs
SOAK_SECONDS=600 bun evaluation/http-architecture-d/stability.ts
```

- 100 轮创建/监听/关闭，每轮 100 inject + 1 TCP，SIGTERM 监听数回基线，在途归零；第 10→100 轮 GC 后 heapUsed 3,737,998→4,586,123 B，RSS 56,885,248→59,600,896 B。另有两实例共享中间件 1,024 次、峰值 128，未发生错配。T20 改为 starting / starting / 503；T18 监听器净增 0。
- [stability.ts](./stability.ts) 运行 600.029 s，9,013 批，8 路 SQLite 写后读，每 4 批并行一次以下四种混合场景，批间 50 ms。统计包括故意取消和慢读（按预期完成才算成功），不是峰值 RPS；同机运行了其他验证，非独占性能基准。计时窗口不含结束复探与排空。长测进程启动后又补了 Ready 日志时序与迟到 504 流的取消分支；这些由随后定向回归验证，不计入长测覆盖。

|操作|成功|P95 ms|P99 ms|
|---|---:|---:|---:|
|HTTP 写内存 SQLite|72,104|3.5|8.8|
|HTTP 读并校验值|72,104|2.4|6.6|
|HTTP 主动取消|2,254|5.9|15.2|
|SSE 断开|2,254|7.4|15.7|
|SSE 慢读|2,254|65.5|81.7|
|WS 建连、回显、关闭|2,254|9.8|21.3|
|总计（255.36 操作/s）|153,224|4.3|56.8|

非预期错误 0。负载后 HTTP/SQLite、SSE、WS 复探通过；排空时保留一个请求、一条 SSE 和一个 WS，新请求 503，原请求完成，SSE EOF，WS 1001。含控制探针共 153,230 个 Scope、4,510 条 SSE、2,256 条 WS，创建数与释放数分别相等，结束时所有活动计数均为 0。第 1→10 分钟每分钟强制 GC 后 heapUsed 为 4,310,267→4,347,952 B，RSS 52,396,032→54,874,112 B；堆较平稳但 RSS 有上升，不据此断言无泄漏。Docker 本机 kiri 管道不可用，未测真实 Redis/PostgreSQL、长时间空闲连接、跨机网络或小时级负载。普通 `ManagedStream` 另有定向 TCP 和注入测试，未纳入这次长测。

最终 HTTP 回归：48 个文件 304 通过、0 失败，25,281 次断言；`typecheck` 检查 210 文件通过。`test/property/native-routes.property.test.ts:161` 在测试内记录原生回调、JS 回退、注入分支，分别验证双重编码、短路、校验失败、超时、多 Cookie、执行顺序、scope 与在途数，finally 还原探针。`test/readiness.test.ts:23` 验证异步 Ready 成败；`test/streams.test.ts:576` 起验证字节流及 SSE 释放、取消、错误和超时。

`bun run build` 构建 38 个包；新产物的 observability / open-api / auth / health 测试分别 63 / 137 / 35 / 3 通过。按 §4.4 口径重新扫描 68 个 HTTP 源文件，运行时多文件强连通分量从 1 降到 0。

## 1. Executive Summary

**保留现在的核心分层，暂不把所有生命周期组合视为生产稳定契约。** 最成熟的是控制器发现、启动期编译和请求级组合：两种声明方式最终共用路由记录，重复结构在发布路由表前失败，简单请求无需跑完整管线。外部中间件、OpenAPI、观测已经证明不必为每项功能扩充 Application。实测两个实例共享同一个中间件，1,024 次请求、峰值 128，没有观察到参数或 State 串值。

最大的风险是**同一件事在不同阶段有不同的完成条件**。有 DI 的函数式 Controller 预演和实例化只比较数量，实测 `/one` 执行了 `/two` 的处理器；`app.drain()` 完成后再次 `listen()` 成功却没有监听；排空超时下外部 Store 被释放两次，异步关闭失败又可能被当作成功。这些问题比增加插件 API 或继续细分热路径更值得优先处理。

**上线判断**：固定路由、明确启动依赖、处理器传递取消信号、外部资源有幂等关闭的普通 Bun 服务有试点基础。正式稳定版建议先关闭 D01–D05，并对 D06–D08 明示边界。没有证据要求重写 Router、DI、Context 或引入第二套生命周期。这里不是吞吐排名、跨平台认证或长期无泄漏证明。

### 评分（0–10）

按行为确定性、失败可恢复性、扩展所需改动和验证覆盖综合判断；不是测试通过率。8 代表主体成熟仍有边界成本，6 代表关键组合尚需防护。

|维度|分数|依据|
|---|---:|---|
|整体架构|7.5|组合根、编译、执行清楚；应用与传输状态不完全一致|
|核心抽象|8|原生 Request/Response、可选 Context、路由描述足够小；双阶段 setup 有隐含约束|
|模块边界|7|大部分按职责分离；一处运行时环和多处内部标记协作|
|Middleware|8|顺序、短路、回卷可复现；显式重复和两套执行器需可见|
|Plugin|7.5|Core 模块可复用、能注入和回收；不是事务式热插件系统|
|Hook|7|阶段和逆序清理明确；Ready 中途已接流量|
|生命周期|6|正常排空成立；超时、仅 inject、二次 listen 的状态分裂|
|错误处理|7|异常过滤器有兜底；隐藏字段、流错误、异步清理失败契约不足|
|并发安全|7.5|共享中间件并发样本通过；关闭与在途任务、进程级扩展有条件|
|可维护性|6.5|编译边界好；多处计数、槽位和快慢路径等价性成本高|
|可扩展性|8|常用能力有真实外部消费者；原生协议和流结算需专用接入|
|生产适用性|6.5|有试点基础，但不能把 close 成功等同所有资源成功释放|

## 2. 证据范围与复现

- 仓库 `README.md:22–45,149–157`、`packages/http/README.md:73–112,404–454`、`examples/basic.ts:4–41`；官方文档 `docs/docs/zh/web/{controllers-and-routing.md:85,168,399–400,middleware-and-errors.md:113–244,timeouts.md:103–114,cancellation.md:70,135,exception-filters.md:233,cookies.md:252}`。`git ls-files '*AGENTS.md'` 无结果，依赖内同名文件不是本项目指令。
- 根 `package.json:9–78` 负责工作区与 verify；根和 HTTP `tsconfig.json` 均为 strict、bundler、noEmit。`packages/http/package.json:28–69` 指向 `dist`，主入口和 `/typebox` 分开，Core 为运行依赖，TypeBox 可选，Transform 用于测试/示例。`scripts/build.ts:45–50,154–224` 从发布入口回溯源码生成输出，`scripts/verify-pack.ts:60–118` 检查打包清单与 workspace 替换，`scripts/publish.ts:28–30` 区分 dry-run。**本次测试 HTTP 源码 + 已安装工作区 Core，不是重新构建后的 npm tarball。**
- `bun run --cwd packages/http typecheck`：204 文件无类型错误。`bun run --cwd packages/http test --only-failures`：46 文件、273 pass / 0 fail、24,926 次断言；`domain-coverage.test.ts:120,124` 的错误日志属于测试输入。已有 `test/lifecycle.test.ts:51–143`、`test/factory.test.ts:201`、`test/scope-cleanup.test.ts:36–63`、`test/streams.test.ts:201–434` 和 `test/property/*` 是本次新增实验的对照，不把现有覆盖当成所有组合都通过。

```bash
# 仓库根；已安装依赖并具备可用的 Core dist。只绑定 127.0.0.1:0。
bun evaluation/http-architecture-d/probes.mjs
# Bash；PowerShell 可先设置同名环境变量
ROUNDS=100 SOAK_SECONDS=120 bun evaluation/http-architecture-d/probes.mjs
```

探针用 Promise 闸门控制先后，真实 TCP 与 `inject` 分列；输出是**观察记录**，退出 0 不表示每个设计期望都满足。并发响应、调用数、监听器恢复等用断言检查。T18 故意检查关闭后重新订阅，只在独立进程运行。未发布、未运行整个 monorepo verify、未使用其他评估目录中的报告作为证据。

## 3. 六张架构图与职责

### 3.1 模块依赖

实线是主要运行依赖或构造关系，虚线是延迟加载、协议接入或传参；不是以文件夹推测的调用图。

```mermaid
flowchart TD
  User[业务根模块] --> F[HttpFactory / HttpApplication]
  User --> M[HttpModule.forRoot / forRootAsync]
  F --> C[Core Application / ModuleRegistry / Scope]
  M --> C
  M --> I[server/index]
  I --> S[HttpServer]
  S --> O[server/options]
  O -->|assertOptionKeys| M
  S --> B[compiler / route-compiler]
  B --> D[Controller metadata / discovery]
  B --> W[composeMiddleware]
  B -.-> V[validation / handler-input]
  S --> R[native-routes / matcher]
  S --> X[HttpDispatcher]
  X --> Q[RequestContext]
  Q --> K[CookieJar / SessionManager]
  Q -.-> C
  X --> E[RequestSettlement]
  E --> T[RequestTracker]
  E --> H[ErrorFilter / response]
  S --> L[SSE runtime]
  S -.-> G[WebSocketRuntime]
  S --> U[Bun.serve]
  P[外部中间件与观测] -.-> W
```

入口 `packages/http/index.ts:1–20,28–101,109–180`。`module.ts:127–188` 创建动态模块，注入 HTTP_OPTIONS、MODULES、LOGGER 后构造 Server。`application.ts:152–245,388–454` 包装 Core，转发 get/resolve/scope 等能力，并非修改原 Application 对象；Server 反向保存 app 及 close 回调（`server/http-server.ts:130–140`）。链路比名字重要：`app.start()` 直达 Core，不等价于拥有端口覆盖、启动等待和失败清理包装的 `listen()`。

### 3.2 HTTP 请求

```mermaid
flowchart TD
  TCP[TCP / Bun.serve] --> N{原生表命中?}
  N -->|Gateway GET| WS[upgrade / WebSocketRuntime]
  N -->|HTTP| A[buildNativeHandler]
  N -->|否则| J[dispatch: static map / Segment Trie]
  INJ[app.inject / server.fetch] --> J
  J -->|HEAD 未命中| GET[尝试 GET]
  GET --> R{有路由?}
  J --> R
  R -->|否| U[未匹配: 排空门禁 / 全局链或直接 404]
  R -->|是| M[handleRoute]
  A --> P{排空且非豁免?}
  M --> P
  P -->|是| E[503]
  P -->|否| T{编译结果}
  T -->|零参快路| Z[直接调用 / 必要时建 Context]
  T -->|无中间件| F[Context / 可选校验 / invoke]
  T -->|中间件或 SSE| C[Context / chain / terminal]
  Z --> B[Response 直返或序列化]
  F --> B
  C --> B
  B --> D[按需提交 Cookie / Session 及结算]
  D -->|普通| END1[关闭 Context / 释放 scope]
  D -->|托管 SSE| END2[推迟到 stream.onClose]
```

`server/http-server.ts:219–319,483–524`、`server/native-routes.ts:154–162`、`server/dispatch.ts:640–655,740–756,948–1022,1024–1112`。原生表只接纳安全子集，重叠的动态路径等留给 JS；`inject` 不绑定端口、不等于 WebSocket 或真实传输测试。原生分支遇排空回到通用门禁；零参同步 Response 可完全跳过 Context 和结算；HEAD 注入路径会取消并去掉响应体（`http-server.ts:237–243`）。

### 3.3 Middleware

```mermaid
flowchart TD
  A[自动附加且未显式覆盖的 telemetry] --> B[可选 eager session]
  B --> C[HttpModule.middleware]
  C --> D[app.use]
  D --> E[自动 Provider 按 order 升序]
  E --> F[ControllerEntry.middleware]
  F --> G[类层: 基类到派生类]
  G --> H[方法级]
  H --> I[校验 / Handler / 返回值转换]
  I -->|成功或已映射的 Handler 错误| J[Response 由内向外回卷]
  H -->|任意层可短路| J
  H -->|未捕获中间件异常| K[外层 catch 或 finally / settlement]
  J --> L[提交与回收]
  K --> L
```

`server/compiler.ts:143–193,269–320,342–382,415–419`，`routing/discovery.ts:94–104`。先拼接再按路由筛选，未匹配只有全局链；显式 telemetry 取代自动来源后以显式位置为准。`@Middleware` 叠放规则见官方 `middleware-and-errors.md:158–225`。没有“相同函数只运行一次”的通用承诺，T03 中同一函数进入三次。**建议保持此顺序，不默默去重**；开发诊断显示来源、层级、顺序和排除结果即可。对计费等非幂等动作应显式单点挂载。

`middleware/compose.ts:51–137` 的路由级槽位与 `server/dispatch.ts:162–210,218–299,948–956` 的 TCP 融合槽都用单调 index 阻止同一执行中重复 next；短路时丢弃未走完的槽。`types.ts:36–39,106–117` 普通 next 是 Promise，`sync:true` 接受同步或异步下游；无需每层强制 async。`middleware/unpooled.ts:17–44` 依赖函数源码判断是否忽略 next。不要持有 next 跨请求复用，务必 return/await 下游，资源清理置于 finally；普通后置逻辑遇到中间件拒绝会被跳过，但遇到已映射的 Handler 错误会看到 Response。T02 分别验证了这两个行为。

### 3.4 插件安装（实际是 Core 模块组合）

```mermaid
flowchart TD
  A[业务模块 / 动态模块 / Provider] --> B[imports / exports / inject 构图]
  B -->|依赖无效| X[创建失败]
  B --> C[实例化与 onModuleInit]
  C -->|中途失败| D[已登记资源逆序回收 / 保留主错误]
  C --> E[初始化完成 / app.use 或模块配置]
  E --> F[bootstrap 或首次 inject 或 listen]
  F --> G[解析 classProviders / 推断模块 / ErrorFilter]
  G --> H[发现 Controller 与 Gateway / 编译中间件与路由]
  H -->|冲突| I[拒绝编译 / 不发布半张表]
  H -->|成功| J[安装运行时快照 / 禁止晚注册]
```

`server/compiler.ts:201–268,337–429`：三项 modules/controllers/gateways 都省略才全图发现；指定其中一项会改变另一类端点的扫描范围。`modules` 不是 imports；未注册模块和无法唯一推断的 token 会报错。`server/http-server.ts:176–205,420–472` 复用编译 Promise、失败释放编译锁。不是完整事务，之前工厂发起的外部副作用不会自动撤销。T01、T08、T12 分别验证失败清理、重复引用同一模块、依赖环。

### 3.5 Application 生命周期

```mermaid
stateDiagram-v2
  [*] --> Initializing: HttpFactory.create / Core.init
  Initializing --> Initialized: providers initialized
  Initialized --> Initialized: bootstrap / inject 不绑定端口
  Initialized --> Starting: listen / Core.start
  Starting --> ReadyHooks: Bootstrap 全部完成
  ReadyHooks --> Listening: HttpServer.onApplicationReady
  Listening --> Running: 其余 Ready 成功
  Running --> Draining: drain 或 shutdown hook
  Draining --> TransportStopped: 结束在途 / 关闭 SSE 和 WS
  Draining --> Forced: deadline 超时 / abortAll / stop true
  Forced --> TransportStopped: teardown 并上报超时
  TransportStopped --> Closed: Core.close / dispose
  Initialized --> Closed: 未监听直接 close
  Initializing --> Closed: 失败清理
  Starting --> Closed: 启动失败清理
  ReadyHooks --> Closed: 绑定失败清理
  Closed --> [*]
```

图中为组合阶段，不是一个 enum。`application.ts:248–384`、`server/http-server.ts:342–417,577–646`。`drain()` 只停传输；`stop()` 经 Core 触发 shutdown；`close()` 才走最终销毁与 onAfterClose。信号默认未装，启用后默认 SIGINT/SIGTERM，第一次配置的 afterClose 优先。`await using app` 走 app.close，`await using server` 走 server.dispose，不应当成同一个关闭入口。正常排空预算默认 10 秒，包括 drainDelay；先让新请求得 503，再 stop(false)，等待普通请求、关闭 SSE/WS、等 stop 和 WS 清理；超时再强停（另有 100 ms 竞速），不是所有清理的硬时钟上限。T20 实测在图中 Listening 到 Running 之间已经可以收到请求。

### 3.6 错误传播

```mermaid
flowchart TD
  D[定义 / DI / 编译 / bind] --> X[创建或启动 Promise 拒绝 / 清理或调用者 close]
  V[输入校验错误] -->|特化且无自定义过滤器| V4[直接构造 400]
  V -->|一般路径| F[mapError / ErrorFilter]
  H[Handler 同步抛出 / 异步拒绝 / 序列化失败] --> F
  M[Middleware 拒绝] --> C{外层捕获?}
  C -->|否| F
  C -->|是| R[Response]
  A[超时] --> T[abort / 504 HttpError]
  T --> F
  F -->|Response| R
  F -->|HttpError| E[状态 / 可见消息 / details / headers]
  F -->|未知异常| L[记录 / 通用 500]
  F -->|过滤器抛出或返回非法值| L
  E --> R
  L --> R
  V4 --> R
  R --> B[回卷或安全提交 Cookie / 结算]
  P[客户端断开] --> Q[signal / onAbort / 协作取消]
  S[已提交后的流异常] --> U[流关闭或传输错误 / 不再改 HTTP 状态]
```

`server/route-compiler.ts:102–120,218–336`、`validation/route-validator.ts:286–313,357–389`、`validation/response-serializer.ts:516–524,549–560`、`server/settlement.ts:238–310,416–476,584–613`、`errors/filter.ts:30–67`。路由未匹配无全局链且无自定义过滤器直接 404；配置其一则由全局链终点映射 404；排空拒绝直接 503。自定义过滤器必须是已注册 class Provider（`server/compiler.ts:108–137`）；T19 异步再抛得到通用 500。Handler 已转换出的错误响应不会仅因回卷再过滤；中间件自身随后抛错是另一次失败。`HttpError` 保留 cause，非 HttpError 默认只记录原错，不把堆栈发给客户端。超时可在工作结束前返回，不能中断同步 CPU 工作，也仍依赖自定义异步过滤器完成。断开不是一个可保证送达的 HTTP 错误码。

普通请求 scope 释放失败记录日志但尽量保留响应。`SseStream.from` 对迭代错误执行 stopIt 并关闭，未传出原错（`sse/stream.ts:126–181`）；已经提交的响应不应改写成 JSON 500，建议提供可选日志而不是再加一条全局异常链。WS 升级异常另在 `ws/upgrade.ts:34–84` 处理。应用启动错误不进请求过滤器；Factory 清理中的次生错误有 `.catch(() => undefined)`（`application.ts:349,422,433,449`），诊断时应保留主错误并附带清理信息。

## 4. 抽象边界与演进成本

### 4.1 Application 和配置

`HttpApplication` 是薄门面，不是上帝对象。它不解析请求、不匹配路由、不拥有 DI 实例化算法。复杂度集中在 **Server 和 Core 各有状态机、门面又缓存 Promise**。`application.ts:156–175,302–358` 中的三个 Promise 解决了很多并发重复调用，但缓存成功值不能替代实时 Server 状态。Logger 样式和 Banner 是展示逻辑（`application.ts:77–145`、`server/http-server.ts:556–575`），可以等有第二个消费者再移，不是阻塞项。

Core config 经 Factory 其余参数传入 `createApp`，应用配置不会自动逐项混入 HTTP；`forRootAsync` 通过 inject 显式映射。端口为 `listen(port) > Factory.port > server.port`，banner/logRoutes 可由 Factory 覆盖，输入键和范围由 `module.ts:22–37`、`server/options.ts:24–105` 检查。路由 timeout > Controller（可继承）> 全局 > 0，声明的 SSE 关闭普通请求计时；响应策略优先路由再全局。部分值在构造时解析，部分保留 options 引用至编译、监听甚至排空判定（`server/dispatch.ts:1253–1266`）。按只读输入管理，不承诺热改配置。同一 options 中显式复用的 Store 或对象中间件仍是调用者共享的对象。

### 4.2 Router、Controller、Handler

路由分组来自模块、应用 prefix、Controller prefix、方法 path；派生类覆盖按方法名屏蔽基类，类元数据先合并再由方法覆盖（`routing/discovery.ts:88–160,187`）。按 **method + structuralPath** 拒绝重复及仅参数名不同的定义，Gateway 单独查冲突。分组不是动态嵌套路由器。JS 路径优先静态、再参数、通配与尾匹配，支持 `:id`、中段 `*` 与尾部捕获（`routing/matcher.ts:101–144,198–265,309–332`，`test/upgrade-p0-p2.test.ts:823–882,1317`）。精确表、压缩 Trie、上次静态命中缓存和原生表已存在；Trie 到首次 fallback 才编译。没有必要再加第二级路由缓存。注册和执行分离，编译后没有公开的热增删路由 API，`use()` 在编译中也会被拒绝。

类装饰器与 `defineController` 最终同走发现逻辑。依赖注入的函数式版本执行两次 setup；声明应为纯且确定性的，依赖用于 Handler 内而非决定路由形状（D01）。普通 Handler 可零参或只接一个类型化输入；同步值、Promise、原生 Response、SSE 可共存。`ctx` 访问 DI、会话时与框架耦合增加，纯业务函数可独立测试，绑定逻辑用 `app.inject`；传输、背压、断连仍要 TCP。避免新增 Request/Response 基类。

### 4.3 Context、请求体与响应

- `context/request-context.ts:107–160,292–376,391–465`：模板共享路由、ModuleRef、代理策略、Server 引用和 SessionManager；每个需要上下文的请求新建 Context，而非重复利用用户持有的 Context。params 可直接读 BunRequest，query、state、cookies、session 和 scope 惰性分配。验证输入按需通过 `context/handler-input.ts:52` 起的视图包装；原始 Request 与转换值并存有语义必要性。用户身份应放 StateKey，不写单例 Controller 字段。`_closed` 与 scope 禁止销毁后再解析，不代表用户保留的整个对象被强制清空。
- `validation/input-parsers.ts:208–286`：文本、JSON、表单有相应物化成本，multipart 限额检查在 formData 解析之后，不能代替传输层 `maxRequestBodySize`。大文件应走原始流或外部上传适配器，不能由“支持 multipart”推断恒定内存。`routing/response.ts:66–103,123–161` 预制 headers，字符串 text，其他普通值 JSON，空值默认 204、无体状态不写 body；POST 默认 201，其余通常 200（`errors/status.ts:140–141`）。HTML、文件、普通流用 helper 或原生 Response。Response 直返不再次套用路由序列化、status 和响应 schema，Cookie/Session 仍可能在结算时提交；不能把响应 schema 当作所有返回形式的统一变换。
- `context/request-context.ts:492–599`：请求信号按需桥接、监听器释放、scope.dispose。普通 Response 返回与 body 传完是两件事；原生流生产者需自行处理 cancel 和资源归属，不能假设请求 scope 持续至最后一字节。托管 SSE 通过 `sse/runtime.ts:20–54` 延迟处置，原始 Response 不进入该 Map。`sse/stream.ts:104,169–181,268–296` 有背压等待、心跳桶和关闭逻辑。WS 另有连接上下文和待清理集合，非普通 HTTP 中间件链的延长。

### 4.4 并发与模块依赖

`RequestTracker` 把“在途计数”和“需要主动取消的上下文”分开：`server/tracker.ts:102–167,182–198,334–353`。访问 scope、signal 或 onAbort 才可能加入活动列表。`activeRequests=0` 不是所有流、回调、后台任务都结束的证明。超时先响应再等实际工作结束，T17 和 `test/group-b-regressions.test.ts:55` 一致。未配合取消的工作可能继续占用资源；将 signal 传到下游，不能用提前销毁正在使用的 scope 替代取消。

Bun.Transpiler.scanImports 对 `src` 下 **66** 个 TS 文件扫描，只保留相对静态 `import-statement`，排除类型、动态导入与外部包，按双向可达分组，得到一个多文件强连通分量（D10）。这不是全仓无环证明。公共入口未导出 Tracker、Dispatcher 或槽位；暴露 HttpServer 方便监测，但使 `dispose/drain/close` 语义和业务直接耦合。`server/types.ts:227–232` 的 Symbol.for 协议和 `@sunxjs/core/internal` 属于跨包隐式契约，应测版本一致性，不必为每个包造接口。

`routing/matcher.ts:303–332` 的模块级 lastMatchedParams 与 scratch 在 `server/http-server.ts:269–281` 同步读写，中间没有 await，未观察到串值；不要跨异步边界读取。`context/handler-input.ts:12–50` 的扩展名称注册在两个共享原型且不可配置；`validation/schema.ts:150–165,204` 的 vendor converter 是模块级 Map，可注销但不会自动还原前任。**扩展名共享不等于用户数据共享**。建议同一模块实例内统一启动注册、优先 StateKey；有多租户异构需求再考虑应用级覆盖。

## 5. 架构问题清单

P0 为已确认的普遍阻断，本次未定 P0；P1 为正式稳定版前的正确性与生产契约；P2 为条件性边界；P3 为维护成本。成本小=单处状态守卫或局部改动，中=跨阶段协调和回归矩阵。每条均列出最短复现与变更影响。

|编号 / 性质|源码位置与真实执行流程|最小复现、现象和影响|最小方案与验收|成本 / Breaking Change|
|---|---|---|---|---|
|D01 P1 · 定义一致性|`routing/define-controller.ts:128–147,248–253,280–291,400–407`：代理依赖预演记录元数据，真实依赖第二次仅存函数并比较数量，按索引取用|T23，`probes.mjs:559–566`，`feature.enabled` 决定注册 `/one` 或 `/two`，真实值 false；表为 `/one`，请求返回 `200 two`，`/two` 为 404。仅影响不确定的注入式 setup，可能错配 Handler、元数据和文档|比较每项 method、规范化 path、SSE、显式 name 与顺序，漂移即报两个签名；声明纯函数约束，另测等长换序|小至中；不改 API，原先静默接受的错误定义将启动失败|
|D02 P1 · 回收所有权|`server/http-server.ts:371–378,394–417,602–607` → `session/manager.ts:353–357`。超时 teardown 后 Core 销毁再次 teardown；allSettled 不检查结果，同步抛错发生在组装数组时|T16，提供带计数的 SessionStore；正常 1、超时 2；异步 reject 仍关闭成功，同步 throw 是 AggregateError。外部资源可能重复关闭或关闭失败不被调用者察觉|Store 处置缓存一次结果；对清理调用包裹同步异常，finally 复位状态，检查 settled 结果并记录或聚合；保留主超时错误。不要整体跳过第二阶段 WS 待清理工作|中；去重无，新增 close 拒绝是行为变更|
|D03 P1 · 双状态机|`application.ts:240–242,302–321,335–357`，`server/http-server.ts:380–391,609–611`。仅 drain 停传输，Core 仍 running，listen 命中旧 Promise|T06b：`listen(0) → await drain() → await listen()` 为 ok，但 server.stopped，url/port 已清。影响部署控制与探针状态判断|缓存只在启动中或仍 listening 时返回；draining/stopped 明确拒绝；验收排空中、排空后、并发启动和关闭后四种组合|小；假成功变拒绝，不增加重启能力|
|D04 P1 · 在途所有权|`server/http-server.ts:219–240,371–413`，`context/request-context.ts:589–599`。仅 inject 时 Server idle，drain 直接返回，dispose 清 tracker 和 scope|T21：Handler 解析 scoped provider 后阻塞；close 在放行前已成功，dispose 标志为真，Handler 恢复读到已释放。影响无端口集成、测试与嵌入式 fetch，不是普通 TCP 排空失败|无端口也先禁止新请求，有在途时复用带期限的等待和 abort；最后才释放 scope。验收 close 不得早于正常任务；逾期明确上报|中；close 可能等待或拒绝，时序改变|
|D05 P1 · 错误输出契约|`errors/http-error.ts:23–37,85` → `errors/filter.ts:32–56`。expose 控制 message，details 独立拼装；原始 HttpError 默认 expose=true|T02 `/hidden`：InternalServerError 带示例 details，响应隐藏消息但仍带 `note:example`。影响把 details 当内部诊断的调用者；未观察默认堆栈外发|正式版前明确公开字段白名单；建议隐藏错误默认省略 details，保留公开 4xx 校验 issues，内部诊断放 cause；对允许公开的 code、headers 单独约定|小；依赖隐藏错误 details 的消费者需迁移|
|D06 P2 · 就绪语义|`server/http-server.ts:342–360,483–524`，`packages/http/README.md:423`。监听发生于一个 Ready Hook 内，而非所有 Ready 完成后|T20：HTTP 在前，后续 Ready 阻塞，app.starting、server.listening，TCP 已读到未就绪标志。符合“所有 Bootstrap 完成”而非“所有 Ready 完成”|硬依赖放 Bootstrap；文档标明区别。若承诺全局就绪才接流量，用既有 Core ready 信号做准入；测后续 Ready 失败回滚|文档小、门禁中；新增门禁改变早期响应|
|D07 P2 · 信号资源|`application.ts:248–267,360–384`。首次 close 移除信号，之后可重新绑定但 close 返回旧 Promise|T18：close → enableShutdownHooks(['SIGTERM']) → close，进程监听数净增 1。只在错误调用顺序或关闭竞争下保留应用引用|closing 或已终止时拒绝注册或明确 no-op；测试运行中幂等和关闭后净增 0|小；拒绝方式有行为变化|
|D08 P2 · 流诊断|`sse/stream.ts:126–181` → `sse/runtime.ts:27–34`。迭代失败 catch 后关闭，错误原因未传递|静态推演：异步生成器 yield 一次后抛出；调用方难区分 EOF 和生产者失败。影响长连接运维，不是应当补写 500|区分正常 cancel 和 producer error，给托管流接可选日志/回调，验收错误记录一次、正常断开无噪音|小至中；兼容|
|D09 P2 · 多路径维护|`server/dispatch.ts:48–148,218–299,640–998,1024–1173`、`middleware/compose.ts:51–137`、`server/tracker.ts:129–167`。原生融合和通用链分别维护 index、计数、关闭与槽位|静态成本：给异步结束增加一个动作需检查多处直接计数和 fastClose。T02/03 本轮结果一致，未据此宣称运行错误|先补原生 / fallback / inject × 同异步 × 超时 × scope 的等价断言，再视性能数据提取冷路径。保留有收益的特化|中；仅测试与内部调整，无|
|D10 P3 · 反向依赖|`module.ts:15,22–37` → `server/index.ts:2` → `server/http-server.ts:24` → `server/options.ts:4` → module|静态扫描见 §4.4；仅为复用键校验形成运行时环，本次未观察初始化错误|把 assertOptionKeys 移至不依赖 Server 的选项工具，类型保持 type-only，重新扫描及导入测试|小；内部路径改变，公共入口无|

## 6. 对抗场景记录

除注明的长期外推，以下均为本机运行。T02、03 中还区分了未匹配全局链与命中路由；`/mw`、`/short`、`/twice` 是未匹配路径，不将它们冒充原生融合路由的测试。

|编号 / 方法|预期|实际|架构问题、影响与建议|
|---|---|---|---|
|01 模块 B 依赖 A，B 的 onModuleInit 中途抛错|创建失败，已登记资源反向回收|LifecycleError；init → fail → dispose-b → dispose|本例通过；工厂返回前自行取得的句柄仍须自行补偿|
|02 middleware 抛错、短路、两次 next；另测 Handler 同步 throw 和异步 reject|错误被收口，finally 必达，短路不进入终点|两入口异常均 500；短路 202；双 next 得 500；Handler 错误外层看到 500，MW 错误外层仅 finally|主体通过，错误字段另见 D05；外层统计不要只写在 await next 之后|
|03 全局两次和类级一次复用同一函数，方法再挂 R|声明顺序可解释、倒序退出|两入口 G G G R H，反向 R G G G，各一次|显式重复确实重复执行；非幂等副作用需来源诊断，不自动删除|
|04 双 app 同路由不同返回标识，并行 listen(0)|端口不同、无交叉|端口断言通过，所有名称和参数一致，两边 tracker 均 0|样本通过；不等于外部共享对象隔离|
|05 第二实例绑定第一个实例的回环端口|启动拒绝，明确是否可复用|Ready LifecycleError，app/server stopped；重试为 ApplicationStateError|通过；失败后重建实例，不假定可热重启|
|06 闸门挂起 TCP，drainDelay 100 ms，排空中发新请求|拒新、旧请求完成、停止状态真实|draining 时 1 在途、新请求 503；原请求 done，最终 0；之后 listen 竟成功|排空本身通过，后续入口 D03|
|07 SSE 读取首帧后取消客户端和 reader|stream 关闭一次且请求收到 abort|200，首块 17 字节，两个闸门完成，close=1|通过；不外推到普通 Response 流|
|08 B imports A 并注入导出服务，根再引用同一 A|只初始化一次，依赖先就绪|A、B 各初始化一次，依赖存在|本例通过；不要把相同引用去重推论为任意参数模块都去重|
|09 两个异步初始化的 Provider 记录钩子|启动按依赖，退出反向|iA iB bA bB rA rB sB sA dB dA|通过；需要顺序时声明依赖，不靠文件名|
|10 GET `/u/:id` 与 `/u/:name`，重复 bootstrap|编译拒绝且不残留半张表|两次 HttpDefinitionError 均标出冲突，routes.length=0|通过；发布前显式 bootstrap 比首次请求才发现更好|
|11 同一实例并发两次 listen(0)，关闭两次，再启动|同一 Server、关闭幂等、最终拒绝|T06a 同一 Server；T11 相同关闭 Promise，关闭后拒绝|通过；与仅 drain 的 D03 区别处理|
|12 工厂 x 注入 y，y 注入 x|初始化诊断而非互等|CircularDependencyError|通过；非运行时 ESM 环，后者见 D10|
|13 TCP 普通请求进入 Handler 后客户端 abort|服务端 onAbort 到达|客户端 AbortError，服务端闸门完成，计数回落|通过；传递取消而非假设工作被强杀|
|14 同一 MW 实例，8 批 × 128，TCP / inject 各半，跨 await 核验 id|均为本请求值，最终清零|1,024 次调用，峰值 128，0 错配，active=0|样本通过；实例字段只放共享依赖或并发安全统计|
|15 循环创建、监听、100 inject + 1 TCP、关闭、GC，另持续负载|监听数恢复、无遗留在途|短测 30 轮，逐轮 SIGTERM 恢复到 0、在途为 0；长测口径见下|短测通过；小时/天级泄漏不能由有限样本排除|
|16 Store 注入正常、异步拒绝、同步抛错、60 ms 超时|恰好一次且失败可观察|分别为 ok/1、ok/1、AggregateError/1、AggregateError/2|D02；资源所有权和错误聚合|
|17 访问 scope 后阻塞超过 25 ms，再主动放行|先 504 后释放|504 时 1 在途，放行后 0|按设计；没有协作取消可能长期占用|
|18 关闭后重绑 SIGTERM|终态不能新增持有|再 close 后监听器净增 1|D07；终态守卫|
|19 自定义 ErrorFilter 异步抛出|不递归，不输出原错|500，标准 Internal Server Error|通过；保留过滤器日志|
|20 让 HTTP 之后的 Ready 等待闸门|确认可接流量时点|starting / listening，收到字符串 false|D06；Bootstrap 承担必要准备|
|21 未 listen 的 inject 持有资源并阻塞，调用 close|先结束或有界取消|close 已完成、资源已销毁，Handler 放行后读到 true|D04；嵌入式请求也需排空|
|22 持有 scoped 资源的 SSE，close 时阻塞其 dispose|不能误判异步清理已经完成|观察窗 100 ms 内 close 未完成，放行后完成|未复现提前返回；仅说明本组合，不能证明等待由哪一层保证|
|23 依赖决定等数量的不同路由|漂移拒绝或一致绑定|表 `/one`，返回 two，`/two` 404|D01；比对声明签名|

**T15 加长样本**：另跑 100 次完整启停（10,000 inject + 100 TCP），监听器和 activeRequests 逐轮复位。第 10 → 100 轮强制 GC 后 heapUsed 3,639,343 → 4,466,395 B、RSS 55,750,656 → 59,113,472 B，启停样本有增长，不能直接归因。T15b 同一进程再持续 120.063 s，16 个一批、批间 50 ms，计时路由访问 scope 和 signal，共 **34,752 次真实 TCP**，逐个校验 id；每批结束时在途最大 0，最终 0。约每 15 s 强制 GC，首末 heapUsed 4,681,789 → 2,024,765 B，RSS 59,080,704 → 52,117,504 B。未观察单实例样本持续增长；不同负载不可相互抵消。强制 GC、短窗口、T18 故意保留的一个信号监听器以及未统计 OS 句柄限制结论；小时/天级只做设计推演。加长运行时 T20–23 尚未加入，之后单独复跑了完整短测。

## 7. 扩展体系与资源管理

**Plugin 是组合方式，不是一个独立的 `app.plugin()` 注册表。** 配置型模块提供 services、Controller、Gateway、Middleware 和带生命周期方法的 Provider；模块 imports/exports 决定可见性，inject 表示实际依赖，`app.use` 是编译前的简单补充。T01 只证明已经登记的实例会逆序 dispose，不证明构造函数、工厂返回前和进程级副作用的事务性。T08 证明同一模块引用不会重复初始化，不能推导按插件名、版本或所有参数值去重。无运行时卸载不是缺陷；固定快照下重建 app 更简单。

**Core 源码对照**（相对 `packages/core/src`）：`module/compiler.ts:141–190,234–289,435–605` 按定义身份构图并校验依赖；`module/registry.ts:28–38` 提供类枚举；`container/injector/resolver.ts:60–145,330–356` 复用创建中的 Promise，解析失败清槽。这种“解析可重试”不等于失败的整个 app 可重启。`application.ts:250–384,386–463` 区分 init、start、stop、close；普通阶段错误聚合后尽量继续，外层超时可能截断后续阶段，不能将 closeTimeout 当作一定完成释放的保证。`container/injector/index.ts:371–433`、`container/injector/lifecycle.ts:31–58` 逆序清理；D02 是 HTTP 内部二次触达 Store，不是 Core 对同一 Provider 调了两次销毁。对照 `packages/core/test/{lifecycle,shutdown-timeout}.test.ts`，本次未单独执行 Core 测试包。

**Hook 负责资源阶段，Middleware 负责一次请求，事件总线用于通知。** 多个 Provider 可实现同一 Hook，T09 验证真实依赖链的异步顺序；不要把不相关模块的偶然遍历顺序当优先级。`onApplicationBootstrap` 完成硬依赖，`onApplicationReady` 可启动监听，`onApplicationShutdown` 停止接单，dispose 最终回收。`onAfterClose` 是单回调、只运行一次，不是可任意追加的 Hook 数组；主错误存在时后续异常记录日志（`application.ts:280–297,360–367`）。WS OnUpgrade/Open/Message/Close 是协议事件，`ws/discovery.ts:39–45` 限制同类重复；SSE onClose 是流级通知。无需为每个请求阶段复制一套 Hook。

|资源|所有者、关闭与剩余风险|
|---|---|
|HTTP / 排空|Server 持有 Bun 句柄，Core 调 shutdown 和 dispose。`shutdown.timeout` 与 `closeTimeout` 是不同预算；仅 drain 不是销毁（D03），无监听注入须测 D04。|
|请求 / 定时器 / 监听器|`server/tracker.ts:5–8,222–255,334–353`：小于 1 s 用单独定时器，否则 250 ms 粒度时间轮，不保证毫秒级截止。Context dispose 解订阅入站信号，App close 移除已登记的进程监听器。|
|Session / Redis|`session/manager.ts:153–166,315–357`：自定义 store 走 eager，finally 异步提交，惰性同步模式由 applyCookies 提交。`session/store.ts:21–27,97–143` 有可替换 Store 和内存回收。共享 Redis 客户端要明确唯一关闭者；并发更新策略属存储契约，本次未测真实 Redis。|
|DB / MQ / 文件句柄|不是 HttpServer 持有物。连接池或消费者应由 Provider 在 init/bootstrap 建立，在 shutdown 停止新工作，dispose 回收；工厂返回前失败由工厂补偿。单请求文件句柄归 scope 或流生产者；跨越响应提交时不能依赖普通请求 scope。这里为设计推演，未连接外部服务。|
|WS|`ws/runtime.ts:11–16,48–107` 跟踪 socket 与 pending cleanup；`ws/upgrade.ts:78–84` 异步升级后复查排空。已有 `test/streams.test.ts:228–315,386–434` 通过；未做高连接数长测。|
|SSE / 普通流|托管 SSE 有连接 Map、取消和延迟 scope；T07、T22。裸 Response 不保证同等待遇。生产者断开后是否结束仍取决于迭代器或外部 I/O，见 D08。|
|后台任务|未 await 的用户任务不因 Handler 返回而自动归入 Tracker。用应用生命周期信号停止生产，在 Provider 内保留并等待任务；不要捕获已关闭的 Context。|

### 已有外围接入证据（静态核实）

- `packages/open-api/src/module.ts:137–162`、`src/controller.ts:21–57`：动态模块接入路由描述并注册文档端点；这不是运行期响应验证器。
- `packages/observability/src/http.ts:1–3,93–97`、`COMPATIBILITY.md:30–56`：使用 HttpMiddleware 包装 next、采集指标及 Span；不是内置完整 OTel SDK 与导出器。
- `packages/auth/src/http/middleware.ts:48–169`、`src/http/decorators.ts:22–40`：通过状态、元数据及中间件做身份和策略检查，并对挂载关系作定义校验。
- `middlewares/cors/index.ts:61–161`、`rate-limit/index.ts:74–152`、`body-limit/index.ts:34–67`、`health/index.ts:62–112`、`timing/index.ts:72–150`：各自依赖中间件契约；HTTP 不需反向 import 这些实现。

### 16 项未来能力

以下判断关注是否需要改 HTTP 核心，不将“仓库有此包”当作生产验证。外部包按仓库根路径定位；公共接入点见 `packages/http/index.ts:28–105,138–180`、`types.ts:22–35,70–79`。

|功能|判断|复用位置与边界|
|---|---|---|
|OpenAPI|自然|bootstrap 后读取 `server.routes`、jsonSchemaMissing、response、metadata；`validation/schema.ts:174–235` 提取输入。缺少转换器的 schema 要显式报告。|
|Authentication|自然|全局/局部 MW 解析凭据，身份放 StateKey；WS 升级需独立校验。|
|Authorization|自然|类型化路由 metadata + 身份，由 MW 在 next 前决定；不依赖 Handler 内反射。|
|Rate Limit|自然|独立 MW、共享存储 Provider；跨实例配额一致性由 Store 保证。|
|Compression|有条件|在回卷时处理 Response，按内容类型选择，不能为压缩强制缓存全部 SSE/文件流。|
|CORS|自然|全局链覆盖未匹配 OPTIONS，短路返回；直接排空 503 等不经过常规链。|
|WebSocket|已有专用路径|Gateway、升级决策、消息回调、连接 scope 和 shutdown 已有；不应强塞入普通 Handler。|
|SSE|已有专用路径|SseStream/AsyncIterable、背压和断开可用；补生产者异常观测。|
|File Upload|有条件|普通 multipart 解析已有；大文件流应独立适配传输、限额、临时文件清理。|
|Static Files|自然|MW 短路 + Bun.file/Response，缓存与 Range 策略留外部。|
|Metrics|自然但要定义终点|最外层 MW 可测应用响应时间；不是最后一个字节、WS 时长或所有排空拒绝。|
|OpenTelemetry|有条件|外层 MW、异步上下文、传播头；跨队列、脱离请求的 Promise 和流端点要由对应桥接负责。|
|Session|已有|支持 Store 替换与 Cookie；提交阶段和销毁错误需 D02。|
|Cache|自然|MW 读取路由元数据和请求，命中短路；流、用户相关响应及失效策略留适配层。|
|Graceful Shutdown|已有但不完整|常规 TCP 排空通过，修正 D02–D04；将异步清理纳入期限和观测。|
|HTTP/2|传输边界有条件|`server/http-server.ts:483–524` 直接组装 Bun.serve，`server/options.ts:41–52` 无独立协议开关；可在前置网关终止，原生支持取决于运行时/适配边界，不能靠 MW 实现。|

## 8. 决策与发布建议

**必须修复**：D01 路由绑定一致性、D02 回收去重与失败上报、D03 传输终态、D04 仅 inject 的在途保护、D05 隐藏字段契约。每条对应上面的最小反例，先把观察转成明确期望的回归断言，再改实现。

**建议改进**：D06 明确 Bootstrap / Ready 的界线，D07 终态拒绝新增信号，D08 为 SSE 留故障记录，D09 扩大跨路径一致性测试。给出编译后只读诊断：路由来源、中间件层次、响应策略、超时和原生表选择；不要让第三方依赖可变运行时记录。

**长期规划**：有真实第二传输需求再提取 bind / stop / upgrade 边界；先定义响应对象完成、流结束和资源清理三个观测点。将 D10 随选项代码维护处理。用固定生产版本和独立进程做数小时 soak、并发断连、WS/SSE 长连接、外部 Store 延迟/失败及内存保留分析。

**不建议**：再造 PluginManager、运行时热卸载和全局优先级 DSL；给所有 Handler 套异步管线；为追求目录对称拆分文件；强制去重显式中间件；没有性能证据就删除 Bun 专用快路或给 Context 做用户可见对象池。

### 最终十问

1. **核心合理吗？** 合理，组合根与运行时分开、启动编译复用，适合继续演进。
2. **过度设计吗？** 局部有。多条热路径分别维护槽和计数增加成本，不能仅凭代码体量断定优化无效。
3. **设计不足在哪？** 预演与实例化一致性、传输和应用终态协调、异步资源所有权。
4. **重做核心抽象吗？** 不需要，优先修正边界和验收条件。
5. **扩展体系合理吗？** 合理。模块做组合，Hook 做阶段，MW 做请求；无需独立运行时插件容器。
6. **生命周期生产级吗？** 普通 TCP 有基础，异常关闭与非监听入口尚不能统一承诺。
7. **OpenAPI、WS、SSE、Tracing 难吗？** 前三者有实际数据结构或运行路径；Tracing 的难点是跨异步和长连接时的结束语义。
8. **发布前解决什么？** D01–D05。若服务依赖 Ready 才可服务，D06 同样是该服务上线条件。
9. **可以延后什么？** 诊断展示、内部去环、协议适配和更一般的扩展注册隔离，按实际消费者需求做。
10. **负责人优先五件事**：①校验函数式路由签名；②收敛 Store 销毁与错误聚合；③明确 drain 后 listen 拒绝；④让无端口关闭尊重在途任务；⑤确定错误输出字段并把这五组反例锁入发布回归。
