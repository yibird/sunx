# `@sunxjs/rpc`

Sunx 双模式生产级 RPC 包：

1. **零依赖 TypeScript 端到端类型安全 RPC**（`@sunxjs/rpc`）：Standard Schema 输入/输出校验、Unary (`query`/`mutation`) + Server Streaming (`stream`)、`createRpcClient<AppRouter>()` 端到端自动补全、与 `@sunxjs/core` DI 和 `@sunxjs/http` 同端口无缝集成。
2. **Connect & gRPC-Web Protobuf RPC**（`@sunxjs/rpc/connect`）：内置零依赖 Connect/gRPC-Web 协议引擎 + 可选 `@connectrpc/connect` 路由桥接，共享 `@sunxjs/http` 中间件链，显式 `415` 拒绝依赖 HTTP/2 trailers 的原生 `application/grpc`。

运行内置示例：

```bash
bun --cwd packages/rpc example
```
