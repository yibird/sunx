---
title: Custom Extensions & Contracts
---

# Custom Extensions & Contracts

Every stage of `@sunx/logger` is built around tiny, orthogonal TypeScript contracts. Whether you want to batch-ship NDJSON to Loki, Vector, or ClickHouse, sample noisy 2xx access logs, render `logfmt`, or project custom domain entities, you can plug directly into the pipeline without forking the logger.

| Extension Point | Exact Type Signature | Pipeline Stage | Common Use Cases |
|---|---|---|---|
| `LogTransport` | `{ name?, level?, format?, write(formatted, entry), flush?(), close?() }` | Stage 7 | Batch HTTP delivery to Loki / Vector / Datadog, Kafka / ClickHouse ingestion |
| `LogFilter` | `(entry: LogEntry) => LogEntry \| undefined` | Stage 4 | Sample 2xx access logs, drop noisy events, dynamically enrich entries |
| `LogFormat` | `(entry: LogEntry) => string` | Stage 6 | `logfmt`, Syslog, CloudEvents, or custom compliance wire formats |
| `LogSerializer` | `(value: unknown) => unknown` | Stage 3 | Project domain entities (`Order`, `User`) or customize `error` serialization |
| `LogContextProvider` | `() => LogContext \| undefined` | Stage 2 | Bridge OpenTelemetry spans, inject live release channels or region metadata |
| `@sunx/logger/testing` | `createTestLogger()`, `verifyLogTransportContract()` | Unit / Contract Tests | Assert structured events & redaction, verify custom `LogTransport` compliance |

---

## 1. Custom `LogTransport` (Batch Shipping to Loki / Vector)

### 1.1 Contract & Four Core Rules

```ts
export interface LogTransport {
  readonly name?: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;
  write(formatted: string, entry: LogEntry): void | Promise<void>;
  flush?(): void | Promise<void>;
  close?(): void | Promise<void>;
}
```

A production-ready transport should follow four rules:

1. **Keep `write()` non-blocking**: Buffer lines in memory and send HTTP batches asynchronously once `batchSize` or `flushIntervalMs` is reached.
2. **Enforce backpressure**: Cap buffered entries with `maxBufferSize` so a down collector drops excess logs instead of causing OOM.
3. **Make `flush()` drain completely**: Graceful shutdown (`onApplicationShutdown`) awaits `logger.flush()`; wait for both in-flight requests and queued entries.
4. **Make `close()` idempotent and ignore post-close writes**: Calling `close()` twice must never throw; clear background timers (which should call `.unref()`) and silently ignore subsequent `write()` calls.

### 1.2 Complete Runnable Demo: `BatchHttpLogTransport`

`BatchHttpLogTransport` buffers flat NDJSON lines and `POST`s them in batches to Vector, Loki, or an HTTP ingestion gateway. It supports injectable `fetch` for offline unit testing, serialized draining, backpressure tracking, and idempotent shutdown:

