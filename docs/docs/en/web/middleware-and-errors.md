# Middleware

`@sunxjs/http` middleware uses the classic onion model (`(ctx, next) => Response | Promise<Response>`) folded into a single execution chain at startup (with `sync: true` middlewares preserving Sunx's zero-Promise synchronous fast path). Core HTTP capabilities—including routing, validation, cookies, and server-side sessions ([Cookies & Sessions](/en/web/cookies))—are built directly into `@sunxjs/http`, while 16 zero-dependency cross-cutting middlewares ship as install-on-demand `@sunxjs/http-*` packages (including [`@sunxjs/http-static`](/en/web/static-files)). For HTTP status codes, `HttpError`, and `ErrorFilter`, see [Exception Filters](/en/web/exception-filters).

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
  type HttpContext,
  type HttpMiddleware,
  type HttpNext,
} from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";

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

## Global vs Controller (Scoped) vs Method Middleware

Middleware chains are compiled once at startup in deterministic **Global → Controller (Scoped) → Route Method** order:

```text
Global Middleware
  HttpModule.forRoot({ middleware })
    ──▶ app.use(...)
      ──▶ Controller (Scoped) Middleware
            ControllerEntry.middleware (explicit mode)
              ──▶ @Controller(..., { middleware }) / defineController(..., { middleware })
                ──▶ Class-level @Middleware(...)
                  ──▶ Method-level @Middleware(...)
                    ──▶ Input Validation -> Route Handler (with inner ErrorFilter)
```

| Scope | Coverage | Registration | Runs on unmatched routes (404 / OPTIONS)? |
| --- | --- | --- | --- |
| **Global Middleware** | All routes across the app | `HttpModule.forRoot({ middleware })`, `app.use(...)` | Yes (allows `cors()` to short-circuit preflights) |
| **Controller (Scoped) Middleware** | Only routes inside that controller | `@Controller(..., { middleware })`, class-level `@Middleware(...)`, `defineController(..., { middleware })`, `ControllerEntry.middleware` | No |
| **Method Middleware** | A single route handler | Method-level `@Middleware(...)` | No |

### Global Middleware

Global middleware applies to the entire HTTP application and is ideal for cross-cutting concerns such as `cors()`, `helmet()`, `health()`, timing, request logging, and global rate limiting. **Unmatched requests (such as `404` and `OPTIONS` preflights) also flow through the global middleware pipeline.**

There are two ways to register global middleware, executed outside-in:

1. **Module declaration (recommended):** `HttpModule.forRoot({ middleware: [...] })`
   Declared in your root/bootstrap module and runs outermost. Accepts all four `MiddlewareInput` forms (plain function, object instance, DI class/token, or `{ middleware, module }`):

```ts
import { defineModule } from "@sunxjs/core";
import { HttpModule } from "@sunxjs/http";
import { cors } from "@sunxjs/http-cors";
import { health } from "@sunxjs/http-health";
import { helmet } from "@sunxjs/http-helmet";

export const appModule = defineModule({
  name: "App",
  imports: [
    HttpModule.forRoot({
      middleware: [
        cors({ origin: "https://app.example.com", credentials: true }),
        helmet(),
        health(),
        timingMiddleware,
        AuditMiddleware, // DI class middleware
      ],
    }),
  ],
  providers: [AuditMiddleware],
});
```

2. **Dynamic append at bootstrap:** `app.use(...middlewares)`
   Call after `HttpFactory.create()` and before `app.listen()` or the first `app.inject()` call. Runs **after** `forRoot({ middleware })`. Calling it after routes have compiled throws `HttpDefinitionError`:

```ts
const app = await HttpFactory.create(appModule, { logger });
app.use(timingMiddleware, cors({ origin: "https://app.example.com" }));
await app.listen(3000);
```

### Controller (Scoped) Middleware

Controller middleware applies **only to routes declared inside that controller** and never runs for other controllers or unmatched requests. It fits resource- or module-level concerns such as authentication, role checks, scoped rate limits, and body limits.

All declaration styles below **preserve app-wide auto-discovery**:

1. **Class-level `@Middleware(...middlewares)`** (recommended, stackable)
   Decorates a `@Controller` class and accepts one or more middlewares. When multiple `@Middleware` decorators are stacked on the same class, they execute **top-to-bottom** in source order:

```ts
import { Controller, Get, Post, Middleware, type RouteContext } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

@Middleware(requireAuth)
@Controller("/billing")
export class BillingController {
  @Get("/invoices")
  list(ctx: RouteContext) {
    // Runs: global middleware -> requireAuth -> list
    return [];
  }

  @Middleware(requireAdmin, rateLimit({ limit: 10, window: 60_000 }))
  @Post("/refund")
  refund(ctx: RouteContext) {
    // Runs: global middleware -> requireAuth -> requireAdmin -> rateLimit -> refund
    return { refunded: true };
  }
}
```

