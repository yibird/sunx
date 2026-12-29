/**
 * `@sunxjs/idempotency/core` 非 HTTP 纯编程与 Core DI 入口：
 * 不导入 `@sunxjs/http`，适合队列消费者、RPC、定时任务与后台 Worker 场景。
 */
import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  packageLogger,
  type AsyncModuleConfig,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { isArray, isBoolean, isFunc, isRecord } from "@sunxjs/core/internal";
import { IdempotencyConfigurationError } from "./errors.ts";
import {
  createIdempotencyService,
  IdempotencyService,
  validateIdempotencyServiceOptions,
  type IdempotencyServiceOptions,
} from "./service/index.ts";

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
} from "./errors.ts";

// EventBus 稳定事件常量与负载类型
export { IDEMPOTENCY_EVENTS } from "./events.ts";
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
} from "./events.ts";

// 协议与类型契约
export { systemIdempotencyClock } from "./contracts.ts";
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
} from "./contracts.ts";

// 内置存储（内存 + Redis）
export { MemoryIdempotencyStore } from "./stores/memory.ts";
export type { MemoryIdempotencyStoreOptions } from "./stores/memory.ts";
export {
  ACQUIRE_LUA,
  COMPLETE_LUA,
  EXTEND_LUA,
  RedisIdempotencyStore,
  RELEASE_LUA,
} from "./stores/redis/index.ts";
export type { RedisIdempotencyClient, RedisIdempotencyStoreOptions } from "./stores/redis/index.ts";

// 核心服务门面与键工具
export { createIdempotencyService, IdempotencyService } from "./service/index.ts";
export type {
  IdempotencyBeginResult,
  IdempotencyExecuteOptions,
  IdempotencyExecuteResult,
  IdempotencyLockHandle,
  IdempotencyServiceOptions,
} from "./service/index.ts";
export { buildStorageKey, normalizeIdempotencyKey } from "./key.ts";

/** `IdempotencyCoreModule.forRoot()` 非 HTTP 核心模块配置。 */
export type IdempotencyCoreModuleOptions = IdempotencyServiceOptions & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

/** `IdempotencyCoreModule.forRootAsync()` 异步配置。 */
export type IdempotencyCoreModuleAsyncOptions<
  D extends readonly ProviderDependency[] = readonly [],
> = AsyncModuleConfig<Omit<IdempotencyCoreModuleOptions, "global"> | undefined | void, D> & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

const IDEMPOTENCY_CORE_OPTIONS = createToken<IdempotencyCoreModuleOptions>(
  "sunx:idempotency:core-options",
);
const IDEMPOTENCY_CORE_BASE_MODULE = defineModule({ name: "IdempotencyCoreModule" });

const coreServiceProvider = {
  provide: IdempotencyService,
  inject: [IDEMPOTENCY_CORE_OPTIONS, LOGGER, EVENT_BUS] as const,
  useFactory: (
    config: IdempotencyCoreModuleOptions,
    logger: Logger,
    eventBus: EventBus,
  ): IdempotencyService =>
    createIdempotencyService({
      ...config,
      logger: config.logger ?? packageLogger(logger, "idempotency"),
      eventBus: config.eventBus ?? eventBus,
    }),
};

/**
 * 零 HTTP 依赖的 Core DI 动态模块：仅注册并导出 `IdempotencyService`，
 * 适合非 HTTP 服务（队列、RPC、定时任务）在不加载 `@sunxjs/http` 的前提下接入幂等保护。
 */
export class IdempotencyCoreModule {
  static forRoot(options: IdempotencyCoreModuleOptions = {}): DynamicModule {
    if (options.global !== undefined && !isBoolean(options.global)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyCoreModule.forRoot() global option must be a boolean.",
      );
    }
    validateIdempotencyServiceOptions(options);
    return {
      module: IDEMPOTENCY_CORE_BASE_MODULE,
      rootToken: IdempotencyService,
      ...(options.global ? { global: true } : {}),
      providers: [{ provide: IDEMPOTENCY_CORE_OPTIONS, useValue: options }, coreServiceProvider],
      exports: [IdempotencyService],
    };
  }

  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: IdempotencyCoreModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options) || !isFunc(options.useFactory)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyCoreModule.forRootAsync() requires an options object with a useFactory function.",
      );
    }
    if (options.global !== undefined && !isBoolean(options.global)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyCoreModule.forRootAsync() global option must be a boolean.",
      );
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyCoreModule.forRootAsync() imports must be an array.",
      );
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyCoreModule.forRootAsync() inject must be an array.",
      );
    }
    return {
      module: IDEMPOTENCY_CORE_BASE_MODULE,
      rootToken: IdempotencyService,
      ...(options.global ? { global: true } : {}),
      imports: options.imports ? [...options.imports] : [],
      providers: [
        {
          provide: IDEMPOTENCY_CORE_OPTIONS,
          inject: options.inject ? [...options.inject] : [],
          useFactory: async (
            ...deps: ResolvedDependencies<D>
          ): Promise<IdempotencyCoreModuleOptions> => {
            const resolved = (await options.useFactory(...deps)) ?? {};
            validateIdempotencyServiceOptions(resolved);
            return resolved as IdempotencyCoreModuleOptions;
          },
        },
        coreServiceProvider,
      ],
      exports: [IdempotencyService],
    };
  }
}
