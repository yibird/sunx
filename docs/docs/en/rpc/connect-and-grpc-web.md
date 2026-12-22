# Connect & gRPC-Web (Protobuf)

For **polyglot microservices** (Go, Java, Rust, Swift, and browsers speaking `.proto` contracts), `@sunxjs/rpc/connect` aligns cleanly with `dunx`'s `@dunx/http/connect` model: serving **Connect** and **gRPC-Web** directly inside `@sunxjs/http`'s `Bun.serve` middleware chain on the same port as REST and WebSockets.

## Rationale for Connect & gRPC-Web

| Protocol | Content-Type | `Bun.serve` Support | Browser Native | Notes |
|---|---|---|---|---|
| **Connect Unary** | `application/json`, `application/proto` | Fully supported | Direct `fetch` / `curl` | Easiest debugging; switch freely between JSON and binary Protobuf |
| **Connect Server Streaming** | `application/connect+json`, `application/connect+proto` | Fully supported | Supported | Standard 5-byte length-prefixed envelopes + `0x02` EndStream frame |
| **gRPC-Web** | `application/grpc-web+proto`, `application/grpc-web+json`, `application/grpc-web-text` | Fully supported | Supported (no Envoy required) | 5-byte envelopes + `0x80` trailer frame (including Base64 text mode) |
| **Native gRPC** | `application/grpc`, `application/grpc+proto` | **Explicit `415`** | Not supported | Native gRPC requires HTTP/2 trailers that `Bun.serve` cannot emit; Sunx explicitly rejects with `415 Unsupported Media Type` |

:::warning Honest 415 Boundary (Never Silently Hangs)

Requests carrying `content-type: application/grpc` or `application/grpc+proto` fail immediately with `RpcUnsupportedProtocolError` (**`HTTP 415 Unsupported Media Type`**), explaining that `Bun.serve` does not emit HTTP/2 trailers and advising callers to use Connect or gRPC-Web.

:::

---

## Two Ways to Wire Connect Services

### Option 1: Zero-Dependency Built-In Engine (`defineConnectService` + `ConnectModule`)

Serve spec-compliant Connect & gRPC-Web unary and server-streaming methods with **zero external packages** (and optionally plug in `@bufbuild/protobuf` `fromBinary` / `toBinary` codecs on any method):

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
          ConnectMiddleware, // Shares port, CORS, logging & tracing with REST!
        ],
        server: { port: 3000 },
      }),
    ],
  }),
);

await app.listen();
```

Test immediately with plain `curl`:

```bash
curl -X POST http://localhost:3000/acme.greeter.v1.GreeterService/SayHello \
  -H "Content-Type: application/json" \
  -d '{"name": "Sunx"}'
# => {"message":"Hello, Sunx!"}
```

### Option 2: Official `@connectrpc/connect` + `.proto` Codegen Bridge

When your team generates services with `buf generate` (`@bufbuild/protoc-gen-es`), install the optional peer dependencies and pass a standard `routes(router)` callback:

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

:::tip Mixing `@bufbuild/protobuf` with the Zero-Dep Engine

You can also pass `fromBinary` / `toBinary` from `@bufbuild/protobuf` directly into `defineConnectService()` methods to combine binary Protobuf wire encoding with Sunx's native `RpcInterceptor`, `RpcObserver`, and `ctx.scope`.

:::

---

## Low-Level Protocol Frame Helpers

`@sunxjs/rpc/connect` also exports spec-compliant framing utilities for tests and custom clients:

- `isNativeGrpcContentType(contentType)`
- `encodeEnvelopeFrame(flags, payload)` / `decodeEnvelopeFrames(bytes)`
- `encodeConnectEndStreamFrame(error?)`
- `encodeGrpcWebTrailerFrame(rpcCode?, message?)` / `decodeGrpcWebTrailers(bytes)`
- `encodeBase64Bytes(bytes)` / `decodeBase64Bytes(bytes)`

## Next Steps

- [Interceptors, Context & Errors](./interceptors-and-errors)
- [Telemetry, Custom Codecs & Testing](./observability-codec-and-testing)
- [Back to Architecture & Quick Start](./)
