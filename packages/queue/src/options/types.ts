import type {
  AsyncModuleConfig,
  InjectionToken,
  Logger,
  ModuleInput,
  ProviderDependency,
} from "@sunxjs/core";
import type {
  QueueBackoffOptions,
  QueueClock,
  QueueDriver,
  QueueInterceptor,
  QueueObserver,
  QueueSerializer,
} from "../contracts.ts";

/** 队列运行模式：`"all"` 同时允许生产与消费；`"producer"` 仅允许入队/查询，不启动任何 Worker。 */
export type QueueMode = "all" | "producer";

/** `QueueManager` 生命周期状态。 */
export type QueueManagerState = "idle" | "running" | "stopping" | "stopped";

/** 显式注册 `@Processor` 提供者条目。 */
export interface ProcessorProviderEntry {
  /** 提供者 Token（通常是带 `@Processor` 装饰器的类）。 */
  readonly provider: InjectionToken<object>;
  /** 声明模块；省略时从应用图中唯一的 class Provider 推断。 */
  readonly module?: ModuleInput;
}

/** 允许直接传 Token 或完整 `{ provider, module }` 描述。 */
export type ProcessorProviderInput = InjectionToken<object> | ProcessorProviderEntry;

/** 队列与 Worker 的默认执行策略。 */
export interface QueueDefaultsOptions {
  /** 默认并发消费数（>= 1 整数），默认 1。 */
  readonly concurrency?: number;
  /** 默认最大尝试次数（>= 1 整数），默认 1。 */
  readonly maxAttempts?: number;
  /** 默认失败退避策略，默认 `{ type: "fixed", delayMs: 0 }`。 */
  readonly backoff?: QueueBackoffOptions;
  /** 默认单次任务执行超时毫秒数（可选，不设表示无超时）。 */
  readonly timeout?: number;
}

/** 优雅停机排空选项。 */
export interface QueueShutdownOptions {
  /** 等待在途任务排空的最长毫秒数，默认 10,000。 */
  readonly timeout?: number;
  /** 停机时是否向在途任务触发 `AbortSignal`，默认 `true`。 */
  readonly abortRunning?: boolean;
}

/** 传给 `QueueManager.stop()` 的单次覆盖选项。 */
export interface StopQueueOptions {
  readonly timeout?: number;
  readonly abortRunning?: boolean;
}

/** 传给 `@Processor(queueName, options?)` 的类级默认 Worker 参数。 */
export interface ProcessorOptions {
  readonly concurrency?: number;
  readonly timeout?: number;
  readonly maxAttempts?: number;
  readonly backoff?: QueueBackoffOptions;
}

/** 传给 `QueueManager.registerWorker(queueName, handler, options?)` 的函数式 Worker 配置。 */
export interface WorkerOptions extends ProcessorOptions {
  /** 绑定的任务名；省略或 `"*"` 表示该队列的默认/兜底处理器。 */
  readonly jobName?: string;
  /** 可选业务模块，用于在 Core 容器中为每个任务创建对应模块可见性的 `ScopeContext("job")`。 */
  readonly module?: ModuleInput;
}

/** `QueueModule.forRoot()` / `createQueueManager()` 完整配置。 */
export interface QueueModuleOptions {
  /** 底层队列驱动；省略时自动创建并托管一个 `MemoryQueueDriver`。 */
  readonly driver?: QueueDriver;
  /**
   * 停机时是否由 `QueueManager` 负责关闭外部传入的 `driver`。
   * 默认 `false`（外部驱动由调用方管理所有权；未传 `driver` 时内部创建的默认驱动始终会被关闭）。
   * 与 `closeDriver` 等价；同时指定时 `ownsDriver` 优先。
   */
  readonly ownsDriver?: boolean;
  /**
   * `ownsDriver` 的兼容别名；停机时是否关闭外部传入的 `driver`。
   * 默认 `false`（外部驱动由调用方管理所有权；未传 `driver` 时内部创建的默认驱动始终会被关闭）。
   */
  readonly closeDriver?: boolean;
  /** 负载序列化器，默认 `JsonQueueSerializer`。 */
  readonly serializer?: QueueSerializer;
  /** 运行模式：`"all"`（默认）或 `"producer"`（纯生产端，不启动消费者）。 */
  readonly mode?: QueueMode;
  /** 是否在 `onApplicationReady` 自动启动消费者，默认 `true`。 */
  readonly autoStart?: boolean;
  /** 全局默认并发、重试、退避与超时参数。 */
  readonly defaults?: QueueDefaultsOptions;
  /** 精确注册的 `@Processor` 提供者列表；提供时只加载列出的处理器（与 `modules` 可并存）。 */
  readonly processors?: readonly ProcessorProviderInput[];
  /** 限定扫描的业务模块列表（支持 `defineModule`、`@Module` 类与动态模块）。 */
  readonly modules?: readonly ModuleInput[];
  /** 需要同时纳入模块图的依赖模块。 */
  readonly imports?: readonly ModuleInput[];
  /** 可观测性钩子列表（同步与异步异常均会被管理器隔离）。 */
  readonly observers?: readonly QueueObserver[];
  /** 全局入队/消费拦截器列表（如分布式链路追踪头注入与日志上下文恢复）。 */
  readonly interceptors?: readonly QueueInterceptor[];
  /** 可选 Logger 覆盖；默认使用 Core 注入的 `LOGGER`。 */
  readonly logger?: Logger;
  /** 优雅停机排空配置。 */
  readonly shutdown?: QueueShutdownOptions;
  /** 可注入时钟，主要用于确定性单元测试。 */
  readonly clock?: QueueClock;
  /** 是否注册为受控全局模块，默认 `false`（仅 `QueueModule.forRoot()` 使用）。 */
  readonly global?: boolean;
}

/** `QueueModule.forRootAsync()` 配置类型。 */
export type QueueModuleAsyncOptions<D extends readonly ProviderDependency[] = readonly []> =
  AsyncModuleConfig<Omit<QueueModuleOptions, "imports" | "global">, D> & {
    /** 是否注册为受控全局模块，默认 `false`。 */
    readonly global?: boolean;
  };

/** 归一化后的队列模块内部配置。 */
export interface NormalizedQueueModuleOptions {
  readonly driver?: QueueDriver;
  readonly ownsDriver: boolean;
  readonly closeDriver: boolean;
  readonly serializer: QueueSerializer;
  readonly mode: QueueMode;
  readonly autoStart: boolean;
  readonly defaults: {
    readonly concurrency: number;
    readonly maxAttempts: number;
    readonly backoff: QueueBackoffOptions;
    readonly timeout?: number;
  };
  readonly processors?: readonly ProcessorProviderEntry[];
  readonly modules?: readonly ModuleInput[];
  readonly imports: readonly ModuleInput[];
  readonly observers: readonly QueueObserver[];
  readonly interceptors: readonly QueueInterceptor[];
  readonly logger?: Logger;
  readonly shutdown: {
    readonly timeout: number;
    readonly abortRunning: boolean;
  };
  readonly clock: QueueClock;
}
