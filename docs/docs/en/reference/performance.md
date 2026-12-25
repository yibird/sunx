# Performance & Benchmarks

Sunx achieves high throughput and low memory overhead without sacrificing readability by following two engineering rules: **never defer to request time what can be compiled at startup**, and **eliminate avoidable heap allocations, Promises, and syscalls on every hot path**. This page breaks down the architectural optimizations across packages, verified benchmark measurements, and a practical production tuning checklist.

## 1. Zero Reflection & AOT Dependency Graph (`@sunxjs/core`)

Conventional Node.js DI frameworks rely on `reflect-metadata` to inspect decorator metadata and walk module trees dynamically at runtime. `@sunxjs/core` eliminates that overhead completely:

- **Ahead-of-time graph compilation**: `ModuleCompiler` resolves module visibility boundaries, cycle checks, and scope constraints (preventing Singletons from capturing Scoped providers) once during `app.init()`. No module-tree traversal happens on hot lookups.
- **Zero-Promise synchronous hot path**: `app.get(token)` reads directly from monomorphic `InstanceEntry` slots (fixed 3-field shape `{ state, value, promise }` optimized for JavaScriptCore inline caches) with zero microtasks and zero Promise allocations.
- **On-demand allocations**: Zero-dependency providers share a single `EMPTY_ARGS` array; `pending` creation Sets in scopes are lazily allocated only when async factories execute; `owned` teardown lists only track instances that actually implement `dispose()` / `[Symbol.asyncDispose]()` / `[Symbol.dispose]()`, preventing unbounded memory growth from high-frequency stateless Transients.

### Verified `@sunxjs/core` Benchmarks

Historical environment: **Bun 1.4.4** · **Intel Core i5-13400** (16 logical CPUs) · median of 5 samples after warmup. These measurements describe that older runtime and are not representative of the current Bun `>=1.5.0` HTTP package. The original Core benchmark script is `packages/core/bench/core.bench.ts` (`bun run bench`); results have not yet been remeasured on Bun 1.5.

| Benchmark | Throughput (median) | Notes |
|---|---:|---|
| Singleton hot `get()` (`app.get`) | **231M ops/s** | Direct monomorphic slot hit, zero Promise, zero alloc |
| 100-provider sync `get()` | **127M ops/s** | O(1) `Map` lookup across 100 distinct tokens |
| 1,000-provider sync `get()` | **115M ops/s** | Nearly flat scaling at 10× provider count |
| Singleton hot `resolve()` (`await app.resolve`) | **29.7M ops/s** | Approaches raw `await Promise.resolve()` ceiling |
| `EventBus.emit()` (10 listeners) | **27.4M ops/s** | Flat listener dispatch with isolated exception handling |

## 2. Segment Trie Routing & Low-Alloc HTTP Pipeline (`@sunxjs/http`)

`@sunxjs/http` prepares the routing table and validation logic at startup. For status maps, the runtime compiles only the schema for the route's explicit or method-default status. The full map remains available to OpenAPI. Measure bootstrap time separately from request throughput.

