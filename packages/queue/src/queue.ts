import {
  ProviderNotReadyError,
  ScopeViolationError,
  type Disposable,
  type EventBus,
  type InjectionToken,
  type Logger,
  type ModuleRef,
  type ModuleRegistry,
  type OnApplicationBootstrap,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type ScopeContext,
} from "@sunxjs/core";
import { calculateBackoffDelay } from "./backoff.ts";
import { executeJob } from "./execution.ts";
import type {
  DeadLetterRecord,
  DriverDelivery,
  DriverJobEnvelope,
  DriverSubscription,
  EnqueueBatchItem,
  EnqueuedJob,
  EnqueueOptions,
  JobContext,
  JobHandler,
  JobRecord,
  ListDeadLettersOptions,
  QueueBackoffOptions,
  QueueClock,
  QueueDriver,
  QueueDriverCapabilities,
  QueueEnqueueInterceptorContext,
  QueueInterceptor,
  QueueObservation,
  QueueObserver,
  QueueSerializer,
  QueueStats,
  QueueTimerHandle,
} from "./contracts.ts";
import { discoverProcessors, tokenName } from "./discovery.ts";
import { MemoryQueueDriver } from "./drivers/memory.ts";
import {
  DuplicateProcessorError,
  isUnrecoverableError,
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDefinitionError,
  QueueDriverError,
  QueueError,
  QueueStoppedError,
  QueueTimeoutError,
} from "./errors.ts";
import { QUEUE_EVENTS } from "./events.ts";
import {
  assertJobId,
  assertJobName,
  assertQueueName,
  normalizeEnqueueOptions,
  normalizeListDeadLettersOptions,
  normalizeProcessorOptions,
  normalizeStopQueueOptions,
  type NormalizedQueueModuleOptions,
  type QueueManagerState,
  type QueueMode,
  type StopQueueOptions,
  type WorkerOptions,
} from "./options.ts";

interface RegisteredRoute {
  readonly jobName: string;
  readonly timeout?: number;
  readonly maxAttempts?: number;
  readonly backoff?: QueueBackoffOptions;
  readonly moduleRef?: ModuleRef;
  readonly invoke: (job: JobContext<unknown>) => void | Promise<void>;
}

interface WorkerRuntime {
  readonly queue: string;
  concurrency: number;
  timeout?: number;
  maxAttempts?: number;
  backoff?: QueueBackoffOptions;
  readonly routes: Map<string, RegisteredRoute>;
  subscription?: DriverSubscription;
  paused: boolean;
}

interface ActiveJobExecution {
  readonly controller: AbortController;
  readonly settled: Promise<void>;
}

let standaloneScopeCounter = 0;

/** 独立使用（无 Core 模块容器）时为函数式 Worker 提供的最小 `kind: "job"` 作用域。 */
function createStandaloneJobScope(): ScopeContext {
  const id = `sunx-job-scope-${++standaloneScopeCounter}`;
  const dispose = async (): Promise<void> => {};
  return {
    id,
    kind: "job",
    async resolve<T>(token: InjectionToken<T>): Promise<T> {
      throw new QueueConfigurationError(
        `Cannot resolve token "${tokenName(token)}" from a standalone job scope without @sunxjs/core ModuleRef.`,
      );
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  };
}

function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function wrapDriverError(
  driverName: string,
  operation: string,
  queue: string,
  cause: unknown,
): QueueError {
  if (cause instanceof QueueError) return cause;
  return new QueueDriverError(
    `Queue driver "${driverName}" failed during "${operation}" on queue "${queue}".`,
    { driver: driverName, operation, queue, cause },
  );
}

interface QueueBridge {
  readonly capabilities: QueueDriverCapabilities;
  enqueue(
    queue: string,
    name: string,
    data: unknown,
    options?: EnqueueOptions,
  ): Promise<EnqueuedJob>;
  enqueueBatch<T>(
    queue: string,
    items: readonly EnqueueBatchItem<T>[],
  ): Promise<readonly EnqueuedJob[]>;
  getJob<T>(queue: string, id: string): Promise<JobRecord<T> | undefined>;
  removeJob(queue: string, id: string): Promise<boolean>;
  getStats(queue: string): Promise<QueueStats>;
  listDeadLetters<T>(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DeadLetterRecord<T>[]>;
  replayDeadLetter(queue: string, id: string): Promise<boolean>;
  purgeDeadLetters(queue: string): Promise<number>;
  pause(queue: string): Promise<void>;
  resume(queue: string): Promise<void>;
}

/**
 * 强类型队列定义描述符；由 `defineQueue<Jobs>(name)` 创建，用于在生产者与消费者之间共享任务名与负载契约。
 */
export interface QueueDefinition<
  Name extends string = string,
  Jobs extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
> {
  readonly "~sunx.queue": "definition";
  readonly name: Name;
  /** 仅用于 TypeScript 编译期携带任务映射类型，运行时不存在。 */
  readonly _jobs?: Jobs;
}

/** 强类型队列批量入队项（按任务名自动关联负载类型）。 */
export type TypedEnqueueBatchItem<Jobs extends Readonly<Record<string, unknown>>> = {
  [K in keyof Jobs & string]: {
    readonly name: K;
    readonly data: Jobs[K];
    readonly options?: EnqueueOptions;
  };
}[keyof Jobs & string];

/**
 * 绑定 `QueueDefinition<Name, Jobs>` 的强类型队列门面：
 * 按任务名自动推导并校验 `enqueue` / `enqueueBatch` 的负载类型。
 */
export interface TypedQueue<Jobs extends Readonly<Record<string, unknown>>> {
  readonly name: string;
  readonly capabilities: QueueDriverCapabilities;
  enqueue<K extends keyof Jobs & string>(
    name: K,
    data: Jobs[K],
    options?: EnqueueOptions,
  ): Promise<EnqueuedJob>;
  enqueueBatch(items: readonly TypedEnqueueBatchItem<Jobs>[]): Promise<readonly EnqueuedJob[]>;
  getJob(id: string): Promise<JobRecord<Jobs[keyof Jobs]> | undefined>;
  removeJob(id: string): Promise<boolean>;
  getStats(): Promise<QueueStats>;
  listDeadLetters(
    options?: ListDeadLettersOptions,
  ): Promise<readonly DeadLetterRecord<Jobs[keyof Jobs]>[]>;
  replayDeadLetter(id: string): Promise<boolean>;
  purgeDeadLetters(): Promise<number>;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

/**
 * 声明强类型队列契约，配合 `queueManager.queue(def)`、`queueManager.registerWorker(def, jobName, handler)` 与 `@Processor(def)` 使用：
 *
 * ```ts
 * const EmailQueue = defineQueue<{ welcome: { to: string }; digest: { userId: number } }>("emails");
 * await queues.queue(EmailQueue).enqueue("welcome", { to: "ada@example.com" });
 * ```
 */
export function defineQueue<
  Jobs extends Readonly<Record<string, unknown>>,
  const Name extends string = string,
>(name: Name): QueueDefinition<Name, Jobs> {
  return Object.freeze({
    "~sunx.queue": "definition" as const,
    name: assertQueueName(name, "Queue name") as Name,
  });
}

function isQueueDefinition(value: unknown): value is QueueDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { "~sunx.queue"?: unknown })["~sunx.queue"] === "definition" &&
    typeof (value as { name?: unknown }).name === "string"
  );
}

