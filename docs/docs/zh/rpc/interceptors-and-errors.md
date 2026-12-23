# 拦截器、上下文与错误处理

`@sunxjs/rpc` 的拦截器（`RpcInterceptor`）、请求上下文（`RpcCallContext`）与跨协议错误模型在 **TypeScript RPC** 和 **Connect / gRPC-Web** 之间完全统一——只需写一次鉴权、审计或租户逻辑，即可同时保护两种协议。

---

## 1. `RpcCallContext` 全字段详解

每次 RPC 调用都会为拦截器与处理器注入只读上下文 `ctx: RpcCallContext`：

| 字段 / 方法 | 类型 | 说明 |
|---|---|---|
| `ctx.procedure` | `string` | 展平后的完整过程路径（如 `"users.getById"` 或 `"acme.user.v1.UserService/GetUser"`） |
| `ctx.kind` | `"query" \| "mutation" \| "stream"` | 当前过程类型 |
| `ctx.protocol` | `RpcProtocolKind` | 当前传输协议（`"sunx-rpc"` / `"connect"` / `"grpc-web"`） |
| `ctx.request` | `Request` | 底层标准 Web `Request` 对象 |
| `ctx.headers` | `Headers` | 入站请求头 |
| `ctx.responseHeaders` | `Headers` | 出站响应头容器；拦截器或处理器写入的头会自动合并到最终 HTTP Response |
| `ctx.signal` | `AbortSignal` | 聚合了客户端断开、服务端调用超时与优雅停机的协作取消信号 |
| `ctx.scope` | `ScopeContext` | 请求级 `@sunxjs/core` DI 作用域（懒创建；Unary 结束后自动释放，Stream 在流结束后释放） |
| `ctx.meta` | `RpcProcedureMeta` | 当前过程通过 `.meta(...)` 声明的只读元数据字典 |
| `ctx.get(key)` / `ctx.set(key, val)` | 泛型方法 | 读写由 `createRpcStateKey<T>()` 创建的隔离状态键 |
| `ctx.httpContext` | `unknown` | 挂载在 `@sunxjs/http` 中间件链上时透传的原始 `HttpContext`（可选） |

---

## 2. 洋葱拦截器与类型安全状态传递

拦截器签名为 `(ctx: RpcCallContext, next: () => Promise<T>) => Promise<T>`，支持**全局级**（`RpcServerOptions.interceptors`）和**过程级**（`defineProcedure.use(...)`），执行顺序为：**全局拦截器（外→内）→ 过程拦截器（外→内）→ 业务处理器**。

### 示例 1：自定义请求追踪、耗时统计与角色鉴权拦截器

```ts
import {
  createRpcStateKey,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RpcError,
  type RpcInterceptor,
} from "@sunxjs/rpc";

export interface RequestPrincipal {
  readonly userId: string;
  readonly role: "member" | "admin";
}

// 1. 创建基于 Symbol 的强类型状态键，彻底避免字符串键冲突
export const PRINCIPAL_KEY = createRpcStateKey<RequestPrincipal>("rpc:principal");

// 2. 编写认证与耗时统计洋葱拦截器
export const authAndTimingInterceptor: RpcInterceptor = async (ctx, next) => {
  const startedAt = performance.now();

  // 读取过程元数据：若声明 { public: true } 则跳过认证
  if (ctx.meta.public !== true) {
    const authHeader = ctx.headers.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      // 抛出 Unauthenticated，自动映射 HTTP 401 / gRPC code 16
      throw new RpcError(RPC_CODES.Unauthenticated, "Missing bearer token");
    }

    const principal = await verifyAccessToken(authHeader.slice(7));

    // 按过程元数据校验角色
    if (ctx.meta.role && principal.role !== ctx.meta.role) {
      // 抛出 PermissionDenied，自动映射 HTTP 403 / gRPC code 7
      throw new RpcError(RPC_CODES.PermissionDenied, `Role "${String(ctx.meta.role)}" required`);
    }

    // 写入类型化状态，供后续拦截器与过程处理器读取
    ctx.set(PRINCIPAL_KEY, principal);
  }

  // 执行内层拦截器与业务处理器
  const result = await next();

  // 在响应头回写耗时（对 Unary 与 Stream 建立前均生效）
  ctx.responseHeaders.set("x-rpc-duration-ms", (performance.now() - startedAt).toFixed(1));
  return result;
};

// 3. 在路由中使用元数据与状态键
export const adminRouter = defineRpcRouter({
  ping: defineProcedure
    .meta({ public: true })
    .query(() => ({ pong: true })),

  banUser: defineProcedure
    .meta({ role: "admin" })
    .input((raw) => raw as { userId: string })
    .mutation(({ input, ctx }) => {
      // 100% 类型安全读取拦截器写入的主体信息
      const operator = ctx.get(PRINCIPAL_KEY)!;
      return { banned: input.userId, operatorId: operator.userId };
    }),
});
```

