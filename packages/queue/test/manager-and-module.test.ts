import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "bun:test";
import {
  createApp,
  createToken,
  defineModule,
  EVENT_BUS,
  Injectable,
  Module,
  MODULES,
  type Disposable,
  type EventBus,
  type Logger,
  type ModuleRegistry,
} from "@sunxjs/core";
import {
  createQueueManager,
  DuplicateProcessorError,
  MemoryQueueDriver,
  Process,
  Processor,
  QUEUE_EVENTS,
  QueueCapabilityError,
  QueueConfigurationError,
  QueueDefinitionError,
  QueueDriverError,
  QueueManager,
  QueueModule,
  QueueSerializationError,
  QueueStoppedError,
  QueueTimeoutError,
  UnrecoverableJobError,
  type JobContext,
  type QueueDriver,
  type QueueInterceptor,
  type QueueObservation,
  type QueueObserver,
} from "../index.ts";
import { normalizeEnqueueOptions, normalizeHeaders } from "../src/options/jobs.ts";
import { BullMQQueueDriver } from "../src/drivers/bullmq/index.ts";
import { RabbitMQQueueDriver } from "../src/drivers/rabbitmq/index.ts";
import {
  createFakeAmqpBroker,
  createFakeBullMQModule,
  FakeQueueClock,
  flushMicrotasks,
  waitForCondition,
} from "./helpers.ts";

test("decorators validate inputs, reject static/private/symbol/duplicate usage, and never invoke prototype getters", () => {
  expect(() => Processor("")).toThrow(QueueDefinitionError);
  expect(() => Processor("bad name")).toThrow(QueueDefinitionError);
  expect(() => Processor("q", { concurrency: 0 })).toThrow(QueueDefinitionError);
  expect(() => Processor("q", null as never)).toThrow(QueueDefinitionError);
  expect(() => Process("")).toThrow(QueueDefinitionError);

  // 重复 @Processor
  expect(() => {
    @Processor("q1")
    @Processor("q2")
    class DupClass {}
    return DupClass;
  }).toThrow(QueueDefinitionError);

  // 非类目标直接调用 @Processor
  expect(() => Processor("q")(123 as never)).toThrow(QueueDefinitionError);

  // 静态方法 / Symbol 方法 / 重复 @Process
  const fn = () => {};
  expect(() =>
    Process("a")(fn, {
      kind: "method",
      name: "run",
      static: true,
      private: false,
    } as ClassMethodDecoratorContext),
  ).toThrow(QueueDefinitionError);
  expect(() =>
    Process("a")(fn, {
      kind: "method",
      name: "#secret",
      static: false,
      private: true,
    } as ClassMethodDecoratorContext),
  ).toThrow(QueueDefinitionError);
  expect(() =>
    Process("a")(fn, {
      kind: "method",
      name: Symbol("sym"),
      static: false,
      private: false,
    } as ClassMethodDecoratorContext),
  ).toThrow(QueueDefinitionError);

  const dupFn = () => {};
  Process("first")(dupFn, {
    kind: "method",
    name: "handle",
    static: false,
    private: false,
  } as ClassMethodDecoratorContext);
  expect(() =>
    Process("second")(dupFn, {
      kind: "method",
      name: "handle",
      static: false,
      private: false,
    } as ClassMethodDecoratorContext),
  ).toThrow(QueueDefinitionError);
});

test("app-wide auto-discovery, prototype getter safety, subclass override shadowing, and per-job ScopeContext('job') disposal", async () => {
  let getterInvoked = false;
  const disposedScopes: string[] = [];
  const resolvedIds: string[] = [];

  @Injectable()
  class ScopedUnitOfWork implements Disposable {
    readonly id = `uow-${resolvedIds.length + 1}`;
    constructor() {
      resolvedIds.push(this.id);
    }
    dispose(): void {
      disposedScopes.push(this.id);
    }
  }

  class BaseProcessor {
    get dangerousGetter(): string {
      getterInvoked = true;
      throw new Error("getter must never be invoked during discovery");
    }

    @Process("shadowed")
    async handleShadowed(_job: JobContext): Promise<void> {}

    @Process("inherited")
    async handleInherited(job: JobContext<{ tag: string }>): Promise<void> {
      const uow = await job.scope.resolve(ScopedUnitOfWork);
      expect(job.scope.kind).toBe("job");
      handled.push(`inherited:${job.data.tag}:${uow.id}`);
    }
  }

  const handled: string[] = [];

  @Injectable()
  @Processor("emails", { concurrency: 2 })
  class ChildEmailProcessor extends BaseProcessor {
    // 覆写父类 @Process 方法但不加装饰器 -> 遮蔽父类处理方法
    override async handleShadowed(_job: JobContext): Promise<void> {}

    @Process("welcome")
    async handleWelcome(job: JobContext<{ to: string }>): Promise<void> {
      const uow = await job.scope.resolve(ScopedUnitOfWork);
      expect(job.scope.kind).toBe("job");
      job.log("welcome processed", { to: job.data.to });
      handled.push(`welcome:${job.data.to}:${uow.id}`);
    }

    @Process()
    async handleFallback(job: JobContext<{ kind: string }>): Promise<void> {
      handled.push(`fallback:${job.name}:${job.data.kind}`);
    }
  }

  const emailModule = defineModule({
    name: "Email",
    providers: [
      { provide: ScopedUnitOfWork, useClass: ScopedUnitOfWork, scope: "scoped" },
      ChildEmailProcessor,
    ],
  });

  // 不传 modules/processors -> 默认全应用图自动发现
  const queueModule = QueueModule.forRoot();

  const app = createApp(
    defineModule({
      name: "Root",
      imports: [emailModule, queueModule],
    }),
  );

  await app.init();
  await app.start();

  expect(getterInvoked).toBe(false);

  const manager = app.get(QueueManager);
  expect(manager.listQueues()).toEqual(["emails"]);

  const emails = manager.queue<Record<string, string>>("emails");
  await emails.enqueueBatch([
    { name: "welcome", data: { to: "ada@example.com" } },
    { name: "inherited", data: { tag: "v1" } },
    { name: "shadowed", data: { kind: "falls-to-wildcard" } },
  ]);

  await waitForCondition(() => handled.length === 3);
  expect(handled.sort()).toEqual(
    [
      "fallback:shadowed:falls-to-wildcard",
      "inherited:v1:uow-2",
      "welcome:ada@example.com:uow-1",
    ].sort(),
  );

  // 每个任务的 Scoped Provider 均已在任务完成后自动 dispose
  await waitForCondition(() => disposedScopes.length === 2);
  expect(disposedScopes.sort()).toEqual(["uow-1", "uow-2"]);

  await app.close();
});

