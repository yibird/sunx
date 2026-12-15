import { afterEach, expect, test } from "bun:test";
import {
  createApp,
  createEventBus,
  createToken,
  defineModule,
  LifecycleError,
  Module,
  type Application,
} from "@sunxjs/core";
import {
  createScheduler,
  Cron,
  Interval,
  Once,
  SCHEDULE_EVENTS,
  ScheduleConfigurationError,
  ScheduleDefinitionError,
  ScheduleFinishedError,
  ScheduleLimitError,
  ScheduleModule,
  Scheduler,
  type ScheduleTaskContext,
} from "../index.ts";
import { DuplicateScheduleError, ScheduleStoppedError } from "../src/errors.ts";
import { captureLogger } from "./support.ts";

const apps: Application[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) {
    try {
      await app.stop();
    } catch {
      /* already stopped/failed */
    }
    try {
      await app.close();
    } catch {
      /* already closed */
    }
  }
});

async function startFailure(app: Application): Promise<{ error: unknown; cause: unknown }> {
  try {
    await app.start();
  } catch (error) {
    return { error, cause: (error as { cause?: unknown }).cause };
  }
  throw new Error("Expected application start to fail.");
}

class ReportService {
  static readonly inject = [] as const;
  readonly calls: ScheduleTaskContext[] = [];

  @Cron("0 3 * * *", {
    id: "reports.daily",
    timezone: "UTC",
    description: "daily report",
  })
  async daily(context: ScheduleTaskContext): Promise<void> {
    this.calls.push(context);
  }

  @Interval(60_000, { id: "reports.probe" })
  probe(): void {}

  @Once(60_000)
  defaultOnce(): void {}
}

function reportApp(): Application {
  const report = new ReportService();
  const reportModule = defineModule({
    name: "Report",
    providers: [{ provide: ReportService, useValue: report }],
    exports: [ReportService],
  });
  const scheduleModule = ScheduleModule.forRoot({
    timezone: "UTC",
    schedules: [{ provider: ReportService, module: reportModule }],
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [reportModule, scheduleModule],
    }),
  );
  apps.push(app);
  return app;
}

test("discovers decorated providers, triggers them manually and stops with the app", async () => {
  const app = reportApp();
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  expect(scheduler.state).toBe("running");
  expect(scheduler.list().map((entry) => entry.definition.id)).toEqual([
    "ReportService.defaultOnce",
    "reports.daily",
    "reports.probe",
  ]);

  const daily = scheduler.get("reports.daily")!;
  expect(daily.status).toBe("scheduled");
  expect(daily.definition.source).toEqual({
    type: "decorator",
    module: "Report",
    provider: "ReportService",
    method: "daily",
  });
  expect(daily.definition.description).toBe("daily report");
  expect(daily.definition.kind).toBe("cron");
  if (daily.definition.kind !== "cron") throw new Error("expected cron definition");
  expect(daily.definition.timezone).toBe("UTC");
  expect(daily.stats.nextRunAt).toBeNumber();

  const report = app.get(ReportService);
  const result = await scheduler.trigger("reports.daily");
  expect(result.status).toBe("succeeded");
  expect(report.calls).toHaveLength(1);
  expect(report.calls[0]!.id).toBe("reports.daily");
  expect(report.calls[0]!.source).toMatchObject({ type: "decorator", method: "daily" });
  expect(scheduler.get("reports.daily")?.stats.succeeded).toBe(1);

  await app.stop();
  expect(scheduler.state).toBe("stopped");
  await expect(scheduler.trigger("reports.daily")).rejects.toBeInstanceOf(ScheduleStoppedError);
  await app.close();
});

test("autoStart: false prepares and validates entries but waits for explicit start", async () => {
  const report = new ReportService();
  const reportModule = defineModule({
    name: "Report",
    providers: [{ provide: ReportService, useValue: report }],
  });
  const scheduleModule = ScheduleModule.forRoot({
    autoStart: false,
    schedules: [{ provider: ReportService, module: reportModule }],
  });
  const app = createApp(defineModule({ name: "Root", imports: [reportModule, scheduleModule] }));
  apps.push(app);

  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.state).toBe("idle");
  expect(scheduler.get("reports.daily")?.status).toBe("registered");
  expect((await scheduler.trigger("reports.daily")).status).toBe("succeeded");

  await scheduler.start();
  expect(scheduler.state).toBe("running");
  expect(scheduler.get("reports.daily")?.status).toBe("scheduled");
});

