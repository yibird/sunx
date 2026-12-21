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
import { Injectable, Module } from "@sunxjs/core";
import { Controller, Get, HttpModule, Middleware } from "@sunxjs/http";
import { RequestLoggerMiddleware, timingMiddleware } from "./middleware.ts";

// Controller-level and route-level mounting
@Injectable()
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

## 7 zero-dependency built-in middlewares

`@sunxjs/http` ships 7 zero-dependency built-in middleware factories out of the box:

| Middleware | Purpose | Key options and defaults |
| --- | --- | --- |
| `cors(options?)` | Sets CORS headers and handles `OPTIONS` preflight requests | `origin` (default `"*"`), `methods`, `allowedHeaders`, `exposedHeaders`, `credentials`, `maxAge`, `optionsSuccessStatus` (default `204`) |
| `securityHeaders(options?)` | Adds standard HTTP security response headers | `contentTypeOptions` (`"nosniff"`), `frameOptions` (`"DENY"`), `referrerPolicy` (`"no-referrer"`), `crossOriginOpenerPolicy` (`"same-origin"`), `hsts`, `csp`, `permissionsPolicy` |
| `csrf(options?)` | Validates `Sec-Fetch-Site`, `Origin`/`Referer`, or double-submit cookies against CSRF | `safeMethods` (`["GET", "HEAD", "OPTIONS"]`), `trustedOrigins`, `allowSameSite`, `requireOrigin`, `doubleSubmit`, `skip` |
| `bodyLimit(options)` | Enforces maximum request body bytes, returning `413` when exceeded | `maxBytes` (required, positive integer), `message` |
| `etag(options?)` | Computes SHA-256 `ETag` values and answers matching `If-None-Match` requests with `304` | `weak` (default `true`), `maxBytes` (default `5 MiB`) |
| `rateLimit(options)` | Enforces windowed rate limits with `RateLimit-*` / `Retry-After` headers (`429` when exceeded) | `limit` (required, positive integer), `windowMs` (default `60_000`), `keyGenerator` (default `ctx.ip ?? "global"`), `store`, `maxEntries` (default `10_000`), `skip` |
| `healthCheck(options?)` | Exposes liveness and readiness probe endpoints (`GET`/`HEAD` only; `503` on failure) | `livenessPath` (default `"/livez"`), `readinessPath` (default `"/readyz"`), `checks`, `timeoutMs` (default `5_000`) |

For advanced configuration, `ErrorFilter`, and `HttpError` mapping, continue to [Middleware, State & Error Handling](/en/web/middleware-and-errors).
