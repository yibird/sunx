import type {
  AsyncModuleConfig,
  InjectionToken,
  Logger,
  ModuleInput,
  ProviderDependency,
} from "@sunxjs/core";
import type {
  OverlapPolicy,
  ScheduleExecutionWrapper,
  ScheduleFailureContext,
  ScheduleLock,
} from "../types.ts";

/** Bun / Node 32 位有符号定时器最大延迟上限（约 24.8 天），超过会被运行时钳制为 1ms。 */
export const MAX_TIMER_DELAY = 2_147_483_647;
/** 默认允许注册的最大调度条目数。 */
export const DEFAULT_MAX_SCHEDULES = 10_000;
/** 默认关闭排空等待上限（毫秒）。 */
export const DEFAULT_SHUTDOWN_TIMEOUT = 10_000;

/** 显式注册单个带调度装饰器的 Provider 条目。 */
export interface ScheduledProvider {
  /** 包含调度装饰器方法的 Provider Token。 */
  readonly provider: InjectionToken<object>;
  /**
   * 声明模块（支持 `defineModule` 对象或 `@Module` 类）。
   * 省略时从唯一的 class Provider 声明推断；工厂、`useValue`、alias 或多模块声明时必须显式提供。
   */
  readonly module?: ModuleInput;
}

/** `schedules` 数组支持的条目形态：直接传 Token 或完整配置对象。 */
export type ScheduledProviderInput = InjectionToken<object> | ScheduledProvider;

/** 调度器关闭排空配置。 */
export interface ScheduleShutdownOptions {
  /** 等待活动执行落定的最长时间（毫秒），默认 `10_000`。 */
  readonly timeout?: number;
  /** 关闭时是否向活动执行发送中止信号，默认 `true`。 */
  readonly abortRunning?: boolean;
}

/** `ScheduleModule.forRoot()` 模块配置选项。 */
export interface ScheduleModuleOptions {
  /** 是否在 `onApplicationReady` 阶段自动启动调度器，默认 `true`。 */
  readonly autoStart?: boolean;
  /**
   * 未指定 `schedules` 与 `modules` 时，是否自动扫描应用图中所有带调度装饰器的 class Provider，默认 `true`。
   * 设为 `false` 可关闭隐式全图扫描，仅启用显式注册或动态 `add()`。
   */
  readonly autoDiscover?: boolean;
  /**
   * 动态注册的 `once` 任务在进入终态且全部在途执行落定后是否立即自动移出注册表，默认 `false`。
   * 即使为 `false`，当注册表达到 `maxSchedules` 上限时也会按完成顺序自动淘汰最早的已完成动态 `once` 条目。
   */
  readonly autoRemoveCompletedOnce?: boolean;
  /** Cron 默认 IANA 时区，默认 `"UTC"`。 */
  readonly timezone?: string;
  /** 默认重叠处理策略，默认 `"skip"`。 */
  readonly overlap?: OverlapPolicy;
  /** `"allow"` 模式默认最大并发数，默认 `1`。 */
  readonly maxConcurrent?: number;
  /** 默认单次执行超时时间（毫秒）；省略表示不限制。 */
  readonly timeout?: number;
  /** 是否保持定时器与 Cron 句柄引用以阻止进程退出，默认 `true`；设为 `false` 会调用 `unref()`。 */
  readonly keepAlive?: boolean;
  /** 允许注册的最大调度条目数，默认 `10_000`。 */
  readonly maxSchedules?: number;
  /** 显式指定要注册的带调度装饰器 Provider 列表；提供后进入精确模式，不再全图自动发现。 */
  readonly schedules?: readonly ScheduledProviderInput[];
  /**
   * 要扫描的业务模块列表（支持 `defineModule` 对象或 `@Module` 类）：
   * 自动注册其中带 `@Cron` / `@Interval` / `@Once` 的 class Provider。
   * 模块必须已进入应用图（根模块导入或通过 `imports` 引入）；显式 `schedules` 优先。
   * 省略且未指定 `schedules` 且 `autoDiscover !== false` 时，默认扫描全应用图中的 class Provider。
   */
  readonly modules?: readonly ModuleInput[];
  /** 需要随调度模块一并引入应用图的附加模块列表。 */
  readonly imports?: readonly ModuleInput[];
  /** 可选自定义 Logger；省略时使用 Core 注入的 `LOGGER`。 */
  readonly logger?: Logger;
  /** 可选失败/超时旁路回调；调度器不会等待其返回 Promise，抛错亦被隔离。 */
  readonly onError?: (context: ScheduleFailureContext) => void | Promise<void>;
  /** 可选执行包装钩子，环绕每次调度执行以注入 `AsyncLocalStorage` 上下文或追踪 Span；钩子异常会被安全隔离。 */
  readonly wrapExecution?: ScheduleExecutionWrapper;
  /** 可选默认分布式锁实现，用于在多实例部署中协调单节点执行互斥。 */
  readonly lock?: ScheduleLock;
  /** 停机排空配置。 */
  readonly shutdown?: ScheduleShutdownOptions;
  /** 是否注册为受控全局模块，默认 `false`（仅 `ScheduleModule.forRoot()` 使用）。 */
  readonly global?: boolean;
}

/** `ScheduleModule.forRootAsync()` 异步配置；`imports` 同时参与工厂依赖和目标模块图。 */
export type ScheduleModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<ScheduleModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

/** `Scheduler.remove()` 操作选项。 */
export interface RemoveScheduleOptions {
  /** 是否向该调度当前活动中的执行发送中止信号，默认 `false`。 */
  readonly abortRunning?: boolean;
}

/** `Scheduler.pause()` 操作选项。 */
export interface PauseScheduleOptions {
  /** 是否向该调度当前活动中的执行发送中止信号，默认 `false`。 */
  readonly abortRunning?: boolean;
}

/** `Scheduler.stop()` 操作选项，未提供字段回退到模块级 `shutdown` 配置。 */
export interface StopOptions {
  /** 等待活动执行落定的最长时间（毫秒），默认取模块 `shutdown.timeout`。 */
  readonly timeout?: number;
  /** 是否向活动执行发送中止信号，默认取模块 `shutdown.abortRunning`。 */
  readonly abortRunning?: boolean;
}

/** 规范化并冻结后的调度模块配置。 */
export interface NormalizedScheduleModuleOptions {
  readonly autoStart: boolean;
  readonly autoDiscover?: boolean;
  readonly explicitDiscovery?: boolean;
  readonly autoRemoveCompletedOnce?: boolean;
  readonly timezone: string;
  readonly overlap: OverlapPolicy;
  readonly maxConcurrent: number;
  readonly timeout?: number;
  readonly keepAlive: boolean;
  readonly maxSchedules: number;
  readonly schedules: readonly ScheduledProvider[];
  readonly modules: readonly ModuleInput[];
  readonly imports: readonly ModuleInput[];
  readonly logger?: Logger;
  readonly onError?: (context: ScheduleFailureContext) => void | Promise<void>;
  readonly wrapExecution?: ScheduleExecutionWrapper;
  readonly lock?: ScheduleLock;
  readonly shutdown: {
    readonly timeout: number;
    readonly abortRunning: boolean;
  };
}

/** 规范化后的 `forRootAsync` 静态配置。 */
export interface NormalizedScheduleModuleAsyncOptions<D extends readonly ProviderDependency[]> {
  readonly global: boolean;
  readonly imports: readonly ModuleInput[];
  readonly inject: readonly ProviderDependency[];
  readonly useFactory: ScheduleModuleAsyncOptions<D>["useFactory"];
}
