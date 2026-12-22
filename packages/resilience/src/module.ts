import {
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  type AsyncModuleConfig,
  type DynamicModule,
  type EventBus,
  type InjectionToken,
  type Logger,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { isRecord } from "@sunxjs/core/internal";
import { ResilienceConfigurationError } from "./errors.ts";
import { ResilienceRegistry, type ResilienceRegistryOptions } from "./registry.ts";

/** `ResilienceModule.forRoot()` 配置选项。 */
export type ResilienceModuleOptions = ResilienceRegistryOptions & {
  /** 是否注册为受控全局模块，默认 `false`。 */
  readonly global?: boolean;
};

/** `ResilienceModule.forRootAsync()` 异步配置；`imports` 用于声明工厂依赖所在的模块。 */
export type ResilienceModuleAsyncOptions<D extends readonly InjectionToken[] = readonly []> =
  AsyncModuleConfig<ResilienceRegistryOptions, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

const RESILIENCE_OPTIONS = createToken<ResilienceModuleOptions>("sunx:resilience:options");
const RESILIENCE_BASE_MODULE = defineModule({ name: "ResilienceModule" });

function validateModuleOptions(options: unknown): ResilienceModuleOptions {
  if (options === undefined) return {};
  if (!isRecord(options)) {
    throw new ResilienceConfigurationError("ResilienceModule options must be an object.");
  }
  if (options.policies !== undefined && !isRecord(options.policies)) {
    throw new ResilienceConfigurationError("ResilienceModule options.policies must be an object.");
  }
  return options as ResilienceModuleOptions;
}

const registryProvider = {
  provide: ResilienceRegistry,
  inject: [RESILIENCE_OPTIONS, LOGGER, EVENT_BUS],
  useFactory: (
    options: ResilienceModuleOptions,
    logger: Logger,
    eventBus: EventBus,
  ): ResilienceRegistry =>
    new ResilienceRegistry({
      logger,
      eventBus,
      ...options,
    }),
};

function assertOptionalGlobal(value: unknown, caller: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new ResilienceConfigurationError(`${caller} global must be a boolean.`);
  }
  return value;
}

/**
 * 将 `ResilienceRegistry` 作为普通 `@sunxjs/core` Provider 注册的动态模块：
 * 自动注入 Core `LOGGER`（单次包装 `packageLogger(logger, "resilience")`）与 `EVENT_BUS`，
 * 并接入 Core 停机生命周期自动释放所有受管策略与存储资源。
 */
export class ResilienceModule {
  /** 注册同步弹性保护配置，调用时急切校验选项结构。 */
  static forRoot(options: ResilienceModuleOptions = {}): DynamicModule {
    const validated = validateModuleOptions(options);
    const global = assertOptionalGlobal(validated.global, "ResilienceModule.forRoot");
    return {
      module: RESILIENCE_BASE_MODULE,
      rootToken: ResilienceRegistry,
      global,
      providers: [{ provide: RESILIENCE_OPTIONS, useValue: validated }, registryProvider],
      exports: [ResilienceRegistry],
    };
  }

  /** 从 Core 容器异步构造弹性保护配置（例如结合 `Config` / `AppConfig` 或共享 Redis 客户端动态构建策略）。 */
  static forRootAsync<const D extends readonly InjectionToken[] = readonly []>(
    options: ResilienceModuleAsyncOptions<D>,
  ): DynamicModule {
    if (!isRecord(options)) {
      throw new ResilienceConfigurationError(
        "ResilienceModule.forRootAsync options must be an object.",
      );
    }
    if (typeof options.useFactory !== "function") {
      throw new ResilienceConfigurationError(
        "ResilienceModule.forRootAsync requires a useFactory function.",
      );
    }
    if (options.inject !== undefined && !Array.isArray(options.inject)) {
      throw new ResilienceConfigurationError(
        "ResilienceModule.forRootAsync inject must be an array.",
      );
    }
    if (options.imports !== undefined && !Array.isArray(options.imports)) {
      throw new ResilienceConfigurationError(
        "ResilienceModule.forRootAsync imports must be an array.",
      );
    }
    const global = assertOptionalGlobal(options.global, "ResilienceModule.forRootAsync");

    return {
      module: RESILIENCE_BASE_MODULE,
      rootToken: ResilienceRegistry,
      global,
      imports: [...(options.imports ?? [])],
      providers: [
        {
          provide: RESILIENCE_OPTIONS,
          inject: (options.inject ?? []) as readonly InjectionToken[],
          useFactory: async (...dependencies: unknown[]) => {
            const resolved = await options.useFactory(...(dependencies as ResolvedDependencies<D>));
            return validateModuleOptions(resolved);
          },
        },
        registryProvider,
      ],
      exports: [ResilienceRegistry],
    };
  }
}