test("supports @Module class discovery via readModuleDefinition and explicit processors", async () => {
  const seen: string[] = [];

  @Injectable()
  @Processor("billing")
  class BillingProcessor {
    @Process("charge")
    async charge(job: JobContext<{ amount: number }>): Promise<void> {
      seen.push(`charge:${job.data.amount}`);
    }
  }

  @Injectable()
  @Processor("ignored")
  class IgnoredProcessor {
    @Process("noop")
    async noop(): Promise<void> {
      seen.push("ignored");
    }
  }

  @Module({
    providers: [BillingProcessor],
    exports: [BillingProcessor],
  })
  class BillingModule {}

  @Module({
    providers: [IgnoredProcessor],
  })
  class OtherModule {}

  const queueModule = QueueModule.forRoot({
    modules: [BillingModule],
  });

  @Module({
    imports: [BillingModule, OtherModule, queueModule],
  })
  class AppModule {}

  const app = createApp(AppModule);
  await app.init();
  await app.start();

  const manager = app.get(QueueManager);
  expect(manager.listQueues()).toEqual(["billing"]);

  await manager.queue<{ amount: number }>("billing").enqueue("charge", { amount: 99 });
  await waitForCondition(() => seen.length === 1);
  expect(seen).toEqual(["charge:99"]);

  await app.close();

  // 显式 processors 模式（含 useValue token 形式）
  const VALUE_PROC = createToken<object>("VALUE_PROC");
  const seenExplicit: string[] = [];

  @Processor("explicit-q")
  class ValueProc {
    @Process("run")
    async run(job: JobContext<string>): Promise<void> {
      seenExplicit.push(job.data);
    }
  }

  const explicitMod = defineModule({
    name: "ExplicitMod",
    providers: [{ provide: VALUE_PROC, useValue: new ValueProc() }],
  });
  const qMod2 = QueueModule.forRoot({
    processors: [{ provider: VALUE_PROC, module: explicitMod }],
  });
  const app2 = createApp(defineModule({ name: "Root2", imports: [explicitMod, qMod2] }));
  await app2.init();
  await app2.start();
  await app2.get(QueueManager).queue<string>("explicit-q").enqueue("run", "hello");
  await waitForCondition(() => seenExplicit.length === 1);
  expect(seenExplicit).toEqual(["hello"]);
  await app2.close();
});

test("managed retry with exponential backoff, UnrecoverableJobError straight to DLQ, timeout AbortSignal, and DLQ replay", async () => {
  const clock = new FakeQueueClock();
  const driver = new MemoryQueueDriver({ clock });
  const eventsSeen: Array<{ readonly event: string; readonly payload: Record<string, unknown> }> =
    [];
  const observations: QueueObservation[] = [];

  // 故意让第二个 observer 同步抛出、第三个 observer 异步拒绝，验证完全隔离
  const throwingSyncObserver: QueueObserver = {
    record() {
      throw new Error("sync observer bug");
    },
  };
  const rejectingAsyncObserver: QueueObserver = {
    async record() {
      throw new Error("async observer bug");
    },
  };
  const recordingObserver: QueueObserver = {
    record(obs) {
      expect(Object.isFrozen(obs)).toBe(true);
      observations.push(obs);
    },
  };

  // 故意让自定义 Logger 抛出异常，验证日志旁路隔离
  const brokenLogger: Logger = {
    level: "debug",
    child() {
      return brokenLogger;
    },
    debug() {
      throw new Error("log fail");
    },
    info() {
      throw new Error("log fail");
    },
    warn() {
      throw new Error("log fail");
    },
    error() {
      throw new Error("log fail");
    },
  };

  const retryAttempts: number[] = [];
  let unrecAttempts = 0;
  let abortReason: unknown;

  @Injectable()
  @Processor("tasks", {
    concurrency: 2,
    maxAttempts: 3,
    backoff: { type: "exponential", delay: 100 },
  })
  class TasksProcessor {
    @Process("flaky")
    async flaky(job: JobContext<{ okOnAttempt: number }>): Promise<void> {
      retryAttempts.push(job.attempt);
      if (job.attempt < job.data.okOnAttempt) {
        throw new Error(`fail-${job.attempt}`);
      }
    }

    @Process("fatal")
    async fatal(): Promise<void> {
      unrecAttempts += 1;
      throw new UnrecoverableJobError("bad schema");
    }

    @Process("fatal-flag")
    async fatalFlag(): Promise<void> {
      throw Object.assign(new Error("custom permanent"), { unrecoverable: true });
    }

    @Process("slow")
    async slow(job: JobContext): Promise<void> {
      await new Promise<void>((resolve) => {
        job.signal.addEventListener("abort", () => {
          abortReason = job.signal.reason;
          resolve();
        });
      });
      throw job.signal.reason;
    }
  }

  const mod = defineModule({ name: "TasksMod", providers: [TasksProcessor] });
  const qMod = QueueModule.forRoot({
    driver,
    clock,
    logger: brokenLogger,
    modules: [mod],
    observers: [recordingObserver, throwingSyncObserver, rejectingAsyncObserver],
  });

  const app = createApp(defineModule({ name: "Root", imports: [mod, qMod] }));
  await app.init();

  const bus = app.get<EventBus>(EVENT_BUS);
  for (const eventName of Object.values(QUEUE_EVENTS)) {
    bus.on(eventName, (raw: unknown) => {
      const payload = raw as Record<string, unknown>;
      expect(Object.isFrozen(payload)).toBe(true);
      eventsSeen.push({ event: eventName, payload });
    });
  }
  // 注册会抛出异常的事件监听器验证隔离
  bus.on(QUEUE_EVENTS.JobCompleted, () => {
    throw new Error("listener boom");
  });

  await app.start();
  const manager = app.get(QueueManager);
  const tasks = manager.queue<Record<string, unknown>>("tasks");

  // 1. 指数退避重试：第 1 次失败等待 100ms，第 2 次失败等待 200ms，第 3 次成功
  await tasks.enqueue("flaky", { okOnAttempt: 3 });
  await flushMicrotasks();
  expect(retryAttempts).toEqual([1]);

  await clock.advance(100);
  expect(retryAttempts).toEqual([1, 2]);

  await clock.advance(200);
  expect(retryAttempts).toEqual([1, 2, 3]);

  // 2. UnrecoverableJobError 跳过剩余重试直达 DLQ
  const fatalJob = await tasks.enqueue("fatal", {});
  const fatalFlagJob = await tasks.enqueue("fatal-flag", {});
  await flushMicrotasks();
  expect(unrecAttempts).toBe(1);

  // 3. 超时协作取消（timeout + AbortSignal + QueueTimeoutError）
  const slowJob = await tasks.enqueue("slow", {}, { maxAttempts: 1, timeout: 50 });
  await flushMicrotasks();
  await clock.advance(50);
  expect(abortReason).toBeInstanceOf(QueueTimeoutError);
  expect(
    eventsSeen.some((e) => e.event === QUEUE_EVENTS.JobTimedOut && e.payload.jobId === slowJob.id),
  ).toBe(true);

  // 4. 未知任务名直接进入 DLQ
  const unknownJob = await tasks.enqueue("no-such-handler", {});
  await flushMicrotasks();

  const dlq = await tasks.listDeadLetters();
  expect(dlq.map((d) => d.id).sort()).toEqual(
    [fatalJob.id, fatalFlagJob.id, slowJob.id, unknownJob.id].sort(),
  );

  // 5. getJob & removeJob & getStats & pause/resume
  const fetched = await tasks.getJob(fatalJob.id);
  expect(fetched?.status).toBe("dead-lettered");
  await tasks.pause();
  expect((await tasks.getStats()).paused).toBe(true);
  await tasks.resume();
  expect((await tasks.getStats()).paused).toBe(false);
  expect(await tasks.purgeDeadLetters()).toBe(4);
  expect(await tasks.removeJob(fatalJob.id)).toBe(false); // purge 已清除 dead-lettered 项

  // 确认关键事件全部触发
  const eventTypes = new Set(eventsSeen.map((e) => e.event));
  expect(eventTypes.has(QUEUE_EVENTS.WorkerStarted)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobEnqueued)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobStarted)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobRetrying)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobCompleted)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobFailed)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobDeadLettered)).toBe(true);
  expect(eventTypes.has(QUEUE_EVENTS.JobTimedOut)).toBe(true);
  expect(observations.length).toBeGreaterThan(0);

  await app.close();
  expect(eventsSeen.some((e) => e.event === QUEUE_EVENTS.WorkerStopped)).toBe(true);
  // 外部传入 driver 且未设 closeDriver: true，应保持未关闭，由调用方负责
  await driver.close();
});

