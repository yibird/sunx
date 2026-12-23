---
title: Decorators & Task Context
---

# Decorators & Task Context

`@sunxjs/schedule` exports three standard TC39 method decorators (`@Cron`, `@Interval`, `@Once`) alongside the frozen `CronExpression` preset map. Decorators only attach immutable metadata to methods and never start timers on their own; expression parsing, timezone validation, and timer arming happen centrally when the scheduler prepares and starts.

## Three Declarative Decorators

| Decorator | Underlying Engine | Parameter Constraints & Semantics | Typical Uses |
|---|---|---|---|
| `@Cron(expression, options?)` | Native `Bun.cron` | 5-field Cron expression (minute, hour, day-of-month, month, day-of-week) or `CronExpression` preset; optional IANA `timezone` | Nightly reconciliation, hourly rollups, weekday digests |
| `@Interval(milliseconds, options?)` | Fixed-cadence timer | Safe integer `1` to `2_147_483_647` (ms, ~24.8 days); ticks at a fixed cadence from arming time without backfilling missed ticks | Sub-minute cache refreshes, health probes, local sampling |
| `@Once(delay, options?)` | One-shot delayed timer | Safe integer `0` to `2_147_483_647` (ms); runs at most once, `maxConcurrent` fixed at `1`; supports `autoRemove` | Post-boot warmups, one-time startup verification |

### Built-in `CronExpression` Presets

`CronExpression` freezes and exports all 7 named expressions natively supported by `Bun.cron`, usable in both `@Cron(...)` and dynamic schedule definitions:

| Constant | Expression Value | Cadence |
|---|---|---|
| `CronExpression.YEARLY` | `"@yearly"` | Jan 1st at 00:00 |
| `CronExpression.ANNUALLY` | `"@annually"` | Alias for `@yearly` |
| `CronExpression.MONTHLY` | `"@monthly"` | 1st of every month at 00:00 |
| `CronExpression.WEEKLY` | `"@weekly"` | Every Sunday at 00:00 |
| `CronExpression.DAILY` | `"@daily"` | Every day at 00:00 |
| `CronExpression.MIDNIGHT` | `"@midnight"` | Alias for `@daily` |
| `CronExpression.HOURLY` | `"@hourly"` | Top of every hour |

- **Use `@Interval` for sub-minute cadences**: `Bun.cron` uses standard 5-field minute-resolution Cron expressions (no seconds field).
- **Strict IANA timezone validation**: Defaults to `"UTC"`. Fixed numeric offsets like `"+08:00"` are rejected so DST and historical rules stay accurate; invalid expressions, expressions with no occurrence within 8 years, or invalid timezones throw `ScheduleDefinitionError` immediately during bootstrap or registration.
- **`@Once(0)` always runs asynchronously**: Even with `delay: 0`, execution is deferred until the scheduler starts and always fires via an async timer — never synchronously inside `add()` or `start()`.

## Decorator Options (`CommonScheduleOptions`)

| Option | Applies To | Type | Default | Description |
|---|---|---|---|---|
| `id` | All | `string` | `${ProviderName}.${methodName}` | Stable unique identifier (non-empty, non-whitespace, `<= 256` chars, no Unicode control chars); **always set explicitly if code may be minified** |
| `enabled` | All | `boolean` | `true` | Whether to arm automatically on start; `false` starts in `paused` state (still manually triggerable via `trigger()`) |
| `overlap` | `@Cron`, `@Interval` | `"skip" \| "allow"` | Inherits module default (`"skip"`) | Policy when a new tick arrives while a previous run is still active |
| `maxConcurrent` | `@Cron`, `@Interval` | `number` | Inherits module default (`1`) | Allowed to exceed `1` only when `overlap: "allow"`; passing `> 1` with `"skip"` or `@Once` throws `ScheduleDefinitionError` |
| `timeout` | All | `number` | Inherits module default (unlimited) | Per-run timeout in milliseconds (`1` to `2_147_483_647`); aborts `context.signal` on deadline |
| `lock` | All | `ScheduleLock` | Inherits module `lock` | Per-schedule distributed lock overriding the module-level lock |
| `description` | All | `string` | `undefined` | Human-readable description for diagnostics and admin UIs (excluded from uniqueness checks) |
| `timezone` | `@Cron` only | `string` | Inherits module default (`"UTC"`) | IANA timezone name for this Cron schedule |
| `autoRemove` | `@Once` only | `boolean` | `false` on decorators | Remove from the registry immediately once terminal and idle |

