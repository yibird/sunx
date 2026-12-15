import type { ScopeContext } from "@sunxjs/core";

/**
 * 队列驱动显式声明的能力矩阵。
 * `@sunxjs/queue` 对能力采取诚实声明原则：调用方请求未支持能力时立即抛出 `QueueCapabilityError`，
 * 绝不静默忽略或伪造语义。
 */
export interface QueueDriverCapabilities {
  /** 是否支持 `delayMs > 0` 延迟投递。 */
  readonly delay: boolean;
  /** 是否支持 `priority` 任务优先级排序（数值越小优先级越高）。 */
  readonly priority: boolean;
  /** 是否支持按 `jobId`（`deduplicationKey`）去重。 */
  readonly deduplication: boolean;
  /** 是否支持按 `jobId` 随机查询状态（`getJob`）与移除（`removeJob`）。 */
  readonly jobLookup: boolean;
  /** 是否支持死信队列列表、重放与清空。 */
  readonly deadLetter: boolean;
  /** 是否支持读取队列统计快照（`getStats`）。 */
  readonly stats: boolean;
  /**
   * 是否由驱动底层原生接管重试与退避调度（例如 BullMQ 内部的 Redis Lua 重试引擎）。
   * 设为 `true` 时，运行时只负责单次执行、作用域、超时与可观测性，不再重复触发托管重试。
   */
  readonly nativeRetry?: boolean;
}

/** 失败重试退避策略配置。 */
export interface QueueBackoffOptions {
  /** `fixed`: 固定延迟；`exponential`: 指数退避 `delayMs * 2^(attempt - 1)`。 */
  readonly type: "fixed" | "exponential";
  /** 基础退避毫秒数（>= 0 整数）。 */
  readonly delayMs: number;
  /** 退避上限毫秒数（可选，>= 0 整数）。 */
  readonly maxDelayMs?: number;
  /** 是否叠加 0–25% 随机抖动，默认 `false`；分布式重试建议开启避免惊群。 */
  readonly jitter?: boolean;
}

/** 单条任务入队选项。 */
export interface EnqueueOptions {
  /** 自定义任务 ID；同时在支持 `deduplication` 的驱动上作为去重键。 */
  readonly jobId?: string;
  /** 延迟投递毫秒数（`> 0` 要求驱动 `capabilities.delay === true`）。 */
  readonly delayMs?: number;
  /** 任务优先级（`>= 0` 整数，数值越小优先级越高；要求 `capabilities.priority === true`）。 */
  readonly priority?: number;
  /** 最大尝试次数（包含首次执行，`>= 1`）。 */
  readonly maxAttempts?: number;
  /** 重试退避策略。 */
  readonly backoff?: QueueBackoffOptions;
  /** 单次执行超时毫秒数（`>= 1` 整数）。 */
  readonly timeout?: number;
  /** 去重窗口毫秒数（可选，例如 Redis `SET NX PX` 过期时间）。 */
  readonly deduplicationTtlMs?: number;
  /** 随任务传递的只读字符串元数据头。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 驱动专有逃生口参数（如 RabbitMQ 的 `exchange` / `routingKey` / `headers`）。 */
  readonly driverOptions?: Readonly<Record<string, unknown>>;
}

/** 批量入队单条描述。 */
export interface EnqueueBatchItem<T = unknown> {
  readonly name: string;
  readonly data: T;
  readonly options?: EnqueueOptions;
}

/** 入队成功返回的精简任务句柄。 */
export interface EnqueuedJob {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly deduplicated: boolean;
}

/** 任务生命周期状态枚举。 */
export type JobStatus = "waiting" | "delayed" | "active" | "completed" | "failed" | "dead-lettered";

/** 反序列化后的任务状态快照（由 `Queue.getJob()` 返回）。 */
export interface JobRecord<T = unknown> {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly data: T;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: JobStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  readonly delayMs?: number;
  readonly createdAt: number;
  readonly availableAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly failedReason?: string;
}

/** 死信查询分页选项。 */
export interface ListDeadLettersOptions {
  /** 最大返回条数（默认 100）。 */
  readonly limit?: number;
  /** 起始偏移量（默认 0）。 */
  readonly offset?: number;
}

/** 反序列化后的死信记录（由 `Queue.listDeadLetters()` 返回）。 */
export interface DeadLetterRecord<T = unknown> {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly data: T;
  readonly headers: Readonly<Record<string, string>>;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly reason: string;
  readonly failedAt: number;
  readonly createdAt: number;
}