test("mode: 'producer' never starts workers, and capability mismatches throw QueueCapabilityError immediately", async () => {
  const broker = createFakeAmqpBroker();
  const rabbit = new RabbitMQQueueDriver({
    connection: broker.connection,
    delayStrategy: "none",
    maxPriority: 0,
  });

  let consumed = false;
  const manager = createQueueManager({
    driver: rabbit,
    closeDriver: true,
    mode: "producer",
  });
  manager.registerWorker("orders", async () => {
    consumed = true;
  });
  await manager.start();
  expect(manager.mode).toBe("producer");
  expect(manager.state).toBe("running");

  const orders = manager.queue<{ id: string }>("orders");
  await orders.enqueue("created", { id: "o1" });
  await flushMicrotasks();
  expect(consumed).toBe(false);

  // 诚实能力报错校验
  await expect(orders.enqueue("delayed", { id: "o2" }, { delay: 500 })).rejects.toThrow(
    QueueCapabilityError,
  );
  await expect(orders.enqueue("prio", { id: "o3" }, { priority: 1 })).rejects.toThrow(
    QueueCapabilityError,
  );
  await expect(orders.enqueue("dedup", { id: "o4" }, { jobId: "fixed-id" })).rejects.toThrow(
    QueueCapabilityError,
  );
  await expect(orders.getJob("o1")).rejects.toThrow(QueueCapabilityError);
  await expect(orders.removeJob("o1")).rejects.toThrow(QueueCapabilityError);
  await expect(orders.enqueue("undef", undefined as never)).rejects.toThrow(
    QueueSerializationError,
  );

  await manager.stop();
  expect(manager.state).toBe("stopped");
  await expect(orders.enqueue("after-stop", { id: "o5" })).rejects.toThrow(QueueStoppedError);
  await expect(manager.start()).rejects.toThrow(QueueStoppedError);
});

test("QueueModule.forRootAsync eagerly validates options and integrates with DI config", async () => {
  expect(() => QueueModule.forRootAsync(null as never)).toThrow(QueueConfigurationError);
  expect(() => QueueModule.forRootAsync({} as never)).toThrow(QueueConfigurationError);
  expect(() =>
    QueueModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never }),
  ).toThrow(QueueConfigurationError);
  expect(() =>
    QueueModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
  ).toThrow(QueueConfigurationError);

  const CONFIG_TOKEN = createToken<{ concurrency: number }>("QUEUE_CFG");
  const configMod = defineModule({
    name: "ConfigMod",
    providers: [{ provide: CONFIG_TOKEN, useValue: { concurrency: 3 } }],
    exports: [CONFIG_TOKEN],
  });

  const qMod = QueueModule.forRootAsync({
    imports: [configMod],
    inject: [CONFIG_TOKEN],
    useFactory: async (cfg) => ({
      defaults: { concurrency: cfg.concurrency },
      autoStart: false,
    }),
  });

  const app = createApp(defineModule({ name: "AsyncRoot", imports: [configMod, qMod] }));
  await app.init();
  await app.start();

  const manager = app.get(QueueManager);
  // autoStart: false -> start() 后仍为 idle，直到手动调用 manager.start()
  expect(manager.state).toBe("idle");
  await manager.start();
  expect(manager.state).toBe("running");

  // 运行中动态注册 worker 并立即消费
  const received: string[] = [];
  manager.registerWorker<string>("dyn", async (job) => {
    received.push(job.data);
  });
  await manager.queue<string>("dyn").enqueue("ping", "pong");
  await waitForCondition(() => received.length === 1);
  expect(received).toEqual(["pong"]);

  await app.close();
});

test("detects duplicate processors, invalid processor definitions, startup rollback, and graceful drain timeout", async () => {
  // 1. 重复处理器（跨类注册同一 queue + jobName）
  @Injectable()
  @Processor("dup-q")
  class ProcA {
    @Process("same")
    async run(): Promise<void> {}
  }

  @Injectable()
  @Processor("dup-q")
  class ProcB {
    @Process("same")
    async run(): Promise<void> {}
  }

  const dupMod = defineModule({ name: "DupMod", providers: [ProcA, ProcB] });
  const dupApp = createApp(
    defineModule({
      name: "DupRoot",
      imports: [dupMod, QueueModule.forRoot({ modules: [dupMod] })],
    }),
  );
  await dupApp.init();
  const dupErr = await dupApp.start().catch((e: unknown) => e);
  expect((dupErr as Error)?.cause).toBeInstanceOf(DuplicateProcessorError);

  // 2. 带 @Processor 但没有任何 @Process 方法
  @Injectable()
  @Processor("empty-proc")
  class EmptyProc {}

  const emptyMod = defineModule({ name: "EmptyMod", providers: [EmptyProc] });
  const emptyApp = createApp(
    defineModule({
      name: "EmptyRoot",
      imports: [emptyMod, QueueModule.forRoot({ modules: [emptyMod] })],
    }),
  );
  await emptyApp.init();
  const emptyErr = await emptyApp.start().catch((e: unknown) => e);
  expect((emptyErr as Error)?.cause).toBeInstanceOf(QueueDefinitionError);

  // 3. 显式传入未加 @Processor 的类
  @Injectable()
  class PlainService {}
  const plainMod = defineModule({ name: "PlainMod", providers: [PlainService] });
  const plainApp = createApp(
    defineModule({
      name: "PlainRoot",
      imports: [plainMod, QueueModule.forRoot({ processors: [PlainService] })],
    }),
  );
  await plainApp.init();
  const plainErr = await plainApp.start().catch((e: unknown) => e);
  expect((plainErr as Error)?.cause).toBeInstanceOf(QueueDefinitionError);

  // 4. 启动中途驱动 consume() 失败时自动回滚已启动订阅并恢复 idle
  let closedFirst = false;
  let calls = 0;
  const flakyDriver: QueueDriver = {
    name: "flaky",
    capabilities: {
      delay: false,
      priority: false,
      deduplication: false,
      jobLookup: false,
      deadLetter: false,
      stats: false,
    },
    async enqueue(job) {
      return { id: job.id };
    },
    async consume() {
      calls += 1;
      if (calls === 1) {
        return {
          async close() {
            closedFirst = true;
          },
        };
      }
      throw new Error("broker consume failed");
    },
  };

  const rollbackMgr = createQueueManager({ driver: flakyDriver });
  rollbackMgr.registerWorker("q1", async () => {});
  rollbackMgr.registerWorker("q2", async () => {});
  await expect(rollbackMgr.start()).rejects.toThrow(QueueDriverError);
  expect(closedFirst).toBe(true);
  expect(rollbackMgr.state).toBe("idle");
  await rollbackMgr.stop();

  // 5. 优雅停机排空：等待协作任务收到 AbortSignal 后退出，并对不协作的卡死任务按 timeout 上界返回
  const clock = new FakeQueueClock();
  const drainMgr = createQueueManager({ clock, shutdown: { timeout: 100, abortRunning: true } });
  let startedJob = false;
  let abortedOnStop = false;
  drainMgr.registerWorker("hang", async (job) => {
    startedJob = true;
    await new Promise<void>(() => {
      job.signal.addEventListener("abort", () => {
        abortedOnStop = true;
      });
    });
  });
  await drainMgr.start();
  await drainMgr.queue("hang").enqueue("forever", {});
  await flushMicrotasks();
  expect(startedJob).toBe(true);

  const stopPromise = drainMgr.stop({ timeout: 100, abortRunning: true });
  expect(abortedOnStop).toBe(true);
  await clock.advance(100);
  await stopPromise;
  expect(drainMgr.state).toBe("stopped");
});

