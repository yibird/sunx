/** 支持的调度类型。 */
export type ScheduleKind = "cron" | "interval" | "once";

/** 上一次执行尚未结束时，新触发到达的处理策略。 */
export type OverlapPolicy = "skip" | "allow";

/** 分布式锁租约句柄。 */
export interface ScheduleLockLease {
  release(): void | Promise<void>;
}

/** 可选分布式锁接口，用于在多实例部署中协调单节点执行互斥。 */
export interface ScheduleLock {
  acquire(
    scheduleName: string,
    context: ScheduleTaskContext,
  ): Promise<ScheduleLockLease | null | undefined>;
}

/** 各类调度共享的可选配置。 */
export interface CommonScheduleOptions {
  /** 稳定的任务唯一标识；装饰器任务省略时默认为 `${ProviderName}.${methodName}`。 */
  readonly id?: string;
  /** 调度器启动时是否自动装载，默认 `true`；设为 `false` 等价于初始暂停。 */
  readonly enabled?: boolean;
  /** 重叠策略，默认继承模块级配置（模块默认 `"skip"`）。 */
  readonly overlap?: OverlapPolicy;
  /** `"allow"` 模式下的最大并发执行数；`"skip"` 模式与 `"once"` 任务固定为 `1`。 */
  readonly maxConcurrent?: number;
  /** 单次执行超时时间（毫秒）；省略表示不限制。 */
  readonly timeout?: number;
  /** 可选分布式锁实现，覆盖模块级 `lock`。 */
  readonly lock?: ScheduleLock;
  /** 诊断用任务描述，不参与唯一性校验。 */
  readonly description?: string;
}

/** `@Cron` 装饰器选项。 */
export interface CronOptions extends CommonScheduleOptions {
  /** IANA 时区名称；省略时继承模块默认时区（`"UTC"`）。 */
  readonly timezone?: string;
}

/** `@Interval` 装饰器选项。 */
export type IntervalOptions = CommonScheduleOptions;

/** `@Once` 装饰器选项；一次性任务不适用 `overlap` / `maxConcurrent`。 */
export interface OnceOptions extends Omit<CommonScheduleOptions, "overlap" | "maxConcurrent"> {
  /** 一次性任务进入终态且无在途执行后是否自动从注册表移除，默认 `false`。 */
  readonly autoRemove?: boolean;
}

/** 动态注册调度定义的公共基础字段。 */
export interface BaseScheduleDefinition {
  /** 任务唯一标识（非空、非纯空白、长度不超过 256 且不含控制字符）。 */
  readonly id: string;
  /** 调度器启动时是否自动装载，默认 `true`。 */
  readonly enabled?: boolean;
  /** 重叠策略，默认继承模块配置。 */
  readonly overlap?: OverlapPolicy;
  /** 允许重叠时的最大并发数；`"skip"` 模式与 `"once"` 任务有效值固定为 `1`。 */
  readonly maxConcurrent?: number;
  /** 单次执行超时时间（毫秒）。 */
  readonly timeout?: number;
  /** 可选分布式锁实现，覆盖模块级 `lock`。 */
  readonly lock?: ScheduleLock;
  /** 诊断用任务描述。 */
  readonly description?: string;
}

/** Cron 表达式调度定义。 */
export interface CronScheduleDefinition extends BaseScheduleDefinition {
  readonly kind: "cron";
  /** 5 字段 Cron 表达式或命名表达式（如 `@daily`）。 */
  readonly expression: string;
  /** IANA 时区名称；省略时继承模块默认时区。 */
  readonly timezone?: string;
}

/** 固定时间间隔调度定义。 */
export interface IntervalScheduleDefinition extends BaseScheduleDefinition {
  readonly kind: "interval";
  /** 触发周期（毫秒，范围 `1` 至 `2_147_483_647`）。 */
  readonly milliseconds: number;
}

/** 一次性延迟任务调度定义；一次性任务不适用 `overlap` / `maxConcurrent`。 */
export interface OnceScheduleDefinition extends Omit<
  BaseScheduleDefinition,
  "overlap" | "maxConcurrent"
> {
  readonly kind: "once";
  /** 延迟时间（毫秒，范围 `0` 至 `2_147_483_647`）。 */
  readonly delay: number;
  /** 一次性任务进入终态且无在途执行后是否自动从注册表移除；动态注册默认继承模块 `autoRemoveCompletedOnce`。 */
  readonly autoRemove?: boolean;
}

/** 动态注册支持的调度定义联合类型。 */
export type ScheduleDefinition =
  CronScheduleDefinition | IntervalScheduleDefinition | OnceScheduleDefinition;

/** 规范化后的调度定义公共字段（所有默认值均已合并）。 */
export interface NormalizedScheduleBase {
  readonly id: string;
  readonly enabled: boolean;
  readonly overlap: OverlapPolicy;
  readonly maxConcurrent: number;
  readonly timeout?: number;
  readonly lock?: ScheduleLock;
  readonly description?: string;
  readonly source: ScheduleSource;
}

/** 规范化并冻结后的调度定义，对外暴露于 `ScheduleSnapshot.definition`。 */
export type NormalizedScheduleDefinition =
  | (NormalizedScheduleBase & {
      readonly kind: "cron";
      readonly expression: string;
      readonly timezone: string;
    })
  | (NormalizedScheduleBase & {
      readonly kind: "interval";
      readonly milliseconds: number;
    })
  | (NormalizedScheduleBase & {
      readonly kind: "once";
      readonly delay: number;
      readonly autoRemove?: boolean;
    });

