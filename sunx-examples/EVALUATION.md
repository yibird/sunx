# Sunx `0.0.5` 真实使用者综合评估报告

> **评估方式**：在仓库根 `workspaces` 之外建立 [`sunx-examples/`](./README.md)，包含 **40 个完全独立的 `package.json` 项目**，全部直接从 npm 安装已发布的 `@sunxjs/*@^0.0.5`（零 `file:`、零 `overrides`）。本文以一名初次独立接入 Sunx 全家桶的真实开发者视角记录完整体验、实测数据、具体缺陷与后续路线图。
>
> **评估环境**：Windows (`win32/x64`) · Bun `1.5.0`（Rust 重写内核）· 2026-12-28 · 注：本机未安装 `oha`，HTTP 吞吐基准基于独立服务子进程 + `fetch()` Keep-Alive（`c=32`），仅作本机参考，Linux + `oha` 生产基准仍需 CI 补齐。

---

## 一、总览评分卡

| 评估维度 | 评分 | 一句话结论 |
| --- | :---: | --- |
| **1. 开发体验（DX）** | **3.5 / 5** | 中间件开箱极顺（首轮 15/16 一次通过），但跨包 API 命名/参数风格/默认 `global` 行为碎片化严重，首轮直写命中率仅 20/40。 |
| **2. 类型安全** | **4.4 / 5** | 严格模式（`strict` + `noUncheckedIndexedAccess`）非常扎实，装饰器/函数式双风格推导与 RPC/HTTP 端到端契约体验一流；个别报错信息（如 `#private` 冲突）偏晦涩。 |
| **3. 架构设计合理性** | **4.1 / 5** | 零反射 DI、TC39 Stage 3 装饰器、零硬依赖鸭子类型桥接与 Fail-Closed 校验设计先进；主要短板是 `@sunxjs/observability` 根入口泄漏可选 peer 依赖，以及 40 包粒度带来的学习与维护成本。 |
| **4. 性能与内存占用** | **4.6 / 5** | 核心模块极轻（`cache` 13.6 ms / 19.77 MiB，`sql` 16.5 ms / 26.99 MiB，最小 HTTP 29.1 ms / 29.80 MiB）；默认全量 HTTP + TypeBox 在 Windows `fetch()` 下仍稳跑 31k–45k req/s；主要包袱在 Prisma 8 RC 与 TypeORM 上游自身。 |
| **5. 功能特性与方案集成** | **4.2 / 5** | 40 个包覆盖后端全栈 + MCP/DevTools/OpenAPI，且可独立安装无幽灵依赖冲突（除 `observability`）；缺少端到端“全家桶生产模板”、数据库迁移工作流与统一配置/可观测编排门面。 |

**综合得分：4.16 / 5**（处于“**内核与工程品质远超 0.0.x 平均水准，但跨包 API 契约收敛与发布包边界审计仍需打磨**”的阶段）。

---

## 二、验证漏斗：从“直觉首写”到“40/40 全绿”

| 轮次 | `install` | `typecheck` (`bun check`) | `test` | 全部通过 | 耗时 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Run 1（直觉首写）** | **40 / 40** | 22 / 40 | 21 / 40 | **20 / 40** | 2m 53s（含冷安装） |
| **Run 2（对照 `.d.ts` 修复 + `observability` 规避）** | **40 / 40** | **40 / 40** | **40 / 40** | **40 / 40** | 20s（热缓存） |

关键观察：
- **发布包健康度非常高**：40/40 个 `@sunxjs/*@0.0.5` 包在独立项目里均一次性从 npm 安装成功，没有版本错配、workspace 协议泄漏或 `exports` 路径缺失。
- **15 / 16 个 HTTP 中间件一次通过**：只有 `http-webhook` 的测试助手 `signWebhookPayload` 因为字段名猜成 `body`（实际为 `payload`）失败。
- **首轮 20 个失败中，1 个是真实发布包 Bug（`@sunxjs/observability`），其余 19 个均暴露出“跨包约定不统一 / 直觉可猜性不足”**。

---

## 三、分维度详细评估

### 1. 开发体验（DX）

**亮点**
- **错误提示普遍高质量、Fail-Closed 及时**：
  - `@sunxjs/core` 的 `ProviderNotFoundError` / `ProviderNotExportedError` 会打印清晰解析路径与所属模块名（如 `TaxService exists in imported module "OrdersModule"`）。
  - `@sunxjs/idempotency` 在编译期直接拦截漏挂中间件：`POST /payments/charge uses @Idempotent but is missing IdempotencyMiddleware.`
  - `@sunxjs/sql`、`@sunxjs/storage`、`@sunxjs/resilience`、`@sunxjs/http` 的配置错误都在启动前抛出具名异常（`SqlConfigurationError`、`StorageConfigurationError`、`ResilienceConfigurationError`、`HttpDefinitionError`）。
- **工具链响应极快**：独立项目 `bun check` 多数只需 `150–250 ms`（仅 Drizzle/Prisma/TypeORM 约 `0.8–1.1s`），单测普遍 `170–330 ms`。
- **HTTP 中间件风格一致、极易上手**：`cors`、`helmet`、`csrf`、`rate-limit`、`body-limit`、`etag`、`health`、`timing`、`static`、`msgpack`、`compress`、`ip-filter`、`proxy`、`cache`、`basic-auth` 全部零摩擦通过。

**痛点**
- **跨包 API 形状缺乏统一契约**（直接导致 19 个首写误用）：
  - `define*` 有的是函数（`defineAuth()`、`defineModule()`、`defineController()`、`defineRpcRouter()`），有的是链式对象（`defineProcedure.input(...)`）。
  - 模块 `forRoot()` 传参形式不统一：`AuthModule.forRoot({ auth, ... })`（单对象）、`LoggerModule.forRoot(logger, { global })`（实例优先 + 第二参）、`ObservabilityModule.forRoot(telemetry, { autoInstrument })`（适配器优先 + 第二参）、`HttpAuthModule.forRealm(auth, opts)`（定义 + 选项）。
  - 同义字段名碎片化：默认磁盘叫 `default`（不是 `defaultDisk`）、熔断冷却叫 `openDuration`（不是 `resetTimeout`）、RPC 挂载叫 `prefix`（不是 `path`，对比 `GraphQLModule` / `DevToolsModule` 用 `path`）、Cache L1 TTL 叫 `defaultTtl`（不是 `ttl`）、Email 邮件记录叫 `outbox`（不是 `sent`）、Webhook 签名输入叫 `payload`（不是 `body`）、测试时钟推进叫 `advance()`（不是 `advanceBy()`）、env 源对象叫 `source`（不是 `env`）。
  - 多参数位置签名 vs 对象参数混用：`mailer.sendTemplate(name, data, message)`、`queue.enqueue(name, data)`、`httpLogging(logger, opts)`。
- **冷安装体感差异大**：40 个项目总冷安装耗时 `145.9s`，中位数 `2.68s`。纯 Sunx 包极快（`sql` `1.08s`、`rate-limit` `2.12s`），但 `auth` (`7.00s`)、`transform` (`6.69s`) 略慢，`typeorm` (`11.51s`) 和 `prisma` (`20.82s`) 受生态大包拖累明显。

### 2. 类型安全

**亮点**
- 全 40 个项目在 `strict: true` + `noUncheckedIndexedAccess: true` + `noImplicitOverride: true` + `verbatimModuleSyntax: true` 下 **零 `@ts-ignore`、零 `any` 逃生舱** 通过 `bun check`。
- `defineAuth().withData<...>()` 配合 `createHttpAuth()` 将 realm / roles / permissions / devices / data 全链路贯穿到控制器装饰器与 `requireSession(ctx)`。
- `defineHttpContract` + `createHttpClient` 与 `defineRpcRouter` + `createRpcClient` 均可实现零代码生成的端到端强类型调用；`transformSource` 与 `--preload @sunxjs/transform/preload` 也能兼顾无注解构造函数注入与严格类型。
- `app.events.on(...)` 拒绝把 `received.push(e)` 返回的 `number` 隐式当作 `void`，细节严谨。
- `@sunxjs/storage` 的 `default?: NoInfer<Disks>` 防止未声明的磁盘名静默回退。

