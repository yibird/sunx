# Controllers, Routing & Responses

In `@sunxjs/http`, a Controller is a standard `@sunxjs/core` class Provider: it receives dependencies through constructor injection just like any service, while declaring route metadata via decorators or the decorator-free `defineController()` helper.

## Declaring Controllers and Routes

### Route Decorators

`@sunxjs/http` exports decorators for all standard HTTP verbs:

- `@Controller(prefix?)` / `@Controller(options)` / `@Controller(prefix, options)`: Declares the controller path prefix, controller-level middleware, and excluded endpoints (see [`@Controller` Options & Excluding Endpoints](#controller-options--excluding-endpoints)).
- `@Get(path?, schemas?)`
- `@Post(path?, schemas?)` (default success status `201`)
- `@Put(path?, schemas?)`
- `@Patch(path?, schemas?)`
- `@Delete(path?, schemas?)`
- `@Head(path?, schemas?)`
- `@Options(path?, schemas?)`
- `@Sse(path?, schemas?)` (see [Server-Sent Events](/en/web/sse))

```ts
import {
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Put,
  type Input,
} from "@sunxjs/http";

@Controller("/users")
export class UsersController {
  constructor(private readonly users: UserService) {}

  @Get("/")
  list(input: Input) {
    const page = Number(input.query.get("page") ?? "1");
    return this.users.list(page);
  }

  @Get("/:id")
  find(input: Input<{}, "/:id">) {
    return this.users.find(input.params.id);
  }

  @Post("/", { responseHeaders: { "x-created-by": "sunx" } })
  create(input: Input) {
    return { id: "u_1" }; // POST defaults to 201 Created
  }

  @Put("/:id")
  replace(input: Input<{}, "/:id">) {
    return { id: input.params.id, replaced: true };
  }

  @Patch("/:id")
  update(input: Input<{}, "/:id">) {
    return { id: input.params.id, updated: true };
  }

  @Delete("/:id")
  remove(input: Input<{}, "/:id">) {
    this.users.delete(input.params.id);
    return null; // null / undefined automatically yields 204 No Content
  }
}
```

### `@Controller` Options & Excluding Endpoints

`@Controller` supports three call signatures:

- `@Controller(prefix?)`: Sets only the route prefix (defaults to `"/"`).
- `@Controller(options)`: Accepts a full `ControllerOptions` object.
- `@Controller(prefix, options)`: Sets the prefix as the first argument and additional options as the second (`prefix`/`path` cannot be repeated inside `options`).

#### `ControllerOptions` Reference

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `prefix` | `string` | `"/"` | Controller route prefix (e.g. `"/users"`, auto-normalized; cannot be combined with `path`) |
| `path` | `string` | `undefined` | Alias for `prefix` matching `defineController({ path })` (cannot be combined with `prefix`) |
| `middleware` | `readonly MiddlewareInput[]` | `undefined` | Controller-level middleware applied to all routes on this controller (equivalent to class-level `@Middleware(...)`) |
| `excludes` | `readonly ControllerExcludeRule[]` | `[]` | Endpoints to exclude — excluded routes are **neither registered as HTTP routes nor exposed** by `describeController()` / `@sunxjs/openapi` |

#### `excludes` Matching Rules (`ControllerExcludeRule`)

| Format | Examples | Behavior |
| --- | --- | --- |
| Handler method name | `"remove"`, `"debug"` | Excludes the route by handler method name (including routes inherited from base classes) |
| Relative sub-path (leading `/`) | `"/internal"`, `"/export"` | Excludes **all HTTP methods** at that sub-path under the controller |
| `"METHOD /path"` string | `"DELETE /:id"`, `"POST /debug"` | Excludes only the matching HTTP method + relative sub-path (case-insensitive verb, normalized path) |
| `{ method?, path }` object | `{ method: "PATCH", path: "/:id" }`, `{ path: "/debug" }` | Structured rule; omitting `method` excludes all HTTP methods at that sub-path |

:::tip Base Controller Inheritance & Feature-Flagging Endpoints

Route discovery walks the prototype chain, inheriting route handlers as well as class-level `@SetMetadata` and `@Middleware` from base classes (with subclass declarations taking precedence). Pairing inheritance with `excludes` lets you reuse generic CRUD base controllers while disabling unwanted mutations, or turn off debug endpoints by environment (excluding all declared routes on a controller is allowed without throwing a startup error):

:::

```ts
import { Controller, Delete, Get, Post, Put, type Input } from "@sunxjs/http";

abstract class BaseCrudController {
  @Get("/")
  list() {
    return [];
  }

  @Get("/:id")
  find(input: Input<{}, "/:id">) {
    return { id: input.params.id };
  }

  @Put("/:id")
  update(input: Input<{}, "/:id">) {
    return { id: input.params.id, updated: true };
  }

  @Delete("/:id")
  remove(input: Input<{}, "/:id">) {
    return null;
  }
}

// Reuse read endpoints from the base class while excluding mutations
@Controller({
  prefix: "/audit-logs",
  middleware: [requireAuditor],
  excludes: ["update", "DELETE /:id"],
})
export class AuditLogsController extends BaseCrudController {}

// Or pass (prefix, options)
@Controller("/internal", {
  excludes: process.env.NODE_ENV === "production" ? ["/debug", { method: "POST", path: "/seed" }] : [],
})
export class InternalController {
  @Get("/status")
  status() {
    return { ok: true };
  }

  @Get("/debug")
  debug() {
    return { env: process.env.NODE_ENV };
  }

  @Post("/seed")
  seed() {
    return { seeded: true };
  }
}
```

### Path Normalization and Collision Detection

Route path composition follows deterministic rules:

- Leading slashes are added automatically, repeated slashes (`//`) are collapsed, and trailing slashes are stripped on non-root paths (so `@Controller("users/")` and `@Controller("/users")` are identical).
- At startup, the server detects both **exact collisions** (same `METHOD + path`) and **structural collisions** (e.g., `GET /users/:id` vs `GET /users/:userId`), throwing `HttpDefinitionError` immediately instead of silently shadowing routes.
- Supports `:param` named segments and `*` wildcards (e.g. `/files/*`).

### Decorator-Free Alternative: `defineController`

If you prefer not to use method decorators, `defineController()` writes the exact same metadata as `@Controller` / `@Get` and also supports controller-level and route-level middleware as well as `excludes`:

```ts
import { defineController, type Input } from "@sunxjs/http";

class ArticlesController {
  list() {
    return [{ id: "1", title: "Hello Sunx" }];
  }

  show(input: Input<{}, "/:slug">) {
    return { slug: input.params.slug };
  }
}

defineController({
  path: "/articles",
  middleware: [cacheHeaders],
  routes: [
    { method: "GET", path: "/", handler: "list" },
    {
      method: "GET",
      path: "/:slug",
      handler: "show",
      schemas: { responseHeaders: { "cache-control": "public, max-age=60" } },
      middleware: [trackRead],
    },
  ],
})(ArticlesController);
```

`defineController(def)` works both as a direct call `defineController(def)(MyController)` and as a class decorator `@defineController(def)`.

## Global Route Prefix (`prefix`)

Configure `prefix` on `HttpModule.forRoot()` to prepend a normalized base path to every discovered HTTP route without repeating it in every controller:

```ts
HttpModule.forRoot({
  prefix: "/api/v1",
});
// @Controller("/users") + @Get("/:id")  ==>  GET /api/v1/users/:id
// @Controller("/")      + @Get("/ping") ==>  GET /api/v1/ping
```

:::info Prefix Scope Notes

- Global `prefix` applies to all discovered HTTP controller routes and aligns with `@sunxjs/openapi` (see [OpenAPI](/en/openapi)).
- Built-in `healthCheck()` probes (`/livez` and `/readyz`) intercept raw request pathnames at the global middleware layer and are not prefixed, keeping Kubernetes probe URLs clean at the root.

:::

## Route Discovery Modes

`@sunxjs/http` supports three discovery modes. In all modes, the declaring module must be part of the application graph (imported by the root module or listed in `HttpModuleOptions.imports`), and **controllers do not need to be in `exports`**.

### 1. App-Wide Auto-Discovery (Default)

When `modules`, `controllers`, and `gateways` are all omitted, `HttpModule` scans every class Provider across the application graph and automatically mounts any class decorated with `@Controller`, `defineController`, or `@WebSocket`:

```ts
const root = defineModule({
  name: "Root",
  imports: [
    usersModule,
    ordersModule,
    HttpModule.forRoot({ prefix: "/api/v1" }),
  ],
});
```

### 2. Scoped Module Discovery (`modules`)

In monorepos or multi-service binaries sharing modules, use `modules` to restrict discovery to a specific subset of modules (accepts both `defineModule` objects and `@Module` classes):

```ts
HttpModule.forRoot({
  modules: [usersModule, billingModule],
});
```

### 3. Explicit Mode (`controllers` / `gateways`)

Specifying `controllers` or `gateways` switches to explicit mode and **disables automatic scanning**. Each entry may be a bare class token or a full `{ controller, module?, middleware? }` object:

```ts
HttpModule.forRoot({
  controllers: [
    UsersController, // Module inferred automatically when uniquely declared as a class Provider
    {
      controller: AdminController,
      module: adminModule,
      middleware: [requireAdmin],
    },
  ],
});
```

:::warning When Is Explicit `module` Required?

You must pass `{ controller, module }` explicitly when a controller is registered via a factory, `useValue`, or alias provider (no class Provider declaration), or when the same token is declared as a class Provider in more than one module. Otherwise startup throws `HttpDefinitionError`.

:::

## `HttpContext` and the Handler `Input` View

Middleware receives the raw `HttpContext`, while route handlers receive `Input<S, Path>`. `Input` elevates validated sources into strongly typed top-level properties, leaves undeclared sources in their raw `HttpContext` form, and keeps all context utilities and response helpers directly on the same object.

| Property / Method | Type | Description |
| --- | --- | --- |
| `req` / `request` | `BunRequest` | Underlying native Bun request (both aliases reference the same object) |
| `method` | `HttpMethod` | Uppercase HTTP verb of the request |
| `path` | `string` | Normalized route template (or actual pathname for unmatched requests) |
| `params` | `Record<string, string>` (or validated type) | Path params; use `Input<{}, "/:id">` for typed raw path param keys |
| `query` | `URLSearchParams` (or validated type) | Lazily parsed query string (sliced by `?`/`#`, avoiding full `new URL()` overhead) |
| `headers` | `Headers` (or validated type) | Raw request headers |
| `route` | `RouteInfo` | Startup-frozen route metadata (`method`, `path`, `controller`, `handler`, `module`, `metadata`, `sse`, `jsonSchema`, `status`) |
| `cookies` | `CookieJar` | Lazy request cookie reader, HMAC-SHA256 signing, and deferred `Set-Cookie` builder (see [Cookies & Signed Cookies](/en/web/cookies)) |
| `ip` | `string \| undefined` | Lazily resolved client IP supporting `server.trustedProxies` |
| `state` / `get(key)` / `set(key, val)` | `Map<symbol, unknown>` / typed accessors | Per-request shared state between middleware and handlers (see [Typed State Keys](/en/web/middleware-and-errors)) |
| `scope` | `ScopeContext` | Lazily created request-scoped DI container with the controller's module visibility; disposed automatically when the request ends |
| `signal` | `AbortSignal` | Unified cancellation signal triggered by client disconnect, server drain, or request timeout |
| `onAbort(cb)` | `(reason?: unknown) => () => void` | Passive abort subscription with zero `AbortController` allocation; returns unsubscribe function |
| `abort(reason?)` | `void` | Programmatically aborts the request signal |
| `json` / `text` / `html` / `redirect` / `noContent` | Response helpers | Shorthand constructors for standard Web `Response` objects |

### Client IP and `server.trustedProxies`

By default, `ctx.ip` ignores `X-Forwarded-For` to prevent IP spoofing and returns the direct TCP peer address. When deployed behind reverse proxies (Nginx, Cloudflare, ALB, Envoy), configure `server.trustedProxies`:

| `trustedProxies` Value | Resolution Behavior |
| --- | --- |
| `false` / omitted (default) | Ignores `X-Forwarded-For`; always returns the direct peer IP |
| `true` | Trusts all proxies; returns the first non-empty IP in `X-Forwarded-For` (use only behind locked-down ingress) |
| Non-negative integer `N` | Trusts the last `N` proxy hops (`chain[Math.max(0, chain.length - N)]`) |
| `readonly string[]` | Only when the direct peer IP is in the allowlist, walks right-to-left skipping allowlisted proxies and returns the first client IP |
| `(remoteAddress, req) => boolean` | Custom predicate function (e.g. CIDR matching) |

```ts
HttpModule.forRoot({
  server: {
    trustedProxies: ["127.0.0.1", "10.0.0.10"],
  },
});
```

### Request Scope (`ctx.scope`) and Cooperative Cancellation (`signal` / `onAbort`)

- **`ctx.scope`**: Lazily creates a `"request"` scope scoped to the controller's module visibility and automatically calls `scope.dispose()` when the request completes or times out (see [Scopes & Lifecycle](/en/guide/core/scopes-and-lifecycle)).
- **`ctx.signal` and `ctx.onAbort(cb)`**: Fired on client disconnect, request timeout, or server drain. Forward `input.signal` into downstream `fetch()` or database calls; for passive telemetry or middleware hooks that only need to observe aborts, prefer `ctx.onAbort(cb)` to avoid allocating an `AbortController` on the hot path.

```ts
@Get("/reports/:id")
async generateReport(input: Input<{}, "/reports/:id">) {
  const tracker = await input.scope.resolve(RequestTracer);
  const stop = input.onAbort((reason) => {
    tracker.markAborted(reason);
  });

  try {
    const res = await fetch(`https://analytics.internal/reports/${input.params.id}`, {
      signal: input.signal,
    });
    return await res.json();
  } finally {
    stop();
  }
}
```

## Response Normalization and Helpers

Handlers can return plain values, a `Response`, or call the response helpers on `input` / package exports (`json`, `text`, `html`, `redirect`, `noContent`).

### Return Value Normalization Rules

| Handler Return Value | Resulting `Content-Type` | Default Status | Notes |
| --- | --- | --- | --- |
| `Response` instance | Preserved as-is | Preserved as-is | Passed through untouched; route-level `status` and `responseHeaders` are not applied |
| `SseStream` | `text/event-stream` | `200` | Tracked for graceful shutdown; merges route `responseHeaders` |
| `null` / `undefined` | None | `204` (or explicit route `status`) | Empty body |
| `string` | `text/plain; charset=utf-8` | `201` for `POST`, `200` otherwise | Bodies are stripped for `204` / `304` per RFC 9110 |
| Plain object / array / primitive | `application/json; charset=utf-8` | `201` for `POST`, `200` otherwise | Non-JSON-serializable values throw a `500 HttpError` |

### Overriding Status and Static Headers

Set `status` and `responseHeaders` in the second argument of any route decorator (headers are pre-normalized once at startup to avoid per-request `Headers` allocations):

```ts
import { Controller, Get, HttpStatus, Post, type Input } from "@sunxjs/http";