2. **`@Controller(prefix, { middleware })` option** (or `@Controller({ prefix, middleware })`)
   Keeps the route prefix and controller-scoped middleware co-located on a single decorator:

```ts
@Controller("/orders", { middleware: [requireAuth, auditOrder] })
export class OrdersController {
  @Get("/")
  list() {
    // Runs: global middleware -> requireAuth -> auditOrder -> list
    return [];
  }
}
```

3. **Functional `defineController(prefix, { middleware }, setup)`**
   Functional controllers support the same `middleware` option with identical controller-level scoping.

4. **Explicit registration: `ControllerEntry.middleware`**
   When passing an explicit `controllers` list to `HttpModule.forRoot({ controllers: [...] })`, `{ controller, middleware }` attaches scoped middleware from the outside without modifying the controller class:

```ts
HttpModule.forRoot({
  controllers: [
    { controller: OrdersController, middleware: [requireAuth] },
  ],
});
```

:::tip Precedence when combining multiple styles on one controller

When combined on the same controller, middleware executes outside-in in this exact order:
`ControllerEntry.middleware` → `@Controller({ middleware })` → class-level `@Middleware(...)` → method-level `@Middleware(...)`.
(Note: `@Controller`'s `excludes` option **removes endpoints from route registration entirely**—it does not merely bypass middleware. To exempt a single route from a middleware, split it into another controller or use method-level `@Middleware` / `@SetMetadata` to opt out.)

:::

### Route (Method) Middleware

Route middleware applies **only to a single route handler**, making it ideal for sensitive or expensive endpoints (e.g. login rate limits, refund guards, body size limits, or webhook signature verification).

Two declaration styles are supported:

1. **Method-level `@Middleware(...middlewares)`** (stackable)
   Attach one or more middlewares directly to a route method. Arguments in a single call run **left-to-right**; stacked `@Middleware` decorators execute **top-to-bottom** in source order:

```ts
import { Controller, Get, Post, Middleware, type RouteContext } from "@sunxjs/http";
import { bodyLimit } from "@sunxjs/http-body-limit";
import { rateLimit } from "@sunxjs/http-rate-limit";

@Controller("/auth")
export class AuthController {
  @Get("/public")
  health() {
    // Runs without any route-level middleware
    return { ok: true };
  }

  @Middleware(rateLimit({ limit: 5, window: 60_000 }))
  @Middleware(bodyLimit({ maxBytes: 4 * 1024 }))
  @Post("/login")
  login(ctx: RouteContext) {
    // Runs: global middleware -> controller middleware -> rateLimit -> bodyLimit -> login
    return { token: "..." };
  }
}
```

2. **Functional `defineController` route `{ middleware }` option**
   Pass a `middleware` array in the options object of `r.get()`, `r.post()`, etc.:

```ts
import { defineController } from "@sunxjs/http";
import { rateLimit } from "@sunxjs/http-rate-limit";

export const authController = defineController("/auth", (r) => {
  r.post(
    "/login",
    { middleware: [rateLimit({ limit: 5, window: 60_000 })] },
    () => ({ token: "..." }),
  );
});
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
  type RouteContext,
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
  me(ctx: RouteContext) {
    const user = ctx.get(CURRENT_USER); // AuthUser | undefined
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

## Official Standalone HTTP Middleware Packages

To keep `@sunxjs/http` lean (with Cookies and Sessions built directly into core—see [Cookies & Sessions](/en/web/cookies)), Sunx publishes 16 zero-dependency production middlewares as standalone `@sunxjs/http-*` packages. Each middleware has its own dedicated page with installation, full API reference, and examples under **Middleware Collection**:

- Security & Boundaries: [CORS](/en/middlewares/cors) · [CSRF Protection](/en/middlewares/csrf) · [Helmet](/en/middlewares/helmet) · [Rate Limit](/en/middlewares/rate-limit) · [Body Limit](/en/middlewares/body-limit) · [IP Filter](/en/middlewares/ip-filter) · [Basic Auth](/en/middlewares/basic-auth) · [Webhook Verification](/en/middlewares/webhook)
- Caching & Transfer: [ETag](/en/middlewares/etag) · [Response Cache (SWR)](/en/middlewares/cache) · [Compression](/en/middlewares/compress) · [MessagePack](/en/middlewares/msgpack) · [Static Files](/en/middlewares/static) · [Reverse Proxy](/en/middlewares/proxy)
- Ops & Diagnostics: [Server-Timing](/en/middlewares/timing) · [Health Checks](/en/middlewares/health)

## Next Steps

For HTTP status codes (`HttpStatus` / `HttpStatusText`), the 9 built-in HTTP error subclasses, and custom DI-injectable `ErrorFilter`, see [Exception Filters](/en/web/exception-filters).