test("QueueManager works end-to-end with BullMQ nativeRetry and RabbitMQ non-delay cooperative backoff", async () => {
  // 1. BullMQ nativeRetry 端到端协作
  const clock = new FakeQueueClock();
  const bullFake = createFakeBullMQModule(clock);
  const bullDriver = new BullMQQueueDriver({ bullmq: bullFake.module });
  const bullMgr = createQueueManager({ driver: bullDriver, closeDriver: true, clock });

  const bullAttempts: number[] = [];
  bullMgr.registerWorker(
    "bull-q",
    async (job) => {
      bullAttempts.push(job.attempt);
      if (job.attempt === 1) throw new Error("first-fail");
    },
    { maxAttempts: 3, backoff: { type: "fixed", delay: 40 } },
  );

  await bullMgr.start();
  await bullMgr.queue("bull-q").enqueue("work", { x: 1 });
  await flushMicrotasks();
  expect(bullAttempts).toEqual([1]);
  await clock.advance(50);
  expect(bullAttempts).toEqual([1, 2]);
  await bullMgr.stop();

  // 2. RabbitMQ delayStrategy: "none" 下托管重试的进程内协作退避
  const broker = createFakeAmqpBroker(clock);
  const rabbitDriver = new RabbitMQQueueDriver({
    connection: broker.connection,
    delayStrategy: "none",
    clock,
  });
  const rabbitMgr = createQueueManager({ driver: rabbitDriver, clock });

  const rabbitAttempts: number[] = [];
  rabbitMgr.registerWorker(
    "rabbit-q",
    async (job) => {
      rabbitAttempts.push(job.attempt);
      if (job.attempt === 1) throw new Error("transient-amqp");
    },
    { maxAttempts: 2, backoff: { type: "fixed", delay: 60 } },
  );

  await rabbitMgr.start();
  await rabbitMgr.queue("rabbit-q").enqueue("work", { ok: true });
  await flushMicrotasks();
  expect(rabbitAttempts).toEqual([1]);
  await clock.advance(60);
  expect(rabbitAttempts).toEqual([1, 2]);
  await rabbitMgr.stop();
});

test("validates QueueModuleOptions and registerWorker errors cleanly", () => {
  expect(() => createQueueManager(null as never)).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ driver: {} as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ ownsDriver: "yes" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ closeDriver: "yes" as never })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ interceptors: "bad" as never })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ interceptors: [null as never] })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ interceptors: [{ onEnqueue: "bad" as never }] })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ interceptors: [{ wrapExecution: "bad" as never }] })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ autoStart: "yes" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ serializer: {} as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ mode: "consumer" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ defaults: null as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ defaults: { maxAttempts: 0 } })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ processors: "bad" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ processors: [123 as never] })).toThrow(QueueConfigurationError);
  expect(() =>
    createQueueManager({ processors: [{ provider: "p", module: 123 as never }] }),
  ).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ modules: "bad" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ modules: [123 as never] })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ imports: "bad" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ imports: [123 as never] })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ observers: "bad" as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ observers: [{} as never] })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ shutdown: null as never })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ shutdown: { timeout: 0 } })).toThrow(QueueConfigurationError);
  expect(() => createQueueManager({ shutdown: { abortRunning: "no" as never } })).toThrow(
    QueueConfigurationError,
  );
  expect(() => createQueueManager({ clock: {} as never })).toThrow(QueueConfigurationError);

  const mgr = createQueueManager();
  expect(mgr.driver.name).toBe("memory");
  expect(mgr.queue("q").capabilities).toBe(mgr.capabilities);
  expect(() => mgr.registerWorker("q", "not-fn" as never)).toThrow(QueueDefinitionError);
  expect(() =>
    mgr.registerWorker("q", async () => {}, { module: defineModule({ name: "Outside" }) }),
  ).toThrow(QueueDefinitionError);
  mgr.registerWorker("q", async () => {}, { jobName: "dup" });
  expect(() => mgr.registerWorker("q", async () => {}, { jobName: "dup" })).toThrow(
    DuplicateProcessorError,
  );
});

