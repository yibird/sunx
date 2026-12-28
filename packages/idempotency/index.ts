/**
 * `@sunxjs/idempotency` 公共包根入口（零第三方运行时依赖）。
 */

// 核心错误体系
export {
  IdempotencyClosedError,
  IdempotencyConfigurationError,
  IdempotencyConflictError,
  IdempotencyError,
  IdempotencyKeyError,
  IdempotencyKeyMissingError,
  IdempotencyPayloadMismatchError,
  IdempotencyResponseTooLargeError,
  IdempotencyStoreError,
} from "./src/errors.ts";

// EventBus 稳定事件常量与负载类型
export { IDEMPOTENCY_EVENTS } from "./src/events.ts";
export type {
  IdempotencyEvent,
  IdempotencyEventPayloadMap,
  IdempotencyRecordAcquiredEvent,
  IdempotencyRecordCompletedEvent,
  IdempotencyRecordConflictEvent,
  IdempotencyRecordMismatchEvent,
  IdempotencyRecordReleasedEvent,
  IdempotencyRecordReplayedEvent,
  IdempotencyStoreFailedEvent,
} from "./src/events.ts";

// 协议与类型契约
export { systemIdempotencyClock } from "./src/contracts.ts";
export type {
  AcquireInput,
  AcquireResult,
  CompleteInput,
  IdempotencyClock,
  IdempotencyConflictStrategy,
  IdempotencyFailureMode,
  IdempotencyMode,
  IdempotencyObservation,
  IdempotencyObserver,
  IdempotencyOperationKind,
  IdempotencyOversizedStrategy,
  IdempotencyRecord,
  IdempotencyRecordState,
  IdempotencyStore,
  SerializedHttpResponse,
} from "./src/contracts.ts";

// 内置存储（内存 + Redis，支持复用已有 Redis 连接）
export { MemoryIdempotencyStore } from "./src/stores/memory.ts";
export type { MemoryIdempotencyStoreOptions } from "./src/stores/memory.ts";
export {
  ACQUIRE_LUA,
  COMPLETE_LUA,
  EXTEND_LUA,
  RedisIdempotencyStore,
  RELEASE_LUA,
} from "./src/stores/redis/index.ts";
export type {
  RedisIdempotencyClient,
  RedisIdempotencyStoreOptions,
} from "./src/stores/redis/index.ts";

// 核心服务门面
export { createIdempotencyService, IdempotencyService } from "./src/service/index.ts";
export type {
  IdempotencyBeginResult,
  IdempotencyExecuteOptions,
  IdempotencyExecuteResult,
  IdempotencyLockHandle,
  IdempotencyServiceOptions,
} from "./src/service/index.ts";

// Controller 端点装饰器与元数据读取
export {
  getIdempotencyMetadata,
  IDEMPOTENCY_METADATA_KEY,
  Idempotent,
  SkipIdempotency,
} from "./src/decorators.ts";
export type {
  IdempotencyFingerprintResolver,
  IdempotencyKeyResolver,
  IdempotencyScopeResolver,
  IdempotentOptions,
} from "./src/decorators.ts";

// HTTP 中间件与辅助工具
export {
  createIdempotencyMiddleware,
  getIdempotencyContext,
  IdempotencyMiddleware,
} from "./src/middleware/index.ts";
export { IDEMPOTENCY_HTTP_OPTIONS } from "./src/middleware/context.ts";
export type {
  HttpIdempotencyContext,
  IdempotencyMiddlewareOptions,
} from "./src/middleware/context.ts";
export {
  buildStorageKey,
  computeRequestFingerprint,
  DEFAULT_IGNORED_RESPONSE_HEADERS,
  normalizeIdempotencyKey,
} from "./src/fingerprint.ts";

// Core DI 动态模块
export { IdempotencyModule } from "./src/module.ts";
export type { IdempotencyModuleAsyncOptions, IdempotencyModuleOptions } from "./src/module.ts";