## Discovery & Validation Rules

- **Public, string-named instance methods only**: Static methods (`static`), private methods (`#private`), and `Symbol`-keyed methods are rejected; applying more than one schedule decorator to the same method throws `ScheduleDefinitionError` at class definition time.
- **Singleton providers only**: Decorated providers must be container-managed **Singletons** (`scoped` and `transient` providers fail fast at bootstrap with `ScheduleDefinitionError`).
- **Prototype inheritance & override shadowing**: Subclasses inherit un-overridden decorated methods from parent classes; overriding a method without re-applying a schedule decorator shadows and disables the parent schedule.
- **Private module providers supported**: Discovered class providers do not need to be listed in `exports`. For `useFactory`, `useValue`, or alias providers returning decorated instances, register them explicitly via `ScheduleModule.forRoot({ schedules: [{ provider, module }] })`.

## Task Execution Context (`ScheduleTaskContext`)

Every scheduled or manually triggered execution receives a frozen `ScheduleTaskContext` object:

| Property | Type | Description |
|---|---|---|
| `id` | `string` | Unique schedule definition ID |
| `runId` | `string` | Unique UUID for this specific run — ideal for log correlation, tracing, and idempotency keys |
| `kind` | `"cron" \| "interval" \| "once"` | Schedule kind |
| `source` | `ScheduleSource` | Registration origin metadata (discriminated by `type`) |
| `scheduledAt` | `number` | Planned trigger timestamp (epoch ms); `@Interval` reports dispatch time, manual `trigger()` reports call time |
| `startedAt` | `number` | Actual execution start timestamp (epoch ms); compute dispatch lag via `startedAt - scheduledAt` |
| `signal` | `AbortSignal` | Cooperative cancellation signal (aborted on timeout, `pause`/`remove` with `abortRunning: true`, or shutdown) |

### `ScheduleSource` Discriminated Union

```ts
export type ScheduleSource =
  | { readonly type: "dynamic" }
  | {
      readonly type: "decorator";
      readonly module: string;   // Declaring module name
      readonly provider: string; // Provider name
      readonly method: string;   // Method name
    };
```

:::tip Derive Business Date Buckets from `scheduledAt`

For daily or hourly bucketed jobs (such as nightly reconciliation), format `ctx.scheduledAt` with `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })` rather than `new Date().toISOString().slice(0, 10)` so UTC offset differences or minor dispatch jitter never shift a job into the wrong business day.

:::

## Complete Example: `BillingTasks` & Deterministic 0ms Testing

This runnable example wires all three decorators in a `BillingTasks` provider, reads `ScheduleTaskContext` fields including `source` and `signal`, and verifies execution deterministically without waiting on wall-clock timers:

```ts
// demo-billing-schedule.ts — Run: bun run demo-billing-schedule.ts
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
class BillingService {
  readonly settledRuns: string[] = [];
  warmedUp = false;
  cacheRefreshes = 0;

  async preloadTaxRates(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.warmedUp = true;
  }

  async refreshExchangeRates(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.cacheRefreshes++;
  }

  async runDailyReconciliation(
    runId: string,
    scheduledAt: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const bizDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
    }).format(new Date(scheduledAt));
    this.settledRuns.push(`${bizDate}#${runId.slice(0, 8)}`);
  }
}

@Injectable(BillingService)
class BillingTasks {
  constructor(private readonly billing: BillingService) {}

