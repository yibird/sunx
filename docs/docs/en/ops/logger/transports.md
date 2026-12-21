---
title: Transports & Log Rotation
---

# Transports & Log Rotation

`@sunxjs/logger` ships with 4 built-in transports (`LogTransport`). Every transport accepts its own `name`, `level`, and `format`—so **a single logger instance can print pretty-colored `debug` logs to your terminal, write full `info+` NDJSON to a rotating app file, and route `error` logs to a dedicated alert file simultaneously**.

| Transport | Destination | Default `name` | Async Flush | Typical Use Case |
|---|---|---|---|---|
| `ConsoleTransport` | `process.stdout` / `process.stderr` (or custom streams) | `"console"` | No (direct stream write) | 12-Factor container stdout/stderr, local pretty terminal |
| `FileTransport` | Local disk file (append + rotation + retention cleanup) | `"file"` | Yes (microtask batching + serialized drain) | Host / persistent-volume production logs, separate error log file |
| `StreamTransport` | Web `WritableStream` or Node/Bun writable stream | `"stream"` | Depends on stream | Custom pipes, Unix sockets, gzip streams, sidecar collectors |
| `MemoryTransport` | In-memory array / bounded ring buffer | `"memory"` | No (zero I/O) | Unit test assertions, admin debug panel showing recent logs |

---

## 1. `ConsoleTransport` (stdout & stderr)

`ConsoleTransport` follows the 12-Factor convention: `debug` / `info` / `warn` go to `process.stdout`, while `error` goes to `process.stderr` (customizable via `stderrLevels`). It writes directly to the underlying streams, avoiding extra quoting or formatting added by `console.log()`.

### Options (`ConsoleTransportOptions`)

| Option | Type | Default | Description |
|---|---|---|---|
| `name` | `string` | `"console"` | Transport name reported in `onError(err, "transport.<name>.write")` |
| `level` | `LogLevel` | Inherits logger | Per-transport minimum log level |
| `format` | `LogFormat` | Inherits logger | Per-transport formatter (e.g. `prettyFormat()` in dev, `jsonFormat()` in prod) |
| `stdout` | `ConsoleWritable` | `process.stdout` | Custom standard output stream (any object implementing `write(chunk: string)`) |
| `stderr` | `ConsoleWritable` | `process.stderr` | Custom standard error stream |
| `stderrLevels` | `readonly ActiveLogLevel[]` | `["error"]` | Levels routed to `stderr` (e.g. `["warn", "error"]`) |

### Example: Pretty Terminal in Dev, Flat NDJSON in Production

```ts
import { ConsoleTransport, createStructuredLogger, jsonFormat, prettyFormat } from "@sunxjs/logger";

const isProd = Bun.env.NODE_ENV === "production";

const consoleTransport = new ConsoleTransport({
  name: "stdout",
  // Emit info+ in production; enable debug locally for fast troubleshooting
  level: isProd ? "info" : "debug",
  // Flat NDJSON for Fluent Bit / Loki in production; colored terminal output in dev
  format: isProd ? jsonFormat() : prettyFormat({ colors: true, timestampFormat: "time" }),
  // Route both warn and error to stderr for container log collectors
  stderrLevels: ["warn", "error"],
});

const logger = createStructuredLogger({
  level: isProd ? "info" : "debug",
  transports: [consoleTransport],
});
```

---

## 2. `FileTransport` (Production Rotating File Transport)

`FileTransport` is engineered for high-throughput production services with four built-in safeguards:

1. **Non-blocking hot path**: `write()` only pushes formatted text into an in-memory queue and coalesces multiple writes within the same event-loop tick via `queueMicrotask`. When the buffer reaches `highWaterMark` (default 64 KiB) or `flushIntervalMs` elapses (default `1000`ms, `.unref()`ed so it never blocks process exit), a **single serialized drain loop** writes safely to disk.
2. **Backpressure guard (`maxBufferBytes`)**: If disk I/O stalls, the in-memory queue cannot grow unbounded and OOM the process. Once `maxBufferBytes` (default 16 MiB, must be `>= highWaterMark`) is exceeded, new entries are dropped, `transport.droppedCount` increments, and a `LoggerTransportError` is reported to `onError`.
3. **Append mode & Windows-safe rotation**: Opens the active file in `"a"` mode so restarts never truncate existing logs. Before rotating, it **closes the active `FileHandle` prior to `rename()`**, eliminating Windows file-lock rename errors. On first indexed rotation, it scans existing archive indices once instead of probing linearly with `stat()`.
4. **Size/daily rotation & retention cleanup**: Supports size limits (`maxSize` as integer bytes or `"512kb"` / `"50mb"` / `"1gb"`, plus exported `parseByteSize()`), daily boundaries (`daily: true` + `timezone: "local" | "utc"` with cached day-boundary timestamps), and `maxFiles` oldest-first archive pruning.

### Options (`FileTransportOptions` & `FileRotateOptions`)

| Option | Type | Default | Description |
|---|---|---|---|
| `path` | `string` | **Required** | Active log file path (e.g. `"./logs/app.log"`) |
| `name` | `string` | `"file"` | Transport name |
| `level` | `LogLevel` | Inherits logger | Per-transport minimum level (e.g. `"error"` for a dedicated alert log) |
| `format` | `LogFormat` | Inherits logger | Per-transport formatter (`jsonFormat()` strongly recommended for disk files) |
| `highWaterMark` | `number` | `65536` (64 KiB) | Buffer byte threshold that triggers an immediate async flush |
| `maxBufferBytes` | `number` | `16777216` (16 MiB) | Hard memory cap for backpressure; must be `>= highWaterMark` |
| `flushIntervalMs` | `number` | `1000` | Periodic flush interval in ms; set `0` to disable the timer |
| `mkdir` | `boolean` | `true` | Automatically create parent directories recursively |
| `rotate` | `FileRotateOptions` | `undefined` (no rotation) | Rotation settings (see below) |
| `onError` | `(error: unknown) => void` | `undefined` | Callback for async write/rotation failures or backpressure drops |

`FileRotateOptions`:

| Option | Type | Default | Description |
|---|---|---|---|
| `maxSize` | `number \| ByteSize` | `undefined` | Max active file size as integer bytes or `"512kb"` / `"50mb"` / `"1gb"` |
| `daily` | `boolean` | `false` | Rotate automatically when crossing midnight |
| `timezone` | `"local" \| "utc"` | `"local"` | Timezone used for daily boundary detection and archive naming |
| `maxFiles` | `number` | `undefined` (keep all) | Maximum historical archives to retain (excluding the active file); oldest pruned first |

### Example: Multi-Destination Routing (Full App Log + Error-Only Log + Stdout)

```ts
import {
  ConsoleTransport,
  createStructuredLogger,
  FileTransport,
  jsonFormat,
  parseByteSize,
} from "@sunxjs/logger";

// Share one jsonFormat reference across transports so Stage 6 serializes each entry only once!
const sharedJson = jsonFormat();

// 1. Full application log: rotate at 50 MB or UTC midnight, retain 14 archives
const appFile = new FileTransport({
  name: "app-file",
  path: "./logs/app.log",
  format: sharedJson,
  highWaterMark: 64 * 1024,          // Flush immediately once buffer hits 64 KiB
  maxBufferBytes: 16 * 1024 * 1024,  // Drop new entries above 16 MiB to prevent OOM
  flushIntervalMs: 1000,             // Flush at least every 1 second (timer is unref'd)
  mkdir: true,                       // Recursively create ./logs if missing
  rotate: {
    maxSize: "50mb",
    daily: true,
    timezone: "utc",
    maxFiles: 14,
  },
  onError: (err) => console.error("[app-file] transport error:", err),
});

// 2. Dedicated error log: capture errors only and keep 30 archives for auditing
const errorFile = new FileTransport({
  name: "error-file",
  level: "error",                    // Only emit error entries
  path: "./logs/error.log",
  format: sharedJson,                // Reuses cached JSON string from sharedJson
  rotate: {
    maxSize: parseByteSize("20mb"),
    daily: true,
    timezone: "utc",
    maxFiles: 30,
  },
});

const logger = createStructuredLogger({
  level: "info",
  base: { service: "order-api" },
  transports: [
    new ConsoleTransport({ name: "stdout", format: sharedJson }),
    appFile,
    errorFile,
  ],
});

// Monitor backpressure drops via the read-only counter
console.log("Dropped count:", appFile.droppedCount);
```

