# Controllers, Routing & Responses

In `@sunxjs/http`, Controllers support both **Class + Decorator (`@Controller`)** and **Functional (`defineController`)** styles. Both register directly as standard `@sunxjs/core` Providers, receive DI dependencies, and are automatically discovered by `HttpModule`.

## Declaring Controllers and Routes

### Route Decorators

`@sunxjs/http` exports decorators for all standard HTTP verbs:

- `@Controller(prefix?)` / `@Controller(options)` / `@Controller(prefix, options)`: Declares the controller path prefix, controller-level middleware, controller-level timeout, and endpoint filtering rules (see [`@Controller` Options & Excluding Endpoints](#controller-options--excluding-endpoints)).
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
  type RouteContext,
} from "@sunxjs/http";

@Controller("/users")
export class UsersController {
  constructor(private readonly users: UserService) {}

  @Get("/")
  list(ctx: RouteContext) {
    const page = Number(ctx.query.get("page") ?? "1");
    return this.users.list(page);
  }

  @Get("/:id")
  find(ctx: RouteContext<"/:id">) {
    return this.users.find(ctx.params.id);
  }

  @Post("/", { responseHeaders: { "x-created-by": "sunx" } })
  create(ctx: RouteContext) {
    return { id: "u_1" }; // POST defaults to 201 Created
  }

  @Put("/:id")
  replace(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, replaced: true };
  }

  @Patch("/:id")
  update(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, updated: true };
  }

  @Delete("/:id")
  remove(ctx: RouteContext<"/:id">) {
    this.users.delete(ctx.params.id);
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
| `timeout` | `number` | `undefined` | Controller-level request timeout in milliseconds (inherited along base classes); precedence: `route timeout > controller timeout > global timeout > no timeout (0)`, see [Request Timeouts](/en/web/timeouts) |
| `includes` | `readonly ControllerIncludeRule[]` | `[]` | Endpoints to whitelist (no-op when `undefined` or `[]`); when non-empty, only matching routes enter the candidate set |
| `excludes` | `readonly ControllerExcludeRule[]` | `[]` | Endpoints to exclude (no-op when `undefined` or `[]`); when combined with non-empty `includes`, follows `tsconfig.json` semantics (**`includes` selects candidate routes first, then `excludes` removes matching routes**). Filtered routes are neither registered as HTTP routes nor exposed by `@sunxjs/openapi` |

#### `includes` / `excludes` Matching Rules (`ControllerFilterRule`)

| Format | Examples | Behavior |
| --- | --- | --- |
| Handler method name | `"list"`, `"remove"` | Matches the route by handler method name (including routes inherited from base classes and `name` options in `defineController`) |
| Relative sub-path (leading `/`) | `"/internal"`, `"/export"` | Matches **all HTTP methods** at that normalized sub-path under the controller |

:::tip Base Controller Inheritance & Feature-Flagging Endpoints

Route discovery walks the prototype chain, inheriting route handlers as well as class-level `@SetMetadata` and `@Middleware` from base classes (with subclass declarations taking precedence). Pairing inheritance with `excludes` lets you reuse generic CRUD base controllers while disabling unwanted mutations, or turn off debug endpoints by environment (excluding all declared routes on a controller is allowed without throwing a startup error):

:::

```ts
import { Controller, Delete, Get, Post, Put, type RouteContext } from "@sunxjs/http";

abstract class BaseCrudController {
  @Get("/")
  list() {
    return [];
  }

  @Get("/:id")
  find(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id };
  }

  @Put("/:id")
  update(ctx: RouteContext<"/:id">) {
    return { id: ctx.params.id, updated: true };
  }

  @Delete("/:id")
  remove(ctx: RouteContext<"/:id">) {
    return null;
  }
}

// 1. Whitelist read endpoints from the base class (only list & find)
@Controller({
  prefix: "/audit-logs",
  middleware: [requireAuditor],
  includes: ["list", "find"],
})
export class AuditLogsController extends BaseCrudController {}

// 2. Combine includes + excludes (include /ops and status, then exclude the seed handler in production)
@Controller("/internal", {
  includes: ["/ops", "status"],
  excludes: process.env.NODE_ENV === "production" ? ["seed"] : [],
})
export class InternalController {
  @Get("/status")
  status() {
    return { ok: true };
  }

  @Get("/ops")
  opsInfo() {
    return { env: process.env.NODE_ENV };
  }

  @Post("/ops")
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

### Functional Alternative: `defineController`

If you prefer a functional style without classes or decorators, use `defineController()`. It injects dependencies via an `inject` tuple, infers `ctx.params` and validated schema types through the route builder `r` (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `sse`, `route`), and supports controller-level and route-level `middleware`, `timeout`, `metadata`, `decorators`, `includes`, and `excludes`:

```ts
import { defineController } from "@sunxjs/http";

export const ArticlesController = defineController(
  {
    name: "ArticlesController",
    path: "/articles",
    inject: [ArticleService],
    middleware: [cacheHeaders],
  },
  (r, articles) => {
    r.get("/", () => articles.list());

    r.get(
      "/:slug",
      {
        name: "show",
        responseHeaders: { "cache-control": "public, max-age=60" },
        middleware: [trackRead],
      },
      (ctx) => articles.findBySlug(ctx.params.slug),
    );
  },
);
```

Zero-dependency controllers can also use the concise `defineController("/articles", (r) => { ... })` or `defineController((r) => { ... })` shorthands. Register the returned controller directly in `providers: [ArticlesController]` — no `@sunxjs/transform` preload required.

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
- `@sunxjs/http-health` `health()` probes (`/livez` and `/readyz`) intercept raw request pathnames at the global middleware layer and are not prefixed, keeping Kubernetes probe URLs clean at the root.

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

## `HttpContext` and the Handler `RouteContext` View

Middleware receives the raw `HttpContext`, while route handlers receive `RouteContext<S, Path>`. `RouteContext` elevates validated sources into strongly typed top-level properties, leaves undeclared sources in their raw `HttpContext` form, and keeps all context utilities and response helpers directly on the same object.

| Property / Method | Type | Description |
| --- | --- | --- |
| `req` / `request` | `BunRequest` | Underlying native Bun request (both aliases reference the same object) |
| `method` | `HttpMethod` | Uppercase HTTP verb of the request |
| `path` | `string` | Normalized route template (or actual pathname for unmatched requests) |
| `params` | `Record<string, string>` (or validated type) | Path params; use `RouteContext<"/:id">` for typed raw path param keys |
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

### `RouteContext` Generics & Type Safety

`RouteContext<SOrPath, Path>` accepts either a path template literal or a `RouteSchemas` object (created with `defineRouteSchemas`) to provide exact compile-time typing for controller handlers:

| Generic Form | `ctx.params` Type | `ctx.query` / `ctx.headers` Type | `ctx.body` Type | Notes |
| --- | --- | --- | --- | --- |
| `RouteContext` | `Readonly<Record<string, string>>` | `URLSearchParams` / `Headers` | Absent | Raw view; read request bodies via `await ctx.request.json()` |
| `RouteContext<"/users/:userId/posts/:postId">` | `{ readonly userId: string; readonly postId: string }` | `URLSearchParams` / `Headers` | Absent | Compile-time path param inference (wildcards `*` map to `params["*"]`) with zero runtime schema overhead |
| `RouteContext<typeof schema>` | `schema.params` output if declared; otherwise inferred from `schema.path` | Validated output for declared sources; raw `URLSearchParams` / `Headers` otherwise | Present when `schema.body` is declared | Also pairs with single-argument `@Get(schema)` when `schema.path` is set |
| `RouteContext<typeof schema, "/users/:userId/posts">` | `schema.params` output if declared; otherwise inferred from the second type argument | Same as above | Same as above | Useful when the path lives on the decorator and only `query` / `body` are schema-validated |

```ts
import {
  Controller,
  defineRouteSchemas,
  Get,
  Post,
  type RouteContext,
} from "@sunxjs/http";
import { z } from "zod";

// Validate query only; keep params as strings inferred from the path literal
const listPostsSchema = defineRouteSchemas({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().max(100).default(20),
    tag: z.string().optional(),
  }),
});

