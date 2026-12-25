# @sunxjs/http 类型系统独立评审 · Agent B

> **修复分支说明**：下文是 `f203c20` / npm 0.0.4 的历史评审，保留原始分数、行号及反例，非当前分支现状。修复后运行 `bun run build`、`node type-tests/run.mjs` 验收 B01/B03/B04/B05/B10/B11/B15 与显式 validate 的 B06；`regressions.ts` 检查已收紧的类型，`runtime.ts` 核对实际请求。`--gaps` 单独重现非目标的 P2/P3 负例，`--npm` 用旧版作为反向对照，均预期非零。性能仍用 `--perf`。

**合并复测**：合入 `master` 后保留控制器前缀、静态路径封闭键集、按方法选择状态码及受管流支持。B07 的两个负例已移入 `regressions.ts`，前缀改为检查真实参数和拒绝未知键。Bundler 和 NodeNext 均通过；移除预期错误指令后核对了 64 条诊断，另验证 33 次请求和 4 个注册异常。`--gaps` 仍报告 7 条非目标 TS2578。同步中间件与配置的迁移见 `packages/http/COMPATIBILITY.md:36`。

**合并后的性能**：`bun run build` 后运行 `node type-tests/run.mjs --perf`。TS 7.1.2 下，1,000 条普通 / 共享 Zod / 不同参数名路由分别实例化 51,470 / 83,746 / 136,693 次，200 条内联 `validate` 路由为 167,747 次，1,000 条路径联合为 40,129 次。64 个路径参数和补全项检查通过。合并后增加了前缀推导和动态路径等约束，不能直接套用下面分支对照的降幅。

## 合并前类型分支的编译成本复测（`02bd02b`）

**类型实例化减少，检查时间没有一致提速。** A 为已修复上述契约、尚未优化的本地包，B 为本次优化后重建的包，并非拿 npm 旧版作优化基线。HTTP 的 66 个 JS 文件逐字节一致，仅 `routing/types.d.ts` 和 `routing/route-builder.d.ts` 两份声明不同。普通路由共享不依赖状态码的签名；有 Schema 时仅对声明了路径的配置处理回退；路径解析按动态后缀复用结果，尾递归累积键名。

| 消费端场景 | 实例化 A → B | 降幅 | 检查中位数 A → B（ms） | 内存中位数 A → B（K，取整） |
|---|---:|---:|---:|---:|
| 1,000 条普通路由 | 52,661 → 41,283 | 21.6% | 94.5 → 92 | 51,148 → 51,028 |
| 1,000 条共享 Zod 查询 | 92,170 → 73,815 | 19.9% | 141 → 145 | 52,286 → 51,471 |
| 1,000 条共享查询、末尾参数名各异 | 129,133 → 108,780 | 15.8% | 168.5 → 158.5 | 57,039 → 53,765 |
| 200 条内联 `validate` 响应 | 150,397 → 143,633 | 4.5% | 134.5 → 133.5 | 54,359 → 54,177 |

同一消费项目使用 TS 7.1.2、Zod 4.6.7、`@types/bun` 1.5.0，保持依赖、源码及声明路径不变，仅切换两份声明。每组串行 ABBA 四轮，每版 8 次独立 `tsc --extendedDiagnostics`，仅性能探针开启 `skipLibCheck`。共享 Zod 的检查时间范围为 A 128–168 ms、B 124–254 ms；总时间中位数 188 → 194 ms。不能把实例化降幅当成编译加速比或请求延迟改善。相较约束较少的 npm 0.0.4（普通 / 共享 Zod：45,778 / 49,418 次），共享 Schema 仍有额外成本，内联响应校验的收益最小。

**复现合并前的分支数据**：在 `02bd02b` 上执行 `bun run build` 后运行 `node type-tests/run.mjs --perf`。独立打包安装、轮换顺序取 3 次中位数，实例化与表中 B 一致；普通 / 共享 Zod 的检查时间为 114 / 170 ms。1,000 条路径联合从 18,095 降至 13,084 次（−27.7%）。原本 40、48、64 个参数均报 TS5114，现测试至 64 个均通过，同时校验首尾键和封闭键集。1,000 条路由的参数 / 查询热补全中位数为 0.30 / 0.28 ms，补全项核对通过。

---

原始评审基线 `f203c207c61f955f583ef5fd4fd5b878bf4d732f`，评审分支 `eval/http-types`。对象：本地打包产物及 npm `@sunxjs/http@0.0.4`、`@sunxjs/core@0.0.4`。评审阶段只新增 `type-tests/`，未修改框架实现或既有测试。

## 1. Executive Summary

**结论：常规请求输入推导可用，但不建议按现状冻结 1.0 类型契约。** 同一份代码，用户可以拿到精确的 `number`、可选字段和文件补全，也可以在无断言、严格模式下得到根本不存在的方法。最重要的不是再加泛型，而是让同一个值经过校验、存储、中间件和 Handler 后仍与声明一致。

- **先修校验结果。** Schema 成功输出 `undefined` 时，顶层 `params/query/headers` 实际变回原始数据，而 `valid` 为 `undefined`。`body` 对照正常。另有两种普通写法会让 TS 误判是否执行了 Schema：显式标注 `RouteSchemas`，以及按条件传 `undefined`。
- **再修中间件和返回值。** 接受比实际 Context 更窄的参数、同步中间件承诺 `next()` 一定是 Promise、异步或装饰器 Handler 返回 `symbol`，均在消费端编译通过，实际请求均出现 500。
- **保留现有长处。** 函数式路由、Standard Schema 输出推导、TypeBox 解码、DI 元组、保守的可选状态以及 ESM 打包值得保留。未发现常规路由规模下必须重写类型系统的性能证据。

