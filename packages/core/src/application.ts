import { Config } from "./config/config.ts";
import { loadConfig, type ConfigLoadOptions } from "./config/loader.ts";
import type {
  InjectionToken,
  ModuleInput,
  ModuleOverride,
  Provider,
  ProviderLike,
  ProviderMocker,
} from "./contracts.ts";
import type { DependencyGraphSnapshot, DiagnosticEvent } from "./diagnostics.ts";
import { reportDiagnostic } from "./diagnostics.ts";
import {
  AppError,
  ApplicationStateError,
  ConfigError,
  LifecycleError,
  ProviderNotReadyError,
  ScopeViolationError,
  ShutdownTimeoutError,
} from "./error.ts";
import { createEventBus, EVENT_BUS, type EventBus, type EventMap } from "./event.ts";
import { Injector } from "./container/injector.ts";
import { APPLICATION_LIFECYCLE, type ApplicationLifecycle } from "./lifecycle.ts";
import { createLogger, LOGGER, type Logger } from "./logger.ts";
import {
  defineModule,
  MODULES,
  ModuleCompiler,
  type ModuleRef,
  type ModuleRegistry,
} from "./module.ts";
import type { ScopeContext, ScopeKind } from "./scope.ts";

/** 应用状态；状态转换由 Application 控制，关闭后不能重新初始化或解析。 */
export type ApplicationState =
  | "created"
  | "initializing"
  | "initialized"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

export interface ApplicationOptions<C extends Config<any> = Config, E extends object = EventMap> {
  /** 仅在当前应用内替换已注册的 Provider；未知或重复的 Token 会在 `init()` 报错。 */
  readonly overrides?: readonly ProviderLike[];
  /** 编译期整模块替换；未匹配或重复的 target 会在 `init()` 报错。 */
  readonly moduleOverrides?: readonly ModuleOverride[];
  /** 缺失非可选依赖时的兜底 Mock 工厂（返回 `undefined` 表示不接管）。 */
  readonly mocker?: ProviderMocker;
  /** 结构化诊断回调；回调异常会被隔离，不影响容器。 */
  readonly diagnostics?: (event: DiagnosticEvent) => void;
  /** 自定义 Logger；默认是静默的控制台实现。诊断事件按 debug / error 级别转发给该实例。 */
  readonly logger?: Logger;
  /** 整个关闭流程的时限（毫秒）。超时会以 `ShutdownTimeoutError` 报告未完成的阶段。 */
  readonly closeTimeout?: number;
  /** 配置文件加载选项或预构建 `Config`（或其派生类）实例；`init()` 时加载并全局注册 `Config`（及派生类 Token）。 */
  readonly config?: ConfigLoadOptions<any, C> | C;
  /** 可选自定义强类型事件总线；省略时由应用自动创建并在关闭时清理订阅。 */
  readonly events?: EventBus<E>;
}

export interface Application<C extends Config<any> = Config, E extends object = EventMap> {
  readonly state: ApplicationState;
  /** 当前应用的 Logger；默认实现可被 `ApplicationOptions.logger` 替换。 */
  readonly logger: Logger;
  /** 当前应用的配置容器；使用文件配置时在 `init()` 完成后可用。 */
  readonly config: C;
  /** 应用级事件总线；默认创建的实例在关闭应用时会清理全部订阅。 */
  readonly events: EventBus<E>;
  /** 编译并校验整张依赖图，按依赖顺序创建 Singleton 并执行 `onModuleInit`。每个应用只能初始化一次。 */
  init(): Promise<void>;
  /** 依次执行 `onApplicationBootstrap` 与 `onApplicationReady`；只能从 `initialized` 进入。 */
  start(): Promise<void>;
  /** 逆创建顺序执行应用关闭钩子；只有运行中的应用可以停止。 */
  stop(): Promise<void>;
  /** 幂等释放作用域、执行模块销毁与显式释放。可从 created/initialized/running/failed/stopped 调用。 */
  close(): Promise<void>;
  /** 标准异步释放协议（支持 `await using app = createApp(...)`），等价于 `close()`。 */
  [Symbol.asyncDispose](): Promise<void>;
  /** 同步读取已落定的 Value/Singleton；Scoped、Transient、未完成的异步创建会抛错。 */
  get(token: typeof Config): Config;
  get<T>(token: InjectionToken<T>): T;
  /** 仅在初始化成功后、开始关闭前可用；请求级解析请使用 `createScope()`。 */
  resolve(token: typeof Config): Promise<Config>;
  resolve<T>(token: InjectionToken<T>): Promise<T>;
  /** 创建 Scoped / Transient 实例的复用边界，结束时必须调用 `dispose()`。 */
  createScope(kind?: ScopeKind): ScopeContext;
  /** 返回已编译依赖图的只读快照，供 CLI / DevTools 使用。 */
  graph(): DependencyGraphSnapshot;
  /** 获取指定模块定义对应的窄解析句柄；只能访问该模块可见的 Provider。 */
  module(definition: ModuleInput): ModuleRef;
}