/** 队列实时统计快照。 */
export interface QueueStats {
  readonly queue: string;
  readonly waiting: number;
  readonly delayed: number;
  readonly active: number;
  readonly completed: number;
  readonly failed: number;
  readonly deadLettered: number;
  readonly paused: boolean;
}

/** 每次消费任务时传入处理器的不可变上下文。 */
export interface JobContext<T = unknown> {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly data: T;
  readonly headers: Readonly<Record<string, string>>;
  /** 当前尝试次数（从 1 开始计数）。 */
  readonly attempt: number;
  /** 最大允许尝试次数。 */
  readonly maxAttempts: number;
  /** 入队时间戳（epoch ms）。 */
  readonly createdAt: number;
  /** 本次消费开始时间戳（epoch ms）。 */
  readonly startedAt: number;
  /** 超时或应用关闭时触发的协作取消信号。 */
  readonly signal: AbortSignal;
  /** Core 创建的 `kind: "job"` 独立作用域，任务结束后自动 `dispose()`。 */
  readonly scope: ScopeContext;
  /** 写入绑定当前任务上下文的结构化日志（异常自动隔离）。 */
  log(message: string, context?: Record<string, unknown>): void;
}

/** 任务处理函数签名。 */
export type JobHandler<T = unknown> = (job: JobContext<T>) => void | Promise<void>;

/** 任务负载序列化契约。驱动层仅存储序列化后的字符串。 */
export interface QueueSerializer {
  serialize(value: unknown): string;
  deserialize<T = unknown>(raw: string): T;
}

/** 观测事件分类。 */
export type QueueObservationKind =
  | "enqueued"
  | "started"
  | "completed"
  | "retrying"
  | "failed"
  | "deadLettered"
  | "timedOut";

/** 传递给 `QueueObserver` 的只读观测记录。 */
export interface QueueObservation {
  readonly kind: QueueObservationKind;
  readonly queue: string;
  readonly jobId: string;
  readonly jobName: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly durationMs?: number;
  readonly error?: unknown;
  readonly reason?: string;
  readonly timestamp: number;
}

/** 可插拔队列观测器（用于指标采集、Tracing、审计等；异常会被管理器完全隔离）。 */
export interface QueueObserver {
  record(observation: QueueObservation): void | Promise<void>;
}

/** `QueueInterceptor.onEnqueue` 收到的入队上下文；允许原地补充或修改 `headers`。 */
export interface QueueEnqueueInterceptorContext {
  readonly queue: string;
  readonly jobName: string;
  readonly headers: Record<string, string>;
}

/**
 * 全局队列拦截器（用于分布式链路追踪透传、`AsyncLocalStorage` 上下文恢复、租户上下文注入等）。
 * 拦截器自身异常由运行时隔离，不会阻断入队或吞没处理器真实错误。
 */
export interface QueueInterceptor {
  /** 任务入队前同步调用，可在 `context.headers` 中注入元数据头（如 `traceparent`、`x-request-id`）。 */
  onEnqueue?(context: QueueEnqueueInterceptorContext): void;
  /** 包裹每次任务消费执行（同时覆盖函数式 Worker 与 `@Processor`/`@Process`）。 */
  wrapExecution?<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T>;
}

/** 可抽象定时器句柄，允许调用 `unref()` 避免阻止进程自然退出。 */
export interface QueueTimerHandle {
  unref?(): void;
}

/** 可注入时钟抽象，便于单元测试以 0ms 确定性推进延迟任务与超时逻辑。 */
export interface QueueClock {
  now(): number;
  monotonicNow(): number;
  setTimeout(callback: () => void, delayMs: number): QueueTimerHandle;
  clearTimeout(handle: QueueTimerHandle): void;
}

/** 默认系统时钟实现；所有定时器默认调用 `unref()`，不阻止进程退出。 */
export class SystemQueueClock implements QueueClock {
  now(): number {
    return Date.now();
  }

  monotonicNow(): number {
    return performance.now();
  }

  setTimeout(callback: () => void, delayMs: number): QueueTimerHandle {
    const timer = globalThis.setTimeout(callback, delayMs);
    if (typeof (timer as QueueTimerHandle).unref === "function") {
      (timer as QueueTimerHandle).unref!();
    }
    return timer as unknown as QueueTimerHandle;
  }

