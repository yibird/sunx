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
- **Three-tier specialized native handlers & universal pooled middleware chains**: At startup, routes compile into three specialized native handler tiers (Tier 1 zero-arg fast routes skip `RequestContext` creation; Tier 2 fast routes use `RouteContextTemplate.dynamicMethod` to eliminate per-request `req.method` FFI checks on native `GET` routes, read Bun's native `req.params` zero-copy, and include single-Promise body schema invokers, lazy `ctx.valid`, and synchronous response validators; Tier 3 middleware routes combine bitmask-unrolled `1..3`-layer slots with a universal `ChainNSlot` closure pool for `4+` layers, releasing slots inline on the stack and bypassing `RequestTracker` completely on synchronous returns). Already-fulfilled `async` controller Promises unwrap synchronously via `Bun.peek()` at the server boundary, default synchronous `ErrorFilter` and `400` input validation failures execute on a zero-Promise, zero-stack-capture fast path, and genuinely pending async requests settle through pooled `.then()` callbacks (`#settleFast` / `#settleChain`) rather than pinning `JSAsyncGenerator` state machines in heap.
- **Shared `RouteContextTemplate` & `fastClose()`**: Constant per-route metadata (`route`, `method`, `path`, `moduleRef`, `serverRef`, `trustedProxies`, `dynamicMethod`, `tracker`) lives in a single shared template, keeping `new RequestContext(req, tpl)` compact (`query`, `cookies`, `ip`, `state`, `scope`, and `AbortController` remain lazy). When no lazy state was touched, `fastClose()` closes the context in one branch and skips Cookie/Scope/Abort cleanup.
- **3-state lazy request tracking + wall-clock-anchored 250ms bucketed timeout wheel**: Active async requests use an intrusive 3-state `_trackIdx` slot (`-2` idle / `-1` counted in `#count` with **zero array push and zero JSC generational GC write barrier** / `>= 0` lazily pinned into `#activeList` only when `scope`, `signal`, or `onAbort` is touched), keeping exact `activeRequests`, draining, and `abortAll()` semantics with zero high-concurrency promotion spikes. Sub-second timeouts (`< 1000ms`) use a precise `.unref()` `setTimeout`, while standard timeouts (`>= 1000ms`, default `30_000ms`) register into a wall-clock-anchored 250ms bucketed wheel with O(1) slot cancellation/reuse (**468.5×** faster than full-`Set` scanning at 10,000 active requests) and single-tick stall catch-up.
- **Zero-resident parser overhead & on-demand Node built-ins**: `@sunxjs/transform` lazily loads `oxc-parser` with a lexically sound fast path for zero-dependency top-level classes and skips library sources marked `// @sunxjs/transform-ignore`; `@sunxjs/core` loads `node:fs/promises` and `node:path` only when `loadConfig()` is called — cutting startup time and Ready/Peak RSS significantly.
- **Passive `ctx.onAbort()`**: Subscribing to request cancellation does **not** allocate an `AbortController`; it attaches at most one listener to `request.signal` and detaches it immediately once the last callback unsubscribes.
- **Zero-clone `decodeBody()`**: Request body validation consumes `request` directly by default, avoiding the 2–3× memory copy overhead of `request.clone()`. Cloning happens only when a route explicitly opts in with `preserveRawBody: true` (e.g., webhook HMAC signature verification).
- **Immutable `CookieJar.apply()`**: Incoming `Cookie` headers are parsed lazily on first read. When no outgoing cookies are queued, `Response` passes through untouched at zero cost; when `Set-Cookie` headers are pending, a fresh `Response` with cloned `Headers` is constructed so shared or cached `Response` instances can never leak cookies across requests.

### Verified `@sunxjs/http` Benchmarks vs. Native `Bun.serve` (Bun 1.5.0, P-Core Isolated, Separate Non-AOT & AOT Runs)

Environment: **Bun 1.5.0** · **Intel Core i5-13400** (physical P-core isolation: server `CPUs 0–3` / `oha` `CPUs 4–11`, Windows EcoQoS disabled) · **oha 1.15.0** · local loopback HTTP/1.1 keep-alive · 3 samples × 1.5s (1s warmup, interleaved framework rotation, concurrencies `10 / 32 / 50 / 100`, `0.000%` error rate across all 112 cells in each independent 7-framework suite; full interactive charts, latency percentiles, and AOT artifact tables are presented in separate chapters on [Framework Benchmarks](/en/reference/benchmarks)):

#### 1. Non-AOT Mode (JIT Runtime, `bun run`)

| Workload | `c = 10` | `c = 32` | `c = 50` | `c = 100` | Key Takeaway |
| --- | ---: | ---: | ---: | ---: | --- |
| GET JSON | 19,446 req/s (97%) | 17,595 req/s (89%) | 16,732 req/s (85%) | 17,926 req/s (92%) | Lower `p99 7.149 ms` at `c = 100` than `Bun.serve` (`7.173 ms`) |
| GET route params (`/users/:id`) | 18,879 req/s (95%) | **26,685 req/s (111%)** | 19,013 req/s (99%) | **19,529 req/s (104%)** | #1 overall at `c = 32 / 100`; lowest overall `p99 6.581 ms` at `c = 100` |
| POST JSON (`/echo`) | 18,459 req/s (90%) | 17,833 req/s (92%) | 18,194 req/s (96%) | **17,740 req/s (101%)** | Matches native baseline at `c = 50 / 100` |
| GET + 3 middleware (`/mw`) | 17,809 req/s (77%) | 17,797 req/s (95%) | 16,788 req/s (92%) | 17,673 req/s (79%) | `95% / 92% native` at `c = 32 / 50`; ahead of `Hono` & `Hyper` at `c = 100` |

> **Non-AOT (JIT) Memory (RSS, Ready / Peak)**: `@sunxjs/http` **40.4 / 58.6 MiB** (READY in `99 ms`; vs. `Bun.serve` `30.7 / 43.9`, `Hono 5.0.4` `33.4 / 55.5`, `Hyper 1.1.0@521954a` `33.5 / 51.5`, `ElysiaJS 2.0.0-rc.10` `36.9 / 53.7`, `@dunx/http 3.10.8` `40.5 / 54.6`, `NestJS (Express) 12.7.4` `62.4 / 122.8 MiB`).

#### 2. AOT Mode (`Bun.build({ compile: { aot: true, trim: true } })` Standalone Native Binary)

| Workload | `c = 10` | `c = 32` | `c = 50` | `c = 100` | Key Takeaway |
| --- | ---: | ---: | ---: | ---: | --- |
| GET JSON | **19,266 req/s (101%)** | **18,959 req/s (101%)** | **18,722 req/s (101%)** | 16,777 req/s (94%) | #1 framework at `c = 10 / 32 / 50`; lowest framework p99 across all 4 tiers |
| GET route params (`/users/:id`) | 17,753 req/s (100%) | 21,506 req/s (102%) | **17,326 req/s (101%)** | **17,324 req/s (96%)** | #1 framework at `c = 50 / 100`; tied #1 at `c = 10` (lowest `p99 1.156 ms`) |
| POST JSON (`/echo`) | **17,695 req/s (85%)** | **17,376 req/s (100%)** | **17,517 req/s (103%)** | **16,489 req/s (87%)** | **#1 framework across all 4 tiers (`c = 10 / 32 / 50 / 100`)** with lowest p50 |
| GET + 3 middleware (`/mw`) | **18,541 req/s (93%)** | **18,537 req/s (101%)** | 16,413 req/s (93%) | 16,589 req/s (88%) | #1 framework at `c = 10 / 32` (lowest p50 & p99); #2 at `c = 50 / 100` |

> **AOT Memory (RSS, Ready / Peak) & Build Artifacts**: `@sunxjs/http` compiles in **`1,006 ms`** (**`73.2 MiB`** binary) and drops resident memory to **19.1 / 30.3 MiB** (**`−52.7%` Ready / `−48.3%` Peak RSS** vs. JIT; vs. `Bun.serve` `12.8 / 25.0`, `Hono` `15.1 / 26.7`, `Hyper` `15.1 / 26.7`, `ElysiaJS` `17.9 / 29.3`, `@dunx/http` `18.8 / 29.9`, `NestJS` `35.5 / 50.2 MiB`).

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
  2. **RTT 2 (`ACK_JOB_LUA`)**: Atomically updates or deletes (`removeOnComplete`) the job Hash, evicts overflow/expired terminal records via the bounded completed ZSET (`maxCompletedJobs` & `completedJobTtlMs`), updates counters, and executes `XACK` + `XDEL`.

### `@sunxjs/storage` (`LocalStorageDriver`)

- **Cached root `realpath` & minimal symlink checks**: The resolved root `#realRoot` is cached after first access. Path traversal validation walks segments using `lstat` and calls `realpath` **only when a segment is actually a symbolic link**, cutting redundant syscalls on regular files.
- **Prefix-jumping, early-stop `list()`**: `#resolveListStartDir` jumps straight to the deepest static directory implied by `prefix`; directory entries are sorted lexicographically with cursor skipping, `delimiter` folder collapsing, and immediate early stop once `limit` entries are collected — avoiding full-tree `stat()`. Object `etag` is computed in O(1) from `size` and `mtimeMs` instead of hashing large files.

## 6. Practical Production Tuning Checklist

Review these capacity and timeout knobs before shipping to production to keep memory bounded and shutdowns deterministic under load:

| Subsystem | Key Options | Defaults | Production Guidance |
|---|---|---|---|
| **HTTP Timeouts & Body Limits** | `HttpModuleOptions.timeout`, `server.idleTimeout`, `server.maxRequestBodySize` | `timeout: 30_000`ms | Override long-running upload/export routes with per-route `timeoutMs` rather than raising the global timeout; always cap `maxRequestBodySize` |
| **Graceful Shutdown Budget** | `shutdown.drainDelay`, `shutdown.timeout`, `ApplicationOptions.closeTimeout` | `drainDelay: 0`, `shutdown.timeout: 10_000`ms | Enforce **`drainDelay + shutdown.timeout < closeTimeout < K8s terminationGracePeriodSeconds`**; set `drainDelay` to `3_000`–`5_000`ms on Kubernetes so load balancers stop routing before listeners close |
| **In-Memory Cache Bounds** | `MemoryStore` `maxEntries`, `sweepIntervalMs`; multi-level `localBackfillTtl` | `maxEntries: 10_000`, `sweepIntervalMs: 0` | Size `maxEntries` to your average entry footprint; enable periodic `sweepIntervalMs` (e.g., `60_000`ms) if caching large payloads with short TTLs |
| **Idempotency & Rate-Limit Bounds** | `MemoryIdempotencyStore.maxEntries`, `MemoryRateLimitStore.maxKeys` | `10_000` each | Prefer `@sunxjs/idempotency/redis` and `@sunxjs/resilience/redis` across multi-replica deployments; tune in-memory caps tightly for single-instance services |
| **Redis Queue Retention** | `RedisQueueDriver` `removeOnComplete`, `maxCompletedJobs`, `completedJobTtlMs`, `maxDeadLetters` | `removeOnComplete: false`, `maxCompletedJobs: 10_000`, `completedJobTtlMs: 86_400_000`, `maxDeadLetters: 10_000` | Enable `removeOnComplete: true` on high-throughput queues that do not query finished jobs via `getJob()`; otherwise tighten `maxCompletedJobs` and `completedJobTtlMs` to cap Redis RAM |
| **File Logging & Backpressure** | `FileTransport` `rotate.maxSize`, `rotate.daily`, `rotate.maxFiles`, `highWaterMark`, `maxBufferBytes` | `highWaterMark: 64 KiB`, `maxBufferBytes: 16 MiB` | Prefer `ConsoleTransport` in containerized stdout-collector environments; for disk logs, set `maxSize` (e.g. `"50mb"`), `daily: true`, and `maxFiles` (e.g. `14`) together and wire `onError` alerts |
| **Prometheus Cardinality Guard** | `createPrometheusTelemetry({ maxSeries, histogramBuckets })` | `maxSeries` unbounded | Always set `maxSeries` (e.g. `10_000`–`50_000`) in production to prevent high-cardinality label OOMs; override `histogramBuckets` for byte-size metrics such as `storage.operation.bytes` |
