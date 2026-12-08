# Performance & Benchmarks

Sunx achieves high throughput and low memory overhead without sacrificing readability by following two engineering rules: **never defer to request time what can be compiled at startup**, and **eliminate avoidable heap allocations, Promises, and syscalls on every hot path**. This page breaks down the architectural optimizations across packages, verified benchmark measurements, and a practical production tuning checklist.

## 1. Zero Reflection & AOT Dependency Graph (`@sunx/core`)

Conventional Node.js DI frameworks rely on `reflect-metadata` to inspect decorator metadata and walk module trees dynamically at runtime. `@sunx/core` eliminates that overhead completely:

- **Ahead-of-time graph compilation**: `ModuleCompiler` resolves module visibility boundaries, cycle checks, and scope constraints (preventing Singletons from capturing Scoped providers) once during `app.init()`. No module-tree traversal happens on hot lookups.
- **Zero-Promise synchronous hot path**: `app.get(token)` reads directly from monomorphic `InstanceEntry` slots (fixed 3-field shape `{ state, value, promise }` optimized for JavaScriptCore inline caches) with zero microtasks and zero Promise allocations.
- **On-demand allocations**: Zero-dependency providers share a single `EMPTY_ARGS` array; `pending` creation Sets in scopes are lazily allocated only when async factories execute; `owned` teardown lists only track instances that actually implement `dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()`, preventing unbounded memory growth from high-frequency stateless Transients.

### Verified `@sunx/core` Benchmarks

Environment: **Bun 1.4.4** · **Intel Core i5-13400** (16 logical CPUs) · median of 5 samples after warmup (`packages/core/bench/core.bench.ts`; reproduce via `bun run bench`):

| Benchmark | Throughput (median) | Notes |
|---|---:|---|
| Singleton hot `get()` (`app.get`) | **231M ops/s** | Direct monomorphic slot hit, zero Promise, zero alloc |
| 100-provider sync `get()` | **127M ops/s** | O(1) `Map` lookup across 100 distinct tokens |
| 1,000-provider sync `get()` | **115M ops/s** | Nearly flat scaling at 10× provider count |
| Singleton hot `resolve()` (`await app.resolve`) | **29.7M ops/s** | Approaches raw `await Promise.resolve()` ceiling |
| `EventBus.emit()` (10 listeners) | **27.4M ops/s** | Flat listener dispatch with isolated exception handling |

## 2. Zero-JS-Router HTTP Pipeline & Low-Alloc Context (`@sunx/http`)

`@sunx/http` delivers full DI, middleware composition, Standard Schema validation, and graceful draining while staying within touching distance of raw `Bun.serve`:

- **Native `Bun.serve` route compilation**: At bootstrap, all discovered controllers and global prefixes compile directly into `Bun.serve({ routes })`. Route matching and `:param` extraction execute inside Bun's native Zig/C++ router with **zero JavaScript radix-tree routing overhead**.
- **Synchronous fast path (`route.fast`)**: Routes without middleware, validation schemas, or `@Sse` invoke synchronous handlers directly and return `Response` immediately — skipping async wrapper Promises and timeout timers altogether. JSON/text responses without custom `responseHeaders` reuse constant header maps instead of allocating empty `Headers` objects.
- **Lazy `RequestContext`**: `query` (lightweight `?`/`#` string slicing instead of `new URL()`), `cookies`, `ip`, `state`, `scope`, and `AbortController` are created only on first access; static routes share a frozen `EMPTY_PARAMS` object.
- **Zero-Promise `RequestTracker` & shared 250ms timeout wheel**: Active async requests are tracked in a single `Set` (no per-request Promise or handle closure). Sub-second timeouts (`< 1000ms`) use a precise `.unref()` `setTimeout`, whereas standard timeouts (`>= 1000ms`, default `30_000ms`) register into a shared set swept by a **single `.unref()` 250ms `setInterval`** — eliminating per-request timer creation and cancellation churn under load.
- **Passive `ctx.onAbort()`**: Subscribing to request cancellation does **not** allocate an `AbortController`; it attaches at most one listener to `request.signal` and detaches it immediately once the last callback unsubscribes.
- **Zero-clone `decodeBody()`**: Request body validation consumes `request` directly by default, avoiding the 2–3× memory copy overhead of `request.clone()`. Cloning happens only when a route explicitly opts in with `preserveRawBody: true` (e.g., webhook HMAC signature verification).
- **In-place `CookieJar.apply()`**: Incoming `Cookie` headers are parsed lazily on first read; outgoing `Set-Cookie` headers are appended directly to `response.headers` in place, falling back to cloning `Headers` only if the returned response has immutable headers.