// Declaring path inside schemas enables single-argument @Post(createPostSchema)
const createPostSchema = defineRouteSchemas({
  path: "/users/:userId/posts",
  params: z.object({ userId: z.string().uuid() }),
  headers: z.object({ "x-idempotency-key": z.string().min(1).optional() }),
  body: z.object({
    title: z.string().min(1),
    content: z.string().min(1),
  }),
});

@Controller("/api")
export class PostsController {
  // 1. Path template generic only: zero runtime schema cost, exact params keys
  @Get("/users/:userId/posts/:postId")
  getPost(ctx: RouteContext<"/users/:userId/posts/:postId">) {
    return {
      userId: ctx.params.userId, // string
      postId: ctx.params.postId, // string
      format: ctx.query.get("format") ?? "json", // URLSearchParams
    };
  }

  // 2. Schema + path literal generic: validated query combined with typed path params
  @Get("/users/:userId/posts", listPostsSchema)
  listPosts(ctx: RouteContext<typeof listPostsSchema, "/users/:userId/posts">) {
    return {
      userId: ctx.params.userId, // string
      page: ctx.query.page, // number
      limit: ctx.query.limit, // number
      tag: ctx.query.tag, // string | undefined
    };
  }

  // 3. Single-argument schema form: params / headers / body are all validated (400 on error)
  @Post(createPostSchema)
  createPost(ctx: RouteContext<typeof createPostSchema>) {
    return {
      userId: ctx.params.userId, // string (UUID)
      idempotencyKey: ctx.headers["x-idempotency-key"], // string | undefined
      title: ctx.body.title, // string
      content: ctx.body.content, // string
    };
  }
}
```

If you prefer not to write `RouteContext<...>` annotations at all, use functional `defineController`: calling `r.get("/:id", schema, (ctx) => ...)` infers the full `ctx` type automatically from the path literal and `schema`.

:::info Why doesn't `RouteContext` accept raw TypeScript interfaces for `query` or `body`?

Without a schema, `ctx.query` is a `URLSearchParams` instance at runtime, `ctx.headers` is a `Headers` instance, and the request body stream is never eagerly parsed. Allowing a compile-time-only type such as `RouteContext<{ query: { page: number } }>` would make static types contradict the runtime values (`ctx.query.page` would be `undefined`). Driving types through `defineRouteSchemas` (compatible with Zod, Valibot, ArkType, TypeBox, and `createSchemaAdapter`) guarantees **100% parity between static types and validated runtime data**. See [Validation & Schemas](/en/web/validation) for details.

:::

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
- **`ctx.signal` and `ctx.onAbort(cb)`**: Fired on client disconnect, request timeout, or server drain. Forward `ctx.signal` into downstream `fetch()` or database calls; for passive telemetry or middleware hooks that only need to observe aborts, prefer `ctx.onAbort(cb)` to avoid allocating an `AbortController` on the hot path.

```ts
@Get("/reports/:id")
async generateReport(ctx: RouteContext<"/reports/:id">) {
  const tracker = await ctx.scope.resolve(RequestTracer);
  const stop = ctx.onAbort((reason) => {
    tracker.markAborted(reason);
  });

  try {
    const res = await fetch(`https://analytics.internal/reports/${ctx.params.id}`, {
      signal: ctx.signal,
    });
    return await res.json();
  } finally {
    stop();
  }
}
```

## Response Normalization and Helpers

Handlers can return plain values, a `Response`, or call the response helpers on `ctx` / package exports (`json`, `text`, `html`, `redirect`, `noContent`).

### Return Value Normalization Rules

| Handler Return Value | Resulting `Content-Type` | Default Status | Notes |
| --- | --- | --- | --- |
| `Response` instance | Preserved as-is | Preserved as-is | Passed through untouched; route-level `status` and `responseHeaders` are not applied |
| `SseStream` | `text/event-stream` | `200` | Tracked for graceful shutdown; merges route `responseHeaders` |
| `null` / `undefined` | None | `204` (or explicit route `status`) | Empty body |
| `string` | `text/plain; charset=utf-8` | `201` for `POST`, `200` otherwise | `204`, `205` and `304` omit the body, including for object and array results |
| Plain object / array / primitive | `application/json; charset=utf-8` | `201` for `POST`, `200` otherwise | Non-JSON-serializable values throw a `500 HttpError` |

### Overriding Status and Static Headers

Set `status` and `responseHeaders` in the second argument of any route decorator (headers are pre-normalized once at startup to avoid per-request `Headers` allocations):

```ts
import { Controller, Get, HttpStatus, Post, type RouteContext } from "@sunxjs/http";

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
  legacy(ctx: RouteContext) {
    return ctx.redirect("/api/v1/jobs", HttpStatus.MOVED_PERMANENTLY);
  }

  @Get("/preview")
  preview(ctx: RouteContext) {
    return ctx.html("<h1>Export Preview</h1>", {
      headers: { "cache-control": "no-store" },
    });
  }

  @Get("/empty")
  empty(ctx: RouteContext) {
    return ctx.noContent({ headers: { "x-checked": "1" } });
  }
}
```

## Cookies & Signed Cookies

`ctx.cookies` provides lazy RFC 6265 parsing, browser prefix validation (`__Secure-`, `__Host-`, `SameSite=None`), HMAC-SHA256 signing with zero-downtime key rotation (`setSigned` / `getSigned`), and deferred `Set-Cookie` emission. See the dedicated [Cookies & Signed Cookies](/en/web/cookies) guide for the full API, rotation workflow, and CORS/CSRF security pairing.
