---
title: Contract Testing
---

# Contract Testing

`@sunxjs/logger/testing` exports two zero-boilerplate helpers built for `bun test`:

| Extension Point | Exact Type Signature | Pipeline Stage | Common Use Cases |
|---|---|---|---|
| `LogFilter` | `(entry: LogEntry) => LogEntry \| undefined` | Stage 4 | Sample 2xx access logs, drop noisy events, dynamically enrich entries |
| `@sunxjs/logger/testing` | `createTestLogger()`, `verifyLogTransportContract()` | Unit / Contract Tests | Assert structured events & redaction, verify custom `LogTransport` compliance |

---

## 1. Custom `LogFilter` (Sampling 10% of 2xx Access Logs)

`LogFilter` runs in **Stage 4 (before redaction, formatting, and I/O)**:

```ts
export type LogFilter = (entry: LogEntry) => LogEntry | undefined;
```

- Return the original `entry` (or a shallow-copied modified `LogEntry`) to keep processing.
- Return `undefined` to drop the record early and save CPU and disk I/O.

### Complete Example: Keep 100% of Errors & Slow Requests, Sample 10% of Fast 2xx Logs

In high-QPS services, healthy `200 OK` access logs dominate storage costs. This filter keeps:

- **100%** of non-HTTP business and queue logs;
- **100%** of `4xx`/`5xx` responses and `warn`/`error` entries;
- **100%** of slow requests (`durationMs >= slowThresholdMs`, e.g., 500 ms);
- **10%** of fast `2xx`/`3xx` `http.request.completed` entries, tagging kept records with `sampled: true` and `sampleRate` so downstream dashboards can extrapolate true request counts.

```ts
import type { LogEntry, LogFilter } from "@sunxjs/logger";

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

## 2. `createTestLogger()` for Unit & Integration Tests

`createTestLogger(options?)` returns `{ logger, memory }` configured with `level: "debug"`, `format: jsonFormat()`, and a `MemoryTransport`, making it effortless to assert structured events, redaction, and custom filters:

```ts
import { describe, expect, test } from "bun:test";
import { createTestLogger } from "@sunxjs/logger/testing";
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

---

## 3. `verifyLogTransportContract()` for Custom Transports

Run the official `verifyLogTransportContract(suiteName, createFixture)` suite against any custom `LogTransport` to automatically verify:

- Multi-level (`debug`, `info`, `warn`, `error` with `Error` objects) structured writes and clean `flush()` delivery;
- Idempotent repeated `close()` without throwing, and silent ignoring of writes after close.

Here is the contract test verifying the custom `BatchHttpLogTransport` (see [Custom Transports & Formatters](./custom-extensions)):

```ts
import { verifyLogTransportContract } from "@sunxjs/logger/testing";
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

## Next Steps

- [Custom Transports & Formatters](./custom-extensions) — Build custom `LogTransport` and `LogFormat` plugins.
- [Error Hierarchy](./errors) — Review `LoggerError` subclasses and error isolation guarantees.