test("covers discovery edge cases: ambiguous/uninferrable/unimported modules, factory/null processors, and token names", async () => {
  // 1. modules 包含未导入应用图的模块
  const orphanMod = defineModule({ name: "OrphanMod" });
  const app1 = createApp(
    defineModule({ name: "R1", imports: [QueueModule.forRoot({ modules: [orphanMod] })] }),
  );
  await app1.init();
  expect(((await app1.start().catch((e: unknown) => e)) as Error).cause).toBeInstanceOf(
    QueueDefinitionError,
  );

  // 2. processors 无法推断模块（Symbol token 非 class provider 且未指定 module）
  const SYM_TOKEN = createToken<object>("SYM_PROC");
  const app2 = createApp(
    defineModule({ name: "R2", imports: [QueueModule.forRoot({ processors: [SYM_TOKEN] })] }),
  );
  await app2.init();
  expect(((await app2.start().catch((e: unknown) => e)) as Error).cause).toBeInstanceOf(
    QueueDefinitionError,
  );

  // 3. processors 在多个模块重复声明 -> 模块推断歧义
  @Injectable()
  @Processor("ambig")
  class SharedProc {
    @Process("go")
    async go(): Promise<void> {}
  }
  const mA = defineModule({ name: "ModA", providers: [SharedProc] });
  const mB = defineModule({ name: "ModB", providers: [SharedProc] });
  const app3 = createApp(
    defineModule({
      name: "R3",
      imports: [mA, mB, QueueModule.forRoot({ processors: [SharedProc] })],
    }),
  );
  await app3.init();
  expect(((await app3.start().catch((e: unknown) => e)) as Error).cause).toBeInstanceOf(
    QueueDefinitionError,
  );

  // 4. processors 显式指定未在图中的 module
  const app4 = createApp(
    defineModule({
      name: "R4",
      imports: [
        QueueModule.forRoot({ processors: [{ provider: "str-token", module: orphanMod }] }),
      ],
    }),
  );
  await app4.init();
  expect(((await app4.start().catch((e: unknown) => e)) as Error).cause).toBeInstanceOf(
    QueueDefinitionError,
  );

  // 5. useFactory 解析出 null 或抛错
  const NULL_PROC = createToken<object>("NULL_PROC");
  const ERR_PROC = createToken<object>("ERR_PROC");
  const factoryMod = defineModule({
    name: "FactoryMod",
    providers: [
      { provide: NULL_PROC, useFactory: () => null as unknown as object },
      {
        provide: ERR_PROC,
        useFactory: () => {
          throw new Error("boom");
        },
        eager: false,
      },
    ],
  });
  const app5 = createApp(
    defineModule({
      name: "R5",
      imports: [
        factoryMod,
        QueueModule.forRoot({ processors: [{ provider: NULL_PROC, module: factoryMod }] }),
      ],
    }),
  );
  await app5.init();
  expect(((await app5.start().catch((e: unknown) => e)) as Error).cause).toBeInstanceOf(
    QueueDefinitionError,
  );

  const app6 = createApp(
    defineModule({
      name: "R6",
      imports: [
        factoryMod,
        QueueModule.forRoot({ processors: [{ provider: ERR_PROC, module: factoryMod }] }),
      ],
    }),
  );
  await app6.init();
  expect(((await app6.start().catch((e: unknown) => e)) as Error).cause).toBeInstanceOf(
    QueueDefinitionError,
  );

  // 6. modules 中通过 useClass / useValue 注册处理器
  const CLS_PROC = createToken<object>("CLS_PROC");
  const VAL_PROC = createToken<object>("VAL_PROC");
  @Injectable()
  @Processor("q-cls")
  class ClsProc {
    @Process("a")
    async a(): Promise<void> {}
  }
  @Processor("q-val")
  class ValProc {
    @Process("b")
    async b(): Promise<void> {}
  }
  const mixedMod = defineModule({
    name: "MixedMod",
    providers: [
      { provide: CLS_PROC, useClass: ClsProc },
      { provide: VAL_PROC, useValue: new ValProc() },
    ],
  });
  const app7 = createApp(
    defineModule({ name: "R7", imports: [mixedMod, QueueModule.forRoot({ modules: [mixedMod] })] }),
  );
  await app7.init();
  await app7.start();
  expect(app7.get(QueueManager).listQueues()).toEqual(["q-cls", "q-val"]);
  await app7.close();
});

test("covers queue facade validation, sequential batch fallback, driver error wrapping, bad payload DLQ, and scope dispose isolation", async () => {
  const silentLogger: Logger = {
    level: "error",
    child() {
      return silentLogger;
    },
    debug() {},
    info() {},
    warn() {},
    error() {},
  };

  // 1. 入队与查询参数校验
  const mgr = createQueueManager({ logger: silentLogger });
  const q = mgr.queue<unknown>("valid");
  await expect(q.enqueue("a", {}, null as never)).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { jobId: "" })).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { delay: -1 })).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { priority: -1 })).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { maxAttempts: 0 })).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { timeout: 0 })).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { deduplicationTtl: 0 })).rejects.toThrow(QueueDefinitionError);
  await expect(q.enqueue("a", {}, { headers: "bad" as never })).rejects.toThrow(
    QueueDefinitionError,
  );
  await expect(q.enqueue("a", {}, { headers: { k: 123 as never } })).rejects.toThrow(
    QueueDefinitionError,
  );
  await expect(q.enqueue("a", {}, { driverOptions: [] as never })).rejects.toThrow(
    QueueDefinitionError,
  );
  await expect(q.enqueueBatch("bad" as never)).rejects.toThrow(QueueDefinitionError);
  expect(await q.enqueueBatch([])).toEqual([]);
  await expect(q.listDeadLetters(null as never)).rejects.toThrow(QueueDefinitionError);
  await expect(q.listDeadLetters({ limit: 0 })).rejects.toThrow(QueueDefinitionError);
  await expect(q.listDeadLetters({ offset: -1 })).rejects.toThrow(QueueDefinitionError);
  expect(() => mgr.stop(null as never)).toThrow(QueueConfigurationError);
  expect(() => mgr.stop({ timeout: 0 })).toThrow(QueueConfigurationError);
  expect(() => mgr.stop({ abortRunning: "bad" as never })).toThrow(QueueConfigurationError);

  // standalone scope.resolve 抛出 QueueConfigurationError；非 Error 抛出也能正确进入 DLQ
  let scopeResolveErr: unknown;
  mgr.registerWorker("valid", async (job) => {
    try {
      await job.scope.resolve(createToken<string>("MISSING"));
    } catch (e) {
      scopeResolveErr = e;
    }
    throw "raw-string-failure";
  });
  await mgr.start();
  const enq = await q.enqueue(
    "t1",
    { ok: true },
    { headers: { a: "1" }, driverOptions: { extra: true } },
  );
  await flushMicrotasks();
  expect(scopeResolveErr).toBeInstanceOf(QueueConfigurationError);
  expect(await q.replayDeadLetter(enq.id)).toBe(true);
  await flushMicrotasks();
  await mgr.stop();
  await expect(mgr.onApplicationBootstrap()).rejects.toThrow(QueueStoppedError);
  await expect(mgr.onApplicationReady()).rejects.toThrow(QueueStoppedError);

  // 2. 驱动无 enqueueBatch 时自动回退逐条入队 + 所有驱动方法异常统一包装为 QueueDriverError + 损坏 payload 进 DLQ
  let deliveredCallback:
    ((d: Parameters<Parameters<QueueDriver["consume"]>[1]>[0]) => Promise<void>) | undefined;
  let nackCalled = false;
  let failOps = false;

  const customDriver: QueueDriver = {
    name: "custom-minimal",
    capabilities: {
      delay: true,
      priority: true,
      deduplication: true,
      jobLookup: true,
      deadLetter: true,
      stats: true,
    },
    async enqueue(job) {
      if (failOps) throw new Error("enqueue err");
      return { id: job.id };
    },
    async consume(_queue, handler) {
      deliveredCallback = handler;
      return { async close() {} };
    },
    async getJob() {
      throw new Error("getJob err");
    },
    async removeJob() {
      throw new Error("removeJob err");
    },
    async getStats() {
      throw new Error("getStats err");
    },
    async listDeadLetters() {
      throw new Error("dlq list err");
    },
    async replayDeadLetter() {
      throw new Error("dlq replay err");
    },
    async purgeDeadLetters() {
      throw new Error("dlq purge err");
    },
    async pause() {
      throw new Error("pause err");
    },
    async resume() {
      throw new Error("resume err");
    },
    async close() {
      throw new Error("close err");
    },
  };

  const asyncRejectBus = {
    emit() {
      return Promise.reject(new Error("async listener boom"));
    },
    on() {
      return () => {};
    },
    once() {
      return () => {};
    },
    off() {},
    clear() {},
  };

  const mgr2 = createQueueManager({
    driver: customDriver,
    closeDriver: true,
    logger: silentLogger,
    events: asyncRejectBus as unknown as EventBus,
  });
  mgr2.registerWorker("m", async () => {});
  await mgr2.start();

  const q2 = mgr2.queue("m");
  const batch = await q2.enqueueBatch([
    { name: "x", data: 1 },
    { name: "y", data: 2 },
  ]);
  expect(batch.length).toBe(2);

  // 模拟驱动投递无法反序列化的损坏 JSON -> 自动按不可恢复错误 nack 至 DLQ
  await deliveredCallback!({
    id: "corrupt-1",
    queue: "m",
    name: "x",
    payload: "{corrupt-json",
    headers: {},
    attempt: 1,
    maxAttempts: 3,
    createdAt: Date.now(),
    ack: async () => {},
    nack: async (opts) => {
      nackCalled = opts.deadLetter === true && opts.unrecoverable === true;
    },
  });
  expect(nackCalled).toBe(true);

  failOps = true;
  await expect(q2.enqueue("x", 1)).rejects.toThrow(QueueDriverError);
  await expect(q2.enqueueBatch([{ name: "x", data: 1 }])).rejects.toThrow(QueueDriverError);
  await expect(q2.getJob("1")).rejects.toThrow(QueueDriverError);
  await expect(q2.removeJob("1")).rejects.toThrow(QueueDriverError);
  await expect(q2.getStats()).rejects.toThrow(QueueDriverError);
  await expect(q2.listDeadLetters()).rejects.toThrow(QueueDriverError);
  await expect(q2.replayDeadLetter("1")).rejects.toThrow(QueueDriverError);
  await expect(q2.purgeDeadLetters()).rejects.toThrow(QueueDriverError);
  await expect(q2.pause()).rejects.toThrow(QueueDriverError);
  await expect(q2.resume()).rejects.toThrow(QueueDriverError);
  // driver.close() 抛错时也被优雅隔离，不影响 stop() 完成
  await mgr2.stop();
  await mgr2.dispose();
});