:::tip 直接使用 `@sunxjs/auth/rpc` 零样板鉴权

如果项目已使用 `@sunxjs/auth`，无需手写上述鉴权拦截器——直接通过 `@sunxjs/auth/rpc` 的 `createRpcAuth(userAuth)` 即可获得强类型 `meta()` 与 `interceptor()`，并自动对接多账号体系、通配符 RBAC 与 `AsyncLocalStorage` 上下文。详见 [认证与鉴权 · RPC 集成](/auth/rpc-and-stores)。

:::

:::info 流式过程（`stream`）的前置拦截保证

对于 `stream` 过程，输入校验与所有拦截器的 `next()` 前置逻辑均在发送 `200 text/event-stream` 响应头**之前**完成。因此认证失败或参数非法时，客户端会直接收到标准 `401` / `403` / `400` 响应，而不会先建立 SSE 连接再报错。

:::

---

## 3. 跨协议错误体系详解

所有 RPC 异常都归一化为 `RpcError`（及其细粒度子类），并通过两个跨协议结构化属性表达标准状态：

- **`error.rpcCode`**：Connect / gRPC 标准 16 项状态码（来自 `RPC_CODES`）
- **`error.httpStatus`**：对应的 HTTP 状态码（自动映射，也可在构造时覆盖）

### `RpcError` 异常层次

| 错误类 | 默认 HTTP 状态 | 触发场景与关键字段 |
|---|---|---|
| `RpcError` | 按 `rpcCode` 映射 | 所有 RPC 异常的基类（业务显式抛出或未识别异常归一化） |
| `RpcConfigurationError` | 500 | 路由段非法、重名过程、选项非法 |
| `RpcProcedureNotFoundError` | 404 | 调用的过程名不存在（携带 `procedure`） |
| `RpcMethodNotAllowedError` | 405 | HTTP 方法不匹配（如对 `mutation` 发送 `GET`，携带 `method`、`allowed`） |
| `RpcValidationError` | 400 / 500 | 入参 400 / 出参 500 校验失败（携带 `direction`、`issues`） |
| `RpcCodecError` | 400 / 500 | JSON / 自定义 Codec / Protobuf 编解码失败 |
| `RpcPayloadTooLargeError` | 413 | 请求体超过 `maxBodyBytes`（携带 `maxBytes`、`actualBytes`） |
| `RpcTimeoutError` | 504 | 服务端或客户端超时（携带 `timeout`） |
| `RpcUnsupportedProtocolError` | 415 | 收到不支持的 Content-Type，含原生 `application/grpc`（携带 `contentType`） |
| `RpcClosedError` | 503 | 服务端已进入停机排空或已关闭 |
| `RpcClientError` | 503 / 408 | 客户端网络故障、超时或主动取消（携带 `procedure`） |

### `RPC_CODES` 16 项标准状态码映射表

| `RPC_CODES` 常量 | 字符串值 | HTTP 状态 | gRPC 数字码 | 典型场景 |
|---|---|---|---|---|
| `Canceled` | `"canceled"` | 408 | 1 | 客户端主动取消请求 |
| `Unknown` | `"unknown"` | 500 | 2 | 未知错误 |
| `InvalidArgument` | `"invalid_argument"` | 400 | 3 | 参数格式或业务入参非法 |
| `DeadlineExceeded` | `"deadline_exceeded"` | 504 | 4 | 请求处理超时 |
| `NotFound` | `"not_found"` | 404 | 5 | 资源或实体不存在 |
| `AlreadyExists` | `"already_exists"` | 409 | 6 | 资源唯一键冲突 |
| `PermissionDenied` | `"permission_denied"` | 403 | 7 | 已认证但缺少角色或权限 |
| `ResourceExhausted` | `"resource_exhausted"` | 429 | 8 | 限流触发或配额耗尽 |
| `FailedPrecondition` | `"failed_precondition"` | 412 | 9 | 前置业务状态不满足（如重复支付） |
| `Aborted` | `"aborted"` | 409 | 10 | 并发事务冲突中止 |
| `OutOfRange` | `"out_of_range"` | 400 | 11 | 分页或数值越界 |
| `Unimplemented` | `"unimplemented"` | 501 | 12 | 未实现或过程未注册 |
| `Internal` | `"internal"` | 500 | 13 | 服务端内部不可预期故障 |
| `Unavailable` | `"unavailable"` | 503 | 14 | 依赖服务暂不可用或停机中 |
| `DataLoss` | `"data_loss"` | 500 | 15 | 不可恢复的数据损坏 |
| `Unauthenticated` | `"unauthenticated"` | 401 | 16 | 未登录、令牌无效或会话已失效 |
