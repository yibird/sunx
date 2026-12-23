---
title: Quick Start & Module Setup
---

# Quick Start & Module Setup

This chapter covers installing `@sunxjs/schedule`, wiring `ScheduleModule.forRoot()` and `ScheduleModule.forRootAsync()` into `@sunxjs/core`, and running standalone schedules outside a DI container via `createScheduler()`.

## Installation & Runtime Requirements

```bash
bun add @sunxjs/core @sunxjs/schedule
```

:::info IANA Timezones & Bun Version

The default timezone is `"UTC"`. Any non-`"UTC"` IANA timezone (such as `"Asia/Shanghai"` or `"America/New_York"`) requires **Bun >= 1.5.0**. During module validation, `@sunxjs/schedule` probes `Bun.cron.parse(..., { tz })` and fails fast with `ScheduleConfigurationError` / `ScheduleDefinitionError` if the runtime ignores timezone options instead of silently reverting to UTC.

:::

## 5-Minute Quick Start

Any container-managed **Singleton** class provider with public instance methods decorated by `@Cron`, `@Interval`, or `@Once` is discovered automatically — no class-level decorator is needed.

```ts
// quick-start.ts — Run: bun run quick-start.ts
import { createApp, defineModule, Injectable } from "@sunxjs/core";
import {
  Cron,
  CronExpression,
  Interval,
  Once,
  ScheduleModule,
  Scheduler,
  type ScheduleTaskContext,
} from "@sunxjs/schedule";

@Injectable()
class MaintenanceTasks {
  @Cron(CronExpression.HOURLY, {
    id: "maintenance.metrics.hourly",
    timezone: "Asia/Shanghai",
    timeout: 30_000,
  })
  async rollupMetrics(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] run=${ctx.runId.slice(0, 8)} scheduledAt=${ctx.scheduledAt}`);
  }

  @Interval(15_000, { id: "maintenance.cache.refresh", overlap: "skip", timeout: 5_000 })
  async refreshCache(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] cache refreshed`);
  }

  @Once(3_000, { id: "maintenance.warmup", autoRemove: true })
  async warmup(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] warmup completed`);
  }
}

const maintenanceModule = defineModule({
  name: "MaintenanceModule",
  providers: [MaintenanceTasks],
});

// Keep autoStart: true in production; set false in tests/scripts to verify deterministically via trigger()
const scheduleModule = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  autoStart: false,
});

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [maintenanceModule, scheduleModule],
  }),
);

try {
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  console.log("discovered:", scheduler.list().map((s) => `${s.definition.id} (${s.status})`));

  const result = await scheduler.trigger("maintenance.warmup");
  console.log("trigger result:", result.status, "duration:", result.duration);
} finally {
  await app.stop();
  await app.close();
}
```

## `ScheduleModule.forRoot()` & Four Discovery Modes

Call `ScheduleModule.forRoot()` (or `forRootAsync()`) once per application and import that **same returned `DynamicModule` reference** into both the root module and any feature module that injects `Scheduler` (or pass `global: true` to make `Scheduler` available across modules without repeated imports; see [Modules & Dependency Injection](/en/guide/core/modules-and-di)).

```ts
import { ScheduleModule } from "@sunxjs/schedule";

// Mode 1: Default app-wide auto-discovery (neither modules nor schedules specified, autoDiscover !== false)
// Scans every Singleton class provider in the application graph for @Cron / @Interval / @Once methods
export const autoMode = ScheduleModule.forRoot({
  timezone: "Asia/Shanghai",
  overlap: "skip",
  timeout: 60_000,
  autoStart: true,
  keepAlive: true,
  maxSchedules: 10_000,
  global: false,
});

// Mode 2: Module-scoped precision mode (scans only specified modules already in the app graph)
export const moduleScopedMode = ScheduleModule.forRoot({
  modules: [billingModule, reportModule],
});

// Mode 3: Explicit provider precision mode (disables app-wide scanning)
// Explicit module is required for useFactory/useValue/alias providers or tokens declared in multiple modules
export const providerScopedMode = ScheduleModule.forRoot({
  schedules: [
    BillingTasks,
    { provider: CUSTOM_REPORT_TASK, module: reportModule },
  ],
});

// Mode 4: Dynamic-only mode (disables implicit scanning; register solely via scheduler.add())
export const dynamicOnlyMode = ScheduleModule.forRoot({
  autoDiscover: false,
  autoRemoveCompletedOnce: true,
});
```

:::tip Lifecycle Sequence & Module Import Ordering

`Scheduler` implements the full `@sunxjs/core` lifecycle contract:

1. **`onApplicationBootstrap`**: Discovers providers, resolves Singletons, and validates all Cron expressions and IANA timezones — misconfigurations fail boot immediately.
2. **`onApplicationReady`**: Arms timers only after every business module's bootstrap hook succeeds (when `autoStart: true`).
3. **`onApplicationShutdown`**: Runs `scheduler.stop()` to disarm triggers and drain in-flight runs according to `shutdown`.
4. **`onModuleDestroy`**: Runs `scheduler.dispose()` to clear timeout timers and release the registry.

Import `scheduleModule` **after** your business modules in the root module's `imports` array so startup and shutdown ordering stays intuitive.

:::

## `ScheduleModule.forRootAsync()`

Use `ScheduleModule.forRootAsync()` when schedule options depend on typed configuration (`AppConfig`), alert services, or distributed lock providers. Top-level `imports`, `inject`, `useFactory`, and `global` are validated immediately at call time; the returned `ScheduleModuleOptions` object is normalized and validated during container startup.

```ts
import { ScheduleModule } from "@sunxjs/schedule";
import { AppConfig } from "./config.ts";
import { AlertService, alertModule } from "./alert.ts";

