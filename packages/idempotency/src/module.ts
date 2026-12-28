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
import { validateIdempotentOptions } from "./decorators.ts";
import { IdempotencyConfigurationError } from "./errors.ts";
import {
  IDEMPOTENCY_HTTP_OPTIONS,
  type IdempotencyMiddlewareOptions,
} from "./middleware/context.ts";
import { IdempotencyMiddleware } from "./middleware/index.ts";
import {
  createIdempotencyService,
  IdempotencyService,
  validateIdempotencyServiceOptions,
  type IdempotencyServiceOptions,
} from "./service/index.ts";

/** `IdempotencyModule.forRoot()` 完整配置：合并核心服务选项与 HTTP 中间件默认选项。 */
export type IdempotencyModuleOptions = IdempotencyServiceOptions &
  Omit<
    IdempotencyMiddlewareOptions,
    | "ttl"
    | "lockTtl"
    | "renewInterval"
    | "mode"
    | "onConflict"
    | "waitTimeout"
    | "pollInterval"
    | "failureMode"
    | "maxKeyLength"
    | "logger"
  > & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

/** `IdempotencyModule.forRootAsync()` 异步配置；`imports` 用于声明工厂依赖（如共享 Redis 连接）所在的模块。 */
export type IdempotencyModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<IdempotencyModuleOptions, "global"> | undefined | void, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

const IDEMPOTENCY_OPTIONS = createToken<IdempotencyModuleOptions>("sunx:idempotency:options");
const IDEMPOTENCY_BASE_MODULE = defineModule({ name: "IdempotencyModule" });

function validateModuleOptions(options: unknown): void {
  validateIdempotencyServiceOptions(options);
  validateIdempotentOptions(options);
}

function extractHttpOptions(
  config: IdempotencyModuleOptions,
  logger: Logger,
): IdempotencyMiddlewareOptions {
  return {
    ...(config.key === undefined ? {} : { key: config.key }),
    ...(config.header === undefined ? {} : { header: config.header }),
    ...(config.keyPrefix === undefined ? {} : { keyPrefix: config.keyPrefix }),
    ...(config.scopeByRoute === undefined ? {} : { scopeByRoute: config.scopeByRoute }),
    ...(config.scopeByAuth === undefined ? {} : { scopeByAuth: config.scopeByAuth }),
    ...(config.scope === undefined ? {} : { scope: config.scope }),
    ...(config.autoMount === undefined ? {} : { autoMount: config.autoMount }),
    ...(config.required === undefined ? {} : { required: config.required }),
    ...(config.ttl === undefined ? {} : { ttl: config.ttl }),
    ...(config.lockTtl === undefined ? {} : { lockTtl: config.lockTtl }),
    ...(config.renewInterval === undefined ? {} : { renewInterval: config.renewInterval }),
    ...(config.mode === undefined ? {} : { mode: config.mode }),
    ...(config.onConflict === undefined ? {} : { onConflict: config.onConflict }),
    ...(config.waitTimeout === undefined ? {} : { waitTimeout: config.waitTimeout }),
    ...(config.pollInterval === undefined ? {} : { pollInterval: config.pollInterval }),
    ...(config.failureMode === undefined ? {} : { failureMode: config.failureMode }),
    ...(config.fingerprint === undefined ? {} : { fingerprint: config.fingerprint }),
    ...(config.shouldCacheStatus === undefined
      ? {}
      : { shouldCacheStatus: config.shouldCacheStatus }),
    ...(config.maxKeyLength === undefined ? {} : { maxKeyLength: config.maxKeyLength }),
    ...(config.maxBodyBytes === undefined ? {} : { maxBodyBytes: config.maxBodyBytes }),
    ...(config.maxResponseBytes === undefined ? {} : { maxResponseBytes: config.maxResponseBytes }),
    ...(config.onResponseTooLarge === undefined
      ? {}
      : { onResponseTooLarge: config.onResponseTooLarge }),
    ...(config.ignoredResponseHeaders === undefined
      ? {}
      : { ignoredResponseHeaders: config.ignoredResponseHeaders }),
    ...(config.allowedResponseHeaders === undefined
      ? {}
      : { allowedResponseHeaders: config.allowedResponseHeaders }),
    ...(config.exposeReplayedHeader === undefined
      ? {}
      : { exposeReplayedHeader: config.exposeReplayedHeader }),
    ...(config.replayedHeader === undefined ? {} : { replayedHeader: config.replayedHeader }),
    ...(config.exposeKeyHeader === undefined ? {} : { exposeKeyHeader: config.exposeKeyHeader }),
    ...(config.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: config.retryAfterSeconds }),
    logger,
  };
}