**痛点**
- **错误提示晦涩点**：向 `StorageModule.forRoot({ disks })` 误传 `LocalStorageDriver`（而不是 `{ driver }`）时，TypeScript 报出 `Property '#private' in type 'LocalStorageDriver' refers to a different member that cannot be accessed from within type 'Storage'`，初学者很难立刻意识到“应该包一层 `{ driver: ... }`”。
- **TS7023 推导边界**：在 `@Global() @Module({ providers: [{ provide: APP_SETTINGS, useFactory: () => ({ ... }) }] })` 中，缺少显式返回类型标注的 `useFactory` 触发 `TS7023: 'useFactory' implicitly has return type 'any'`。
- **单参数 `@Post(opts)` 要求 `path` 与 `as const`**：`createOrderOpts` 缺少 `path` 时会产生三条连环 TS 报错（TS1241 + TS1270 + TS2769），噪声偏多；且 `as const` 容易遗漏。
- **TC39 Stage 3 装饰器的反直觉约束**：`@sunxjs/graphql` 不能使用参数装饰器（`@Args("title") title: string` 会直接报 `TS1206`），必须改成方法级 `@Args("title", () => String)` 按顺序对齐参数——对从 NestJS 迁来的开发者需要醒目文档提示。
- **文档与行为易误解点**：`prismaCheck(repo.db)` 返回 `() => Promise<void>`（通过 resolve/reject 表达健康），与某些开发者直觉中的 `{ status: "ok" }` 不同。

### 3. 架构设计合理性

**亮点**
- **零反射依赖 + 标准 Stage 3 装饰器 + 函数式双轨**：不绑死 `reflect-metadata` 或 `experimentalDecorators`，既可写 NestJS 风格 `@Controller` / `@Resolver`，也可写函数式 `defineController` / `defineRpcRouter`，还能用 `@sunxjs/transform` 做构建期/preload 元数据注入。
- **容器与生命周期治理克制而清晰**：`createScope()` + `Disposable` 自动释放、`onModuleInit` / `onApplicationReady` / `onApplicationShutdown` 顺序明确、`app.graph()` 可观测依赖图。
- **零硬依赖鸭子类型桥接**：`RpcMiddleware`、`GraphQLMiddleware`、`IdempotencyMiddleware` 与 `ObservabilityModule` 的 `Symbol.for("sunx:telemetry:kind")` 自动挂载设计非常干净，避免了网状循环依赖。

**痛点**
- **【P0】`@sunxjs/observability@0.0.5` 根入口破坏可选 peer 契约**：
  - `packages/observability/package.json` 把 `@sunxjs/http`、`@sunxjs/schedule`、`@sunxjs/queue` 等 11 个包全部标为 `"optional": true` 的 `peerDependencies`。
  - 但 `dist/index.js` 在导出 `ObservabilityModule` 的同时，静态再导出了 `./src/http.js`、`./src/schedule.js`、`./src/queue/index.js`，而这三个文件顶层分别静态 `import` 了 `@sunxjs/http`、`@sunxjs/schedule`、`@sunxjs/queue`！
  - 由于 `exports` 里没有独立的 `./module` 子路径，任何独立用户只要 `import { ObservabilityModule } from "@sunxjs/observability"`，即使只用 HTTP + Prometheus，也会在启动期直接崩溃（`Cannot find module '@sunxjs/queue'`）。
- **`global` 默认值不统一**：
  - 默认 `global: true`：`drizzle`、`prisma`、`typeorm`、`observability`、`logger`、`devtools`
  - 默认 `global: false`：`auth`、`sql`、`storage`、`email`、`cache`、`idempotency`、`rpc`、`graphql`、`http`
  - 用户非常容易在 `auth` 这类基础模块上漏写 `global: true` 而遭遇 `ProviderNotFoundError`。
- **静默忽略未知选项的个别口子**：
  - 在 `core` 中误传 `loadEnvConfig({ env: ... })`（真实字段是 `source`）时，JS 运行期没有像 `sql`/`drizzle`/`storage` 那样报错，而是静默返回 `{}`，直到测试断言才暴露。
  - 在 `drizzle` 中若误将 `drizzleInMemory()` 实例传给 `{ client: db }`（真实字段是 `{ db }`），运行期落入 Postgres codec 并抛出晦涩的 `client.options.prepare` 异常。
- **40 包粒度带来的选型与版本心智负担**：对小型团队而言，光是选型“该装哪 8 个包、版本如何对齐、谁要 `autoMount` 谁要手工挂 `middleware`”就需要查多个 README。

### 4. 性能与内存占用

#### 4.1 独立项目冷启动、RSS 与磁盘占用（Windows `win32/x64`，Bun `1.5.0`，每项 3 次采样取中位数）

| 项目 | 冷启动 (ms) | 空闲 RSS (MiB) | JS Heap (MiB) | 冷安装 (ms) | `node_modules` (MiB / 文件数) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `cache` | **13.6** | **19.77** | 1.46 | 2,287 | 9.46 / 1,849 |
| `sql` | **16.5** | 26.99 | 1.90 | **1,082** | **9.29 / 1,809** |
| `core+preload` (`transform`, 无 zod) | **16.7** | 27.33 | 1.77 | 6,693 | 14.81 / 1,823 |
| `http`（最小，`session: false`） | **29.1** | 29.80 | 2.11 | — | — |
| `core`（含 `zod`） | 29.9 | 30.27 | 2.42 | 3,247 | 15.01 / 2,590 |
| `http`（最小 + `--preload`） | 31.2 | 30.14 | 1.61 | — | — |
| `devtools` | 33.3 | 26.02 | 2.17 | 3,271 | 10.33 / 2,068 |
| `drizzle`（内存 SQLite） | 33.3 | 32.07 | 2.83 | 4,751 | 14.18 / 3,921 |
| `auth` | 39.2 | 32.03 | 2.21 | 7,004 | 10.84 / 2,220 |
| `observability` | 42.1 | 31.92 | 2.77 | 2,460 | 11.41 / 2,406 |
| `logger` | 44.6 | 32.73 | 2.85 | 3,553 | 11.11 / 2,276 |
| `mcp` | 45.8 | 35.03 | 3.27 | 3,470 | 16.25 / 2,936 |
| `rpc` | 48.6 | 35.08 | 3.11 | 3,310 | 16.53 / 3,008 |
| `openapi` | 59.0 | 33.75 | 3.55 | 2,967 | 16.60 / 3,078 |
| `graphql` | 62.5 | 39.07 | 4.11 | 3,533 | 17.49 / 4,013 |
| `http`（完整 demo：默认 session + TypeBox + zod + WS + SSE） | 80.9 | 41.58 | 4.46 | 3,574 | 17.98 / 3,963 |
| `typeorm`（`better-sqlite3` / SQLite） | 159.0 | 42.75 | 5.62 | 11,512 | 32.01 / 5,507 |
| `prisma`（Prisma 8 RC + SQLite） | **520.7** | **126.03** | **20.77** | **20,822** | **63.21 / 4,836** |

数据解读：
1. **Sunx 本体几乎零开销**：`cache`、`sql`、`devtools`、`drizzle`、`auth`、`logger`、`observability`、`mcp`、`rpc` 全部落在 **13–49 ms / 20–35 MiB RSS** 区间，远低于传统 Node.js 全家桶框架。
2. **`@sunxjs/transform/preload` 开销极小**：在最小 HTTP 上仅增加 **+2.1 ms / +0.34 MiB**（JS Heap 反而从 2.11 MiB 降到 1.61 MiB）。
3. **重度依赖才是冷启动与体积主因**：完整 `http` demo 比最小 HTTP 多了 **+51.8 ms / +11.78 MiB**（主要是 `zod` + `@sinclair/typebox` + 默认 `session` + WS/SSE）；`prisma` 8 RC 冷启动是 `drizzle` 的 **15.6 倍**、RSS 是 **3.9 倍**、`node_modules` 是 **4.5 倍**；`typeorm` 冷启动是 `drizzle` 的 **4.8 倍**。

