import { Config } from "./config/config.ts";
import { loadConfig } from "./config/loader.ts";
import type { ConfigLoadOptions } from "./config/types.ts";
import type {
  CheckedModuleInput,
  InjectionToken,
  ModuleInput,
  ModuleOverride,
  Provider,
  ProviderLike,
  ProviderMocker,
} from "./contracts.ts";
import {
  type DependencyGraphSnapshot,
  type DiagnosticEvent,
  reportDiagnostic,
} from "./diagnostics.ts";
import {
  AppError,
  ApplicationStateError,
  ConfigError,
  ProviderRegistrationError,
  ShutdownTimeoutError,
} from "./error.ts";
import { createEventBus, EVENT_BUS, type EventBus, type EventMap } from "./event.ts";
import { Injector } from "./container/injector/index.ts";
import {
  APPLICATION_LIFECYCLE,
  type ApplicationState,
  createApplicationLifecycle,
} from "./lifecycle.ts";
import { createLogger, LOGGER, type Logger } from "./logger.ts";
import { MODULES, type ModuleRef, type ModuleRegistry } from "./module/registry.ts";
import { ModuleCompiler } from "./module/compiler.ts";
import type { ScopeContext, ScopeKind } from "./scope.ts";
import { isArray, isFunc } from "./internal/is.ts";

