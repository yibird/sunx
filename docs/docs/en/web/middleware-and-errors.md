# Middleware, State & Errors

`@sunxjs/http` middleware uses the classic onion model (`async (ctx, next) => Response`) folded into a single execution chain at startup. Combined with typed state keys, 7 zero-dependency built-in production middlewares, 9 shorthand HTTP error classes, and an injectable `ErrorFilter`, you have everything needed for cross-cutting concerns.

## All 4 `MiddlewareInput` Forms

Every middleware registration point (`HttpModule.forRoot({ middleware })`, `app.use(...)`, `@Middleware(...)`, and `ControllerEntry.middleware`) accepts all four forms interchangeably:

| Form | Type | Typical Use Case |
| --- | --- | --- |
| 1. Plain function | `HttpMiddlewareFn`: `(ctx, next) => Response \| Promise<Response>` | Lightweight stateless logic (timing, header injection, simple guards) |
| 2. Middleware object | `HttpMiddleware`: `{ handle(ctx, next) { ... } }` | Factory-configured instances (e.g. `cors()`, `rateLimit()`, `httpLogging()`) |
| 3. DI class or token | `InjectionToken<HttpMiddleware>` | Class middleware injecting services, config, or logger (module auto-inferred when unique class Provider) |
| 4. Explicit entry | `{ middleware: Token, module?: ModuleInput }` | Factory, `useValue`, or alias tokens—or disambiguating a token declared in multiple modules |

```ts
import { Injectable, LOGGER, createToken, defineModule, type Logger } from "@sunxjs/core";
import {
  HttpModule,
  UnauthorizedError,
  cors,
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";

// 1. Plain function middleware
const timingMiddleware = async (ctx: HttpContext, next: HttpNext) => {
  const start = performance.now();
  const res = await next();
  res.headers.set("x-response-time", `${(performance.now() - start).toFixed(2)}ms`);
  return res;
};

// 2. Direct HttpMiddleware instance
const apiVersionHeader: HttpMiddleware = {
  async handle(_ctx, next) {
    const res = await next();
    res.headers.set("x-api-version", "2026-01");
    return res;
  },
};

// 3. DI class middleware (dependencies injected, module inferred automatically)
@Injectable(LOGGER)
export class AuditMiddleware implements HttpMiddleware {
  constructor(private readonly logger: Logger) {}

  async handle(ctx: HttpContext, next: HttpNext) {
    const res = await next();
    this.logger.info("request audited", { method: ctx.method, path: ctx.path, status: res.status });
    return res;
  }
}

// 4. Factory token middleware (requires explicit module)
const API_KEY_GUARD = createToken<HttpMiddleware>("API_KEY_GUARD");
const authModule = defineModule({
  name: "Auth",
  providers: [
    AuditMiddleware,
    {
      provide: API_KEY_GUARD,
      useFactory: (): HttpMiddleware => ({
        handle(ctx, next) {
          if (ctx.headers.get("x-api-key") !== "secret") {
            throw new UnauthorizedError("Invalid API key");
          }
          return next();
        },
      }),
    },
  ],
});

const http = HttpModule.forRoot({
  middleware: [
    cors(),                                          // Form 2: object instance
    timingMiddleware,                                // Form 1: plain function
    apiVersionHeader,                                // Form 2: object instance
    AuditMiddleware,                                 // Form 3: DI class token
    { middleware: API_KEY_GUARD, module: authModule }, // Form 4: explicit { middleware, module }
  ],
});
```

## Execution Order and Scopes

Middleware chains are compiled once at startup in deterministic **Global → Controller → Method** order:

```text
HttpModuleOptions.middleware
  ──▶ app.use(...)
    ──▶ ControllerEntry.middleware (explicit mode)
      ──▶ Class-level @Middleware(...)
        ──▶ Method-level @Middleware(...)
          ──▶ Input Validation -> Route Handler (with inner ErrorFilter)
```

### Appending Global Middleware: `app.use(...)`

Call `app.use(...)` after `HttpFactory.create()` and before `app.listen()` or the first `app.inject()` call (calling it after routes have compiled throws `HttpDefinitionError`):

```ts
const app = await HttpFactory.create(rootModule, { logger });
app.use(timingMiddleware, cors({ origin: "https://app.example.com" }));
await app.listen(3000);
```

### Class and Method `@Middleware(...)`

`@Middleware` decorates `@Controller` classes or individual route methods **without disabling app-wide auto-discovery**. Multiple stacked `@Middleware` decorators always run in top-to-bottom source order:

```ts
import { Controller, Get, Post, Middleware, rateLimit, type Input } from "@sunxjs/http";

@Middleware(requireAuth)
@Controller("/billing")
export class BillingController {
  @Get("/invoices")
  list(input: Input) {
    // Runs: global middleware -> requireAuth -> list
    return [];
  }

  @Middleware(requireAdmin, rateLimit({ limit: 10, windowMs: 60_000 }))
  @Post("/refund")
  refund(input: Input) {
    // Runs: global middleware -> requireAuth -> requireAdmin -> rateLimit -> refund
    return { refunded: true };
  }
}
```

## Typed State Keys and Route Metadata

### Shared Request State: `createStateKey<T>()`

Avoid mutating `req` or using collision-prone string keys. Create isolated, type-safe keys with `createStateKey<T>()` and read/write them via `ctx.get()` / `ctx.set()` (zero `Map` allocation until the first `set()`):

```ts
import {
  Controller,
  Get,
  UnauthorizedError,
  Middleware,
  createStateKey,
  type HttpContext,
  type HttpNext,
  type Input,
} from "@sunxjs/http";

interface AuthUser {
  readonly id: string;
  readonly role: "admin" | "member";
}

export const CURRENT_USER = createStateKey<AuthUser>("app:currentUser");

export const requireAuth = async (ctx: HttpContext, next: HttpNext) => {
  const token = ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new UnauthorizedError("Missing bearer token");
  ctx.set(CURRENT_USER, { id: "u_42", role: "admin" });
  return next();
};

@Middleware(requireAuth)
@Controller("/me")
export class ProfileController {
  @Get("/")
  me(input: Input) {
    const user = input.get(CURRENT_USER); // AuthUser | undefined
    return { user };
  }
}
```

### Declarative Route Metadata: `createMetadataKey<T>()` and `@SetMetadata`

Pair `createMetadataKey` with `@SetMetadata` to attach static metadata (roles, audit tags, feature flags) to classes or route methods and read it with zero overhead via `ctx.route.metadata.get(key)` (method-level overrides class-level):

```ts
import {
  Controller,
  ForbiddenError,
  Get,
  SetMetadata,
  createMetadataKey,
  type HttpContext,
  type HttpNext,
} from "@sunxjs/http";

const ROLES = createMetadataKey<readonly string[]>("app:roles");

const requireRole = async (ctx: HttpContext, next: HttpNext) => {
  const required = ctx.route.metadata.get(ROLES) as readonly string[] | undefined;
  const user = ctx.get(CURRENT_USER);
  if (required && (!user || !required.includes(user.role))) {
    throw new ForbiddenError("Insufficient permissions");
  }
  return next();
};

@Controller("/admin")
export class AdminController {
  @Get("/settings")
  @SetMetadata(ROLES, ["admin"])
  settings() {
    return { maintenanceMode: false };
  }
}
```

## 7 Built-In Zero-Dependency Production Middlewares

`@sunxjs/http` ships with seven production middlewares that require zero external packages and return standard `HttpMiddleware` objects.

### 1. `cors(options?)`

Supports static allowlists, `RegExp`, mixed `(string | RegExp)[]` arrays, async origin callbacks, `credentials` with automatic `Origin` reflection + `Vary: Origin`, WICG Private Network Access, and automatic `OPTIONS` preflight short-circuiting (via unmatched routes flowing through global middleware—no `@Options` routes needed).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `origin` | `boolean \| string \| RegExp \| readonly (string \| RegExp)[] \| (origin, ctx) => ...` | `"*"` | Allowed origin rule; reflects request `Origin` with `Vary: Origin` when `credentials: true` and `origin: "*"` |
| `methods` | `readonly string[] \| string` | `["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"]` | Preflight `Access-Control-Allow-Methods` |
| `allowedHeaders` | `readonly string[] \| string` | Reflects request | Echoes `Access-Control-Request-Headers` + `Vary` when omitted |
| `exposedHeaders` | `readonly string[] \| string` | `undefined` | `Access-Control-Expose-Headers` |
| `credentials` | `boolean` | `false` | Emits `Access-Control-Allow-Credentials: true` |
| `allowPrivateNetwork` | `boolean` | `false` | Responds to `Access-Control-Request-Private-Network: true` preflights with `Access-Control-Allow-Private-Network: true` |
| `maxAge` | `number` | `undefined` | Preflight cache TTL in seconds (non-negative integer) |
| `optionsSuccessStatus` | `number` | `204` | Preflight response status (`200`–`299`) |
| `preflightContinue` | `boolean` | `false` | When `true`, forwards preflight requests downstream instead of short-circuiting |

