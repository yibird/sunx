import {
  indexClassProviderModules,
  packageLogger,
  ProviderNotReadyError,
  type Disposable,
  type EventBus,
  type InjectionToken,
  type Logger,
  type ModuleInput,
  type ModuleRef,
  type ModuleRegistry,
  type OnApplicationBootstrap,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import { scheduledMethods, type CronExpression } from "./decorators.ts";
import { discoverScheduledMethods, tokenName } from "./discovery.ts";
import {
  BunScheduleEngine,
  systemClock,
  type Clock,
  type ClockTimer,
  type EngineHandle,
  type ScheduleEngine,
} from "./engine.ts";
import {
  DuplicateScheduleError,
  ScheduleConfigurationError,
  ScheduleDefinitionError,
  ScheduleError,
  ScheduleFinishedError,
  ScheduleLimitError,
  ScheduleNotFoundError,
  ScheduleStoppedError,
  ScheduleTimeoutError,
} from "./errors.ts";
import { SCHEDULE_EVENTS } from "./events.ts";
import {
  abortReason,
  freezeRunResult,
  freezeStats,
  isThenable,
  scheduleErrorInfo,
  waitForRuns,
} from "./execution.ts";
import {
  assertAbortRunningOptions,
  moduleInputName,
  normalizeScheduleDefinition,
  normalizeStopOptions,
  type NormalizedScheduleModuleOptions,
  type PauseScheduleOptions,
  type RemoveScheduleOptions,
  type StopOptions,
} from "./options.ts";
import type {
  CronScheduleDefinition,
  IntervalScheduleDefinition,
  NormalizedScheduleDefinition,
  OnceScheduleDefinition,
  ScheduleDefinition,
  ScheduleErrorInfo,
  ScheduleExecutionWrapContext,
  ScheduleExecutionWrapper,
  ScheduleFailureContext,
  ScheduleLock,
  ScheduleLockLease,
  ScheduleRunResult,
  ScheduleSnapshot,
  ScheduleSource,
  ScheduleStats,
  ScheduleStatus,
  ScheduleTask,
  ScheduleTaskContext,
  ScheduleTrigger,
  SchedulerState,
} from "./types.ts";

/** 条目内部可变统计状态，对外通过 `freezeStats` 生成冻结快照。 */
interface MutableStats {
  runs: number;
  succeeded: number;
  failed: number;
  skipped: number;
  timedOut: number;
  lastStartedAt?: number;
  lastFinishedAt?: number;
  lastDurationMs?: number;
  lastError?: ScheduleErrorInfo;
}

/**
 * 单次运行态执行记录。
 * 区分“逻辑完成（result，超时即落定）”与“物理落定（physical，底层 Promise 真正结束才释放槽位）”。
 * 定时器自动触发路径不创建 `result` 与 `physical` 延迟 Promise，按需延迟分配以减少热路径 GC 压力。
 */
interface ActiveRun {
  readonly scheduleId: string;
  readonly runId: string;
  readonly trigger: ScheduleTrigger;
  readonly scheduledAt: number;
  readonly startedAt: number;
  readonly startedMono: number;
  readonly controller: AbortController;
  resolveResult?: (result: ScheduleRunResult) => void;
  physical?: Promise<void>;
  resolvePhysical?: () => void;
  timeoutTimer?: ClockTimer;
  timedOut: boolean;
  logicalFinished: boolean;
  physicalSettled: boolean;
}

/** 单条已注册调度的内部运行态数据结构。 */
interface EntryRuntime {
  readonly definition: NormalizedScheduleDefinition;
  task: ScheduleTask | undefined;
  readonly stats: MutableStats;
  /** 期望是否处于自动装载状态（暂停前/启动前保留意图，启动后驱动装载）。 */
  desiredArmed: boolean;
  armed: boolean;
  /** 代次计数，用于在暂停、移除或重装后丢弃旧句柄可能残余的延迟回调。 */
  generation: number;
  handle: EngineHandle | undefined;
  onceStarted: boolean;
  onceTerminal: "completed" | "failed" | undefined;
  readonly activeRuns: Map<string, ActiveRun>;
  lastSkipWarnAt: number;
  suppressedSkipWarns: number;
}

/** 重复重叠跳过 WARN 日志节流窗口（毫秒）。 */
const SKIP_WARN_THROTTLE_MS = 60_000;

/** 内部依赖注入扩展点，供单元测试替换虚拟时钟与触发引擎。 */
export interface SchedulerInternals {
  readonly clock?: Clock;
  readonly engine?: ScheduleEngine;
}

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function newStats(): MutableStats {
  return { runs: 0, succeeded: 0, failed: 0, skipped: 0, timedOut: 0 };
}

function sourceFromMetadata(module: string, provider: string, method: string): ScheduleSource {
  return Object.freeze({ type: "decorator", module, provider, method });
}

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/**
 * 进程内任务调度器。
 * 应通过 `ScheduleModule` 注册并从 Core 容器获取；构造函数仅作为模块工厂与单元测试的实现细节。
 */
export class Scheduler
  implements
    OnApplicationBootstrap,
    OnApplicationReady,
    OnApplicationShutdown,
    OnModuleDestroy,
    Disposable,
    AsyncDisposable
{
  readonly #options: NormalizedScheduleModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #events: EventBus;
  readonly #clock: Clock;
  readonly #engine: ScheduleEngine;
  readonly #logger: Logger;
  readonly #entries = new Map<string, EntryRuntime>();
  /** 已进入终态且无在途执行的动态 Once 条目 ID（按完成先后排序），供容量上限时 O(1) FIFO 淘汰。 */
  readonly #completedDynamicOnce = new Set<string>();
  /** 调度器级活动执行集合（含已被 `remove()` 移出注册表的在途执行），确保停机与释放无遗漏。 */
  readonly #activeRuns = new Set<ActiveRun>();
  #telemetryUnsubscribers: Array<() => void> | undefined;
  #telemetrySources: Set<unknown> | undefined;
  #telemetryHooks: Set<unknown> | undefined;
  #state: SchedulerState = "idle";
  #prepared = false;
  #preparePromise: Promise<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  #disposed = false;

  constructor(
    options: NormalizedScheduleModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    events: EventBus,
    internals: SchedulerInternals = {},
  ) {
    this.#options = options;
    this.#modules = modules;
    this.#events = events;
    this.#clock = internals.clock ?? systemClock;
    this.#engine = internals.engine ?? new BunScheduleEngine(this.#clock, options.keepAlive);
    // 统一通过 packageLogger 附加稳定的 package: "schedule" 字段，并在 child() 抛错时安全回退。
    this.#logger = packageLogger(logger, "schedule");
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期挂载事件订阅钩子，按 source 去重并在停机后自动退订。 */
  [TELEMETRY_ATTACH](attach: (events: EventBus) => (() => void) | void): void {
    if (typeof attach !== "function") {
      throw new ScheduleConfigurationError("Schedule telemetry attach hook must be a function.");
    }
    const source = (attach as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      this.#telemetrySources ??= new Set();
      if (this.#telemetrySources.has(source)) return;
      this.#telemetrySources.add(source);
    } else {
      this.#telemetryHooks ??= new Set();
      if (this.#telemetryHooks.has(attach)) return;
      this.#telemetryHooks.add(attach);
    }
    const unsubscribe = attach(this.#events);
    if (typeof unsubscribe === "function") {
      (this.#telemetryUnsubscribers ??= []).push(unsubscribe);
    }
  }

  /** 当前调度器生命周期状态。 */
  get state(): SchedulerState {
    return this.#state;
  }

  /**
   * 动态注册新调度任务。
   * 调度器处于 `idle` 时仅登记；处于 `running` 时立即装载，装载失败会自动回滚。
   */
  add(definition: ScheduleDefinition, task: ScheduleTask): ScheduleSnapshot {
    this.#assertAccepting("register schedules");
    if (typeof task !== "function") {
      throw new ScheduleDefinitionError("A schedule task must be a function.");
    }
    const source: ScheduleSource = Object.freeze({ type: "dynamic" });
    const normalized = normalizeScheduleDefinition(
      definition,
      this.#options,
      source,
      undefined,
      this.#clock.now(),
    );
    if (this.#entries.has(normalized.id)) throw new DuplicateScheduleError(normalized.id);
    if (this.#entries.size >= this.#options.maxSchedules) {
      this.#evictCompletedDynamicOnce(1);
      if (this.#entries.size >= this.#options.maxSchedules) {
        throw new ScheduleLimitError(this.#options.maxSchedules);
      }
    }
    const entry = this.#createEntry(normalized, task);
    this.#entries.set(normalized.id, entry);
    try {
      if (this.#state === "running" && this.#shouldArm(entry)) this.#arm(entry);
    } catch (cause) {
      this.#entries.delete(normalized.id);
      entry.task = undefined;
      throw cause;
    }
    this.#emit(SCHEDULE_EVENTS.ScheduleRegistered, {
      id: normalized.id,
      kind: normalized.kind,
      source: normalized.source,
    });
    return this.#snapshot(entry);
  }

  /** 动态注册 Cron 调度的快捷方法，等价于 `add({ kind: "cron", id, expression, ...options }, task)`。 */
  cron(
    id: string,
    expression: CronExpression | (string & {}),
    task: ScheduleTask,
    options?: Omit<CronScheduleDefinition, "kind" | "id" | "expression">,
  ): ScheduleSnapshot {
    return this.add({ ...options, kind: "cron", id, expression }, task);
  }

  /** 动态注册固定间隔调度的快捷方法，等价于 `add({ kind: "interval", id, milliseconds, ...options }, task)`。 */
  interval(
    id: string,
    milliseconds: number,
    task: ScheduleTask,
    options?: Omit<IntervalScheduleDefinition, "kind" | "id" | "milliseconds">,
  ): ScheduleSnapshot {
    return this.add({ ...options, kind: "interval", id, milliseconds }, task);
  }

  /** 动态注册一次性延迟任务的快捷方法，等价于 `add({ kind: "once", id, delay, ...options }, task)`。 */
  once(
    id: string,
    delay: number,
    task: ScheduleTask,
    options?: Omit<OnceScheduleDefinition, "kind" | "id" | "delay">,
  ): ScheduleSnapshot {
    return this.add({ ...options, kind: "once", id, delay }, task);
  }

  /**
   * 移除调度条目并取消未来触发；未知 ID 返回 `false`。
   * 默认不中止在途执行（可通过 `{ abortRunning: true }` 中止），在途执行仍受 `stop()` / `dispose()` 追踪。
   */
  remove(id: string, options?: RemoveScheduleOptions): boolean {
    const abortRunning = assertAbortRunningOptions(options);
    const entry = this.#entries.get(id);
    if (!entry) return false;
    this.#disarm(entry);
    entry.desiredArmed = false;
    if (abortRunning) this.#abortEntry(entry);
    this.#entries.delete(id);
    this.#completedDynamicOnce.delete(id);
    entry.task = undefined;
    this.#emit(SCHEDULE_EVENTS.ScheduleRemoved, { id });
    return true;
  }

  /** 读取单条调度的冻结只读快照；不存在返回 `undefined`。 */
  get(id: string): ScheduleSnapshot | undefined {
    const entry = this.#entries.get(id);
    return entry === undefined ? undefined : this.#snapshot(entry);
  }

  /** 返回按 ID 字典序排列的全部调度只读快照数组。 */
  list(): readonly ScheduleSnapshot[] {
    const snapshots = [...this.#entries.values()]
      .sort((left, right) =>
        left.definition.id < right.definition.id
          ? -1
          : left.definition.id > right.definition.id
            ? 1
            : 0,
      )
      .map((entry) => this.#snapshot(entry));
    return Object.freeze(snapshots);
  }

  /**
   * 立即手动触发一次执行，不改变周期任务的后续自动计划，返回结构化执行结果。
   * 任务自身抛错不会 reject；未知 ID、已启动/终态的 Once 或调度器停机时会抛出对应 `ScheduleError`。
   */
  async trigger(id: string): Promise<ScheduleRunResult> {
    this.#assertAccepting("trigger schedules");
    const entry = this.#entries.get(id);
    if (!entry) throw new ScheduleNotFoundError(id);
    if (
      entry.onceTerminal !== undefined ||
      (entry.definition.kind === "once" && entry.onceStarted) ||
      entry.task === undefined
    ) {
      throw new ScheduleFinishedError(id);
    }
    return this.#invoke(entry, "manual", this.#clock.now(), true);
  }

  /**
   * 暂停未来自动触发；已启动或进入终态的 Once、未知 ID 或调度器停机时返回 `false`。
   */
  pause(id: string, options?: PauseScheduleOptions): boolean {
    if (this.#unavailable()) return false;
    const abortRunning = assertAbortRunningOptions(options);
    const entry = this.#entries.get(id);
    if (
      !entry ||
      entry.onceTerminal !== undefined ||
      (entry.definition.kind === "once" && entry.onceStarted)
    ) {
      return false;
    }
    const changed = entry.desiredArmed;
    entry.desiredArmed = false;
    this.#disarm(entry);
    if (abortRunning) this.#abortEntry(entry);
    if (changed) this.#emit(SCHEDULE_EVENTS.SchedulePaused, { id });
    return true;
  }

  /**
   * 恢复未来自动触发；已启动或进入终态的 Once、未知 ID 或调度器停机时返回 `false`。
   * 恢复时若重新装载失败，会自动回滚 `desiredArmed` 状态。
   */
  resume(id: string): boolean {
    if (this.#unavailable()) return false;
    const entry = this.#entries.get(id);
    if (
      !entry ||
      entry.onceTerminal !== undefined ||
      (entry.definition.kind === "once" && entry.onceStarted)
    ) {
      return false;
    }
    if (entry.desiredArmed) return true;
    entry.desiredArmed = true;
    try {
      if (this.#state === "running" && this.#shouldArm(entry)) this.#arm(entry);
    } catch (cause) {
      entry.desiredArmed = false;
      throw cause;
    }
    this.#emit(SCHEDULE_EVENTS.ScheduleResumed, { id });
    return true;
  }

  /** 完成发现/校验（若尚未准备）并装载所有待触发条目；幂等，装载失败会回滚已创建句柄。 */
  async start(): Promise<void> {
    if (this.#unavailable()) throw new ScheduleStoppedError();
    if (this.#isRunning()) return;
    await this.#prepare();
    if (this.#unavailable()) throw new ScheduleStoppedError();
    if (this.#isRunning()) return;

    this.#state = "running";
    const armed: EntryRuntime[] = [];
    try {
      for (const entry of this.#entries.values()) {
        if (!this.#shouldArm(entry)) continue;
        this.#arm(entry);
        armed.push(entry);
      }
    } catch (cause) {
      for (const entry of armed) this.#disarm(entry);
      this.#state = "idle";
      throw cause;
    }
    this.#emit(SCHEDULE_EVENTS.SchedulerStarted, {});
  }

  /**
   * 停止未来触发、按配置中止活动执行（含已移除条目的在途执行）并在时限内等待排空；幂等。
   */
  stop(options?: StopOptions): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    if (this.#state === "stopped") return Promise.resolve();
    const normalized = normalizeStopOptions(options, this.#options);
    this.#state = "stopping";
    this.#emit(SCHEDULE_EVENTS.SchedulerStopping, {});
    const operation = this.#doStop(normalized.timeout, normalized.abortRunning);
    this.#stopPromise = operation.then(
      () => {
        this.#stopPromise = undefined;
      },
      (cause) => {
        this.#stopPromise = undefined;
        throw cause;
      },
    );
    return this.#stopPromise;
  }

  /** 启动前仅执行发现、解析与校验；自动装载推迟到 `onApplicationReady`，保证其他 bootstrap 钩子先行完成。 */
  async onApplicationBootstrap(): Promise<void> {
    if (this.#unavailable()) {
      throw new ScheduleStoppedError();
    }
    await this.#prepare();
  }

  /** 所有 bootstrap 钩子完成后触发；仅在 `autoStart: true` 时启动调度器。 */
  async onApplicationReady(): Promise<void> {
    if (this.#unavailable()) {
      throw new ScheduleStoppedError();
    }
    if (!this.#options.autoStart) return;
    await this.start();
  }

  /** 响应 Core 应用停止钩子，按模块默认 `shutdown` 配置排空。 */
  onApplicationShutdown(): Promise<void> {
    return this.stop();
  }

  /** 响应 Core 模块销毁钩子，兜底释放全部句柄与注册表（覆盖启动失败回滚路径）。 */
  onModuleDestroy(): Promise<void> {
    return this.dispose();
  }

  /**
   * 优雅停止未来触发并按配置等待在途执行排空，随后幂等释放全部调度条目与超时定时器。
   */
  async close(options?: StopOptions): Promise<void> {
    const stopping = this.stop(options);
    try {
      await stopping;
    } finally {
      await this.dispose();
    }
  }

  /** 标准异步释放协议（支持 `await using scheduler = createScheduler()`），等价于 `close()`。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /**
   * 幂等释放所有句柄、中止全部活动执行（含已移除条目的在途执行）、清理超时定时器并清空注册表。
   * 覆盖应用启动中途失败等异常回滚路径。
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#state = "stopped";
    for (const entry of this.#entries.values()) {
      this.#disarm(entry);
      entry.task = undefined;
    }
    this.#entries.clear();
    this.#completedDynamicOnce.clear();
    // 清理全部在途执行的超时定时器并发送中止信号，防止残留长周期定时器阻止进程退出或触发释放后回调。
    for (const run of this.#activeRuns) {
      this.#clearTimeoutTimer(run);
      this.#abortRun(run);
    }
    this.#activeRuns.clear();
  }

  #unavailable(): boolean {
    return this.#disposed || this.#state === "stopping" || this.#state === "stopped";
  }

  #isRunning(): boolean {
    return this.#state === "running";
  }

  #assertAccepting(action: string): void {
    if (this.#unavailable()) {
      throw new ScheduleStoppedError(
        `Cannot ${action} while the scheduler is stopping or stopped.`,
      );
    }
  }

  /** 并发去重的准备入口；若失败则清除 `#preparePromise`，允许调用方在修正后重试。 */
  #prepare(): Promise<void> {
    if (this.#prepared) return Promise.resolve();
    if (this.#preparePromise) return this.#preparePromise;
    this.#preparePromise = this.#doPrepare().then(
      () => {
        this.#prepared = true;
        this.#preparePromise = undefined;
      },
      (cause) => {
        this.#preparePromise = undefined;
        throw cause;
      },
    );
    return this.#preparePromise;
  }

  /**
   * 发现并校验模块配置中的声明式调度 Provider：
   * 1. 验证显式 `modules` 均已进入应用依赖图；
   * 2. 通过 `indexClassProviderModules` 为省略 `module` 的显式 `schedules` 推断唯一声明模块；
   * 3. 以 `(module, token)` 维度去重后扫描目标模块（未传 `schedules`/`modules` 且 `autoDiscover !== false` 时扫描全图）；
   * 4. 通过 `ref.get` / `ProviderNotReadyError` 回退策略校验 Singleton 约束（拒绝 Scoped 与 Transient）；
   * 5. 在所有异步解析完成后原子提交，避免与并发 `add()` 竞态覆盖。
   */
  async #doPrepare(): Promise<void> {
    const hasExplicit =
      this.#options.explicitDiscovery ??
      (this.#options.schedules.length > 0 || this.#options.modules.length > 0);
    const scanAll = !hasExplicit && this.#options.autoDiscover !== false;
    if (!scanAll && this.#options.schedules.length === 0 && this.#options.modules.length === 0)
      return;

    for (const module of this.#options.modules) {
      try {
        this.#modules.module(module);
      } catch (cause) {
        throw new ScheduleDefinitionError(
          `ScheduleModuleOptions.modules contains "${moduleInputName(module)}", which is not part of the application graph. ` +
            "Import it in the root module or add it to ScheduleModuleOptions.imports.",
          { cause },
        );
      }
    }

    const classProviders = this.#modules.classProviders();
    const classModules = indexClassProviderModules(classProviders);

    const resolveProviderModule = (
      token: InjectionToken<object>,
      explicit: ModuleInput | undefined,
    ): ModuleInput => {
      if (explicit !== undefined) return explicit;
      const inferred = classModules.get(token);
      if (inferred === undefined) {
        throw new ScheduleDefinitionError(
          `Cannot infer module for schedule provider "${tokenName(token)}"; declare it as a class Provider or pass an explicit module.`,
        );
      }
      if (inferred.length > 1) {
        const modules = inferred.map((module) => moduleInputName(module)).join(", ");
        throw new ScheduleDefinitionError(
          `Ambiguous module for schedule provider "${tokenName(token)}": declared in ${modules}. Pass an explicit module.`,
        );
      }
      return inferred[0]!;
    };

    // 按 (module, token) 二元组记录已登记的 Provider，避免不同模块使用相同私有 Token 时误去重。
    const requested: Array<{
      readonly provider: InjectionToken<object>;
      readonly module: ModuleInput;
    }> = [];
    const requestedByModule = new Map<ModuleInput, Set<InjectionToken>>();
    const markRequested = (module: ModuleInput, token: InjectionToken): void => {
      let tokens = requestedByModule.get(module);
      if (!tokens) {
        tokens = new Set();
        requestedByModule.set(module, tokens);
      }
      tokens.add(token);
    };

    for (const scheduled of this.#options.schedules) {
      const providerModule = resolveProviderModule(scheduled.provider, scheduled.module);
      markRequested(providerModule, scheduled.provider);
      requested.push({ provider: scheduled.provider, module: providerModule });
    }

    const discoveredModules = scanAll ? undefined : new Set(this.#options.modules);
    if (scanAll || discoveredModules!.size > 0) {
      for (const descriptor of classProviders) {
        if (discoveredModules !== undefined && !discoveredModules.has(descriptor.module)) continue;
        const token = descriptor.token as InjectionToken<object>;
        if (requestedByModule.get(descriptor.module)?.has(token)) continue;
        if (scheduledMethods(descriptor.ctor.prototype).next().done !== false) continue;
        markRequested(descriptor.module, token);
        requested.push({ provider: token, module: descriptor.module });
      }
    }

    const candidates: Array<{ definition: NormalizedScheduleDefinition; task: ScheduleTask }> = [];
    const ids = new Set<string>();

    for (const scheduled of requested) {
      let ref: ModuleRef;
      try {
        ref = this.#modules.module(scheduled.module);
      } catch (cause) {
        throw new ScheduleDefinitionError(
          `Schedule provider "${tokenName(scheduled.provider)}" requires its module to be part of the application graph.`,
          { cause },
        );
      }

      const instance = await this.#resolveSingletonProvider(ref, scheduled.provider);
      if (instance === null || typeof instance !== "object") {
        throw new ScheduleDefinitionError(
          `Scheduled provider "${tokenName(scheduled.provider)}" must resolve to an object.`,
        );
      }

      const methods = discoverScheduledMethods(instance);
      if (methods.length === 0) {
        throw new ScheduleDefinitionError(
          `Scheduled provider "${tokenName(scheduled.provider)}" in module "${ref.name}" declares no @Cron, @Interval, or @Once methods.`,
        );
      }

      const providerName = tokenName(scheduled.provider);
      const now = this.#clock.now();
      for (const method of methods) {
        const definition = normalizeScheduleDefinition(
          method.definition,
          this.#options,
          sourceFromMetadata(ref.name, providerName, method.name),
          `${providerName}.${method.name}`,
          now,
        );
        if (this.#entries.has(definition.id) || ids.has(definition.id)) {
          throw new DuplicateScheduleError(definition.id);
        }
        const handler = (instance as Record<string, unknown>)[method.name];
        if (typeof handler !== "function") {
          throw new ScheduleDefinitionError(
            `Scheduled method "${providerName}.${method.name}" is not callable.`,
          );
        }
        ids.add(definition.id);
        candidates.push({
          definition,
          task: ((context: ScheduleTaskContext) =>
            (handler as (this: object, context: ScheduleTaskContext) => unknown).call(
              instance,
              context,
            )) as ScheduleTask,
        });
      }
    }

    if (this.#unavailable()) throw new ScheduleStoppedError();
    // 异步解析期间可能有并发 add() 写入同 ID 条目，提交前再次校验以保证原子性。
    for (const candidate of candidates) {
      if (this.#entries.has(candidate.definition.id)) {
        throw new DuplicateScheduleError(candidate.definition.id);
      }
    }
    const overflow = this.#entries.size + candidates.length - this.#options.maxSchedules;
    if (overflow > 0) {
      this.#evictCompletedDynamicOnce(overflow);
      if (this.#entries.size + candidates.length > this.#options.maxSchedules) {
        throw new ScheduleLimitError(this.#options.maxSchedules);
      }
    }

    for (const candidate of candidates) {
      const entry = this.#createEntry(candidate.definition, candidate.task);
      this.#entries.set(candidate.definition.id, entry);
      this.#emit(SCHEDULE_EVENTS.ScheduleRegistered, {
        id: candidate.definition.id,
        kind: candidate.definition.kind,
        source: candidate.definition.source,
      });
    }
  }

  /**
   * 从模块句柄解析单例 Provider：
   * - 常规 eager / 同步 lazy Singleton 直接通过 `ref.get()` 同步读取；
   * - 遇 `ProviderNotReadyError` 时先 `await ref.resolve()` 完成惰性异步构建，再以 `ref.get()` 复核，
   *   从而兼容异步惰性 Singleton（及依赖 Transient 的 Singleton）并拒绝 Transient / Scoped Provider。
   */
  async #resolveSingletonProvider(ref: ModuleRef, token: InjectionToken<object>): Promise<unknown> {
    try {
      try {
        return ref.get(token);
      } catch (cause) {
        if (!(cause instanceof ProviderNotReadyError)) throw cause;
        await ref.resolve(token);
        return ref.get(token);
      }
    } catch (cause) {
      throw new ScheduleDefinitionError(
        `Unable to resolve scheduled provider "${tokenName(token)}" from module "${ref.name}". ` +
          "Decorated schedules require a singleton provider.",
        { cause },
      );
    }
  }

  #createEntry(definition: NormalizedScheduleDefinition, task: ScheduleTask): EntryRuntime {
    return {
      definition,
      task,
      stats: newStats(),
      desiredArmed: definition.enabled,
      armed: false,
      generation: 0,
      handle: undefined,
      onceStarted: false,
      onceTerminal: undefined,
      activeRuns: new Map(),
      lastSkipWarnAt: Number.NEGATIVE_INFINITY,
      suppressedSkipWarns: 0,
    };
  }

  #shouldArm(entry: EntryRuntime): boolean {
    return (
      this.#state === "running" &&
      entry.desiredArmed &&
      entry.onceTerminal === undefined &&
      !(entry.definition.kind === "once" && entry.onceStarted)
    );
  }

  #arm(entry: EntryRuntime): void {
    if (!this.#shouldArm(entry)) return;
    this.#disarm(entry);
    const generation = entry.generation;
    let handle: EngineHandle;
    try {
      handle = this.#engine.arm(entry.definition, (scheduledAt) => {
        this.#onTick(entry, generation, scheduledAt);
      });
    } catch (cause) {
      if (cause instanceof ScheduleError) throw cause;
      throw new ScheduleDefinitionError(`Unable to arm schedule "${entry.definition.id}".`, {
        cause,
      });
    }
    entry.handle = handle;
    entry.armed = true;
  }

  #disarm(entry: EntryRuntime): void {
    entry.generation++;
    const handle = entry.handle;
    entry.handle = undefined;
    entry.armed = false;
    if (!handle) return;
    try {
      handle.cancel();
    } catch (cause) {
      this.#logError(
        "schedule.cancelFailed",
        `Schedule "${entry.definition.id}" failed to cancel its trigger.`,
        cause,
        {
          schedule: entry.definition.id,
        },
      );
    }
  }

  #onTick(entry: EntryRuntime, generation: number, scheduledAt: number): void {
    if (
      this.#state !== "running" ||
      entry.generation !== generation ||
      !entry.armed ||
      entry.onceTerminal !== undefined
    ) {
      return;
    }
    if (entry.definition.kind === "once") {
      const handle = entry.handle;
      entry.handle = undefined;
      entry.armed = false;
      entry.generation++;
      if (handle) {
        try {
          handle.cancel();
        } catch (cause) {
          this.#logError(
            "schedule.onceReleaseFailed",
            `Schedule "${entry.definition.id}" failed to release its once trigger.`,
            cause,
            {
              schedule: entry.definition.id,
            },
          );
        }
      }
    }
    try {
      this.#invoke(entry, "scheduled", scheduledAt, false);
    } catch (cause) {
      this.#logError(
        "schedule.invokeFailed",
        `Schedule "${entry.definition.id}" could not start its scheduled run.`,
        cause,
        {
          schedule: entry.definition.id,
        },
      );
    }
  }

  #invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: true,
  ): Promise<ScheduleRunResult>;
  #invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: false,
  ): undefined;
  #invoke(
    entry: EntryRuntime,
    trigger: ScheduleTrigger,
    scheduledAt: number,
    awaitResult: boolean,
  ): Promise<ScheduleRunResult> | undefined {
    const definition = entry.definition;
    const active = entry.activeRuns.size;
    if (active >= definition.maxConcurrent) {
      const reason = definition.overlap === "skip" ? "overlap" : "max-concurrency";
      const runId = crypto.randomUUID();
      entry.stats.skipped++;
      // 零分配遍历查找最早的在途执行起始时间，避免高频跳过路径分配临时数组。
      let oldest: number | undefined;
      for (const activeRun of entry.activeRuns.values()) {
        if (oldest === undefined || activeRun.startedAt < oldest) {
          oldest = activeRun.startedAt;
        }
      }
      const now = this.#clock.now();
      if (now - entry.lastSkipWarnAt >= SKIP_WARN_THROTTLE_MS) {
        const suppressed = entry.suppressedSkipWarns;
        entry.lastSkipWarnAt = now;
        entry.suppressedSkipWarns = 0;
        this.#logWarn(
          "schedule.skipped",
          `Schedule "${definition.id}" skipped: ${reason === "overlap" ? "previous run is still active" : "max concurrency reached"}.`,
          {
            schedule: definition.id,
            reason,
            activeRuns: active,
            ...(oldest === undefined ? {} : { oldestRunAgeMs: now - oldest }),
            ...(suppressed > 0 ? { suppressedCount: suppressed } : {}),
          },
        );
      } else {
        entry.suppressedSkipWarns++;
        this.#logDebug(
          "schedule.skipped",
          `Schedule "${definition.id}" skipped (throttled): ${reason === "overlap" ? "previous run is still active" : "max concurrency reached"}.`,
          {
            schedule: definition.id,
            reason,
            activeRuns: active,
            ...(oldest === undefined ? {} : { oldestRunAgeMs: now - oldest }),
          },
        );
      }
      this.#emit(SCHEDULE_EVENTS.ScheduleSkipped, { id: definition.id, runId, reason });
      if (!awaitResult) return undefined;
      return Promise.resolve(
        freezeRunResult({
          id: definition.id,
          runId,
          trigger,
          status: "skipped",
          scheduledAt,
          skipReason: reason,
        }),
      );
    }

    // `trigger()` 与 once/stop 守卫保证此处 `entry.task` 一定有效。
    const task = entry.task!;

    // 先完成所有可能抛错的资源准备（runId、时钟读取、超时定时器安装），确认成功后再提交运行态，
    // 防止时钟异常导致并发槽位永久泄漏、once 被错误消耗或触发调用永久挂起。
    const runId = crypto.randomUUID();
    const startedAt = this.#clock.now();
    const startedMono = this.#clock.monotonicNow();
    const controller = new AbortController();
    const result = awaitResult ? deferred<ScheduleRunResult>() : undefined;
    const run: ActiveRun = {
      scheduleId: definition.id,
      runId,
      trigger,
      scheduledAt,
      startedAt,
      startedMono,
      controller,
      resolveResult: result?.resolve,
      timedOut: false,
      logicalFinished: false,
      physicalSettled: false,
    };

    if (definition.timeout !== undefined) {
      const timer = this.#clock.setTimeout(() => {
        this.#handleTimeout(entry, run);
      }, definition.timeout);
      if (!this.#options.keepAlive) {
        try {
          timer.unref?.();
        } catch (cause) {
          try {
            this.#clock.clearTimeout(timer);
          } catch {
            // 清理定时器失败时不掩盖原始 unref 异常
          }
          throw cause;
        }
      }
      run.timeoutTimer = timer;
    }

    if (definition.kind === "once") {
      entry.onceStarted = true;
      entry.desiredArmed = false;
      if (trigger === "manual") this.#disarm(entry);
    }

    entry.activeRuns.set(runId, run);
    this.#activeRuns.add(run);
    entry.stats.runs++;
    entry.stats.lastStartedAt = startedAt;

    const context: ScheduleTaskContext = Object.freeze({
      id: definition.id,
      runId,
      kind: definition.kind,
      source: definition.source,
      scheduledAt,
      startedAt,
      signal: controller.signal,
    });
    this.#emit(SCHEDULE_EVENTS.ScheduleStarted, {
      id: definition.id,
      runId,
      kind: definition.kind,
      scheduledAt,
      startedAt,
    });

    const wrapExecution = this.#options.wrapExecution;
    const lock = definition.lock;
    if (lock !== undefined) {
      this.#executeWithLock(entry, run, task, context, lock, wrapExecution);
      return result?.promise;
    }

    if (wrapExecution !== undefined) {
      this.#executeWithWrapper(entry, run, task, context, wrapExecution);
      return result?.promise;
    }

    let output: unknown;
    let asyncOutput: boolean;
    try {
      output = task(context);
      asyncOutput = isThenable(output);
    } catch (cause) {
      this.#settle(entry, run, true, cause);
      return result?.promise;
    }

    if (asyncOutput) {
      void Promise.resolve(output).then(
        () => this.#settle(entry, run, false, undefined),
        (cause) => this.#settle(entry, run, true, cause),
      );
    } else {
      this.#settle(entry, run, false, undefined);
    }

    return result?.promise;
  }

  #executeWithLock(
    entry: EntryRuntime,
    run: ActiveRun,
    task: ScheduleTask,
    context: ScheduleTaskContext,
    lock: ScheduleLock,
    wrapExecution: ScheduleExecutionWrapper | undefined,
  ): void {
    let acquirePromise: Promise<ScheduleLockLease | null | undefined>;
    try {
      acquirePromise = Promise.resolve(lock.acquire(entry.definition.id, context));
    } catch (cause) {
      this.#settle(entry, run, true, cause);
      return;
    }

    void acquirePromise.then(
      (lease) => {
        if (lease === null || lease === undefined) {
          this.#settleSkipped(entry, run, "lock");
          return;
        }
        if (run.timedOut || this.#disposed) {
          this.#releaseLock(entry, run, lease);
          this.#settle(entry, run, true, undefined);
          return;
        }
        const guardedTask: ScheduleTask = async (taskContext) => {
          try {
            await task(taskContext);
          } finally {
            await this.#releaseLock(entry, run, lease);
          }
        };
        if (wrapExecution !== undefined) {
          this.#executeWithWrapper(entry, run, guardedTask, context, wrapExecution, () =>
            this.#releaseLock(entry, run, lease),
          );
          return;
        }
        let output: unknown;
        let asyncOutput: boolean;
        try {
          output = guardedTask(context);
          asyncOutput = isThenable(output);
        } catch (cause) {
          this.#settle(entry, run, true, cause);
          return;
        }
        if (asyncOutput) {
          void Promise.resolve(output).then(
            () => this.#settle(entry, run, false, undefined),
            (cause) => this.#settle(entry, run, true, cause),
          );
        } else {
          this.#settle(entry, run, false, undefined);
        }
      },
      (cause) => {
        this.#settle(entry, run, true, cause);
      },
    );
  }

  async #releaseLock(entry: EntryRuntime, run: ActiveRun, lease: ScheduleLockLease): Promise<void> {
    try {
      await lease.release();
    } catch (cause) {
      this.#logError(
        "schedule.lockReleaseFailed",
        `Schedule "${entry.definition.id}" failed to release its distributed lock.`,
        cause,
        { schedule: entry.definition.id, runId: run.runId },
      );
    }
  }

  #settleSkipped(entry: EntryRuntime, run: ActiveRun, reason: "wrapper" | "lock"): void {
    if (run.physicalSettled) return;
    run.physicalSettled = true;
    this.#clearTimeoutTimer(run);
    entry.activeRuns.delete(run.runId);
    this.#activeRuns.delete(run);
    run.resolvePhysical?.();

    if (run.timedOut) {
      if (entry.onceTerminal !== undefined) this.#releaseTaskIfIdle(entry);
      return;
    }

    entry.stats.runs = Math.max(0, entry.stats.runs - 1);
    entry.stats.skipped++;
    this.#emit(SCHEDULE_EVENTS.ScheduleSkipped, {
      id: entry.definition.id,
      runId: run.runId,
      reason,
    });
    if (!run.logicalFinished) {
      run.logicalFinished = true;
      if (run.resolveResult !== undefined) {
        run.resolveResult(
          freezeRunResult({
            id: entry.definition.id,
            runId: run.runId,
            trigger: run.trigger,
            status: "skipped",
            scheduledAt: run.scheduledAt,
            skipReason: reason,
          }),
        );
      }
    }
    this.#releaseTaskIfIdle(entry);
  }

  /**
   * 在可选 `wrapExecution` 钩子环绕下执行单次任务：
   * - `next()` 幂等且仅触发一次真实任务，并准确记录任务自身的成功/失败结果；
   * - 钩子正常返回/resolve 且未调用 `next()` 时视为有意跳过本次执行，不再强制补跑；
   * - 钩子在调用 `next()` 前同步抛错或异步拒绝时记录日志并自动回退直接执行任务；
   * - 钩子在调用 `next()` 后抛错或拒绝时仅记录日志，不覆盖任务真实结果且绝不重复执行任务。
   */
  #executeWithWrapper(
    entry: EntryRuntime,
    run: ActiveRun,
    task: ScheduleTask,
    context: ScheduleTaskContext,
    wrapExecution: ScheduleExecutionWrapper,
    onSkipped?: () => void | Promise<void>,
  ): void {
    let invoked = false;
    let taskSettled = false;
    let taskFailed = false;
    let taskError: unknown;
    let taskPromise: Promise<void> | undefined;

    const invokeTask = (): Promise<void> => {
      if (taskPromise !== undefined) return taskPromise;
      invoked = true;
      let output: unknown;
      try {
        output = task(context);
      } catch (cause) {
        taskSettled = true;
        taskFailed = true;
        taskError = cause;
        taskPromise = Promise.reject(cause);
        void taskPromise.catch(() => {});
        return taskPromise;
      }
      taskPromise = Promise.resolve(output).then(
        () => {
          taskSettled = true;
        },
        (cause) => {
          taskSettled = true;
          taskFailed = true;
          taskError = cause;
          throw cause;
        },
      );
      void taskPromise.catch(() => {});
      return taskPromise;
    };

    const settleFromTask = (): void => {
      if (taskSettled) {
        this.#settle(entry, run, taskFailed, taskError);
        return;
      }
      if (!invoked && (run.timedOut || this.#disposed)) {
        this.#settle(entry, run, true, undefined);
        return;
      }
      void invokeTask().then(
        () => this.#settle(entry, run, false, undefined),
        (cause) => this.#settle(entry, run, true, cause),
      );
    };

    const wrapContext: ScheduleExecutionWrapContext = Object.freeze({
      scheduleId: entry.definition.id,
      name: entry.definition.id,
      runId: run.runId,
      attempt: 1,
    });

    let wrapped: unknown;
    try {
      wrapped = wrapExecution(wrapContext, invokeTask);
    } catch (cause) {
      this.#logError(
        "schedule.wrapExecutionFailed",
        `Schedule "${entry.definition.id}" wrapExecution hook threw.`,
        cause,
        {
          schedule: entry.definition.id,
          runId: run.runId,
        },
      );
      settleFromTask();
      return;
    }

    void Promise.resolve(wrapped).then(
      () => {
        if (!invoked) {
          this.#logDebug(
            "schedule.wrapExecutionSkippedNext",
            `Schedule "${entry.definition.id}" wrapExecution hook completed without calling next(); skipping run.`,
            { schedule: entry.definition.id, runId: run.runId },
          );
          if (onSkipped) {
            void Promise.resolve(onSkipped()).catch(() => undefined);
          }
          this.#settleSkipped(entry, run, "wrapper");
          return;
        }
        settleFromTask();
      },
      (cause) => {
        if (!invoked || !taskFailed || cause !== taskError) {
          this.#logError(
            "schedule.wrapExecutionFailed",
            `Schedule "${entry.definition.id}" wrapExecution hook failed.`,
            cause,
            {
              schedule: entry.definition.id,
              runId: run.runId,
            },
          );
        }
        settleFromTask();
      },
    );
  }

  #handleTimeout(entry: EntryRuntime, run: ActiveRun): void {
    if (run.physicalSettled || run.timedOut || this.#disposed) return;
    run.timedOut = true;
    run.timeoutTimer = undefined;
    // 仅在真正超时时才构造 ScheduleTimeoutError，避免每次常规执行都采集异常调用栈。
    const timeout = entry.definition.timeout!;
    const error = new ScheduleTimeoutError(entry.definition.id, timeout);
    const { finishedAt, durationMs } = this.#readFinishTiming(entry, run);
    const info = scheduleErrorInfo(error, finishedAt);

    entry.stats.timedOut++;
    entry.stats.lastFinishedAt = finishedAt;
    entry.stats.lastDurationMs = durationMs;
    entry.stats.lastError = info;

    run.controller.abort(error);

    this.#logError(
      "schedule.timedOut",
      `Schedule "${entry.definition.id}" timed out after ${timeout}ms; underlying work may still be running.`,
      error,
      { schedule: entry.definition.id, runId: run.runId },
    );
    this.#emit(SCHEDULE_EVENTS.ScheduleTimedOut, {
      id: entry.definition.id,
      runId: run.runId,
      timeout,
    });
    this.#reportFailure(entry, run, error, true, durationMs);

    if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "failed");

    if (!run.logicalFinished) {
      run.logicalFinished = true;
      if (run.resolveResult !== undefined) {
        run.resolveResult(
          freezeRunResult({
            id: entry.definition.id,
            runId: run.runId,
            trigger: run.trigger,
            status: "timed-out",
            scheduledAt: run.scheduledAt,
            startedAt: run.startedAt,
            finishedAt,
            durationMs,
            error: info,
          }),
        );
      }
    }
  }

  #settle(entry: EntryRuntime, run: ActiveRun, failed: boolean, error: unknown): void {
    if (run.physicalSettled) return;
    run.physicalSettled = true;
    this.#clearTimeoutTimer(run);
    entry.activeRuns.delete(run.runId);
    this.#activeRuns.delete(run);
    run.resolvePhysical?.();

    if (run.timedOut) {
      this.#logDebug(
        "schedule.afterTimeoutSettled",
        `Schedule "${entry.definition.id}" underlying run settled after its timeout.`,
        { schedule: entry.definition.id, runId: run.runId },
      );
      if (entry.onceTerminal !== undefined) this.#releaseTaskIfIdle(entry);
      return;
    }

    const { finishedAt, durationMs } = this.#readFinishTiming(entry, run);
    entry.stats.lastFinishedAt = finishedAt;
    entry.stats.lastDurationMs = durationMs;

    let info: ScheduleErrorInfo | undefined;
    if (failed) {
      entry.stats.failed++;
      info = scheduleErrorInfo(error, finishedAt);
      entry.stats.lastError = info;
      this.#logError("schedule.runFailed", `Schedule "${entry.definition.id}" failed.`, error, {
        schedule: entry.definition.id,
        runId: run.runId,
        durationMs,
      });
      this.#emit(SCHEDULE_EVENTS.ScheduleFailed, {
        id: entry.definition.id,
        runId: run.runId,
        durationMs,
        error: info,
      });
      this.#reportFailure(entry, run, error, false, durationMs);
      if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "failed");
    } else {
      entry.stats.succeeded++;
      entry.stats.lastError = undefined;
      this.#emit(SCHEDULE_EVENTS.ScheduleSucceeded, {
        id: entry.definition.id,
        runId: run.runId,
        durationMs,
      });
      if (entry.definition.kind === "once") this.#markOnceTerminal(entry, "completed");
    }

    if (!run.logicalFinished) {
      run.logicalFinished = true;
      if (run.resolveResult !== undefined) {
        const result: ScheduleRunResult = failed
          ? {
              id: entry.definition.id,
              runId: run.runId,
              trigger: run.trigger,
              status: "failed",
              scheduledAt: run.scheduledAt,
              startedAt: run.startedAt,
              finishedAt,
              durationMs,
              error: info!,
            }
          : {
              id: entry.definition.id,
              runId: run.runId,
              trigger: run.trigger,
              status: "succeeded",
              scheduledAt: run.scheduledAt,
              startedAt: run.startedAt,
              finishedAt,
              durationMs,
            };
        run.resolveResult(freezeRunResult(result));
      }
    }
    this.#releaseTaskIfIdle(entry);
  }

  /** 安全读取结束时间戳与单调耗时；自定义时钟抛错时记录日志并安全降级，保证结果 Promise 必定落定。 */
  #readFinishTiming(
    entry: EntryRuntime,
    run: ActiveRun,
  ): { readonly finishedAt: number; readonly durationMs: number } {
    let finishedAt: number;
    try {
      finishedAt = this.#clock.now();
    } catch (cause) {
      finishedAt = run.startedAt;
      this.#logError(
        "schedule.finalizeFailed",
        `Schedule "${entry.definition.id}" run finalization failed.`,
        cause,
        {
          schedule: entry.definition.id,
          runId: run.runId,
        },
      );
    }
    let durationMs: number;
    try {
      durationMs = Math.max(0, this.#clock.monotonicNow() - run.startedMono);
    } catch (cause) {
      durationMs = Math.max(0, finishedAt - run.startedAt);
      this.#logError(
        "schedule.finalizeFailed",
        `Schedule "${entry.definition.id}" run finalization failed.`,
        cause,
        {
          schedule: entry.definition.id,
          runId: run.runId,
        },
      );
    }
    return { finishedAt, durationMs };
  }

  /** 安全清理单次执行的超时定时器，防止 `clearTimeout` 异常阻断槽位回收或释放流程。 */
  #clearTimeoutTimer(run: ActiveRun): void {
    const timer = run.timeoutTimer;
    if (timer === undefined) return;
    run.timeoutTimer = undefined;
    try {
      this.#clock.clearTimeout(timer);
    } catch (cause) {
      this.#logError(
        "schedule.timeoutClearFailed",
        `Schedule "${run.scheduleId}" failed to clear its timeout timer.`,
        cause,
        {
          schedule: run.scheduleId,
          runId: run.runId,
        },
      );
    }
  }

  #markOnceTerminal(entry: EntryRuntime, status: "completed" | "failed"): void {
    if (entry.definition.kind !== "once" || entry.onceTerminal !== undefined) return;
    entry.onceTerminal = status;
    entry.desiredArmed = false;
    this.#disarm(entry);
  }

  #releaseTaskIfIdle(entry: EntryRuntime): void {
    if (entry.onceTerminal === undefined || entry.activeRuns.size > 0) return;
    entry.task = undefined;
    const definition = entry.definition;
    if (definition.kind !== "once" || this.#entries.get(definition.id) !== entry) return;
    if (definition.autoRemove) {
      this.#entries.delete(definition.id);
      this.#emit(SCHEDULE_EVENTS.ScheduleRemoved, { id: definition.id });
      return;
    }
    if (definition.source.type === "dynamic") {
      this.#completedDynamicOnce.add(definition.id);
    }
  }

  /** 在注册表达到 `maxSchedules` 容量上限时，按完成先后淘汰最早进入终态且无在途执行的动态 Once 条目。 */
  #evictCompletedDynamicOnce(needed: number): void {
    let evicted = 0;
    for (const id of this.#completedDynamicOnce) {
      this.#completedDynamicOnce.delete(id);
      this.#entries.delete(id);
      this.#emit(SCHEDULE_EVENTS.ScheduleRemoved, { id });
      if (++evicted >= needed) break;
    }
  }

  /** 按需为停机排空中的在途执行创建物理落定等待 Promise，避免常规执行路径无谓分配。 */
  #physicalPromise(run: ActiveRun): Promise<void> {
    if (run.physical === undefined) {
      const gate = deferred<void>();
      run.physical = gate.promise;
      run.resolvePhysical = gate.resolve;
    }
    return run.physical;
  }

  #abortRun(run: ActiveRun): void {
    if (run.controller.signal.aborted) return;
    run.controller.abort(abortReason());
  }

  #abortEntry(entry: EntryRuntime): void {
    for (const run of entry.activeRuns.values()) {
      this.#abortRun(run);
    }
  }

  async #doStop(timeout: number, abortRunning: boolean): Promise<void> {
    const entries = [...this.#entries.values()];
    for (const entry of entries) this.#disarm(entry);

    // 使用调度器级 #activeRuns 快照，确保此前被 remove() 的在途执行同样被中止与等待。
    const activeRuns = [...this.#activeRuns];
    if (abortRunning) {
      for (const run of activeRuns) this.#abortRun(run);
    }

    const waits = activeRuns.map((run) => this.#physicalPromise(run));
    try {
      await waitForRuns(this.#clock, waits, timeout);
      const unfinishedSet = new Set<string>();
      for (const run of activeRuns) {
        if (!run.physicalSettled) unfinishedSet.add(run.scheduleId);
      }
      const unfinished = [...unfinishedSet];
      if (unfinished.length > 0) {
        this.#logWarn(
          "scheduler.stopTimeout",
          `Scheduler stopping with ${unfinished.length} schedule(s) still running after ${timeout}ms.`,
          { schedules: unfinished, timeout },
        );
      }
      this.#state = "stopped";
      this.#emit(SCHEDULE_EVENTS.SchedulerStopped, { unfinished: Object.freeze(unfinished) });
    } finally {
      for (const entry of entries) entry.task = undefined;
      if (this.#telemetryUnsubscribers !== undefined) {
        const unsubs = this.#telemetryUnsubscribers;
        this.#telemetryUnsubscribers = undefined;
        for (const unsub of unsubs) {
          try {
            unsub();
          } catch {
            // 遥测退订失败不得阻断调度器关闭流程。
          }
        }
      }
      this.#state = "stopped";
    }
  }

  #statusOf(entry: EntryRuntime): ScheduleStatus {
    if (entry.onceTerminal !== undefined) return entry.onceTerminal;
    if (this.#state === "stopping" || this.#state === "stopped") return "stopped";
    // 一次性任务启动后在落定前不再处于待触发或暂停状态，返回 registered 并由 stats.activeRuns 反映运行中。
    if (this.#state === "idle" || (entry.definition.kind === "once" && entry.onceStarted)) {
      return "registered";
    }
    return entry.desiredArmed ? "scheduled" : "paused";
  }

  #snapshot(entry: EntryRuntime): ScheduleSnapshot {
    const nextRunAt = entry.armed ? entry.handle?.nextRunAt() : undefined;
    const stats: ScheduleStats = freezeStats({
      ...entry.stats,
      activeRuns: entry.activeRuns.size,
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
    });
    return Object.freeze({
      definition: entry.definition,
      status: this.#statusOf(entry),
      stats,
    });
  }

  #reportFailure(
    entry: EntryRuntime,
    run: ActiveRun,
    error: unknown,
    timedOut: boolean,
    durationMs: number,
  ): void {
    const hook = this.#options.onError;
    if (!hook) return;
    const context: ScheduleFailureContext = Object.freeze({
      id: entry.definition.id,
      runId: run.runId,
      kind: entry.definition.kind,
      source: entry.definition.source,
      startedAt: run.startedAt,
      durationMs,
      timedOut,
      error,
    });
    try {
      const result = hook(context);
      if (isThenable(result)) {
        void Promise.resolve(result).catch((cause) => {
          this.#logError("schedule.onErrorRejected", "Schedule onError hook rejected.", cause);
        });
      }
    } catch (cause) {
      this.#logError("schedule.onErrorThrew", "Schedule onError hook threw.", cause);
    }
  }

  #emit(event: string, payload: Readonly<Record<string, unknown>>): void {
    try {
      this.#events.emit(event, Object.freeze(payload));
    } catch (cause) {
      this.#logError(
        "schedule.eventListenerFailed",
        `Schedule event "${event}" listener failed.`,
        cause,
        { eventName: event },
      );
    }
  }

  #logError(
    event: string,
    message: string,
    error?: unknown,
    context?: Readonly<Record<string, unknown>>,
  ): void {
    try {
      this.#logger.error(message, error, { event, ...context });
    } catch {
      // 日志属于旁路能力，异常绝不能影响调度执行。
    }
  }

  #logWarn(event: string, message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.#logger.warn(message, { event, ...context });
    } catch {
      // 忽略日志输出异常
    }
  }

  #logDebug(event: string, message: string, context?: Readonly<Record<string, unknown>>): void {
    try {
      this.#logger.debug(message, { event, ...context });
    } catch {
      // 忽略日志输出异常
    }
  }
}

Object.defineProperty(Scheduler.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "schedule",
  enumerable: false,
});