本地包与 npm 包分别跑完 **57 个类型等价/特征断言、39 个带预期诊断的位置（40 条诊断）、37 次请求、4 个注册错误断言**。另有 **23 个更严格的负向用例未被拦截**，两端均只报 23 条 TS2578，保留非零退出码。这些用例包括设计边界，不等于 23 个独立缺陷。按根因与影响归并，并加入运行时反例、误拒与深度边界，共 17 项观察：P0 0、P1 7、P2 7、P3 3。判定：**Request Changes（针对稳定版类型契约）**。

## 2. 评分

评分是本次评审判断，不是测试通过率。9–10 表示本次公开场景基本无阻碍；7–8 表示主路径可靠、存在清晰边界；5–6 表示真实调用需要额外防护。

| 维度 | 评分（0–10） | 依据 |
|---|---:|---|
| 类型推导 | 7 | 直接路由及 Schema 输出准确；前缀、静态后缀、条件配置退化 |
| 类型安全 | 5 | 不用断言即可从有类型的键读到错误值，或写出会返回 500 的回调 |
| 泛型设计 | 7 | 公开泛型少，`const` 元组有效；Schema 是否存在、回调变型和返回值边界处理不足 |
| API 类型体验 | 7 | 函数式调用免手填，装饰器需显式参数；重载错误名长，配置拼错可静默通过 |
| Middleware 类型系统 | 5 | 状态可选性正确；参数可错误收窄，`sync` 与 `next` 可脱节 |
| Schema 类型集成 | 7 | Zod 转换、默认值、联合、异步 Adapter、TypeBox 均可用；B10、B15 阻碍信任输出 |
| 声明文件质量 | 9 | 两种 ESM 解析、无可选验证器根导入及子路径通过，66 个声明一致 |
| 类型编译性能 | 8 | 1,000 条共享 Schema 路由检查中位数 67 ms；极深单路径触及递归限制 |
| 可扩展性 | 7 | DI、状态键、模块合并和适配器易组合；扩展名称与键的关系未静态验证 |

## 3. 类型架构与承诺边界

依据：根 `README.md:77`，`CONTRIBUTING.md:43`，`packages/http/README.md:110,147,218`，`packages/http/COMPATIBILITY.md:7–53`，`docs/docs/zh/web/controllers-and-routing.md:168,291–372`、`middleware-and-errors.md:97`、`file-upload.md:12`。该基线 Git 未跟踪 `AGENTS.md` 或 `CLAUDE.md`。现有 `packages/http/test/input.test.ts:36–64` 主要做单向可赋值检查；`test/sync-fast-path.test.ts:53–74` 检查正常 next 模式；`test/public-api.test.ts:4` 固定运行时名称。单向检查已知字段存在，不能保证未知字段不存在。

```text
公开入口 @sunxjs/http（packages/http/index.ts:1–180）
  defineController({ inject: D, path? }, setup) ── ResolvedDependencies<D> → setup(r, ...deps)
       r.get/post/route(path, S, handler) ── const Path, const S ─┐
  @Get / @Post(path, S) ── 检查已声明的类方法参数 H ────────────┤
                                                            ↓
  RouteParams<Path> ── 原始 params ────────→ RouteContext<S, Path> → handler
  StandardSchemaV1<Input, Output> ─┐             ↑                    │
  SchemaAdapter<T> ────────────────┴→ InferSchemaOutput ────────────────┘
                                     替换四个输入源及 valid；不约束 response
  setup → DefinedController → core providers → HttpModule → HttpFactory.create → HttpApp
  HttpApp.use(...MiddlewareInput) → this；inject(...) → Promise<Response>

运行时（下列实现类/函数非根 API）
  discoverController / joinRoutePath → 编译路由 → RequestContext : HttpContext
    → 全局 → Controller → 方法中间件 → 解析、校验 → HandlerInput → Handler
    → 状态码选择 / 响应处理 → Response → 中间件返回方向
```

