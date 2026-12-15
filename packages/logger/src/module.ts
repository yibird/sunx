import {
  createToken,
  defineModule,
  type AsyncModuleConfig,
  type DynamicModule,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { LoggerConfigurationError } from "./errors.ts";
import { createStructuredLogger, isStructuredLogger } from "./logger.ts";
import type { StructuredLogger, StructuredLoggerOptions } from "./types.ts";

/** 用于在 DI 容器中注入 `StructuredLogger` 实例的 Token（需要动态调级或手动刷盘时使用）。 */
export const STRUCTURED_LOGGER = createToken<StructuredLogger>("sunx:structured-logger");

/** `LoggerModule.forRoot()` / `forRootAsync()` 生命周期选项。 */
export interface LoggerModuleOptions {
  /**
   * 是否在应用 `onModuleDestroy` 阶段自动关闭 Logger 句柄，默认 `false`。
   * 默认仅在 `onApplicationShutdown` 与 `onModuleDestroy` 触发非破坏性 `flush()`，确保关闭与销毁阶段的最后日志仍能正常落盘；
   * 同步接入时推荐配合 `app.enableShutdownHooks({ onAfterClose: () => logger.close() })` 在 `app.close()` 之后再关闭句柄。
   */
  readonly closeOnDestroy?: boolean;
}

/** `LoggerModule.forRootAsync()` 工厂允许返回的已有 `StructuredLogger` 实例或配置对象。 */
export type LoggerModuleAsyncResult =
  | StructuredLogger
  | (StructuredLoggerOptions & LoggerModuleOptions);

/** `LoggerModule.forRootAsync()` 异步配置；`imports` 用于声明工厂依赖所在的模块。 */
export type LoggerModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<LoggerModuleAsyncResult | undefined | void, D> & LoggerModuleOptions;

interface ResolvedLoggerState {
  readonly logger: StructuredLogger;
  readonly closeOnDestroy: boolean;
}

const LOGGER_BASE_MODULE = defineModule({ name: "LoggerModule" });
const LOGGER_RESOLVED = createToken<ResolvedLoggerState>("sunx:logger-resolved");
const LOGGER_LIFECYCLE = createToken<object>("sunx:logger-lifecycle");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertCloseOnDestroy(value: unknown, caller: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new LoggerConfigurationError(`${caller} closeOnDestroy must be a boolean.`);
  }
  return value;
}

function assertModuleOptions(options: unknown, caller: string): boolean {
  if (options === undefined) return false;
  if (!isPlainObject(options)) {
    throw new LoggerConfigurationError(`${caller} moduleOptions must be an object.`);
  }
  return assertCloseOnDestroy(options.closeOnDestroy, caller);
}

function createLifecycleGuard(logger: StructuredLogger, closeOnDestroy: boolean): object {
  return {
    async onApplicationShutdown(): Promise<void> {
      try {
        await logger.flush();
      } catch {
        // 停机刷盘失败不阻断应用关闭流程。
      }
    },
    async onModuleDestroy(): Promise<void> {
      try {
        if (closeOnDestroy) {
          await logger.close();
        } else {
          await logger.flush();
        }
      } catch {
        // 销毁阶段日志清理失败不掩盖业务关闭结果。
      }
    },
  };
}

/**
 * `@sunxjs/core` 标准动态模块：
 * - 导出 `STRUCTURED_LOGGER` 供业务按需调用 `setLevel()` / `setPackageLevel()` / `flush()`；
 * - 通过急切生命周期守卫在 `onApplicationShutdown` 执行非破坏性 `flush()`，并在 `onModuleDestroy` 按 `closeOnDestroy` 刷盘或关闭；
 * - 支持同步 `forRoot()` 与基于容器依赖的异步 `forRootAsync()`。
 *
 * 注意：框架内部日志注入仍通过 `createApp(root, { logger })` / `HttpFactory.create(root, { logger })` 完成，
 * `LoggerModule` 用于将结构化 Logger 纳入应用生命周期与 DI 导出。
 */
