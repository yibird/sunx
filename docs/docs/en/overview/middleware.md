# Middleware

Middleware runs around route handlers in an onion pipeline, making it ideal for cross-cutting concerns such as request logging, CORS, security headers, rate limiting, body size limits, and per-request context propagation.

## Onion pipeline and DI class middleware

Every middleware receives `(ctx: HttpContext, next: HttpNext)` and returns `Response | Promise<Response>`. Logic before `await next()` runs on the way in; logic after `await next()` inspects or transforms the response on the way out:

```ts
import { Injectable, LOGGER, type Logger } from "@sunxjs/core";
import type { HttpContext, HttpMiddleware, HttpNext } from "@sunxjs/http";

// 1. Functional middleware: the lightest option for stateless logic
export async function timingMiddleware(ctx: HttpContext, next: HttpNext): Promise<Response> {
  const start = performance.now();
  // Call next() to enter inner middleware or the handler (may only be called once)
  const res = await next();
  const elapsed = (performance.now() - start).toFixed(2);
  const headers = new Headers(res.headers);
  headers.set("x-response-time", `${elapsed}ms`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// 2. DI class middleware: injects any provider visible in its module (e.g. LOGGER)
@Injectable(LOGGER)
export class RequestLoggerMiddleware implements HttpMiddleware {
  constructor(private readonly logger: Logger) {}

  async handle(ctx: HttpContext, next: HttpNext): Promise<Response> {
    this.logger.info("Incoming request", { method: ctx.method, path: ctx.path });
    const res = await next();
    this.logger.info("Request completed", {
      method: ctx.method,
      path: ctx.path,
      status: res.status,
    });
    return res;
  }
}
```

:::warning `next()` may only be called once

Calling `next()` more than once for the same request rejects with `Error("next() called multiple times.")`. To short-circuit a request (for example on auth failure or a cache hit), simply return a `Response` or throw an `HttpError` without calling `next()`.

:::

## All 4 `MiddlewareInput` forms

Anywhere Sunx accepts `middleware` (global, controller, or route), all four forms below are supported:

| Form | Example | Description |
| --- | --- | --- |
| **Function** (`HttpMiddlewareFn`) | `timingMiddleware` | `(ctx, next) => Response \| Promise<Response>` for stateless cross-cutting logic |
| **Object** (`HttpMiddleware`) | `{ handle(ctx, next) { ... } }` or `cors()` | Object implementing `handle`; returned by every built-in middleware factory |
| **DI token / class** (`InjectionToken<HttpMiddleware>`) | `RequestLoggerMiddleware` | Resolved from the DI container (must be registered in a module's `providers`) |
| **Module-scoped entry** (`MiddlewareEntry`) | `{ middleware: RequestLoggerMiddleware, module: AuditModule }` | Explicitly selects the owning module when multiple modules register the same middleware token |

## 3 mounting levels and execution order

Middleware can be mounted at three levels and executes **outside-in on entry, inside-out on exit**:

```text
Global (forRoot -> app.use)
  -> [optional: controllers entry-level middleware]
    -> Controller (@Controller / @Middleware)
      -> Route (@Middleware)
        -> Handler
      <- Route
    <- Controller
  <- [optional: controllers entry-level middleware]
<- Global
```

```ts
// src/app.module.ts
import { Module } from "@sunxjs/core";
import { Controller, Get, HttpModule, Middleware } from "@sunxjs/http";
import { RequestLoggerMiddleware, timingMiddleware } from "./middleware.ts";

// Controller-scoped and route-level mounting
@Middleware(mw1, mw2) // Equivalent to @Controller("/cats", { middleware: [mw1, mw2] })
@Controller("/cats")
export class CatsController {
  // Applies only to this route, inside controller middleware
  @Middleware(mw3)
  @Get("/")
  list() {
    return ["Milo", "Luna"];
  }
}

@Module({
  imports: [
    HttpModule.forRoot({
      // Global level (style A): declared in HttpModule.forRoot, runs outermost
      middleware: [timingMiddleware, RequestLoggerMiddleware],
    }),
  ],
  providers: [RequestLoggerMiddleware, CatsController],
})
export class AppModule {}
```

```ts
// src/main.ts
import { HttpFactory } from "@sunxjs/http";
import { AppModule } from "./app.module.ts";
import { extraGlobalMiddleware } from "./middleware.ts";

const app = await HttpFactory.create(AppModule);
// Global level (style B): appended after forRoot({ middleware }); must run before app.listen() / route compilation
app.use(extraGlobalMiddleware);
await app.listen(3000);
```

:::tip Order of stacked `@Middleware` decorators

When multiple `@Middleware(...)` decorators are stacked on the same class or method (e.g. `@Middleware(mwA)` above `@Middleware(mwB)`), Sunx preserves source order so the **top decorator runs first** (`mwA -> mwB`).

:::

## Typed per-request state with `createStateKey`

Middleware and handlers often share per-request values such as a `requestId` or authenticated principal. Use `createStateKey<T>` to create a typed key instead of passing raw symbols around `ctx.state`:

```ts
// src/state.ts
import { createStateKey, type HttpContext, type HttpNext } from "@sunxjs/http";

// Unique state key typed to string
export const REQUEST_ID = createStateKey<string>("req.id");

export async function requestIdMiddleware(ctx: HttpContext, next: HttpNext): Promise<Response> {
  const id = ctx.headers.get("x-request-id") ?? Bun.randomUUIDv7();
  // Store strongly typed per-request state
  ctx.set(REQUEST_ID, id);
  const res = await next();
  const headers = new Headers(res.headers);
  headers.set("x-request-id", id);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
```

Read it in handlers with `ctx.get(REQUEST_ID)` (inferred as `string | undefined`). `ctx.has(REQUEST_ID)` and `ctx.delete(REQUEST_ID)` are also available.

## Official Standalone HTTP Middleware Packages

To keep `@sunxjs/http` focused on core HTTP primitives (routing, validation, built-in cookies, and built-in sessions), Sunx publishes 16 zero-dependency middleware packages that you install on demand:

| Package | Factory | Purpose |
| --- | --- | --- |
| `@sunxjs/http-cors` | `cors(options?)` | Sets CORS headers and handles `OPTIONS` preflight requests |
| `@sunxjs/http-helmet` | `helmet(options?)` | Adds standard HTTP security response headers (HSTS, CSP, Frame-Options, etc.) |
| `@sunxjs/http-csrf` | `csrf(options?)` | Validates `Sec-Fetch-Site`, `Origin`/`Referer`, or double-submit cookies against CSRF |
| `@sunxjs/http-body-limit` | `bodyLimit(options)` | Enforces maximum request body bytes, returning `413` when exceeded |
| `@sunxjs/http-etag` | `etag(options?)` | Computes SHA-256 `ETag` values and answers matching `If-None-Match` requests with `304` |
| `@sunxjs/http-rate-limit` | `rateLimit(options)` | Enforces windowed rate limits with `RateLimit-*` / `Retry-After` headers (`429` when exceeded) |
| `@sunxjs/http-health` | `health(options?)` | Exposes liveness and readiness probe endpoints (auto-exempt during drain; `503` on failure) |
| `@sunxjs/http-timing` | `timing(options?)` | Sub-microsecond `Bun.nanoseconds()` W3C `Server-Timing` headers with zero-Promise sync fast path |
| `@sunxjs/http-static` | `serveStatic(options)` | Zero-copy `Bun.file()` static file and SPA serving (`304`, `206` ranges, symlink guard) |
| `@sunxjs/http-msgpack` | `msgpack(options?)` | `application/msgpack` payload decoding & response negotiation with zero-Promise JSON fast path |
| `@sunxjs/http-compress` | `compress(options?)` | Bun 1.5 native `zstd` / `br` / `gzip` / `deflate` response compression |
| `@sunxjs/http-ip-filter` | `ipFilter(options)` | Precompiled 32-bit IPv4 & 128-bit `BigInt` IPv6 CIDR masks with zero hot-path regexes |
| `@sunxjs/http-webhook` | `webhook(options)` | `timingSafeEqual` raw-byte webhook signature verification, key rotation, replay window & `ctx.webhook` |
| `@sunxjs/http-proxy` | `proxy(options)` | Zero-buffered Bun `fetch()` streaming reverse proxy with RFC 9110 hop-by-hop stripping, `X-Forwarded-*`, `504` timeout & SSRF origin locking |
| `@sunxjs/http-cache` | `cache(options?)` | `stale-while-revalidate` response cache with weak ETag/`304`, single-flight stampede protection & `bun:sqlite` persistence |
| `@sunxjs/http-basic-auth` | `basicAuth(options)` | Startup SHA-256 pre-hashed HTTP Basic Auth with anti-enumeration `timingSafeEqual` verification |

For the full comparison between global and controller-scoped middleware, advanced options, and each `@sunxjs/http-*` package, see [Middleware](/en/web/middleware-and-errors). For `ErrorFilter` and `HttpError`, see [Exception Filters](/en/web/exception-filters).
