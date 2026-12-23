# 服务端挂载与类型安全客户端

本章详细说明如何在 `@sunxjs/core` / `@sunxjs/http` 中装配 RPC 服务端，以及如何在前端或微服务调用方使用 `createRpcClient` 发起类型安全的 Unary 与流式调用。

---

## 1. 服务端挂载：`RpcModule` 与 `RpcServer`

### 方式 A：`RpcModule.forRoot`（静态路由 + 运行时 `ctx.scope` 解析）

适合路由树独立定义，处理器在每次请求时通过 `ctx.scope.resolve(Token)` 按需解析业务服务（包括 `scoped` 请求级服务）：

```ts
import { defineModule } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { RpcMiddleware, RpcModule } from "@sunxjs/rpc";
import { UsersModule } from "./modules/users/module.ts";
import { appRouter } from "./router.ts";

const rpcModule = RpcModule.forRoot({
  prefix: "/rpc",                // RPC 路由挂载前缀，默认 "/rpc"
  imports: [UsersModule],        // 声明 ctx.scope 可见的业务模块
  router: appRouter,             // 根路由树
  interceptors: [authInterceptor], // 全局洋葱拦截器（覆盖所有过程）
  maxBodyBytes: 1024 * 1024,     // 请求体上限，默认 1 MiB
  timeout: 15_000,             // 服务端 Unary 超时（毫秒），默认 0（不限）
  shutdownTimeout: 10_000,     // 优雅停机排空等待时长（毫秒）
  exposeInternalErrors: false,   // 生产环境务必保持 false，防止泄露未捕获异常栈
});

const rootModule = defineModule({
  name: "RootModule",
  imports: [
    UsersModule,
    rpcModule,
    HttpModule.forRoot({
      imports: [rpcModule],
      middleware: [
        cors({ origin: "https://app.example.com" }),
        RpcMiddleware,           // 匹配 prefix 时交由 RpcServer 处理，其余继续走 REST Controller
      ],
      server: { port: 3000 },
    }),
  ],
});

const app = await HttpFactory.create(rootModule);
await app.listen();
```

### 方式 B：`RpcModule.forRootAsync`（构造期直接注入业务 Service，最推荐）

如果你不想在每个 handler 里写 `await ctx.scope.resolve(...)`，可以通过 `forRootAsync` 把 `singleton` 服务直接注入路由工厂，处理器内直接闭合调用：

```ts
import { z } from "zod";
import { defineProcedure, defineRpcRouter, RpcModule } from "@sunxjs/rpc";
import { UsersModule, UserService } from "./modules/users/module.ts";

const rpcModule = RpcModule.forRootAsync({
  imports: [UsersModule],        // 必须导入导出 UserService 的模块
  inject: [UserService],         // 按位置注入到 useFactory 参数
  useFactory: (users: UserService) => ({
    prefix: "/rpc",
    timeout: 10_000,
    router: defineRpcRouter({
      users: defineRpcRouter({
        getById: defineProcedure
          .input(z.object({ id: z.string() }))
          .query(({ input }) => users.findById(input.id)),
      }),
    }),
  }),
});
```

### 方式 C：独立 `createRpcServer`（脱离 DI 容器直接使用）

在轻量化脚本、Edge Worker 或自定义 `Bun.serve` 中，可直接实例化 `RpcServer`：

```ts
import { createRpcServer } from "@sunxjs/rpc";
import { appRouter } from "./router.ts";

const rpcServer = createRpcServer({
  prefix: "/rpc",
  router: appRouter,
});

// 1. 直接作为 Bun.serve 的 fetch 处理器
Bun.serve({ port: 3000, fetch: rpcServer.fetch });

// 2. 进程内直接调用 Unary 过程（走完整拦截器与校验，零网络开销）
const health = await rpcServer.call("health");

// 3. 获取零端口内存强类型客户端代理（支持 query / mutation / stream）
const caller = rpcServer.caller({ headers: { authorization: "Bearer dev-token" } });
const user = await caller.users.getById.query({ id: "u-1" });
```