- **Two-tier routing: Bun's native route table + JS Segment Trie**: At startup, canonical ASCII static paths and `:param` paths that do not overlap any other dynamic route of the same method are registered directly in `Bun.serve({ routes })`, so Bun's native (Rust) router performs matching and parameter extraction and the request never touches JS `request.url` reads, path slicing, or matching. Overlapping params, `*` wildcards, non-ASCII paths, and method mismatches (such as HEAD served by a GET handler) fall back to `fetch` and the JS matcher. On the JS side, static routes use per-method `Map` tables and dynamic routes use a per-method Segment Trie (shared `Int32Array` segment offsets, single-child `onlyKey` direct compare), **111.5×–152.4×** faster than linear scanning at 2,500 dynamic routes. `app.inject()` and `server.fetch()` use JS dispatch without TCP parsing. Property and loopback tests compare precedence, decoding, HEAD and draining for the cases they cover. Report native hits separately from JS fallback; a matcher microbenchmark does not measure HTTP throughput.
- **Three-tier specialized native handlers, `#private`-free FTL escape analysis, & single-slot fused middleware**: At startup, routes compile into dedicated native handler tiers (Tier 1 zero-arg routes invoke `rawHandler.call(controller)` directly without `RequestContext` or wrapper closures; Tier 2 routes split sync handlers and `AsyncFunction` handlers into distinct `FunctionExecutable`s to eliminate JSC inline-cache polymorphism — sync routes inline `ctx._bag === undefined` close while `AsyncFunction` routes skip `try/catch` and `instanceof Response`, settling via route-local `Tier2SettleSlot` pools with inline counter decrement; untimed Tier 3 middleware routes fuse `ChainSlot` and `AsyncSettleSlot` into a single route-local `FusedChainSlot`, specializing `AsyncFunction` steps to omit redundant `try/catch` / `Promise.resolve` and invoking direct controller terminals without intermediate closures). All hot-path internal classes (`RequestContext`, `HandlerInput`, `HttpDispatcher`, `RequestTracker`, `RequestSettlement`) use plain monomorphic inline fields instead of ES `#private` fields and private-brand checks, moving optional `params`/`remoteAddress` overrides into the lazy `ContextBag` so `RequestContext` fits in 6 inline slots and qualifies for JavaScriptCore FTL scalar replacement (allocation sinking).
- **Shared `RouteContextTemplate` & monomorphic `_isTpl` constructor fast path**: Constant per-route metadata (`route`, `method`, `path`, `moduleRef`, `serverRef`, `trustedProxies`, `dynamicMethod`, `tracker`) lives in a single shared template. `RequestContext` replaces `instanceof` prototype walks with an inline `_isTpl === true` check, and native route builders capture `RequestContext` in a local closure constant to avoid cross-module ESM live-binding dereferences in JIT mode; untouched contexts close inline without Cookie/Scope/Abort work.
- **3-state lazy request tracking + wall-clock-anchored 250ms bucketed timeout wheel**: Active async requests use an intrusive 3-state `_trackIdx` slot (`-2` idle / `-1` counted in `#count` with **zero array push and zero JSC generational GC write barrier** / `>= 0` lazily pinned into `#activeList` only when `scope`, `signal`, or `onAbort` is touched), keeping exact `activeRequests`, draining, and `abortAll()` semantics with zero high-concurrency promotion spikes. Sub-second timeouts (`< 1000ms`) use a precise `.unref()` `setTimeout`, while configured timeouts of `>= 1000ms` (request timeouts default to `0`, disabled) register into a wall-clock-anchored 250ms bucketed wheel with O(1) slot cancellation/reuse (**468.5×** faster than full-`Set` scanning at 10,000 active requests) and single-tick stall catch-up.
- **Zero-resident parser overhead & on-demand Node built-ins**: `@sunxjs/transform` lazily loads `oxc-parser` with a lexically sound fast path for zero-dependency top-level classes and skips library sources marked `// @sunxjs/transform-ignore`; `@sunxjs/core` loads `node:fs/promises` and `node:path` only when `loadConfig()` is called — cutting startup time and Ready/Peak RSS significantly.
- **Passive `ctx.onAbort()`**: Subscribing to request cancellation does **not** allocate an `AbortController`; it attaches at most one listener to `request.signal` and detaches it immediately once the last callback unsubscribes.
- **Zero-clone `decodeBody()`**: Request body validation consumes `request` directly by default, avoiding the 2–3× memory copy overhead of `request.clone()`. Cloning happens only when a route explicitly opts in with `preserveRawBody: true` (e.g., webhook HMAC signature verification).
- **Immutable `CookieJar.apply()`**: Incoming `Cookie` headers are parsed lazily on first read. When no outgoing cookies are queued, `Response` passes through untouched at zero cost; when `Set-Cookie` headers are pending, a fresh `Response` with cloned `Headers` is constructed so shared or cached `Response` instances can never leak cookies across requests.

### Verified `@sunxjs/http` Benchmarks vs. Native `Bun.serve` (WSL2 Linux 6.6, Bun 1.5.0, `taskset` Core Isolated, Separate Non-AOT & AOT Runs)

Environment: **WSL2 Linux `6.6.87.2` x64** · **Bun 1.5.0** · **Intel Core i5-13400** (`taskset` core isolation: server `CPUs 0–3` / `oha` `CPUs 4–15`) · **oha 1.17.0** · local loopback HTTP/1.1 keep-alive · 3 samples × 1.5s (1s warmup, interleaved framework rotation, 7 workloads × 4 concurrencies `10 / 32 / 50 / 100`, `0.000%` error rate across all 196 cells in each independent 7-framework suite; full interactive charts, latency percentiles, and AOT artifact tables are presented in separate chapters on [Framework Benchmarks](/en/reference/benchmarks)):