  // 1. Daily billing reconciliation at 02:30 Asia/Shanghai
  @Cron("30 2 * * *", {
    id: "billing.reconcile.daily",
    timezone: "Asia/Shanghai",
    timeout: 60_000,
    description: "Run daily billing reconciliation at 02:30 CST",
  })
  async reconcileDaily(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    const lag = ctx.startedAt - ctx.scheduledAt;
    const origin =
      ctx.source.type === "decorator"
        ? `${ctx.source.module}/${ctx.source.provider}.${ctx.source.method}`
        : "dynamic";
    console.log(`[${ctx.id}] run=${ctx.runId.slice(0, 8)} lag=${lag}ms source=${origin}`);
    await this.billing.runDailyReconciliation(ctx.runId, ctx.scheduledAt, ctx.signal);
  }

  // 2. Named Cron preset for hourly invoice metric rollups
  @Cron(CronExpression.HOURLY, { id: "billing.metrics.hourly" })
  async rollupHourlyMetrics(ctx: ScheduleTaskContext): Promise<void> {
    if (ctx.signal.aborted) return;
    console.log(`[${ctx.id}] kind=${ctx.kind} run=${ctx.runId.slice(0, 8)}`);
  }

  // 3. Fixed 15-second FX rate cache refresh with overlap skipping
  @Interval(15_000, {
    id: "billing.fx.refresh",
    overlap: "skip",
    timeout: 5_000,
  })
  async refreshFxCache(ctx: ScheduleTaskContext): Promise<void> {
    await this.billing.refreshExchangeRates(ctx.signal);
  }

  // 4. One-shot startup preload 3 seconds after boot, auto-removed once settled
  @Once(3_000, {
    id: "billing.tax.preload",
    autoRemove: true,
    timeout: 10_000,
  })
  async preloadTaxRates(ctx: ScheduleTaskContext): Promise<void> {
    await this.billing.preloadTaxRates(ctx.signal);
  }
}

const billingModule = defineModule({
  name: "BillingModule",
  providers: [BillingService, BillingTasks],
  exports: [BillingService],
});

const scheduleModule = ScheduleModule.forRoot({
  autoStart: false,
  timezone: "Asia/Shanghai",
});

const app = createApp(
  defineModule({
    name: "RootModule",
    imports: [billingModule, scheduleModule],
  }),
);

try {
  await app.init();
  await app.start();

  const scheduler = app.get(Scheduler);
  const billing = app.get(BillingService);

  console.log(
    "discovered:",
    scheduler.list().map((item) => `${item.definition.id} (${item.status})`),
  );

  // Deterministic 0ms verification — no Bun.sleep() needed
  const preload = await scheduler.trigger("billing.tax.preload");
  const refresh = await scheduler.trigger("billing.fx.refresh");
  const reconcile = await scheduler.trigger("billing.reconcile.daily");

  console.log("preload:", preload.status, "warmedUp:", billing.warmedUp);
  console.log("preload auto-removed:", scheduler.get("billing.tax.preload") === undefined);
  console.log("refresh:", refresh.status, "count:", billing.cacheRefreshes);
  console.log("reconcile:", reconcile.status, "settled:", billing.settledRuns);
} finally {
  await app.stop();
  await app.close();
}
```

:::tip Why Test with `autoStart: false` + `scheduler.trigger()`?

With `autoStart: false`, `app.init()` still runs complete decorator discovery, Singleton resolution, and Cron/timezone validation so misconfigurations fail immediately — without arming live timers. Tests then call `await scheduler.trigger(id)` to assert directly on the frozen `ScheduleRunResult`, eliminating flaky time-based races.

:::

## Next Steps

- Dynamically add, pause, resume, remove, inspect stats, and bound concurrency at runtime: **[Scheduler API & Dynamic Scheduling](/en/infra/schedule/runtime-control)**.
- Master timeouts, `AbortSignal` cooperative cancellation, and graceful shutdown draining: **[Timeouts & Cancellation](/en/infra/schedule/cancellation)**.