#### 4.2 `sunx-examples/http` Keep-Alive 吞吐与延迟（独立服务进程，`c=32`，Windows loopback + `fetch()`）

压测前服务端空闲 RSS：`41.49 MiB`（Heap `4.52 MiB`）。

| 端点 | 请求数 | 错误 | 吞吐 (req/s) | P50 (ms) | P95 (ms) | P99 (ms) | 压测后 RSS (MiB) | Heap (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /healthz`（`static: true`） | 4,000 | 0 | **45,757** | 0.581 | 1.098 | 1.326 | 41.64 | 4.54 |
| `GET /api/orders/o-1`（动态 JSON） | 4,000 | 0 | **45,082** | 0.619 | 1.115 | 1.677 | 47.73 | 6.19 |
| `POST /api/orders`（TypeBox 入参校验 + 响应裁剪） | 2,500 | 0 | **31,136** | 0.738 | 2.806 | 4.167 | 54.23 | 6.27 |

> **方法说明**：Windows 本机 JS `fetch()` 客户端本身有事件循环与回环开销，以上数字显著低于 Linux + `oha` 的服务端真实上限；但仍能清晰看到：
> - 静态直出与动态 JSON 几乎零 GC 抖动，压测后 RSS 稳定在 `41.6–47.7 MiB`；
> - `POST` 完整走完 JSON 解析 + TypeBox 校验 + 响应字段裁剪 + 序列化，仍达 `31.1k req/s` 且 **0 错误**，P99 `4.17 ms`。

### 5. 功能特性与方案集成

**优势**
- 后端全栈闭环完整：核心 DI、HTTP/WS/SSE、RPC、GraphQL、OpenAPI、MCP、Auth、Cache、Queue、Schedule、Storage、Email、SQL、Drizzle/Prisma/TypeORM、Idempotency、Resilience、Logger、Observability、DevTools、Testing、CLI、Transform 全部就位且均为 `0.0.5` 可安装状态。
- 现代场景差异化明显：原生支持 **MCP Server**、**本地 DevTools**、**无反射 TC39 装饰器**、**零端口 `request()` 测试**、**W3C `traceparent` 与低基数 Prometheus/OTel 桥接**。
- 与 Bun 1.5 原生能力协同良好（`Bun.SQL`、SQLite `:memory:`、`bun check`、`bun fmt`、`bun lint`、`bun test --preload`）。

**短板与生态缺口**
- **缺少端到端“最佳实践样板”**：单个包示例充足，但缺乏“Auth + HTTP + Drizzle + Logger + Observability + Queue + Email + OpenAPI + MCP + Testing”全链路的官方脚手架模板。
- **ORM 生态细节摩擦**：
  - `@prisma/orm-sqlite@8.0.0-rc.29` 在 `verifyConnection: true` 且数据库尚未写入 contract signature 行时，会向控制台输出 `CONTRACT.SIGNATURE_MISSING`（尽管 CRUD 实际成功）；缺少清晰的迁移/签名初始化指引。
  - `drizzle-orm@1.0.0-rc.6` 与 `@prisma/orm-sqlite@8.0.0-rc.29` 均为 RC 版本，对升级兼容性与锁版本策略提出了更高要求。
- **分布式协同与可观测默认闭环还需更省心**：缺少开箱的“Redis 适配包/一键切换指南”和跨服务 OpenTelemetry + 日志 + 指标 + Queue Trace 联动模板。
- **缺少独立的工作流/长事务编排与后台管理/权限策略可视化能力**。

---

## 四、具体使用反馈清单（按严重度分级）

| 严重度 | 所属包 | 现象 / 问题 | 建议修复 |
| :---: | --- | --- | --- |
| **P0** | `@sunxjs/observability` | 根入口 `dist/index.js` 静态再导出 `httpTelemetry` / `scheduleTelemetry` / `queueTelemetry`，导致任何仅导入 `ObservabilityModule` 的独立项目崩溃（`Cannot find module '@sunxjs/queue'`）。 | ① 新增 `@sunxjs/observability/module`（或从 `@sunxjs/observability/prometheus` 等导出）；② 移除根入口对含可选 peer 依赖的适配器静态 re-export，或改成按需导出/文档明确警告；③ 在 CI 中增加“无可选 peer 的独立项目冒烟测试”。 |
| **P1** | `@sunxjs/core` | `loadEnvConfig({ env: ... })` 等未知字段在 JS 运行期被静默忽略并返回 `{}`，容易埋下线上配置丢失隐患。 | 对 `ConfigEnvOptions` / `ConfigOptions` 增加 `assertNoUnknownKeys`（与 `sql`/`drizzle` 对齐），在开发/启动期立即抛出 `ConfigError`。 |
| **P1** | `@sunxjs/drizzle` | 误把 Drizzle 实例传给 `{ client: db }`（应为 `{ db }`）时，运行期落入 Postgres codec 并报 `client.options.prepare` 异常。 | 在 `module.js` 识别 `$client` 属性并抛出明确提示：“Detected a Drizzle database instance in `client`; use `{ db }` instead.” |
| **P1** | 全家桶跨包 | `global` 默认值不统一（`drizzle`/`prisma`/`typeorm`/`observability`/`logger`/`devtools` 为 `true`，`auth`/`sql`/`storage`/`email` 等为 `false`）。 | 在架构规范中固化统一原则并写进各包 README 顶部的速查表，评估将 `auth` / `sql` / `storage` 等基础基础设施包也考虑默认对齐或给出清晰报错引导（如 `Did you forget global: true or imports: [AuthModule]`）。 |
| **P1** | 全家桶跨包 | 挂载前缀、TTL、降级、签名输入等字段命名碎片化（`path` vs `prefix`、`defaultTtl` vs `ttl`、`openDuration` vs `resetTimeout`、`payload` vs `body`、`default` vs `defaultDisk`、`outbox` vs `sent`、`advance` vs `advanceBy`）。 | 发布一份《Sunx API 命名规范 RFC》，在 `v0.1` 冻结前统一一批高频选项（如 `path`/`prefix`、模块 `forRoot` 单对象风格、观测回调命名），旧名保留 `@deprecated` 别名过渡。 |
| **P1** | `@sunxjs/storage` | 误传 `LocalStorageDriver` 给 `disks` 时，TS 报错为难以理解的 `Property '#private' ... refers to a different member`。 | 导出结构化类型或更友好的类型约束/文档示例，并补一条单测/FAQ；或允许 `disks` 直接接收 `StorageDriver` 实例并内部自动包装为 `Storage`。 |
| **P2** | `@sunxjs/http` | `@Post(opts)` 缺少 `path` 时触发 TS1241/TS1270/TS2769 三连报错，初学者不易定位。 | 优化重载顺序与错误友好度，并在文档首屏醒目标注单参数对象必须包含 `path` 且建议 `as const`。 |
| **P2** | `@sunxjs/graphql` | Stage 3 装饰器无参数装饰器，`@Args("title") title: string` 报 `TS1206`；且 `forRoot({ resolvers })` 只接收 Schema-First 映射，不接收 `@Resolver()` 类。 | 在 `@sunxjs/graphql` 文档顶部用对比表高亮与 NestJS 的差异，并对误传类构造器到 `resolvers` 增加明确运行期报错。 |
| **P2** | `@sunxjs/prisma` | `prismaCheck()` 返回 `() => Promise<void>`（与健康检查常见的 `{ status }` 不一致）；`verifyConnection: true` 在未建 contract signature 行时打印 `CONTRACT.SIGNATURE_MISSING`。 | 在 README 补充 `CONTRACT.SIGNATURE_MISSING` 初始化说明（迁移/签名命令）以及 `prismaCheck` 的 resolve/reject 语义。 |
| **P2** | `@sunxjs/core` | `@Global() @Module({ providers: [{ provide, useFactory: () => ({...}) }] })` 无返回类型标注时触发 `TS7023`。 | 排查 `ModuleOptions` 泛型自引用，或在 `provideFactory` 文档中给出推荐写法。 |
| **P2** | `@sunxjs/testing` | `createEventRecorder(app.events)` 返回包装后的 `rec.bus` 而不拦截原 `app.events`，首次使用易直接调用 `app.events.emit` 而断言得到 `0`。 | 在 JSDoc 与示例首行突出 `const rec = createEventRecorder(); createApp(root, { events: rec.bus })`，并考虑说明与已有 `app.events` 的关系。 |
| **P2** | `@sunxjs/http` | 完整 HTTP demo 冷启动 `80.9 ms`（最小仅 `29.1 ms`），差异主要来自额外依赖和默认 `session`。 | 提供轻量化按需导入建议与冷启动优化指南，明确 `session: false` 对纯无状态 API 的收益。 |

---

## 五、后续迭代方向与路线图

### Phase 1：`v0.1` — 发布包可靠性与 API 一致性收敛（最优先）
1. **修复 `@sunxjs/observability` 根入口可选 peer 泄漏**，并把 **“独立目录 `bun install` + 运行冒烟”**（可复用 `sunx-examples/verify-all.ts` 思路）接入发版 CI 与 `pack:check`——杜绝 monorepo `devDependencies` 掩盖缺失依赖。
2. **补齐 Fail-Closed 校验盲区**：`loadEnvConfig` 未知键检查、`DrizzleModule.forRoot({ client })` 误传 DB 实例检测、`GraphQLModule.forRoot({ resolvers })` 误传类检测。
3. **冻结跨包 API 命名规范 RFC**：在进入 `0.x` 稳定期前统一 `path`/`prefix`、`forRoot` 签名、`global` 默认策略、观测钩子（`onOperation`/`record`）与时间单位约定，保留一个 minor 周期的 `@deprecated` 别名。
4. **文档首屏“5 分钟跑通 + 常见迁移避坑”**：集中标注与 NestJS/tRPC 的关键差异（Stage 3 `@Args` 写法、`AuthModule` `global`/多 realm、Prisma 8 `CONTRACT.SIGNATURE_MISSING`、`createEventRecorder().bus`、`rpc` `.query()/.stream()`）。

### Phase 2：`v0.2 – v0.4` — 全链路集成与生产就绪
1. **推出“全家桶生产模板”与 CLI 一键编排**：`bunx @sunxjs/cli new` 支持勾选 `http + auth + drizzle + logger + observability + openapi + mcp + queue + redis`，生成零坑可跑项目与 Docker/健康检查配置。
2. **官方分布式适配器包**：提供轻量可选的 Redis 共享 Store 方案，统一打通 `cache` 失效通知、`auth` 会话、`idempotency` 锁、`schedule` 分布式锁、`rate-limit` 与 `http/pubsub`。
3. **ORM 迁移与契约工具链整合**：在 CLI 中统一收口 Drizzle / Prisma 8 / TypeORM 的迁移、seed 与 contract signature 校验命令，并跟进 `drizzle-orm` 1.0 与 `@prisma/orm-sqlite` 8.0 GA 升级。
4. **Linux + `oha` CI 持续性能回归**：每周/每 PR 自动在 Linux 容器输出冷启动、空闲/压测 RSS、`static`/`dynamic`/`TypeBox`/`session`/`preload` 五组基准，补充 Windows 本机数据的不足。

### Phase 3：`v0.5 – v0.9` — 开发体验跃升与可观测闭环
1. **统一 DX 诊断模式**：`DevTools` 增加依赖图可视化、`global`/未导出 Provider 诊断、中间件顺序（如 `IdempotencyMiddleware`/`Auth`/`Logger`/`Observability` 推荐栈）检查器与实时 Prometheus 指标页。
2. **端到端 Trace 自动串通模板**：HTTP → RPC → Auth → SQL/Drizzle → Queue → Email → Schedule 共享一套 W3C `traceparent` 与低基数指标规范，开箱可接入 Grafana / Jaeger / Tempo。
3. **按需轻量化与包合并评估**：审视 40 个包的维护成本，评估是否保留细分中间件包的同时提供 `@sunxjs/http-essentials` / `@sunxjs/stack` 等 Meta 包降低用户选型与升级负担。

### Phase 4：`v1.0` — 稳定契约与长期支持
- 完成至少 3 个真实生产服务验证；
- 锁定全包公共导出面、错误码体系、SemVer 兼容策略与独立项目冒烟门禁；
- 建立 LTS 安全补丁流程、迁移指南与完整的中文/英文 API 参考站。

---

> **修复与发版完成更新（Round 1 12 项 + Round 2 9 项 + Round 3 6 项 = 27/27 全部修复并随 `v0.0.6` 正式发布至 npm）**：
> - 第四节（Round 1 单模块 12 项）、第六节（Round 2 多模块/压测 9 项）与第七节（Round 3 生产边界/安全/SDK 6 项）共 **27 项问题** 已全部修复并通过全仓 `bun run verify`（40/40 包构建、`fmt:check` 1,421 文件、`lint:check` 1,157 文件、`typecheck` 41 工作区、**1,676 tests pass / 0 fail**、`pack:check` 40/40 全绿）。
> - 全部 40 个 `@sunxjs/*@0.0.6` 包已发布至 npm 官方仓库并推送 `v0.0.6` 标签。
> - `sunx-examples/` 全部 **46 个独立项目**已统一升级至 `^0.0.6`，移除全部 `0.0.5` 临时 workaround（`observability` 零可选 peer 独立安装、纯 `pathPrefix`/`matchPaths`、动态 `@WebSocket("/ws/rooms/:roomId")` `ctx.params`、自动挂载 `IdempotencyMiddleware` 与跨用户隔离、`AuthModule.forRealm({ global: true })`、OpenAPI SDK 严格 `bun check`、无强转 `resilience.compose()`、校验路由 `getRequestLogger(ctx)`、`createApp({ logger: false })`），直接从 npm 安装并 **46 / 46 全部通过**。

---

## 六、Round 2 深度评估：真实生产多模块集成、CLI 闭环与持续压测

单模块“Hello World”测试只能验证每个包自身可用，无法暴露真实业务把 **10–20 个模块组合在同一个进程里** 时的交互冲突。本轮新增 3 个独立真实场景工程（全部直接安装 npm `^0.0.5`，与前 40 个单模块项目共计 **43 / 43 通过**）：

1. [`fullstack-saas`](./fullstack-saas)：单进程集成 **18+ 个 `@sunxjs/*` 包**，完整覆盖登录、W3C 链路脱敏、TypeBox 校验裁剪、幂等重放、Drizzle 事务回滚与 `afterCommit`、Resilience 重试降级、Queue → Storage + Email 异步履约、Cache + ETag 304、通配符 RBAC、定时对账、OpenAPI SDK 与 8 子系统 Prometheus 自动埋点。
2. [`multi-protocol-gateway`](./multi-protocol-gateway)：单端口共存 **REST + GraphQL + RPC (Unary/Stream) + MCP + OpenAPI + DevTools + SSE + WebSocket + gzip + MessagePack + Webhook + Reverse Proxy**，并验证跨 REST / GraphQL / MCP 共享同一 DI 单例。
3. [`cli-and-aot-workflow`](./cli-and-aot-workflow) + 真实 `sunx new` 端到端闭环：实测 `sunx new` → `bun install` → `bun check` → `sunx generate resource` → `bun test` → `bun run lint` → `sunx doctor` → `sunx routes` → `sunx graph` → `sunx build` → `Bun.build({ plugins: [createTransformPlugin()] })` 无 `--preload` 直接执行。

### 6.1 Round 2 五维更新评分（真实多模块视角）

| 评估维度 | Round 1（单模块） | Round 2（真实多模块集成） | 变化原因 |
| --- | :---: | :---: | --- |
| **1. 开发体验（DX）** | 3.5 / 5 | **3.7 / 5** (+0.2) | `sunx new` + `generate resource` + `lint`/`check`/`test`/`routes`/`graph`/`build`/`doctor` 一体化工程体验超出预期；但多模块组装时踩到 `getRequestLogger` 失效、ALS 串扰、`matchPaths` 误拦等隐蔽坑。 |
| **2. 类型安全** | 4.4 / 5 | **4.2 / 5** (−0.2) | 跨 18 包联调总体严格可靠，但实测暴露 `@sunxjs/resilience` `compose(fallback, retry, timeout)` 返回类型退化为 `Promise<unknown>`。 |
| **3. 架构设计合理性** | 4.1 / 5 | **3.6 / 5** (−0.5) | 真实多模块组合暴露出 **4 项深层架构/安全耦合缺陷**：`unmatchedChain` 忽略 `matchPaths`、全局中间件与 `autoMount` 执行序倒挂导致幂等跨用户泄漏、内存队列唤醒继承生产者 ALS 事务上下文、DevTools/MCP 路由泄漏进 OpenAPI。 |
| **4. 性能与内存占用** | 4.6 / 5 | **4.3 / 5** (−0.3) | 12,000 请求多协议混合压测 RSS 稳态收敛于 **60.8 MiB / Heap 8.83 MiB（零内存泄漏）**，18+ 模块非 Argon2 净启动仅 ~**328 ms / 54.5 MiB**；但发现 `GraphQLMiddleware` 缺失 `pathPrefix` 导致全站 REST `/healthz` 吞吐暴跌 **8.9×**。 |
| **5. 功能特性与方案集成** | 4.2 / 5 | **4.3 / 5** (+0.1) | 8 子系统 Prometheus 自动埋点一次全亮、REST/GraphQL/MCP 同容器无缝共享 DI 状态、CLI 脚手架与构建期 Transform 插件跑通；仍缺生产级开箱“中间件安全阶段编排”与多租户最佳实践模板。 |

**Round 2 真实多模块综合得分：4.02 / 5**（说明：**单包底座非常扎实、内存与 CLI 表现优秀，但在多模块组合边界上暴露出若干关键交互 Bug，修复后即可真正达到生产级集成水准**）。

### 6.2 Round 2 实测性能与持续压测（Windows `win32/x64` · Bun `1.5.0`）

#### A. 真实多模块冷启动、磁盘体积与净启动拆解

| 项目 | `node_modules` (MiB) | 冷启动总耗时 (ms) | 空闲 RSS (MiB) | JS Heap (MiB) | 说明 |
| --- | ---: | ---: | ---: | ---: | --- |
| `fullstack-saas`（18+ 模块） | 24.47 | 604.9（含 2 次 Argon2id 播种 `310.3 ms`） | **54.48** | 8.63 | 扣除 Argon2id 后：18+ 包 import `222.6 ms` + 容器编译监听 `105.9 ms` ≈ **328.5 ms** |
| `multi-protocol-gateway`（12 协议） | 21.84 | **208.8** | **43.62** | 6.74 | 同时加载 REST / GraphQL / RPC / MCP / OpenAPI / DevTools / Proxy / Compress / Msgpack / Webhook |
| `cli-and-aot-workflow` | 15.10 | — | — | — | `sunx new` 生成项目执行 `sunx build` 产出 `dist/main.js`（`806.1 kB`） |

#### B. 多协议同端口吞吐（`multi-protocol-gateway`，独立服务进程，`c=24`，0 错误）

| 协议与端点 | 请求数 | 吞吐 (req/s) | P50 (ms) | P95 (ms) | P99 (ms) | 压测后 RSS (MiB) | Heap (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /healthz`（`static: true`，受 `GraphQLMiddleware` 缺失 `pathPrefix` 拖累） | 3,000 | **5,117** ⚠️ | 3.799 | 11.401 | 14.726 | 53.09 | 6.37 |
| `GET /api/notes`（REST + gzip 1.2 KiB JSON） | 2,000 | **10,972** | 1.796 | 3.797 | 5.563 | 53.89 | 6.39 |
| `GET /rpc/version`（Sunx RPC Unary） | 2,500 | **8,113** | 2.414 | 6.210 | 8.652 | 59.93 | 8.28 |
| `POST /mcp`（MCP `tools/list` JSON-RPC） | 2,000 | **7,605** | 2.675 | 5.586 | 7.147 | 63.39 | 8.74 |
| `POST /graphql`（GraphQL Query + LRU `DocumentCache`） | 2,000 | **3,971** | 5.145 | 13.157 | 17.103 | 59.59 | 7.94 |

#### C. 12,000 请求 3 轮持续混合压测内存稳态（`multi-protocol-gateway`，每轮 4,000 次 REST + RPC + GraphQL + MCP 混合请求后 `Bun.gc(true)`）

| 采样点 | 累计请求数 | RSS (MiB) | JS Heap (MiB) | 结论 |
| --- | ---: | ---: | ---: | --- |
| 空闲态 | 0 | 44.61 | 6.18 | 基线 |
| Wave 1 结束后 | 4,000 | 61.60 | 8.52 | 预热与池稳定 |
| Wave 2 结束后 | 8,000 | 66.14 | 8.75 | 堆仅 +0.23 MiB |
| Wave 3 结束后 | **12,000** | **60.80** | **8.83** | **严格平台收敛，零内存泄漏** |

> 对比：`fullstack-saas` 连续压测 8,400 请求时，因默认 `new MemoryTransport()` 未传 `maxEntries`（缺省无上限），日志数组累积至 8,406 条导致堆线性增长 `13.48 → 20.01 → 26.15 MiB`（约 `+6.14 MiB / 4,000 条`）；框架自身无泄漏，但调试期使用 `MemoryTransport` 务必显式设置 `maxEntries`。

### 6.3 Round 2 新发现问题清单（9 项，按严重度排序 — **已全部修复并补齐回归测试**）

| 严重度 | 状态 | 所属包与定位 | 真实复现现象 | 已落地修复方案 |
| :---: | :---: | --- | --- | --- |
| **P0** | ✅ 已修复 | `@sunxjs/http` (`packages/http/src/middleware/match.ts`, `server/compiler.ts`) | `unmatchedChain` 直接组合 `globalMw` 而未按 `matchPaths` / `pathPrefix` / `matchMethods` 过滤，导致 `{ ...webhook(...), matchPaths: ["/hooks/inbound"] }` 误拦 `/graphql`、`/rpc`、`/upstream/*` 并全部返回 `401`。 | 新增 `appliesToRequest(mw, method, path)`；在 `compiler.ts` 构建 `unmatchedChain` 时仅对声明了 `pathPrefix`/`matchPaths`/`matchMethods` 的中间件包一层运行期守卫，无条件中间件保持零开销直连。 |
| **P0** | ✅ 已修复 | `@sunxjs/logger/http` (`packages/logger/src/http/bindings.ts`) + `@sunxjs/http` (`context/handler-input.ts`) | `httpLogging()` 仅把 `{ trace, logger }` 存进以 `RequestContext` 为键的 `WeakMap`；启用 `body`/`query`/`params`/`headers` 校验的路由收到的是 `HandlerInput` 包装对象，导致 `getRequestLogger(ctx)` 与 `getRequestTrace(ctx)` 在**所有校验路由**上恒返回 `undefined`。 | `HandlerInput.prototype` 暴露不可枚举跨包符号 `Symbol.for("sunx:http:raw-context")`；`getRequestLogger(ctx)` / `getRequestTrace(ctx)` 直接命中 `RequestContext` 零开销，未命中时自动解包底层上下文。 |
| **P0** | ✅ 已修复 | `@sunxjs/queue` (`packages/queue/src/queue/manager.ts`) | 在 `@Transactional()` 内调用 `queue.enqueue()` 唤醒等待中的内存 Worker Promise 时，Worker 继承了调用方的 `AsyncLocalStorage`（带入已结束 Drizzle 事务或请求态 Auth/Logger ALS），导致写库报 `TransactionFinishedError`。 | 在模块顶层捕获干净的 `AsyncLocalStorage.snapshot()`，并在 `#startWorkerSubscription()` 包装 `handleJobDelivery` 回调，使所有驱动的 Worker 执行彻底脱离生产者 ALS。 |
| **P0（安全）** | ✅ 已修复 | `@sunxjs/idempotency` (`middleware/`, `decorators.ts`, `fingerprint.ts`, `module.ts`) + `@sunxjs/auth` (`http/tokens.ts`) | 显式 `IdempotencyMiddleware` 排在自动挂载的 `HttpAuthMiddleware` 之前，且未按认证主体隔离存储键，导致用户 B 使用用户 A 的 `Idempotency-Key` 直接重放拿到用户 A 的订单响应。 | ① `@sunxjs/auth` 将当前 HTTP 会话写入跨包键 `Symbol.for("sunx:auth:http:session")`；② `IdempotencyMiddleware` 支持 `AUTO_MIDDLEWARE`（默认 `autoMount: true`，`order: 150` > Auth `100`）；③ 默认启用 `scopeByAuth: true` 按 `auth:<realm>/<subjectId>` 自动隔离，并提供自定义 `scope(ctx)` 与 `scopeByAuth: false` 逃生口。 |
| **P1** | ✅ 已修复 | `@sunxjs/graphql` (`server/options.ts`, `server/index.ts`, `module.ts`) | `GraphQLMiddleware` 未声明 `pathPrefix: server.path` 且每请求调用 `new URL(ctx.request.url)`，使 `appliesToRoute()` 无法跳过 REST 路由，拖累同进程 REST 吞吐。 | `GraphQLMiddleware` 与 `server.middleware()` 声明 `readonly pathPrefix = server.path`，且优先读取 `ctx.path` 免 `new URL()`；同进程 `/healthz` 编译恢复 `mw: 0`（静态/tier1 快路径）。 |
| **P1** | ✅ 已修复 | `@sunxjs/resilience` (`contracts.ts`, `policies/fallback.ts`, `policies/compose.ts`) | `compose(fallback({ handler: () => T }), retry(...), timeout(...))` 返回类型被擦除为 `ResiliencePipeline<unknown>`，丢失全部业务类型推导。 | 引入纯类型级 `RESILIENCE_EXTRA_RETURN` 幽灵标记，在 `FallbackPolicy` 与 `ResiliencePipeline` 声明精确额外返回类型，修正 `PolicyExtraReturn<P>` 使无降级策略精确收敛为 `never`。 |
| **P1** | ✅ 已修复 | `@sunxjs/devtools` + `@sunxjs/mcp` + `@sunxjs/openapi` (`metadata.ts`, `module.ts`) | `DevToolsModule` 的 9 条内部路由与 `McpModule` 的 `/mcp` 自动出现在 `/openapi.json` 与生成的前端 TypeScript SDK 中。 | `@sunxjs/openapi` 的 `isHidden()` 支持跨包零依赖符号 `Symbol.for("sunx:openapi:exclude")`，`DevToolsController` 与 `McpHttpController` 默认附带该标记，从路径与标签中完整排除。 |
| **P1** | ✅ 已修复 | `@sunxjs/observability` (`packages/observability/src/prometheus/labels.ts`) | `createPrometheusTelemetry({ prefix: "saas_" })` 传入带尾下划线前缀时输出双下划线 `saas__http_server_requests`。 | `sanitizeMetricName()` 规范化并剥离前缀尾部连续下划线及指标名前导下划线，`prefix: "saas"` 与 `"saas_"` 均生成规范的 `saas_http_server_requests`。 |
| **P2** | ✅ 已修复 | `@sunxjs/cli` (`routes.ts`, `graph.ts`, `flags/graph.ts`) + `@sunxjs/transform` (`preload.ts`) + `@sunxjs/logger` (`memory.ts`) | ① `sunx routes` / `sunx graph` 未自动注册 `@sunxjs/transform` 插件，且应用启动/销毁期日志混入 `stdout` 破坏 `--json` 管道；② `MemoryTransport()` 缺少长驻进程内存上限提示。 | ① `preload.ts` 改为幂等注册；`routes` / `graph` 导入用户模块前自动按需注册 `@sunxjs/transform`，并在加载/销毁阶段静默应用 `stdout` 输出（同时为 `sunx graph` 补齐 `--format` 参数）；② 完善 `MemoryTransportOptions.maxEntries` JSDoc 告警提示。 |

### 6.4 更新后的下一步高优先动作建议（v0.0.6 / v0.1 前必做）

1. **立即修复上述 4 项 P0 跨包集成/安全缺陷**（`unmatchedChain` 条件过滤、`getRequestLogger/Trace` 兼容 `HandlerInput`、`QueueWorker` ALS 快照隔离、`Auth` vs `Idempotency` 中间件执行序）。
2. **补齐 4 项 P1 性能与体验短板**（`GraphQLMiddleware.pathPrefix` 恢复全站 REST 静态快路径、`resilience.compose()` 幽灵品牌类型推导、`DevTools`/`MCP` 排除出 OpenAPI、Prometheus `prefix` 尾下划线去重）。
3. **将 `fullstack-saas`、`multi-protocol-gateway`、`cli-and-aot-workflow` 纳入发版前 CI 门禁**（不仅测单包，更测 18 包联调与 `sunx new` → `generate` → `build` → `routes` 端到端闭环），之后统一发版 `0.0.6` 并同步升级 `sunx-examples/` 依赖版本、移除全部临时 workaround。

---

## 七、Round 3 生产级深度评估：实时通信、后台任务与 4-ORM 横评、安全攻防及 `0.0.6-rc` 实测

在前两轮（40 单模块 + 3 多模块）的基础上，本轮继续向**真实生产高风险边界**下钻，新增 3 个完全独立的验证工程（`sunx-examples/` 扩展至 **46 / 46 全部通过**），并同步对当前工作区已修复的 **`0.0.6-rc` 产物执行零 workaround 真实联调与对比压测**：

1. [`realtime-collab-hub`](./realtime-collab-hub)：多房间 WebSocket PubSub 隔离与广播、SSE 背压丢弃与客户端中断清理、内置签名 Session 轮换与 CSRF 拦截、Multipart 文件上传至 `LocalStorageDriver`、`serveStatic` 点文件与路径穿越防护、`httpCache` + `etag` 304、BasicAuth 运维端点，以及 Kubernetes `shutdown.drainDelay` 零停机优雅排空。
2. [`workers-and-data-layer`](./workers-and-data-layer)：Queue 重试退避、`UnrecoverableJobError` 直入 DLQ 与重放、超时 `AbortSignal` 协作取消、`scoped` Processor 逐任务销毁、50 并发 Cache `singleflight` 防击穿、Resilience 熔断/舱壁/对冲/限流全矩阵，以及 **`@sunxjs/sql` vs `@sunxjs/drizzle` vs `@sunxjs/prisma` vs `@sunxjs/typeorm`** 同口径独立子进程性能与内存横评。
3. [`security-and-contracts`](./security-and-contracts)：12 维生产安全攻防矩阵（双 Realm 令牌隔离、篡改签名 Cookie、`kickout()` 吊销、RBAC 防越权、BodyLimit `413`、IP Filter 防 `X-Forwarded-For` 伪造、Webhook HMAC 与防重放、Proxy `302` 防 SSRF、GraphQL 深度/自省/错误掩码加固、20 并发幂等竞态）+ 端到端强类型 `HttpClient`、RPC 流式 `AbortController` 取消与 OpenAPI SDK 严格模式 `bun check` 编译审计。

### 7.1 Round 3 五维综合评分（含 `0.0.5` 现状与 `0.0.6-rc` 工作区对比）

| 评估维度 | Round 1（单模块） | Round 2（多模块 `0.0.5`） | Round 3（生产边界 `0.0.5`） | `0.0.6-rc` 工作区预期 | 关键实测依据 |
| --- | :---: | :---: | :---: | :---: | --- |
| **1. 开发体验（DX）** | 3.5 / 5 | 3.7 / 5 | **3.8 / 5** | **4.2 / 5** | 优雅排空（`shutdown.drainDelay`）、WebSocket PubSub、Queue DLQ 重放与 Resilience 策略均开箱顺手；但暴露 `createApp` vs `HttpFactory.create` 的 `logger: false` 不一致、`bodyLimit` 缺 `skip`、`AuthModule.forRealm` 缺 `global`。 |
| **2. 类型安全** | 4.4 / 5 | 4.2 / 5 | **3.9 / 5** | **4.2 / 5** | `defineHttpContract`/`createHttpClient`、`defineRpcRouter` 流式取消、多 Realm `defineAuth` 类型体验极佳；但实测对 `@sunxjs/openapi` `generateTypeScriptClient()` 生成文件执行严格 `bun check` 时直接爆出 **22 个 `TS2339` 编译错误**（含 `0.0.6-rc` 尚未修复）。 |
| **3. 架构设计合理性** | 4.1 / 5 | 3.6 / 5 | **4.1 / 5** | **4.5 / 5** | `0.0.6-rc` 零 workaround 实测证实 Round 1/2 全部 21 项修复落地生效（`unmatchedChain`、Auth→Idempotency 排序与跨用户隔离、Queue ALS 脱离、OpenAPI 排除 DevTools/MCP 等全绿）；新发现 `@WebSocket("/ws/rooms/:id")` 丢失动态参数且 `ctx.path` 恒为模板串，以及注解类中间件缺少编译期 `matchRoute` 过滤钩子。 |
| **4. 性能与内存占用** | 4.6 / 5 | 4.3 / 5 | **4.7 / 5** | **4.8 / 5** | WS PubSub 10 路扇出 **569k–631k frames/s**（`3.2–3.5 ms` 送达 2,000 帧）；SSE 15 路扇出 `29.2 ms` 送达 750 帧且中断后 **0 泄漏**（总 RSS `36.3 MiB`）；`0.0.6-rc` 同多协议栈 `/healthz` 从 `5,117` 飙升至 **`19,549 req/s`（3.82×）**；`@sunxjs/sql` 启动仅 `12–15 ms` / `23 MiB`，`@sunxjs/drizzle` 500 行批插仅 `10–11 ms` / `27 MiB`。 |
| **5. 功能特性与方案集成** | 4.2 / 5 | 4.3 / 5 | **4.5 / 5** | **4.6 / 5** | 安全攻防矩阵（多 Realm、Cookie 篡改、RBAC、XFF 伪造、Webhook 重放、Proxy SSRF、GraphQL 深度/掩码、20 并发幂等竞态、`compress`+`etag` 304、K8s `drainDelay`）全部一次击穿并通过，生产完备度已远超常规 0.0.x 框架。 |

**Round 3 综合得分**：`0.0.5` 发布版 **4.20 / 5** → 工作区 `0.0.6-rc` **4.46 / 5**（补齐下方 P0 OpenAPI 代码生成修复与 WS `:param` 修复后可冲击 **4.7+ / 5**）。

---

### 7.2 Round 3 实测性能与横评数据（Windows `win32/x64` · Bun `1.5.0`）

#### A. 四套数据层独立子进程横评（冷启动、500 行写入、20× 条件查询、事务回滚与内存占用）

| 数据层包 | 冷启动 + Init (ms) | 500 行写入 (ms) | 20× 条件查询 (ms) | 空闲 RSS / Heap (MiB) | 压后 RSS / Heap (MiB) | 事务回滚 | 选型建议 |
| --- | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| **`@sunxjs/sql`**（原生 `Bun.SQL` SQLite） | **12.3 – 15.7** | 13.6 – 17.5 | **1.2 – 1.3** | **22.66 / 1.40** | **27.77 / 1.66** | ✅ | 极致性能与最低内存首选（微基准/边缘服务/读多写多热点） |
| **`@sunxjs/drizzle`**（Drizzle `1.0.0-rc.6`） | **28.4 – 32.1** | **10.2 – 11.1** | 9.3 – 13.2 | **27.18 / 2.15** | **31.77 / 2.88** | ✅ | **全栈默认首选**：批量写入最快、强类型 Schema + `@Transactional()` 极轻 |
| **`@sunxjs/typeorm`**（TypeORM `1.1.4`） | 161.3 – 172.9 | 75.0 – 81.6 | 27.8 – 30.1 | 38.59 / 4.92 | 50.16 / 7.01 | ✅ | 适合从 NestJS/TypeORM 存量实体平滑迁移 |
| **`@sunxjs/prisma`**（`@prisma/orm-sqlite@8.0.0-rc.29`） | 516.7 – 636.5 | 4,466 – 4,473¹ | 69.0 – 69.6 | 122.07 / 29.81 | 129.78 / 33.01 | ✅ | 上游 8.0 RC 冷启动与 RSS 偏重（4.4× Drizzle），建议待 Prisma 8 GA 优化后上生产 |

> ¹ 注：Prisma 8 RC 当前按文件型 SQLite 逐条 `create()` 执行（每次独立刷盘）耗时较高；SQL/Drizzle/TypeORM 在内存事务中批量提交。

#### B. 实时通信与高并发控制实测

| 测试项 | 规模与配置 | 实测结果 | 内存占用 (RSS / Heap) |
| --- | --- | --- | --- |
| **WebSocket PubSub 房间扇出** | 10 个真实 TCP WS 客户端 × 200 次广播（2,000 帧） | **`3.2 – 3.5 ms`**（**570k – 632k frames/s**），房间严格隔离 | 36.30 / 3.27 MiB |
| **SSE 实时流扇出 + 中断清理** | 15 并发 SSE 订阅 × 50 事件（750 帧，`maxQueueSize: 4`） | **`29.2 – 34.7 ms`**（750/750 送达），`AbortController` 中断后活跃流 **`0` 泄漏** | 36.30 / 3.27 MiB |
| **Cache L1+L2 `singleflight`** | 50 并发冷缓存击穿请求 | 回源加载函数精确执行 **1 次**，50 路返回一致 | — |
| **Idempotency 高并发竞态** | 20 并发同 `Idempotency-Key`（`onConflict: "wait"`） | 业务处理器精确执行 **1 次**，19 路自动重放 `Idempotency-Replayed: true`，响应体敏感字段被 TypeBox 自动裁剪 | — |

#### C. `0.0.5` 发布版 vs `0.0.6-rc` 工作区零 workaround 联调对比

| 验证项 | `0.0.5` 发布版 | `0.0.6-rc` 工作区（零 workaround） |
| --- | --- | --- |
| `basicAuth`/`ipFilter`/`rateLimit`/`webhook`（仅写 `pathPrefix`/`matchPaths`）+ `/graphql` + `/rpc` | 误拦并返回 `401` / `403` / `429` | ✅ `/graphql` `200`、`/rpc` `200`，零误拦 |
| `HttpAuth` + `IdempotencyModule`（不手工写进 `middleware`） | 顺序倒挂 + 跨用户响应泄露 | ✅ 自动按 `100 → 150` 排序，未认证先 `401`，Alice/Bob 同 Key 严格隔离 |
| TypeBox 校验路由读取 `getRequestLogger(ctx)` / `getRequestTrace(ctx)` | 恒为 `undefined` | ✅ `hasReqLogger: true`、`hasReqTrace: true` |
| `/openapi.json` 是否泄漏 `DevTools` (`/__sunx/*`) 与 `MCP` (`/mcp`) | 泄漏 10 条内部端点 | ✅ `openApiHasDevTools: false`、`openApiHasMcp: false` |
| Prometheus `prefix: "saas_"` 指标名 | `saas__http_server_requests`（双下划线） | ✅ `saas_http_server_requests`（单下划线） |
| 多协议同端口 `GET /healthz` 吞吐（`c=24`，3,000 reqs） | `5,117 req/s`（`GraphQLMiddleware` 拖累） | ✅ **`19,549 req/s`（3.82× 提升）**；无其他全局中间件时直入 `tier: "static"` (`mw: 0`) |

---

### 7.3 Round 3 新发现问题清单（6 项 — **已全部修复并补齐回归测试**）

| 严重度 | 状态 | 所属包与定位 | 真实复现现象 | 已落地修复方案 |
| :---: | :---: | --- | --- | --- |
| **P0（代码生成阻断）** | ✅ 已修复 | `@sunxjs/openapi` (`packages/open-api/src/codegen/client.ts`) | 对 `generateTypeScriptClient(doc)` 产出的 SDK 执行严格 `bun check` 直接报 **22 个 `TS2339` 错误**（开启 `tanstackQuery: true` 还额外触发 `TS2698`），且无法按请求传 `Authorization`/`Idempotency-Key` 头。 | ① 无显式 header schema 的路由默认提供可选 `headers?: Readonly<Record<string, string>>`（有 schema 时支持附加任意请求头）；② 仅在存在 `queryParams` 时引用 `input?.query`；③ `tanstackQuery` 按实际 `params`/`query` 拼 `queryKey` 并用 `{ ...(input ?? {}), ...(signal === undefined ? {} : { signal }) }` 消除 `TS2698`；④ 在单测中加入真实 `bun check` 严格编译门禁。 |
| **P1（功能缺陷）** | ✅ 已修复 | `@sunxjs/http` (`ws/types.ts`, `ws/upgrade.ts`, `ws/socket-context.ts`, `ws/decorator.ts`) | `@WebSocket("/ws/rooms/:id")` 虽能匹配 `/ws/rooms/42`，但 `UpgradeContext`/`SocketContext` 均无 `params`，业务层拿不到动态路径参数。 | 在握手阶段从 `req.params` 安全提取并 URI 解码、冻结 `params`（静态网关零分配复用 `EMPTY_PARAMS`），透传至 `UpgradeContext<P>` 与 `SocketContext<D, P>`，并放宽 `@OnUpgrade`/`@OnOpen`/`@OnMessage` 等装饰器参数泛型约束。 |
| **P1（多模块架构缺口）** | ✅ 已修复 | `@sunxjs/auth` (`packages/auth/src/module.ts`) | 多账号体系的 `AuthModule.forRealm()` / `forRealmAsync()` 缺少 `global?: boolean`，多模块应用无法全局共享多个 Realm。 | 为 `AuthRealmModuleOptions` / `AuthRealmModuleAsyncOptions` 补齐 `global?: boolean` 并做配置期布尔校验，与 `AuthModule.forRoot()` 对齐。 |
| **P1（性能架构优化）** | ✅ 已修复 | `@sunxjs/http` (`types.ts`, `middleware/match.ts`, `server/compiler.ts`) + `@sunxjs/idempotency` / `@sunxjs/auth` | 全站启用 `IdempotencyModule` 与 `HttpAuthModule` 时，`GET /healthz`（`static: true`）仍挂载它们并降级至 `tier3`。 | 在 `HttpMiddlewareMetadata` 新增编译期谓词 `matchRoute?(route: RouteInfo): boolean`：`IdempotencyMiddleware` 仅挂载到 `@Idempotent` 路由，`HttpAuthMiddleware` 编译期跳过其他 Realm 并在 `resolveOptionalSession: false` 时跳过未受保护路由；实测同服共挂 Auth + Idempotency + GraphQL + RPC 后 `GET /healthz` 完整恢复 `tier: "static"`（`middlewareCount: 0`）。 |
| **P2（DX 一致性）** | ✅ 已修复 | `@sunxjs/core` (`packages/core/src/application.ts`) | `HttpFactory.create(mod, { logger: false })` 支持静默日志，而 `createApp(mod, { logger: false })` 类型报错。 | `ApplicationOptions.logger` 扩展为 `Logger \| false`，与 `HttpFactory.create()` 完全一致。 |
| **P2（中间件一致性）** | ✅ 已修复 | `@sunxjs/http-body-limit` (`middlewares/body-limit/index.ts`) | 其他边缘中间件均内置 `skip`，唯独 `bodyLimit` 缺失。 | 为 `BodyLimitOptions` 补齐同步/异步 `skip?: (ctx: HttpContext) => boolean \| Promise<boolean>`（保持同步零 Promise 快路径）。 |

---

### 7.4 后续迭代方向（按投入产出比排序）

1. **立即修复 Round 3 发现的 P0 + 3 项 P1（作为 `v0.0.6` 发版前最后一道门禁）**：
   - 修复 `@sunxjs/openapi` `generateTypeScriptClient()`（含 `tanstackQuery: true`）并在单测中用真实 `bun check` 验收零 TS 错误；
   - 为 `@WebSocket("/ws/rooms/:id")` 补齐 `UpgradeContext.params` / `SocketContext.params`；
   - 为 `AuthModule.forRealm()` / `forRealmAsync()` 补齐 `global?: boolean`；
   - 为 `HttpMiddleware` 增加编译期 `matchRoute?(route: RouteInfo): boolean`（`IdempotencyMiddleware` 与 `HttpAuthMiddleware` 立即接入，释放静态/快路径吞吐）；
   - 顺手补齐 `createApp({ logger: false })` 与 `bodyLimit({ skip })`。
2. **发布 `v0.0.6` 并回切 `sunx-examples/` 验证零 workaround 全绿**：
   - 使用 Changesets 统一发布 40 个包的 `0.0.6`；
   - 将 `sunx-examples/` 46 个项目升级至 `^0.0.6`，移除全部 `0.0.5` 临时 workaround（`observability` 冗余 peer、`skip` 兜底、`afterCommit` 规避、手工 `IdempotencyMiddleware` 顺序补丁、OpenAPI SDK TS2339 兼容断言），确认 **46 / 46 纯净全绿**。
3. **建立生产级多节点分布式验证与 Linux + `oha` CI 基准**：
   - 增加基于真实 Redis（或 Docker Compose）的 2 节点水平扩展验证工程，端到端压测跨进程 `RedisWebSocketPubSub`、分布式 `RedisIdempotencyStore`、Redis `AuthStore` 踢人同步、`RedisScheduleLock` 抢锁与 `RedisRateLimitStore`；
   - 在 GitHub Actions Linux Runner 接入 `oha` 与 `sunx-examples/verify-all.ts`，形成每次 PR 的多模块集成与性能回归护城河。

---

## 八、本次产出与复现说明

- 独立验证项目：`sunx-examples/*`（**46 个子目录**：40 个单模块工程 + 6 个真实生产级多模块/多协议/实时协作/后台任务与 4-ORM/安全攻防/CLI 全链路工程，各自含独立 `package.json`、`tsconfig.json`、`src/index.ts`、`test/app.test.ts`）
- 批量验证器：[`verify-all.ts`](./verify-all.ts)（**46 / 46 全部通过**，支持 `--only` 与 `--out`）
- 目录索引：[`README.md`](./README.md)
- 根仓库检查：`bun run fmt:check`、`bun run lint:check`、`bun run typecheck`、`bun run verify` 全部 0 错误。
