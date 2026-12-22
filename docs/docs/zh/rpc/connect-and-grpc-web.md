# Connect 与 gRPC-Web（Protobuf）

如果你正在构建**跨语言微服务**（例如 Go / Java / Rust / Swift / Web 前端通过 `.proto` 契约互通），`@sunxjs/rpc/connect` 提供了与 `dunx`（`@dunx/http/connect`）一致的协议思路：在现有的 `@sunxjs/http` `Bun.serve` 同端口中间件链上，原生支持 **Connect** 与 **gRPC-Web** 协议。

## 选择 Connect 与 gRPC-Web 的依据

| 协议 | Content-Type | `Bun.serve` 兼容 | 浏览器直连 | 说明 |
|---|---|---|---|---|
| **Connect Unary** | `application/json`、`application/proto` | 原生完全支持 | 直接 `fetch` / `curl` | 调试最友好，JSON 与 Protobuf 二进制随意切换 |
| **Connect Server Streaming** | `application/connect+json`、`application/connect+proto` | 原生完全支持 | 支持 | 标准 5 字节定长信封帧 + `0x02` EndStream 帧 |
| **gRPC-Web** | `application/grpc-web+proto`、`application/grpc-web+json`、`application/grpc-web-text` | 原生完全支持 | 支持（无需 Envoy 代理） | 5 字节帧 + `0x80` Trailer 帧（含 Base64 文本模式） |
| **原生 gRPC** | `application/grpc`、`application/grpc+proto` | **显式返回 `415`** | 不支持 | 原生 gRPC 强依赖 HTTP/2 响应 Trailers，`Bun.serve` 无法发送，因此框架诚实返回 `415 Unsupported Media Type` 并给出明确提示 |

:::warning 诚实的 415 能力边界（绝不静默挂死）

当客户端发送 `content-type: application/grpc` 或 `application/grpc+proto` 时，`ConnectServer` / `ConnectMiddleware` 会立即抛出 `RpcUnsupportedProtocolError` 并返回 **`HTTP 415 Unsupported Media Type`**，在响应体中明确告知调用方改用 Connect 或 gRPC-Web。

:::

---

## 两种使用方式

`@sunxjs/rpc/connect` 同时提供两种接入路径，按团队工具链自由选择：

### 方式一：零第三方依赖内置引擎（`defineConnectService` + `ConnectModule`）

无需安装任何额外 npm 包，即可完整提供符合 Connect 与 gRPC-Web 规范的 Unary 与 Server Streaming 服务（传入可选 `input` / `output` 的 `fromBinary`/`toBinary` 即可无缝对接 `@bufbuild/protobuf` 生成的二进制消息）：

```ts
import { defineModule, Injectable } from "@sunxjs/core";
import { HttpFactory, HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { RPC_CODES, RpcError } from "@sunxjs/rpc";
import {
  ConnectMiddleware,
  ConnectModule,
  defineConnectServerStream,
  defineConnectService,
  defineConnectUnary,
} from "@sunxjs/rpc/connect";

@Injectable()
class GreeterDomainService {
  buildGreeting(name: string): string {
    if (!name.trim()) {
      throw new RpcError(RPC_CODES.InvalidArgument, "name is required");
    }
    return `Hello, ${name}!`;
  }
}

const GreeterDomainModule = defineModule({
  name: "GreeterDomainModule",
  providers: [GreeterDomainService],
  exports: [GreeterDomainService],
});

const connectModule = ConnectModule.forRootAsync({
  imports: [GreeterDomainModule],
  inject: [GreeterDomainService],
  useFactory: (greeter: GreeterDomainService) => ({
    services: [
      defineConnectService({
        typeName: "acme.greeter.v1.GreeterService",
        methods: {
          SayHello: defineConnectUnary<{ name: string }, { message: string }>({
            handler: (req, ctx) => {
              ctx.responseHeaders.set("x-service", "greeter");
              return { message: greeter.buildGreeting(req.name) };
            },
          }),
          StreamGreetings: defineConnectServerStream<{ name: string }, { message: string }>({
            async *handler(req, ctx) {
              for (let i = 1; i <= 3; i++) {
                if (ctx.signal.aborted) return;
                yield { message: `#${i} ${greeter.buildGreeting(req.name)}` };
              }
            },
          }),
        },
      }),
    ],
  }),
});

