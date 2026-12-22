import { isRecord } from "@sunxjs/core/internal";
import {
  createEventBus,
  createLogger,
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  MODULES,
  packageLogger,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ModuleInput,
  type ModuleRef,
  type ModuleRegistry,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { QueueConfigurationError } from "./errors.ts";
import { assertBoolean } from "./options/validation.ts";
import { normalizeQueueModuleOptions } from "./options/module.ts";
import {
  type NormalizedQueueModuleOptions,
  type QueueModuleAsyncOptions,
  type QueueModuleOptions,
} from "./options/types.ts";
import { QueueManager } from "./queue/index.ts";

const QUEUE_OPTIONS = createToken<NormalizedQueueModuleOptions>("sunx:queue:options");
const QUEUE_BASE_MODULE = defineModule({ name: "QueueModule" });

const queueManagerProvider = {
  provide: QueueManager,
  inject: [QUEUE_OPTIONS, MODULES, LOGGER, EVENT_BUS],
  useFactory: (
    config: NormalizedQueueModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    events: EventBus,
  ) => new QueueManager(config, modules, packageLogger(config.logger ?? logger, "queue"), events),
};

/** 脱离 Core 容器独立使用时使用的空模块注册表。 */
const emptyModuleRegistry: ModuleRegistry = Object.freeze({
  module(_definition: ModuleInput): ModuleRef {
    throw new QueueConfigurationError(
      "Standalone QueueManager has no @sunxjs/core ModuleRegistry; use QueueModule.forRoot() for module-scoped processors.",
    );
  },
  classProviders() {
    return Object.freeze([]);
  },
});

/**
 * 脱离 `@sunxjs/core` 容器快速创建独立 `QueueManager` 实例的便捷工厂函数。
 * 适合脚本、CLI 或无 DI 场景；使用完毕请调用 `await manager.stop()`。
 */
export function createQueueManager(
  options: QueueModuleOptions & { readonly events?: EventBus } = {},
): QueueManager {
  const normalized = normalizeQueueModuleOptions(options);
  const logger = packageLogger(normalized.logger ?? createLogger({ level: "error" }), "queue");
  const events = options.events ?? createEventBus();
  return new QueueManager(normalized, emptyModuleRegistry, logger, events);
}

/**
 * 将 `QueueManager` 作为普通 Core Provider 注册的动态模块。
 * 每个应用调用一次 `forRoot` / `forRootAsync`，并在需要注入 `QueueManager` 的模块中导入同一返回值。
 */
export class QueueModule {
  /** 同步配置并注册 `QueueManager`。 */
  static forRoot(options: QueueModuleOptions = {}): DynamicModule {
    const normalized = normalizeQueueModuleOptions(options);
    const global =
      options.global === undefined
        ? false
        : assertBoolean(options.global, "global", QueueConfigurationError);
    return {
      module: QUEUE_BASE_MODULE,
      rootToken: QueueManager,
      global,
      imports: [...normalized.imports],
      providers: [{ provide: QUEUE_OPTIONS, useValue: normalized }, queueManagerProvider],
      exports: [QueueManager],
    };
  }

  /**
   * 从 Core 容器异步构造队列选项；工厂依赖与目标业务模块共用 `imports`。
   * 调用时即刻校验基础配置结构，防止非法工厂定义延迟到启动期才暴露。
   */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: QueueModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options)) {
      throw new QueueConfigurationError("QueueModule.forRootAsync options must be an object.");
    }
    if (typeof options.useFactory !== "function") {
      throw new QueueConfigurationError("QueueModule.forRootAsync requires a useFactory function.");
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new QueueConfigurationError("QueueModule.forRootAsync inject must be an array.");
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new QueueConfigurationError("QueueModule.forRootAsync imports must be an array.");
    }
    const global =
      options.global === undefined
        ? false
        : assertBoolean(options.global, "global", QueueConfigurationError);

    return {
      module: QUEUE_BASE_MODULE,
      rootToken: QueueManager,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: QUEUE_OPTIONS,
          inject: (options.inject ?? []) as readonly ProviderDependency[],
          useFactory: async (...dependencies: unknown[]) =>
            normalizeQueueModuleOptions(
              await options.useFactory(...(dependencies as ResolvedDependencies<D>)),
            ),
        },
        queueManagerProvider,
      ],
      exports: [QueueManager],
    };
  }
}
