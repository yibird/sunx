# 拦截器、可观测性与自定义扩展

`@sunx/rpc` 的拦截器、观测器、错误码与事件体系在 **TypeScript RPC** 与 **Connect / gRPC-Web** 之间完全统一——只需编写一次鉴权、审计或监控代码，即可同时保护两种 RPC 协议。

---

## 1. 洋葱拦截器（`RpcInterceptor`）与类型安全上下文状态

`RpcInterceptor` 同时支持**全局级**（`RpcServerOptions.interceptors`）和**过程级**（`defineProcedure.use(...)`），按由外向内的洋葱顺序执行，且覆盖 Unary 与 Server Streaming。

借助 `createRpcStateKey<T>()`，拦截器可以将鉴权解析出的用户主体安全传给业务处理器，零字符串键冲突：

```ts
import {
  createRpcStateKey,
  defineProcedure,
  defineRpcRouter,
  RPC_CODES,
  RpcError,
  type RpcInterceptor,
} from "@sunx/rpc";

export interface AuthPrincipal {
  readonly userId: string;
  readonly role: "user" | "admin";
}

export const AUTH_PRINCIPAL = createRpcStateKey<AuthPrincipal>("rpc:auth-principal");

/** 全局认证与角色拦截器：依据过程 meta 自动鉴权 */
export const authInterceptor: RpcInterceptor = async (ctx, next) => {
  if (ctx.meta.public === true) {
    return next();
  }

  const header = ctx.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) {
    throw new RpcError(RPC_CODES.Unauthenticated, "Missing bearer token");
  }

  const principal = await verifyJwt(header.slice(7));
  if (ctx.meta.role && principal.role !== ctx.meta.role) {
    throw new RpcError(RPC_CODES.PermissionDenied, "Insufficient permissions");
  }

  ctx.set(AUTH_PRINCIPAL, principal);
  const startedAt = performance.now();
  const result = await next();
  ctx.responseHeaders.set("x-rpc-duration-ms", (performance.now() - startedAt).toFixed(1));
  return result;
};

export const adminRouter = defineRpcRouter({
  // 公开过程跳过鉴权
  status: defineProcedure
    .meta({ public: true })
    .query(() => ({ ready: true })),

  // 管理员过程自动校验 role === "admin"
  banUser: defineProcedure
    .meta({ role: "admin" })
    .input((v) => v as { userId: string })
    .mutation(({ input, ctx }) => {
      const operator = ctx.get(AUTH_PRINCIPAL)!;
      return { banned: input.userId, by: operator.userId };
    }),
});
```

:::tip 流式调用的前置鉴权保证

在 `stream` 过程中，输入校验与拦截器会在返回 `200 text/event-stream` 响应头**之前**执行。因此当 `authInterceptor` 抛出 `Unauthenticated` 时，客户端会直接收到标准 HTTP `401` 错误，而不是先建立 SSE 流再报错。

:::

---

## 2. 接入可观测性（`@sunx/observability/rpc`）

使用 `@sunx/observability/rpc` 提供的 `rpcTelemetry(telemetry)`，一行即可把 TypeScript RPC 与 Connect/gRPC-Web 的调用次数、错误率、P99 耗时与流式 chunk 数桥接到 Prometheus `/metrics` 或 OpenTelemetry（严格遵循低基数原则，绝不把业务参数写进指标标签）：

```ts
import { createPrometheusTelemetry } from "@sunx/observability/prometheus";
import { rpcTelemetry } from "@sunx/observability/rpc";
import { RpcModule } from "@sunx/rpc";

const telemetry = createPrometheusTelemetry({ prefix: "myapp" });

const rpcModule = RpcModule.forRoot({
  router: appRouter,
  observer: rpcTelemetry(telemetry, {
    attributes: { service: "order-api" },
  }),
});
```

上报的标准指标：

| 指标名 | 类型 | 标签（低基数） | 说明 |
|---|---|---|---|
| `rpc.server.calls` | Counter | `rpc.system`、`rpc.method`、`rpc.kind`、`rpc.outcome`、`rpc.status_code?`、`error.code?` | 所有 RPC Unary 与 Stream 调用总数 |
| `rpc.server.errors` | Counter | 同上 | 仅 `outcome === "error"` 时递增 |
| `rpc.server.duration` | Histogram (ms) | 同上 | 调用或流总耗时分布 |
| `rpc.server.stream.chunks` | Counter | 同上 | 流式过程累计下发数据块条数 |

同时，`RpcModule` 与 `ConnectModule` 会自动通过 `@sunx/core` `EVENT_BUS` 发布 6 类冻结事件（`RPC_EVENTS`）：