```ts
cors({
  origin: [
    "https://app.example.com",
    /^https:\/\/[a-z0-9-]+\.preview\.example\.com$/,
  ],
  credentials: true,
  exposedHeaders: ["x-request-id", "ratelimit-remaining"],
  maxAge: 86_400,
});
```

### 2. `csrf(options?)`

Modern CSRF protection designed to pair with [cookie authentication](/en/web/cookies): enforces Fetch Metadata (`Sec-Fetch-Site`) and `Origin`/`Referer` checks, with optional stateless double-submit cookies compared via `timingSafeEqual`. Rejects invalid state-changing requests with `ForbiddenError` (`403`).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `safeMethods` | `readonly string[]` | `["GET", "HEAD", "OPTIONS"]` | Safe HTTP methods exempt from CSRF blocking |
| `trustedOrigins` | `readonly (string \| RegExp)[]` | `[]` | Additional trusted cross-site origins (strings or `RegExp`) |
| `allowSameSite` | `boolean` | `false` | Allow `Sec-Fetch-Site: same-site` requests across sibling subdomains |
| `requireOrigin` | `boolean` | `false` | Reject requests missing `Sec-Fetch-Site`, `Origin`, and `Referer` |
| `doubleSubmit` | `boolean \| CsrfDoubleSubmitOptions` | `undefined` | Enables stateless double-submit cookies: issues a 32-byte random token on safe methods and requires a matching header on mutations |
| `skip` | `(ctx) => boolean \| Promise<boolean>` | `undefined` | Skips CSRF validation when returning `true` (e.g. webhooks) |
| `message` | `string` | `"CSRF validation failed"` | Error message passed to `ForbiddenError` |

```ts
csrf({
  trustedOrigins: ["https://app.example.com"],
  doubleSubmit: {
    cookieName: "csrf-token",
    headerName: "x-csrf-token",
    cookieOptions: { path: "/", secure: true, sameSite: "lax", httpOnly: false },
  },
  skip: (ctx) => ctx.path.startsWith("/webhooks/"),
});
```

### 3. `securityHeaders(options?)`

Precomputes a static header table at startup and only sets headers not already present on the response. Pass `false` for any option to disable its default header.

| Option | Response Header | Default |
| --- | --- | --- |
| `contentTypeOptions` | `X-Content-Type-Options` | `"nosniff"` |
| `frameOptions` | `X-Frame-Options` | `"DENY"` |
| `referrerPolicy` | `Referrer-Policy` | `"no-referrer"` |
| `crossOriginOpenerPolicy` | `Cross-Origin-Opener-Policy` | `"same-origin"` |
| `crossOriginResourcePolicy` | `Cross-Origin-Resource-Policy` | Unset |
| `hsts` | `Strict-Transport-Security` | Unset (`true` → `max-age=31536000; includeSubDomains`; also accepts `{ maxAge, includeSubDomains, preload }`) |
| `csp` | `Content-Security-Policy` | Unset |
| `permissionsPolicy` | `Permissions-Policy` | Unset |

```ts
securityHeaders({
  hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
  csp: "default-src 'self'",
  frameOptions: "SAMEORIGIN",
});
```

### 4. `rateLimit(options)`

Fixed-window rate limiter backed by a **bounded in-memory store** by default (with `.unref()` periodic sweeps and oldest-entry eviction at `maxEntries` to prevent OOM), or any pluggable `RateLimitStore` such as Redis or `@sunxjs/cache`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `limit` | `number` (required) | — | Maximum requests allowed per window (positive integer) |
| `windowMs` | `number` | `60_000` | Window duration in milliseconds |
| `keyGenerator` | `(ctx) => string \| Promise<string>` | `ctx.ip ?? "global"` | Key extractor (user ID, API key, tenant, IP, etc.) |
| `skip` | `(ctx) => boolean \| Promise<boolean>` | `undefined` | Skips rate limiting when returning `true` |
| `store` | `RateLimitStore` | Bounded memory store | Custom backend implementing `consume(key, windowMs) => { count, resetAt }` |
| `maxEntries` | `number` | `10_000` | Maximum keys retained by the built-in memory store |
| `headers` | `boolean` | `true` | Emits `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` |
| `message` | `string` | `"Too Many Requests"` | Message passed to `TooManyRequestsError` |

When exceeded, throws `TooManyRequestsError` (`429`) with `Retry-After` and `RateLimit-*` headers:

```ts
import { rateLimit, type RateLimitStore } from "@sunxjs/http";

// Distributed Redis store example (atomic INCR + PEXPIRE)
const redisRateLimitStore: RateLimitStore = {
  async consume(key, windowMs) {
    const bucketKey = `rl:${key}`;
    const count = await redis.incr(bucketKey);
    let ttl = await redis.pttl(bucketKey);
    if (count === 1 || ttl < 0) {
      await redis.pexpire(bucketKey, windowMs);
      ttl = windowMs;
    }
    return { count, resetAt: Date.now() + ttl };
  },
};

const apiRateLimit = rateLimit({
  limit: 120,
  windowMs: 60_000,
  store: redisRateLimitStore,
  keyGenerator: (ctx) => ctx.get(CURRENT_USER)?.id ?? ctx.ip ?? "anonymous",
  skip: (ctx) => ctx.path === "/livez" || ctx.path === "/readyz",
});
```

### 5. `bodyLimit(options)`

Global or per-route request payload cap: fast-rejects via `Content-Length` without reading the body, and counts bytes on a cloned stream for chunked/unknown-length bodies without consuming the original `ctx.request` (fully compatible with downstream schema validation). Throws `HttpError(413)` when exceeded.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxBytes` | `number` (required) | — | Maximum allowed request body size in bytes (positive integer) |
| `message` | `string` | `"Request body exceeds limit"` | Error message for `413` responses |

```ts
bodyLimit({ maxBytes: 1024 * 1024 }); // 1 MiB
```

### 6. `etag(options?)`

RFC 9110 SHA-256 ETag and `If-None-Match` conditional caching middleware for cacheable 2xx `GET`/`HEAD` responses (automatically skips SSE streams, `Cache-Control: no-store`, and oversized payloads). Returns `304 Not Modified` without body while preserving `ETag`, `Cache-Control`, `Vary`, and `Set-Cookie` headers.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `weak` | `boolean` | `true` | Emit weak ETags (`W/"..."`) |
| `maxBytes` | `number` | `5_242_880` (5 MiB) | Maximum response payload size hashed; larger responses bypass buffering |

```ts
etag({ weak: true, maxBytes: 2 * 1024 * 1024 });
```

### 7. `healthCheck(options?)`

Kubernetes-friendly liveness and readiness probes responding to `GET` and `HEAD` with `Cache-Control: no-store`:

- **`livenessPath` (default `"/livez"`)**: Always returns `200 {"status":"ok"}` and is **automatically exempt during `draining`** by `HttpServer`, preventing kubelet from killing a pod while it finishes in-flight work.
- **`readinessPath` (default `"/readyz"`)**: Runs all `checks` in parallel bounded by `timeoutMs`; returns `200` when all pass and `503` with per-check status if any check returns `false`, throws, or times out. During `draining`, the drain gate immediately responds with `503` so load balancers stop routing traffic.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `livenessPath` | `string \| false` | `"/livez"` | Liveness probe path; pass `false` to disable |
| `readinessPath` | `string \| false` | `"/readyz"` | Readiness probe path; pass `false` to disable |
| `checks` | `Record<string, () => void \| boolean \| Promise<void \| boolean>>` | `{}` | Dependency checks executed in parallel on readiness requests |
| `timeoutMs` | `number` | `5_000` | Per-check timeout in milliseconds |

```ts
healthCheck({
  livenessPath: "/livez",
  readinessPath: "/readyz",
  timeoutMs: 3_000,
  checks: {
    database: async () => await db.ping(),
    cache: async () => await cache.ping(),
  },
});
```

## `HttpStatus` and the 9 Shorthand HTTP Errors

### `HttpStatus` and `HttpStatusText`

`@sunxjs/http` exports the complete IANA status code map `HttpStatus` and RFC reason phrases `HttpStatusText` (keeping both `CONTENT_TOO_LARGE` / `PAYLOAD_TOO_LARGE` for 413 and `UNPROCESSABLE_CONTENT` / `UNPROCESSABLE_ENTITY` for 422):

```ts
import { HttpError, HttpStatus } from "@sunxjs/http";