test("isolates scoped provider dispose() errors and supports functional registerWorker with Core module", async () => {
  @Injectable()
  class BadDisposable implements Disposable {
    dispose(): void {
      throw new Error("dispose blew up");
    }
  }

  const workMod = defineModule({
    name: "WorkMod",
    providers: [{ provide: BadDisposable, useClass: BadDisposable, scope: "scoped" }],
    exports: [BadDisposable],
  });

  const app = createApp(
    defineModule({
      name: "DispRoot",
      imports: [workMod, QueueModule.forRoot({ autoStart: false })],
    }),
  );
  await app.init();
  await app.start();

  const manager = app.get(QueueManager);
  let ran = false;
  manager.registerWorker(
    "fn-scoped",
    async (job) => {
      await job.scope.resolve(BadDisposable);
      expect(job.scope.kind).toBe("job");
      ran = true;
    },
    { module: workMod, concurrency: 2 },
  );
  await manager.start();
  await manager.queue("fn-scoped").enqueue("go", { ok: true });
  await waitForCondition(() => ran);

  await app.close();
});

test("closes owned driver at most once across stop/dispose/close/asyncDispose and honors ownsDriver precedence", async () => {
  const makeTrackedDriver = (): { driver: QueueDriver; closeCount: () => number } => {
    let closes = 0;
    const inner = new MemoryQueueDriver();
    const driver: QueueDriver = {
      name: "tracked-memory",
      capabilities: inner.capabilities,
      enqueue: (job) => inner.enqueue(job),
      enqueueBatch: (jobs) => inner.enqueueBatch(jobs),
      consume: (q, h, o) => inner.consume(q, h, o),
      async close() {
        closes += 1;
        await inner.close();
      },
    };
    return { driver, closeCount: () => closes };
  };

  // 1. Core app.close()（onApplicationShutdown -> onModuleDestroy）仅关闭一次驱动，且 ownsDriver 优先于 closeDriver
  const tracked1 = makeTrackedDriver();
  const app = createApp(
    defineModule({
      name: "SingleCloseRoot",
      imports: [
        QueueModule.forRoot({ driver: tracked1.driver, ownsDriver: true, closeDriver: false }),
      ],
    }),
  );
  await app.init();
  await app.start();
  await app.close();
  expect(tracked1.closeCount()).toBe(1);

  // 2. ownsDriver: false 覆盖 closeDriver: true -> 不关闭外部驱动
  const tracked2 = makeTrackedDriver();
  const mgrNoOwn = createQueueManager({
    driver: tracked2.driver,
    ownsDriver: false,
    closeDriver: true,
  });
  await mgrNoOwn.start();
  await mgrNoOwn.close();
  await mgrNoOwn.dispose();
  expect(tracked2.closeCount()).toBe(0);
  await tracked2.driver.close?.();

  // 3. close(options) 与 await using（Symbol.asyncDispose）幂等且仅关闭一次驱动
  const tracked3 = makeTrackedDriver();
  {
    await using mgr = createQueueManager({ driver: tracked3.driver, ownsDriver: true });
    await mgr.start();
    await mgr.close({ timeout: 200, abortRunning: true });
  }
  expect(tracked3.closeCount()).toBe(1);

  // 4. 直接 await using 自动释放（未显式调用 close/stop），同时验证 standalone scope 的 Symbol.asyncDispose
  const tracked4 = makeTrackedDriver();
  let scopeAsyncDisposed = false;
  {
    await using mgr = createQueueManager({ driver: tracked4.driver, ownsDriver: true });
    mgr.registerWorker("u", async (job) => {
      await job.scope[Symbol.asyncDispose]();
      scopeAsyncDisposed = true;
    });
    await mgr.start();
    await mgr.queue("u").enqueue("run", { ok: true });
    await waitForCondition(() => scopeAsyncDisposed);
  }
  expect(tracked4.closeCount()).toBe(1);
});