```ts
import type { LogLevel } from "@sunx/core";
import {
  LoggerConfigurationError,
  LoggerTransportError,
  type LogEntry,
  type LogFormat,
  type LogTransport,
} from "@sunx/logger";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface BatchHttpLogTransportOptions {
  /** Target ingestion endpoint (e.g., Vector HTTP source or log gateway URL). */
  readonly url: string;
  /** Optional HTTP headers (e.g., bearer token or tenant ID). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Transport name, default `"batch-http"`. */
  readonly name?: string;
  /** Optional per-transport minimum log level. */
  readonly level?: LogLevel;
  /** Optional per-transport formatter. */
  readonly format?: LogFormat;
  /** Flush immediately once this many records accumulate, default `50`. */
  readonly batchSize?: number;
  /** Periodic flush interval in milliseconds, default `2000`; `0` disables the timer. */
  readonly flushIntervalMs?: number;
  /** Maximum buffered records before dropping new entries, default `5000`. */
  readonly maxBufferSize?: number;
  /** Injectable `fetch` implementation for offline tests. */
  readonly fetch?: FetchLike;
  /** Callback invoked on background push errors or backpressure drops. */
  readonly onError?: (error: unknown) => void;
}

export class BatchHttpLogTransport implements LogTransport {
  readonly name: string;
  readonly level?: LogLevel;
  readonly format?: LogFormat;

  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #batchSize: number;
  readonly #maxBufferSize: number;
  readonly #fetch: FetchLike;
  readonly #onError: ((error: unknown) => void) | undefined;

  #buffer: string[] = [];
  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<void> | undefined;
  #closed = false;
  #droppedCount = 0;

  constructor(options: BatchHttpLogTransportOptions) {
    if (!options.url || options.url.trim().length === 0) {
      throw new LoggerConfigurationError("BatchHttpLogTransport requires a non-empty url.");
    }
    this.name = options.name ?? "batch-http";
    this.level = options.level;
    this.format = options.format;
    this.#url = options.url;
    this.#headers = {
      "content-type": "application/x-ndjson",
      ...options.headers,
    };
    this.#batchSize = options.batchSize ?? 50;
    this.#maxBufferSize = options.maxBufferSize ?? 5000;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#onError = options.onError;

    const flushIntervalMs = options.flushIntervalMs ?? 2000;
    if (flushIntervalMs > 0) {
      this.#timer = setInterval(() => {
        if (this.#buffer.length > 0 && !this.#closed) {
          void this.flush().catch((err) => this.#onError?.(err));
        }
      }, flushIntervalMs);
      // Never block normal process exit
      this.#timer.unref?.();
    }
  }

  get droppedCount(): number {
    return this.#droppedCount;
  }

  write(formatted: string, _entry: LogEntry): void {
    if (this.#closed) return;

    if (this.#buffer.length >= this.#maxBufferSize) {
      this.#droppedCount++;
      this.#onError?.(
        new LoggerTransportError(
          `BatchHttpLogTransport buffer limit (${this.#maxBufferSize}) exceeded; dropping log.`,
          { transport: this.name },
        ),
      );
      return;
    }

    this.#buffer.push(formatted);
    if (this.#buffer.length >= this.#batchSize) {
      void this.flush().catch((err) => this.#onError?.(err));
    }
  }

  async flush(): Promise<void> {
    if (this.#inFlight) {
      await this.#inFlight;
      if (this.#buffer.length === 0) return;
    }
    if (this.#buffer.length === 0) return;

    const run = this.#drain();
    this.#inFlight = run.finally(() => {
      this.#inFlight = undefined;
    });
    await this.#inFlight;
  }

  async close(): Promise<void> {
    if (this.#closed) {
      if (this.#inFlight) await this.#inFlight.catch(() => {});
      return;
    }
    this.#closed = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    await this.flush();
  }

  async #drain(): Promise<void> {
    while (this.#buffer.length > 0) {
      const batch = this.#buffer.splice(0, this.#batchSize);
      const body = `${batch.join("\n")}\n`;
      try {
        const res = await this.#fetch(this.#url, {
          method: "POST",
          headers: this.#headers,
          body,
        });
        if (!res.ok) {
          throw new LoggerTransportError(
            `Log collector returned HTTP ${res.status}.`,
            { transport: this.name },
          );
        }
      } catch (cause) {
        if (cause instanceof LoggerTransportError) throw cause;
        throw new LoggerTransportError("Failed to push log batch over HTTP.", {
          transport: this.name,
          cause,
        });
      }
    }
  }
}
```

:::info Error Isolation Guarantees

Inside `StructuredLogger`, if a custom transport's `write()` throws synchronously or returns a rejected `Promise`, the error is isolated and forwarded to `options.onError(error, "transport.<name>.write")` without affecting sibling transports or application code. When calling explicit `await logger.flush()` or `await logger.close()`, failures are wrapped in `LoggerTransportError` (or `AggregateError` if multiple transports fail) so shutdown hooks can surface them.

:::

---

## 2. Custom `LogFilter` (Sampling 10% of 2xx Access Logs)

`LogFilter` runs in **Stage 4 (before redaction, formatting, and I/O)**:

```ts
export type LogFilter = (entry: LogEntry) => LogEntry | undefined;
```

- Return the original `entry` (or a shallow-copied modified `LogEntry`) to keep processing.
- Return `undefined` to drop the record early and save CPU and disk I/O.

### Complete Runnable Demo: Keep 100% of Errors & Slow Requests, Sample 10% of Fast 2xx Logs

In high-QPS services, healthy `200 OK` access logs dominate storage costs. This filter keeps:

- **100%** of non-HTTP business and queue logs;
- **100%** of `4xx`/`5xx` responses and `warn`/`error` entries;
- **100%** of slow requests (`durationMs >= slowThresholdMs`, e.g., 500 ms);
- **10%** of fast `2xx`/`3xx` `http.request.completed` entries, tagging kept records with `sampled: true` and `sampleRate` so downstream dashboards can extrapolate true request counts.

```ts
import type { LogEntry, LogFilter } from "@sunx/logger";

