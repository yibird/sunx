# 过程定义与路由组织

在 `@sunxjs/rpc` 中，每个远程接口都由不可变构建器 `defineProcedure` 定义，再通过 `defineRpcRouter` 组织为树状命名空间。服务端启动时会自动将路由树预展平为 O(1) 查找表。

---

## 1. 三种过程形态（`query` / `mutation` / `stream`）

| 过程类型 | HTTP 传输方式 | 语义与适用场景 | 约束行为 |
|---|---|---|---|
| **`query`** | 默认 `GET /rpc/<name>?input=<encoded>`（超过 `maxGetUrlLength` 或含大负载自动切 `POST`） | 只读查询、对浏览器/代理缓存友好 | 允许 `GET` 与 `POST` |
| **`mutation`** | 仅 `POST /rpc/<name>`（JSON/Codec 请求体） | 创建、更新、删除等有副作用操作 | 收到 `GET` 时抛出 `RpcMethodNotAllowedError` 并返回 `405 Method Not Allowed` |
| **`stream`** | `POST` 或 `GET`，响应为标准 `text/event-stream`（SSE） | 实时进度、AI 流式生成、日志订阅 | 返回 `AsyncIterable` / `Iterable`，支持客户端 `AbortSignal` 随时中断 |

---

## 2. `defineProcedure` 链式 API 详解

`defineProcedure` 是**不可变（Immutable）**构建器——每次调用 `.input()`、`.output()`、`.meta()` 或 `.use()` 都会返回新的构建器实例，因此你可以安全地提取公共基础过程复用（例如 `protectedProcedure`、`adminProcedure`）。

### 构建器方法一览

| 方法 | 签名 | 说明 |
|---|---|---|
| `.input(schema)` | `input<TSchema>(schema)` | 声明输入校验器（支持 Standard Schema v1 如 Zod/Valibot/ArkType，或纯校验函数 `(raw) => T`）；校验失败抛出 `RpcValidationError` 并返回 `400`（含结构化 `issues`） |
| `.output(schema)` | `output<TSchema>(schema)` | 可选声明输出校验器；确保服务端绝不意外泄露敏感字段（如密码哈希），失败抛出 `RpcValidationError` 并返回 `500` |
| `.meta(record)` | `meta(record)` | 追加过程级只读元数据（多次调用按字段浅合并，供鉴权/限流/审计拦截器读取 `ctx.meta`） |
| `.use(interceptor)` | `use(interceptor)` | 挂载过程级洋葱拦截器（按注册顺序由外向内执行，位于全局拦截器内层） |
| `.query(handler)` | `query(({ input, ctx, signal }) => output)` | 终结构建器，生成 `query` 过程定义 |
| `.mutation(handler)` | `mutation(({ input, ctx, signal }) => output)` | 终结构建器，生成 `mutation` 过程定义 |
| `.stream(handler)` | `stream(async function* ({ input, ctx, signal }) { yield chunk; })` | 终结构建器，生成 `stream` 过程定义 |

### 示例 1：输入/输出校验与可复用基础过程

```ts
import { z } from "zod";
import { defineProcedure, defineRpcRouter, type RpcInterceptor } from "@sunxjs/rpc";

// 定义可复用的过程级审计拦截器
const auditLog: RpcInterceptor = async (ctx, next) => {
  const start = performance.now();
  const res = await next();
  ctx.responseHeaders.set("x-proc-ms", (performance.now() - start).toFixed(1));
  return res;
};

// 基于不可变构建器派生公共基础过程（不会污染原始 defineProcedure）
const adminProcedure = defineProcedure
  .meta({ role: "admin", audit: true }) // 附加元数据供全局鉴权拦截器读取
  .use(auditLog);                       // 所有基于它的过程自动拥有审计头

// 使用 Standard Schema (Zod) 做输入与输出双向校验
const CreateUserInput = z.object({
  name: z.string().min(2, "用户名至少 2 个字符"),
  email: z.string().email("邮箱格式不正确"),
});

// 输出 Schema 会自动过滤掉 passwordHash 等多余字段（或校验结构合法性）
const PublicUserOutput = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});

export const adminUsersRouter = defineRpcRouter({
  createUser: adminProcedure
    .input(CreateUserInput)
    .output(PublicUserOutput)
    .mutation(async ({ input, ctx }) => {
      // 从请求级 DI 作用域解析领域服务（详见服务端挂载章节）
      const repo = await ctx.scope.resolve(UserRepository);
      return repo.create(input);
    }),
});
```