/**
 * 类型化的队列生产者与运维门面。
 * 由 `queueManager.queue<T>(name)` 获取；入队前严格校验驱动能力，绝不静默降级不支持的特性。
 */
export class Queue<T = unknown> {
  readonly name: string;
  readonly #bridge: QueueBridge;

  /** @internal 请通过 `queueManager.queue()` 获取队列门面。 */
  constructor(name: string, bridge: QueueBridge) {
    this.name = assertQueueName(name, "Queue name");
    this.#bridge = bridge;
  }

  /** 当前底层驱动的只读能力矩阵。 */
  get capabilities(): QueueDriverCapabilities {
    return this.#bridge.capabilities;
  }

  /** 将单条任务入队。 */
  enqueue(name: string, data: T, options?: EnqueueOptions): Promise<EnqueuedJob> {
    return this.#bridge.enqueue(this.name, name, data, options);
  }

  /** 批量入队任务；所有条目均会预先完成参数、能力与序列化校验。 */
  enqueueBatch(items: readonly EnqueueBatchItem<T>[]): Promise<readonly EnqueuedJob[]> {
    return this.#bridge.enqueueBatch(this.name, items);
  }

  /** 按 ID 查询任务快照（要求驱动 `capabilities.jobLookup === true`）。 */
  getJob(id: string): Promise<JobRecord<T> | undefined> {
    return this.#bridge.getJob<T>(this.name, id);
  }

  /** 按 ID 移除任务（要求驱动 `capabilities.jobLookup === true`）。 */
  removeJob(id: string): Promise<boolean> {
    return this.#bridge.removeJob(this.name, id);
  }

  /** 获取队列统计快照（要求驱动 `capabilities.stats === true`）。 */
  getStats(): Promise<QueueStats> {
    return this.#bridge.getStats(this.name);
  }

  /** 查询队列死信记录（要求驱动 `capabilities.deadLetter === true`）。 */
  listDeadLetters(options?: ListDeadLettersOptions): Promise<readonly DeadLetterRecord<T>[]> {
    return this.#bridge.listDeadLetters<T>(this.name, options);
  }

  /** 将指定死信任务重新投递回主队列（要求驱动 `capabilities.deadLetter === true`）。 */
  replayDeadLetter(id: string): Promise<boolean> {
    return this.#bridge.replayDeadLetter(this.name, id);
  }

  /** 清空队列中的所有死信记录，返回清除条数（要求驱动 `capabilities.deadLetter === true`）。 */
  purgeDeadLetters(): Promise<number> {
    return this.#bridge.purgeDeadLetters(this.name);
  }

  /** 暂停该队列消费。 */
  pause(): Promise<void> {
    return this.#bridge.pause(this.name);
  }

  /** 恢复该队列消费。 */
  resume(): Promise<void> {
    return this.#bridge.resume(this.name);
  }
}

const TELEMETRY_ATTACH = Symbol.for("sunx:telemetry:attach");
const TELEMETRY_SOURCE = Symbol.for("sunx:telemetry:source");

/**
 * 队列核心运行时管理器。
 * 统一编排驱动连接、Worker 并发消费、`@Processor` 自动发现、每任务独立 `ScopeContext("job")`、
 * 协作超时取消、退避重试与死信隔离、`EventBus` / `QueueObserver` 可观测性以及优雅停机排空。
 */