export interface AccessSamplerOptions {
  /** Sampling ratio (0–1) for fast 2xx/3xx access logs, default `0.1` (10%). */
  readonly sampleRate?: number;
  /** Latency threshold in ms above which requests are always kept, default `500`. */
  readonly slowThresholdMs?: number;
  /** Injectable RNG for deterministic unit tests. */
  readonly random?: () => number;
}

export function createHttpAccessSamplerFilter(
  options: AccessSamplerOptions = {},
): LogFilter {
  const sampleRate = options.sampleRate ?? 0.1;
  const slowThresholdMs = options.slowThresholdMs ?? 500;
  const random = options.random ?? Math.random;

  return (entry: LogEntry): LogEntry | undefined => {
    // 1. Only sample completed HTTP access logs; always keep business events
    if (entry.event !== "http.request.completed") {
      return entry;
    }

    const status = typeof entry.context.status === "number" ? entry.context.status : 200;
    const durationMs = typeof entry.context.durationMs === "number" ? entry.context.durationMs : 0;

    // 2. Always keep 4xx/5xx, warn/error levels, and slow requests
    if (status >= 400 || entry.level === "warn" || entry.level === "error" || durationMs >= slowThresholdMs) {
      return entry;
    }

    // 3. Sample fast healthy responses
    if (random() >= sampleRate) {
      return undefined;
    }

    // Return a shallow copy with sampling metadata rather than mutating entry.context
    return {
      ...entry,
      context: {
        ...entry.context,
        sampled: true,
        sampleRate,
      },
    };
  };
}
```

Attach it with `filters: [createHttpAccessSamplerFilter({ sampleRate: 0.1, slowThresholdMs: 500 })]`.

---

## 3. Custom `LogFormat`, `LogSerializer` & `contextProviders`

### 3.1 Custom `LogFormat` (Reusing `buildFlatRecord` for Collision Safety)

`LogFormat` has signature `(entry: LogEntry) => string` (return the formatted line **without** a trailing newline; transports append `eol`).

Call the exported `buildFlatRecord(entry, collisionStrategy, collisionPrefix)` inside your formatter so you automatically inherit deterministic top-level ordering and full 9-field collision protection.

Here is a complete **`logfmtFormat()`** implementation:

```ts
import {
  buildFlatRecord,
  safeJsonStringify,
  type CollisionStrategy,
  type LogEntry,
  type LogFormat,
} from "@sunx/logger";