`rpc.call.started`、`rpc.call.completed`、`rpc.call.failed`、`rpc.stream.started`、`rpc.stream.completed`、`rpc.stream.failed`。

---

## 3. 自定义 `RpcCodec` 与契约测试（`@sunx/rpc/testing`）

默认的 `JsonRpcCodec` 覆盖绝大多数 JSON 场景。若需要无损传输 `Date` / `BigInt` / `Map` / `Set`，或对大负载启用 Gzip 压缩，只需实现 4 个成员的 `RpcCodec` 接口，并用 `@sunx/rpc/testing` 的 `verifyRpcCodecContract()` 一键验证往返合规性：

```ts
import { RpcCodecError, type RpcCodec } from "@sunx/rpc";

/** 示例：在 JSON 上保留 Date 类型的轻量自定义 Codec */
export class DateAwareJsonCodec implements RpcCodec {
  readonly name = "date-json";
  readonly contentType = "application/vnd.sunx.date+json";

  encode(value: unknown): string {
    return JSON.stringify(value, (_key, val) =>
      val instanceof Date ? { __sunxDate: val.toISOString() } : val,
    );
  }

  decode(raw: string | Uint8Array): unknown {
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    try {
      return JSON.parse(text, (_key, val) => {
        if (val && typeof val === "object" && "__sunxDate" in val) {
          return new Date((val as { __sunxDate: string }).__sunxDate);
        }
        return val;
      });
    } catch (error) {
      throw new RpcCodecError("Invalid DateAwareJson payload", { cause: error });
    }
  }
}
```

在 `bun test` 中运行官方契约测试：

```ts
import { test } from "bun:test";
import { verifyRpcCodecContract } from "@sunx/rpc/testing";
import { DateAwareJsonCodec } from "./date-codec.ts";

test("DateAwareJsonCodec satisfies @sunx/rpc codec contract", () => {
  verifyRpcCodecContract(new DateAwareJsonCodec());
});
```

---

## 4. 错误码段与标准跨协议状态码参考

### 机器可读错误码（`RPC_ERROR_CODES`，`SXP12000`–`SXP12010`）

| 常量 | 编号 | HTTP 状态 | 触发场景 |
|---|---|---|---|
| `RPC_ERROR_CODES.Rpc` | `SXP12000` | 按 `rpcCode` 映射 | 业务显式抛出 `new RpcError(RPC_CODES.*, ...)` 或未识别内部异常 |
| `RPC_ERROR_CODES.Configuration` | `SXP12001` | 500 | 路由段非法、重复过程名或模块选项非法 |
| `RPC_ERROR_CODES.ProcedureNotFound` | `SXP12002` | 404 | 目标过程不存在 |
| `RPC_ERROR_CODES.MethodNotAllowed` | `SXP12003` | 405 | HTTP 方法与过程类型不匹配（如对 mutation 发 GET） |
| `RPC_ERROR_CODES.Validation` | `SXP12004` | 400 / 500 | 输入（400）或输出（500）Schema 校验失败，附 `issues` |
| `RPC_ERROR_CODES.Codec` | `SXP12005` | 400 / 500 | Codec 或 Protobuf 编解码失败 |
| `RPC_ERROR_CODES.PayloadTooLarge` | `SXP12006` | 413 | 请求体超过 `maxBodyBytes` |
| `RPC_ERROR_CODES.Timeout` | `SXP12007` | 504 | 服务端或客户端调用超时 |
| `RPC_ERROR_CODES.UnsupportedProtocol` | `SXP12008` | 415 | 收到不支持的 Content-Type（含原生 `application/grpc`） |
| `RPC_ERROR_CODES.Closed` | `SXP12009` | 503 | 服务端已进入停机排空或关闭状态 |
| `RPC_ERROR_CODES.ClientTransport` | `SXP12010` | 503 / 408 | 客户端网络异常、连接断开或主动取消 |

### 标准跨协议状态码（`RPC_CODES`）

`RPC_CODES` 与 Connect / gRPC 规范 16 项状态码保持 1:1 映射：
`canceled`（408 / gRPC 1）、`unknown`（500 / 2）、`invalid_argument`（400 / 3）、`deadline_exceeded`（504 / 4）、`not_found`（404 / 5）、`already_exists`（409 / 6）、`permission_denied`（403 / 7）、`resource_exhausted`（429 / 8）、`failed_precondition`（412 / 9）、`aborted`（409 / 10）、`out_of_range`（400 / 11）、`unimplemented`（501 / 12）、`internal`（500 / 13）、`unavailable`（503 / 14）、`data_loss`（500 / 15）、`unauthenticated`（401 / 16）。

## 下一步

- [架构与 TypeScript 端到端 RPC](./)
- [Connect 与 gRPC-Web (Protobuf)](./connect-and-grpc-web)