const serviceProvider = {
  provide: IdempotencyService,
  inject: [IDEMPOTENCY_OPTIONS, LOGGER, EVENT_BUS] as const,
  useFactory: (
    config: IdempotencyModuleOptions,
    logger: Logger,
    eventBus: EventBus,
  ): IdempotencyService =>
    createIdempotencyService({
      ...config,
      logger: config.logger ?? logger,
      eventBus: config.eventBus ?? eventBus,
    }),
};

const httpOptionsProvider = {
  provide: IDEMPOTENCY_HTTP_OPTIONS,
  inject: [IDEMPOTENCY_OPTIONS, LOGGER] as const,
  useFactory: (config: IdempotencyModuleOptions, logger: Logger): IdempotencyMiddlewareOptions =>
    extractHttpOptions(config, packageLogger(config.logger ?? logger, "idempotency")),
};

function assertOptionalGlobal(value: unknown, caller: string): boolean {
  if (value === undefined) return false;
  if (!isBoolean(value)) {
    throw new IdempotencyConfigurationError(`${caller} global must be a boolean.`);
  }
  return value;
}

/**
 * 将 `IdempotencyService` 与 `IdempotencyMiddleware` 注册为 `@sunxjs/core` 动态模块：
 * - 自动接入 Core `LOGGER`（`packageLogger(logger, "idempotency")`）与 `EVENT_BUS`；
 * - `IdempotencyMiddleware` 以 class Provider 注册并导出，可直接传给
 *   `HttpModule.forRoot({ middleware: [IdempotencyMiddleware] })`；
 * - 支持通过 `forRootAsync` 注入容器中已有的共享 `Bun.RedisClient` / `ioredis` 实例实现连接复用。
 */
export class IdempotencyModule {
  /** 注册同步幂等配置，调用时立即校验配置合法性。 */
  static forRoot(options: IdempotencyModuleOptions = {}): DynamicModule {
    validateModuleOptions(options);
    const global = assertOptionalGlobal(options.global, "IdempotencyModule.forRoot");
    return {
      module: IDEMPOTENCY_BASE_MODULE,
      rootToken: IdempotencyService,
      global,
      providers: [
        { provide: IDEMPOTENCY_OPTIONS, useValue: options },
        serviceProvider,
        httpOptionsProvider,
        IdempotencyMiddleware,
      ],
      exports: [IdempotencyService, IdempotencyMiddleware],
    };
  }

  /**
   * 从 Core 容器异步构造幂等配置（推荐用于复用容器中的共享 Redis 连接）。
   */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: IdempotencyModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyModule.forRootAsync options must be an object.",
      );
    }
    if (!isFunc(options.useFactory)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyModule.forRootAsync requires a useFactory function.",
      );
    }
    if (options.inject !== undefined && !isArray(options.inject)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyModule.forRootAsync inject must be an array.",
      );
    }
    if (options.imports !== undefined && !isArray(options.imports)) {
      throw new IdempotencyConfigurationError(
        "IdempotencyModule.forRootAsync imports must be an array.",
      );
    }
    const global = assertOptionalGlobal(options.global, "IdempotencyModule.forRootAsync");

    return {
      module: IDEMPOTENCY_BASE_MODULE,
      rootToken: IdempotencyService,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: IDEMPOTENCY_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) => {
            const resolved =
              (await options.useFactory(...(dependencies as ResolvedDependencies<D>))) ?? {};
            validateModuleOptions(resolved);
            return resolved;
          },
        },
        serviceProvider,
        httpOptionsProvider,
        IdempotencyMiddleware,
      ],
      exports: [IdempotencyService, IdempotencyMiddleware],
    };
  }
}
