# Logger

Logging is the most fundamental cross-cutting concern in any backend service. `@sunxjs/core` defines `Logger` as the **single logging sink across the entire framework** and exposes it globally via the built-in `LOGGER` token — no Sunx package writes directly to raw `console`, and none locks you into a third-party logging library.

- **Zero-dependency default**: `createLogger()` wraps `console` with level filtering, structured context merging, and a zero-allocation fast path when no context is passed.
- **Scoped context**: `logger.child(context)` and `packageLogger(logger, pkg)` attach stable `package` and domain metadata cleanly.
- **Side-channel isolation**: logging is strictly observational — errors thrown by custom logger implementations or `child()` never disrupt application flow.
- **One-line production upgrade**: swap `createLogger()` for [`@sunxjs/logger`](/en/ops/logger)'s `createStructuredLogger()` at startup and every module and Sunx package immediately gains flat JSON output, secret redaction, rotating file transports, and `AsyncLocalStorage` `traceId` correlation with zero business code changes.

## `LOGGER` Token & `Logger` Interface

Every module can inject the built-in `LOGGER` token without importing a logging module (and external bootstrap code can read `app.logger`):

```ts
export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
export type LogContext = Readonly<Record<string, unknown>>;

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, error?: unknown, context?: LogContext): void;
  child(context: LogContext): Logger;
}
```

Notice the `error()` contract: **always pass the raw error object as the second argument** so downstream loggers preserve stack traces and `cause` chains instead of serializing errors manually into `context`:

```ts
import { Injectable, LOGGER, type Logger } from "@sunxjs/core";

@Injectable(LOGGER)
export class OrderService {
  private readonly log: Logger;

  constructor(logger: Logger) {
    // Derive a child logger with stable domain context
    this.log = logger.child({ module: "orders" });
  }

  async create(orderId: string, userId: string) {
    this.log.info("Order created", {
      event: "order.created",
      orderId,
      userId,
    });
  }

  async cancel(orderId: string) {
    try {
      await this.refund(orderId);
    } catch (error) {
      // Pass raw error as the 2nd argument to retain stack and cause
      this.log.error("Failed to refund order", error, {
        event: "order.refund.failed",
        orderId,
      });
      throw error;
    }
  }

  private async refund(_orderId: string) {
    // ...
  }
}
```

## Built-In `createLogger()` & Log Levels

When `ApplicationOptions.logger` is omitted, `createApp()` creates a default `"info"` logger via `createLogger()`. Configure the threshold or swap the output sink at startup:

```ts
import { createApp, createLogger } from "@sunxjs/core";
import { RootModule } from "./app.module.ts";

const logger = createLogger({
  // Threshold weights: debug (10) < info (20) < warn (30) < error (40) < silent (100)
  level: process.env.NODE_ENV === "production" ? "info" : "debug",
});

const app = createApp(RootModule, { logger });
```

### Level Semantics & Testing

| Level | Weight | Typical Usage |
|---|---|---|
| `"debug"` | `10` | High-frequency internal paths, automatic Core diagnostic forwarding, local debugging |
| `"info"` | `20` | Key business facts, server startup/shutdown, normal state transitions (default) |
| `"warn"` | `30` | Recoverable degradation (cache fallback, fail-open store bypass) |
| `"error"` | `40` | Actionable failures, unhandled exceptions, lifecycle hook failures |
| `"silent"` | `100` | Suppress all output (recommended for quiet unit tests) |

In unit tests, pass `level: "silent"` or inject a custom `console` sink to assert log output:

```ts
const captured: unknown[][] = [];
const testLogger = createLogger({
  level: "debug",
  console: {
    debug: (...args) => captured.push(["debug", ...args]),
    info: (...args) => captured.push(["info", ...args]),
    warn: (...args) => captured.push(["warn", ...args]),
    error: (...args) => captured.push(["error", ...args]),
  },
});
```

## Child Loggers & `packageLogger()`

- **`logger.child(context)`**: returns a new `Logger` carrying inherited context fields. Per-call `context` fields always take precedence over inherited fields.
- **`packageLogger(logger, packageName)`**: helper designed for framework integrations and shared libraries. Equivalent to `logger.child({ package: packageName })`, except any exception thrown by a custom `child()` implementation is caught and safely falls back to the original `logger`.

```ts
import { packageLogger, type Logger } from "@sunxjs/core";

export function createPaymentClient(logger: Logger) {
  const log = packageLogger(logger, "payments");
  return {
    charge(orderId: string) {
      log.info("Charge requested", { event: "payment.charge.requested", orderId });
    },
  };
}
```

:::info Structured `event` Field Convention

Across all Sunx packages, every structured log record includes a stable dot-separated `event` identifier (such as `"http.server.listening"` or `"queue.job.failed"`). Human-readable messages may evolve, while alerting and queries should always key on `event` and `package`. See [Errors, Events & Logs](/en/reference/conventions).

:::

## Automatic Core Diagnostic Bridging

When `logger.level === "debug"`, `@sunxjs/core` automatically forwards container state changes, module compilation, and provider creation/disposal events to `app.logger.debug(...)`. Whenever `logger.level !== "silent"`, lifecycle hook failures are automatically recorded via `app.logger.error(...)`.

## Upgrading to Production `@sunxjs/logger`

`@sunxjs/core`'s `createLogger()` is intentionally minimal — it does not perform JSON serialization, field redaction, file rotation, or trace correlation. In production, pass a `StructuredLogger` from [`@sunxjs/logger`](/en/ops/logger) once at startup to upgrade every `LOGGER` consumer automatically:

```ts
import { HttpFactory } from "@sunxjs/http";
import { createStructuredLogger, ConsoleTransport, FileTransport } from "@sunxjs/logger";
import { RootModule } from "./app.module.ts";

const logger = createStructuredLogger({
  level: "info",
  service: "order-api",
  transports: [
    new ConsoleTransport({ format: "json" }),
    new FileTransport({ path: "./logs/app.log", maxSize: "50m", maxFiles: 10 }),
  ],
});

// Every @Injectable(LOGGER) consumer and Sunx package switches seamlessly
const app = await HttpFactory.create(RootModule, { logger });
```

## Next Steps

- Decouple in-process domain modules with typed events: [EventBus](/en/guide/core/event-bus)
- Configure JSON formats, redaction, file rotation, and W3C `traceparent`: [Structured Logging (@sunxjs/logger)](/en/ops/logger)