#### 1. Non-AOT Mode (JIT Runtime, `bun run`)

| Workload | `c = 10` | `c = 32` | `c = 50` | `c = 100` | Key Takeaway |
| --- | ---: | ---: | ---: | ---: | --- |
| GET `/hello` (`"hello"`) | **64,244 req/s (114%)** | **80,240 req/s (109%)** | **87,464 req/s (135%)** | **106,426 req/s (135%)** | **#1 across all 4 concurrencies** (>106k req/s) |
| GET `/json` | **62,274 req/s (109%)** | 74,133 req/s (108%) | **86,989 req/s (109%)** | **84,520 req/s (113%)** | #1 at `c = 10 / 50 / 100`, #2 at `c = 32` (`108%–113% native`) |
| GET `/users/:id` | 57,909 req/s (96%) | **73,042 req/s (98%)** | **81,411 req/s (98%)** | 73,349 req/s (89%) | #1 at `c = 32 / 50`, #2 at `c = 10` |
| POST `/hello` (`"hello"`) | 57,990 req/s (90%) | 72,594 req/s (94%) | 76,145 req/s (98%) | 89,262 req/s (97%) | #2 at `c = 10 / 32 / 100` (`97% native` at `c = 100`) |
| POST `/json` (no body) | **61,080 req/s (101%)** | **73,579 req/s (100%)** | **87,516 req/s (97%)** | **85,466 req/s (97%)** | **#1 across all 4 concurrencies** (`97%–101% native`) |
| POST `/json/large` (~4 KiB) | **25,919 req/s (95%)** | 26,975 req/s (99%) | **25,753 req/s (94%)** | **25,054 req/s (88%)** | #1 at `c = 10 / 50 / 100`, #2 at `c = 32` |
| GET `/mw` (3 middleware) | **53,906 req/s (97%)** | **62,653 req/s (92%)** | **67,141 req/s (97%)** | **66,188 req/s (94%)** | **#1 across all 4 concurrencies** (`92%–97% native`) |