test("interceptors propagate trace headers & AsyncLocalStorage across workers and @Processor with strict error isolation", async () => {
  const als = new AsyncLocalStorage<{ traceId: string; requestId: string }>();
  const order: string[] = [];
  const captured: Array<{ source: string; trace?: string; req?: string; extra?: string }> = [];

  const traceInterceptor: QueueInterceptor = {
    onEnqueue(ctx) {
      const store = als.getStore();
      if (store) {
        ctx.headers.traceparent = `00-${store.traceId}-0123456789abcdef-01`;
        ctx.headers["x-request-id"] = store.requestId;
      }
      // 非字符串值会被安全过滤
      (ctx.headers as Record<string, unknown>)["x-bad"] = 12345;
    },
    wrapExecution(job, next) {
      order.push(`trace:before:${job.name}`);
      const tp = job.headers.traceparent ?? "";
      const traceId = tp.split("-")[1] ?? "none";
      const requestId = job.headers["x-request-id"] ?? "none";
      return als.run({ traceId, requestId }, async () => {
        try {
          return await next();
        } finally {
          order.push(`trace:after:${job.name}`);
        }
      });
    },
  };

  const innerInterceptor: QueueInterceptor = {
    onEnqueue(ctx) {
      ctx.headers["x-layer"] = "inner";
    },
    async wrapExecution(job, next) {
      order.push(`inner:before:${job.name}`);
      const first = next();
      expect(next()).toBe(first);
      const res = await first;
      order.push(`inner:after:${job.name}`);
      return res;
    },
  };

  @Injectable()
  class ScopedTraceReader {
    readonly seenTrace = als.getStore()?.traceId ?? "missing";
  }

  @Injectable()
  @Processor("traced-proc")
  class TracedProcessor {
    @Process("hello")
    async hello(job: JobContext<{ msg: string }>): Promise<void> {
      const reader = await job.scope.resolve(ScopedTraceReader);
      expect(job.headers["x-bad"]).toBeUndefined();
      captured.push({
        source: "processor",
        trace: `${als.getStore()?.traceId}:${reader.seenTrace}`,
        req: als.getStore()?.requestId,
        extra: job.headers["x-layer"],
      });
    }
  }

  const mod = defineModule({
    name: "TraceMod",
    providers: [
      { provide: ScopedTraceReader, useClass: ScopedTraceReader, scope: "scoped" },
      TracedProcessor,
    ],
  });

  const app = createApp(
    defineModule({
      name: "TraceRoot",
      imports: [
        mod,
        QueueModule.forRoot({ modules: [mod], interceptors: [traceInterceptor, innerInterceptor] }),
      ],
    }),
  );
  await app.init();
  await app.start();

  const manager = app.get(QueueManager);
  manager.registerWorker("traced-fn", async (job) => {
    expect(job.headers["x-bad"]).toBeUndefined();
    captured.push({
      source: "worker",
      trace: als.getStore()?.traceId,
      req: als.getStore()?.requestId,
      extra: job.headers["x-layer"],
    });
  });

  await als.run({ traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", requestId: "req-42" }, async () => {
    await manager.queue("traced-proc").enqueue("hello", { msg: "hi" });
    await manager.queue("traced-fn").enqueue("fn-job", { ok: true });
  });

  await waitForCondition(() => captured.length === 2 && order.length === 8);
  expect(captured).toContainEqual({
    source: "processor",
    trace: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    req: "req-42",
    extra: "inner",
  });
  expect(captured).toContainEqual({
    source: "worker",
    trace: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    req: "req-42",
    extra: "inner",
  });
  expect(order.filter((e) => e.endsWith(":hello"))).toEqual([
    "trace:before:hello",
    "inner:before:hello",
    "inner:after:hello",
    "trace:after:hello",
  ]);
  expect(order.filter((e) => e.endsWith(":fn-job"))).toEqual([
    "trace:before:fn-job",
    "inner:before:fn-job",
    "inner:after:fn-job",
    "trace:after:fn-job",
  ]);
  await app.close();

  // 异常隔离：onEnqueue 抛错、wrapExecution 在 next() 前/后抛错、吞错/二次抛错均不得破坏处理器真实语义
  const events: string[] = [];
  const brokenBefore: QueueInterceptor = {
    onEnqueue() {
      throw new Error("onEnqueue boom");
    },
    wrapExecution() {
      throw new Error("before-next boom");
    },
  };
  const brokenAfterAndSwallow: QueueInterceptor = {
    async wrapExecution<T>(job: JobContext<unknown>, next: () => Promise<T>): Promise<T> {
      if (job.name === "swallow") {
        try {
          return await next();
        } catch {
          // 故意吞掉处理器异常 -> 运行时必须还原业务错误
          return undefined as T;
        }
      }
      if (job.name === "post-throw-on-fail") {
        try {
          return await next();
        } finally {
          // oxlint-disable-next-line no-unsafe-finally -- intentionally tests interceptor finally throw isolation
          throw new Error("cleanup boom");
        }
      }
      const res = await next();
      if (job.name === "post-throw-on-ok") {
        throw new Error("post-ok boom");
      }
      return res;
    },
  };

  const clock = new FakeQueueClock();
  const errorEvents: string[] = [];
  const captureLogger: Logger = {
    level: "error",
    child() {
      return captureLogger;
    },
    debug() {},
    info() {},
    warn() {},
    error(_msg, _err, ctx) {
      if (typeof ctx?.event === "string") errorEvents.push(ctx.event);
    },
  };
  const isoMgr = createQueueManager({
    clock,
    logger: captureLogger,
    interceptors: [brokenBefore, brokenAfterAndSwallow],
  });
  isoMgr.registerWorker(
    "iso",
    async (job) => {
      events.push(`ran:${job.name}`);
      if (job.name === "swallow") {
        throw new UnrecoverableJobError("must-not-swallow");
      }
      if (job.name === "post-throw-on-fail") {
        throw new UnrecoverableJobError("original-fatal");
      }
    },
    { maxAttempts: 3 },
  );

  await isoMgr.start();
  const isoQ = isoMgr.queue("iso");
  const okJob = await isoQ.enqueue("post-throw-on-ok", {});
  const swallowJob = await isoQ.enqueue("swallow", {});
  const failJob = await isoQ.enqueue("post-throw-on-fail", {});
  await flushMicrotasks();

  expect(events).toEqual(["ran:post-throw-on-ok", "ran:swallow", "ran:post-throw-on-fail"]);
  expect((await isoQ.getJob(okJob.id))?.status).toBe("completed");
  const dlq = await isoQ.listDeadLetters();
  expect(dlq.find((d) => d.id === swallowJob.id)?.reason).toBe("must-not-swallow");
  expect(dlq.find((d) => d.id === failJob.id)?.reason).toBe("original-fatal");
  expect(errorEvents).toContain("queue.interceptor.enqueueFailed");
  expect(errorEvents).toContain("queue.interceptor.executionFailed");
  await isoMgr.close();
});