### 示例 2：零第三方校验库——纯函数校验器

如果项目不想引入 Zod，`.input()` 也直接接受纯校验函数（校验失败直接抛错即可）：

```ts
import { defineProcedure, RPC_CODES, RpcError } from "@sunxjs/rpc";

interface PageInput {
  readonly page: number;
  readonly size: number;
}

function parsePageInput(raw: unknown): PageInput {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcError(RPC_CODES.InvalidArgument, "Pagination input must be an object");
  }
  const { page = 1, size = 20 } = raw as Record<string, unknown>;
  if (typeof page !== "number" || page < 1 || typeof size !== "number" || size > 100) {
    throw new RpcError(RPC_CODES.InvalidArgument, "page >= 1 and size <= 100 required");
  }
  return { page, size };
}

export const listOrders = defineProcedure
  .input(parsePageInput) // 自动推导 input: PageInput
  .query(({ input }) => ({
    page: input.page,
    size: input.size,
    items: [],
  }));
```

### 示例 3：服务端流式推送（`stream`）与协作取消

```ts
import { z } from "zod";
import { defineProcedure } from "@sunxjs/rpc";

export const watchTaskProgress = defineProcedure
  .input(z.object({ taskId: z.string() }))
  // stream 处理器返回 AsyncGenerator / AsyncIterable，每 yield 一次向客户端推送一条 SSE 事件
  .stream(async function* ({ input, signal }) {
    for (let percent = 0; percent <= 100; percent += 25) {
      // 当客户端断开、调用 AbortController.abort() 或服务端停机时，signal.aborted 立即变为 true
      if (signal.aborted) {
        return;
      }
      yield {
        taskId: input.taskId,
        percent,
        status: percent === 100 ? ("done" as const) : ("running" as const),
      };
      await Bun.sleep(200);
    }
  });
```

---

## 3. 路由组合与合并（`defineRpcRouter` / `mergeRpcRouters`）

大型项目通常按业务域拆分多个子路由，最后在根部组合：

```ts
import { defineRpcRouter, mergeRpcRouters } from "@sunxjs/rpc";
import { usersRouter } from "./modules/users/router.ts";
import { ordersRouter } from "./modules/orders/router.ts";
import { billingRouter } from "./modules/billing/router.ts";

// 方式一：按命名空间嵌套（展平路径为 "users.*"、"orders.*"）
const coreRouter = defineRpcRouter({
  users: usersRouter,
  orders: ordersRouter,
});

// 方式二：平级合并多个路由树（存在同名顶层键时立即抛出 RpcConfigurationError）
export const appRouter = mergeRpcRouters(
  coreRouter,
  defineRpcRouter({ billing: billingRouter }),
);

export type AppRouter = typeof appRouter;
```

:::warning 路由段命名安全规则

每个路由段名必须匹配 `/^[A-Za-z0-9_-]+$/`，且严禁使用 `__proto__`、`prototype`、`constructor`、`then`、`toJSON`。违反规则会在启动/定义期立即抛出 `RpcConfigurationError`，彻底杜绝原型链污染与 Promise `thenable` 误触发。

:::

### 路由工具函数参考

| 函数 | 说明 |
|---|---|
| `defineRpcRouter(routes)` | 编译并冻结一棵路由树（支持多层嵌套子路由） |
| `mergeRpcRouters(...routers)` | 将多棵路由树合并为一棵新路由树，保留完整端到端类型推导，重名键快速失败 |
| `flattenRpcRouter(router)` | 将路由树展平为 `Map<string, CompiledRpcProcedure>`（键为 `"a.b.c"`），供诊断或自研网关使用 |
| `isRpcProcedure(value)` / `isRpcRouter(value)` | 运行时类型守卫 |