const app = await HttpFactory.create(
  defineModule({
    name: "Root",
    imports: [
      GreeterDomainModule,
      connectModule,
      HttpModule.forRoot({
        imports: [connectModule],
        middleware: [
          cors({ origin: "*" }),
          ConnectMiddleware, // 挂载在同端口中间件链上，REST/CORS/日志/追踪全部共享！
        ],
        server: { port: 3000 },
      }),
    ],
  }),
);

await app.listen();
```

用普通 `curl` 即可立刻测试 Connect JSON 接口：

```bash
curl -X POST http://localhost:3000/acme.greeter.v1.GreeterService/SayHello \
  -H "Content-Type: application/json" \
  -d '{"name": "Sunx"}'
# => {"message":"Hello, Sunx!"}
```

### 方式二：桥接官方 `@connectrpc/connect` + `.proto` 生成代码

如果团队已有 `.proto` 仓库并使用 `buf generate`（`@bufbuild/protoc-gen-es`），只需按需安装可选 peer 依赖，然后把标准 `routes(router)` 回调传给 `ConnectModule.forRootAsync` 或 `connectMiddleware()` 即可：

```bash
bun add @connectrpc/connect @bufbuild/protobuf
```

```ts
import { ConnectMiddleware, ConnectModule } from "@sunxjs/rpc/connect";
import { UserService } from "./gen/acme/user/v1/user_pb.ts";

const connectModule = ConnectModule.forRootAsync({
  imports: [UsersModule],
  inject: [UserDomainService],
  useFactory: (users: UserDomainService) => ({
    routes(router) {
      router.service(UserService, {
        async getUser(req: { id: string }) {
          return users.findById(req.id);
        },
      });
    },
  }),
});
```

:::tip 与 `@bufbuild/protobuf` 配合零依赖引擎

你也可以在方式一的 `defineConnectService()` 中为方法传入 `fromBinary` / `toBinary`（直接调用 `@bufbuild/protobuf` 的 `fromBinary(GetUserRequestSchema, bytes)` 与 `toBinary(GetUserResponseSchema, msg)`），即可同时获得二进制 Protobuf 支持与 Sunx 原生 `RpcInterceptor`、`RpcObserver` 和 `ctx.scope`。

:::

---

## 协议底层帧工具（用于测试与自研客户端）

`@sunxjs/rpc/connect` 同时导出了所有规范帧工具，方便在 `bun test` 中零外部依赖构造并断言二进制帧：

- `isNativeGrpcContentType(contentType)` — 精准区分原生 `application/grpc*` 与 `application/grpc-web*`
- `encodeEnvelopeFrame(flags, payload)` / `decodeEnvelopeFrames(bytes)` — 5 字节定长信封编解码
- `encodeConnectEndStreamFrame(error?)` — Connect `0x02` 流结束帧
- `encodeGrpcWebTrailerFrame(rpcCode?, message?)` / `decodeGrpcWebTrailers(bytes)` — gRPC-Web `0x80` Trailer 帧
- `encodeBase64Bytes(bytes)` / `decodeBase64Bytes(bytes)` — `application/grpc-web-text` Base64 帧编解码

## 下一步

- [拦截器、上下文与错误处理](./interceptors-and-errors) — 为 TypeScript RPC 与 Connect 统一挂载鉴权拦截器并了解 `RPC_CODES` 与 `RpcError` 异常体系。
- [可观测性、自定义 Codec 与测试](./observability-codec-and-testing) — 接入 `rpcTelemetry()`、`RPC_EVENTS` 与零端口测试。
- [返回架构与快速开始](./)
