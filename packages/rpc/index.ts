/**
 * `@sunxjs/rpc` 公共根入口（核心零第三方运行时依赖）：
 * 提供端到端类型安全 TypeScript RPC（Unary + Server Streaming）、
 * `@sunxjs/core` DI 模块、`@sunxjs/http` 同端口中间件、类型安全客户端及跨协议错误/事件/观测契约。
 */

export {
  defineProcedure,
  defineRpcRouter,
  flattenRpcRouter,
  isRpcProcedure,
  isRpcRouter,
  mergeRpcRouters,
} from "./src/procedure.ts";
export type {
  CompiledRpcProcedure,
  RpcHandlerArgs,
  RpcProcedureBuilder,
  RpcProcedureDefinition,
  RpcRouter,
  RpcRouterRecord,
  RpcStreamHandler,
  RpcUnaryHandler,
} from "./src/procedure.ts";

export { createRpcServer, rpcMiddleware, RpcServer } from "./src/server/index.ts";
export type {
  RpcDirectCallOptions,
  RpcHttpContextLike,
  RpcHttpMiddleware,
  RpcServerOptions,
  RpcServerState,
} from "./src/server/types.ts";

export { RpcMiddleware, RpcModule } from "./src/module.ts";
export type { RpcModuleAsyncOptions, RpcModuleOptions } from "./src/module.ts";

export { createRpcClient } from "./src/client/index.ts";
export type {
  RpcBaseCallOptions,
  RpcCallOptions,
  RpcClient,
  RpcClientOptions,
  RpcMutationCallOptions,
  RpcQueryCallOptions,
  RpcStreamCallOptions,
} from "./src/client/types.ts";

export { createRpcStateKey } from "./src/contracts.ts";
export type {
  RpcCallContext,
  RpcInterceptor,
  RpcObservation,
  RpcObservationOutcome,
  RpcObserver,
  RpcProcedureKind,
  RpcProcedureMeta,
  RpcStateKey,
} from "./src/contracts.ts";

export { defaultJsonRpcCodec, JsonRpcCodec } from "./src/codec.ts";
export type { RpcCodec } from "./src/codec.ts";

export { isStandardSchema } from "./src/schema.ts";
export type {
  InferRpcInput,
  InferRpcOutput,
  RpcSchema,
  RpcValidatorFn,
  StandardSchemaIssue,
  StandardSchemaPathSegment,
  StandardSchemaResult,
  StandardSchemaV1,
} from "./src/schema.ts";

export {
  grpcCodeToRpcCode,
  httpStatusToRpcCode,
  isRpcStatusCode,
  RPC_CODES,
  rpcCodeToGrpcCode,
  rpcCodeToHttpStatus,
} from "./src/status.ts";
export {
  normalizeRpcError,
  RpcClientError,
  RpcClosedError,
  RpcCodecError,
  RpcConfigurationError,
  RpcError,
  RpcMethodNotAllowedError,
  RpcPayloadTooLargeError,
  RpcProcedureNotFoundError,
  RpcTimeoutError,
  RpcUnsupportedProtocolError,
  RpcValidationError,
  serializeRpcErrorEnvelope,
} from "./src/errors.ts";
export type { RpcErrorEnvelope, RpcErrorOptions, RpcValidationIssue } from "./src/errors.ts";
export type { RpcStatusCode } from "./src/status.ts";

export { RPC_EVENTS } from "./src/events.ts";
export type {
  RpcCallCompletedEvent,
  RpcCallFailedEvent,
  RpcCallStartedEvent,
  RpcEventName,
  RpcEventPayloadMap,
  RpcProtocolKind,
  RpcStreamCompletedEvent,
  RpcStreamFailedEvent,
  RpcStreamStartedEvent,
} from "./src/events.ts";
