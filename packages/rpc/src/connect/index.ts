/**
 * `@sunxjs/rpc/connect` 子路径入口：
 * 提供 Connect & gRPC-Web 协议支持（对齐 `dunx` 的 `@dunx/http/connect`），
 * 同时内置零依赖 Connect/gRPC-Web 协议引擎与可选 `@connectrpc/connect` 路由桥接。
 */

export {
  connectMiddleware,
  ConnectServer,
  createConnectServer,
  defineConnectServerStream,
  defineConnectService,
  defineConnectUnary,
} from "./handler/index.ts";
export type {
  ConnectMessageCodec,
  ConnectMethodDefinition,
  ConnectRouterLike,
  ConnectServerOptions,
  ConnectServerStreamMethodDefinition,
  ConnectServiceDefinition,
  ConnectUnaryMethodDefinition,
  ConnectUniversalHandlerLike,
} from "./handler/index.ts";

export { ConnectMiddleware, ConnectModule } from "./module.ts";
export type { ConnectModuleAsyncOptions, ConnectModuleOptions } from "./module.ts";

export {
  CONNECT_FLAG_END_STREAM,
  decodeBase64Bytes,
  decodeEnvelopeFrames,
  decodeGrpcWebTrailers,
  detectConnectProtocol,
  encodeBase64Bytes,
  encodeConnectEndStreamFrame,
  encodeConnectErrorJson,
  encodeEnvelopeFrame,
  encodeGrpcWebTrailerFrame,
  ENVELOPE_FLAG_COMPRESSED,
  GRPC_WEB_FLAG_TRAILER,
  isNativeGrpcContentType,
  normalizeMediaType,
} from "./protocol.ts";
export type {
  ConnectWireProtocol,
  DecodedEnvelopeFrame,
  DetectedConnectProtocol,
} from "./protocol.ts";