- **路由与 Controller。** `packages/http/src/routing/define-controller.ts:63,150–158` 接收依赖元组，`packages/core/src/contracts.ts:193–203` 映射必选与可选依赖。`routing/route-builder.ts:52–121` 的重载从字符串或 `options.path` 捕获方法路径，调用返回相同 Builder。`decorators/http-methods.ts:57–71` 约束 `H` 并返回 `H`，不是为未注解的方法参数做上下文推导。`DefinedController` 是构造签名，不携带路由表。不存在用户示意的 `app.get`。
- **输入。** `routing/types.ts:6–99` 用条件类型提取 Schema **输出**。`RouteContext<"/:id">` 或 `RouteContext<typeof spec, Path>` 在 `HttpContext` 上替换字段。显式路径优先于 `S.path`；声明 `params` Schema 时优先取其输出。没有 Schema 时是路径字符串、`URLSearchParams`、`Headers`，且没有 `body`；`rawParams/searchParams/requestHeaders` 保留原值。`valid` 在 Handler 类型上必有，未声明的源读为 `undefined`。`defineRouteSchemas` 是恒等函数，不负责验证。
- **解析与输出。** `validation/input-parsers.ts:226–289` 按媒体类型解析，表单折叠为字段对象；`validation/route-validator.ts:33–42,185–216` 调用 Standard Schema 或 Adapter。`validation/types.ts:52–81,91–111` 描述输入/输出和路由配置。`response` 是单 Schema 或状态表；`validation/response-serializer.ts:547–581` 与 `server/route-compiler.ts:124–139,220–227` 决定运行时行为。显式 `Response`、SSE、无正文状态有独立语义。不要把 `strip` 当作必定完整验证，或把 `none` 当作返回类型承诺。
- **中间件。** `src/types.ts:37–117`、`src/module.ts:39–77`、`src/application.ts:47–55`：全局、类、方法均接受 `MiddlewareInput`。中间件先看到原始值。`StateKey<T>` 跨层传递类型，`get` 返回 `T | undefined`。`defineContextProperty` 注册运行时 getter，`declare module` 才让 TS 看到属性，作用域覆盖整个编译项目；顺序不改变静态类型。`middlewares/webhook/index.ts:35–46` 也采用此模式。不存在 `next({context})` 类型累积，当前契约不承诺它。
- **扩展与声明。** 公开扩展点为 `HttpModule.forRoot/forRootAsync`、`createSchemaAdapter`、`registerJsonSchemaConverter`、上下文与中间件等，未找到通用 `Plugin` 或承诺从路由表推导客户端类型的公共 API；不因缺少它们扣分。`@sunxjs/http/typebox` 是 `package.json:34–43` 明确导出的可选入口（兼容说明第 53 行也明确，优先于第 9 行“只有包根”概述）。内部 `RequestContext`、`HandlerInput`、`DiscoveredRoute`、`composeMiddleware`、`compileRouteValidator` 不应从应用深导入。

## 4. 类型问题清单与最小复现

P1：稳定发布前应消除的错误承诺或静默误配；P2：局部限制、显式低层入口或重要体验缺口；P3：已有运行时保护或极端规模。以下片段相互独立，省略公共导入。类型复现可使用以下前置声明；请求复现将 `r.*` 放进 `defineController(r => { ... })`，按 `runtime.ts:267–275` 建应用。`gaps.ts` 保存可直接编译的负向版本，`runtime.ts` 保存实际请求与对照。下文 `src/` 均相对 `packages/http/`。

```ts
import { z } from "zod";
import {
  Controller, Get, HttpModule, defineController, defineRouteSchemas, defineContextProperty,
  createMetadataKey, createStateKey, createSchemaAdapter,
  type ControllerRouteBuilder, type HttpContext, type HttpHandler, type HttpMethod,
  type HttpMiddleware, type HttpNext, type RouteParams, type RouteSchemas,
} from "@sunxjs/http";
declare const r: ControllerRouteBuilder;
declare const ctx: HttpContext;
const result = z.object({ id: z.number() });
const num = createStateKey<number>("n");
const mode = createMetadataKey<string>("mode");
```

### B15 · P1 · Schema 成功输出 `undefined` 被当成未声明

```ts
const query = createSchemaAdapter<undefined>(() => ({ value: undefined }));
r.get("/undefined", { query }, c => ({
  actual: typeof c.query, valid: typeof c.valid.query, raw: Object.is(c.query, c.searchParams),
}));
```

**实际 / 预期**：两处类型都精确为 `undefined`；GET 返回 `{actual:"object",valid:"undefined",raw:true}`。`runtime.ts:185–221,354–361` 的多源 POST 用 Zod `transform(() => undefined)` 和 Adapter 交叉验证：前三个顶层字段分别等于原始对象，`valid` 四项均为 `undefined`，顶层 `body` 正确。预期成功输出不被替换。

**根因 / 建议 / 兼容**：`src/context/handler-input.ts:76–91,139–158,228–275` 的 `pRaw/qRaw/hRaw = UNSET` 在显式传 `undefined` 时也应用默认值，getter 因而回退。只让未配置源显式传哨兵，区分“未提供”和“提供了 undefined”；补专用和通用调用路径回归。无需改声明；若应用依赖错误回退，行为会变。

### B10 · P1 · `RouteContext` 对宽化和条件 Schema 作出相反的错误承诺

```ts
const wide: RouteSchemas = { query: z.object({ id: z.coerce.number() }) };
r.get("/wide", wide, c => c.query.get("id"));
const config = (on: boolean) => ({ query: on ? result : undefined });
r.get("/maybe", config(false), c => c.query.id.toFixed());
```

**实际 / 预期**：两段均可编译。`/wide?id=4` 实测 `{id:4}`，没有 `.get`；`/maybe` 实测 `URLSearchParams`，没有 `.id`。请求探针读取 `typeof` 而非调用不存在的方法。预期分别退化为未知/需收窄的值、原始值与输出的联合。`gaps.ts:77–82`，`runtime.ts:73–74,180–184,352–353`。

**根因 / 建议 / 兼容**：`src/routing/types.ts:33–78` 用必有键匹配判断是否声明，用 `NonNullable` 消去可能缺席的分支。共享一个按键区分缺失、可选、必有的输入解析类型，同时用于 `valid`。直接对象用 `satisfies RouteSchemas` 保留具体 Schema，已在 `contracts.ts:148–153` 验证。修复会迫使宽化配置的调用者收窄；普通内联用法应不变。

### B03 · P1 · `HttpMiddleware.handle` 可要求不存在的 Context 字段