test("startup fails for invalid schedules, empty providers, scoped providers and missing modules", async () => {
  class Empty {}
  const emptyModule = defineModule({
    name: "Empty",
    providers: [{ provide: Empty, useValue: new Empty() }],
  });
  const emptyApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        emptyModule,
        ScheduleModule.forRoot({ schedules: [{ provider: Empty, module: emptyModule }] }),
      ],
    }),
  );
  apps.push(emptyApp);
  await emptyApp.init();
  const emptyFailure = await startFailure(emptyApp);
  expect(emptyFailure.error).toBeInstanceOf(LifecycleError);
  expect(emptyFailure.cause).toBeInstanceOf(ScheduleDefinitionError);

  class BadCron {
    @Cron("not a cron")
    run(): void {}
  }
  const badModule = defineModule({
    name: "Bad",
    providers: [{ provide: BadCron, useValue: new BadCron() }],
  });
  const badApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        badModule,
        ScheduleModule.forRoot({ schedules: [{ provider: BadCron, module: badModule }] }),
      ],
    }),
  );
  apps.push(badApp);
  await badApp.init();
  const badFailure = await startFailure(badApp);
  expect(badFailure.error).toBeInstanceOf(LifecycleError);
  expect(badFailure.cause).toBeInstanceOf(ScheduleDefinitionError);

  class Duplicate {
    @Cron("0 3 * * *", { id: "same" })
    first(): void {}

    @Interval(10_000, { id: "same" })
    second(): void {}
  }
  const duplicateModule = defineModule({
    name: "Duplicate",
    providers: [{ provide: Duplicate, useValue: new Duplicate() }],
  });
  const duplicateApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        duplicateModule,
        ScheduleModule.forRoot({ schedules: [{ provider: Duplicate, module: duplicateModule }] }),
      ],
    }),
  );
  apps.push(duplicateApp);
  await duplicateApp.init();
  const duplicateFailure = await startFailure(duplicateApp);
  expect(duplicateFailure.error).toBeInstanceOf(LifecycleError);
  expect(duplicateFailure.cause).toBeInstanceOf(DuplicateScheduleError);

  const orphanModule = defineModule({ name: "Orphan" });
  const orphanApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        ScheduleModule.forRoot({ schedules: [{ provider: ReportService, module: orphanModule }] }),
      ],
    }),
  );
  apps.push(orphanApp);
  await orphanApp.init();
  const orphanFailure = await startFailure(orphanApp);
  expect(orphanFailure.error).toBeInstanceOf(LifecycleError);
  expect(orphanFailure.cause).toBeInstanceOf(ScheduleDefinitionError);

  class NonObjectProvider {}
  const nonObjectModule = defineModule({
    name: "NonObject",
    providers: [{ provide: NonObjectProvider, useFactory: () => 42 }],
  });
  const nonObjectApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        nonObjectModule,
        ScheduleModule.forRoot({
          schedules: [{ provider: NonObjectProvider, module: nonObjectModule }],
        }),
      ],
    }),
  );
  apps.push(nonObjectApp);
  await nonObjectApp.init();
  const nonObjectFailure = await startFailure(nonObjectApp);
  expect(nonObjectFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((nonObjectFailure.cause as Error).message).toContain("must resolve to an object");

  class ShadowedMethod {
    constructor() {
      (this as unknown as Record<string, unknown>).run = 42;
    }

    @Once(10_000)
    run(): void {}
  }
  const shadowed = new ShadowedMethod();
  const shadowedModule = defineModule({
    name: "Shadowed",
    providers: [{ provide: ShadowedMethod, useValue: shadowed }],
  });
  const shadowedApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        shadowedModule,
        ScheduleModule.forRoot({
          schedules: [{ provider: ShadowedMethod, module: shadowedModule }],
        }),
      ],
    }),
  );
  apps.push(shadowedApp);
  await shadowedApp.init();
  const shadowedFailure = await startFailure(shadowedApp);
  expect(shadowedFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((shadowedFailure.cause as Error).message).toContain("not callable");

  class TooManyTasks {
    @Once(10_000, { id: "limit.one" })
    first(): void {}

    @Once(10_000, { id: "limit.two" })
    second(): void {}
  }
  const tooMany = new TooManyTasks();
  const tooManyModule = defineModule({
    name: "TooMany",
    providers: [{ provide: TooManyTasks, useValue: tooMany }],
  });
  const tooManyApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        tooManyModule,
        ScheduleModule.forRoot({
          maxSchedules: 1,
          schedules: [{ provider: TooManyTasks, module: tooManyModule }],
        }),
      ],
    }),
  );
  apps.push(tooManyApp);
  await tooManyApp.init();
  const tooManyFailure = await startFailure(tooManyApp);
  expect(tooManyFailure.cause).toBeInstanceOf(ScheduleLimitError);
});