### `RpcServerOptions` / `RpcModuleOptions` 完整配置表

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `router` | `RpcRouter` | **必填** | 通过 `defineRpcRouter()` 构建的路由树 |
| `prefix` | `string` | `"/rpc"` | HTTP 挂载路径前缀（自动规范化首尾斜杠） |
| `codec` | `RpcCodec` | `JsonRpcCodec` | 请求/响应编解码器，可替换为支持 `Date`/`BigInt` 或压缩的自定义实现 |
| `interceptors` | `readonly RpcInterceptor[]` | `[]` | 全局洋葱拦截器，按数组顺序由外向内执行 |
| `observer` / `observers` | `RpcObserver \| readonly RpcObserver[]` | `[]` | 旁路观测器（如 `@sunxjs/observability/rpc` 的 `rpcTelemetry()`），抛错自动隔离 |
| `maxBodyBytes` | `number` | `1_048_576` (1 MiB) | 流式请求体字节上限，超限立即中断读取并抛出 `RpcPayloadTooLargeError`（`413 Payload Too Large`） |
| `timeout` | `number` | `0`（不限） | 单次 Unary 调用超时毫秒数；超时触发 `signal.abort` 并抛出 `RpcTimeoutError`（`504`） |
| `shutdownTimeout` | `number` | `10_000` | `close()` 时等待在途调用与流排空的最长毫秒数 |
| `exposeInternalErrors` | `boolean` | `false` | 是否将未识别的 500 内部异常 `message` 透传给客户端（生产环境保持 `false`） |
| `imports` | `readonly ModuleInput[]` | `[]` | 仅 `RpcModule`：`ctx.scope` 与 `forRootAsync` 可解析的依赖模块 |

---

## 2. 强类型客户端（`createRpcClient<AppRouter>`）

客户端零服务端依赖，可安全运行在 **Browser、Bun、Node.js 与 Deno** 环境中。

### 完整配置示例

```ts
import { createRpcClient, RPC_CODES, RpcClientError } from "@sunxjs/rpc";
import type { AppRouter } from "../server/router.ts";

export const rpc = createRpcClient<AppRouter>({
  // 服务端 RPC 基础路径（含 prefix）
  baseUrl: "https://api.example.com/rpc",

  // 动态请求头：支持静态对象、Headers 或同步/异步工厂函数
  headers: async () => ({
    authorization: `Bearer ${await getFreshToken()}`,
    "x-client-version": "2.1.0",
  }),

  // 客户端默认调用超时（毫秒）；单次调用可覆盖
  timeout: 8_000,

  // query 请求 URL 超过该字符长度时自动降级为 POST 发送，避免 414 URI Too Long（默认 2048）
  maxGetUrlLength: 2048,

  // 可选自定义 fetch（例如注入测试 stub、代理或重试封装）
  fetch: globalThis.fetch,
});
```

### Unary 与 Streaming 调用选项

每次调用最后一个参数可传单次覆盖选项：

```ts
// 1. query 调用：可临时覆盖 headers、timeout 或强制走 POST
const user = await rpc.users.getById.query(
  { id: "u-1" },
  {
    headers: { "x-trace-id": "trace-abc" },
    timeout: 3_000,
    method: "POST", // 显式指定 POST（例如避免敏感参数进入访问日志 URL）
  },
);

// 2. mutation 调用：始终走 POST
const created = await rpc.users.create.mutation(
  { name: "Grace", email: "grace@sunx.dev" },
  { timeout: 10_000 },
);

// 3. stream 调用：通过 AbortController 随时主动断开服务端流
const ac = new AbortController();
setTimeout(() => ac.abort(), 5_000); // 5 秒后主动取消订阅

try {
  for await (const chunk of rpc.tasks.watchProgress.stream({ taskId: "job-1" }, { signal: ac.signal })) {
    console.log(`进度: ${chunk.percent}% (${chunk.status})`);
  }
} catch (err) {
  if (err instanceof RpcClientError && err.rpcCode === RPC_CODES.Canceled) {
    console.log("客户端已主动取消流订阅");
  }
}
```

### `RpcClientOptions` 完整参数表

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `baseUrl` | `string` | **必填** | 服务端 RPC 基地址（如 `"http://localhost:3000/rpc"`） |
| `fetch` | `typeof globalThis.fetch` | `globalThis.fetch` | 底层 HTTP 传输函数 |
| `codec` | `RpcCodec` | `JsonRpcCodec` | 与服务端配套的编解码器 |
| `headers` | `HeadersInit \| (() => HeadersInit \| Promise<HeadersInit>)` | — | 静态或动态公共请求头 |
| `timeout` | `number` | `0`（不限） | 客户端默认单次调用超时毫秒数 |
| `maxGetUrlLength` | `number` | `2048` | `query` 请求自动从 `GET` 切换为 `POST` 的 URL 长度阈值 |
| `queryMethod` | `"GET" \| "POST"` | `"GET"` | 默认查询请求 HTTP 方法（跨域携带自定义 `fetch({ credentials: "include" })` 可通过 `fetch` 选项包装） |
| `onRequest` | `(info: RpcClientRequestInfo) => void` | — | 请求发起前回调（适合埋点与日志） |
| `onResponse` | `(info: RpcClientResponseInfo) => void` | — | 响应返回后回调 |