```ts
const narrow: HttpMiddleware = {
  handle(c: HttpContext & { required: string }, next) {
    c.required.toUpperCase(); return next();
  },
};
r.get("/narrow", { middleware: [narrow] }, () => "ok");
```

**实际 / 预期**：`strict` 接受；未提供字段时 `/narrow` 为 500。应拒绝依赖更窄输入的回调，或要求显式检查。对照 `app.use((_c: number, next: HttpNext) => next())` 确实报 TS2345。见 `gaps.ts:35–41`、`runtime.ts:58–63,175,348`。

**根因 / 建议 / 兼容**：`src/types.ts:111–117` 使用方法签名，方法参数存在双变例外，函数类型又从方法索引提取。改用函数属性描述输入，并单测对象与函数两种注册形式。收紧会拒绝已有窄参数实现，不能靠全局必填模块合并掩盖。

### B04 · P1 · `sync: true` 仍可显式承诺 `HttpNext`

```ts
const mw: HttpMiddleware = {
  sync: true, handle(_, next: HttpNext) { return next().then(res => res); },
};
r.get("/sync", { middleware: [mw] }, () => "ok");
```

**实际 / 预期**：编译通过；实测 `next() instanceof Promise === false`，调用 `.then` 得 500。`/sync-ok` 直接返回 `next()` 为 200。显式 `HttpMiddleware<true>` 上下文推导能拒绝把返回值直接当 Promise。应让错误的回调签名本身被拒绝。`gaps.ts:42–48`、`middleware.ts:44–55`、`runtime.ts:64–72,238–240,345,349–350`。

**根因 / 建议 / 兼容**：`src/types.ts:109–117` 默认 `boolean`、条件类型分发与方法双变未锁定标记和回调；`src/middleware/compose.ts:68–89,132–137` 的同步分支可直接返回 Response，却有 `as HttpNext`。用按 `sync` 区分的函数属性联合；内部直返链保留 `HttpSyncNext`。既有只接受 Promise 的同步实现需改为 `await next()` 或区分同步结果；不要全链强制创建 Promise。

### B01 · P1 · 函数式 `metadata` 丢失键值对应关系

```ts
r.get("/metadata", { metadata: [[mode, 42]] }, c => {
  const v: string | undefined = c.route.metadata.get(mode);
  return { v, kind: typeof v };
});
```

**实际 / 预期**：路由及 Controller 两处均接受错误值；键声明为字符串，实际读出数字 `42`。应在写入处拒绝。`gaps.ts:25–30`、`middleware.ts:22,103–106`（默认值为 `any`，显式 `MetadataEntry<string>` 拒绝数字）、`runtime.ts:164–168,346`。

**根因 / 建议 / 兼容**：`src/routing/route-builder.ts:20,37,48,138–151` 默认 `MetadataEntry<T = any>`，运行时只校验元组和 symbol，`src/types.ts:19–20` 按键返回 `T`。引入按键推断的条目构造函数或逐项检查只读元组；仅把默认值换成 `unknown` 仍不能建立对应关系。优先增量提供构造器，再收紧裸元组，会影响旧调用。

### B05 · P1 · 路由配置拼错可静默失效

```ts
r.get("/typo", { status: 202, qurey: result }, c => ({ raw: c.query instanceof URLSearchParams }));
defineRouteSchemas({ path: "/x", qurey: result });
r.get("/a", { path: "/b" }, () => "ok");
```

**实际 / 预期**：混有合法键时拼错 `query`、`timeout` 可编译；`/typo` 无 id 仍返回 202、原始查询对象。冲突路径也编译，但注册抛 `conflicts`。应提示未知键、拒绝冲突的字面量路径。`gaps.ts:49–54`、`runtime.ts:177–179,246–252,351`；`contracts.ts:196–197` 使用 `satisfies RouteSchemas` 时得到 TS2561 并建议 `timeout`。

**根因 / 建议 / 兼容**：`src/routing/route-builder.ts:45–69,166–179,223–227` 与 `routing/types.ts:99` 捕获泛型子类型，非精确对象；`validation/schema.ts:60–79` 检查已知字段而非全面拒绝未知字段。先为普通对象推荐 `satisfies`，对声明入口校验多余键，显式路径重载约束 `options.path`；考虑自定义扩展键的迁移，禁止额外键会收紧兼容范围。

### B11 · P1 · 异步和装饰器 Handler 绕过返回值边界

```ts
const bad: HttpHandler = async () => false;
r.get("/async-symbol", async () => Symbol("x"));
@Controller("/decorated") class C { @Get("/symbol") bad() { return Symbol("x"); } }
```

**实际 / 预期**：三者均编译。同步 `HttpHandler = () => Symbol()` 被 TS2322 拒绝，两个 symbol 请求均为 500，异步布尔值则被序列化为 200 `false`。应至少统一同步、异步、类方法的结果集合；是否允许布尔值是设计选择。`contracts.ts:192–195`、`gaps.ts:83–94`、`runtime.ts:76–82,224–225,362–364`。

**根因 / 建议 / 兼容**：`src/types.ts:36` 的 `object` 可容纳任意 Promise，`routing/types.ts:95–97` 和 `route-builder.ts:52–69` 的联合不能检查其履约值；`decorators/http-methods.ts:57–71` 对结果仅要求 `unknown`。`routing/response.ts:145–151` 无法序列化 symbol。用共享的结果检查区分 thenable 与普通数据，检查 `Awaited<R>`，保留 Response、SSE 及空结果；不要递归证明所有对象可序列化。收紧已有类方法/异步方法属于类型破坏性变化。

