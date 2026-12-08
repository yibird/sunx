# `@sunx/rpc` 兼容性契约

## 公共导出入口

- `@sunx/rpc`：TypeScript RPC 构建器、`RpcServer`、`RpcModule`、`RpcMiddleware`、`createRpcClient`、错误码与事件、拦截器、观测器与编解码器。
- `@sunx/rpc/connect`：Connect & gRPC-Web 协议适配器、`defineConnectService`、`createConnectHandler`、`connectMiddleware`、`ConnectModule`、原生 `application/grpc` 415 防护与协议工具。
- `@sunx/rpc/testing`：`createTestRpcClient()` 与 `verifyRpcCodecContract()`。

## 稳定契约

- 错误码编号段 `SXP12000`–`SXP12999` 发布后不重命名、不复用。
- 标准 RPC 状态码（`RPC_CODES`）与 Connect / gRPC 规范保持 1:1 映射。
- 事件名 `RPC_EVENTS` 与日志 `package: "rpc"` / `event` 字段稳定不变。