throw new HttpError(HttpStatus.PAYMENT_REQUIRED, "Subscription expired", {
  code: "BILLING_REQUIRED",
  details: { plan: "pro" },
  headers: { "x-billing-portal": "https://billing.example.com" },
});
```

### All 9 Shorthand Subclasses

`HttpError` accepts any integer status `400`–`599` plus `{ cause?, details?, headers?, expose?, code? }`. For common cases, throw one of the 9 semantic subclasses:

| Error Class | Status | Default `expose` | Typical Meaning |
| --- | --- | --- | --- |
| `BadRequestError` | `400` | `true` | Malformed request or invalid client precondition |
| `UnauthorizedError` | `401` | `true` | Missing, invalid, or expired authentication credentials |
| `ForbiddenError` | `403` | `true` | Authenticated caller lacks permission |
| `NotFoundError` | `404` | `true` | Requested resource does not exist |
| `ConflictError` | `409` | `true` | Duplicate key or optimistic concurrency conflict |
| `UnprocessableEntityError` | `422` | `true` | Syntactically valid input violating domain rules |
| `TooManyRequestsError` | `429` | `true` | Rate limit or quota exceeded |
| `InternalServerError` | `500` | `false` | Server-side failure (hides details from clients, logs originals server-side) |
| `ServiceUnavailableError` | `503` | `true` | Upstream outage, circuit open, or maintenance mode |

:::info `@sunxjs/http` Error Hierarchy

`@sunxjs/http` separates runtime HTTP errors from startup definition errors via typed exception classes:
- `HttpError` (plus 9 status subclasses): exposes `status`, `expose`, `details`, `headers`, and optional application-defined `code?: string`
- `HttpValidationError`: extends `HttpError` (`status: 400`) with normalized `issues`
- `HttpDefinitionError`: startup/definition errors (route collisions, invalid cookie prefixes, bad wiring)
- `HttpShutdownTimeoutError`: HTTP drain timeout error (`phase`, `timeoutMs`)

See [Errors, Events & Logs](/en/reference/conventions) for the full cross-package map.

:::

## Custom Injectable `ErrorFilter`

`@sunxjs/http` has a single error-handling extension point: subclass `ErrorFilter` and override `handleError(error, ctx)`.

The built-in `ErrorFilter` handles errors as follows:
1. If `error instanceof Response`, returns it verbatim.
2. If `error instanceof HttpError` (including all 9 shorthand classes and `HttpValidationError`):
   - When `error.expose === false`, logs the underlying error via the injected `Logger` (`event: "http.error.hidden"`) and returns only the standard status text to clients.
   - Emits `{ statusCode, message, details? }` JSON and merges `error.headers`.
   - When constructed with `{ includeCode: true }` (e.g. `super(logger, { includeCode: true })`), also includes `"code"` in the JSON payload whenever `error.code` is defined.
3. For any other unknown error, logs `event: "http.error.unhandled"` and returns generic `500 Internal Server Error`.

### Mapping Domain Errors Inside the Middleware Chain

Because `ErrorFilter` runs inside the innermost middleware terminal, registering a DI-managed subclass lets you inject `LOGGER` or domain services and map domain errors cleanly—while outer logging, OpenTelemetry spans, CORS headers, and `CookieJar` remain fully intact:

```ts
import { Injectable, LOGGER, defineModule, type Logger } from "@sunxjs/core";
import {
  ErrorFilter,
  HttpModule,
  HttpStatus,
  HttpValidationError,
  type HttpContext,
} from "@sunxjs/http";

export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number = HttpStatus.UNPROCESSABLE_ENTITY,
  ) {
    super(message);
  }
}

@Injectable(LOGGER)
export class AppErrorFilter extends ErrorFilter {
  constructor(private readonly logger: Logger) {
    // Include custom `code` in JSON responses whenever an HttpError sets one
    super(logger, { includeCode: true });
  }

  override handleError(error: unknown, ctx: HttpContext): Response | Promise<Response> {
    if (error instanceof DomainError) {
      return ctx.json(
        {
          statusCode: error.httpStatus,
          code: error.code,
          message: error.message,
        },
        { status: error.httpStatus },
      );
    }

    if (error instanceof HttpValidationError) {
      return ctx.json(
        {
          statusCode: 400,
          code: "VALIDATION_FAILED",
          message: error.message,
          issues: error.issues,
        },
        { status: 400 },
      );
    }

    // Fall back to default framework error formatting
    return super.handleError(error, ctx);
  }
}

const errorModule = defineModule({
  name: "Errors",
  providers: [AppErrorFilter],
});

const rootModule = defineModule({
  name: "Root",
  imports: [
    errorModule,
    HttpModule.forRoot({
      onError: AppErrorFilter,
    }),
  ],
});
```

:::warning `onError` Registration Rules

`HttpModuleOptions.onError` must be a class extending `ErrorFilter`, registered as a class Provider in **exactly one** imported module. Missing or ambiguous registrations fail immediately at startup with `HttpDefinitionError`. If a custom `ErrorFilter` itself throws at runtime, the server logs `event: "http.errorFilter.failed"` and safely falls back to a generic `500` JSON response without dropping the connection.

:::