function formatLogfmtValue(value: unknown): string {
  if (typeof value === "string") {
    return /^[^\s="]+$/.test(value) && value.length > 0 ? value : safeJsonStringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  return safeJsonStringify(safeJsonStringify(value));
}

export function logfmtFormat(
  options: { readonly collisionStrategy?: CollisionStrategy; readonly collisionPrefix?: string } = {},
): LogFormat {
  const strategy = options.collisionStrategy ?? "prefix";
  const prefix = options.collisionPrefix ?? "ctx_";

  return (entry: LogEntry): string => {
    const flat = buildFlatRecord(entry, strategy, prefix);
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(flat)) {
      if (value === undefined) continue;
      pairs.push(`${key}=${formatLogfmtValue(value)}`);
    }
    return pairs.join(" ");
  };
}
```

### 3.2 Custom `LogSerializer` (Domain Entity Projection)

`LogSerializer` has signature `(value: unknown) => unknown` and runs in **Stage 3 (before filters and redaction)**, matched by top-level context key name.

- By default, the `"error"` key uses `serializeError` (which you can override via `serializers: { error: myErrorSerializer }`).
- Domain serializers let you log rich entities (such as an `Order` with 50 line items) as compact diagnostic summaries while still leaving sensitive fields to Stage 5 redaction:

```ts
import {
  createStructuredLogger,
  serializeRequest,
  serializeResponse,
  type LogSerializer,
} from "@sunx/logger";

interface OrderEntity {
  id: string;
  status: string;
  totalCents: number;
  items: readonly unknown[];
  customerPhone: string;
}

const serializeOrder: LogSerializer = (value) => {
  if (!value || typeof value !== "object") return value;
  const order = value as Partial<OrderEntity>;
  return {
    id: order.id,
    status: order.status,
    totalCents: order.totalCents,
    itemCount: Array.isArray(order.items) ? order.items.length : 0,
    // Still flows through Stage 5 redaction rules automatically
    phone: order.customerPhone,
  };
};

const logger = createStructuredLogger({
  serializers: {
    req: serializeRequest,
    res: serializeResponse,
    order: serializeOrder,
  },
});

const fullOrderEntity: OrderEntity = {
  id: "ord_2026",
  status: "paid",
  totalCents: 19900,
  items: [{ sku: "SKU-1", qty: 2 }],
  customerPhone: "13800138000",
};

logger.info("Order settled", { event: "order.settled", order: fullOrderEntity });
```

### 3.3 Custom `LogContextProvider` (Dynamic Runtime Context)

`LogContextProvider` has signature `() => LogContext | undefined`. It runs in Stage 2 only after an entry passes the Level Gate, takes precedence over `base` and `AsyncLocalStorage`, and holds **authoritative priority** for `traceId`, `spanId`, and `requestId`.

Alongside `createOtelLogContextProvider(trace)` from `@sunx/observability/otel`, you can write custom providers for live release channels, deployment regions, or external tracing libraries:

```ts
import { createStructuredLogger, type LogContextProvider } from "@sunx/logger";

let activeReleaseChannel = "stable";

const runtimeMetadataProvider: LogContextProvider = () => ({
  releaseChannel: activeReleaseChannel,
  region: Bun.env.DEPLOY_REGION ?? "local",
});

const logger = createStructuredLogger({
  contextProviders: [runtimeMetadataProvider],
});
```

---

## 4. Official Testing Helpers (`@sunx/logger/testing`)

`@sunx/logger/testing` exports two zero-boilerplate helpers built for `bun test`:

### 4.1 `createTestLogger()` for Unit & Integration Tests

`createTestLogger(options?)` returns `{ logger, memory }` configured with `level: "debug"`, `format: jsonFormat()`, and a `MemoryTransport`, making it effortless to assert structured events, redaction, and custom filters:

```ts
import { describe, expect, test } from "bun:test";
import { createTestLogger } from "@sunx/logger/testing";
import { createHttpAccessSamplerFilter } from "./access-sampler";

describe("structured logging behavior", () => {
  test("redacts secrets and captures structured events", () => {
    const { logger, memory } = createTestLogger();

    logger.info("User signed in", {
      event: "auth.signIn",
      password: "super-secret-password",
      userId: "u_1",
    });

    const hits = memory.findByEvent("auth.signIn");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.entry.context.password).toBe("[REDACTED]");
    expect(hits[0]!.entry.context.userId).toBe("u_1");
  });

  test("samples fast 2xx access logs while keeping 5xx and slow requests", () => {
    const rolls = [0.05, 0.9]; // 0.05 < 0.1 kept; 0.9 >= 0.1 dropped
    let idx = 0;

    const { logger, memory } = createTestLogger({
      filters: [
        createHttpAccessSamplerFilter({
          sampleRate: 0.1,
          slowThresholdMs: 500,
          random: () => rolls[idx++] ?? 0.99,
        }),
      ],
    });

    // Fast 200 #1 -> sampled in
    logger.info("GET /items 200", { event: "http.request.completed", status: 200, durationMs: 12 });
    // Fast 200 #2 -> sampled out
    logger.info("GET /items 200", { event: "http.request.completed", status: 200, durationMs: 15 });
    // Slow 200 -> always kept
    logger.info("GET /report 200", { event: "http.request.completed", status: 200, durationMs: 820 });
    // 500 error -> always kept
    logger.error("POST /pay 500", new Error("db down"), {
      event: "http.request.completed",
      status: 500,
      durationMs: 25,
    });

    expect(memory.size).toBe(3);
    expect(memory.entries[0]!.context.sampled).toBe(true);
    expect(memory.entries[1]!.context.durationMs).toBe(820);
    expect(memory.entries[2]!.context.status).toBe(500);
  });
});
```

### 4.2 `verifyLogTransportContract()` for Custom Transports

Run the official `verifyLogTransportContract(suiteName, createFixture)` suite against any custom `LogTransport` to automatically verify:

- Multi-level (`debug`, `info`, `warn`, `error` with `Error` objects) structured writes and clean `flush()` delivery;
- Idempotent repeated `close()` without throwing, and silent ignoring of writes after close.

Here is the contract test verifying our `BatchHttpLogTransport`:

```ts
import { verifyLogTransportContract } from "@sunx/logger/testing";
import { BatchHttpLogTransport } from "./batch-http-transport";