### B02 · P2 · `StateKey` 约束只覆盖正常写入入口

```ts
ctx.state.set(num, "wrong");
const v: number | undefined = ctx.get(num);
ctx.set<unknown>(num, "wrong");
```

**实际 / 预期**：普通 `ctx.set(num, "wrong")` 报 TS2345，但上述两种写法均能编译；`/state` 用第一种实测字符串。应避免低层写入破坏高层读取假设。`gaps.ts:31–34`、`runtime.ts:169–174,347`。显式宽泛型是主动放宽，不等同于正常调用推导失败。

**根因 / 建议 / 兼容**：`src/types.ts:18,71–75` 的只读属性指向可写 `Map<symbol, unknown>`，键的载荷协变；`context/request-context.ts:413–423` 读取靠 `as T | undefined`。公共视图可改只读并提供明确的原始存储出口；考虑让写入键不变并从键决定值。仅 `NoInfer` 无法消除显式宽化。会影响直接写 Map 的中间件，应分阶段迁移。

### B06 · P2 · Response Schema 有运行时约束，无静态状态码关联

```ts
r.get("/validate", { response: result, responseMode: "validate" }, () => ({ id: "x" }));
r.post("/status", { status: 201, responseMode: "validate",
  response: { 200: z.object({ ok: z.boolean() }), 201: result } }, async () => ({ ok: true }));
```

**实际 / 预期**：均编译，均为 500；同样状态表返回 `{id:1}` 为 201。显式 `ctx.json` 返回 202 原样透传。`gaps.ts:55–66`、`runtime.ts:152–163,226–237,339–344`。兼容说明只承诺运行时策略，故列作类型能力缺口，不判定现有运行时失约。

**根因 / 建议 / 兼容**：`src/validation/types.ts:91–110` 有状态表，但 `routing/route-builder.ts:52–69` 不从它选择返回类型。可先对显式 `validate` 和确定状态提供严格选项，普通返回值对照 Schema **输入**，转换后才是输出；Adapter 只有输出类型时保守处理。保留 `Response` 透传、无正文和 `none`。选择启用基本兼容；全局强制将误拒合法转换。

### B07 · P2 · 静态尾段让路径参数重新接受任意键

```ts
r.get("/:id/detail", c => c.params.typo);
r.get("/health", c => c.params.typo);
```

**实际 / 预期**：二者均编译；`noUncheckedIndexedAccess` 下未知索引是 `string | undefined`，并非 `any`。`/u/2/detail` 实际只有 `id`。对照 `/:id` 未知键报 TS2339。希望已知模板闭合键集合，动态 `string` 才保留字典。`gaps.ts:67–70`、`contracts.ts:73–86`、`runtime.ts` 的 `/u/:id/detail`。

**根因 / 建议 / 兼容**：`src/routing/types.ts:15–25` 递归终止于 `Readonly<Record<string,string>>`，交叉后重开索引。用空键集终止，外层单独处理动态模板；优先修有参数的静态尾段。完全静态路径也可能承载前缀参数，须与 B16 一起处理；`test/input.test.ts:43` 已记录根路径字典行为，不能直接当成未约定的 bug。

### B16 · P2 · 动态 Controller 前缀被类型层丢弃

```ts
defineController("/teams/:team", b => {
  b.get("/members/:id", c => c.params.team);
});
```

**实际 / 预期**：TS2339 拒绝 `team`，同一路由返回整个对象却得到 `{team:"t",id:"4"}`。`contracts.ts:141–146` 是记录误拒的特征测试，不能计成正确拦截；`runtime.ts:242–244` 是对应请求。应同时提示两个键。

**根因 / 建议 / 兼容**：`src/routing/define-controller.ts:150–158` 的前缀为 `string`，Builder 无前缀泛型，而 `routing/discovery.ts:104,156` 实际拼接。只为函数式已知前缀传一个默认可省略的路径参数；动态模块前缀不作虚假承诺。通常增量兼容，但 `keyof` 和显式参数注解可能变化。

### B13 · P2 · `inject` 的普通 Request 被声明为完整 `BunRequest`

```ts
r.get("/raw-read", c => c.req.cookies.get("theme"));
// await app.inject("/raw-read")
```

**实际 / 预期**：严格编译通过；无参静态路由注入时 `typeof req.cookies` 与 `typeof req.params` 都是 `"undefined"`，读取 cookie 返回 500。预期注入提供声明中的能力，或声明反映差异。`exports.ts:23`、`gaps.ts:97–98`、`runtime.ts:222–223,365–366`。只对注入和本次 Bun 版本下结论。

**根因 / 建议 / 兼容**：`src/server/utils.ts:103–110` 创建普通 Request，`server/http-server.ts:227,240,299–307` 断言为 BunRequest 并按需补 params；`src/types.ts:40–41` 没有区别。优先使用 `ctx.cookies`、`ctx.rawParams`；评估注入补齐能力，或对扩展字段作可选声明。前者改变测试行为，后者要求原始请求使用者收窄。

### B14 · P2 · 未匹配请求的 method 不一定是 `HttpMethod`

```ts
const seen: HttpMethod[] = [];
HttpModule.forRoot({ middleware: [(c, next) => {
  seen.push(c.method, c.route.method); return next();
}] });
// 注入 { method: "PROPFIND", path: "/missing" }
```

