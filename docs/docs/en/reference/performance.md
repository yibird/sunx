# Performance & Benchmarks

Sunx achieves high throughput and low memory overhead without sacrificing readability by following two engineering rules: **never defer to request time what can be compiled at startup**, and **eliminate avoidable heap allocations, Promises, and syscalls on every hot path**. This page breaks down the architectural optimizations across packages, verified benchmark measurements, and a practical production tuning checklist.

## 1. Zero Reflection & AOT Dependency Graph (`@sunxjs/core`)

Conventional Node.js DI frameworks rely on `reflect-metadata` to inspect decorator metadata and walk module trees dynamically at runtime. `@sunxjs/core` eliminates that overhead completely:

- **Ahead-of-time graph compilation**: `ModuleCompiler` resolves module visibility boundaries, cycle checks, and scope constraints (preventing Singletons from capturing Scoped providers) once during `app.init()`. No module-tree traversal happens on hot lookups.
- **Zero-Promise synchronous hot path**: `app.get(token)` reads directly from monomorphic `InstanceEntry` slots (fixed 3-field shape `{ state, value, promise }` optimized for JavaScriptCore inline caches) with zero microtasks and zero Promise allocations.
- **On-demand allocations**: Zero-dependency providers share a single `EMPTY_ARGS` array; `pending` creation Sets in scopes are lazily allocated only when async factories execute; `owned` teardown lists only track instances that actually implement `dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()`, preventing unbounded memory growth from high-frequency stateless Transients.

### Verified `@sunxjs/core` Benchmarks

Environment: **Bun 1.4.4** · **Intel Core i5-13400** (16 logical CPUs) · median of 5 samples after warmup (`packages/core/bench/core.bench.ts`; reproduce via `bun run bench`):

| Benchmark | Throughput (median) | Notes |
|---|---:|---|
| Singleton hot `get()` (`app.get`) | **231M ops/s** | Direct monomorphic slot hit, zero Promise, zero alloc |
| 100-provider sync `get()` | **127M ops/s** | O(1) `Map` lookup across 100 distinct tokens |
| 1,000-provider sync `get()` | **115M ops/s** | Nearly flat scaling at 10× provider count |
| Singleton hot `resolve()` (`await app.resolve`) | **29.7M ops/s** | Approaches raw `await Promise.resolve()` ceiling |
| `EventBus.emit()` (10 listeners) | **27.4M ops/s** | Flat listener dispatch with isolated exception handling |

## 2. Segment Trie Routing & Low-Alloc HTTP Pipeline (`@sunxjs/http`)

`@sunxjs/http` consolidates its core runtime into 13 cohesive modules while preserving full DI, onion middleware, Standard Schema validation, and graceful draining — keeping request overhead close to raw `Bun.serve`:

- **Two-tier routing: Bun's native route table + JS Segment Trie**: At startup, canonical ASCII static paths and `:param` paths that do not overlap any other dynamic route of the same method are registered directly in `Bun.serve({ routes })`, so Bun's native (Rust) router performs matching and parameter extraction and the request never touches JS `request.url` reads, path slicing, or matching. Overlapping params, `*` wildcards, non-ASCII paths, and method mismatches (such as HEAD served by a GET handler) fall back to `fetch` and the JS matcher. On the JS side, static routes use per-method `Map` tables and dynamic routes use a per-method Segment Trie (shared `Int32Array` segment offsets, single-child `onlyKey` direct compare), **111.5×–152.4×** faster than linear scanning at 2,500 dynamic routes. `native-routes.property.test.ts` guarantees both tiers agree 100% with `app.inject()` / `server.fetch()` on precedence, decoding, HEAD, and draining.
- **Three-tier specialized native handlers, `#private`-free FTL escape analysis, & single-slot fused middleware**: At startup, routes compile into dedicated native handler tiers (Tier 1 zero-arg routes invoke `rawHandler.call(controller)` directly without `RequestContext` or wrapper closures; Tier 2 routes split sync handlers and `AsyncFunction` handlers into distinct `FunctionExecutable`s to eliminate JSC inline-cache polymorphism — sync routes inline `ctx._bag === undefined` close while `AsyncFunction` routes skip `try/catch` and `instanceof Response`, settling via route-local `Tier2SettleSlot` pools with inline counter decrement; untimed Tier 3 middleware routes fuse `ChainSlot` and `AsyncSettleSlot` into a single route-local `FusedChainSlot`, specializing `AsyncFunction` steps to omit redundant `try/catch` / `Promise.resolve` and invoking direct controller terminals without intermediate closures). All hot-path internal classes (`RequestContext`, `HandlerInput`, `HttpDispatcher`, `RequestTracker`, `RequestSettlement`) use plain monomorphic inline fields instead of ES `#private` fields and private-brand checks, moving optional `params`/`remoteAddress` overrides into the lazy `ContextBag` so `RequestContext` fits in 6 inline slots and qualifies for JavaScriptCore FTL scalar replacement (allocation sinking).
- **Shared `RouteContextTemplate` & monomorphic `_isTpl` constructor fast path**: Constant per-route metadata (`route`, `method`, `path`, `moduleRef`, `serverRef`, `trustedProxies`, `dynamicMethod`, `tracker`) lives in a single shared template. `RequestContext` replaces `instanceof` prototype walks with an inline `_isTpl === true` check, and native route builders capture `RequestContext` in a local closure constant to avoid cross-module ESM live-binding dereferences in JIT mode; untouched contexts close inline without Cookie/Scope/Abort work.
- **3-state lazy request tracking + wall-clock-anchored 250ms bucketed timeout wheel**: Active async requests use an intrusive 3-state `_trackIdx` slot (`-2` idle / `-1` counted in `#count` with **zero array push and zero JSC generational GC write barrier** / `>= 0` lazily pinned into `#activeList` only when `scope`, `signal`, or `onAbort` is touched), keeping exact `activeRequests`, draining, and `abortAll()` semantics with zero high-concurrency promotion spikes. Sub-second timeouts (`< 1000ms`) use a precise `.unref()` `setTimeout`, while standard timeouts (`>= 1000ms`, default `30_000ms`) register into a wall-clock-anchored 250ms bucketed wheel with O(1) slot cancellation/reuse (**468.5×** faster than full-`Set` scanning at 10,000 active requests) and single-tick stall catch-up.
- **Zero-resident parser overhead & on-demand Node built-ins**: `@sunxjs/transform` lazily loads `oxc-parser` with a lexically sound fast path for zero-dependency top-level classes and skips library sources marked `// @sunxjs/transform-ignore`; `@sunxjs/core` loads `node:fs/promises` and `node:path` only when `loadConfig()` is called — cutting startup time and Ready/Peak RSS significantly.
- **Passive `ctx.onAbort()`**: Subscribing to request cancellation does **not** allocate an `AbortController`; it attaches at most one listener to `request.signal` and detaches it immediately once the last callback unsubscribes.
- **Zero-clone `decodeBody()`**: Request body validation consumes `request` directly by default, avoiding the 2–3× memory copy overhead of `request.clone()`. Cloning happens only when a route explicitly opts in with `preserveRawBody: true` (e.g., webhook HMAC signature verification).
- **Immutable `CookieJar.apply()`**: Incoming `Cookie` headers are parsed lazily on first read. When no outgoing cookies are queued, `Response` passes through untouched at zero cost; when `Set-Cookie` headers are pending, a fresh `Response` with cloned `Headers` is constructed so shared or cached `Response` instances can never leak cookies across requests.

### Verified `@sunxjs/http` Benchmarks vs. Native `Bun.serve` (WSL2 Linux 6.6, Bun 1.5.0, `taskset` Core Isolated, Separate Non-AOT & AOT Runs)

Environment: **WSL2 Linux `6.6.87.2` x64** · **Bun 1.5.0** · **Intel Core i5-13400** (`taskset` core isolation: server `CPUs 0–3` / `oha` `CPUs 4–15`) · **oha 1.17.0** · local loopback HTTP/1.1 keep-alive · 3 samples × 1.5s (1s warmup, interleaved framework rotation, 7 workloads × 4 concurrencies `10 / 32 / 50 / 100`, `0.000%` error rate across all 196 cells in each independent 7-framework suite; full interactive charts, latency percentiles, and AOT artifact tables are presented in separate chapters on [Framework Benchmarks](/en/reference/benchmarks)):

#### 1. Non-AOT Mode (JIT Runtime, `bun run`)