verifyLogTransportContract("BatchHttpLogTransport", () => {
  const receivedLines: string[] = [];

  const transport = new BatchHttpLogTransport({
    url: "https://collector.internal/v1/logs",
    batchSize: 2,
    flushIntervalMs: 0, // disable timer in tests; flush()/close() drives delivery deterministically
    fetch: async (_input, init) => {
      const text = String(init?.body ?? "");
      for (const line of text.split("\n")) {
        if (line.trim().length > 0) receivedLines.push(line);
      }
      return new Response(null, { status: 202 });
    },
  });

  return {
    transport,
    readLines: () => receivedLines,
  };
});
```

---

## 5. Error Codes (`LOGGER_ERROR_CODES`)

Error codes `SXL1000`–`SXL1999` belong exclusively to `@sunx/logger`. All error classes inherit from `LoggerError`, exposing a stable readonly `code` and underlying `cause`:

| Constant Key | Code | Error Class | Extra Properties | When Thrown |
|---|---|---|---|---|
| `LOGGER_ERROR_CODES.Configuration` | `SXL1000` | `LoggerConfigurationError` | `code`, `cause` | Invalid log level, empty file path, invalid `highWaterMark` / `maxBufferBytes` / `flushIntervalMs` / `rotate.*` / `maxEntries`, invalid `collisionStrategy` / `collisionPrefix` / `mask` / `sanitize`, or invalid `LoggerModule.forRoot()` / `forRootAsync()` options |
| `LOGGER_ERROR_CODES.Transport` | `SXL1001` | `LoggerTransportError` | `code`, `cause`, `transport?: string` | Transport I/O write, rotation, explicit `flush()` / `close()` failure, or `FileTransport` `maxBufferBytes` backpressure drop |
| `LOGGER_ERROR_CODES.Closed` | `SXL1002` | `LoggerClosedError` | `code`, `cause` | Restricted explicit operation attempted on a closed transport |

:::tip When Errors Throw vs When They Are Isolated

- **Never throw**: Regular `debug()`, `info()`, `warn()`, and `error()` calls strictly isolate all internal failures and never throw into business code.
- **Fail fast**: Invalid construction options throw `LoggerConfigurationError` (`SXL1000`) immediately at startup; explicit `await logger.flush()` / `await logger.close()` surface underlying I/O errors as `LoggerTransportError` (`SXL1001`) or an `AggregateError` across multiple failing transports.

:::