test("scoped providers are rejected with an actionable definition error", async () => {
  class ScopedTask {
    @Once(10_000)
    run(): void {}
  }
  const scopedModule = defineModule({
    name: "Scoped",
    providers: [{ provide: ScopedTask, useClass: ScopedTask, scope: "scoped", inject: [] }],
  });
  const scheduleModule = ScheduleModule.forRoot({
    schedules: [{ provider: ScopedTask, module: scopedModule }],
  });
  const app = createApp(defineModule({ name: "Root", imports: [scopedModule, scheduleModule] }));
  apps.push(app);
  await app.init();
  const scopedFailure = await startFailure(app);
  expect(scopedFailure.error).toBeInstanceOf(LifecycleError);
  expect(scopedFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
});

test("exports events, onError and handler failures stay isolated from the application", async () => {
  const events: string[] = [];
  const errors: unknown[] = [];
  class Failing {
    @Once(10_000, { id: "failing.once" })
    run(): never {
      throw new Error("handler failed");
    }
  }
  const failingModule = defineModule({
    name: "Failing",
    providers: [{ provide: Failing, useValue: new Failing() }],
  });
  const scheduleModule = ScheduleModule.forRoot({
    schedules: [{ provider: Failing, module: failingModule }],
    onError: (context) => {
      errors.push(context);
      throw new Error("hook failed");
    },
  });
  const app = createApp(defineModule({ name: "Root", imports: [failingModule, scheduleModule] }));
  apps.push(app);
  app.events.on("schedule.registered", () => {
    events.push("registered");
  });
  app.events.on("schedule.started", () => {
    throw new Error("listener failed");
  });
  app.events.on("schedule.failed", () => {
    events.push("failed");
  });
  app.events.on("scheduler.started", () => {
    events.push("scheduler.started");
  });

  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  const result = await scheduler.trigger("failing.once");
  expect(result.status).toBe("failed");
  expect(scheduler.get("failing.once")?.status).toBe("failed");
  await Promise.resolve();
  expect(errors).toHaveLength(1);
  expect(events).toEqual(["registered", "scheduler.started", "failed"]);
  await app.stop();
});

test("inherited decorated methods use the concrete provider token for the default id", async () => {
  class BaseTask {
    calls = 0;

    @Once(10_000)
    inherited(): void {
      this.calls++;
    }
  }
  class ChildTask extends BaseTask {}

  const child = new ChildTask();
  const module = defineModule({
    name: "Child",
    providers: [{ provide: ChildTask, useValue: child }],
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [module, ScheduleModule.forRoot({ schedules: [{ provider: ChildTask, module }] })],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.get("ChildTask.inherited")).toBeDefined();
  expect((await scheduler.trigger("ChildTask.inherited")).status).toBe("succeeded");
  expect(child.calls).toBe(1);
});

test("no schedules is valid and invalid module options fail eagerly", async () => {
  expect(() => ScheduleModule.forRoot({ timezone: "Bad/Zone" })).toThrow(
    ScheduleConfigurationError,
  );
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [ScheduleModule.forRoot()],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.list()).toEqual([]);
  expect(scheduler.state).toBe("running");
  await app.stop();
});

test("trigger failures do not reject and a finished once cannot run again", async () => {
  class OnceTask {
    @Once(10_000, { id: "once.task" })
    run(): void {}
  }
  const module = defineModule({
    name: "Once",
    providers: [{ provide: OnceTask, useValue: new OnceTask() }],
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [module, ScheduleModule.forRoot({ schedules: [{ provider: OnceTask, module }] })],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect((await scheduler.trigger("once.task")).status).toBe("succeeded");
  await expect(scheduler.trigger("once.task")).rejects.toBeInstanceOf(ScheduleFinishedError);
  await app.stop();
  expect(await app.close()).toBeUndefined();
});

test("bare schedules tokens infer the declaring module", async () => {
  const reportModule = defineModule({
    name: "Report",
    providers: [ReportService],
    exports: [ReportService],
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [
        reportModule,
        ScheduleModule.forRoot({ timezone: "UTC", schedules: [ReportService] }),
      ],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.list().map((entry) => entry.definition.id)).toContain("reports.daily");
  expect((await scheduler.trigger("reports.daily")).status).toBe("succeeded");
  expect(app.get(ReportService).calls).toHaveLength(1);
});

test("modules scans only the explicitly listed modules", async () => {
  class DiscoveredJobs {
    static readonly inject = [] as const;

    @Once(10_000, { id: "discovered.once" })
    run(): void {}
  }
  class UnlistedJobs {
    static readonly inject = [] as const;

    @Once(10_000, { id: "unlisted.once" })
    run(): void {}
  }
  const discoveredModule = defineModule({
    name: "Discovered",
    providers: [DiscoveredJobs],
  });
  const unlistedModule = defineModule({
    name: "Unlisted",
    providers: [UnlistedJobs],
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [
        discoveredModule,
        unlistedModule,
        ScheduleModule.forRoot({ modules: [discoveredModule] }),
      ],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.get("discovered.once")).toBeDefined();
  expect(scheduler.get("unlisted.once")).toBeUndefined();
});

test("schedule modules must be part of the application graph", async () => {
  const orphan = defineModule({
    name: "Orphan",
    providers: [ReportService],
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [ScheduleModule.forRoot({ modules: [orphan] })],
    }),
  );
  apps.push(app);
  await app.init();
  const failure = await startFailure(app);
  expect(failure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((failure.cause as Error).message).toContain("not part of the application graph");
});

test("ScheduleModule.forRootAsync reads options and modules from the container", async () => {
  const CONFIG = createToken<{ timezone: string }>("test:schedule-config");
  const configModule = defineModule({
    name: "ScheduleConfig",
    providers: [{ provide: CONFIG, useValue: { timezone: "UTC" } }],
    exports: [CONFIG],
  });
  const reportModule = defineModule({
    name: "Report",
    providers: [ReportService],
  });
  const scheduleModule = ScheduleModule.forRootAsync({
    imports: [configModule],
    inject: [CONFIG],
    useFactory: async (config: { timezone: string }) => ({
      timezone: config.timezone,
      modules: [reportModule],
    }),
  });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [reportModule, scheduleModule],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.get("reports.daily")?.definition).toMatchObject({ timezone: "UTC" });
  expect((await scheduler.trigger("reports.daily")).status).toBe("succeeded");
});

test("schedule module inference rejects value providers and ambiguous class declarations", async () => {
  const valueModule = defineModule({
    name: "Value",
    providers: [{ provide: ReportService, useValue: new ReportService() }],
  });
  const valueApp = createApp(
    defineModule({
      name: "Root",
      imports: [valueModule, ScheduleModule.forRoot({ schedules: [ReportService] })],
    }),
  );
  apps.push(valueApp);
  await valueApp.init();
  const valueFailure = await startFailure(valueApp);
  expect(valueFailure.error).toBeInstanceOf(LifecycleError);
  expect(valueFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((valueFailure.cause as Error).message).toContain("Cannot infer module");

  const first = defineModule({ name: "First", providers: [ReportService] });
  const second = defineModule({ name: "Second", providers: [ReportService] });
  const third = defineModule({ name: "Third", providers: [ReportService] });
  const ambiguousApp = createApp(
    defineModule({
      name: "Root",
      imports: [first, second, third, ScheduleModule.forRoot({ schedules: [ReportService] })],
    }),
  );
  apps.push(ambiguousApp);
  await ambiguousApp.init();
  const ambiguousFailure = await startFailure(ambiguousApp);
  expect(ambiguousFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((ambiguousFailure.cause as Error).message).toContain("Ambiguous module");
});

test("@Module classes work in modules, imports and schedules[i].module and format names cleanly", async () => {
  class ClassJob {
    static readonly inject = [] as const;
    calls = 0;

    @Once(10_000, { id: "class.job" })
    run(): void {
      this.calls++;
    }
  }
  class ExplicitClassJob {
    static readonly inject = [] as const;
    calls = 0;

    @Once(10_000, { id: "explicit.class.job" })
    run(): void {
      this.calls++;
    }
  }

  @Module({ providers: [ClassJob], exports: [ClassJob] })
  class DiscoveredClassModule {}

  @Module({ providers: [ExplicitClassJob], exports: [ExplicitClassJob] })
  class ExplicitClassModule {}

  const app = createApp(
    defineModule({
      name: "Root",
      imports: [
        ScheduleModule.forRoot({
          imports: [DiscoveredClassModule, ExplicitClassModule],
          modules: [DiscoveredClassModule],
          schedules: [{ provider: ExplicitClassJob, module: ExplicitClassModule }],
        }),
      ],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  expect(scheduler.get("class.job")?.definition.source).toMatchObject({
    type: "decorator",
    module: "DiscoveredClassModule",
  });
  expect(scheduler.get("explicit.class.job")?.definition.source).toMatchObject({
    type: "decorator",
    module: "ExplicitClassModule",
  });
  expect((await scheduler.trigger("class.job")).status).toBe("succeeded");
  expect((await scheduler.trigger("explicit.class.job")).status).toBe("succeeded");
  expect(app.module(DiscoveredClassModule).get(ClassJob).calls).toBe(1);
  expect(app.module(ExplicitClassModule).get(ExplicitClassJob).calls).toBe(1);

  // 未进入应用图的 @Module 类（具名与匿名）应给出清晰的模块名诊断
  @Module({ providers: [ClassJob] })
  class OrphanClassModule {}
  const orphanApp = createApp(
    defineModule({
      name: "Root",
      imports: [ScheduleModule.forRoot({ modules: [OrphanClassModule] })],
    }),
  );
  apps.push(orphanApp);
  await orphanApp.init();
  const orphanFailure = await startFailure(orphanApp);
  expect(orphanFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((orphanFailure.cause as Error).message).toContain("OrphanClassModule");

  // 两个 @Module 类同时声明同名 class Provider 时，歧义诊断包含两个类名
  @Module({ providers: [ClassJob] })
  class FirstClassMod {}
  @Module({ providers: [ClassJob] })
  class SecondClassMod {}
  const ambApp = createApp(
    defineModule({
      name: "Root",
      imports: [FirstClassMod, SecondClassMod, ScheduleModule.forRoot({ schedules: [ClassJob] })],
    }),
  );
  apps.push(ambApp);
  await ambApp.init();
  const ambFailure = await startFailure(ambApp);
  expect(ambFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((ambFailure.cause as Error).message).toContain("FirstClassMod, SecondClassMod");
});

test("multi-module discovery keeps private providers sharing the same token across modules", async () => {
  const SHARED_TOKEN = createToken<object>("test:shared-private-job");
  class JobA {
    static readonly inject = [] as const;
    @Once(10_000, { id: "shared.a" })
    run(): void {}
  }
  class JobB {
    static readonly inject = [] as const;
    @Once(10_000, { id: "shared.b" })
    run(): void {}
  }
  const modA = defineModule({
    name: "ModA",
    providers: [{ provide: SHARED_TOKEN, useClass: JobA }],
  });
  const modB = defineModule({
    name: "ModB",
    providers: [{ provide: SHARED_TOKEN, useClass: JobB }],
  });

  // 同时验证显式 schedules 指定 modA + modules 扫描 [modA, modB] 不会漏掉 modB，也不重复注册 modA
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [
        modA,
        modB,
        ScheduleModule.forRoot({
          schedules: [{ provider: SHARED_TOKEN, module: modA }],
          modules: [modA, modB],
        }),
      ],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  expect(scheduler.list().map((entry) => entry.definition.id)).toEqual(["shared.a", "shared.b"]);
  expect(scheduler.get("shared.a")?.definition.source).toMatchObject({
    type: "decorator",
    module: "ModA",
  });
  expect(scheduler.get("shared.b")?.definition.source).toMatchObject({
    type: "decorator",
    module: "ModB",
  });
});

test("rejects transient providers and supports lazy async singleton providers", async () => {
  class TransientTask {
    @Once(10_000, { id: "transient.job" })
    run(): void {}
  }
  const transientModule = defineModule({
    name: "Transient",
    providers: [
      { provide: TransientTask, useClass: TransientTask, scope: "transient", inject: [] },
    ],
  });
  const transientApp = createApp(
    defineModule({
      name: "Root",
      imports: [transientModule, ScheduleModule.forRoot({ modules: [transientModule] })],
    }),
  );
  apps.push(transientApp);
  await transientApp.init();
  const transientFailure = await startFailure(transientApp);
  expect(transientFailure.error).toBeInstanceOf(LifecycleError);
  expect(transientFailure.cause).toBeInstanceOf(ScheduleDefinitionError);
  expect((transientFailure.cause as Error).message).toContain("singleton provider");

  // 惰性异步 Singleton 工厂应仅构造一次并正常注册
  let factoryCalls = 0;
  class LazyAsyncTask {
    runs = 0;
    @Once(10_000, { id: "lazy.async" })
    run(): void {
      this.runs++;
    }
  }
  const LAZY = createToken<LazyAsyncTask>("test:lazy-async-task");
  const lazyModule = defineModule({
    name: "LazyAsync",
    providers: [
      {
        provide: LAZY,
        eager: false,
        useFactory: async () => {
          factoryCalls++;
          await Promise.resolve();
          return new LazyAsyncTask();
        },
      },
    ],
    exports: [LAZY],
  });
  const lazyApp = createApp(
    defineModule({
      name: "Root",
      imports: [
        lazyModule,
        ScheduleModule.forRoot({ schedules: [{ provider: LAZY, module: lazyModule }] }),
      ],
    }),
  );
  apps.push(lazyApp);
  await lazyApp.init();
  expect(factoryCalls).toBe(0);
  await lazyApp.start();
  expect(factoryCalls).toBe(1);
  const scheduler = lazyApp.get(Scheduler);
  expect((await scheduler.trigger("lazy.async")).status).toBe("succeeded");
  expect(lazyApp.get(LAZY).runs).toBe(1);
});

test("ScheduleModule.forRootAsync validates options eagerly and logs use package field only", async () => {
  expect(() => ScheduleModule.forRootAsync(null as never)).toThrow(ScheduleConfigurationError);
  expect(() => ScheduleModule.forRootAsync({} as never)).toThrow(ScheduleConfigurationError);
  expect(() =>
    ScheduleModule.forRootAsync({ useFactory: () => ({}), imports: "bad" as never }),
  ).toThrow(ScheduleConfigurationError);
  expect(() =>
    ScheduleModule.forRootAsync({ useFactory: () => ({}), inject: "bad" as never }),
  ).toThrow(ScheduleConfigurationError);

  const { logger, logs } = captureLogger();
  class FailingJob {
    static readonly inject = [] as const;
    @Once(10_000, { id: "log.check" })
    run(): never {
      throw new Error("log boom");
    }
  }
  const mod = defineModule({ name: "LogMod", providers: [FailingJob] });
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [mod, ScheduleModule.forRoot({ modules: [mod], logger })],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  await app.get(Scheduler).trigger("log.check");
  expect(logs).toContainEqual(
    expect.objectContaining({
      level: "error",
      context: expect.objectContaining({
        package: "schedule",
        event: "schedule.runFailed",
        schedule: "log.check",
      }),
    }),
  );
  expect(logs.every((entry) => entry.context?.module === undefined)).toBe(true);
});

test("ScheduleModule.forRoot() and forRootAsync() auto-discover decorated class providers app-wide by default", async () => {
  class BillingJobs {
    static readonly inject = [] as const;
    runs = 0;

    @Cron("0 4 * * *", { id: "billing.daily" })
    daily(): void {
      this.runs++;
    }
  }
  class CleanupJobs {
    static readonly inject = [] as const;
    runs = 0;

    @Once(10_000, { id: "cleanup.auto", autoRemove: true })
    onceAuto(): void {
      this.runs++;
    }

    @Once(10_000, { id: "cleanup.keep" })
    onceKeep(): void {
      this.runs++;
    }
  }
  class PlainService {
    static readonly inject = [] as const;
  }

  @Module({ providers: [BillingJobs, PlainService], exports: [BillingJobs] })
  class BillingModule {}
  const cleanupModule = defineModule({
    name: "Cleanup",
    providers: [CleanupJobs],
    exports: [CleanupJobs],
  });

  // 1. forRoot() 默认全图自动发现，支持 @Module 类与 defineModule 私有/导出 Provider
  const app = createApp(
    defineModule({
      name: "Root",
      imports: [
        BillingModule,
        cleanupModule,
        ScheduleModule.forRoot({ autoRemoveCompletedOnce: true }),
      ],
    }),
  );
  apps.push(app);
  await app.init();
  await app.start();
  const scheduler = app.get(Scheduler);
  expect(scheduler.list().map((entry) => entry.definition.id)).toEqual([
    "billing.daily",
    "cleanup.auto",
    "cleanup.keep",
  ]);
  expect((await scheduler.trigger("billing.daily")).status).toBe("succeeded");
  expect(app.get(BillingJobs).runs).toBe(1);

  // @Once 显式 autoRemove: true 会立即移除；未显式设置的装饰器 @Once 即使模块启用 autoRemoveCompletedOnce 也默认保留
  expect((await scheduler.trigger("cleanup.auto")).status).toBe("succeeded");
  expect(scheduler.get("cleanup.auto")).toBeUndefined();
  expect((await scheduler.trigger("cleanup.keep")).status).toBe("succeeded");
  expect(scheduler.get("cleanup.keep")?.status).toBe("completed");
  await app.stop();

  // 2. forRootAsync() 未返回 schedules/modules 时同样默认全图自动发现
  const asyncApp = createApp(
    defineModule({
      name: "AsyncRoot",
      imports: [
        BillingModule,
        ScheduleModule.forRootAsync({
          useFactory: async () => ({ timezone: "UTC" }),
        }),
      ],
    }),
  );
  apps.push(asyncApp);
  await asyncApp.init();
  await asyncApp.start();
  expect(
    asyncApp
      .get(Scheduler)
      .list()
      .map((entry) => entry.definition.id),
  ).toEqual(["billing.daily"]);
  await asyncApp.stop();

  // 3. autoDiscover: false、schedules: [] 或 modules: [] 均关闭全图隐式扫描
  for (const options of [{ autoDiscover: false }, { schedules: [] }, { modules: [] }] as const) {
    const optOutApp = createApp(
      defineModule({
        name: "OptOutRoot",
        imports: [BillingModule, ScheduleModule.forRoot(options)],
      }),
    );
    apps.push(optOutApp);
    await optOutApp.init();
    await optOutApp.start();
    expect(optOutApp.get(Scheduler).list()).toEqual([]);
    await optOutApp.stop();
  }
});

test("createScheduler runs standalone outside Core DI and supports await using", async () => {
  expect(() => createScheduler({ events: null as never })).toThrow(ScheduleConfigurationError);
  expect(() => createScheduler({ events: {} as never })).toThrow(ScheduleConfigurationError);

  const bus = createEventBus();
  const events: string[] = [];
  bus.on(SCHEDULE_EVENTS.ScheduleSucceeded, () => {
    events.push("succeeded");
  });
  const { logger } = captureLogger();

  let ref!: Scheduler;
  {
    await using scheduler = createScheduler({
      timezone: "UTC",
      keepAlive: false,
      logger,
      events: bus,
    });
    ref = scheduler;
    let calls = 0;
    scheduler.add({ id: "standalone.job", kind: "interval", milliseconds: 60_000 }, () => {
      calls++;
    });
    await scheduler.start();
    const res = await scheduler.trigger("standalone.job");
    expect(res.status).toBe("succeeded");
    expect(calls).toBe(1);
    expect(events).toEqual(["succeeded"]);
  }
  expect(ref.state).toBe("stopped");
  expect(ref.get("standalone.job")).toBeUndefined();

  // 默认参数构造与模块配置报错路径
  await using bare = createScheduler();
  await bare.start();
  expect(bare.state).toBe("running");

  const orphanMod = defineModule({ name: "OrphanStandalone" });
  const withModule = createScheduler({ modules: [orphanMod] });
  await expect(withModule.start()).rejects.toBeInstanceOf(ScheduleDefinitionError);
  await withModule.close();
});

test("scheduler.cron, interval, and once shorthand helpers register and trigger cleanly", async () => {
  await using scheduler = createScheduler({ timezone: "UTC" });
  const hits: string[] = [];
  scheduler.cron("sh.cron", "@daily", () => {
    hits.push("cron");
  });
  scheduler.interval("sh.interval", 60_000, () => {
    hits.push("interval");
  });
  scheduler.once("sh.once", 60_000, () => {
    hits.push("once");
  });
  await scheduler.start();

  const r1 = await scheduler.trigger("sh.cron");
  const r2 = await scheduler.trigger("sh.interval");
  const r3 = await scheduler.trigger("sh.once");
  expect([r1.status, r2.status, r3.status]).toEqual(["succeeded", "succeeded", "succeeded"]);
  expect(hits).toEqual(["cron", "interval", "once"]);
});