**实际 / 预期**：路由注册拒绝错误 Method；注入允许扩展方法是有意设计，但全局中间件可把两个 `PROPFIND` 放入仅七个字面量的数组，最终 404。应区分“可注册方法”和“线上收到的方法”。`gaps.ts:99–109` 为穷举映射例；`runtime.ts:33–36,367–368` 用 `app.use` 记录实际值。

**根因 / 建议 / 兼容**：`src/server/types.ts:82–84` 接受字符串，`server/http-server.ts:291–298` 断言为 `HttpMethod`，`server/dispatch.ts:1001–1021` 和 `server/utils.ts:17–30` 继续传递。为 fallback 使用开放方法类型或区分已匹配上下文。会使中间件穷举检查需增加默认分支；不应放宽路由注册。

### B09 · P2 · 异步 Controller setup 到注册时才失败

```ts
defineController(async b => { b.get(() => "ok"); });
```

**实际 / 预期**：编译通过，调用时抛 `setup callback must be synchronous`。`gaps.ts:73–76`、`runtime.ts:253–259`。希望错误出现在 setup 声明处。

**根因 / 建议 / 兼容**：`src/routing/define-controller.ts:150–158,253–257` 以 `void` 接收回调，TS 允许丢弃返回值。可捕获实际返回类型并排除 PromiseLike，保留 `b => b.get(...)` 简写；仅收紧当前本就会运行失败的异步注册。不要把异步 Handler 一并禁掉。

### B08 · P3 · 上下文扩展名冲突只有运行时保护

```ts
defineContextProperty("query", num);
```

**实际 / 预期**：可编译，注册抛 `HttpDefinitionError`；普通 symbol 不是 StateKey，确实被拦截。`gaps.ts:71–72`、`runtime.ts:245`、`middleware.ts:97–102`。建议对已知内建名提示错误，动态重名保留运行时校验。

**根因 / 兼容**：`src/context/handler-input.ts:19–49` 的名称类型是 `string`。如收窄，只排除固定内建集，不能直接排除 `keyof HttpContext`，否则会误拒用户已通过模块合并声明的合法属性。优先级低。

### B12 · P3 · 响应状态表允许无效字面量

```ts
r.get("/bad-status", { response: { 700: result } }, () => ({ id: 1 }));
```

**实际 / 预期**：编译通过，注册时拒绝 `700`。`gaps.ts:95–96`、`runtime.ts:260–266`。期望字面量键获得早期反馈，动态值仍运行时校验。

**根因 / 建议 / 兼容**：`src/validation/types.ts:98` 为数字索引，`validation/schema.ts:80–98` 要求 100–599。可只检查实际声明的字面量键，不为每条路由展开 500 项联合。会收紧无效常量，运行语义无需变化。

### B17 · P3 · 极深单条路径触发 TS5114

```ts
type Deep = RouteParams<"/:p0/:p1/:p2/:p3/:p4/:p5/:p6/:p7/:p8/:p9/:p10/:p11/:p12/:p13/:p14/:p15/:p16/:p17/:p18/:p19/:p20/:p21/:p22/:p23/:p24/:p25/:p26/:p27/:p28/:p29/:p30/:p31/:p32/:p33/:p34/:p35/:p36/:p37/:p38/:p39">;
declare const p: Deep;
const id: string = p.p39;
```

**实际 / 预期**：TS 7.1.2 的独立探针中，33 段通过，40、48、64 段报 `TS5114: Instantiations of type 'ParseRouteParams' appear infinitely circular`。没有测定最小失败阈值。期望可预测地退化，非正常业务发布阻塞。

**根因 / 建议 / 兼容**：`src/routing/types.ts:15–25` 每层交叉并映射，诊断指向该递归类型。先记录边界；如确有生成路由需求，再试键名累积、最后一次映射，并重复基准。设置上限后若回退字典会丢精度，需注明。生成器见 `perf.mjs:102–109`。

## 5. 测试矩阵与发布验证

| 场景 | 结果与证据 |
|---|---|
| 单参数、多参数、通配符、路径联合、只读、未知键 | 常规通过；`contracts.ts:43–54,73–87`。静态尾段、前缀、深层见 B07/B16/B17 |
| Query、Headers、Params | Zod 输出、必填/可选、默认布尔、重复键数组、转换、原始视图通过。`active=false` 得布尔 false；缺 page 返回 400；B10/B15 例外 |
| JSON、表单、上传、媒体类型 | 嵌套数字、默认标签、联合分支、`valid.body`、FormData 文件名与大小、urlencoded 转数字通过。发数字代替字符串或 text 到对象 Schema 均 400。媒体类型由运行时选择，未承诺编译期路由与 Content-Type 联动 |
| Schema 与插件扩展 | Zod 4、异步 Adapter、TypeBox Transform 解码为数字；裸 JSON 不能替代校验器。错误 TypeBox 参数 TS2739、转换器结果 TS2322、模块配置 TS2322。非通用 Plugin 系统 |
| Handler 与 Response | 保留独立函数的具体 Promise 返回值；Builder 注册后无响应映射。`strip` 去额外字段，`none` 保留，`validate` 错误 500、正确 201；显式 Response 202 透传。负例 B06/B11/B12 |
| 多路由与 Controller | 链式方法、单对象 path、装饰器显式参数、`inject` 必选/可选元组、`forRootAsync` 推导通过。错误路径类型 TS1241 + TS1270，错误 DI 类型 TS2769；异步 setup、前缀见 B09/B16 |
| Middleware 链 | `runtime.ts:35–56,299–300` 实测全局 → Controller → 路由读取 7 → Handler → 返回方向，原始三源为字符串值。Handler 同时读到用户及计时状态，未挂载路由无用户。`middleware.ts:24–84` 的可选链、未知属性和只读 getter 符合预期；B01–B04、B08 为边界 |
| 非法调用 | `contracts.ts:185–207`、`middleware.ts:99–114`：方法 TS2820/2769、错泛型 TS2344、非法写入 TS2345、错键/返回 TS2322、`next` 多参 TS2554。另有 `gaps.ts` 23 个未拦截断言，不得合并为全绿 |
| 发布与模块解析 | 根入口无验证器、子路径有 peer、ESM Bundler / NodeNext、`skipLibCheck:false` 均通过。根内部类及错误根适配器 TS2305、深路径 TS2307。B13/B14 是运行时类型边界，不是模块解析失败 |