  clearTimeout(handle: QueueTimerHandle): void {
    globalThis.clearTimeout(handle as unknown as ReturnType<typeof globalThis.setTimeout>);
  }
}

/** 共享系统时钟单例。 */
export const systemQueueClock: QueueClock = new SystemQueueClock();

/** 管理器向驱动层提交的已序列化任务信封。 */
export interface DriverJobEnvelope {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  /** 入队时的已完成尝试次数（新任务为 0，重投时随驱动递增）。 */
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  readonly delayMs: number;
  readonly backoff?: QueueBackoffOptions;
  readonly timeout?: number;
  readonly deduplicationKey?: string;
  readonly deduplicationTtlMs?: number;
  readonly createdAt: number;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
}

/** 驱动入队返回值。 */
export interface DriverEnqueueResult {
  readonly id: string;
  readonly deduplicated?: boolean;
}

/** 驱动拒绝/重试反馈参数。 */
export interface DriverNackOptions {
  /** 是否重新投递以进行下一次重试。 */
  readonly requeue: boolean;
  /** 重新投递前的延迟毫秒数。 */
  readonly delayMs?: number;
  /** `requeue === false` 时是否路由至死信队列。 */
  readonly deadLetter?: boolean;
  /** 失败原因摘要。 */
  readonly reason?: string;
  /** 原始错误对象（供原生重试驱动如 BullMQ 透传）。 */
  readonly error?: unknown;
  /** 是否不可恢复失败（指示原生重试驱动跳过剩余重试）。 */
  readonly unrecoverable?: boolean;
}

/** 驱动层向消费者交付的单次任务投递句柄。 */
export interface DriverDelivery {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  /** 本次消费尝试序号（1-based）。 */
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  readonly backoff?: QueueBackoffOptions;
  readonly timeout?: number;
  readonly createdAt: number;
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  /** 确认任务处理成功。 */
  ack(): Promise<void>;
  /** 报告任务处理失败，按选项触发重试或进入死信。 */
  nack(options: DriverNackOptions): Promise<void>;
}

/** 驱动层返回的未反序列化任务记录。 */
export interface DriverJobRecord {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: JobStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly priority?: number;
  readonly delayMs?: number;
  readonly createdAt: number;
  readonly availableAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly failedReason?: string;
}

/** 驱动层返回的未反序列化死信记录。 */
export interface DriverDeadLetterRecord {
  readonly id: string;
  readonly queue: string;
  readonly name: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly reason: string;
  readonly failedAt: number;
  readonly createdAt: number;
}

/** 驱动消费启动参数。 */
export interface DriverConsumeOptions {
  /** 单个队列消费者的最大并发处理数（>= 1）。 */
  readonly concurrency: number;
  /** 轮询间隔毫秒数（可选，供轮询型驱动如 Redis Streams 覆盖）。 */
  readonly pollIntervalMs?: number;
  /** 锁/租约时长毫秒数（可选，供 BullMQ 等驱动覆盖）。 */
  readonly lockDurationMs?: number;
}

/** 驱动订阅控制句柄。 */
export interface DriverSubscription {
  pause?(): Promise<void> | void;
  resume?(): Promise<void> | void;
  /** 停止拉取新任务并等待该订阅已投递的在途回调结束。 */
  close(): Promise<void>;
}

/** 队列驱动核心契约：所有内置与外部驱动均实现此接口。 */
export interface QueueDriver {
  readonly name: string;
  readonly capabilities: QueueDriverCapabilities;
  enqueue(job: DriverJobEnvelope): Promise<DriverEnqueueResult>;
  enqueueBatch?(jobs: readonly DriverJobEnvelope[]): Promise<readonly DriverEnqueueResult[]>;
  consume(
    queue: string,
    handler: (delivery: DriverDelivery) => Promise<void>,
    options: DriverConsumeOptions,
  ): Promise<DriverSubscription>;
  getJob?(queue: string, id: string): Promise<DriverJobRecord | undefined>;
  removeJob?(queue: string, id: string): Promise<boolean>;
  getStats?(queue: string): Promise<QueueStats>;
  listDeadLetters?(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DriverDeadLetterRecord[]>;
  replayDeadLetter?(queue: string, id: string): Promise<boolean>;
  purgeDeadLetters?(queue: string): Promise<number>;
  pause?(queue: string): Promise<void>;
  resume?(queue: string): Promise<void>;
  close?(): Promise<void>;
}
