import {
  ProviderNotReadyError,
  ScopeViolationError,
  type Disposable,
  type EventBus,
  type Logger,
  type ModuleRef,
  type ModuleRegistry,
  type OnApplicationBootstrap,
  type OnApplicationReady,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from "@sunxjs/core";
import type {
  DeadLetterRecord,
  DriverJobEnvelope,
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
  QueueObserver,
  QueueSerializer,
  QueueStats,
  QueueTimerHandle,
} from "../contracts.ts";
import { discoverProcessors } from "../discovery.ts";
import { MemoryQueueDriver } from "../drivers/memory.ts";
import {
  DuplicateProcessorError,
  QueueCapabilityError,
  QueueDefinitionError,
  QueueStoppedError,
} from "../errors.ts";
import { QUEUE_EVENTS } from "../events.ts";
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
} from "../options.ts";
import { Queue } from "./handle.ts";
import { isQueueDefinition, wrapDriverError } from "./helpers.ts";
import { QueueTelemetry } from "./observability.ts";
import {
  TELEMETRY_ATTACH,
  type ActiveJobExecution,
  type QueueBridge,
  type QueueDefinition,
  type RegisteredRoute,
  type TypedQueue,
  type WorkerRuntime,
} from "./types.ts";
import { handleJobDelivery, type JobDeliveryContext } from "./worker-loop.ts";