export class LoggerModule {
  /** 注册同步 Logger 实例或配置选项（支持单参数内联 `closeOnDestroy`），返回标准 `DynamicModule`。 */
  static forRoot(
    loggerOrOptions: StructuredLogger | (StructuredLoggerOptions & LoggerModuleOptions) = {},
    moduleOptions?: LoggerModuleOptions,
  ): DynamicModule {
    if (
      loggerOrOptions !== undefined &&
      !isStructuredLogger(loggerOrOptions) &&
      !isPlainObject(loggerOrOptions)
    ) {
      throw new LoggerConfigurationError(
        "LoggerModule.forRoot() requires a StructuredLogger instance or options object.",
      );
    }
    const inlineCloseOnDestroy =
      !isStructuredLogger(loggerOrOptions) && isPlainObject(loggerOrOptions)
        ? assertCloseOnDestroy(loggerOrOptions.closeOnDestroy, "LoggerModule.forRoot()")
        : false;
    const closeOnDestroy =
      moduleOptions !== undefined
        ? assertModuleOptions(moduleOptions, "LoggerModule.forRoot()")
        : inlineCloseOnDestroy;
    const logger = isStructuredLogger(loggerOrOptions)
      ? loggerOrOptions
      : createStructuredLogger(loggerOrOptions);

    return {
      module: LOGGER_BASE_MODULE,
      rootToken: STRUCTURED_LOGGER,
      providers: [
        { provide: STRUCTURED_LOGGER, useValue: logger },
        // 使用 useFactory 让容器将其识别为急切受管单例并自动挂载 onApplicationShutdown / onModuleDestroy 钩子。
        {
          provide: LOGGER_LIFECYCLE,
          useFactory: () => createLifecycleGuard(logger, closeOnDestroy),
        },
      ],
      exports: [STRUCTURED_LOGGER],
    };
  }

  /**
   * 从 Core 容器依赖异步构造 `StructuredLogger` 并注册到应用图：
   * - 调用期立即校验外层异步配置（非法 `options` / `useFactory` / `imports` / `inject` 立即抛出 `LoggerConfigurationError`）；
   * - 工厂可返回 `StructuredLoggerOptions`（含可选 `closeOnDestroy`）或已有 `StructuredLogger` 实例。
   */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: LoggerModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isPlainObject(options)) {
      throw new LoggerConfigurationError("LoggerModule.forRootAsync() options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new LoggerConfigurationError(
        "LoggerModule.forRootAsync() requires a useFactory function.",
      );
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new LoggerConfigurationError("LoggerModule.forRootAsync() imports must be an array.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new LoggerConfigurationError("LoggerModule.forRootAsync() inject must be an array.");
    }
    const defaultCloseOnDestroy = assertCloseOnDestroy(
      options.closeOnDestroy,
      "LoggerModule.forRootAsync()",
    );

    return {
      module: LOGGER_BASE_MODULE,
      rootToken: STRUCTURED_LOGGER,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: LOGGER_RESOLVED,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]): Promise<ResolvedLoggerState> => {
            const resolved = await options.useFactory(...(dependencies as ResolvedDependencies<D>));
            if (isStructuredLogger(resolved)) {
              return { logger: resolved, closeOnDestroy: defaultCloseOnDestroy };
            }
            if (resolved === undefined) {
              return { logger: createStructuredLogger({}), closeOnDestroy: defaultCloseOnDestroy };
            }
            if (!isPlainObject(resolved)) {
              throw new LoggerConfigurationError(
                "LoggerModule.forRootAsync() factory must return a StructuredLogger or options object.",
              );
            }
            const closeOnDestroy =
              resolved.closeOnDestroy === undefined
                ? defaultCloseOnDestroy
                : assertCloseOnDestroy(resolved.closeOnDestroy, "LoggerModule.forRootAsync()");
            return {
              logger: createStructuredLogger(resolved),
              closeOnDestroy,
            };
          },
        },
        {
          provide: STRUCTURED_LOGGER,
          inject: [LOGGER_RESOLVED],
          useFactory: (state: ResolvedLoggerState): StructuredLogger => state.logger,
        },
        {
          provide: LOGGER_LIFECYCLE,
          inject: [LOGGER_RESOLVED],
          useFactory: (state: ResolvedLoggerState) =>
            createLifecycleGuard(state.logger, state.closeOnDestroy),
        },
      ],
      exports: [STRUCTURED_LOGGER],
    };
  }
}