> **Non-AOT (JIT) Summary & Memory**: `@sunxjs/http` averages **`67,472 req/s` (`101.5%` of native, #1 overall among all 6 frameworks, +10.8% ahead of #2 `@dunx/http`, 20 #1 and 6 #2 finishes = 26/28 top-2)**, scaling monotonically across `c = 10 → 32 → 50 → 100` (`54.8k → 66.2k → 73.2k → 75.8k`), boots in **`41 ms`**, and uses **41.8 / 60.3 MiB** RSS (`8.9 / 7.2 MiB` below `@dunx/http` `50.7 / 67.5 MiB`, lower peak than `ElysiaJS` `62.1 MiB`).

#### 2. AOT Mode (`Bun.build({ compile: { aot: true, trim: true } })` Standalone Native Binary)

| Workload | `c = 10` | `c = 32` | `c = 50` | `c = 100` | Key Takeaway |
| --- | ---: | ---: | ---: | ---: | --- |
| GET `/hello` (`"hello"`) | 59,071 req/s (102%) | 76,640 req/s (92%) | 85,696 req/s (116%) | **101,919 req/s (128%)** | #1 at `c = 100` (>101k req/s), #2 at `c = 32 / 50` |
| GET `/json` | **61,111 req/s (99%)** | **82,786 req/s (102%)** | **88,323 req/s (103%)** | 89,169 req/s (90%) | **Top-2 across all 4 concurrencies** (#1 at `c = 10 / 32 / 50`) |
| GET `/users/:id` | 58,907 req/s (98%) | **80,398 req/s (107%)** | **88,943 req/s (98%)** | **86,295 req/s (102%)** | **Top-2 across all 4 concurrencies** (#1 at `c = 32 / 50 / 100`, `98%–107% native`) |
| POST `/hello` (`"hello"`) | **64,494 req/s (106%)** | **87,514 req/s (97%)** | **87,661 req/s (99%)** | **101,628 req/s (111%)** | **#1 across all 4 concurrencies** (>101k req/s) |
| POST `/json` (no body) | **63,616 req/s (101%)** | **82,069 req/s (108%)** | 85,338 req/s (98%) | 87,985 req/s (85%) | **Top-2 across all 4 concurrencies** (#1 at `c = 10 / 32`, #2 at `c = 50 / 100`) |
| POST `/json/large` (~4 KiB) | 28,925 req/s (92%) | **32,623 req/s (101%)** | **32,439 req/s (107%)** | **30,673 req/s (108%)** | **Top-2 across all 4 concurrencies** (#1 at `c = 32 / 50 / 100`) |
| GET `/mw` (3 middleware) | 53,050 req/s (98%) | **67,213 req/s (92%)** | 69,228 req/s (94%) | 71,159 req/s (99%) | **Top-2 across all 4 concurrencies** (#1 at `c = 32`, `99% native` at `c = 100`) |

> **AOT Memory (Linux VmRSS / VmHWM) & Build Artifacts**: `@sunxjs/http` compiles in **`953 ms`** (**`57.3 MiB`** binary), boots in **`11 ms`**, and cuts resident memory to **27.3 / 43.0 MiB** (**`−34.7%` Ready / `−28.7%` Peak RSS** vs. JIT — lower Ready/Peak RSS and smaller binary than both `ElysiaJS` and `@dunx/http`), averaging **`71,603 req/s` (`101.1%` of native, #1 overall among all 6 frameworks with 17 #1 and 10 #2 finishes = 27/28 top-2)** and scaling monotonically across `c = 10 → 32 → 50 → 100` to **`81,261 req/s` (`103.3%` of native)**.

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
| **HTTP Timeouts & Body Limits** | `HttpModuleOptions.timeout`, `server.idleTimeout`, `server.maxRequestBodySize` | `timeout: 0` (disabled) | Set a request timeout to match your service budget, override it for long uploads/exports, and cap `maxRequestBodySize` |
| **Graceful Shutdown Budget** | `shutdown.drainDelay`, `shutdown.timeout`, `ApplicationOptions.closeTimeout` | `drainDelay: 0`, `shutdown.timeout: 10_000`ms | Enforce **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**; set `drainDelay` to `3_000`–`5_000`ms on Kubernetes so load balancers stop routing before listeners close |
| **In-Memory Cache Bounds** | `MemoryStore` `maxEntries`, `sweepInterval`; multi-level `localBackfillTtl` | `maxEntries: 10_000`, `sweepInterval: 0` | Size `maxEntries` to your average entry footprint; enable periodic `sweepInterval` (e.g., `60_000`ms) if caching large payloads with short TTLs |
| **Idempotency & Rate-Limit Bounds** | `MemoryIdempotencyStore.maxEntries`, `MemoryRateLimitStore.maxKeys` | `10_000` each | Prefer `@sunxjs/idempotency/redis` and `@sunxjs/resilience/redis` across multi-replica deployments; tune in-memory caps tightly for single-instance services |
| **Redis Queue Retention** | `RedisQueueDriver` `removeOnComplete`, `maxCompletedJobs`, `completedJobTtl`, `maxDeadLetters` | `removeOnComplete: false`, `maxCompletedJobs: 10_000`, `completedJobTtl: 86_400_000`, `maxDeadLetters: 10_000` | Enable `removeOnComplete: true` on high-throughput queues that do not query finished jobs via `getJob()`; otherwise tighten `maxCompletedJobs` and `completedJobTtl` to cap Redis RAM |
| **File Logging & Backpressure** | `FileTransport` `rotate.maxSize`, `rotate.daily`, `rotate.maxFiles`, `highWaterMark`, `maxBufferBytes` | `highWaterMark: 64 KiB`, `maxBufferBytes: 16 MiB` | Prefer `ConsoleTransport` in containerized stdout-collector environments; for disk logs, set `maxSize` (e.g. `"50mb"`), `daily: true`, and `maxFiles` (e.g. `14`) together and wire `onError` alerts |
| **Prometheus Cardinality Guard** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` unbounded | Always set `maxSeries` (e.g. `10_000`–`50_000`) in production to prevent high-cardinality label OOMs; override `histogramBuckets` for byte-size metrics such as `storage.operation.bytes` |