export const scheduleModule = ScheduleModule.forRootAsync({
  global: true,           // Optional: register as a controlled global module (default false)
  imports: [alertModule], // Available to factory injection and included in the module graph
  inject: [AppConfig, AlertService],
  useFactory: (config: AppConfig, alerts: AlertService) => ({
    timezone: config.values.schedule.timezone,
    autoStart: config.values.schedule.autoStart,
    timeout: config.values.schedule.defaultTimeout,
    keepAlive: true,
    maxSchedules: 10_000,
    shutdown: { timeout: 10_000, abortRunning: true },
    onError: (failure) => alerts.notifyScheduleFailure(failure),
  }),
});
```

## Complete `ScheduleModuleOptions` Reference

All duration and timeout fields are specified in **milliseconds** without an `Ms` suffix.

| Option | Type | Default | Description |
|---|---|---|---|
| `autoStart` | `boolean` | `true` | Automatically call `scheduler.start()` during `onApplicationReady` |
| `autoDiscover` | `boolean` | `true` | Scan all class providers app-wide when `modules` and `schedules` are omitted |
| `modules` | `readonly ModuleInput[]` | `[]` | Specific modules to scan (`defineModule` objects or `@Module` classes; disables app-wide scan) |
| `schedules` | `readonly ScheduledProviderInput[]` | `[]` | Explicit provider tokens or `{ provider, module }` entries (disables app-wide scan; takes precedence over `modules`) |
| `imports` | `readonly ModuleInput[]` | `[]` | Additional modules to include in the app graph (top-level option on `forRootAsync`) |
| `global` | `boolean` | `false` | Register as a controlled global module so feature modules can inject `Scheduler` directly |
| `timezone` | `string` | `"UTC"` | Default IANA timezone for Cron schedules |
| `overlap` | `"skip" \| "allow"` | `"skip"` | Default overlap policy when a tick arrives while a previous run is active |
| `maxConcurrent` | `number` | `1` | Default concurrency cap when `overlap: "allow"` |
| `timeout` | `number` | `undefined` | Default per-run timeout in milliseconds (`1` to `2_147_483_647`) |
| `keepAlive` | `boolean` | `true` | When `false`, calls `.unref()` on underlying `Bun.cron` and timer handles so the process can exit naturally |
| `maxSchedules` | `number` | `10_000` | Maximum number of registered schedule entries |
| `autoRemoveCompletedOnce` | `boolean` | `false` | Immediately remove completed dynamic `once` schedules once idle (unless overridden per task) |
| `logger` | `Logger` | Core `LOGGER` | Custom logger override (automatically tagged with `package: "schedule"`) |
| `onError` | `(context: ScheduleFailureContext) => void \| Promise<void>` | `undefined` | Non-blocking, fault-isolated failure/timeout side-channel callback |
| `wrapExecution` | `ScheduleExecutionWrapper` | `undefined` | Around-execution hook for tracing, context binding, or timing |
| `lock` | `ScheduleLock` | `undefined` | Default distributed lock implementation; overridable per schedule via `lock` |
| `shutdown` | `ScheduleShutdownOptions` | `{ timeout: 10_000, abortRunning: true }` | Graceful shutdown drain timeout (ms) and abort-signal toggle |

## Standalone Factory: `createScheduler()`

For CLI tools, background scripts, or applications without `@sunxjs/core` DI, call `createScheduler(options?)`. `CreateSchedulerOptions` extends all `ScheduleModuleOptions` and accepts an optional `events?: EventBus` (a standalone `EventBus` is created automatically if omitted).

`Scheduler` implements `AsyncDisposable` (`[Symbol.asyncDispose]()` delegates to `close()`), so `await using` drains and cleans up all handles automatically when leaving scope:

```ts
// standalone-scheduler.ts — Run: bun run standalone-scheduler.ts
import { createEventBus } from "@sunxjs/core";
import { createScheduler, SCHEDULE_EVENTS } from "@sunxjs/schedule";

const events = createEventBus();
events.on(SCHEDULE_EVENTS.ScheduleSucceeded, (payload) => {
  console.log("[event] succeeded:", payload);
});

await using scheduler = createScheduler({
  timezone: "UTC",
  keepAlive: false, // Unrefs handles so short-lived scripts exit cleanly
  events,
  shutdown: { timeout: 5_000, abortRunning: true },
});

scheduler.interval("heartbeat", 1_000, ({ runId, startedAt }) => {
  console.log(`[heartbeat] run=${runId.slice(0, 8)} at=${new Date(startedAt).toISOString()}`);
});

await scheduler.start();
await Bun.sleep(2_500);
// Exiting scope runs close(): graceful stop() followed by dispose()
```

:::warning No Module Discovery in Standalone Mode

`createScheduler()` uses an empty `ModuleRegistry`. To auto-discover and inject `@Cron` / `@Interval` / `@Once` class providers, use `ScheduleModule.forRoot()` or `ScheduleModule.forRootAsync()`.

:::

## Next Steps

- Learn every detail of `@Cron`, `@Interval`, `@Once`, `CronExpression`, `ScheduleTaskContext`, and deterministic testing: **[Decorators & Task Context](/en/infra/schedule/decorators)**.
- Explore the full `Scheduler` API, snapshots, stats, and overlap policies: **[Scheduler API & Dynamic Scheduling](/en/infra/schedule/runtime-control)**.