/**
 * 队列核心运行时管理器。
 * 统一编排驱动连接、Worker 并发消费、`@Processor` 自动发现、能力诚实校验以及优雅停机排空；
 * 任务投递执行/重试/死信逻辑位于 `./worker-loop.ts`，观测与日志旁路位于 `./observability.ts`。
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
  readonly #clock: QueueClock;
  readonly #serializer: QueueSerializer;
  readonly #driver: QueueDriver;
  readonly #ownsDriver: boolean;
  readonly #telemetry: QueueTelemetry;
  readonly #enqueueInterceptors: readonly QueueInterceptor[];
  readonly #deliveryCtx: JobDeliveryContext;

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
    this.#clock = options.clock;
    this.#serializer = options.serializer;
    this.#telemetry = new QueueTelemetry(events, options.observers, logger);
    this.#enqueueInterceptors = options.interceptors.filter(
      (interceptor) => typeof interceptor.onEnqueue === "function",
    );
    const executionInterceptors = options.interceptors.filter(
      (interceptor) => typeof interceptor.wrapExecution === "function",
    );

    if (options.driver !== undefined) {
      this.#driver = options.driver;
      this.#ownsDriver = options.ownsDriver;
      const attachLogger = (
        this.#driver as unknown as Record<symbol, ((logger: Logger) => void) | undefined>
      )[Symbol.for("sunx:queue:setDefaultLogger")];
      if (typeof attachLogger === "function") {
        attachLogger.call(this.#driver, logger);
      }
    } else {
      this.#driver = new MemoryQueueDriver({ clock: this.#clock });
      this.#ownsDriver = true;
    }

    this.#deliveryCtx = {
      clock: this.#clock,
      serializer: this.#serializer,
      driver: this.#driver,
      defaults: options.defaults,
      executionInterceptors,
      inFlight: this.#inFlight,
      shutdownSignal: this.#shutdownController.signal,
      telemetry: this.#telemetry,
    };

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

  get state(): QueueManagerState {
    return this.#state;
  }

  get mode(): QueueMode {
    return this.#options.mode;
  }

  get driver(): QueueDriver {
    return this.#driver;
  }

  get capabilities(): QueueDriverCapabilities {
    return this.#driver.capabilities;
  }

  /** @internal 供 `@sunxjs/observability` 等桥接包在运行期按需挂载 `QueueObserver`，按 source 去重。 */
  [TELEMETRY_ATTACH](observer: QueueObserver): void {
    this.#telemetry.attach(observer);
  }

  /** 获取指定队列的类型化门面（支持字符串名或 `defineQueue()` 强类型定义）。 */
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

  listQueues(): readonly string[] {
    return Object.freeze([...this.#workers.keys()].sort());
  }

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
    if (worker.routes.has(jobName)) throw new DuplicateProcessorError(queue, jobName);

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
        this.#telemetry.logError(
          "queue.worker.startFailed",
          `Failed to start dynamically registered worker for queue "${queue}".`,
          cause,
          { queue },
        );
      });
    }
  }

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

  async start(): Promise<void> {
    if (this.#unavailable()) throw new QueueStoppedError();
    if (this.#isRunning()) return;

    await this.#prepare();
    if (this.#unavailable()) throw new QueueStoppedError();
    if (this.#isRunning()) return;

    this.#state = "running";
    if (this.#options.mode === "producer") return;

    const started: WorkerRuntime[] = [];
    try {
      for (const worker of this.#workers.values()) {
        await this.#startWorkerSubscription(worker);
        started.push(worker);
      }
    } catch (cause) {
      for (const worker of started) {
        const sub = worker.subscription;
        worker.subscription = undefined;
        if (sub) await sub.close().catch(() => {});
      }
      this.#state = "idle";
      throw cause;
    }

    for (const worker of started) this.#emitWorkerStarted(worker);
  }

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

  close(options?: StopQueueOptions): Promise<void> {
    return this.stop(options);
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.#unavailable()) throw new QueueStoppedError();
    await this.#prepare();
  }

  async onApplicationReady(): Promise<void> {
    if (this.#unavailable()) throw new QueueStoppedError();
    if (!this.#options.autoStart) return;
    await this.start();
  }

  onApplicationShutdown(): Promise<void> {
    return this.stop();
  }

  onModuleDestroy(): Promise<void> {
    return this.dispose();
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    // 直接中止所有在途任务，确保即使此前已调用 stop() 也能打断未结束的物理执行。
    this.#abortRunning();
    await this.stop({ timeout: this.#options.shutdown.timeout, abortRunning: true }).catch(
      () => {},
    );
    await this.#closeOwnedDriverOnce();
  }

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
    return Object.freeze({ id: result.id, queue, name: envelope.name, deduplicated });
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

    const envelopes = items.map((item) =>
      this.#buildEnvelope(queue, item.name, item.data, item.options),
    );

    let results;
    try {
      if (typeof this.#driver.enqueueBatch === "function") {
        results = await this.#driver.enqueueBatch(envelopes);
      } else {
        const sequential = [];
        for (const envelope of envelopes) sequential.push(await this.#driver.enqueue(envelope));
        results = sequential;
      }
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "enqueueBatch", queue, cause);
    }

    const jobs: EnqueuedJob[] = results.map((res, idx) => {
      const env = envelopes[idx]!;
      const deduplicated = res.deduplicated === true;
      this.#recordEnqueued(queue, res.id, env.name, env.delayMs, deduplicated);
      return Object.freeze({ id: res.id, queue, name: env.name, deduplicated });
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
    return Object.freeze({
      id: raw.id,
      queue: raw.queue,
      name: raw.name,
      data: this.#serializer.deserialize<T>(raw.payload),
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

    if (normalized.delayMs > 0) this.#assertCapability("delay", queue);
    if (normalized.priority !== undefined) this.#assertCapability("priority", queue);
    if (normalized.jobId !== undefined) this.#assertCapability("deduplication", queue);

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
          this.#telemetry.logError(
            "queue.interceptor.enqueueFailed",
            `Queue interceptor onEnqueue() failed for job "${jobName}" on queue "${queue}".`,
            cause,
            { queue, jobName },
          );
        }
      }
      for (const key of Object.keys(mutableHeaders)) {
        if (typeof mutableHeaders[key] !== "string") delete mutableHeaders[key];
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

    const pendingRoutes: Array<{
      readonly queue: string;
      readonly options: WorkerOptions;
      readonly route: RegisteredRoute;
    }> = [];
    const seenPairs = new Set<string>();

    for (const proc of discovered) {
      const { queue, options } = proc.metadata;
      const existingWorker = this.#workers.get(queue);
      // 单例/值处理器快路径：复用缓存实例，仅对 Scoped/Transient 按需创建作用域。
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
        (delivery) => handleJobDelivery(this.#deliveryCtx, worker, delivery),
        { concurrency: worker.concurrency },
      );
      worker.subscription = subscription;
      if (worker.paused) await subscription.pause?.();
    } catch (cause) {
      throw wrapDriverError(this.#driver.name, "consume", worker.queue, cause);
    }
  }

  async #doStop(timeout: number, abortRunning: boolean): Promise<void> {
    this.#shutdownController.abort(new QueueStoppedError());
    if (abortRunning) this.#abortRunning();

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
      if (timer !== undefined) this.#clock.clearTimeout(timer);
    }

    for (const queue of stoppedQueues) this.#emitWorkerStopped(queue);
    await this.#closeOwnedDriverOnce();
  }

  #abortRunning(): void {
    const stopError = new QueueStoppedError();
    for (const active of this.#inFlight) active.controller.abort(stopError);
  }

  async #closeOwnedDriverOnce(): Promise<void> {
    if (!this.#ownsDriver || this.#driverClosed || typeof this.#driver.close !== "function") {
      return;
    }
    this.#driverClosed = true;
    try {
      await this.#driver.close();
    } catch (cause) {
      this.#telemetry.logError(
        "queue.driver.closeFailed",
        `Failed to close queue driver "${this.#driver.name}".`,
        cause,
        { driver: this.#driver.name },
      );
    }
  }

  #recordEnqueued(
    queue: string,
    jobId: string,
    jobName: string,
    delayMs: number,
    deduplicated: boolean,
  ): void {
    const timestamp = this.#clock.now();
    this.#telemetry.emit(QUEUE_EVENTS.JobEnqueued, {
      queue,
      jobId,
      jobName,
      delayMs,
      deduplicated,
      timestamp,
    });
    if (this.#telemetry.hasObservers) {
      this.#telemetry.observe({
        kind: "enqueued",
        queue,
        jobId,
        jobName,
        delayMs,
        timestamp,
      });
    }
    if (this.#telemetry.isDebugEnabled) {
      this.#telemetry.logDebug("queue.job.enqueued", `Job "${jobName}" (${jobId}) enqueued.`, {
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
    this.#telemetry.emit(QUEUE_EVENTS.WorkerStarted, {
      queue: worker.queue,
      concurrency: worker.concurrency,
      driver: this.#driver.name,
      timestamp,
    });
    this.#telemetry.logInfo("queue.worker.started", `Worker for queue "${worker.queue}" started.`, {
      queue: worker.queue,
      concurrency: worker.concurrency,
      driver: this.#driver.name,
    });
  }

  #emitWorkerStopped(queue: string): void {
    const timestamp = this.#clock.now();
    this.#telemetry.emit(QUEUE_EVENTS.WorkerStopped, {
      queue,
      driver: this.#driver.name,
      timestamp,
    });
    this.#telemetry.logInfo("queue.worker.stopped", `Worker for queue "${queue}" stopped.`, {
      queue,
      driver: this.#driver.name,
    });
  }
}

Object.defineProperty(QueueManager.prototype, Symbol.for("sunx:telemetry:kind"), {
  value: "queue",
  enumerable: false,
});
