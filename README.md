<div align="center">
  <a href="https://yibird.github.io/sunx/en/" target="_blank" rel="noopener noreferrer">
    <img src="https://yibird.github.io/sunx/logo.svg" alt="Sunx Logo" width="88" height="88" />
  </a>
  <h1>Sunx</h1>
  <p>Modular Backend Infrastructure at Bun Speed (<code>@sunxjs/*</code>)</p>
  <p>
    <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a> 
  </p>
  <p>
    <a href="https://github.com/yibird/sunx/actions/workflows/ci.yml"><img src="https://github.com/yibird/sunx/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/yibird/sunx/actions/workflows/docs.yml"><img src="https://github.com/yibird/sunx/actions/workflows/docs.yml/badge.svg" alt="Docs" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  </p>
</div>

Explicit module boundaries, zero-reflection constructor dependency injection, deterministic lifecycle hooks, HTTP/SSE/WebSocket, dual-mode RPC, authentication & RBAC, multi-level cache, object storage, job queues, task scheduling, email, structured logging, observability, idempotency, resilience policies, and OpenAPI generation.

- Docs: <a href="https://yibird.github.io/sunx/en/" target="_blank" rel="noopener noreferrer">https://yibird.github.io/sunx/en/</a>
- Governance: [CONTRIBUTING.md](./CONTRIBUTING.md) · [CHANGELOG.md](./CHANGELOG.md) · [SECURITY.md](./SECURITY.md)

## Packages

| Package | Description |
|---|---|
| `@sunxjs/cli` | Zero-dependency CLI (`sunx`) for scaffolding projects (`bunx @sunxjs/cli new my-app`), generating Feature-First code, starting dev mode, and bundling/compiling |
| `@sunxjs/core` | Module/DI container, 12-Factor config (`env`/profiles/schema), `Injected<typeof TOKEN>`, event bus, lifecycle, scopes |
| `@sunxjs/transform` | Optional Bun preload/build plugin generating constructor dependency metadata from TypeScript types via OXC |
| `@sunxjs/http` | High-performance Bun-native HTTP server: controllers, Segment Trie + native route table, built-in `CookieJar` & server-side `HttpSession` (`ctx.cookies` / `ctx.session`), `@Middleware`, `app.use`/`app.inject`, Standard Schema validation, SSE, WebSockets |
| `@sunxjs/http-cors` | Zero-dependency CORS & `OPTIONS` preflight middleware (`middlewares/cors`) |
| `@sunxjs/http-csrf` | Zero-dependency Fetch Metadata, `Origin`/`Referer`, and double-submit cookie CSRF protection (`middlewares/csrf`) |
| `@sunxjs/http-helmet` | Zero-dependency security headers middleware: HSTS, CSP, Frame-Options, Referrer-Policy, COOP/CORP (`middlewares/helmet`) |
| `@sunxjs/http-rate-limit` | Zero-dependency fixed-window rate limiter with bounded LRU memory store and pluggable `RateLimitStore` (`middlewares/rate-limit`) |
| `@sunxjs/http-body-limit` | Zero-dependency request payload cap (`Content-Length` fast reject + bounded chunked stream scan) (`middlewares/body-limit`) |
| `@sunxjs/http-etag` | Zero-dependency RFC 9110 SHA-256 weak/strong ETag & `If-None-Match` `304` middleware (`middlewares/etag`) |
| `@sunxjs/http-health` | Zero-dependency Kubernetes `/livez` & `/readyz` probes with automatic graceful-drain exemption (`middlewares/health`) |
| `@sunxjs/http-timing` | Zero-dependency sub-microsecond `Bun.nanoseconds()` W3C `Server-Timing` middleware preserving zero-Promise sync fast path (`middlewares/timing`) |
| `@sunxjs/http-static` | Zero-dependency zero-copy `Bun.file()` static file & SPA serving middleware with `304`, `206` ranges & symlink guard (`middlewares/static`) |
| `@sunxjs/http-msgpack` | Zero-dependency `application/msgpack` payload decoder & response content-negotiation middleware with zero-Promise JSON fast path (`middlewares/msgpack`) |
| `@sunxjs/http-compress` | Zero-dependency `zstd` / `br` / `gzip` / `deflate` response compression built on Bun 1.5 native compression APIs (`middlewares/compress`) |
| `@sunxjs/http-ip-filter` | Zero-dependency nanosecond IPv4 (32-bit mask) & IPv6 (128-bit `BigInt` mask, `::ffff:` normalized) IP/CIDR filter (`middlewares/ip-filter`) |
| `@sunxjs/http-webhook` | Zero-dependency `timingSafeEqual` raw-byte webhook signature verifier with multi-secret rotation, replay window & `ctx.webhook` (`middlewares/webhook`) |
| `@sunxjs/http-proxy` | Zero-dependency zero-buffered streaming HTTP reverse proxy & API gateway driven by Bun native `fetch()` with RFC 9110 hop-by-hop stripping, `X-Forwarded-*`, `504` timeout & SSRF origin locking (`middlewares/proxy`) |
| `@sunxjs/http-cache` | Zero-dependency `stale-while-revalidate` HTTP response cache with automatic weak `ETag` & `304`, single-flight stampede protection & native `bun:sqlite` persistence (`middlewares/cache`) |
| `@sunxjs/http-basic-auth` | Zero-dependency HTTP Basic Auth middleware with startup SHA-256 credential pre-hashing & constant-time `timingSafeEqual` verification against username enumeration (`middlewares/basic-auth`) |
| `@sunxjs/cache` | Memory & remote stores, O(1) LRU eviction, L1 fast path, multi-level cache, invalidation notifier, singleflight, batch ops |
| `@sunxjs/schedule` | Cron/Interval/Once tasks, app-wide autodiscovery, dynamic control, timeouts, cooperative cancellation, `wrapExecution` hooks |
| `@sunxjs/openapi` | `OpenApiModule.forRoot(...)`, route autodiscovery, multi-content-type OpenAPI 3.1/3.2 generation, Scalar/Swagger renderers, `sunx-openapi` CLI |
| `@sunxjs/observability` | Zero-dependency metrics & tracing bridges for HTTP/RPC/Auth/Cache/Schedule/Storage/Queue/Email/Idempotency/Resilience + OTel & Prometheus adapters |
| `@sunxjs/storage` | Unified object/file storage: Memory, LocalFs (atomic writes / low syscalls), Bun-native S3, multi-disk manager |
| `@sunxjs/queue` | Reliable background job queues: Memory, Bun-native Redis Streams (`EVALSHA` / bounded retention), BullMQ, RabbitMQ, retries, DLQ, interceptors |
| `@sunxjs/email` | Unified mailer: Memory, Log, Resend, Webhook, optional SMTP (`nodemailer`), templates, CRLF protection, `onBeforeSend` |
| `@sunxjs/logger` | Production structured logger: flat JSON (reserved-field safe), Pretty, redaction, rotating File/Console/Stream/Memory transports, ALS context, HTTP/Queue/Schedule/Email trace propagation |
| `@sunxjs/idempotency` | HTTP & programmatic idempotency: `@Idempotent`, custom keys, Memory & Redis (atomic Lua + fencing tokens), payload fingerprinting, response replay |
| `@sunxjs/resilience` | Resilience policies: Timeout, Retry (backoff/jitter/budget), CircuitBreaker, Bulkhead, RateLimiter (Memory & Redis Lua), Fallback, Hedge, composable pipelines & HTTP middleware |
| `@sunxjs/rpc` | Dual-mode RPC: zero-dependency end-to-end type-safe TypeScript RPC (Unary + SSE streaming) plus Connect / gRPC-Web (`@sunxjs/rpc/connect`) |
| `@sunxjs/auth` | Zero-dependency auth & authz: multi-realm sessions (Stateful / JWT / Hybrid-JWT), device concurrency & kickout, wildcard RBAC & policies, Bun-native crypto, HTTP/RPC/Redis adapters |
| `@sunxjs/graphql` | Production GraphQL: code-first & schema-first, TC39 Stage 3 decorators, DataLoader, LRU document cache, depth/complexity limits, SSE & `graphql-ws` subscriptions |
| `@sunxjs/sql` | Native `Bun.SQL` client module: startup verification, health checks, named connections, sanitized query tracing, `unwrapSql` / `bindSqlHandle` |
| `@sunxjs/drizzle` | Drizzle ORM 1.0 integration over `bun-sql/*` & `bun-sqlite`, shared `@sunxjs/sql` pools, `DrizzleTransactionHost`, `@Transactional()` & `drizzleInMemory()` |
| `@sunxjs/prisma` | Prisma 8 integration (`@prisma/orm-postgres` / `@prisma/orm-sqlite`), `PrismaTransactionHost`, `@Transactional()`, error classification & health checks |
| `@sunxjs/typeorm` | TypeORM 1.x integration with TC39 Stage 3 entity decorators, `BunSqliteDriver`, SQLite turn serialization & `@Transactional()` |
| `@sunxjs/testing` | Zero-dependency testing harness: `Test.createTestingModule()`, `overrideModule()`, auto-mocking, zero-port HTTP client, ephemeral `TestServer`, event recorder & virtual clock |
| `@sunxjs/devtools` | Runtime dependency graph, HTTP route, and diagnostics inspection module (`DevToolsModule`) |
| `@sunxjs/mcp` | Model Context Protocol (`2025-03-26`) server module: `@McpServer`/`@McpTool`/`@McpResource`/`@McpPrompt`, Streamable HTTP (bounded LRU sessions, multi-SSE, dedup) & stdio transport |

All 40 workspace packages ship ESM + `.d.ts` builds. The table above lists all 24 core/infrastructure packages alongside the 16 independently installable `@sunxjs/http-*` middleware packages.

Try the [HTTP status-map example](./packages/http/README.md#从函数式路由到状态映射) without opening a port. It checks the default GET 200 and POST 201 responses and an explicit 202 override.

## Quick Start

Create a new project in one command:

```bash
bunx @sunxjs/cli new my-app
cd my-app
bun run dev
```

Or wire `@sunxjs/core` and `@sunxjs/http` manually:

```ts
import { createLogger, defineModule, Injectable } from "@sunxjs/core";
import { Controller, Get, HttpFactory, HttpModule } from "@sunxjs/http";

@Injectable()
class UserRepository {
  list() {
    return [{ id: "1", name: "Ada" }];
  }
}

@Injectable(UserRepository)
class UserService {
  constructor(private readonly users: UserRepository) {}

  all() {
    return this.users.list();
  }
}

@Injectable(UserService)
@Controller("/users")
class UsersController {
  constructor(private readonly users: UserService) {}

  @Get("/")
  list() {
    return this.users.all();
  }
}

// Zero-dependency class providers still declare empty deps (or enable Transform preload).
const users = defineModule({
  providers: [UserRepository, UserService, UsersController],
});

const http = HttpModule.forRoot(); // Auto-discovers all @Controller / @WebSocket classes

const root = defineModule({
  name: "Root",
  imports: [users, http],
});

const app = await HttpFactory.create(root, { logger: createLogger() });
app.enableShutdownHooks();
const server = await app.listen(3000);
console.log(server.url);
```

`HttpFactory.create()` returns an `HttpApp` (a Core `Application` with `listen(port?)`, `enableShutdownHooks()`, `drain()`, `inject()`, and `server`); `listen()` returns the listening `HttpServer` attached with `app` and an idempotent `close()`.

The snippet above works without `@sunxjs/transform` by declaring dependencies at runtime via `@Injectable(...)` or `static inject = [...]`. To omit annotations and infer constructor dependencies from TypeScript types, enable the Transform preload plugin:

```toml
# bunfig.toml
preload = ["@sunxjs/transform/preload"]

[test]
preload = ["@sunxjs/transform/preload"]
```

```ts
class UserRepository {}
class UserService {
  constructor(private readonly users: UserRepository) {}
}
```

See [packages/transform/README.md](packages/transform/README.md) for transform inference rules and fallback behavior.

## Module Registration Conventions

- Declare modules via `defineModule({...})` or `@Module({ imports?, providers?, exports? }) class FeatureModule {}`; both styles compose, import, and re-export interchangeably.
- Infrastructure packages uniformly expose `forRoot()` and `forRootAsync({ imports, inject, useFactory })`.
- `@sunxjs/http` discovers all `@Controller` / `@WebSocket` providers across the application graph by default; pass `modules: [...]` to scope scanning or explicit `controllers` / `gateways` for exact mode.
- `ScheduleModule` supports bare provider tokens, module inference from unique class providers, and `modules: [...]` scanning.
- `defineModule`'s `name` is optional and used only for logging, route metadata, and diagnostics; module identity is reference-based.

## Lifecycle

```ts
await app.init();  // Compile dependency graph, instantiate eager Singletons, onModuleInit
await app.start(); // onApplicationBootstrap -> onApplicationReady -> APPLICATION_LIFECYCLE ready
// ...
await app.stop();  // onApplicationShutdown (reverse order)
await app.close(); // Dispose open scopes, onModuleDestroy, dispose(), clear event listeners
```

`APPLICATION_LIFECYCLE` exposes the app-level `signal` and `onReady()`; `app.events` provides the typed event bus; `app.config` provides a read-only config reader. Core error classes, lifecycle contracts, and compatibility boundaries live in [packages/core/COMPATIBILITY.md](./packages/core/COMPATIBILITY.md).

## Examples

- HTTP: [packages/http/examples/README.md](packages/http/examples/README.md)
- Cache: [packages/cache/examples/basic.ts](packages/cache/examples/basic.ts)
- Schedule: [packages/schedule/examples/basic.ts](packages/schedule/examples/basic.ts)
- OpenAPI: [packages/open-api/examples/basic.ts](packages/open-api/examples/basic.ts)
- Observability: [packages/observability/README.md](packages/observability/README.md)
- Storage: [packages/storage/examples/basic.ts](packages/storage/examples/basic.ts)
- Queue: [packages/queue/examples/basic.ts](packages/queue/examples/basic.ts)
- Email: [packages/email/examples/basic.ts](packages/email/examples/basic.ts)
- Resilience: [packages/resilience/examples/basic.ts](packages/resilience/examples/basic.ts)
- Idempotency: [packages/idempotency/examples/basic.ts](packages/idempotency/examples/basic.ts)
- RPC: [packages/rpc/examples/basic.ts](packages/rpc/examples/basic.ts)
- Auth: [packages/auth/README.md](packages/auth/README.md)
- Core: [packages/core/examples/main.ts](packages/core/examples/main.ts)

## Development & Engineering

The workspace uses **Bun >= 1.5.0** (runtime, tests, `bun check`, built-in `bun fmt` / `bun lint` configured in [bunfig.toml](bunfig.toml)), **commitlint + cz-git / czg** ([commitlint.config.ts](commitlint.config.ts)), **Changesets**, **publint**, and **simple-git-hooks**:

```sh
bun install              # Install dependencies and set up Git hooks
bun run hooks:install    # Re-install pre-commit / commit-msg / pre-push hooks
bun run fmt              # Format files with built-in bun fmt
bun run fmt:check        # Check formatting (bun fmt --check)
bun run lint             # Lint with built-in bun lint
bun run lint:fix         # Auto-fix lint issues (bun lint --fix)
bun run lint:check       # Run lint check with zero warnings allowed
bun run commit           # Interactive Conventional Commit prompt (cz-git)
bun run typecheck        # Typecheck all 40 workspace packages and root scripts
bun run type-tests       # Verify packed local tarballs against external TS consumer contracts
bun run test             # Run test suites across all 40 workspace packages
bun run test:gate        # Run fast core & HTTP dispatch regression gate
bun run test:coverage    # Run coverage across all 40 workspace packages
bun run build            # Build all 40 workspace packages (1:1 ESM .js + .d.ts) in topological waves
bun run pack:check       # Pack tarballs, run strict publint, and run external consumer smoke test
bun run docs:dev         # Start bilingual Rspress docs site locally
bun run docs:build       # Build bilingual Rspress docs site
bun run changeset        # Record a changeset for the fixed @sunxjs/* version group
bun run release:dry-run  # Dry-run topological bun publish for all 40 packages
bun run verify           # Full local CI gate (build + fmt:check + lint:check + typecheck + docs:typecheck + test:gate + test + type-tests + pack:check)
```

Run a single package's tests:

```sh
bun --cwd packages/http test
bun --cwd packages/cache test
bun --cwd packages/schedule test:coverage
```