@Controller("/jobs")
export class JobsController {
  // Override POST's default 201 with 202 Accepted and static headers
  @Post("/export", {
    status: HttpStatus.ACCEPTED,
    responseHeaders: { "x-queue": "exports" },
  })
  enqueue() {
    return { jobId: "job_987", queued: true };
  }

  // Use response helpers for full control over status, headers, and content type
  @Get("/legacy")
  legacy(input: Input) {
    return input.redirect("/api/v1/jobs", HttpStatus.MOVED_PERMANENTLY);
  }

  @Get("/preview")
  preview(input: Input) {
    return input.html("<h1>Export Preview</h1>", {
      headers: { "cache-control": "no-store" },
    });
  }

  @Get("/empty")
  empty(input: Input) {
    return input.noContent({ headers: { "x-checked": "1" } });
  }
}
```

## Cookies & Signed Cookies

`ctx.cookies` (`input.cookies` in handlers) provides lazy RFC 6265 parsing, browser prefix validation (`__Secure-`, `__Host-`, `SameSite=None`), HMAC-SHA256 signing with zero-downtime key rotation (`setSigned` / `getSigned`), and deferred `Set-Cookie` emission. See the dedicated [Cookies & Signed Cookies](/en/web/cookies) guide for the full API, rotation workflow, and CORS/CSRF security pairing.

## Read-Only Route Introspection: `describeController`

For CLIs, testing utilities, or custom documentation generators, call `describeController(UsersController, { moduleName, prefix })` to inspect the frozen `RouteInfo[]` array without instantiating the controller or creating a container.