### Verified `@sunx/http` Benchmarks vs. Native `Bun.serve`

Environment: **Bun 1.4.4** · **Intel Core i5-13400** · **oha 1.15.0** · local loopback HTTP/1.1 keep-alive · 5 samples × 1.5s (1s warmup, interleaved rotation across frameworks, measured as paired ratio against native `Bun.serve` within the same run; full report in `packages/http/bench/RESULTS.md`, reproducible via `bun run bench:http`):

| Workload | Concurrency `c = 10` (vs `Bun.serve`) | Concurrency `c = 50` (vs `Bun.serve`) | Key Factor |
|---|---:|---:|---|
| GET JSON | **99%** | **101%** | Sync fast path eliminates extra Promises |
| GET route params (`/users/:id`) | **100%** | **99%** | Native Bun router extracts params directly |
| POST JSON | **100%** | **99%** | Zero-clone direct body read |
| GET + 3 middleware | **92%** | **97%** | Full `HttpMiddleware` `next()` onion chain & header writes |

:::info Benchmark Fairness Notes

To match native `Bun.serve` and frameworks without default request timers, `@sunx/http` ran with `timeout: 0`. All handlers returned identical minimal JSON payloads with no database or network I/O, isolating pure framework overhead.

:::

## 3. O(1) Cache Eviction & L1 Fast Path (`@sunx/cache`)

- **Strict O(1) `MemoryStore` eviction**: `MemoryStore` uses `Map` insertion order for O(1) LRU promotion (`delete + set`) and tracks `#expirableCount`:
  - When `#expirableCount === 0` (no TTL entries), reads and writes make zero clock calls and full-capacity writes immediately evict the LRU head in O(1).
  - When TTL entries exist, full-capacity eviction inspects at most `EVICTION_SWEEP_LIMIT = 64` oldest entries to reclaim expired items first, then falls back to evicting the LRU head — guaranteeing **O(1)** steady-state writes rather than degrading into O(N) full scans.
- **L1 `getOrSet()` fast path**: When an L1 store is active and no Singleflight is currently running for the target key (`!this.#singleflight?.has(target)`), `getOrSet()` reads L1 directly and returns on hit — completely bypassing `Singleflight`, `AsyncLocalStorage`, and `KeyToken` generational bookkeeping.
- **Single-clock batch operations**: `mget`, `mset`, `mdel`, and `getWithTtl` read `performance.now()` at most once per batch; `Cache.getKeysByPattern()` skips redundant glob re-checks and Set deduplication when backed by native `MemoryStore.keys()`.

## 4. Low-Overhead Structured Logging (`@sunx/logger`)

`@sunx/logger` optimizes every stage of its 7-step logging pipeline so filtered logs cost virtually nothing and active logs stay GC-friendly:

- **Zero-alloc Level Gate**: Stage 1 checks `state.closed`, `transports.length === 0`, precomputed `minTransportWeight` (lowest enabled weight across all attached transports), and per-package `packageLevels` **before** touching `AsyncLocalStorage`, invoking `contextProviders`, allocating a `LogEntry`, or running the sanitizer. Filtered `debug` calls exit immediately with zero heap allocations.
- **Pre-merged static context & `__proto__`-only `Object.defineProperty`**: `base` and `child()` contexts are merged eagerly when creating a child logger. Internally, `setProp()` uses direct property assignment (`target[key] = value`) to keep JavaScriptCore fast-property inline caches hot, falling back to `Object.defineProperty` **only when `key === "__proto__"`** to prevent prototype pollution.
- **Single-pass sanitizer with lazy `WeakSet`**: `createSanitizer()` performs redaction, truncation, and ancestor cycle detection in one DFS pass. Primitive, `Date`, `RegExp`, `URL`, and binary leaf values never allocate a `WeakSet`; lowercase ASCII keys hit `fieldSet` in O(1) via a regex-free char-code check.
- **Amortized CSPRNG pool**: W3C `traceId` (16 bytes) and `spanId` (8 bytes) slice bytes from a shared 4 KiB (`4096`-byte) `Uint8Array` refilled via `crypto.getRandomValues` (~170 HTTP requests per refill) and encoded through a precomputed 256-entry `HEX_TABLE`.
- **Midnight-boundary cached `FileTransport`**: Daily rotation caches the active `DayWindow` (`startMs <= ts < nextBoundaryMs`), turning per-log day checks into integer comparisons rather than `Date` string formatting. Writes coalesce across microtasks up to `highWaterMark` (64 KiB) with `maxBufferBytes` (16 MiB) backpressure protection.

## 5. Atomic Lua Queue & Low-Syscall Local Storage

