import {
  createEventBus,
  createLogger,
  createToken,
  defineModule,
  EVENT_BUS,
  LOGGER,
  MODULES,
  type DynamicModule,
  type EventBus,
  type Logger,
  type ModuleInput,
  type ModuleRef,
  type ModuleRegistry,
  type ProviderDependency,
  type ResolvedDependencies,
} from "@sunxjs/core";
import { ScheduleConfigurationError } from "./errors.ts";
import {
  normalizeScheduleModuleAsyncOptions,
  normalizeScheduleModuleOptions,
} from "./options/module.ts";
import {
  type NormalizedScheduleModuleOptions,
  type ScheduleModuleAsyncOptions,
  type ScheduleModuleOptions,
} from "./options/types.ts";
import { Scheduler } from "./scheduler/index.ts";
import { isFunc } from "@sunxjs/core/internal";

const OPTIONS = createToken<NormalizedScheduleModuleOptions>("sunx:schedule:options");
const BASE = defineModule({ name: "ScheduleModule" });

/** `createScheduler()` 独立创建调度器的配置选项。 */
export interface CreateSchedulerOptions extends ScheduleModuleOptions {
  /** 可选事件总线；省略时自动创建独立 `EventBus`。 */
  readonly events?: EventBus;
}

/** 脱离 Core 容器独立使用时使用的空模块注册表。 */
const emptyModuleRegistry: ModuleRegistry = Object.freeze({
  module(_definition: ModuleInput): ModuleRef {
    throw new ScheduleConfigurationError(
      "Standalone Scheduler has no @sunxjs/core ModuleRegistry; use ScheduleModule.forRoot() for module-scoped schedules.",
    );
  },
  classProviders() {
    return Object.freeze([]);
  },
});

/**
 * 脱离 `@sunxjs/core` 容器快速创建独立 `Scheduler` 实例的工厂函数。
 * 适合脚本、CLI 或无 DI 场景；使用完毕可调用 `await scheduler.close()` 或通过 `await using` 自动释放。
 */
export function createScheduler(options: CreateSchedulerOptions = {}): Scheduler {
  const normalized = normalizeScheduleModuleOptions(options);
  if (
    options.events !== undefined &&
    (typeof options.events !== "object" || options.events === null || !isFunc(options.events.emit))
  ) {
    throw new ScheduleConfigurationError("events must implement emit().");
  }
  const logger = normalized.logger ?? createLogger({ level: "error" });
  const events = options.events ?? createEventBus();
  return new Scheduler(normalized, emptyModuleRegistry, logger, events);
}

/** 将 `Scheduler` 注册为常规 Core Singleton Provider，日志包装统一在 `Scheduler` 构造期完成。 */
const schedulerProvider = {
  provide: Scheduler,
  inject: [OPTIONS, MODULES, LOGGER, EVENT_BUS],
  useFactory: (
    config: NormalizedScheduleModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    events: EventBus,
  ) => new Scheduler(config, modules, config.logger ?? logger, events),
};

/**
 * 调度模块入口。每个应用应只调用一次 `forRoot()` 或 `forRootAsync()`，
 * 并将同一个返回对象导入给需要注入 `Scheduler` 的业务模块。
 */
export class ScheduleModule {
  /** 同步构造调度模块配置并立即校验所有选项。 */
  static forRoot(options: ScheduleModuleOptions = {}): DynamicModule {
    const normalized = normalizeScheduleModuleOptions(options);
    const global = options.global ?? false;
    return {
      module: BASE,
      rootToken: Scheduler,
      global,
      imports: [...normalized.imports],
      providers: [{ provide: OPTIONS, useValue: normalized }, schedulerProvider],
      exports: [Scheduler],
    };
  }

  /** 从容器异步构造调度选项；外层 `useFactory` / `imports` / `inject` 在调用期即刻校验。 */
  static forRootAsync<const D extends readonly ProviderDependency[] = readonly []>(
    options: ScheduleModuleAsyncOptions<D>,
  ): DynamicModule {
    const resolved = normalizeScheduleModuleAsyncOptions(options);
    return {
      module: BASE,
      rootToken: Scheduler,
      global: resolved.global,
      imports: [...resolved.imports],
      providers: [
        {
          provide: OPTIONS,
          inject: [...resolved.inject],
          useFactory: async (...dependencies: unknown[]) =>
            normalizeScheduleModuleOptions(
              await resolved.useFactory(...(dependencies as ResolvedDependencies<D>)),
            ),
        },
        schedulerProvider,
      ],
      exports: [Scheduler],
    };
  }
}