### 复现命令

从仓库根目录运行，安装仓库锁定依赖后先构建。需要 Node、npm、Bun、npm registry 网络或可用缓存。`run.mjs` 在系统临时目录创建独立 ESM 项目，使用仓库 TypeScript 可执行文件而非 workspace 类型映射，不修改仓库依赖。运行结束删除本次临时目录。

```sh
bun run build
bun run --cwd packages/http typecheck
bun run --cwd packages/http test
node type-tests/run.mjs --contracts --verbose
node type-tests/run.mjs
node type-tests/run.mjs --npm
node type-tests/run.mjs --perf
bun fmt --check type-tests
bun lint type-tests --max-warnings 0
```

- `--contracts`：只执行已观察到的声明与行为断言，当前应为 0；其中含对错误行为的记录，**不是**发布合格证明。`--verbose` 显示移除指令后的完整诊断。`run.mjs:49–72` 保持行号逐项核对文件、行与诊断码。39 个位置中包括 B16 的误拒；装饰器一处产生两条诊断。用例没有 `as any` 或 `@ts-ignore`。
- 默认与 `--npm`：在上述断言后编译 `gaps.ts`，本次均为 **退出 2，23 × TS2578**。行号 25、27、31、33、35、42、49、51、53、55、57、67、69、71、73、78、81、85、91、93、95、97、99。空指令表示调用没有预期错误，不是忽略错误。未来收紧时同步更新记录旧行为的运行时夹具和诊断码，不要把旧行为当作永久验收标准。
- 构建：`scripts/build.ts:152–210` 生成 ESM、声明与 map，改写相对导入。38 个 workspace 构建通过，HTTP 为 66 JS / 66 `.d.ts`。本地使用 `bun pm pack` 对 core/http 打包，独立 npm 安装后核对 core 精确版本、两入口文件、根运行时加载（58 个导出）；另一次直接安装 npm 0.0.4。66 份 HTTP 声明与本地逐个二进制比较均一致，未声称所有 JS 字节一致。
- `packages/http/package.json:26–47,60–70` 声明 `type:module`、根 `types` 与 `./typebox` 各自的 `types/default`，无独立 CJS 声明目标。`dist` 下声明引用相对 `.js`，所测消费不需要导入未发布源码。`dist/src/server/http-server.d.ts:15–18,32–33` 可见 `@internal` 符号成员，非根命名导出；不等于内部子路径公开。未发现所测命名导出缺失。`@types/bun` 在测试项目中显式安装，未测试纯 Node 运行时或 CJS。
- 既有 HTTP 测试 **273 通过 / 0 失败，46 文件**；包脚本 `bun check` 对 204 文件通过。另跑 `node node_modules/typescript/bin/tsc -p packages/http/tsconfig.json --pretty false` 两次均在原有 `packages/http/test/domain-coverage.test.ts:503` 的 ``useValue: { greet: (p: string) => `hi:${p}` }`` 报 TS7023。保留该文件第 433–507 行的 token、Controller、`@Module` 上下文可复核。未定位更小独立触发条件，不能据此归因 HTTP 声明或本次用例。`scripts/run-workspaces.ts:28–42` 的正式类型门禁用的是 Bun，不是这条 tsc 命令。新增目录 fmt、lint 通过，仓库 lint 默认关闭类型感知。

## 6. 类型安全与 API 建议