test("lazy job.scope skips scope creation for function workers & singleton @Processor, creates for scoped/transient, and guards debug logging", async () => {
  let scopedConstructed = 0;
  let scopedDisposed = 0;
  let transientConstructed = 0;
  let transientDisposed = 0;
  let lazySingletonConstructed = 0;
  let singletonRan = 0;
  let lazySingletonRan = 0;

  @Injectable()
  @Processor("q-singleton")
  class SingletonProc {
    @Process("work")
    async work(): Promise<void> {
      singletonRan += 1;
    }
  }

  @Injectable()
  @Processor("q-lazy-singleton")
  class LazyAsyncSingletonProc {
    @Process("work")
    async work(): Promise<void> {
      lazySingletonRan += 1;
    }
  }

  @Injectable()
  @Processor("q-scoped")
  class ScopedProc implements Disposable {
    constructor() {
      scopedConstructed += 1;
    }
    @Process("work")
    async work(): Promise<void> {}
    dispose(): void {
      scopedDisposed += 1;
    }
  }

  @Injectable()
  @Processor("q-transient")
  class TransientProc implements Disposable {
    constructor() {
      transientConstructed += 1;
    }
    @Process("work")
    async work(): Promise<void> {}
    dispose(): void {
      transientDisposed += 1;
    }
  }

  const procMod = defineModule({
    name: "LazyScopeMod",
    providers: [
      SingletonProc,
      {
        provide: LazyAsyncSingletonProc,
        useFactory: async () => {
          lazySingletonConstructed += 1;
          return new LazyAsyncSingletonProc();
        },
        eager: false,
      },
      { provide: ScopedProc, useClass: ScopedProc, scope: "scoped" },
      { provide: TransientProc, useClass: TransientProc, scope: "transient" },
    ],
  });

  // 记录 debug() 是否在 info 级别被调用
  let debugCalls = 0;
  const infoOnlyLogger: Logger = {
    level: "info",
    child() {
      return infoOnlyLogger;
    },
    debug() {
      debugCalls += 1;
    },
    info() {},
    warn() {},
    error() {},
  };

  const app = createApp(
    defineModule({
      name: "LazyScopeRoot",
      imports: [
        procMod,
        QueueModule.forRoot({
          processors: [
            { provider: SingletonProc, module: procMod },
            { provider: LazyAsyncSingletonProc, module: procMod },
            { provider: ScopedProc, module: procMod },
            { provider: TransientProc, module: procMod },
          ],
          logger: infoOnlyLogger,
          autoStart: false,
        }),
      ],
    }),
  );
  await app.init();

  // 监测 procMod.createScope("job") 调用次数
  const modulesRegistry = app.get<ModuleRegistry>(MODULES);
  const procRef = modulesRegistry.module(procMod);
  let createScopeCalls = 0;
  const origCreateScope = procRef.createScope.bind(procRef);
  procRef.createScope = ((kind) => {
    createScopeCalls += 1;
    return origCreateScope(kind);
  }) as typeof procRef.createScope;

  const manager = app.get(QueueManager);
  let fnNoScopeRan = 0;
  let fnWithScopeSame = false;
  manager.registerWorker(
    "q-fn-no-scope",
    async () => {
      fnNoScopeRan += 1;
    },
    { module: procMod },
  );
  manager.registerWorker(
    "q-fn-with-scope",
    async (job) => {
      const firstScope = job.scope;
      fnWithScopeSame = firstScope === job.scope;
    },
    { module: procMod },
  );

  await app.start();
  await manager.start();

  // 1. 函数式 Worker（不访问 job.scope）与 Singleton @Processor -> createScopeCalls === 0
  await manager.queue("q-fn-no-scope").enqueue("a", {});
  await manager.queue("q-singleton").enqueue("work", {});
  await manager.queue("q-singleton").enqueue("work", {});
  await waitForCondition(() => fnNoScopeRan === 1 && singletonRan === 2);
  expect(createScopeCalls).toBe(0);

  // 2. 主动访问两次 job.scope 的函数式 Worker -> 仅创建 1 次且返回同一实例
  await manager.queue("q-fn-with-scope").enqueue("b", {});
  await waitForCondition(() => fnWithScopeSame);
  expect(createScopeCalls).toBe(1);

  // 3. 异步惰性 Singleton @Processor -> 首次解析后缓存，后续执行不再创建作用域
  await manager.queue("q-lazy-singleton").enqueue("work", {});
  await waitForCondition(() => lazySingletonRan === 1);
  const afterFirstLazy = createScopeCalls;
  await manager.queue("q-lazy-singleton").enqueue("work", {});
  await waitForCondition(() => lazySingletonRan === 2);
  expect(lazySingletonConstructed).toBe(1);
  expect(createScopeCalls).toBe(afterFirstLazy);

  // 4. Scoped 与 Transient @Processor -> 每次任务均创建独立实例并在结束后 dispose
  await manager.queue("q-scoped").enqueue("work", {});
  await manager.queue("q-scoped").enqueue("work", {});
  await manager.queue("q-transient").enqueue("work", {});
  await manager.queue("q-transient").enqueue("work", {});
  await waitForCondition(() => scopedDisposed === 2 && transientDisposed === 2);
  expect(scopedConstructed).toBe(2);
  expect(transientConstructed).toBe(2);

  // 5. info 级别下高频 debug 日志完全跳过
  expect(debugCalls).toBe(0);

  // 6. 共享冻结空常量零分配验证
  expect(normalizeEnqueueOptions(undefined)).toBe(normalizeEnqueueOptions(undefined));
  expect(normalizeHeaders(undefined)).toBe(normalizeHeaders({}));

  await app.close();
});

test("QueueModule.forRootAsync accepts optional() dependency and QueueManager supplies default logger to driver", async () => {
  let injectedLogger: Logger | undefined;
  const driver: QueueDriver & Record<symbol, unknown> = Object.assign(new MemoryQueueDriver(), {
    [Symbol.for("sunx:queue:setDefaultLogger")](logger: Logger) {
      injectedLogger = logger;
    },
  });
  const OPT_QUEUE_CFG = createToken<{ prefix: string }>("test:opt-queue-cfg");
  const mod = QueueModule.forRootAsync({
    inject: [{ token: OPT_QUEUE_CFG, optional: true }] as const,
    useFactory: () => ({ driver }),
  });
  const app = createApp({ name: "QueueOptDep", imports: [mod] });
  await app.init();
  expect(app.get(QueueManager)).toBeDefined();
  expect(injectedLogger).toBeDefined();
  await app.close();
});

test("MemoryQueueDriver worker execution detaches from producer AsyncLocalStorage (prevents tx/auth ALS leak)", async () => {
  const producerAls = new AsyncLocalStorage<{ readonly txId: string }>();
  const observedInWorker: Array<{ readonly txId: string } | undefined> = [];

  const manager = createQueueManager({ driver: new MemoryQueueDriver() });
  manager.registerWorker<{ readonly orderId: string }>("isolated-q", async () => {
    observedInWorker.push(producerAls.getStore());
  });
  await manager.start();

  try {
    // 1. Producer enqueues inside active AsyncLocalStorage (e.g. Drizzle @Transactional or HTTP request)
    await producerAls.run({ txId: "tx-finished-1" }, async () => {
      await manager.queue<{ readonly orderId: string }>("isolated-q").enqueue("notify", {
        orderId: "ord-1",
      });
    });

    await waitForCondition(() => observedInWorker.length === 1);
    expect(observedInWorker[0]).toBeUndefined();
  } finally {
    await manager.stop();
  }
});
