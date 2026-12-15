# `@sunxjs/rpc` 设计文档

## 1. 目标与定位

`@sunxjs/rpc` 为 Sunx 生态提供**双模式生产级 RPC 能力**，复用 `@sunxjs/core` 的显式模块、DI 与生命周期，并可直接挂载到 `@sunxjs/http` 的同端口 `Bun.serve` 中间件管线上：

1. **模式一：零依赖 TypeScript 端到端类型安全 RPC（根入口 `@sunxjs/rpc`）**
   - 无需 `.proto` 与代码生成；使用 Standard Schema v1（Zod / Valibot / ArkType）声明输入/输出校验。
   - 支持 `query`（GET/POST）、`mutation`（POST）与 `stream`（Server Streaming over SSE）。
   - `createRpcClient<AppRouter>()` 仅通过 `import type` 获得 100% 端到端输入/输出类型推导与自动补全。
   - 核心零第三方运行时依赖。
2. **模式二：Connect & gRPC-Web Protobuf RPC（子路径 `@sunxjs/rpc/connect`）**
   - 与 `dunx` 的 `@dunx/http/connect` 对齐，面向跨语言微服务（Go / Rust / Java / Swift / 浏览器）。
   - 同时支持**内置零依赖 Connect & gRPC-Web 协议引擎**（Unary + Server Streaming + 5 字节信封帧 + gRPC-Web Base64 文本模式）以及**可选 peer `@connectrpc/connect` / `@bufbuild/protobuf` 路由适配器**。
   - 显式以 `415 Unsupported Media Type` 拒绝原生 HTTP/2 trailers `application/grpc`，诚实告知 `Bun.serve` 能力边界。

## 2. 公共子路径导出

| 子路径 | 内容 | 运行时依赖 |
|---|---|---|
| `@sunxjs/rpc` | Procedure/Router 构建器、`RpcServer`、`RpcModule`、`RpcMiddleware`、`createRpcClient`、拦截器、观测器、Codec、异常类与事件 | 仅 `@sunxjs/core`（可选 peer `@sunxjs/http`） |
| `@sunxjs/rpc/connect` | Connect / gRPC-Web 协议编解码器、`defineConnectService`、`createConnectHandler`、`connectMiddleware`、`ConnectModule`、可选 `@connectrpc/connect` 桥接 | 零强制依赖（可选 peer `@connectrpc/connect`、`@bufbuild/protobuf`、`@sunxjs/http`） |
| `@sunxjs/rpc/testing` | `createTestRpcClient()`（零端口内存直连）、`verifyRpcCodecContract()` | 仅 `@sunxjs/core` |

## 3. 异常类与协议状态码

`@sunxjs/rpc` 保留标准 Connect / gRPC 线协议状态码 `RPC_CODES`（`RpcError.rpcCode`），并用语义化异常类区分不同失败原因：

| 异常类 | 含义 |
|---|---|
| `RpcError` | 通用 RPC 业务/协议错误（附标准 `rpcCode`） |
| `RpcConfigurationError` | 路由定义、服务端或客户端配置非法 |
| `RpcProcedureNotFoundError` | 未找到目标过程 |
| `RpcMethodNotAllowedError` | HTTP 方法与过程类型不匹配（如对 mutation 发 GET） |
| `RpcValidationError` | 输入或输出 Schema 校验失败 |
| `RpcCodecError` | 请求或响应序列化/反序列化失败 |
| `RpcPayloadTooLargeError` | 请求体超过 `maxBodyBytes` 上限 |
| `RpcTimeoutError` | 服务端或客户端调用超时 |
| `RpcUnsupportedProtocolError` | 不支持的协议（例如原生 HTTP/2 `application/grpc`） |
| `RpcClosedError` | 服务端已进入关闭/排空态 |
| `RpcClientTransportError` | 客户端网络传输或协议解析失败 |

## 4. 事件与日志约定

- 事件常量 `RPC_EVENTS`：
  - `rpc.call.started`
  - `rpc.call.completed`
  - `rpc.call.failed`
  - `rpc.stream.started`
  - `rpc.stream.completed`
  - `rpc.stream.failed`
- 包级 Logger 使用 `packageLogger(logger, "rpc")`，旁路异常完全隔离，绝不污染业务调用结果。

## 5. 架构与安全约束

- 启动期将嵌套 Router 预展平为 `Map<string, CompiledProcedure>`，运行期 O(1) 查找且免疫原型链污染。
- 严格校验 `maxBodyBytes`（流式读取计数防 OOM），超时/客户端断连/应用停机统一通过 `AbortSignal` 协作取消。
- 流式过程（`stream`）独立管理请求级 `ScopeContext`，在流正常结束、出错或被客户端取消后自动 `dispose()`。
- 旁路观测（`RpcObserver`）、事件与日志均采用异常隔离；可无缝接入 `@sunxjs/observability/rpc` 的 `rpcTelemetry()`。
