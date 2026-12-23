# Request Timeouts

`@sunxjs/http` provides built-in request timeout control at three levels: **global**, **controller**, and **per-route** (all time durations across Sunx use milliseconds). Timeouts `>= 1,000` ms are scheduled on an internal O(1) coarse timing wheel so high-concurrency servers avoid allocating a separate OS timer per request.

:::tip Handling client disconnects or shutdown signals?

Cooperative `ctx.signal`, `ctx.onAbort()`, `APPLICATION_LIFECYCLE`, and background propagation live in [Request Cancellation](/en/web/cancellation).

:::

## Precedence

Timeouts resolve in strict precedence order (**passing `0` explicitly disables timeout for that scope and lower scopes**):

```text
Route timeout > Controller timeout > Global timeout > No timeout (default 0)
```

| Level | Option | Default | Behavior |
| --- | --- | --- | --- |
| **Route** | `@Get(path, { timeout })` / `r.get(path, { timeout }, fn)` | Unset (falls back to controller) | Highest priority; `0` disables timeout for this route only |
| **Controller** | `@Controller(prefix, { timeout })` / `defineController({ timeout }, ...)` | Unset (falls back to global) | Applies to all routes on the controller (inherited along base classes, overridable by subclasses); `0` disables for the controller |
| **Global** | `HttpModule.forRoot({ timeout })` | `0` (**no timeout**) | No timeout is enforced when omitted; positive values apply to all routes without an explicit override |
| **SSE route** | `@Sse(path)` | `0` (disabled) | Aborts automatically via `ctx.abort()` when the stream closes or shuts down |

## Global Timeout

Configure the global timeout (in milliseconds) in `HttpModule.forRoot({ timeout })`. When omitted, it defaults to **`0`** (no timeout):

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { ReportsController } from "./reports.controller.ts";

export const AppModule = defineModule({
  name: "AppModule",
  imports: [
    HttpModule.forRoot({
      controllers: [ReportsController],
      timeout: 15_000, // Global default: 15s; omit or set 0 for no timeout
    }),
  ],
  providers: [ReportsController],
});
```

## Controller & Per-Route Timeouts

Pass `timeout` to `@Controller(...)` or `defineController(...)` to apply a timeout across every route in that controller, and override or disable (`0`) individual routes as needed:

```ts
import { Controller, defineController, Get, Sse, SseStream, type RouteContext } from "@sunxjs/http";

// Controller-level timeout: applies to all routes below without an explicit route timeout
@Controller("/reports", { timeout: 10_000 })
export class ReportsController {
  // Inherits controller timeout (10s)
  @Get("/summary")
  summary() {
    return { ok: true };
  }

  // Per-route override: tighter 2s deadline (route > controller > global)
  @Get("/fast", { timeout: 2_000 })
  async fast(ctx: RouteContext) {
    const res = await fetch("https://analytics.internal/fast", { signal: ctx.signal });
    return await res.json();
  }

  // Per-route override: longer 60s deadline for heavy exports
  @Get("/export", { timeout: 60_000 })
  async exportData(ctx: RouteContext) {
    const res = await fetch("https://analytics.internal/export", { signal: ctx.signal });
    return await res.text();
  }

  // timeout: 0 disables timeout for this route only
  @Get("/long-poll", { timeout: 0 })
  async longPoll(ctx: RouteContext) {
    const res = await fetch("https://events.internal/poll", { signal: ctx.signal });
    return await res.json();
  }

  // @Sse() defaults to no short request timeout
  @Sse("/stream")
  stream() {
    const sse = new SseStream();
    sse.send({ data: "connected" });
    return sse;
  }
}

// Functional controllers support controller-level timeout and per-route overrides too
export const webhooksController = defineController(
  { prefix: "/webhooks", timeout: 5_000 },
  (r) => {
    r.post("/fast", () => ({ ok: true })); // Inherits 5s
    r.post("/heavy", { timeout: 30_000 }, () => ({ ok: true })); // Overrides to 30s
  },
);
```

## What Happens on Timeout (`504`)

When a request exceeds its timeout deadline, the server executes these steps:

1. Creates `new HttpError(504, "Request timed out")`.
2. Calls `ctx.abort(err)` so any downstream `ctx.signal` / `ctx.onAbort()` listeners fire immediately.
3. Returns HTTP **`504`** through your configured `ErrorFilter` (or the default JSON error response).
4. Once the late handler Promise eventually settles, releases its timing-wheel slot and disposes any remaining request scope (`ctx.dispose()`).

:::warning Timeouts Cannot Kill Uncooperative I/O

Returning `504` does **not** forcibly terminate downstream calls that ignore `signal`. Always forward `ctx.signal` to `fetch()` or database drivers. For tighter per-call budgets, combine it with the Web standard `AbortSignal.timeout(ms)`:

```ts
const res = await fetch("https://inventory.internal/stock", {
  signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(800)]),
});
```

:::

## Background Job Timeouts

Scheduled jobs and queue workers expose their own millisecond timeout options:

| Package | Configuration | Timeout Behavior |
| --- | --- | --- |
| `@sunxjs/schedule` | `@Interval(60_000, { id: "digest.sync", timeout: 5_000 })` | Aborts `context.signal` and emits timeout events (see [Schedule](/en/infra/schedule)) |
| `@sunxjs/queue` | Enqueue or processor `timeout` option | Aborts `job.signal` and disposes `job.scope` after completion (see [Queue](/en/infra/queue)) |

## Next Steps

- Learn `ctx.signal`, `ctx.onAbort()`, `APPLICATION_LIFECYCLE`, and signal composition: [Request Cancellation](/en/web/cancellation)
- Customize `504` error payloads: [Exception Filters](/en/web/exception-filters)