| Workload | `c = 10` | `c = 32` | `c = 50` | `c = 100` | Key Takeaway |
| --- | ---: | ---: | ---: | ---: | --- |
| GET `/hello` (`"hello"`) | **69,874 req/s (102%)** | **91,494 req/s (113%)** | 93,296 req/s (98%) | **101,767 req/s (92%)** | #1 at `c = 10 / 32 / 100`, #2 at `c = 50` (>101k req/s) |
| GET `/json` | **66,680 req/s (105%)** | **90,412 req/s (115%)** | **98,863 req/s (119%)** | **103,463 req/s (104%)** | **#1 across all 4 concurrencies** (`104%–119% native`, >103k) |
| GET `/users/:id` | **62,479 req/s (105%)** | 80,834 req/s (95%) | **92,194 req/s (112%)** | 88,307 req/s (97%) | #1 at `c = 10 / 50`, #2 at `c = 32`; `95%–112% native` |
| POST `/hello` (`"hello"`) | **68,504 req/s (104%)** | **86,106 req/s (98%)** | 91,405 req/s (99%) | 98,557 req/s (94%) | #1 at `c = 10 / 32`, #2 at `c = 50`; `94%–104% native` |
| POST `/json` (no body) | **63,704 req/s (98%)** | 80,721 req/s (94%) | 80,107 req/s (86%) | 84,745 req/s (92%) | #1 at `c = 10`, #2 at `c = 32` |
| POST `/json/large` (~4 KiB) | **27,496 req/s (100%)** | **28,591 req/s (99%)** | **29,488 req/s (103%)** | **28,544 req/s (102%)** | **#1 across all 4 concurrencies** (`99%–103% native`) |
| GET `/mw` (3 middleware) | **57,483 req/s (116%)** | **75,477 req/s (121%)** | 74,817 req/s (111%) | 78,402 req/s (130%) | #1 at `c = 10 / 32`, #2 at `c = 50 / 100` (`111%–130% native`) |

