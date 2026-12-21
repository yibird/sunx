---
title: Error Hierarchy
---

# Error Hierarchy

All `@sunxjs/logger` errors inherit from `LoggerError` and preserve the underlying `cause`:

| Error Class | Extra Properties | When Thrown |
|---|---|---|
| `LoggerConfigurationError` | `cause?` | Invalid log level, empty file path, invalid `highWaterMark` / `maxBufferBytes` / `flushIntervalMs` / `rotate.*` / `maxEntries`, invalid `collisionStrategy` / `collisionPrefix` / `mask` / `sanitize`, or invalid `LoggerModule.forRoot()` / `forRootAsync()` options |
| `LoggerTransportError` | `cause?`, `transport?: string` | Transport I/O write, rotation, explicit `flush()` / `close()` failure, or `FileTransport` `maxBufferBytes` backpressure drop |
| `LoggerClosedError` | `cause?` | Restricted explicit operation attempted on a closed transport |

:::tip When Errors Throw vs When They Are Isolated

- **Never throw**: Regular `debug()`, `info()`, `warn()`, and `error()` calls strictly isolate all internal failures and never throw into business code.
- **Fail fast**: Invalid construction options throw `LoggerConfigurationError` immediately at startup; explicit `await logger.flush()` / `await logger.close()` surface underlying I/O errors as `LoggerTransportError` or an `AggregateError` across multiple failing transports.

:::

---

## Next Steps

- [Custom Transports & Formatters](./custom-extensions) — Throw `LoggerConfigurationError` and `LoggerTransportError` properly inside custom transports.
- [Contract Testing](./testing) — Validate structured logging and transport contracts with `@sunxjs/logger/testing`.