export class QueueManager
  implements
    OnApplicationBootstrap,
    OnApplicationReady,
    OnApplicationShutdown,
    OnModuleDestroy,
    Disposable
{
  readonly #options: NormalizedQueueModuleOptions;
  readonly #modules: ModuleRegistry;
  readonly #logger: Logger;
  readonly #events: EventBus;
  readonly #clock: QueueClock;
  readonly #serializer: QueueSerializer;
  readonly #driver: QueueDriver;
  readonly #ownsDriver: boolean;
  readonly #observers: QueueObserver[];
  #telemetrySources: Set<unknown> | undefined;
  readonly #enqueueInterceptors: readonly QueueInterceptor[];
  readonly #executionInterceptors: readonly QueueInterceptor[];

  readonly #queues = new Map<string, Queue<unknown>>();
  readonly #workers = new Map<string, WorkerRuntime>();
  readonly #inFlight = new Set<ActiveJobExecution>();
  readonly #shutdownController = new AbortController();
  readonly #bridge: QueueBridge;

  #state: QueueManagerState = "idle";
  #prepared = false;
  #preparePromise?: Promise<void>;
  #stopPromise?: Promise<void>;
  #disposed = false;
  #driverClosed = false;

  constructor(
    options: NormalizedQueueModuleOptions,
    modules: ModuleRegistry,
    logger: Logger,
    events: EventBus,
  ) {
    this.#options = options;
    this.#modules = modules;
    this.#logger = logger;
    this.#events = events;
    this.#clock = options.clock;
    this.#serializer = options.serializer;
    this.#observers = [...options.observers];
    this.#enqueueInterceptors = options.interceptors.filter(
      (interceptor) => typeof interceptor.onEnqueue === "function",
    );
    this.#executionInterceptors = options.interceptors.filter(
      (interceptor) => typeof interceptor.wrapExecution === "function",
    );

    if (options.driver !== undefined) {
      this.#driver = options.driver;
      this.#ownsDriver = options.ownsDriver;
      const attachLogger = (
        this.#driver as unknown as Record<symbol, ((logger: Logger) => void) | undefined>
      )[Symbol.for("sunx:queue:setDefaultLogger")];
      if (typeof attachLogger === "function") {
        attachLogger.call(this.#driver, this.#logger);
      }
    } else {
      this.#driver = new MemoryQueueDriver({ clock: this.#clock });
      this.#ownsDriver = true;
    }

    const getCapabilities = (): QueueDriverCapabilities => this.capabilities;
    this.#bridge = {
      get capabilities(): QueueDriverCapabilities {
        return getCapabilities();
      },
      enqueue: (q, name, data, opts) => this.#enqueue(q, name, data, opts),
      enqueueBatch: (q, items) => this.#enqueueBatch(q, items),
      getJob: <T>(q: string, id: string) => this.#getJob<T>(q, id),
      removeJob: (q, id) => this.#removeJob(q, id),
      getStats: (q) => this.#getStats(q),
      listDeadLetters: <T>(q: string, opts?: ListDeadLettersOptions) =>
        this.#listDeadLetters<T>(q, opts),
      replayDeadLetter: (q, id) => this.#replayDeadLetter(q, id),
      purgeDeadLetters: (q) => this.#purgeDeadLetters(q),
      pause: (q) => this.pause(q),
      resume: (q) => this.resume(q),
    };
  }

  /** 当前管理器生命周期状态。 */
  get state(): QueueManagerState {
    return this.#state;
  }

  /** 运行模式（`"all"` 或 `"producer"`）。 */
  get mode(): QueueMode {
    return this.#options.mode;
  }

  /** 当前绑定的底层驱动实例。 */
  get driver(): QueueDriver {
    return this.#driver;
  }

  /** 当前底层驱动的只读能力矩阵。 */
  get capabilities(): QueueDriverCapabilities {
    return this.#driver.capabilities;
  }

  /** 获取指定队列的类型化门面（支持字符串名或 `defineQueue()` 强类型定义，按队列名复用实例）。 */
  queue<Jobs extends Readonly<Record<string, unknown>>>(
    definition: QueueDefinition<string, Jobs>,
  ): TypedQueue<Jobs>;
  queue<T = unknown>(name: string): Queue<T>;
  queue(nameOrDef: string | QueueDefinition): Queue<unknown> | TypedQueue<Record<string, unknown>> {
    const rawName = isQueueDefinition(nameOrDef) ? nameOrDef.name : nameOrDef;
    const validName = assertQueueName(rawName, "Queue name");
    let facade = this.#queues.get(validName);
    if (!facade) {
      facade = new Queue<unknown>(validName, this.#bridge);
      this.#queues.set(validName, facade);
    }
    return facade;
  }

  /** 返回所有已注册 Worker 的队列名列表（字典序排列）。 */
  listQueues(): readonly string[] {
    return Object.freeze([...this.#workers.keys()].sort());
  }

  /**
   * 编程式注册函数式消费者。
   * 支持 `registerWorker(queueName, handler, options?)` 与基于 `defineQueue()` 的强类型形式：
   * - `registerWorker(def, jobName, handler, options?)`
   * - `registerWorker(def, handler, options?)`
   */
  registerWorker<Jobs extends Readonly<Record<string, unknown>>, K extends keyof Jobs & string>(
    definition: QueueDefinition<string, Jobs>,
    jobName: K,
    handler: JobHandler<Jobs[K]>,
    options?: Omit<WorkerOptions, "jobName">,
  ): void;
  registerWorker<Jobs extends Readonly<Record<string, unknown>>>(
    definition: QueueDefinition<string, Jobs>,
    handler: JobHandler<Jobs[keyof Jobs]>,
    options?: WorkerOptions,
  ): void;
  registerWorker<T = unknown>(
    queueName: string,
    handler: JobHandler<T>,
    options?: WorkerOptions,
  ): void;
  registerWorker(
    queueNameOrDef: string | QueueDefinition,
    handlerOrJobName: string | JobHandler<any>,
    optionsOrHandler?: WorkerOptions | JobHandler<any>,
    maybeOptions?: WorkerOptions,
  ): void {
    this.#assertAccepting("register workers");
    const rawQueueName = isQueueDefinition(queueNameOrDef) ? queueNameOrDef.name : queueNameOrDef;
    const queue = assertQueueName(rawQueueName, "queueName");

    let handler: JobHandler<any>;
    let options: WorkerOptions | undefined;
    if (typeof handlerOrJobName === "string") {
      handler = optionsOrHandler as JobHandler<any>;
      options = { ...maybeOptions, jobName: handlerOrJobName };
    } else {
      handler = handlerOrJobName;
      options = optionsOrHandler as WorkerOptions | undefined;
    }

    if (typeof handler !== "function") {
      throw new QueueDefinitionError(`Worker handler for queue "${queue}" must be a function.`);
    }

    const jobName =
      options?.jobName === undefined ? "*" : assertJobName(options.jobName, "options.jobName");
    const normalized = normalizeProcessorOptions(
      options,
      `Worker("${queue}")`,
      QueueDefinitionError,
    );

    let moduleRef: ModuleRef | undefined;
    if (options?.module !== undefined) {
      try {
        moduleRef = this.#modules.module(options.module);
      } catch (cause) {
        throw new QueueDefinitionError(
          `Worker for queue "${queue}" references a module that is not part of the application graph.`,
          { cause },
        );
      }
    }

    const worker = this.#getOrCreateWorker(queue, normalized);
    if (worker.routes.has(jobName)) {
      throw new DuplicateProcessorError(queue, jobName);
    }

    worker.routes.set(jobName, {
      jobName,
      ...(normalized.timeout === undefined ? {} : { timeout: normalized.timeout }),
      ...(normalized.maxAttempts === undefined ? {} : { maxAttempts: normalized.maxAttempts }),
      ...(normalized.backoff === undefined ? {} : { backoff: normalized.backoff }),
      ...(moduleRef === undefined ? {} : { moduleRef }),
      invoke: (job) => handler(job),
    });

    if (this.#state === "running" && this.#options.mode === "all" && !worker.subscription) {
      void this.#startWorkerSubscription(worker).catch((cause) => {
        this.#logError(
          "queue.worker.startFailed",
          `Failed to start dynamically registered worker for queue "${queue}".`,
          cause,
          { queue },
        );
      });
    }
  }

  /** 暂停指定队列消费（同时通知本地订阅与底层驱动）。 */
  async pause(queueName: string): Promise<void> {
    const queue = assertQueueName(queueName, "queueName");
    const worker = this.#workers.get(queue);
    if (worker) {
      worker.paused = true;
      await worker.subscription?.pause?.();
    }
    if (typeof this.#driver.pause === "function") {
      try {
        await this.#driver.pause(queue);
      } catch (cause) {
        throw wrapDriverError(this.#driver.name, "pause", queue, cause);
      }
    }
  }

  /** 恢复指定队列消费。 */
  async resume(queueName: string): Promise<void> {
    const queue = assertQueueName(queueName, "queueName");
    const worker = this.#workers.get(queue);
    if (worker) {
      worker.paused = false;
      await worker.subscription?.resume?.();
    }
    if (typeof this.#driver.resume === "function") {
      try {
        await this.#driver.resume(queue);
      } catch (cause) {
        throw wrapDriverError(this.#driver.name, "resume", queue, cause);
      }
    }
  }

  /** 启动所有已注册的队列消费者（`mode === "producer"` 时仅标记运行态而不启动消费）。 */
  async start(): Promise<void> {
    if (this.#unavailable()) throw new QueueStoppedError();
    if (this.#isRunning()) return;

    await this.#prepare();
    if (this.#unavailable()) throw new QueueStoppedError();
    if (this.#isRunning()) return;

    this.#state = "running";
    if (this.#options.mode === "producer") {
      return;
    }

    const started: WorkerRuntime[] = [];
    try {
      for (const worker of this.#workers.values()) {
        await this.#startWorkerSubscription(worker);
        started.push(worker);
      }
    } catch (cause) {
      // 启动失败回滚：清理已启动的所有订阅并恢复 idle 状态
      for (const worker of started) {
        const sub = worker.subscription;
        worker.subscription = undefined;
        if (sub) {
          await sub.close().catch(() => {});
        }
      }
      this.#state = "idle";
      throw cause;
    }

    for (const worker of started) {
      this.#emitWorkerStarted(worker);
    }
  }

  /** 优雅停机：停止拉取新任务、按配置取消协作信号、在超时内排空在途任务并关闭自有驱动。 */
  stop(options?: StopQueueOptions): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    if (this.#state === "stopped") return Promise.resolve();

    const normalized = normalizeStopQueueOptions(options, this.#options.shutdown);
    this.#state = "stopping";
    const operation = this.#doStop(normalized.timeout, normalized.abortRunning);

    this.#stopPromise = operation.then(
      () => {
        this.#state = "stopped";
      },
      (cause) => {
        this.#state = "stopped";
        throw cause;
      },
    );
    return this.#stopPromise;
  }

  /** 优雅停机并关闭自有驱动（`stop(options)` 的统一资源释放别名）。 */
  close(options?: StopQueueOptions): Promise<void> {
    return this.stop(options);
  }

  /** Core 启动阶段：发现并校验全部 `@Processor` / `@Process`，不启动消费。 */
  async onApplicationBootstrap(): Promise<void> {
    if (this.#unavailable()) throw new QueueStoppedError();
    await this.#prepare();
  }

  /** Core 就绪阶段：当 `autoStart !== false` 时启动所有 Worker（纯 producer 模式不消费）。 */
  async onApplicationReady(): Promise<void> {
    if (this.#unavailable()) throw new QueueStoppedError();
    if (!this.#options.autoStart) return;
    await this.start();
  }

  /** Core 停机阶段：触发优雅排空与关闭。 */
  onApplicationShutdown(): Promise<void> {
    return this.stop();
  }

  /** Core 模块销毁阶段：确保 bootstrap 失败回滚时也释放所有资源。 */
  onModuleDestroy(): Promise<void> {
    return this.dispose();
  }

  /** 彻底释放资源（幂等，自有驱动至多关闭一次）。 */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    // stop() 会永久记忆化首次调用的结果，因此此处传入的 abortRunning 可能在 stop() 已执行过时被静默丢弃；
    // 必须在这里直接中止所有在途任务，dispose() 才能真正打断仍在运行（含已超时但物理执行未结束）的处理器。
    this.#abortRunning();
    await this.stop({ timeout: this.#options.shutdown.timeout, abortRunning: true }).catch(
      () => {},
    );
    await this.#closeOwnedDriverOnce();
  }

  /** 标准异步释放协议（支持 `await using manager = createQueueManager()`），等价于 `dispose()`。 */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  async #enqueue(
    queue: string,
    name: string,
    data: unknown,
    options?: EnqueueOptions,
  ): Promise<EnqueuedJob> {
    this.#assertAccepting("enqueue jobs");
    const envelope = this.#buildEnvelope(queue, name, data, options);

    let result;
    try {
      result = await this.#driver.enqueue(envelope);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "enqueue", queue, cause);
    }

    const deduplicated = result.deduplicated === true;
    this.#recordEnqueued(queue, result.id, envelope.name, envelope.delayMs, deduplicated);
    return Object.freeze({
      id: result.id,
      queue,
      name: envelope.name,
      deduplicated,
    });
  }

  async #enqueueBatch<T>(
    queue: string,
    items: readonly EnqueueBatchItem<T>[],
  ): Promise<readonly EnqueuedJob[]> {
    this.#assertAccepting("enqueue jobs");
    if (!Array.isArray(items)) {
      throw new QueueDefinitionError("enqueueBatch items must be an array.");
    }
    if (items.length === 0) return Object.freeze([]);

    // 先完成全部条目校验与序列化，避免部分非法数据污染队列
    const envelopes = items.map((item) =>
      this.#buildEnvelope(queue, item.name, item.data, item.options),
    );

    let results;
    try {
      if (typeof this.#driver.enqueueBatch === "function") {
        results = await this.#driver.enqueueBatch(envelopes);
      } else {
        const sequential = [];
        for (const envelope of envelopes) {
          sequential.push(await this.#driver.enqueue(envelope));
        }
        results = sequential;
      }
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "enqueueBatch", queue, cause);
    }

    const jobs: EnqueuedJob[] = results.map((res, idx) => {
      const env = envelopes[idx]!;
      const deduplicated = res.deduplicated === true;
      this.#recordEnqueued(queue, res.id, env.name, env.delayMs, deduplicated);
      return Object.freeze({
        id: res.id,
        queue,
        name: env.name,
        deduplicated,
      });
    });

    return Object.freeze(jobs);
  }

  async #getJob<T>(queue: string, id: string): Promise<JobRecord<T> | undefined> {
    const validId = assertJobId(id, "id");
    this.#assertCapability("jobLookup", queue, typeof this.#driver.getJob === "function");
    let raw;
    try {
      raw = await this.#driver.getJob!(queue, validId);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "getJob", queue, cause);
    }
    if (!raw) return undefined;
    const data = this.#serializer.deserialize<T>(raw.payload);
    return Object.freeze({
      id: raw.id,
      queue: raw.queue,
      name: raw.name,
      data,
      headers: raw.headers,
      status: raw.status,
      attempt: raw.attempt,
      maxAttempts: raw.maxAttempts,
      ...(raw.priority === undefined ? {} : { priority: raw.priority }),
      ...(raw.delayMs === undefined ? {} : { delayMs: raw.delayMs }),
      createdAt: raw.createdAt,
      availableAt: raw.availableAt,
      ...(raw.startedAt === undefined ? {} : { startedAt: raw.startedAt }),
      ...(raw.finishedAt === undefined ? {} : { finishedAt: raw.finishedAt }),
      ...(raw.failedReason === undefined ? {} : { failedReason: raw.failedReason }),
    });
  }

  async #removeJob(queue: string, id: string): Promise<boolean> {
    const validId = assertJobId(id, "id");
    this.#assertCapability("jobLookup", queue, typeof this.#driver.removeJob === "function");
    try {
      return await this.#driver.removeJob!(queue, validId);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "removeJob", queue, cause);
    }
  }

  async #getStats(queue: string): Promise<QueueStats> {
    this.#assertCapability("stats", queue, typeof this.#driver.getStats === "function");
    try {
      return await this.#driver.getStats!(queue);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "getStats", queue, cause);
    }
  }

  async #listDeadLetters<T>(
    queue: string,
    options?: ListDeadLettersOptions,
  ): Promise<readonly DeadLetterRecord<T>[]> {
    const normalized = normalizeListDeadLettersOptions(options);
    this.#assertCapability("deadLetter", queue, typeof this.#driver.listDeadLetters === "function");
    let rawList;
    try {
      rawList = await this.#driver.listDeadLetters!(queue, normalized);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "listDeadLetters", queue, cause);
    }
    return Object.freeze(
      rawList.map((raw) =>
        Object.freeze({
          id: raw.id,
          queue: raw.queue,
          name: raw.name,
          data: this.#serializer.deserialize<T>(raw.payload),
          headers: raw.headers,
          attempts: raw.attempts,
          maxAttempts: raw.maxAttempts,
          reason: raw.reason,
          failedAt: raw.failedAt,
          createdAt: raw.createdAt,
        }),
      ),
    );
  }

  async #replayDeadLetter(queue: string, id: string): Promise<boolean> {
    this.#assertAccepting("replay dead letters");
    const validId = assertJobId(id, "id");
    this.#assertCapability(
      "deadLetter",
      queue,
      typeof this.#driver.replayDeadLetter === "function",
    );
    try {
      return await this.#driver.replayDeadLetter!(queue, validId);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "replayDeadLetter", queue, cause);
    }
  }

  async #purgeDeadLetters(queue: string): Promise<number> {
    this.#assertCapability(
      "deadLetter",
      queue,
      typeof this.#driver.purgeDeadLetters === "function",
    );
    try {
      return await this.#driver.purgeDeadLetters!(queue);
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "purgeDeadLetters", queue, cause);
    }
  }

  #unavailable(): boolean {
    return this.#disposed || this.#state === "stopping" || this.#state === "stopped";
  }

  #isRunning(): boolean {
    return this.#state === "running";
  }

  #assertAccepting(action: string): void {
    if (this.#unavailable()) {
      throw new QueueStoppedError(
        `Cannot ${action} while the queue manager is stopping or stopped.`,
      );
    }
  }

  #assertCapability(
    capability: keyof QueueDriverCapabilities,
    queue: string,
    methodPresent = true,
  ): void {
    if (!this.#driver.capabilities[capability] || !methodPresent) {
      throw new QueueCapabilityError(this.#driver.name, capability, queue);
    }
  }

  #buildEnvelope(
    queue: string,
    name: string,
    data: unknown,
    options?: EnqueueOptions,
  ): DriverJobEnvelope {
    const jobName = assertJobName(name, "jobName");
    const normalized = normalizeEnqueueOptions(options);

    // 能力诚实校验：入队阶段立即拒绝驱动未声明支持的能力
    if (normalized.delayMs > 0) {
      this.#assertCapability("delay", queue);
    }
    if (normalized.priority !== undefined) {
      this.#assertCapability("priority", queue);
    }
    if (normalized.jobId !== undefined) {
      this.#assertCapability("deduplication", queue);
    }

    const payload = this.#serializer.serialize(data);
    let headers = normalized.headers;
    if (this.#enqueueInterceptors.length > 0) {
      const mutableHeaders: Record<string, string> = { ...headers };
      const interceptorCtx: QueueEnqueueInterceptorContext = {
        queue,
        jobName,
        headers: mutableHeaders,
      };
      for (const interceptor of this.#enqueueInterceptors) {
        try {
          interceptor.onEnqueue!(interceptorCtx);
        } catch (cause) {
          this.#logError(
            "queue.interceptor.enqueueFailed",
            `Queue interceptor onEnqueue() failed for job "${jobName}" on queue "${queue}".`,
            cause,
            { queue, jobName },
          );
        }
      }
      for (const key of Object.keys(mutableHeaders)) {
        if (typeof mutableHeaders[key] !== "string") {
          delete mutableHeaders[key];
        }
      }
      headers = Object.freeze(mutableHeaders);
    }

    const worker = this.#workers.get(queue);
    const route = worker?.routes.get(jobName) ?? worker?.routes.get("*");
    const maxAttempts =
      normalized.maxAttempts ??
      route?.maxAttempts ??
      worker?.maxAttempts ??
      this.#options.defaults.maxAttempts;
    const backoff =
      normalized.backoff ?? route?.backoff ?? worker?.backoff ?? this.#options.defaults.backoff;
    const timeout =
      normalized.timeout ?? route?.timeout ?? worker?.timeout ?? this.#options.defaults.timeout;

    const id = normalized.jobId ?? crypto.randomUUID();
    return Object.freeze({
      id,
      queue,
      name: jobName,
      payload,
      headers,
      attempt: 0,
      maxAttempts,
      ...(normalized.priority === undefined ? {} : { priority: normalized.priority }),
      delayMs: normalized.delayMs,
      backoff,
      ...(timeout === undefined ? {} : { timeout }),
      ...(normalized.jobId === undefined ? {} : { deduplicationKey: normalized.jobId }),
      ...(normalized.deduplicationTtlMs === undefined
        ? {}
        : { deduplicationTtlMs: normalized.deduplicationTtlMs }),
      createdAt: this.#clock.now(),
      ...(normalized.driverOptions === undefined
        ? {}
        : { driverOptions: normalized.driverOptions }),
    });
  }

  #getOrCreateWorker(
    queue: string,
    options: {
      readonly concurrency?: number;
      readonly timeout?: number;
      readonly maxAttempts?: number;
      readonly backoff?: QueueBackoffOptions;
    },
  ): WorkerRuntime {
    let worker = this.#workers.get(queue);
    if (!worker) {
      worker = {
        queue,
        concurrency: options.concurrency ?? this.#options.defaults.concurrency,
        ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
        ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
        ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
        routes: new Map(),
        paused: false,
      };
      this.#workers.set(queue, worker);
    } else if (options.concurrency !== undefined && options.concurrency > worker.concurrency) {
      worker.concurrency = options.concurrency;
    }
    return worker;
  }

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

  async #doPrepare(): Promise<void> {
    const discovered = await discoverProcessors(this.#modules, {
      ...(this.#options.processors === undefined ? {} : { processors: this.#options.processors }),
      ...(this.#options.modules === undefined ? {} : { modules: this.#options.modules }),
    });

    // 先校验重复处理器，避免部分注册
    const pendingRoutes: Array<{
      readonly queue: string;
      readonly options: WorkerOptions;
      readonly route: RegisteredRoute;
    }> = [];
    const seenPairs = new Set<string>();

    for (const proc of discovered) {
      const { queue, options } = proc.metadata;
      const existingWorker = this.#workers.get(queue);
      // 单例/值处理器快路径：复用缓存实例，避免每个任务都创建并释放 ScopeContext("job")；
      // 仅对 Scoped/Transient 处理器或主动访问 `job.scope` 的处理器按需创建作用域。
      let cachedSingleton: Record<string, unknown> | undefined;
      let requiresScope = false;
      const resolveProcessorInstance = async (
        job: JobContext<unknown>,
      ): Promise<Record<string, unknown>> => {
        if (cachedSingleton !== undefined) return cachedSingleton;
        if (requiresScope) {
          return (await job.scope.resolve(proc.token)) as Record<string, unknown>;
        }
        try {
          const instance = proc.moduleRef.get(proc.token) as Record<string, unknown>;
          cachedSingleton = instance;
          return instance;
        } catch (cause) {
          if (cause instanceof ScopeViolationError) {
            requiresScope = true;
            return (await job.scope.resolve(proc.token)) as Record<string, unknown>;
          }
          if (cause instanceof ProviderNotReadyError) {
            const instance = (await job.scope.resolve(proc.token)) as Record<string, unknown>;
            try {
              cachedSingleton = proc.moduleRef.get(proc.token) as Record<string, unknown>;
            } catch {
              requiresScope = true;
            }
            return instance;
          }
          throw cause;
        }
      };

      for (const method of proc.methods) {
        const jobName = method.metadata.jobName;
        const pairKey = `${queue}\0${jobName}`;
        if (seenPairs.has(pairKey) || existingWorker?.routes.has(jobName)) {
          throw new DuplicateProcessorError(queue, jobName);
        }
        seenPairs.add(pairKey);

        pendingRoutes.push({
          queue,
          options,
          route: {
            jobName,
            ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
            ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
            ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
            moduleRef: proc.moduleRef,
            invoke: async (job) => {
              const instance = await resolveProcessorInstance(job);
              const fn = instance[method.methodName];
              if (typeof fn !== "function") {
                throw new QueueDefinitionError(
                  `Processor method "${proc.providerName}.${method.methodName}" is not callable.`,
                );
              }
              await (fn as (this: object, ctx: JobContext<unknown>) => unknown).call(instance, job);
            },
          },
        });
      }
    }

    for (const item of pendingRoutes) {
      const worker = this.#getOrCreateWorker(item.queue, item.options);
      worker.routes.set(item.route.jobName, item.route);
    }
  }

  async #startWorkerSubscription(worker: WorkerRuntime): Promise<void> {
    try {
      const subscription = await this.#driver.consume(
        worker.queue,
        (delivery) => this.#handleDelivery(worker, delivery),
        { concurrency: worker.concurrency },
      );
      worker.subscription = subscription;
      if (worker.paused) {
        await subscription.pause?.();
      }
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "consume", worker.queue, cause);
    }
  }

  async #doStop(timeout: number, abortRunning: boolean): Promise<void> {
    this.#shutdownController.abort(new QueueStoppedError());

    if (abortRunning) {
      this.#abortRunning();
    }

    const stoppedQueues: string[] = [];
    const closePromises: Promise<unknown>[] = [];

    for (const worker of this.#workers.values()) {
      const sub = worker.subscription;
      if (!sub) continue;
      worker.subscription = undefined;
      stoppedQueues.push(worker.queue);
      closePromises.push(sub.close().catch(() => {}));
    }

    const inFlightPromises = [...this.#inFlight].map((item) => item.settled);
    const allPending = [...closePromises, ...inFlightPromises];

    if (allPending.length > 0) {
      let timer: QueueTimerHandle | undefined;
      await Promise.race([
        Promise.allSettled(allPending),
        new Promise<void>((resolve) => {
          timer = this.#clock.setTimeout(() => {
            timer = undefined;
            resolve();
          }, timeout);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) {
        this.#clock.clearTimeout(timer);
      }
    }

    for (const queue of stoppedQueues) {
      this.#emitWorkerStopped(queue);
    }

    await this.#closeOwnedDriverOnce();
  }

  /** 向所有仍在途的任务（含已超时但物理执行尚未结束的任务）广播协作取消信号。 */
  #abortRunning(): void {
    const stopError = new QueueStoppedError();
    for (const active of this.#inFlight) {
      active.controller.abort(stopError);
    }
  }

  /** 至多关闭一次自有驱动（防止 `onApplicationShutdown` → `onModuleDestroy` 双重关闭）。 */
  async #closeOwnedDriverOnce(): Promise<void> {
    if (!this.#ownsDriver || this.#driverClosed || typeof this.#driver.close !== "function") {
      return;
    }
    this.#driverClosed = true;
    try {
      await this.#driver.close();
    } catch (cause) {
      this.#logError(
        "queue.driver.closeFailed",
        `Failed to close queue driver "${this.#driver.name}".`,
        cause,
        {
          driver: this.#driver.name,
        },
      );
    }
  }

  async #handleDelivery(worker: WorkerRuntime, delivery: DriverDelivery): Promise<void> {
    const queue = worker.queue;
    const route = worker.routes.get(delivery.name) ?? worker.routes.get("*");

    if (!route) {
      const error = new QueueDefinitionError(
        `No @Process handler registered for job "${delivery.name}" on queue "${queue}".`,
      );
      await this.#settleTerminalFailure(delivery, error, 0, true);
      return;
    }

    let data: unknown;
    try {
      data = this.#serializer.deserialize(delivery.payload);
    } catch (cause) {
      await this.#settleTerminalFailure(delivery, cause, 0, true);
      return;
    }

    const startedAt = this.#clock.now();
    const startedMono = this.#clock.monotonicNow();
    const maxAttempts =
      delivery.maxAttempts ||
      route.maxAttempts ||
      worker.maxAttempts ||
      this.#options.defaults.maxAttempts;
    const backoff =
      delivery.backoff ?? route.backoff ?? worker.backoff ?? this.#options.defaults.backoff;
    const timeout =
      delivery.timeout ?? route.timeout ?? worker.timeout ?? this.#options.defaults.timeout;

    // 延迟创建任务作用域：函数式 Worker 或不访问 `job.scope` 的 Singleton 处理器零作用域分配与释放开销
    let lazyScope: ScopeContext | undefined;
    const getScope = (): ScopeContext => {
      if (lazyScope === undefined) {
        lazyScope = route.moduleRef
          ? route.moduleRef.createScope("job")
          : createStandaloneJobScope();
      }
      return lazyScope;
    };
    const controller = new AbortController();

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const activeEntry: ActiveJobExecution = { controller, settled };
    this.#inFlight.add(activeEntry);

    const jobHeaders = Object.isFrozen(delivery.headers)
      ? delivery.headers
      : Object.freeze({ ...delivery.headers });
    const jobContext: JobContext<unknown> = Object.freeze({
      id: delivery.id,
      queue,
      name: delivery.name,
      data,
      headers: jobHeaders,
      attempt: delivery.attempt,
      maxAttempts,
      createdAt: delivery.createdAt,
      startedAt,
      signal: controller.signal,
      get scope(): ScopeContext {
        return getScope();
      },
      log: (message: string, context?: Record<string, unknown>) => {
        this.#logInfo("queue.job.log", message, {
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          ...context,
        });
      },
    });

    this.#emit(QUEUE_EVENTS.JobStarted, {
      queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempt: delivery.attempt,
      maxAttempts,
      startedAt,
    });
    if (this.#observers.length > 0) {
      this.#observe({
        kind: "started",
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts,
        timestamp: startedAt,
      });
    }
    if (this.#isDebugEnabled()) {
      this.#logDebug("queue.job.started", `Job "${delivery.name}" (${delivery.id}) started.`, {
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts,
      });
    }

    let timedOut = false;
    let timeoutTimer: QueueTimerHandle | undefined;

    const physicalExecution = (async () => {
      try {
        await this.#invokeWithInterceptors(jobContext, () =>
          Promise.resolve(route.invoke(jobContext)),
        );
      } finally {
        if (lazyScope !== undefined) {
          await this.#safeDisposeScope(lazyScope, queue, delivery.id);
        }
      }
    })();

    try {
      if (timeout !== undefined) {
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timeoutTimer = this.#clock.setTimeout(() => {
            timeoutTimer = undefined;
            timedOut = true;
            const timeoutError = new QueueTimeoutError(queue, delivery.id, timeout);
            controller.abort(timeoutError);
            reject(timeoutError);
          }, timeout);
          timeoutTimer.unref?.();
        });
        // 避免超时后底层物理执行晚于超时才 reject 造成未捕获异常
        physicalExecution.catch(() => {});
        await Promise.race([physicalExecution, timeoutPromise]);
      } else {
        await physicalExecution;
      }

      if (timeoutTimer !== undefined) {
        this.#clock.clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }

      const finishedAt = this.#clock.now();
      const durationMs = Math.max(0, Math.round(this.#clock.monotonicNow() - startedMono));
      await delivery.ack();

      this.#emit(QUEUE_EVENTS.JobCompleted, {
        queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        durationMs,
        finishedAt,
      });
      if (this.#observers.length > 0) {
        this.#observe({
          kind: "completed",
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          maxAttempts,
          durationMs,
          timestamp: finishedAt,
        });
      }
      if (this.#isDebugEnabled()) {
        this.#logDebug(
          "queue.job.completed",
          `Job "${delivery.name}" (${delivery.id}) completed.`,
          {
            queue,
            jobId: delivery.id,
            jobName: delivery.name,
            attempt: delivery.attempt,
            durationMs,
          },
        );
      }
    } catch (error) {
      if (timeoutTimer !== undefined) {
        this.#clock.clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }

      const now = this.#clock.now();
      const durationMs = Math.max(0, Math.round(this.#clock.monotonicNow() - startedMono));

      if (timedOut && timeout !== undefined) {
        this.#emit(QUEUE_EVENTS.JobTimedOut, {
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          timeout,
          timestamp: now,
        });
        if (this.#observers.length > 0) {
          this.#observe({
            kind: "timedOut",
            queue,
            jobId: delivery.id,
            jobName: delivery.name,
            attempt: delivery.attempt,
            maxAttempts,
            durationMs,
            error,
            reason: errorReason(error),
            timestamp: now,
          });
        }
        this.#logError(
          "queue.job.timedOut",
          `Job "${delivery.name}" (${delivery.id}) timed out after ${timeout}ms.`,
          error,
          { queue, jobId: delivery.id, jobName: delivery.name, attempt: delivery.attempt, timeout },
        );
      }

      const unrecoverable = isUnrecoverableError(error);
      const willRetry = !unrecoverable && delivery.attempt < maxAttempts;

      if (willRetry) {
        const delayMs = calculateBackoffDelay(delivery.attempt, backoff);
        const reason = errorReason(error);
        this.#emit(QUEUE_EVENTS.JobRetrying, {
          queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          nextAttempt: delivery.attempt + 1,
          maxAttempts,
          delayMs,
          reason,
          timestamp: now,
        });
        if (this.#observers.length > 0) {
          this.#observe({
            kind: "retrying",
            queue,
            jobId: delivery.id,
            jobName: delivery.name,
            attempt: delivery.attempt,
            maxAttempts,
            delayMs,
            durationMs,
            error,
            reason,
            timestamp: now,
          });
        }
        this.#logWarn(
          "queue.job.retrying",
          `Job "${delivery.name}" (${delivery.id}) failed on attempt ${delivery.attempt}/${maxAttempts}; retrying in ${delayMs}ms.`,
          {
            queue,
            jobId: delivery.id,
            jobName: delivery.name,
            attempt: delivery.attempt,
            maxAttempts,
            delayMs,
            reason,
          },
        );

        // 若驱动不支持延迟投递（如 RabbitMQ delayStrategy: "none"）且非原生重试，则在进程内协作等待退避后再立即重投
        let driverDelayMs = delayMs;
        if (
          !this.#driver.capabilities.nativeRetry &&
          !this.#driver.capabilities.delay &&
          delayMs > 0
        ) {
          await this.#waitInterruptible(delayMs);
          driverDelayMs = 0;
        }

        await delivery.nack({
          requeue: true,
          delayMs: driverDelayMs,
          reason,
          error,
          unrecoverable: false,
        });
      } else {
        await this.#settleTerminalFailure(delivery, error, durationMs, unrecoverable);
      }
    } finally {
      // 超时后底层物理执行可能仍在运行：并发记账与停机排空必须等到它真正结束才释放，
      // 否则 stop() 排空会漏掉这些仍在跑的任务、abortRunning 也无法再中断它们。
      // 用 then(onFulfilled, onRejected) 而非 finally()，避免派生出的 promise 再次拒绝成未捕获异常。
      const release = (): void => {
        this.#inFlight.delete(activeEntry);
        resolveSettled();
      };
      void physicalExecution.then(release, release);
    }
  }

  async #settleTerminalFailure(
    delivery: DriverDelivery,
    error: unknown,
    durationMs: number,
    unrecoverable: boolean,
  ): Promise<void> {
    const finishedAt = this.#clock.now();
    const reason = errorReason(error);
    const deadLetter = this.#driver.capabilities.deadLetter;

    this.#emit(QUEUE_EVENTS.JobFailed, {
      queue: delivery.queue,
      jobId: delivery.id,
      jobName: delivery.name,
      attempt: delivery.attempt,
      maxAttempts: delivery.maxAttempts,
      durationMs,
      reason,
      unrecoverable,
      finishedAt,
    });
    if (this.#observers.length > 0) {
      this.#observe({
        kind: "failed",
        queue: delivery.queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts: delivery.maxAttempts,
        durationMs,
        error,
        reason,
        timestamp: finishedAt,
      });
    }
    this.#logError(
      "queue.job.failed",
      `Job "${delivery.name}" (${delivery.id}) failed permanently.`,
      error,
      {
        queue: delivery.queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempt: delivery.attempt,
        maxAttempts: delivery.maxAttempts,
        unrecoverable,
        durationMs,
      },
    );

    await delivery.nack({
      requeue: false,
      deadLetter,
      reason,
      error,
      unrecoverable,
    });

    if (deadLetter) {
      this.#emit(QUEUE_EVENTS.JobDeadLettered, {
        queue: delivery.queue,
        jobId: delivery.id,
        jobName: delivery.name,
        attempts: delivery.attempt,
        maxAttempts: delivery.maxAttempts,
        reason,
        failedAt: finishedAt,
      });
      if (this.#observers.length > 0) {
        this.#observe({
          kind: "deadLettered",
          queue: delivery.queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempt: delivery.attempt,
          maxAttempts: delivery.maxAttempts,
          error,
          reason,
          timestamp: finishedAt,
        });
      }
      this.#logWarn(
        "queue.job.deadLettered",
        `Job "${delivery.name}" (${delivery.id}) moved to dead-letter queue.`,
        {
          queue: delivery.queue,
          jobId: delivery.id,
          jobName: delivery.name,
          attempts: delivery.attempt,
          reason,
        },
      );
    }
  }

  #waitInterruptible(delayMs: number): Promise<void> {
    if (delayMs <= 0 || this.#shutdownController.signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        this.#clock.clearTimeout(timer);
        resolve();
      };
      const timer = this.#clock.setTimeout(() => {
        this.#shutdownController.signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      timer.unref?.();
      this.#shutdownController.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async #safeDisposeScope(scope: ScopeContext, queue: string, jobId: string): Promise<void> {
    try {
      await scope.dispose();
    } catch (cause) {
      this.#logError(
        "queue.job.scopeDisposeFailed",
        `Failed to dispose job scope for job "${jobId}" on queue "${queue}".`,
        cause,
        { queue, jobId },
      );
    }
  }

  /** 按洋葱模型组合所有 `wrapExecution` 拦截器，并隔离拦截器自身异常，绝不吞没处理器业务错误。 */
  async #invokeWithInterceptors(
    job: JobContext<unknown>,
    invoke: () => Promise<void>,
  ): Promise<void> {
    if (this.#executionInterceptors.length === 0) return invoke();
    return executeJob(this.#executionInterceptors, job, invoke, (phase, cause) => {
      this.#logError(
        "queue.interceptor.executionFailed",
        `Queue interceptor wrapExecution() failed ${phase} for job "${job.name}" (${job.id}).`,
        cause,
        { queue: job.queue, jobId: job.id, jobName: job.name, attempt: job.attempt },
      );
    });
  }

  #recordEnqueued(
    queue: string,
    jobId: string,
    jobName: string,
    delayMs: number,
    deduplicated: boolean,
  ): void {
    const timestamp = this.#clock.now();
    this.#emit(QUEUE_EVENTS.JobEnqueued, {
      queue,
      jobId,
      jobName,
      delayMs,
      deduplicated,
      timestamp,
    });
    if (this.#observers.length > 0) {
      this.#observe({
        kind: "enqueued",
        queue,
        jobId,
        jobName,
        delayMs,
        timestamp,
      });
    }
    if (this.#isDebugEnabled()) {
      this.#logDebug("queue.job.enqueued", `Job "${jobName}" (${jobId}) enqueued.`, {
        queue,
        jobId,
        jobName,
        delayMs,
        deduplicated,
      });
    }
  }

  #emitWorkerStarted(worker: WorkerRuntime): void {
    const timestamp = this.#clock.now();
    this.#emit(QUEUE_EVENTS.WorkerStarted, {
      queue: worker.queue,
      concurrency: worker.concurrency,
      driver: this.#driver.name,
      timestamp,
    });
    this.#logInfo("queue.worker.started", `Worker for queue "${worker.queue}" started.`, {
      queue: worker.queue,
      concurrency: worker.concurrency,
      driver: this.#driver.name,
    });
  }

  #emitWorkerStopped(queue: string): void {
    const timestamp = this.#clock.now();
    this.#emit(QUEUE_EVENTS.WorkerStopped, {
      queue,
      driver: this.#driver.name,
      timestamp,
    });
    this.#logInfo("queue.worker.stopped", `Worker for queue "${queue}" stopped.`, {
      queue,
      driver: this.#driver.name,
    });
  }

  /** 向 Core `EventBus` 发布冻结负载，彻底隔离同步与异步监听器异常。 */
  #emit(event: string, payload: Record<string, unknown>): void {
    const frozen = Object.freeze(payload);
    try {
      const output: unknown = this.#events.emit(event, frozen);
      if (output && typeof (output as Promise<unknown>).catch === "function") {
        void (output as Promise<unknown>).catch((cause) => {
          this.#logError(
            "queue.event.listenerFailed",
            `Event listener for "${event}" rejected.`,
            cause,
            {
              eventName: event,
            },
          );
        });
      }
    } catch (cause) {
      this.#logError("queue.event.listenerFailed", `Event listener for "${event}" threw.`, cause, {
        eventName: event,
      });
    }
  }

  /** 向所有 `QueueObserver` 报告观测事实，彻底隔离同步与异步异常。 */
  #observe(observation: QueueObservation): void {
    if (this.#observers.length === 0) return;
    const frozen = Object.freeze(observation);
    for (const observer of this.#observers) {
      try {
        const result = observer.record(frozen);
        if (result && typeof (result as Promise<unknown>).catch === "function") {
          void (result as Promise<unknown>).catch((cause) => {
            this.#logError(
              "queue.observer.failed",
              "QueueObserver rejected asynchronously.",
              cause,
              {
                queue: observation.queue,
                jobId: observation.jobId,
                kind: observation.kind,
              },
            );
          });
        }
      } catch (cause) {
        this.#logError("queue.observer.failed", "QueueObserver threw synchronously.", cause, {
          queue: observation.queue,
          jobId: observation.jobId,
          kind: observation.kind,
        });
      }
    }
  }

  #isDebugEnabled(): boolean {
    return this.#logger.level === "debug";
  }

  #logDebug(event: string, message: string, context: Record<string, unknown>): void {
    if (!this.#isDebugEnabled()) return;
    try {
      this.#logger.debug(message, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  #logInfo(event: string, message: string, context: Record<string, unknown>): void {
    try {
      this.#logger.info(message, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  #logWarn(event: string, message: string, context: Record<string, unknown>): void {
    try {
      this.#logger.warn(message, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `QueueObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: QueueObserver): void {
    if (
      typeof observer !== "object" ||
      observer === null ||
      Array.isArray(observer) ||
      typeof observer.record !== "function"
    ) {
      throw new QueueConfigurationError("Queue observer must implement record(observation).");
    }
    const source = (observer as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
    if (source !== undefined) {
      const sources = this.#ensureTelemetrySources();
      if (sources.has(source)) return;
      sources.add(source);
    } else if (this.#observers.includes(observer)) {
      return;
    }
    this.#observers.push(observer);
  }

  #ensureTelemetrySources(): Set<unknown> {
    if (this.#telemetrySources === undefined) {
      const sources = new Set<unknown>();
      for (const obs of this.#observers) {
        const src = (obs as unknown as Record<PropertyKey, unknown>)[TELEMETRY_SOURCE];
        if (src !== undefined) sources.add(src);
      }
      this.#telemetrySources = sources;
    }
    return this.#telemetrySources;
  }

  #logError(
    event: string,
    message: string,
    error: unknown,
    context: Record<string, unknown>,
  ): void {
    try {
      this.#logger.error(message, error, { event, ...context });
    } catch {
      // 日志旁路故障隔离
    }
  }
}

Object.defineProperty(QueueManager.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "queue",
  enumerable: false,
});