export { defineModule };

/** 诊断转日志：常规事件走 debug，钩子失败走 error；用户 Logger 的异常不能中断应用。 */
function logDiagnostic(logger: Logger, event: DiagnosticEvent): void {
  try {
    if (event.type === "lifecycle.hook.failed") {
      logger.error(
        `Lifecycle hook "${event.hook}" failed${event.provider ? ` for "${event.provider}"` : ""}.`,
        event.error,
        {
          event: event.type,
          hook: event.hook,
          provider: event.provider,
        },
      );
    } else {
      logger.debug(event.type, { event: event.type, ...event });
    }
  } catch {
    // Logger 是旁路能力，不影响运行时结果。
  }
}

/** 关闭阶段辅助：超过总 deadline 时抛出可识别错误，不再继续后续阶段。 */
async function within<T>(
  deadline: number | undefined,
  timeout: number | undefined,
  phase: string,
  run: () => Promise<T>,
): Promise<T> {
  if (deadline === undefined || timeout === undefined) return run();
  const ms = timeout;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ShutdownTimeoutError(phase, ms);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ShutdownTimeoutError(phase, ms)), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isConfigInstance(value: unknown): value is Config<any> {
  return value instanceof Config;
}

/** 为根模块建立独立的应用边界；即使复用同一份模块定义，不同应用也不会共享单例或覆盖。 */
export function createApp<C extends Config<any> = Config, E extends object = EventMap>(
  rootDefinition: ModuleInput,
  options: ApplicationOptions<C, E> = {},
): Application<C, E> {
  if (
    options.closeTimeout !== undefined &&
    (!Number.isFinite(options.closeTimeout) || options.closeTimeout <= 0)
  ) {
    throw new RangeError("closeTimeout must be a positive finite number of milliseconds.");
  }
  let state: ApplicationState = "created";
  let active = false;
  /** `injector` 仅在 `init()` 全部完成后对外暴露；`registryInjector` 在 `init()` 期间提前供 `MODULES` 集成包使用。 */
  let injector: Injector | undefined;
  let registryInjector: Injector | undefined;
  let stopping: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const moduleRegistry: ModuleRegistry = {
    module(definition: ModuleInput): ModuleRef {
      if (!registryInjector)
        throw new ApplicationStateError(
          "The module registry is not available until the application is compiled.",
        );
      return registryInjector.module(definition);
    },
    classProviders() {
      if (!registryInjector)
        throw new ApplicationStateError(
          "The module registry is not available until the application is compiled.",
        );
      return registryInjector.classProviders();
    },
    settledSingletons() {
      if (!registryInjector)
        throw new ApplicationStateError(
          "The module registry is not available until the application is compiled.",
        );
      return registryInjector.settledSingletons();
    },
  };
  const suppliedConfig = options.config;
  const providedConfig = isConfigInstance(suppliedConfig) ? suppliedConfig : undefined;
  let configInstance: Config<any> | undefined = providedConfig;
  // Core 是内核库，默认不向控制台输出；需要日志时传入 createLogger() 或由 LoggerModule 覆盖 LOGGER。
  let activeLogger: Logger = options.logger ?? createLogger({ level: "silent" });
  const events =
    options.events ??
    createEventBus<E>({
      onAsyncError(error, eventName) {
        if (activeLogger.level === "silent") return;
        try {
          activeLogger.error(`Async listener for event "${eventName}" failed.`, error, {
            event: "eventBus.listenerFailed",
            eventName,
          });
        } catch {
          // Logger 是旁路能力，失败不影响运行。
        }
      },
    });
  const ownsEvents = options.events === undefined;
  const lifecycleController = new AbortController();
  const NOOP = (): void => {};
  const readyCallbacks: Array<{ callback: () => void; active: boolean }> = [];
  let ready = false;
  let starting = false;
  /** 同步触发应用取消信号并丢弃所有待执行就绪回调（初始化/启动失败及停止/关闭前均调用）。 */
  const abortLifecycle = (): void => {
    ready = false;
    readyCallbacks.length = 0;
    if (!lifecycleController.signal.aborted) lifecycleController.abort();
  };
  const diagnostics = options.diagnostics;
  const report = (event: DiagnosticEvent): void => {
    if (event.type === "lifecycle.hook.failed") {
      if (diagnostics) reportDiagnostic(diagnostics, event);
      if (activeLogger.level !== "silent") logDiagnostic(activeLogger, event);
      return;
    }
    if (!diagnostics && activeLogger.level !== "debug") return;
    if (diagnostics) reportDiagnostic(diagnostics, event);
    if (activeLogger.level === "debug") logDiagnostic(activeLogger, event);
  };
  // 只要用户传入了 logger、diagnostics 或注册了自定义 LOGGER Provider，就动态读取 activeLogger.level。
  let dynamicDiagnostics = diagnostics !== undefined || options.logger !== undefined;
  const injectorDiagnostics = (event: DiagnosticEvent): void => {
    if (dynamicDiagnostics) report(event);
  };
  /**
   * 按注册顺序同步执行全部 `onReady` 回调；若回调期间重入注册新回调，仍按队列顺序执行。
   * 任一回调抛错时立即中止生命周期信号、上报诊断并包装为 `LifecycleError`。
   */
  const notifyReady = (): void => {
    try {
      while (readyCallbacks.length > 0) {
        const batch = readyCallbacks.splice(0);
        for (const entry of batch) {
          if (entry.active) entry.callback();
        }
      }
      ready = true;
    } catch (cause) {
      abortLifecycle();
      if (dynamicDiagnostics) {
        report({
          type: "lifecycle.hook.failed",
          hook: "onReady",
          provider: undefined,
          error: cause,
        });
      }
      throw new LifecycleError("onReady", undefined, cause);
    }
  };
  const lifecycle: ApplicationLifecycle = Object.freeze({
    signal: lifecycleController.signal,
    onReady(callback: () => void): () => void {
      if (typeof callback !== "function") throw new TypeError("onReady requires a function.");
      if (lifecycleController.signal.aborted) return () => {};
      if (ready) {
        callback();
        return () => {};
      }
      const entry = { callback, active: true };
      readyCallbacks.push(entry);
      return () => {
        entry.active = false;
        entry.callback = NOOP;
      };
    },
  });
  const transition = (to: ApplicationState): void => {
    const from = state;
    state = to;
    active = to === "initialized" || to === "running";
    if (diagnostics !== undefined || activeLogger.level === "debug") {
      report({ type: "application.state.changed", from, to });
    }
  };

  return {
    get state() {
      return state;
    },
    get logger() {
      return activeLogger;
    },
    get config(): C {
      if (!configInstance)
        throw new ApplicationStateError(`Configuration is not available in state "${state}".`);
      return configInstance as C;
    },
    get events() {
      return events;
    },

    async init() {
      if (state !== "created")
        throw new ApplicationStateError(`Cannot initialize application in state "${state}".`);
      transition("initializing");
      let created: Injector | undefined;
      try {
        if (!configInstance) {
          if (suppliedConfig === undefined) {
            configInstance = new Config({});
          } else if (
            typeof suppliedConfig !== "object" ||
            suppliedConfig === null ||
            Array.isArray(suppliedConfig)
          ) {
            throw new ConfigError(
              "Application config option must be a Config instance or ConfigLoadOptions object.",
            );
          } else {
            const loaded = await loadConfig(suppliedConfig as ConfigLoadOptions);
            configInstance = loaded.config;
          }
        }
        const configuration = configInstance;
        const builtins: Provider[] = [
          { provide: LOGGER, useValue: activeLogger },
          { provide: EVENT_BUS, useValue: events as unknown as EventBus },
          { provide: Config, useValue: configuration },
          { provide: MODULES, useValue: moduleRegistry },
          { provide: APPLICATION_LIFECYCLE, useValue: lifecycle },
        ];
        if (configuration.constructor !== Config && configuration instanceof Config) {
          builtins.push({
            provide: configuration.constructor as InjectionToken<unknown>,
            useValue: configuration,
          });
        }
        const graph = new ModuleCompiler(options.overrides, {
          moduleOverrides: options.moduleOverrides,
          mocker: options.mocker,
        }).compile(rootDefinition, builtins);
        const coreModule = graph.modules.find((m) => m.name === "Core" && !m.definition);
        const builtinLogger = coreModule?.local.get(LOGGER);
        const rootLoggerProvider = graph.root.visible.get(LOGGER);
        const hasCustomLoggerProvider =
          rootLoggerProvider !== undefined &&
          builtinLogger !== undefined &&
          rootLoggerProvider !== builtinLogger;
        if (hasCustomLoggerProvider) dynamicDiagnostics = true;
        if (diagnostics !== undefined || activeLogger.level === "debug") {
          for (const module of graph.modules)
            report({ type: "module.compiled", module: module.name });
        }
        created = new Injector(graph, dynamicDiagnostics ? injectorDiagnostics : undefined);
        registryInjector = created;
        await created.initSingletons();
        if (hasCustomLoggerProvider && rootLoggerProvider.scope === "singleton") {
          try {
            const resolvedLogger = created.get(LOGGER);
            if (resolvedLogger && typeof resolvedLogger === "object") {
              activeLogger = resolvedLogger;
            }
          } catch (error) {
            if (
              !(error instanceof ProviderNotReadyError) &&
              !(error instanceof ScopeViolationError)
            ) {
              throw error;
            }
          }
        }
        await created.moduleInit();
        injector = created;
        transition("initialized");
      } catch (cause) {
        abortLifecycle();
        // 初始化回滚：存在未释放作用域时先释放作用域，再销毁已创建的单例资源。
        if (created?.hasOpenScopes) {
          try {
            await created.closeScopes();
          } catch {
            /* 回滚失败不掩盖初始化错误 */
          }
        }
        try {
          await created?.destroy();
        } catch {
          /* 回滚失败不掩盖初始化错误 */
        }
        registryInjector = undefined;
        transition("failed");
        if (cause instanceof AppError) throw cause;
        throw new AppError("Application initialization failed.", {
          cause,
        });
      }
    },

    async start() {
      if (state !== "initialized" || !injector)
        throw new ApplicationStateError(`Cannot start application in state "${state}".`);
      const activeInjector = injector;
      starting = true;
      transition("starting");
      try {
        await activeInjector.bootstrap();
        await activeInjector.ready();
        transition("running");
        notifyReady();
      } catch (cause) {
        active = false;
        abortLifecycle();
        // 启动回滚：存在未释放作用域时先清理作用域，再销毁容器（无作用域时不引入多余微任务）。
        if (activeInjector.hasOpenScopes) {
          try {
            await activeInjector.closeScopes();
          } catch {
            /* 回滚失败不掩盖启动错误 */
          }
        }
        try {
          await activeInjector.destroy();
        } catch {
          /* 回滚失败不掩盖启动错误 */
        }
        injector = undefined;
        registryInjector = undefined;
        transition("failed");
        if (cause instanceof AppError) throw cause;
        throw new AppError("Application startup failed.", {
          cause,
        });
      } finally {
        starting = false;
      }
    },

    async stop() {
      if (starting || state !== "running" || !injector)
        throw new ApplicationStateError(`Cannot stop application in state "${state}".`);
      const activeInjector = injector;
      abortLifecycle();
      transition("stopping");
      const errors: unknown[] = [];
      const run = (async () => {
        try {
          await activeInjector.shutdown();
        } catch (cause) {
          errors.push(cause);
        } finally {
          stopping = undefined;
        }
      })();
      stopping = run;
      await run;
      if ((state as ApplicationState) === "stopping") transition("stopped");
      if (errors.length) throw new AggregateError(errors, "Errors while stopping application.");
    },

    close() {
      if (state === "initializing" || starting) {
        return Promise.reject(
          new ApplicationStateError(`Cannot close application in state "${state}".`),
        );
      }
      if (closing) return closing;
      const activeInjector = injector;
      const inFlightStop = stopping;
      const timeout = options.closeTimeout;
      const deadline = timeout === undefined ? undefined : Date.now() + timeout;
      abortLifecycle();
      if (state !== "stopping") transition("stopping");
      closing = (async () => {
        try {
          const errors: unknown[] = [];
          if (activeInjector) {
            // 若 `stop()` 正在执行关闭钩子，先等待其落定，避免 destroy/closeScopes 与 shutdown 并发冲突。
            const phases: ReadonlyArray<readonly [string, () => Promise<void>]> = [
              ["running shutdown hooks", () => inFlightStop ?? activeInjector.shutdown()],
              ["disposing scopes", () => activeInjector.closeScopes()],
              ["destroying providers", () => activeInjector.destroy()],
            ];
            for (const [phase, run] of phases) {
              try {
                await within(deadline, timeout, phase, run);
              } catch (cause) {
                if (cause instanceof ShutdownTimeoutError) throw cause;
                errors.push(cause);
              }
            }
          }
          transition("stopped");
          if (errors.length) throw new AggregateError(errors, "Errors while closing application.");
        } catch (cause) {
          if (cause instanceof ShutdownTimeoutError) {
            activeInjector?.markClosed();
            transition("failed");
          }
          throw cause;
        } finally {
          // 无论正常结束还是关闭超时，都必须解除容器引用并清空事件总线，防止句柄滞留与内存泄漏。
          injector = undefined;
          registryInjector = undefined;
          if (ownsEvents) events.clear();
          const flush = (activeLogger as { flush?: unknown }).flush;
          if (typeof flush === "function") {
            try {
              await (flush as () => unknown).call(activeLogger);
            } catch {
              // Logger 刷盘属于旁路能力，失败不掩盖关闭结果，且绝不关闭外部传入的 Logger。
            }
          }
        }
      })();
      return closing;
    },

    [Symbol.asyncDispose]() {
      return this.close();
    },

    get<T>(token: InjectionToken<T>): T {
      if (!active || !injector) {
        throw new ApplicationStateError(`Cannot resolve providers in state "${state}".`);
      }
      return injector.get(token);
    },

    resolve<T>(token: InjectionToken<T>): Promise<T> {
      if (!active || !injector) {
        return Promise.reject(
          new ApplicationStateError(`Cannot resolve providers in state "${state}".`),
        );
      }
      return injector.resolve(token);
    },

    createScope(kind: ScopeKind = "custom"): ScopeContext {
      if (!active || !injector) {
        throw new ApplicationStateError(`Cannot create a scope in state "${state}".`);
      }
      return injector.createScope(kind);
    },

    graph(): DependencyGraphSnapshot {
      if (!injector)
        throw new ApplicationStateError(`Cannot inspect the dependency graph in state "${state}".`);
      return injector.snapshot();
    },

    module(definition: ModuleInput): ModuleRef {
      if (!active || !injector) {
        throw new ApplicationStateError(`Cannot create a module reference in state "${state}".`);
      }
      return injector.module(definition);
    },
  };
}