> **Non-AOT (JIT) Summary & Memory**: `@sunxjs/http` averages **`74,779 req/s` (`103.8%` of native, #1 overall among all 6 frameworks with 18 #1 and 6 #2 finishes)**, boots in **`41 ms`**, and uses **40.5 / 59.5 MiB** RSS (`9.3 / 7.5 MiB` below `@dunx/http` `49.8 / 67.0 MiB`, lower peak than `ElysiaJS` `61.7 MiB` and `Hyper` `63.3 MiB`).

#### 2. AOT Mode (`Bun.build({ compile: { aot: true, trim: true } })` Standalone Native Binary)

| Workload | `c = 10` | `c = 32` | `c = 50` | `c = 100` | Key Takeaway |
| --- | ---: | ---: | ---: | ---: | --- |
| GET `/hello` (`"hello"`) | **67,686 req/s (100%)** | **84,518 req/s (99%)** | **99,639 req/s (108%)** | 93,433 req/s (95%) | #1 at `c = 10 / 32 / 50`; `95%–108% native` |
| GET `/json` | **63,199 req/s (100%)** | 79,834 req/s (96%) | **90,996 req/s (106%)** | **101,150 req/s (106%)** | #1 at `c = 10 / 50 / 100` (>101k req/s) |
| GET `/users/:id` | 61,026 req/s (96%) | 81,113 req/s (102%) | 83,838 req/s (93%) | 92,302 req/s (86%) | #2 at `c = 32 / 100`; `92.3k` at `c = 100` |
| POST `/hello` (`"hello"`) | **63,249 req/s (98%)** | **84,450 req/s (104%)** | 90,221 req/s (90%) | 95,883 req/s (91%) | #1 at `c = 10 / 32`, #2 at `c = 50` |
| POST `/json` (no body) | **66,644 req/s (104%)** | **81,945 req/s (94%)** | **93,586 req/s (105%)** | 86,714 req/s (83%) | #1 at `c = 10 / 32 / 50`, #2 at `c = 100` |
| POST `/json/large` (~4 KiB) | 28,691 req/s (88%) | 28,274 req/s (77%) | 30,356 req/s (84%) | **35,035 req/s (99%)** | #1 at `c = 100` (`99% native`) |
| GET `/mw` (3 middleware) | 54,602 req/s (97%) | 67,213 req/s (92%) | 69,169 req/s (90%) | 70,906 req/s (85%) | #2 at `c = 10`; well ahead of `ElysiaJS` & `Hono` |

> **AOT Memory (Linux VmRSS / VmHWM) & Build Artifacts**: `@sunxjs/http` compiles in **`838 ms`** (**`57.2 MiB`** binary), boots in **`11 ms`** (matching native `12 ms`), and cuts resident memory to **26.8 / 44.9 MiB** (**`−33.8%` Ready / `−24.5%` Peak RSS** vs. JIT — lower Ready RSS and smaller binary than both `ElysiaJS` and `@dunx/http`), averaging **`73,060 req/s` (`95.3%` of native, #1 overall among all 6 frameworks with 12 #1 and 5 #2 finishes)** across all 28 cells.

:::info Benchmark Fairness Notes

To match native `Bun.serve` and frameworks without default request timers, `@sunxjs/http` ran with `timeout: 0`. All handlers returned identical minimal JSON payloads with no database or network I/O, isolating pure framework overhead.

:::

## 3. O(1) Cache Eviction & L1 Fast Path (`@sunxjs/cache`)

- **Strict O(1) `MemoryStore` eviction**: `MemoryStore` uses `Map` insertion order for O(1) LRU promotion (`delete + set`) and tracks `#expirableCount`:
  - When `#expirableCount === 0` (no TTL entries), reads and writes make zero clock calls and full-capacity writes immediately evict the LRU head in O(1).
  - When TTL entries exist, full-capacity eviction inspects at most `EVICTION_SWEEP_LIMIT = 64` oldest entries to reclaim expired items first, then falls back to evicting the LRU head — guaranteeing **O(1)** steady-state writes rather than degrading into O(N) full scans.
- **L1 `getOrSet()` fast path**: When an L1 store is active and no Singleflight is currently running for the target key (`!this.#singleflight?.has(target)`), `getOrSet()` reads L1 directly and returns on hit — completely bypassing `Singleflight`, `AsyncLocalStorage`, and `KeyToken` generational bookkeeping.
- **Single-clock batch operations**: `mget`, `mset`, `mdel`, and `getWithTtl` read `performance.now()` at most once per batch; `Cache.getKeysByPattern()` skips redundant glob re-checks and Set deduplication when backed by native `MemoryStore.keys()`.

## 4. Low-Overhead Structured Logging (`@sunxjs/logger`)

`@sunxjs/logger` optimizes every stage of its 7-step logging pipeline so filtered logs cost virtually nothing and active logs stay GC-friendly:

- **Zero-alloc Level Gate**: Stage 1 checks `state.closed`, `transports.length === 0`, precomputed `minTransportWeight` (lowest enabled weight across all attached transports), and per-package `packageLevels` **before** touching `AsyncLocalStorage`, invoking `contextProviders`, allocating a `LogEntry`, or running the sanitizer. Filtered `debug` calls exit immediately with zero heap allocations.
- **Pre-merged static context & `__proto__`-only `Object.defineProperty`**: `base` and `child()` contexts are merged eagerly when creating a child logger. Internally, `setProp()` uses direct property assignment (`target[key] = value`) to keep JavaScriptCore fast-property inline caches hot, falling back to `Object.defineProperty` **only when `key === "__proto__"`** to prevent prototype pollution.
- **Single-pass sanitizer with lazy `WeakSet`**: `createSanitizer()` performs redaction, truncation, and ancestor cycle detection in one DFS pass. Primitive, `Date`, `RegExp`, `URL`, and binary leaf values never allocate a `WeakSet`; lowercase ASCII keys hit `fieldSet` in O(1) via a regex-free char-code check.
- **Amortized CSPRNG pool**: W3C `traceId` (16 bytes) and `spanId` (8 bytes) slice bytes from a shared 4 KiB (`4096`-byte) `Uint8Array` refilled via `crypto.getRandomValues` (~170 HTTP requests per refill) and encoded through a precomputed 256-entry `HEX_TABLE`.
- **Midnight-boundary cached `FileTransport`**: Daily rotation caches the active `DayWindow` (`startMs <= ts < nextBoundaryMs`), turning per-log day checks into integer comparisons rather than `Date` string formatting. Writes coalesce across microtasks up to `highWaterMark` (64 KiB) with `maxBufferBytes` (16 MiB) backpressure protection.

## 5. Atomic Lua Queue & Low-Syscall Local Storage

### `@sunxjs/queue` (`RedisQueueDriver`)

- **Pre-hashed `EVALSHA` execution**: SHA-1 digests for `PROMOTE_DELAYED_LUA`, `START_JOB_LUA`, and `ACK_JOB_LUA` are computed once at module load. Commands issue `EVALSHA` first to save script bandwidth and transparently fall back to `EVAL` on `NOSCRIPT`.
- **2-RTT atomic job lifecycle**:
  1. **RTT 1 (`START_JOB_LUA`)**: Atomically fetches the job Hash entry, increments `attempt`, marks status `active`, persists updated JSON, and bumps `active` stats (or auto-`XACK`/`XDEL`s orphaned entries).
  2. **RTT 2 (`ACK_JOB_LUA`)**: Atomically updates or deletes (`removeOnComplete`) the job Hash, evicts overflow/expired terminal records via the bounded completed ZSET (`maxCompletedJobs` & `completedJobTtl`), updates counters, and executes `XACK` + `XDEL`.

### `@sunxjs/storage` (`LocalStorageDriver`)

- **Cached root `realpath` & minimal symlink checks**: The resolved root `#realRoot` is cached after first access. Path traversal validation walks segments using `lstat` and calls `realpath` **only when a segment is actually a symbolic link**, cutting redundant syscalls on regular files.
- **Prefix-jumping, early-stop `list()`**: `#resolveListStartDir` jumps straight to the deepest static directory implied by `prefix`; directory entries are sorted lexicographically with cursor skipping, `delimiter` folder collapsing, and immediate early stop once `limit` entries are collected — avoiding full-tree `stat()`. Object `etag` is computed in O(1) from `size` and `mtimeMs` instead of hashing large files.

## 6. Practical Production Tuning Checklist

Review these capacity and timeout knobs before shipping to production to keep memory bounded and shutdowns deterministic under load:

| Subsystem | Key Options | Defaults | Production Guidance |
|---|---|---|---|
| **HTTP Timeouts & Body Limits** | `HttpModuleOptions.timeout`, `server.idleTimeout`, `server.maxRequestBodySize` | `timeout: 30_000`ms | Override long-running upload/export routes with per-route `timeout` rather than raising the global timeout; always cap `maxRequestBodySize` |
| **Graceful Shutdown Budget** | `shutdown.drainDelay`, `shutdown.timeout`, `ApplicationOptions.closeTimeout` | `drainDelay: 0`, `shutdown.timeout: 10_000`ms | Enforce **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**; set `drainDelay` to `3_000`–`5_000`ms on Kubernetes so load balancers stop routing before listeners close |
| **In-Memory Cache Bounds** | `MemoryStore` `maxEntries`, `sweepInterval`; multi-level `localBackfillTtl` | `maxEntries: 10_000`, `sweepInterval: 0` | Size `maxEntries` to your average entry footprint; enable periodic `sweepInterval` (e.g., `60_000`ms) if caching large payloads with short TTLs |
| **Idempotency & Rate-Limit Bounds** | `MemoryIdempotencyStore.maxEntries`, `MemoryRateLimitStore.maxKeys` | `10_000` each | Prefer `@sunxjs/idempotency/redis` and `@sunxjs/resilience/redis` across multi-replica deployments; tune in-memory caps tightly for single-instance services |
| **Redis Queue Retention** | `RedisQueueDriver` `removeOnComplete`, `maxCompletedJobs`, `completedJobTtl`, `maxDeadLetters` | `removeOnComplete: false`, `maxCompletedJobs: 10_000`, `completedJobTtl: 86_400_000`, `maxDeadLetters: 10_000` | Enable `removeOnComplete: true` on high-throughput queues that do not query finished jobs via `getJob()`; otherwise tighten `maxCompletedJobs` and `completedJobTtl` to cap Redis RAM |
| **File Logging & Backpressure** | `FileTransport` `rotate.maxSize`, `rotate.daily`, `rotate.maxFiles`, `highWaterMark`, `maxBufferBytes` | `highWaterMark: 64 KiB`, `maxBufferBytes: 16 MiB` | Prefer `ConsoleTransport` in containerized stdout-collector environments; for disk logs, set `maxSize` (e.g. `"50mb"`), `daily: true`, and `maxFiles` (e.g. `14`) together and wire `onError` alerts |
| **Prometheus Cardinality Guard** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` unbounded | Always set `maxSeries` (e.g. `10_000`–`50_000`) in production to prevent high-cardinality label OOMs; override `histogramBuckets` for byte-size metrics such as `storage.operation.bytes` |