/** 调度条目的注册来源诊断信息（按 `type` 判别）。 */
export type ScheduleSource =
  | {
      readonly type: "dynamic";
    }
  | {
      readonly type: "decorator";
      /** 装饰器任务声明所属模块名。 */
      readonly module: string;
      /** 装饰器任务所属 Provider 名称。 */
      readonly provider: string;
      /** 装饰器任务对应的方法名。 */
      readonly method: string;
    };

/** 单次任务执行上下文，传入任务函数与被装饰方法。 */
export interface ScheduleTaskContext {
  /** 调度定义 ID。 */
  readonly id: string;
  /** 本次执行的唯一标识，可用于日志关联与幂等键。 */
  readonly runId: string;
  /** 调度类型。 */
  readonly kind: ScheduleKind;
  /** 调度来源元数据。 */
  readonly source: ScheduleSource;
  /** 计划触发时间（epoch 毫秒）；Interval 报告实际派发时间，手动触发报告调用时间。 */
  readonly scheduledAt: number;
  /** 实际开始执行时间（epoch 毫秒）。 */
  readonly startedAt: number;
  /** 协作式取消信号（超时、暂停、移除或关闭时触发）。 */
  readonly signal: AbortSignal;
}

/** 调度任务执行函数签名。 */
export type ScheduleTask = (context: ScheduleTaskContext) => void | Promise<void>;

/** 调度器整体生命周期状态。 */
export type SchedulerState = "idle" | "running" | "stopping" | "stopped";

/** 单个调度条目的对外状态；判断是否正在执行请读取 `stats.activeRuns > 0`。 */
export type ScheduleStatus =
  "registered" | "scheduled" | "paused" | "completed" | "failed" | "stopped";

/** 可序列化的结构化错误信息。 */
export interface ScheduleErrorInfo {
  readonly name: string;
  readonly message: string;
  /** 错误发生时间（epoch 毫秒）。 */
  readonly occurredAt: number;
}

/** 单个调度条目的运行统计快照（进程内观测数据，不持久化）。 */
export interface ScheduleStats {
  /** 实际开始执行的次数（不含被跳过的触发）。 */
  readonly runs: number;
  /** 成功完成次数。 */
  readonly succeeded: number;
  /** 非超时异常失败次数。 */
  readonly failed: number;
  /** 因重叠或并发上限被跳过的次数。 */
  readonly skipped: number;
  /** 触发超时的次数。 */
  readonly timedOut: number;
  /** 底层 Promise 尚未落定的执行数（包含已逻辑超时但尚未结束的实例）。 */
  readonly activeRuns: number;
  /** 最近一次开始执行的时间（epoch 毫秒）。 */
  readonly lastStartedAt?: number;
  /** 最近一次结束（成功、失败或超时）的时间（epoch 毫秒）。 */
  readonly lastFinishedAt?: number;
  /** 最近一次执行耗时（毫秒，基于单调时钟）。 */
  readonly lastDurationMs?: number;
  /** 最近一次失败或超时的错误摘要；后续执行成功后清空。 */
  readonly lastError?: ScheduleErrorInfo;
  /** 最佳努力估算的下一次自动触发时间（epoch 毫秒）；未装载时为 `undefined`。 */
  readonly nextRunAt?: number;
}

/** 单个调度条目的冻结只读快照。 */
export interface ScheduleSnapshot {
  readonly definition: Readonly<NormalizedScheduleDefinition>;
  readonly status: ScheduleStatus;
  readonly stats: Readonly<ScheduleStats>;
}

/** 执行触发来源：自动调度或手动 `trigger()`。 */
export type ScheduleTrigger = "scheduled" | "manual";

interface ScheduleRunResultBase {
  readonly id: string;
  readonly runId: string;
  readonly trigger: ScheduleTrigger;
  readonly scheduledAt: number;
}

/** 单次触发的结构化执行结果（按 `status` 判别的冻结联合类型）。 */
export type ScheduleRunResult =
  | (ScheduleRunResultBase & {
      readonly status: "succeeded";
      readonly startedAt: number;
      readonly finishedAt: number;
      readonly durationMs: number;
      readonly error?: undefined;
      readonly skipReason?: undefined;
    })
  | (ScheduleRunResultBase & {
      readonly status: "failed" | "timed-out";
      readonly startedAt: number;
      readonly finishedAt: number;
      readonly durationMs: number;
      readonly error: ScheduleErrorInfo;
      readonly skipReason?: undefined;
    })
  | (ScheduleRunResultBase & {
      readonly status: "skipped";
      readonly startedAt?: undefined;
      readonly finishedAt?: undefined;
      readonly durationMs?: undefined;
      readonly error?: undefined;
      readonly skipReason: "overlap" | "max-concurrency" | "wrapper" | "lock";
    });

/** 传给模块级 `onError` 钩子的失败/超时上下文。 */
export interface ScheduleFailureContext {
  readonly id: string;
  readonly runId: string;
  readonly kind: ScheduleKind;
  readonly source: ScheduleSource;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly error: unknown;
}

/** 传给 `wrapExecution` 执行包装钩子的上下文信息（冻结对象）。 */
export interface ScheduleExecutionWrapContext {
  /** 调度定义唯一 ID。 */
  readonly scheduleId: string;
  /** 调度可读名称（与 `scheduleId` 对应，便于统一日志与追踪字段）。 */
  readonly name: string;
  /** 本次执行的唯一标识。 */
  readonly runId: string;
  /** 本次执行的尝试序号（`@sunxjs/schedule` 不内置重试，固定为 `1`）。 */
  readonly attempt: number;
}

/** 环绕单次调度任务执行的包装钩子，可用于绑定 `AsyncLocalStorage` 上下文或 OTel Span。 */
export type ScheduleExecutionWrapper = <T>(
  context: ScheduleExecutionWrapContext,
  next: () => Promise<T>,
) => Promise<T>;