1. **区分 `any`、`unknown` 和声明失真。** `MetadataEntry[1]` 的 `IsAny` 实测为真（B01）；`InferSchemaOutput` 中作为匹配位的 `any` 未污染所测 Zod 字段。Adapter 原始输入是 `unknown`，可安全收窄。`RouteMethodDecorator` 的 `...args: any[]` 和 WS 装饰器的 `any` 在声明中可见，但未验证其具体调用后果，不当作已证实的 HTTP Handler 泄漏。更危险的是 B10/B15：类型看起来非常具体，值却不对。
2. **优先统一边界而非重写 Builder。** 保留 `RouteContext<S, Path>` 外观，抽出一套“未声明 / 可能声明 / 确定声明”的源类型；中间件采用函数属性与 `sync` 判别；共享有返回值约束的 Handler 签名。`as HttpNext`、`as BunRequest`、`as T | undefined` 分别有 B04、B13、B02 的跨边界实际证据。内部不同视图的强制转换不宜仅按数量判错。
3. **当前用户可操作的写法。** 内联 Schema 或 `satisfies RouteSchemas`，保持路径字面量；用 `ctx.get/set` 代替直接写 `state`，用 `ctx.cookies/rawParams` 代替假设注入请求带有所有 Bun 扩展。同步中间件直接返回 `next()` 或 `await`，不要无条件 `.then()`。对明确的 Zod 响应可自行用 `satisfies z.input<typeof schema>` 检查普通返回对象；保留运行时验证。
4. **不建议**把所有全局、可选及路径裁剪中间件都编码进应用泛型。当前 `T | undefined` 是诚实的默认值。对必须存在的扩展，可增加显式检查并返回已收窄值的访问器。全局声明合并不能证明某条路由执行过中间件。
5. **诊断体验。** 单字段报错能定位 `tags`、`level` 或 `timeout`；`@Get` 参数不匹配会同时展开 TS1241 与 TS1270，`r.route` 报 TS2769 时要看最后一个重载。优先缩短重复的输入视图，避免给每条路由增加状态码大联合。待维护者确认：是否把 `validate` 的静态返回校验设为正式承诺，以及是否保留完全静态路径的字典回退。

## 7. 编译性能与补全

**环境**：Windows 11 Pro x64 10.0.26300，i5-13400，16 逻辑处理器，约 63.75 GiB；Bun `1.5.0-canary.1+086e1593d`（`--revision`），Node `24.14.0`，npm `11.9.0`，TypeScript `7.1.2`，`@types/bun 1.5.0`，Zod `4.6.7`，TypeBox `0.34.52`。

`node type-tests/run.mjs --perf` 在本地 tarball 消费端逐次启动独立 `tsc -p scale.json --extendedDiagnostics --pretty false`；每组 3 轮、轮换次序，表中各列分别取中位数。`strict`、`noUncheckedIndexedAccess`，性能专用配置 `skipLibCheck:true`，和声明正确性测试分开。固定成本组导入 HTTP、Zod 并构造一个共享 Schema；普通路由组也保留此导入，只改变方法调用与查询读取。每条路径形如 `/v37/:team/users/:id`，不使用巨型链式累积类型。

| 场景 | Types | Instantiations | Memory used (K) | Check (ms) | Total (ms) |
|---|---:|---:|---:|---:|---:|
| 空模块 + Bun 类型 | 484 | 0 | 32,284 | 未输出 | 45 |
| 导入 + Schema，无路由 | 632 | 69 | 39,638 | 2 | 58 |
| 100 普通 | 2,667 | 6,178 | 41,182 | 9 | 63 |
| 100 共享 Zod | 2,774 | 7,118 | 41,154 | 10 | 63 |
| 1,000 普通 | 15,267 | 45,778 | 52,363 | 61 | 117 |
| 1,000 共享 Zod | 12,674 | 49,418 | 50,203 | 67 | 119 |

- 1,000 条共享 Zod 的检查样本为 83、67、65 ms，普通为 64、61、59 ms。两组实例化相差 3,640；对比包含用户代码、调用重载和查询方式差异，不能把 6 ms 归因于单个类型。Memory 是编译器报告值，不是系统峰值 RSS。无独立证据说明 Zod 比普通路由更省内存。
- 路径联合探针 100、1,000 项分别 1,895、18,095 次实例化，均通过。单模板 8、16、24、32、33 段通过，40、48、64 段 TS5114（B17）。这两个维度不可混淆。未测 1,000 个互不相同的深层业务 Schema。
- 使用 TS 7 `typescript/sync` 的 `project.languageService.getCompletionsAtPosition`，每种规模新建项目快照，最后一条路由的每个位置调用 11 次，校验完整候选集合，记录首次及后 10 次中位数。**不是**编辑器界面端到端时延，不含项目快照建立；先测 params，query 已共享预热状态。

| 路由数 | `params.` 首次 / 热中位 ms | `query.` 首次 / 热中位 ms | 候选 |
|---:|---:|---:|---|
| 100 | 7.51 / 0.19 | 0.24 / 0.20 | `id, team`；`filter?, page` |
| 1,000 | 6.92 / 0.29 | 0.32 / 0.28 | 相同，未丢失可选标记 |

## 8. 最终结论

1. **生产级？** 作为常规 Bun HTTP 输入推导可以使用；作为可以依赖编译器排除上述错误的稳定契约，尚未达到。无 P0 证据。
2. **成熟？** 字面量路径常规推导、Schema 输出消费、DI、状态可选性、公开声明分发和正常规模的补全。
3. **短板？** 值在校验与原始视图间切换、回调接收能力、返回值边界、元数据关联及路由配置精确性。
4. **正式发布前？** 先处理 B15/B10，随后 B03/B04、B01、B05、B11；把实际反例转为正反对照回归。B13、B14 至少应明确注入和未匹配请求的类型差异。
5. **后续？** 逐步迁移 B02，按真实使用需求提供 B06 严格模式与 B07/B16 前缀组合；B08/B09/B12 的早期诊断和 B17 深路径优化可独立推进。
6. **重设计？** 只值得局部调整 Schema 源视图、Middleware 回调和共享返回契约。没有证据支持改为全应用累积泛型或重写路由注册模型。

覆盖限制：本次验证 HTTP 公共消费路径及指定扩展；未对真实 TCP、SSE/WS、全部第三方中间件、Valibot/ArkType、旧 TS 版本或不同 Bun 版本作等价性断言。未运行全仓 `verify`，未修改框架或发布包。
