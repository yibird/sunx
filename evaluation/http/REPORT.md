# sunx/http Independent Evaluation Report

2026-12-24 · 消费者评估 · `@sunxjs/http@0.0.4` · `f203c207c61f955f583ef5fd4fd5b878bf4d732f` · `eval/http-independent`

## 2026-12-25 · 响应契约与启动开销复验

本轮比较同一独立工作树的两个增量版本：A 已包含下方上一轮修复，B 是本轮候选。两者都不是原始 `f203c20` 或 npm 发布包。第 1–10 节及其评分仅作初始评估记录。

### API 与兼容性

- [可运行示例](../../packages/http/README.md#从函数式路由到状态映射) 展示 GET 200、POST 201、显式 202 和转换前后的类型。`HttpHandler<typeof result, "/", "POST">` 在赋值时检查 201，原双参数用法保留。方法参数只影响类型，不能改变注册方法。`validate` 必须在路由上显式声明；动态状态、未命中映射与仅全局设置不会获得同等静态保证。见[消费者正反例](./contracts.ts)及 [DOC-05](../../packages/http/qa/contract-repros.ts)。
- [启动期冲突](../../packages/http/test/definition.test.ts) 给出双方模块、控制器和方法。同方法的 `/:id` 与 `/:userId` 仍冲突，更改参数名不能解决。
- [路由编译](../../packages/http/src/server/route-compiler.ts) 保留整张映射的声明检查和 `RouteInfo.response`，只为普通返回值可用的状态准备处理器。无中间件和有中间件的校验共用响应构造；异步结算先归还槽位再复用错误处理。保留原生路由、JS 回退及 SSE、超时各自的处理边界。
- [兼容性变化](../../packages/http/COMPATIBILITY.md)：`strip` 下可投影的 200 与缺少 JSON Schema 的 400 Adapter 混用时，以前无关的 400 会让显式 200 返回 `null` 时写出 JSON `null`、返回 `undefined` 时产生 500。本轮两者均为 200 空正文，与单 Schema 一致。若需要 JSON `null`，请显式返回 `Response.json(null)`。这不是放宽 `validate`。见[投影、映射和双入口测试](../../packages/http/test/response-schema.test.ts)。

### 性能：启动收益与请求回退分开看

**200 条路由的 `bootstrap()` 耗时缩短，不能据此推断 HTTP 吞吐提高。** 每条 GET 共享 200/201/202/400 四状态声明，使用 `validate`。每进程排除首次预热，再取 5 次中位数；只测 `bootstrap()`，不含 `HttpFactory.create()`、监听和请求。A、B 两列中位数分别为 **6.0747 / 3.1212 ms**。12 对中 11 对更短；同轮 B/A 中位数为 **55.57%**（两批 58.09% / 44.38%，范围 23.38–114.38%）。不是冷启动时间，也不是每个应用都能节约 44.43%。

**主实验**：[第一批](./design-ab.jsonl) / [第二批](./design-repeat.jsonl)。Windows 11 x64、i5-13400、Bun `1.5.0-canary.1+086e1593d`、oha 1.15.0，同机回环、无核隔离。两批各 6 轮，AB/BA 交替，奇数索引倒序场景，双方独立 production 进程。HTTP/1.1 并发 6，每窗口预热 2,000、正式 18,000；共 240 个正式窗口、4,320,000 次请求（含预期 400 共 432,000 次），记录中传输错误 0。先对 inject/TCP 验证完整正文、媒体类型、状态和映射头；压测逐窗口核对状态分布、错误计数和总字节，不逐条比对正文。更早一次尝试中 oha 子进程退出 143，未产生完整批次，原因未确认；补充失败诊断后从头重跑，未放宽断言或超时。

下表均为逐对 B/A 百分比中位数；RPS 越高越好，服务进程 CPU 时间/请求与窗口 P99 越低越好。范围是实测极值，不是置信区间。

| 场景 | RPS 第一批 / 第二批 | RPS 合并（范围） | CPU/请求 | P99 |
|---|---:|---:|---:|---:|
| 静态对照 | 89.69 / 93.95 | 92.55（60.08–133.40） | 102.48 | 109.53 |
| 原生动态 `/p/42` | 73.72 / 87.09 | 83.11（43.07–136.59） | 117.27 | 131.63 |
| JS 回退 `/lookup/42` | 99.82 / 93.80 | 99.23（53.41–121.90） | 103.69 | 100.32 |
| 参数 + 查询 | 98.75 / 108.61 | 98.75（44.98–284.77） | 101.92 | 108.25 |
| 参数 + 查询 + 头 | 104.51 / 89.19 | 97.74（52.95–209.11） | 101.69 | 101.06 |
| JSON POST | 99.65 / 108.76 | 103.14（66.51–141.94） | 97.38 | 103.25 |
| 异步中间件 | 93.20 / 98.81 | 95.93（63.28–197.85） | 104.65 | 103.39 |
| 映射 `/mapped/42` | 97.68 / 105.58 | 100.38（87.49–172.23） | 97.48 | 81.82 |
| 映射 + 异步中间件 `/chain/42` | 105.08 / 106.90 | 106.90（50.55–281.19） | 94.08 | 88.24 |
| 预期 400 | 139.28 / 102.46 | 109.96（82.27–182.81） | 92.52 | 87.15 |

**负向结果与复查。** 主实验原生动态 10/12 对下降。另做[独立对照](./design-control.jsonl)：同一路由表，跳过微基准和 200 路由启动循环，仅测静态及原生动态，每两轮反转路径顺序，使其与 AB/BA 独立。12 对共 864,000 次正式请求，传输错误 0。原生动态 RPS 比为 104.88%（89.78–142.26%，3/12 对下降），P99 比 87.18%；静态 RPS 比 94.59%（70.90–171.67%，6/12 对下降）。复查改变了负载顺序和前置工作，不能覆盖主实验，也不能排除回退。主实验微基准耗时比：匹配 97.99%、查询 98.52%、多源校验 109.06%；这三处实现本轮未改。保留有启动证据的优化，不把 TCP 波动算作稳定收益。

### 本轮交付验证

独立复核后修正三处遗漏：[控制器前缀参数](../../packages/http/test/input.test.ts) 在静态子路由中不再丢失，链式调用合并前缀与子路径，显式 `params` Schema 优先；`status: undefined` 与省略状态一样按方法选择返回类型；[业务 400 与自动校验 400](../../packages/open-api/test/generate.test.ts) 通过 `anyOf` 共存，显式 `ApiResponse` 仍可整体覆盖。[双入口复现](./openapi-repro.ts) 对同一路由的两种实际 400 正文分别校验。以下为修正后重新构建的结果。

- Windows `bun run verify`：38 包构建、类型、格式、lint、测试及外部打包消费通过，1,577 项通过、0 失败（含 HTTP 289、OpenAPI 149、Logger 74、Observability 63）。lint 按仓库配置跳过 15 条需类型信息的规则。`bun run docs:build` 生成 296 页。
- [Linux 生产模式](../../packages/http/qa/linux-production.ts)：复用下节独立 WSL2 文件系统和 Linux 依赖，更新源码后重新构建。稳定版 Bun `1.5.0+9749a871a` 下，HTTP 289 项、OpenAPI 149 项均通过；四源校验、scope、504、SIGTERM、排空期间 503 及在途完成检查通过。不是托管 CI、生产集群、代理/TLS 或长时间浸泡验证。
- 构建后的独立消费者：10 个 TS 文件检查通过，9 项业务与行为测试、500 条断言通过。TS 5.9.3 语言服务移除 33 处预期错误指令后在对应行得到 35 条诊断，保留时 0 条。OpenAPI 对照覆盖 200/201/202/400、204/205/304、业务错误体和下载，注入与真实 TCP 一致。包外 QA 在开启和关闭 Transform preload 时各 18 项通过，不计入全仓数字。

### 复算与重跑

从仓库根执行 `bun evaluation/http/summary.ts` 可直接复算归档数据，不会启动服务器。输出末尾为本轮 40 行指标，`control` 标记独立对照；`B < A` 是 B 数值较低的轮数，只有耗时指标越低越好。

若要重跑，请使用评估提交 `89e0dc4` 的独立检出目录（合并后的 `master` 另含流生命周期改动，不是本表的 B 版本）。先按文末命令构建并安装独立消费者依赖，确保 PATH 中有 `oha`。以下在 Git Bash 中创建临时副本，仅对副本应用[本轮基线补丁](./design-baseline.patch)，恢复 A 的三个 HTTP 运行时差异文件；B 直接使用此工作树。测量后对 `defineController`、路由构建器和状态选择的修正仅影响静态类型，不纳入运行时补丁。OpenAPI 生成器不在这组基准内。新结果写入临时目录，不覆盖归档。请勿并行构建或压测。

```sh
set -e
HTTP_BASELINE=$(bun -e 'import {mkdtempSync} from "node:fs";import {tmpdir} from "node:os";import {join} from "node:path";console.log(mkdtempSync(join(tmpdir(),"sunx-replay-")).replaceAll("\\","/"))')
cp -R packages/http/{src,index.ts,package.json,tsconfig.json} "$HTTP_BASELINE/"
git -C "$HTTP_BASELINE" apply < evaluation/http/design-baseline.patch
bun -e 'import {symlinkSync} from "node:fs"; import {resolve} from "node:path"; symlinkSync(resolve("packages/http/node_modules"), resolve(Bun.argv[1],"node_modules"), "junction")' "$HTTP_BASELINE"
bun evaluation/http/paired.ts "$HTTP_BASELINE" > "$HTTP_BASELINE/design-ab.jsonl"
bun evaluation/http/paired.ts "$HTTP_BASELINE" > "$HTTP_BASELINE/design-repeat.jsonl"
NATIVE_CONTROL=1 bun evaluation/http/paired.ts "$HTTP_BASELINE" > "$HTTP_BASELINE/design-control.jsonl"
bun evaluation/http/summary.ts "$HTTP_BASELINE"
```

## 上一轮修复后复验（独立工作树）

下文第 1–10 节保留 `f203c20` 的历史测量、问题和当时的示例行号。修复版示例及回归断言已更新。历史评分和五框架对比不代表当前性能；本次只对比同一工作树在快路径调整前后的变化。

| 问题 | 修复后的公开行为与证据 |
|---|---|
| A1/A2 | [contracts.ts](./contracts.ts) 中，两种路由写法的 `id` 都可赋给 `string`；静态路由和静态尾段的拼错键均被拒绝。单路由显式 `validate` 的单 Standard Schema 按转换前类型检查普通返回，错误字段会报 TS2322，运行时负例继续断言 500。本轮扩展到可静态选定的状态映射。仅全局配置或无法选定时仍不收窄。 |
| A3 | [openapi-repro.ts](./openapi-repro.ts) 修复前仅 205 多声明 JSON；修复后 204、205、304 在注入、回环和 OpenAPI 一致无正文，退出 0。显式 `ApiResponse` 不允许给无正文状态附加 Schema。 |
| A4/A5 | `onSettled` 观察最终响应或客户端提前取消，不改变原中间件的抛错语义；`HttpError.toHeaders()` 返回可写副本。见 [收尾测试](../../packages/http/test/on-settled.test.ts) 和 [错误头测试](../../packages/http/test/error-filter.test.ts)。 |
| A6/A7 | [users.ts](./users.ts) 使用 `ApiResponse` 显式声明自定义 400 和下载媒体类型，用 `requireUser` 检查身份状态；[双入口测试](./users.test.ts) 核对实际错误体、附件和每次请求唯一日志。生成器仍不能自动推断任意过滤器代码。 |

### Linux 生产模式与端到端复验

- Linux x86_64，WSL2 `6.6.87.2-microsoft-standard-WSL2`，musl 1.2.6，官方 Bun `1.5.0+9749a871a`。将源码与锁文件复制到独立 Linux 文件系统，不复用 Windows `dist` 或 `node_modules`。38 包构建通过，HTTP 285 项、OpenAPI 148 项通过，均 0 失败。
- [Linux 生产验证](../../packages/http/qa/linux-production.ts) 从新构建的 JS 启动真实子进程，验证四源输入、400 错误顺序、4 个交叠 scope 及逐项销毁、超时 504 与信号取消。先确认在途 Handler 已进入，再发 SIGTERM；新连接看到 503 后才允许在途请求完成。确认在途返回 200、关闭回调仅一次、计数归零、15 秒内正常退出。已接入 [Ubuntu CI](../../.github/workflows/ci.yml)，本地实跑通过；不是托管 CI、生产代理、滚动部署或长时间稳定性的证明。
- Windows `bun run verify`：38 个工作区，1,572 项测试、0 失败，格式、lint、类型和打包消费者验证通过。中英文文档构建 296 页。独立消费者 10 个文件通过类型检查、9 项测试通过；[TS 5.9.3 语言服务](./editor.ts) 移除 26 处预期错误指令后得到 28 条诊断，保留时为 0。
- [消费者映射](./contracts.ts#L33) 显式 `validate` 按 GET 默认 200、POST 默认 201、显式 202 或 400 选中对应 Schema，不把错误 DTO 当作成功值。编译检查转换前输入；[业务测试](./behavior.test.ts#L146) 与 [生成文档检查](./openapi-repro.ts#L38) 分别验证实际注入和 TCP 的输出，包括字符串转数字、状态覆盖以及违反契约时的 500。动态状态、未命中、输入未知、仅全局模式和手写 `Response` 不承诺相同程度的静态保护。

```sh
# Linux，仓库根，已安装 Bun 1.5.0
bun install --frozen-lockfile --ignore-scripts
bun run build
bun check -p packages/http
NODE_ENV=production bun packages/http/qa/linux-production.ts
bun run --cwd packages/http test
bun run --cwd packages/open-api test
```

### 快路径合并与本轮 A/B

相对于本轮开始时包含 A1–A7 修复的快照，五个运行时文件合计 +131/−257，净减 126 行（不计类型、测试、文档）：`matcher.ts` 统一静态分支回溯、参数构造和根通配，未命中时清理最近参数；`route-validator.ts` 复用校验解包与问题累积，省去 `issuesRef`，合并单源参数和查询入口；`input-parsers.ts` 在扫描时记录首个 `+`；`route-compiler.ts` 在选择调用器后统一包裹响应校验；`settlement.ts` 复用中间件最终结算。仍区分原生路由、JS 回退、同步响应和超时，不以统一 Promise 代替它们。

[paired.ts](./paired.ts) 使用 Windows Bun `1.5.0-canary.1+086e1593d` 和 oha 1.15.0。A 为本轮开始的源码快照，B 为当前候选，同一 Core 与 Zod。两批各六轮，逐轮 AB/BA 交错，反转场景顺序，每端独立进程、`NODE_ENV=production`、127.0.0.1 随机端口、HTTP/1.1 Keep-Alive、并发 6。先核对两入口状态、完整正文及基础媒体类型，再每项预热 2,000 次、正式 18,000 次。最终两批共 3,456,000 个正式请求，逐窗口核对状态分布（含预期 400）、传输错误和总字节数。原始记录：[最终第一批](./paired-final.jsonl)、[独立复跑](./paired-final-repeat.jsonl)。

下表 A→B 为 12 轮各列中位数，配对百分比是同一批同一轮 B/A 后取中位数；范围非置信区间。CPU 是服务进程用户与系统时间之和除以请求数。P99 是窗口分位数的中位，不是全请求混合分位数。

| 场景 | RPS A→B | 配对 RPS 比与范围 | CPU µs/请求 A→B | P99 ms A→B |
|---|---:|---:|---:|---:|
| 静态对照 | 15677.5→16691 | 104.79% (81.04–130.65) | 59.90→62.07 | 0.990→0.856 |
| Bun 原生动态 `/p/42` | 15347.5→18183.5 | 108.97% (94.16–140.41) | 65.11→58.60 | 0.957→0.872 |
| JS 回退 `/lookup/42` | 11353.5→13368 | 114.56% (91.49–305.81) | 87.68→77.26 | 1.293→1.165 |
| 参数 + 查询 | 11081.5→12426.5 | 113.59% (92.07–183.64) | 92.02→82.04 | 1.371→1.318 |
| 参数 + 查询 + 头 | 11167.5→11405.5 | 102.31% (85.10–118.66) | 86.81→87.67 | 1.508→1.436 |
| JSON POST 验证 | 10738.5→11193.5 | 99.25% (86.34–148.95) | 93.75→91.15 | 1.442→1.474 |
| 异步中间件 | 16739→16259 | 99.29% (81.73–114.31) | 62.07→66.41 | 0.915→0.883 |
| 预期 400 | 15849.5→16694.5 | 104.03% (70.47–125.84) | 65.11→61.20 | 0.959→0.976 |

微基准按每轮预热 10% 后测 100 万次 JS 匹配、30 万次编码查询解析、10 万次多源 Zod 校验。匹配轮换 128 个参数，后两者使用固定输入；不含 TCP。配对耗时比（越低越好）分别为 **91.65%**（8/12 轮更短）、**97.43%**（8/12）、**98.27%**（7/12）。多源校验单列耗时中位数反而为 1003.50→1010.01 ns，不能据此认定稳定改善。

**不承诺固定提速。** 原生动态路径不经过 JS 匹配器；静态对照也有波动。JS 回退与参数查询的两批配对吞吐比分别是 128.83%/100.37%、122.65%/100.70%。单独复跑时几乎持平，JS 回退 P99 配对比还升到 116.60%。没有删除第一批基线最低 5,248 RPS 的窗口。POST 与异步中间件的合并配对中位数略低于 100%，需在隔离机器上按实际负载复查。保留的收益是减少重复逻辑及对象构造，不能把这些数据当作生产容量。

[探索第一批](./paired-results.jsonl) 和 [探索第二批](./paired-repeat.jsonl) 是较早候选（复用了重复键插入函数、未合并静态匹配分支、未记录 `+` 位置），不计入最终统计。探索期间发现单独提取重复键赋值可能增加解析成本，已撤销。末段参数直取也未表现稳定收益，未保留；`Headers.toJSON()` 改变重复 `Set-Cookie` 的值类型，未采用。

历史复现说明（当时使用 8 场景脚本，当前 `paired.ts` 已扩为 10 场景，不可与该表直接混算）：在当时的独立工作树先构建并安装末尾的消费项目依赖。为避免改动本树，在新临时目录复制 `packages/http` 的 `index.ts`、`src`、`package.json` 和 `tsconfig.json`，将副本 `node_modules` 链接至当前 `packages/http/node_modules`，只在副本里把上述五个运行时文件换回 `f203c20` 版本（均已逐一核实匹配基线）。类型声明变化不会参与本脚本的运行时测量。按下面的命令串行执行两次，分别保存标准输出到新文件；不要用完整旧提交代替增量基线。

```sh
# HTTP_BASELINE 指向上述临时目录内的包，包含 index.ts 和 src/
bun evaluation/http/paired.ts "$HTTP_BASELINE"
```

历史报告与本轮记录均未提交或发布。

## 1. Executive Summary

**综合 7.4/10（67/90）。我愿意在已经选定 Bun、有多业务模块和请求级资源管理需求的团队中试用它，先上线可回滚的内部服务。不会把它直接定为所有团队或关键公网服务的默认框架。**

判断的分界在于是否需要应用容器。一个接口只有几行时，`HttpModule`、Provider 发现和错误过滤器的接线比业务还长；当用户服务同时需要 JWT、角色、参数转换、文档和请求清理时，同一份路由声明就能驱动其中多项工作。测试不用在每个请求里手工组装服务。最值得保留的是这条从 DI、路由到测试和释放的完整路径。

最大的设计成本是**同一项 API 契约要在类型、运行时、扩展包之间分别确认**。给路由加中间件可能使 `id` 退化为可选；响应 Schema 不限制普通 Handler 的返回结构；HTTP 已处理的无正文状态在文档生成器里仍可能带正文。三者不是同一个缺陷，不能靠增加一个泛型一起解决。

本次新写的 8 项正向及行为测试通过（286 个断言）；另有一个独立的失败复现，不能合并成“全部通过”。复跑 9 个官方文件 43 项通过，未宣称全仓覆盖。实测对象是从上述提交本地构建的包入口，不是同版本已发布 tarball。没有修改框架、原断言、根依赖或 CI。

## 2. 评分表（初始消费者评估）

评分口径：5 表示主流程能完成但要大量自建；7 表示常见场景能独立交付、有明确边界；9 要求行为一致、证据充分、迁移成本低。分数是本项目的选型判断，不是测试通过率。九项等权。

| 维度 | /10 | 可核实的依据与扣分原因 |
|---|---:|---|
| Performance | 7.5 | 简单 JSON 与原生处于相同量级，但目录查找对原生的配对中位比仅 75.49%；完整鉴权后仍满足本机验证规模。噪声大，不外推容量。 |
| Developer Experience | 7.5 | 不依赖 Transform 即可使用函数控制器；用户项目 7 条 import 语句，错误、状态和认证仍有接线成本 |
| Type Safety | 7.0 | 校验后输入及键值类型可靠，装饰器拒绝错误路径；响应结构、路径静态尾段和仅配置中间件的重载仍有缺口 |
| API Design | 7.0 | Web Request/Response 透传自然；类型化视图、原始别名、两条异常路径和多个注册形式需要记忆 |
| Practical Features | 8.5 | 实现 10 个业务操作；JWT、限流和 OpenAPI 有可运行的官方组合，持久化与策略仍由应用负责 |
| Architecture | 8.0 | 编译期组装、模块范围和作用域清晰；多执行路径与 Bun 绑定增加变更成本 |
| Extensibility | 8.0 | 标准 Schema、函数中间件、状态键、DI 和路由元数据能共用；全局属性注册和错误扩展点不够局部 |
| Production Readiness | 6.5 | 有取消、超时、排空与清理证据；pre-1.0 不承诺 semver，未验证生产 OS、滚动升级和长时运行 |
| Documentation | 7.0 | 示例可指导组装；OpenAPI README 与生成结果冲突，根 README 数量过期，且默认错误模型需自行校准 |

## 3. 实际使用体验

### 3.1 从使用者视角建立功能地图

参考了[根说明](../../README.md)、[HTTP README](../../packages/http/README.md)、[兼容性说明](../../packages/http/COMPATIBILITY.md)、[路由文档](../../docs/docs/zh/web/controllers-and-routing.md)、[函数示例](../../packages/http/examples/define-controller.ts)、[错误示例](../../packages/http/examples/error-filter.ts)、根及包的 `package.json`、`tsconfig.json`、[入口](../../packages/http/index.ts)、[类型测试](../../packages/http/test/input.test.ts) 和[现有基准](../../packages/http/bench/http-framework.bench.ts)。仓库未发现项目自有 `AGENTS.md`，依赖目录的指令不适用。下列 `src/`、`test/` 相对 `packages/http/`，其余注明仓库相对路径或链接到实验文件。

| 用户动作 | 运行模型与证据 |
|---|---|
| 创建、接线、监听 | `HttpFactory.create` 初始化 Core；`HttpModule.forRoot` 或 `forRootAsync` 提供服务器。`bootstrap()` 可只编译，`listen()` 才占端口。`src/application.ts:222–241,386–449`。配置可由 Core Provider 和异步选项工厂传入。Logger、路由日志和启动横幅不是一个开关。 |
| 注册路由 | `@Controller` + 方法装饰器，或 `defineController` + `r.get/post/...`，均需 Provider；默认沿模块图发现，显式 controllers/gateways 与 modules 范围不能当作追加。`src/routing/discovery.ts:109–190`、`src/server/compiler.ts:221–267`。 |
| 分派请求 | 原生候选进入 `Bun.serve.routes`，其余走 JS 静态表与分段 Trie；字面段优先于参数和通配。HEAD 可回落 GET。`app.inject` 委托 `server.fetch`，不经过 TCP 解析器。`src/server/http-server.ts:220–280,483–520`，`src/routing/matcher.ts:188–333`。 |
| 执行扩展 | 编译阶段组合遥测、可选 Session、显式全局及自动中间件、条目、类、方法；按路径/方法筛选，响应逆序。未匹配时可走全局链。`src/server/compiler.ts:314–352,415–419`。 |
| 输入与输出 | Middleware 收到原始 `HttpContext`。Schema 运行后 Handler 的 `RouteContext` 顶层字段变为输出类型，原请求仍在 `req`。普通对象 JSON、字符串文本、默认 POST 201、空值通常 204；显式 `Response` 直出。`src/routing/types.ts:33–99`、`src/routing/response.ts:101–160`。 |
| 收尾 | 错误映射、超时、Cookie 合并和异步清理由分派及结算协调；停止时等待在途、关闭流和连接，超时再强停。`src/server/http-server.ts:380–416,577–619`。`close()` 与 `await using` 均可使用。 |

### 3.2 实际交付的目录服务

[users.ts](./users.ts) 只导入公开包，使用函数式 Controller 和显式注入。`@sunxjs/auth` 提供 JWT 和角色，`@sunxjs/auth/http` 将元数据和请求会话连接，`@sunxjs/openapi` 自动生成文档，`@sunxjs/http-cors` 和 `@sunxjs/http-rate-limit` 是独立包。第三方 Zod 负责校验，`Bun.password` 负责密码哈希，`Map` 和内存 `File` 是应用自己的存储。HTTP 核心不负责用户表和角色模型。

```ts
r.get("/me", { response: output, responseMode: "validate" }, ctx => ({
  data: view(ctx.get(current)!),
}));
r.delete({ path: "/:id", middleware: [own] }, ctx => ({
  data: { deleted: users.delete(ctx.params.id) },
}));
```

[users.test.ts:4–111](./users.test.ts#L4) 对每种入口分别创建应用、注册和登录，用户及管理员都用本次创建的测试数据。每个请求核对状态、唯一日志 ID 和响应头；非成功分支核对错误封装。

| 操作 | 实测结果 | 写代码时的感受 |
|---|---|---|
| `POST /auth/register`、`/auth/login` | 缺字段 400，注册 201、重复 409；登录 200，取得三段式令牌和 locale Cookie | 注册的默认状态合理；登录需显式 `status: 200`。Schema 输出会 trim 名称。 |
| `GET /users/me`、`GET /users?limit=1` | 未登录 401，成员资料 200，成员访问管理列表 403，管理员 200；limit=0 为 400 | 角色声明直接放在函数路由 `decorators` 上；`z.coerce` 把字符串转换成数值，省掉手写解析。 |
| `PUT/PATCH/DELETE /users/:id` | 先全量替换，再部分更新保留 locale；删除返回 `{data:{deleted:true}}` | 同一个所有权中间件可复用。知道中间件已经写入用户，不等于 TS 知道；需检查或断言。 |
| `POST/GET /users/note` | 1,025 字节对 1,024 字节上限返回 413；小文件 201，附件下载正文 `项目 A` 完全一致 | `z.file()` 与 `limits` 足够做小文件表单。返回原生 `Response` 比发明下载 DSL 更合适。 |
| `GET /users/preferences`、404、文档 | Header、显式传入的 Cookie、状态键和响应 ID 一致；未知路径按统一结构 404；`/openapi.json` 有 7 条业务路径、10 个操作 | 验证了手工传入的 Cookie 与 Set-Cookie，不是假装测试浏览器自动回送。文件、文档不套业务 JSON 外壳。 |

最自然的地方是 `r.post(path, {body}, ctx => …)`、直接返回对象及 `await using`。最费时间的是认证模块要把同一个 realm 传给服务、HTTP 适配器和 Controller，再显式选中中间件；另一个是错误日志，见第 4 节。没有修改 API 或导入私有上下文。项目只监听回环，演示密钥随进程生成，手工启动不预置管理员；测试才注入管理员哈希。单进程内存数据、顺序查邮箱、计数式日志接收器、无持久密钥与撤销策略，均不是上线方案。

### 3.3 异常、并发和恢复性

| 实验位置 | 输入和观察 | 结论 |
|---|---|---|
| [behavior.test.ts:17](./behavior.test.ts#L17) | 将消费者放在生产者前得到应用定义的 409；相同路由中间件对象传两次，轨迹 `+G +C +R +R handler -R -R -C -G`；短路为 202 | 明确的顺序，不自动纠正依赖或消除显式重复。重复装两次可能是有意，不能直接定为 bug。 |
| 同上，双入口 | 同步、异步 Handler 抛 409、422，外层拿到映射响应；中间件抛 418，外层 `await next()` 后代码未运行；下一次请求正常 | 两种抛错来源具有不同的可观察性。 |
| [behavior.test.ts:106](./behavior.test.ts#L106) | JSON 语法错误 400；2,048 字符普通查询完整；`price%` 在两入口均为原文 200；错误响应结构在 validate 模式为 500，默认 strip 剔除额外字段 | `price%` 仅记录现状，不主张必须 400；有界长查询不代表 URL 极限。 |
| [behavior.test.ts:144](./behavior.test.ts#L144) | 同一测试键的 3 次普通请求，配额 2，得到 200/200/429 | 官方扩展可装，未评估跨进程一致性。 |
| [behavior.test.ts:164](./behavior.test.ts#L164) | 模块初始化抛错，已初始化对象记录 `init,destroy`；重复路由在 bootstrap 报 `Route collision: GET /live …`；3 个全新应用各两次 bootstrap、两次 listen、并发 close | 错误可定位到方法和路径，但两个自动生成的名字同为 `LiveController.get`。验证的是重建和幂等，不是 stopped 实例原地重启。 |
| [behavior.test.ts:226](./behavior.test.ts#L226) | 16 个交叠请求逐个对照 ID、状态和销毁；50 ms 超时收到 504 与中止信号，直到显式释放 Handler 才销毁作用域 | 取消是协作式；不能把已经返回 504 当作事务已回滚。 |
| [behavior.test.ts:292](./behavior.test.ts#L292) | 等待 Handler 进入后客户端中止 fetch，`ctx.onAbort` 被调用；关闭后在途为 0 | 验证本机主动取消，不代表所有代理断开或长流背压。 |

只做正常功能边界和受限负载。没有执行攻击性探测、漏洞发现、凭据攻击、恶意输入模糊测试或资源耗尽测试，不给出安全通过结论。

## 4. API 设计问题

以下替代写法是建议，不是现有 API。复杂度和开销指设计取舍，未声称有实测提速。

| 编号、性质 | 当前 API 与实际代价 | 替代方案 | 收益与代价 |
|---|---|---|---|
| A1 类型差异 | `r.get("/items/:id", {middleware:[mw]}, c => c.params.id)` 推成可选；对象式相同参数必选。真实 DELETE 改用对象式才通过 | 保留调用形式，把 Handler 的 Schema 约束和路径泛型拆开，内部以 `Pick<S, Extract<keyof S, keyof RouteSchemas>>` 等方式只投影实际 Schema 键；固定路径不退回任意键 | 调整中间件不应改变参数类型。代价是泛型和声明兼容性测试；动态字符串仍需宽类型。 |
| A2 契约缺口 | `r.get('/declared',{response:result,responseMode:'validate'},()=>({count:'no'}))` 编译成功，实际 500 | 先为单成功 Schema 加可选的严格普通返回值约束，如 `responseMode:'validate', strictResult:true`；优先尝试无需新开关的类型重载。保留明确的 `Response` 与无正文出口 | 提前发现 DTO 漂移；转换 Schema 的输入与输出、状态映射和联合类型不能简单等同。现可 `satisfies z.input<typeof result>`。 |
| A3 已确认的跨包差异 | `r.get('/205',{status:205,response:…},…)` 在 HTTP 无正文，OpenAPI 却声明 `application/json` | 共享无正文判定规则或至少共用契约矩阵；生成时省略 content，显式不合法声明给出定位。现可不为 205 声明响应 Schema | 避免生成客户端尝试读不存在的 JSON；代价是修正存量描述，需核对自动和显式两类来源。 |
| A4 扩展接线 | `ApiError extends ErrorFilter` 负责 Handler 错误；为记下中间件抛错的最终状态，`users.ts:57–69` 还要 catch 并调用同样逻辑 | 在结算后提供可选只读观察点，例如 `onSettled({route,status,durationMs})`，不再允许改响应；已有遥测若能覆盖则优先文档化 | 不要求重排现有错误边界。代价是定义超时、断开、流结束及观察者本身失败语义；没有订阅时不应计时。 |
| A5 类型互操作 | `ctx.json({}, {headers: err.headers})` 在本机 TS2322；实际 `users.ts:29–39` 先用 `super` 映射再取 `Headers` 并重包 | 统一接受 Web `HeadersInit` 子集，或公开 `HttpError` 的规范化 `Headers` 读取方式，明确复制/可写性 | 避免用户强转和重复转换。不能直接收窄所有现有 Bun 输入；只在错误路径转换。 |
| A6 文档边界 | 自定义 400 为 `{error:{status,message}}`，自动文档仍是 `ValidationError`；原生下载只生成 OK。见 [openapi-repro.ts:37](./openapi-repro.ts#L37) | 优先用现有 `ApiResponse`/贡献者显式覆盖；补一个全局错误与二进制响应的工作示例，必要时再加 `validationErrorSchema` 选项 | 自定义过滤器不可静态推断，不宜当作核心 bug。显式配置要持续与实现核对。 |
| A7 使用偏好 | `guard.RequireAuth()`、`HttpAuthModule.forRealm(...)`、`guard.middlewareToken` 分散在 `users.ts:51–56,99–113,158–167`；`ctx.get(current)!` 在多处重复 | 给出一个最小的 `directoryModule()` 配方，应用侧 `requireUser(ctx)` 返回已检查的用户；文档区分自动挂载和手动顺序 | 降低组装成本且不引入另一套插件容器。隐藏过多会使实际顺序不透明，不建议现在扩展核心 DSL。 |

## 5. 类型安全问题

[contracts.ts](./contracts.ts) 是只编译的消费者文件，不能当作运行时示例。`strict`、`noUncheckedIndexedAccess`、`skipLibCheck` 与仓库一致；后者意味着未检验依赖声明内部的全部自洽性。`bun check` 检查完整项目；[editor.ts](./editor.ts) 用 TypeScript 5.9.3 Language Service 检查同一文件，再在内存里去掉指令，逐行核对真实诊断。不是 IDE 人工截图或响应时间测量。

```ts
// 两种形式等价的预期，在此版本不成立。
r.get('/items/:id', { middleware: [actorMiddleware] }, ctx => {
  // @ts-expect-error TS2322: string | undefined 不能赋给 string
  const id: string = ctx.params.id;
  return id;
});
r.get({ path: '/exact/:id', middleware: [actorMiddleware] }, ctx => {
  const id: string = ctx.params.id; // 通过
  return id;
});
```

- **结果**：带指令 0 诊断；移除后 18 处、19 条。不是 18 个框架问题。16 处是对错误使用的有效拒绝或合理收窄，另两处是 A1、A5 的合法意图受阻。`contracts.ts:38–71,90–105` 包含路径拼写、必填正文、Query 转换、Header 视图、跨路由污染、StateKey 值、缺 Handler、非法返回类别、错误 Schema、装饰器关联和同步 `next()`。
- **补全**：`ctx.params.` 给 `id,team`，`ctx.body.` 给 `count,name`，`ctx.query.` 给 `page:number`。`ctx.get(actor)` 是 `{id:string} | undefined`，不会假装所有中间件都必执行。访问静态路径的 `typo` 无命名补全但允许，类型 `string | undefined`。`ctx.` 同时列出原始/验证值、状态、会话、作用域与响应助手，初学者需辨认 `headers` 与 `requestHeaders`、`query` 与 `searchParams`。
- **可通过的错误**：`contracts.ts:82–85` 的响应对象字段错误未被拒；静态路径以及 `/:id/details` 的 `params.typo` 可读。`src/routing/types.ts:15–31` 的递归静态基例引入索引签名；`src/routing/route-builder.ts:52–69` 使用通用 `RouteResult`。`src/types.ts:36` 的 `object` 不承诺响应 DTO 类型。`src/decorators/http-methods.ts:60–67` 检查参数，但返回上界是 `unknown`。
- **可读性**：字段错误 TS2339 很直接。错误函数签名 TS2769 首先显示四个重载；装饰器路径冲突同时报 TS1241 和 TS1270，有效信息是底部缺 `other`。`MetadataEntry<T=any>` 与装饰器参数 `any[]` 在 `src/routing/route-builder.ts:20–28` 是擦除边界，不能据此说整个请求都是 any。测试只在解析生成的动态文档等位置宽化，并用断言核对字段。

## 6. 性能报告

### 6.1 实验设计

Windows 11 Pro x64 10.0.26300，i5-13400、16 逻辑 CPU、63.75 GiB；Bun `1.5.0-canary.1 (086e1593d)`，oha 1.15.0。Hono 5.0.5、Elysia 1.4.34、Fastify 5.12.10、Zod 4.6.7。版本固定在 [package-lock.json](./package-lock.json)。所有横比均在此 Bun 上运行，**没有把 Fastify 的 Bun 兼容层结果当作 Node 性能**。未混入仓库的 AOT 或旧版结果。

- [bench.ts:41–150](./bench.ts#L41) 每个实现每轮独立服务进程，`NODE_ENV=production`、无 Transform、无 CPU 绑核。原生 Bun 用 routes、Hono 用 fetch、Elysia 自带 listen、Fastify 自带 listen。每轮循环移位，五轮各占一次先后位置，奇数索引反转路径。所有进程加载同一份 Zod 和业务函数。未刻意抹平框架内部解析方式或默认响应头差异。
- 横比各注册 6 个场景：文本、普通 JSON、动态参数、读一个查询值、POST JSON 解析、目录查找。最后一项是同一 `Map` 查找、Zod 校验语言和 DTO 映射，不是 JWT 业务链。专测额外注册 500 条静态路由及不同中间件、验证与错误分支，不拿这张路由表直接与其他框架排名。
- 仅向自己启动的 `127.0.0.1:0` 回环服务发送请求。先按预先写定的状态、完整正文、基础媒体类型与中间件头逐项校验。正式负载逐轮核对状态分布、总正文长度与传输错误，不宣称比较了每次请求的每个字节。`/error` 全部应为 409，不当作系统错误。
- 单场景预热 0.4 s，正式 1.5 s，8 个 HTTP/1.1 Keep-Alive 连接、无压缩、无重定向，等待到期前在途完成。用 `oha -c 8 -z 1.5s -w -t 2s --connect-timeout 2s -r 0 --http-version 1.1 --no-tui --disable-compression --output-format json <本轮回环URL>`，POST 另加 `-m POST -T application/json -d '{"name":"Ada"}'`。完整参数由脚本生成。
- 逐轮原始摘要在 [results.jsonl](./results.jsonl)；[summary.ts](./summary.ts) 核对样本数量并汇总。RPS 与各列独立取中位数；延迟是各轮分位数的中位数，不是合并所有请求的分位数。区间为最小到最大，不是置信区间。CPU 为服务进程 `process.cpuUsage()` 增量，100% 相当于一个逻辑核，含调度 oha 的少量开销，不含 oha 本身。Heap/RSS 为每轮场景结束的 MiB，非峰值、非净分配。

### 6.2 HTTP 回环：五个实现

210 个常规窗口（横比 150、专测 60），实际每个 1.5017–1.5428 s，共 **5,477,473** 个正式请求，含 128,362 个预期 409；未出现非预期状态、传输错误或总字节不符。下表的 `directory` 指 `/directory/42?lang=zh`，`q` 指 `/q?q=book`，`p` 指 `/p/42`。单位：延迟 ms；CPU 为百分比与 µs/请求；内存为 Heap Used/RSS MiB。

| 路径 | 实现 | RPS | 五轮范围 | P50/P90/P95/P99 | CPU% | µs/请求 | Heap/RSS |
|---|---|---:|---:|---|---:|---:|---|
| text | Bun | 22387 | 4651–28293 | 0.292/0.563/0.627/0.836 | 97.6 | 45.34 | 2/45.8 |
| text | Sunx | 23667 | 16005–33867 | 0.288/0.545/0.603/0.723 | 101.2 | 44.53 | 3.01/51.76 |
| text | Hono | 19039 | 15856–32089 | 0.339/0.664/0.786/1.078 | 98.7 | 50.99 | 2.09/49.22 |
| text | Elysia | 20752 | 15786–31927 | 0.337/0.57/0.651/0.979 | 98.9 | 47.65 | 3.36/54.5 |
| text | Fastify | 17811 | 12253–25716 | 0.378/0.701/0.815/1.217 | 115.8 | 58.25 | 8.64/77.98 |
| json | Bun | 18908 | 9220–27347 | 0.416/0.579/0.772/1.021 | 99.6 | 52.3 | 2.96/45.28 |
| json | Sunx | 17752 | 14464–31618 | 0.433/0.635/0.839/1.176 | 100 | 53.98 | 4.87/53 |
| json | Hono | 20666 | 14482–27535 | 0.32/0.591/0.668/1.007 | 99.3 | 47.49 | 3.75/50.38 |
| json | Elysia | 15960 | 14300–25408 | 0.451/0.676/0.838/1.208 | 96.4 | 61.89 | 3.35/54.92 |
| json | Fastify | 14459 | 10043–19475 | 0.537/0.752/0.953/1.425 | 100.5 | 72.6 | 9.42/74.44 |
| p | Bun | 16023 | 13998–29258 | 0.444/0.704/0.841/1.139 | 98.5 | 61.47 | 3.79/45.69 |
| p | Sunx | 15012 | 11855–29217 | 0.482/0.718/0.876/1.201 | 98.3 | 65.77 | 4.76/53.54 |
| p | Hono | 15649 | 12900–20790 | 0.43/0.798/0.918/1.298 | 98.7 | 63.04 | 5.46/50.82 |
| p | Elysia | 14303 | 2776–21962 | 0.5/0.786/0.951/1.349 | 96.3 | 66.48 | 3.34/54.12 |
| p | Fastify | 13373 | 12362–20691 | 0.536/0.747/0.97/1.427 | 100.2 | 76.95 | 10.1/74.66 |
| q | Bun | 15694 | 11449–25097 | 0.466/0.664/0.847/1.066 | 100.6 | 64.55 | 4.67/47.34 |
| q | Sunx | 18576 | 14121–24570 | 0.352/0.67/0.765/1.083 | 98.5 | 52.78 | 6.65/54.58 |
| q | Hono | 18065 | 11734–22388 | 0.363/0.695/0.815/1.296 | 98.4 | 55.41 | 4.81/50.96 |
| q | Elysia | 13682 | 4555–24184 | 0.517/0.809/0.986/1.441 | 97.6 | 71.33 | 5.34/55.39 |
| q | Fastify | 13555 | 12551–18400 | 0.546/0.724/0.91/1.282 | 100.3 | 74.46 | 10.66/76.83 |
| post | Bun | 14211 | 12603–26775 | 0.503/0.768/0.943/1.262 | 98.3 | 71.43 | 4.97/49.16 |
| post | Sunx | 17919 | 12691–18830 | 0.377/0.675/0.813/1.22 | 99.3 | 60.39 | 6.05/56.51 |
| post | Hono | 15175 | 7604–18384 | 0.47/0.737/0.969/1.446 | 99.8 | 65.77 | 6.14/51.48 |
| post | Elysia | 14801 | 683–18459 | 0.517/0.798/1.003/1.51 | 98.3 | 65.25 | 7.07/57.77 |
| post | Fastify | 11843 | 9129–15762 | 0.652/1.038/1.253/1.908 | 122.8 | 103.66 | 9.92/83.82 |
| directory | Bun | 24026 | 14108–27930 | 0.275/0.526/0.602/0.831 | 99.4 | 41.79 | 7.26/49.27 |
| directory | Sunx | 17228 | 15038–21083 | 0.373/0.683/0.819/1.228 | 98.5 | 55.81 | 6.84/55.05 |
| directory | Hono | 21151 | 5533–23989 | 0.314/0.596/0.707/0.989 | 100.3 | 52.43 | 3.84/55.2 |
| directory | Elysia | 19401 | 5013–24311 | 0.329/0.641/0.731/1.133 | 98.9 | 55.22 | 10.29/57.66 |
| directory | Fastify | 17516 | 11116–24168 | 0.374/0.728/0.853/1.324 | 106.9 | 57.06 | 9.08/78.25 |

**不由此发布速度榜。** 同机还有开发活动、其他分支切换及类型检查；起止基线为同一提交，没有对整个测量期的构建产物做不可变快照。没有独占机器或测量每个核的调度。Elysia POST 的 683、Bun 文本的 4,651 等低值没有剔除，无法归因到框架。闭环压测在服务停顿时也会降低发压速率，不能推导固定到达率下的排队尾延迟。

| Sunx / 原生，同轮 RPS 比值（%） | 第 1–5 轮 | 配对中位数 |
|---|---|---:|
| text | 119.70 / 82.99 / 97.26 / 344.12 / 105.72 | 105.72 |
| json | 115.62 / 102.50 / 93.89 / 156.88 / 96.08 | 102.50 |
| p | 99.86 / 91.42 / 73.99 / 107.24 / 93.39 | 93.39 |
| q | 97.90 / 111.87 / 91.46 / 123.34 / 126.22 | 111.87 |
| post | 66.92 / 91.78 / 93.01 / 100.70 / 136.05 | 93.01 |
| directory | 75.49 / 75.03 / 99.62 / 71.71 / 107.24 | 75.49 |

每行都跨 100%。例如 JSON 的两个吞吐中位数之比是 93.89%，而先逐轮相除再取中位数是 102.50%。前者和后者回答不同问题；两者都不足以证明优于原生。目录查询有 4/5 轮低于原生，值得在专用机器复测，这比只展示文本响应更能反映选型问题。

### 6.3 Sunx 专测与微基准

同一个含 500 条额外静态路由的服务；单位同上。`mw1`、`mw3` 每层 await 后写一个响应头，`sync3` 也写同样的三个头，允许同步返回。`post` 手动调用 `req.json()`，`validate` 使用完整 Zod 输入管线；两者工作量并非仅差一条类型检查。

| 路径 | RPS | 五轮范围 | P50/P90/P95/P99 | CPU% | µs/请求 | Heap/RSS |
|---|---:|---:|---|---:|---:|---|
| text | 24648 | 15872–29059 | 0.267/0.508/0.576/0.737 | 101 | 42.3 | 14.86/56.22 |
| json | 17244 | 15295–23894 | 0.445/0.636/0.856/1.212 | 98.7 | 57.89 | 11.85/58.48 |
| p | 14618 | 13390–24449 | 0.485/0.785/0.919/1.263 | 98.5 | 67.39 | 10.68/58.56 |
| q | 14602 | 13399–23201 | 0.5/0.739/0.901/1.23 | 100.1 | 69.09 | 11.52/59.72 |
| post | 13544 | 12386–19911 | 0.528/0.814/1.003/1.386 | 101.8 | 76.78 | 13.91/63.77 |
| directory | 13958 | 12318–20535 | 0.499/0.849/0.996/1.428 | 100.9 | 73.68 | 11.57/65.06 |
| validate | 10880 | 7420–15097 | 0.632/1.073/1.286/1.921 | 101.5 | 94.23 | 11.74/66.18 |
| mw1 | 13388 | 9935–21411 | 0.521/0.921/1.043/1.521 | 100.4 | 77.91 | 13.62/60.17 |
| mw3 | 13372 | 12266–20565 | 0.516/0.849/1.01/1.418 | 99.3 | 71.47 | 8.29/62.32 |
| sync3 | 15009 | 13614–20270 | 0.468/0.646/0.851/1.379 | 99.6 | 66.63 | 12.77/60.44 |
| error | 15186 | 12388–22555 | 0.489/0.683/0.876/1.274 | 101.2 | 66.37 | 6.78/63.04 |
| item/499 | 19631 | 11603–23545 | 0.341/0.645/0.741/1.128 | 97.2 | 49.49 | 11.53/59.62 |

微基准在另一进程中串行 `await (await app.inject(path)).text()`，含造请求、匹配、响应和读取；不经过 TCP，不等于纯路由耗时。每路径预热 500、每轮 8,000、五轮，共 400,000 次；仅 GET。JSC `heapStats().objectCount` 为整批末减初，受 GC、统计自身和缓存影响。

| 路径 | µs/次，中位 | 五轮范围 | 每批净对象数差范围 |
|---|---:|---:|---:|
| text | 1.530 | 0.9239–1.9918 | 20–2062 |
| json | 1.109 | 0.8485–1.9752 | 0–35 |
| p | 1.950 | 1.6828–3.5053 | 30–120 |
| q | 1.548 | 1.3877–2.3645 | 28–45 |
| directory | 2.787 | 2.2922–3.124 | 53–158 |
| mw1 | 1.995 | 1.7114–2.3326 | 30–73 |
| mw3 | 2.770 | 1.9851–4.9907 | 78–154 |
| sync3 | 1.767 | 1.5794–3.807 | 61–136 |
| error | 2.511 | 2.2629–7.44 | 45–61 |
| item/499 | 1.299 | 1.034–2.5021 | 32–2071 |

- 第 500 条静态命中没有表现出明显的末尾扫描代价；只测一个位置，不能据此给出复杂度或所有路由分布的结论。动态参数还包含读取和序列化，差值不能全部算给 Trie。
- 同样三个响应头，sync3 的微基准中位数较低，TCP 4/5 轮较高；`src/middleware/compose.ts:35–44,84,132` 可见兼容路径有 `Promise.resolve`。保留显式同步协议，别为了这些数字默认要求所有中间件同时处理两种返回值。单层/三层的 TCP 吞吐近似，不能推出额外两层免费。
- validate 有 4/5 轮低于直接解析，建议首先分离 JSON 解码、验证器、校验视图和序列化成本再决定优化点。`src/context/request-context.ts:375–401` 有预解析正文槽和惰性 query 缓存，不能凭调用次数臆断重复解析。没有逐请求分配跟踪、字符串或闭包采样、数组分配归因及热点类型检查的独立数据，不建议改写这些代码。

### 6.4 真实业务与稳定性

[登录后测试](./directory-bench.ts) 使用上述完整服务，经回环注册登录一次，随后 `GET /users/me`，含 JWT、账户查找、日志计数、CORS 中间件、跳过非认证路径的限流规则、输出 validate 及客户端 JSON 解码。8 个同进程 fetch 工作者，预热 400，每轮 4,000，五轮 20,000 次状态、对象和日志数一致。计时不含注册、密码验证和登录签发；没有数据库、网络日志或磁盘。**不可拿该客户端与 oha 直接相除**。[逐轮数据](./directory-results.json)：

| 轮 | RPS | P50/P90/P95/P99 ms |
|---|---:|---|
| 1 | 16185 | 0.423/0.660/0.794/1.879 |
| 2 | 17463 | 0.404/0.610/0.693/1.791 |
| 3 | 17193 | 0.405/0.659/0.754/1.224 |
| 4 | 12859 | 0.519/0.941/1.238/2.487 |
| 5 | 11833 | 0.541/1.008/1.289/2.497 |
| 中位 | 16185 | 0.423/0.660/0.794/1.879 |

最后两轮下降，不能用中位数替代容量下界。独立稳定性实验改用**不含鉴权**的 `directory`，同一 Sunx 专测服务，32 条回环连接，预热 1 秒、12 个 10 秒 oha 窗口，窗口间重建客户端；1,867,621 个正式请求全部为 200，错误分布为空，结束在途为 0 且再请求成功。

| 窗口 | RPS | P50/P90/P95/P99 ms | Heap/RSS MiB |
|---|---:|---|---|
| 1 | 12192 | 2.626/3.539/3.855/4.808 | 10.50/57.96 |
| 2 | 13128 | 2.264/3.458/3.933/5.495 | 4.48/60.83 |
| 3 | 20146 | 1.483/2.103/2.336/3.155 | 9.59/61.08 |
| 4 | 22834 | 1.287/1.714/1.937/2.612 | 7.26/59.71 |
| 5 | 18390 | 1.589/2.420/2.765/3.729 | 9.20/58.95 |
| 6 | 17821 | 1.695/2.488/2.819/3.844 | 5.76/59.66 |
| 7 | 19773 | 1.442/2.291/2.622/3.588 | 7.99/57.70 |
| 8 | 17692 | 1.681/2.543/2.942/4.101 | 10.23/58.08 |
| 9 | 10506 | 2.010/4.868/10.483/18.963 | 14.63/59.38 |
| 10 | 9895 | 2.821/4.481/5.516/9.011 | 10.31/57.95 |
| 11 | 12248 | 2.404/3.465/3.966/5.216 | 3.66/57.42 |
| 12 | 11884 | 2.457/3.544/4.133/5.832 | 8.78/56.72 |

窗口中位吞吐 15,410；CPU 97.0%，63.62 µs/请求。P99 中位 4.454 ms，最差约 **18.96 ms**。探测后至结束 Heap 4.22→8.78、RSS 55.63→56.72 MiB，期间并非单调增长。本机 `PerformanceObserver.supportedEntryTypes` 仅 mark/measure/resource；未得自然 GC 次数和暂停，未用强制 GC 冒充。没有证据把第 9 窗口抖动归因于 GC、对象池或该框架。**两分钟不是长时间浸泡，32 并发不是高并发上限**；无法排除泄漏，也没有多小时、跨实例、生产 TLS 或负载均衡下的可靠性证明。

## 7. 功能缺失清单

“完整”仅指本项目定义的动作可完成，不代表协议全覆盖或经过安全认证。**实**＝本轮独立执行；**回**＝本轮执行官方回归；**读**＝代码、契约或清单可见而未实测。官方扩展明确单列，不把它们算入 HTTP 核心。

| 能力 | 判断 | 边界与证据 |
|---|---|---|
| Routing、Middleware、Request/Response | 已完整支持 | 实：五种动词、三层组合、状态、返回值、404、500 条额外路由；类型边界见 §5。 |
| Cookie | 已完整支持 | 实：写入和读取偏好；读：签名及 Session 合并契约。非真实浏览器测试。 |
| 文件上传、下载 | 已完整支持小文件；大文件部分支持 | 实：表单、大小限制、附件。`src/validation/input-parsers.ts:266–276` 常规路径先 `formData()` 后检查，不是流式直存。 |
| Streaming、SSE、WebSocket | SSE、WS 已完整支持所测交互；一般流部分支持 | 回：`test/streams.test.ts:201–496`、`test/sse.test.ts`。显式 Response 直出，不能把 SSE 的延迟释放承诺套到任意业务流。 |
| Compression、CORS | 官方扩展可集成 | 读：`middlewares/compress`；实：`middlewares/cors` 在正常 POST 上设置允许来源。未验证完整浏览器预检组合。 |
| Authentication、Authorization | 官方扩展可集成 | 实：`@sunxjs/auth` 的 JWT、角色和应用所有权检查。账户生命周期与密钥管理是应用责任。 |
| Rate Limiting、CSRF、安全头 | 官方扩展可集成 | 实：限流 429；读：`middlewares/csrf`、`middlewares/helmet`。没验证部署策略或防护有效性。 |
| 输入校验、请求大小、文件上传安全 | 输入完整；大小及上传安全部分支持 | 实：Zod、400、413。读：`middlewares/body-limit` 和 multipart 的数量/MIME 选项。内容审查、存储隔离、业务配额可接外部服务。 |
| DI、生命周期、优雅停机 | 已完整支持所测单实例流程 | 实：服务 token、请求 scope、初始化失败、重复关闭；回：在途排空与拒绝新请求 `test/lifecycle.test.ts:72–116`。 |
| Plugin System | 部分支持 | 实：Core Module、Middleware、路由元数据、ErrorFilter 都能扩展；没有在根入口发现通用的运行中热卸载/回滚 API，不建议为此再造宿主。 |
| 配置、Logger | 可由官方包或第三方集成 | 读：Core 选项、`forRootAsync`、`packages/logger`；实：关闭默认 Logger、自写结构化请求日志。没有接真实日志后端。 |
| Error Handling、异常隔离 | 部分支持 | 实：已知状态、过滤器、404 与失败后恢复。中间件异常和 Handler 异常的外层日志不能套同一个假设。 |
| OpenAPI、测试工具 | 文档部分支持；测试已完整支持所测流程 | 实：自动推导多种 Schema 和认证元数据、`inject`、真实端口；A3/A6 有偏差。另有 `@sunxjs/testing`，未使用。 |
| 超时、取消、连接管理、资源释放 | 已完整支持所测 HTTP；生产连接管理部分支持 | 实：504 与资源释放不同步、客户端取消、活动计数；读：`src/server/options.ts:60–61` 默认超时 0、关闭 10 s。代理、背压和外部连接池未测。 |
| 并发安全 | 部分支持 | 实：16 个请求的状态、对象和释放逐一对应；共享 Controller 和业务单例仍由开发者保证正确性。 |
| 可观测性、多实例 | 可集成，部署待验证 | 读：`packages/observability`、`server.reusePort`、可替换存储；无集群一致性结论。内存 store 不等于跨进程共享。 |
| 数据库、缓存、消息系统 | 官方包或第三方可集成 | 读：`packages/sql`、`cache`、`queue` 及 Core Provider；未测试事务、外部故障与重试。 |
| 可替换 HTTP 引擎、部署编排、通用文件扫描 | 所查 HTTP 公开入口未提供；暂不值得内建 | `index.ts:1–180`、`package.json:27–43`；Bun 是定位的一部分，编排和内容扫描有独立系统。 |

**上线前必须补齐**：项目合同与实际响应的快照对照、业务持久化及可恢复部署、目标环境容量和取消验证。**值得由框架补齐**：A1–A5，优先纠正已知不一致。**不建议急做**：内置 ORM、全套身份产品、强制返回信封、第二个插件系统、跨运行时抽象。这些不是此次用户服务的阻塞项。

## 8. 架构风险

1. **共享元数据好用，但跨包容易重复定义语义。** `src/routing/discovery.ts:165–168` 带出 response；`src/validation/response-serializer.ts:542–567` 跳过无正文状态，而 `packages/open-api/src/generate/responses.ts:78,123–149` 单独处理 204/304，没有同样处理 205。实测注入和 TCP 对三者都是 0 字节，只有 205 自动文档声明 JSON。`packages/open-api/README.md:5` 的“只记录显式 @ApiResponse”也与 `/users/me` 实际生成矛盾。根 `README.md:65` 写 36 包，本轮实际构建 38 个。优先用跨包契约样例而非再加说明文字。
2. **多个执行路径换来性能选择，也加重等价性负担。** 分发、原生候选、普通组合、同步和超时结算不是同一个入口。`test/public-api.test.ts:65–96` 限制了内部类外泄，应保留。以两入口加同步/异步、无正文、异常、作用域组成小回归矩阵；不要让业务依赖某一条快路径。
3. **共享状态分三种。** 实验中的账户 Map 是应用状态；`StateKey` 属于请求；`src/context/handler-input.ts:12–35` 的属性注册表和 `src/validation/schema.ts:150–164` 的 vendor 转换器是模块级，后者提供注销。嵌入多个应用时优先局部状态键，集中注册并清理转换器。未观察到本次请求泄漏，不能把共享注册表本身定性为泄漏。
4. **Core 是优势，也是迁移成本。** DI 和模块可替换业务实现，Standard Schema 与适配器可更换验证器；Bun 路由表、WebSocket、生命周期和 `HttpServer` 则不是独立引擎接口。若明年有 Node/边缘迁移要求，应把业务服务与 Controller 分离，不能靠替换一个 Provider 完成迁移。
5. **可观测性应关注完成而不只是返回。** 超时后 Handler 可以继续，作用域释放比客户端看到结果更晚。单看响应延迟和状态码不足以发现后台工作堆积。上线要同时观察活动工作、取消、资源释放时间和错误分类。

## 9. 优先改进路线

优先级针对本轮选型，非漏洞评级。代价为设计估计。P0 不意味着已经发现了线上故障。

| 优先级与事项 | 解决的问题与场景 | 现有替代 | 实现 / 维护 | 性能影响与验收 |
|---|---|---|---|---|
| P0 · 生产接入门槛（使用方） | 关键项目缺目标平台和滚动关闭证据 | 暂限内部灰度、固定版本、保留回退 | 中 / 中 | 离线与预发布成本；在目标 Linux/Bun、持久存储、代理和业务 SLO 下验证持续请求、取消与排空。未确认全局阻断型 HTTP 运行时缺陷。 |
| P1 · HTTP/OpenAPI 无正文对齐（A3） | 生成客户端读 205 的 JSON | 暂不声明 205 输出 Schema | 低 / 低 | 启动期处理；独立复现应退出 0，增加状态映射与显式声明用例。依赖生成客户端的服务上线前必修。 |
| P1 · 路径类型一致性（A1） | 加中间件后 ID 类型丢失、静态尾段拼写错误 | 对象路由、显式 params Schema | 中 / 中 | 仅编译期；两种写法均推导必需 id，精确模板拒绝拼错，动态字符串仍允许索引。 |
| P1 · 单响应返回约束（A2） | DTO 改名编译成功、运行时报错 | `satisfies` + validate + 集成测试 | 中高 / 中高 | 不新增必选运行时校验；保留 Response 透传、转换 Schema 和状态映射。 |
| P1 · 错误与日志观察点（A4/A5） | 401/418 的日志与普通响应路径不同，错误头类型不对齐 | 显式 catch、ErrorFilter、现有遥测 | 中 / 中 | 未订阅避免开销；双入口验证异常、取消、超时各记录一次，保留原头。 |
| P1 · 可执行集成文档（A6/A7） | 认证挂载、默认错误体、文件下载及 OpenAPI 误读 | 应用侧覆盖文档，维护本地样例 | 低 / 中 | 仅 CI 生成和校验；从公共入口启动范例，核对成功、错误与下载，不依赖内部路径。 |
| P2 · 可重复的性能归因 | 当前轮间抖动掩盖了实际开销 | 复用本报告脚本及既有 bench | 中 / 中 | 仅测量成本；固定机器、打散顺序，拆分 query/参数、Zod 与响应阶段，再决定是否优化。 |
| P2 · 局部扩展注册与命名诊断 | 多应用复用、重复实例、同名 Controller 冲突难定位 | 用 StateKey、显式 name、清理注册 | 中 / 中 | 以编译时检查为主；保留显式重复注册，以可选诊断展示来源而非强制去重。 |
| P3 · 多引擎/热卸载 | 仅对特殊宿主、迁移项目有价值 | 隔离业务层、重建应用 | 高 / 高 | 会扩展测试矩阵，运行影响未知；有明确第二个运行时需求前不做。 |

## 10. 最终结论

**选**：Bun 已是生产标准、希望按模块维护的 API 服务、内部后台、需要请求级 DI 和可测生命周期的业务。先让一个可回退模块上线；本轮证据支持进入试点，不支持免验证上线。

**不选**：只是几个转发端点、必须跨边缘/Node/Bun、依赖严格的响应端到端类型、或已有硬性长期 SLO 却不能自行承担运行时及生态验证的项目。

**差异化**：同一组 6 条路由，[bench.ts:41–150](./bench.ts#L41) 中 Hono 直接注册 fetch 路由，Elysia 链式定义并监听，Fastify 注册后 listen；这些需求单看启动语法并不需要 Sunx 的模块层。Sunx 的理由是用已有 Core 统一组织控制器发现、依赖、元数据、校验和资源释放。已有 Hono 中间件栈、偏好 Elysia 链式声明、或依赖 Fastify/Node 生态的团队，不应仅凭本轮吞吐迁移。没有对三者完成等规模的鉴权应用移植，不给生态完整度排名。

**如果我负责下一版本，只优先做五件事**：① 对齐 205 和文档生成；② 固定路由参数推导；③ 对单成功响应增加类型约束；④ 统一错误头与最终状态观察；⑤ 把认证、错误体和下载示例升级为可执行文档。保留 `defineController`、原生 Response、显式同步兼容、按需扩展与 `inject()`，不为小幅不确定的吞吐差异改写 API。

### 复现索引

从仓库根、使用 Git Bash 和现有根依赖运行。新检出先按仓库锁文件安装根依赖。`npm ci` 仅用于这个不在根 workspace 列表里的消费项目，`file:` 指向本次构建；不安装全局工具。基准要求 PATH 已有 oha；`measure` 与 `directory-bench.ts` 会覆盖本目录两份结果文件，重跑前先保留原始数据。不要并行运行两个基准。

```sh
bun run build
npm ci --prefix ./evaluation/http --workspaces=false --legacy-peer-deps --ignore-scripts --no-audit --no-fund
bun check -p evaluation/http --no-pretty
bun evaluation/http/editor.ts
bun test --cwd evaluation/http ./users.test.ts ./behavior.test.ts
bun test --cwd packages/http --preload @sunxjs/transform/preload --timeout 10000 \
  ./test/public-api.test.ts ./test/lifecycle.test.ts ./test/streams.test.ts \
  ./test/sse.test.ts ./test/response-schema.test.ts ./test/sync-fast-path.test.ts \
  ./test/scope-cleanup.test.ts ./test/input.test.ts ./test/error-filter.test.ts
bun evaluation/http/bench.ts probe
bun evaluation/http/bench.ts measure
NODE_ENV=production bun evaluation/http/directory-bench.ts
bun evaluation/http/summary.ts
# 基线的原始复现为非零退出，actual [205]；修复后的工作树应正常退出，另核对错误和下载文档。
bun evaluation/http/openapi-repro.ts
# 可选手工启动；控制台打印随机回环地址，访问 /openapi.json；Ctrl+C 关闭。
bun evaluation/http/users.ts
```

`contracts.ts` 故意含编译期负例，不直接执行。`bun lint --no-script evaluation/http/*.ts` 按仓库配置跳过 15 条需类型信息的规则，严格类型检查单独执行。评估时未提交或推送；未评估远程 CI、已发布包或跨版本兼容性。