export interface ApplicationOptions<C extends Config<any> = Config, E extends object = EventMap> {
  /** 仅在当前应用内替换已注册的 Provider；未知或重复的 Token 会在 `init()` 报错。 */
  readonly overrides?: readonly ProviderLike[];
  /** 编译期整模块替换；未匹配或重复的 target 会在 `init()` 报错。 */
  readonly moduleOverrides?: readonly ModuleOverride[];
  /** 缺失非可选依赖时的兜底 Mock 工厂（返回 `undefined` 表示不接管）。 */
  readonly mocker?: ProviderMocker;
  /** 结构化诊断回调；回调异常会被隔离，不影响容器。 */
  readonly diagnostics?: (event: DiagnosticEvent) => void;
  /** 自定义 Logger；默认是静默的控制台实现，传入 `false` 同样显式静默。诊断事件按 debug / error 级别转发给该实例。 */
  readonly logger?: Logger | false;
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
  const task = run();
  // 超时后若原任务迟到拒绝，避免产生未处理的 Promise Rejection。
  task.catch(() => {});
  try {
    return await Promise.race([
      task,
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

const VALID_LOG_LEVELS = new Set<string>(["debug", "info", "warn", "error", "silent"]);

function isLoggerLike(value: unknown): value is Logger {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Logger>;
  return (
    typeof candidate.level === "string" &&
    VALID_LOG_LEVELS.has(candidate.level) &&
    isFunc(candidate.debug) &&
    isFunc(candidate.info) &&
    isFunc(candidate.warn) &&
    isFunc(candidate.error) &&
    isFunc(candidate.child)
  );
}

/** 为根模块建立独立的应用边界；即使复用同一份模块定义，不同应用也不会共享单例或覆盖。 */
export function createApp<
  C extends Config<any> = Config,
  E extends object = EventMap,
  const M extends ModuleInput = ModuleInput,
>(
  rootDefinition: M & CheckedModuleInput<NoInfer<M>>,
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
  let shutdownPromise: Promise<void> | undefined;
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
  let activeLogger: Logger =
    options.logger === false || options.logger === undefined
      ? createLogger({ level: "silent" })
      : options.logger;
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
  let starting = false;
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
  const { lifecycle, abortLifecycle, notifyReady } = createApplicationLifecycle((cause) =>
    injectorDiagnostics({
      type: "lifecycle.hook.failed",
      hook: "onReady",
      provider: undefined,
      error: cause,
    }),
  );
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
            isArray(suppliedConfig)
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
        if (hasCustomLoggerProvider) {
          if (rootLoggerProvider.scope !== "singleton") {
            throw new ProviderRegistrationError(
              `Custom LOGGER provider must have scope "singleton" (received "${rootLoggerProvider.scope}"). Register LOGGER as a singleton so Application.logger can adopt it consistently.`,
            );
          }
          // 统一通过异步 resolve(LOGGER) 接管自定义 Logger（覆盖 eager/lazy 与 sync/async 单例），避免静默丢日志。
          const resolvedLogger = await created.resolve(LOGGER);
          if (!isLoggerLike(resolvedLogger)) {
            throw new ProviderRegistrationError(
              "Custom LOGGER provider resolved to an invalid Logger instance (expected an object with valid level and debug/info/warn/error/child methods).",
            );
          }
          activeLogger = resolvedLogger;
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

    stop() {
      if (stopping) return stopping;
      if (starting || state !== "running" || !injector) {
        return Promise.reject(
          new ApplicationStateError(`Cannot stop application in state "${state}".`),
        );
      }
      const activeInjector = injector;
      const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>();
      // 在 abortLifecycle() 触发同步回调重入前先发布共享 shutdownPromise 与 stopping，
      // 确保并发或重入的 stop()/close() 共享同一个关闭阶段与异常且不会提前进入 destroy。
      const runShutdown = (async () => {
        await gate;
        await activeInjector.shutdown();
      })();
      runShutdown.catch(() => {});
      shutdownPromise = runShutdown;

      const errors: unknown[] = [];
      const stopRun = (async () => {
        try {
          await runShutdown;
        } catch (cause) {
          errors.push(cause);
        } finally {
          stopping = undefined;
          if (shutdownPromise === runShutdown) shutdownPromise = undefined;
          if (!closing && (state as ApplicationState) === "stopping") {
            transition("stopped");
          }
        }
        if (errors.length) throw new AggregateError(errors, "Errors while stopping application.");
      })();
      stopping = stopRun;

      transition("stopping");
      try {
        abortLifecycle();
      } finally {
        releaseGate();
      }
      return stopRun;
    },

    close() {
      if (closing) return closing;
      if (state === "initializing" || starting) {
        return Promise.reject(
          new ApplicationStateError(`Cannot close application in state "${state}".`),
        );
      }
      const activeInjector = injector;
      const wasRunning = state === "running" && activeInjector !== undefined;
      const inFlightShutdown = shutdownPromise;
      const timeout = options.closeTimeout;
      const deadline = timeout === undefined ? undefined : Date.now() + timeout;
      const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>();

      // 若在 running 状态先调用 close()，同样在 abortLifecycle() 触发同步回调重入前发布共享
      // shutdownPromise 与 in-flight stopping Promise，且 shutdown 阶段共享同一个带 deadline 的结果：
      // 超时后 stop() 与 close() 均及时拒绝 ShutdownTimeoutError，晚落定不改变结果；
      // 若 shutdown 在时限内完成，后续 destroy/flush 超时仅影响 close()，不会传播给已完成的 stop()。
      // 共享仅在关闭阶段进行中生效，关闭完成后保留对已停止应用的非法 stop() 校验。
      const ownedShutdown =
        inFlightShutdown === undefined && activeInjector !== undefined
          ? (() => {
              const p = (async () => {
                await gate;
                await within(deadline, timeout, "running shutdown hooks", () =>
                  activeInjector.shutdown(),
                );
              })();
              p.catch(() => {});
              return p;
            })()
          : undefined;
      const sharedShutdown = inFlightShutdown ?? ownedShutdown;
      if (ownedShutdown !== undefined) {
        shutdownPromise = ownedShutdown;
      }

      let sharedStop: Promise<void> | undefined;
      if (wasRunning && stopping === undefined && sharedShutdown !== undefined) {
        sharedStop = (async () => {
          const stopErrors: unknown[] = [];
          try {
            await sharedShutdown;
          } catch (cause) {
            if (cause instanceof ShutdownTimeoutError) throw cause;
            stopErrors.push(cause);
          } finally {
            if (stopping === sharedStop) stopping = undefined;
            if (ownedShutdown !== undefined && shutdownPromise === ownedShutdown) {
              shutdownPromise = undefined;
            }
          }
          if (stopErrors.length) {
            throw new AggregateError(stopErrors, "Errors while stopping application.");
          }
        })();
        sharedStop.catch(() => {});
        stopping = sharedStop;
      }

      // 在 abortLifecycle() 触发同步回调重入前先发布共享 closing，保证幂等且按序执行。
      const closeRun = (async () => {
        await gate;
        try {
          const errors: unknown[] = [];
          if (activeInjector) {
            // 若 `stop()` 或先行 `close()` 正在执行关闭钩子，共享其 shutdownPromise，等待落定并共享异常，避免提前 destroy。
            try {
              if (ownedShutdown !== undefined) {
                await ownedShutdown;
              } else {
                await within(
                  deadline,
                  timeout,
                  "running shutdown hooks",
                  () => sharedShutdown ?? activeInjector.shutdown(),
                );
              }
            } catch (cause) {
              if (cause instanceof ShutdownTimeoutError) throw cause;
              errors.push(cause);
            }
            const remainingPhases: ReadonlyArray<readonly [string, () => Promise<void>]> = [
              ["disposing scopes", () => activeInjector.closeScopes()],
              ["destroying providers", () => activeInjector.destroy()],
            ];
            for (const [phase, run] of remainingPhases) {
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
          if (sharedStop !== undefined && stopping === sharedStop) stopping = undefined;
          if (ownedShutdown !== undefined && shutdownPromise === ownedShutdown) {
            shutdownPromise = undefined;
          }
          // 无论正常结束还是关闭超时，都必须解除容器引用并清空事件总线，防止句柄滞留与内存泄漏。
          injector = undefined;
          registryInjector = undefined;
          if (ownsEvents) events.clear();
          const flush = (activeLogger as { flush?: unknown }).flush;
          if (isFunc(flush)) {
            try {
              await within(deadline, timeout, "flushing logger", async () => {
                await (flush as () => unknown).call(activeLogger);
              });
            } catch {
              // Logger 刷盘属于旁路能力，失败或超过整体 closeTimeout 均不掩盖关闭结果，且绝不关闭外部传入的 Logger。
            }
          }
        }
      })();
      closing = closeRun;

      if (state !== "stopping") transition("stopping");
      try {
        abortLifecycle();
      } finally {
        releaseGate();
      }
      return closeRun;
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