---

## 3. `StreamTransport` (Web & Node Writable Streams)

`StreamTransport` supports both standard Web `WritableStream<string | Uint8Array>` and Node/Bun writable streams (anything with `write()`, plus optional `flush()` / `end()` / `close()`).

### Options (`StreamTransportOptions`)

| Option | Type | Default | Description |
|---|---|---|---|
| `stream` | `WritableStream<string \| Uint8Array> \| NodeWritableLike` | **Required** | Target writable stream (e.g. gzip stream, socket, child process stdin) |
| `name` | `string` | `"stream"` | Transport name |
| `level` | `LogLevel` | Inherits logger | Per-transport minimum level |
| `format` | `LogFormat` | Inherits logger | Per-transport formatter |
| `encodeUtf8` | `boolean` | `false` | Encode formatted strings to UTF-8 `Uint8Array` via `TextEncoder` before writing |
| `ownsStream` | `boolean` | `false` | Close the underlying stream during `close()`; defaults to `false` to protect shared streams |

```ts
import { StreamTransport, jsonFormat } from "@sunxjs/logger";

const streamTransport = new StreamTransport({
  name: "gzip-pipe",
  stream: customWritableStream,
  format: jsonFormat(),
  encodeUtf8: true,  // Enable when downstream stream expects binary Uint8Array chunks
  ownsStream: true,  // Transport exclusively owns this stream and closes it on shutdown
});
```

---

## 4. `MemoryTransport` (In-Memory Buffer & Test Assertions)

`MemoryTransport` captures both raw `LogEntry` objects and formatted strings with zero I/O. Use it in unit tests or with `maxEntries` as a bounded ring buffer (e.g. exposing recent logs on an internal `/debug/recent-logs` endpoint).

### Members & Methods

| Member | Type / Signature | Description |
|---|---|---|
| `new MemoryTransport({ maxEntries?, name?, level?, format? })` | Constructor | Omit `maxEntries` for unbounded capture; set a positive integer to evict oldest records |
| `records` | `readonly CapturedLogRecord[]` | Captured `{ entry: LogEntry, formatted: string }` pairs |
| `entries` | `readonly LogEntry[]` | All captured structured `LogEntry` objects |
| `lines` | `readonly string[]` | All captured formatted log lines |
| `size` | `number` | Current number of buffered records |
| `findByEvent(event)` | `(event: string) => readonly CapturedLogRecord[]` | Filter records by exact `entry.event` |
| `findByLevel(level)` | `(level: ActiveLogLevel) => readonly CapturedLogRecord[]` | Filter records by log level |
| `clear()` | `() => void` | Clear all buffered records |

```ts
import { createStructuredLogger, MemoryTransport } from "@sunxjs/logger";

// Keep only the latest 500 log records in memory
const ringBuffer = new MemoryTransport({ maxEntries: 500 });

const logger = createStructuredLogger({
  level: "info",
  transports: [ringBuffer],
});

logger.info("Order created", { event: "order.created", orderId: "ord_1" });

const created = ringBuffer.findByEvent("order.created");
const errors = ringBuffer.findByLevel("error");
console.log(created.length, errors.length, ringBuffer.size);
```

---

## Next Steps

- [Redaction & Sanitization](./redaction) — Configure built-in secret masking, wildcard paths, custom `censor`, and structural caps.
- [Custom Serializers](./serializers) — Use built-in `serializeError` / `serializeRequest` / `serializeResponse` and domain entity projectors.
- [Distributed Tracing & ALS Context](./tracing-and-context) — Propagate `traceId`, `spanId`, and `requestId` across HTTP, Queue, Schedule, Email, and OpenTelemetry.
- [Custom Transports & Formatters](./custom-extensions) — Build custom `LogTransport` and `LogFormat` plugins.
