# `@sunxjs/rpc` 兼容性契约

## 公共导出入口

- `@sunxjs/rpc`：TypeScript RPC 构建器、`RpcServer`、`RpcModule`、`RpcMiddleware`、`createRpcClient`、类型化错误与标准 RPC 状态码、事件、拦截器、观测器与编解码器。
- `@sunxjs/rpc/connect`：Connect & gRPC-Web 协议适配器、`defineConnectService`、`createConnectHandler`、`connectMiddleware`、`ConnectModule`、原生 `application/grpc` 415 防护与协议工具。
- `@sunxjs/rpc/testing`：`createTestRpcClient()` 与 `verifyRpcCodecContract()`。

## 稳定契约

- 类型化异常体系（`RpcError` 及各子类）与标准 RPC 状态码（`RPC_CODES`）用于调用方 `instanceof` / `rpcCode` 分支判断。
- 标准 RPC 状态码（`RPC_CODES`）与 Connect / gRPC 规范保持 1:1 映射。
- 事件名 `RPC_EVENTS` 与日志 `package: "rpc"` / `event` 字段稳定不变。