### `@sunx/queue` (`RedisQueueDriver`)

- **Pre-hashed `EVALSHA` execution**: SHA-1 digests for `PROMOTE_DELAYED_LUA`, `START_JOB_LUA`, and `ACK_JOB_LUA` are computed once at module load. Commands issue `EVALSHA` first to save script bandwidth and transparently fall back to `EVAL` on `NOSCRIPT`.
- **2-RTT atomic job lifecycle**:
  1. **RTT 1 (`START_JOB_LUA`)**: Atomically fetches the job Hash entry, increments `attempt`, marks status `active`, persists updated JSON, and bumps `active` stats (or auto-`XACK`/`XDEL`s orphaned entries).
  2. **RTT 2 (`ACK_JOB_LUA`)**: Atomically updates or deletes (`removeOnComplete`) the job Hash, evicts overflow/expired terminal records via the bounded completed ZSET (`maxCompletedJobs` & `completedJobTtlMs`), updates counters, and executes `XACK` + `XDEL`.

### `@sunx/storage` (`LocalStorageDriver`)

- **Cached root `realpath` & minimal symlink checks**: The resolved root `#realRoot` is cached after first access. Path traversal validation walks segments using `lstat` and calls `realpath` **only when a segment is actually a symbolic link**, cutting redundant syscalls on regular files.
- **Prefix-jumping, early-stop `list()`**: `#resolveListStartDir` jumps straight to the deepest static directory implied by `prefix`; directory entries are sorted lexicographically with cursor skipping, `delimiter` folder collapsing, and immediate early stop once `limit` entries are collected — avoiding full-tree `stat()`. Object `etag` is computed in O(1) from `size` and `mtimeMs` instead of hashing large files.

## 6. Practical Production Tuning Checklist

Review these capacity and timeout knobs before shipping to production to keep memory bounded and shutdowns deterministic under load:

| Subsystem | Key Options | Defaults | Production Guidance |
|---|---|---|---|
| **HTTP Timeouts & Body Limits** | `HttpModuleOptions.timeout`, `server.idleTimeout`, `server.maxRequestBodySize` | `timeout: 30_000`ms | Override long-running upload/export routes with per-route `timeoutMs` rather than raising the global timeout; always cap `maxRequestBodySize` |
| **Graceful Shutdown Budget** | `shutdown.drainDelay`, `shutdown.timeout`, `ApplicationOptions.closeTimeout` | `drainDelay: 0`, `shutdown.timeout: 10_000`ms | Enforce **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**; set `drainDelay` to `3_000`–`5_000`ms on Kubernetes so load balancers stop routing before listeners close |
| **In-Memory Cache Bounds** | `MemoryStore` `maxEntries`, `sweepIntervalMs`; multi-level `localBackfillTtl` | `maxEntries: 10_000`, `sweepIntervalMs: 0` | Size `maxEntries` to your average entry footprint; enable periodic `sweepIntervalMs` (e.g., `60_000`ms) if caching large payloads with short TTLs |
| **Idempotency & Rate-Limit Bounds** | `MemoryIdempotencyStore.maxEntries`, `MemoryRateLimitStore.maxKeys` | `10_000` each | Prefer `@sunx/idempotency/redis` and `@sunx/resilience/redis` across multi-replica deployments; tune in-memory caps tightly for single-instance services |
| **Redis Queue Retention** | `RedisQueueDriver` `removeOnComplete`, `maxCompletedJobs`, `completedJobTtlMs`, `maxDeadLetters` | `removeOnComplete: false`, `maxCompletedJobs: 10_000`, `completedJobTtlMs: 86_400_000`, `maxDeadLetters: 10_000` | Enable `removeOnComplete: true` on high-throughput queues that do not query finished jobs via `getJob()`; otherwise tighten `maxCompletedJobs` and `completedJobTtlMs` to cap Redis RAM |
| **File Logging & Backpressure** | `FileTransport` `rotate.maxSize`, `rotate.daily`, `rotate.maxFiles`, `highWaterMark`, `maxBufferBytes` | `highWaterMark: 64 KiB`, `maxBufferBytes: 16 MiB` | Prefer `ConsoleTransport` in containerized stdout-collector environments; for disk logs, set `maxSize` (e.g. `"50mb"`), `daily: true`, and `maxFiles` (e.g. `14`) together and wire `onError` alerts |
| **Prometheus Cardinality Guard** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` unbounded | Always set `maxSeries` (e.g. `10_000`–`50_000`) in production to prevent high-cardinality label OOMs; override `histogramBuckets` for byte-size metrics such as `storage.operation.bytes` |
