---
title: Custom Transports & Formatters
---

# Custom Transports & Formatters

`@sunxjs/logger` defines minimal, orthogonal TypeScript contracts for log delivery and formatting. Whether you want to batch-ship NDJSON to Loki, Vector, or ClickHouse, or render `logfmt`, you can plug directly into the pipeline without forking the logger.

| Extension Point | Exact Type Signature | Pipeline Stage | Common Use Cases |
|---|---|---|---|
| `LogTransport` | `{ name?, level?, format?, write(formatted, entry), flush?(), close?() }` | Stage 7 | Batch HTTP delivery to Loki / Vector / Datadog, Kafka / ClickHouse ingestion |
| `LogFormat` | `(entry: LogEntry) => string` | Stage 6 | `logfmt`, Syslog, CloudEvents, or custom compliance wire formats |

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

### 1.2 Complete Example: `BatchHttpLogTransport`

`BatchHttpLogTransport` buffers flat NDJSON lines and `POST`s them in batches to Vector, Loki, or an HTTP ingestion gateway. It supports injectable `fetch` for offline unit testing, serialized draining, backpressure tracking, and idempotent shutdown:

```ts
import type { LogLevel } from "@sunxjs/core";
import {
  LoggerConfigurationError,
  LoggerTransportError,
  type LogEntry,
  type LogFormat,
  type LogTransport,
} from "@sunxjs/logger";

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

## 2. Custom `LogFormat` (Reusing `buildFlatRecord` for Collision Safety)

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
} from "@sunxjs/logger";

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

---

## Next Steps

- [Custom Serializers](./serializers) — Author custom domain entity projection serializers.
- [Error Hierarchy](./errors) — Understand `LoggerConfigurationError`, `LoggerTransportError`, `LoggerClosedError`, and error isolation guarantees.
- [Contract Testing](./testing) — Verify custom `LogTransport` compliance in one line with `verifyLogTransportContract()`.
