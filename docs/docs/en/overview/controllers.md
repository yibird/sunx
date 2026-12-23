# Controllers

Controllers handle incoming HTTP requests, delegate work to services, and return responses. In Sunx, every `@Controller` class is a **standard DI provider**: register it in a module's `providers` array, and `HttpServer` automatically scans `@Controller` metadata at startup and compiles routes directly onto `Bun.serve`'s native `routes` table for near-native dispatch performance.

:::info Native route table and fallback matcher

During startup, Sunx registers static and parameterized routes on `Bun.serve({ routes })`, while also building a per-method static `Map` + segment trie (`compileRouteMatcher`) for zero-port `app.inject()` tests and `HEAD`/fallback dispatch. Structural route collisions throw `HttpDefinitionError` immediately at startup.

:::

## `@Controller` decorator options

`@Controller` accepts three call signatures: `@Controller(prefix?)`, `@Controller(options)`, and `@Controller(prefix, options)`:

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Delete, Get, type RouteContext } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

@Injectable(CatsService)
@Controller("/cats", {
  // Optional: middleware applied to every route on this controller
  middleware: [],
  // Optional: controller-level request timeout in milliseconds (overridden by route timeout; 0 disables)
  timeout: 10_000,
  // Optional: whitelist specific routes (no-op when undefined or [])
  includes: ["list", "/items"],
  // Optional: exclude specific routes (when combined with non-empty includes, filters out from the included set like tsconfig.json)
  excludes: [
    "removeItems", // 1. Match by handler method name
    "/internal", // 2. Match by path relative to controller (all HTTP methods)
  ],
})
export class CatsController {
  constructor(private readonly catsService: CatsService) {}

  @Get("/")
  list() {
    return this.catsService.findAll();
  }

  @Get("/internal")
  internal() {
    return { secret: true };
  }

  @Get("/items")
  listItems() {
    return this.catsService.findAll();
  }

  @Delete("/items")
  removeItems(ctx: RouteContext) {
    return this.catsService.remove(ctx.query.get("id") ?? "");
  }
}
```

| Option | Type | Description |
| --- | --- | --- |
| `prefix` | `string` | Route prefix; **mutually exclusive** with `path` (passing both throws `HttpDefinitionError`) |
| `path` | `string` | Alias for `prefix`; **mutually exclusive** with `prefix` and disallowed in the second argument of `@Controller(prefix, options)` |
| `middleware` | `readonly MiddlewareInput[]` | Middleware list attached to this controller; see [Middleware](/en/overview/middleware) |
| `timeout` | `number` | Controller-level request timeout in milliseconds (non-negative finite number, inherited along base classes); precedence: `route timeout > controller timeout > global timeout > no timeout`, pass `0` to explicitly disable; see [Request Timeouts](/en/web/timeouts) |
| `includes` | `readonly ControllerIncludeRule[]` | Route whitelist rules (no-op when `undefined` or `[]`) |
| `excludes` | `readonly ControllerExcludeRule[]` | Route blacklist rules (no-op when `undefined` or `[]`; when both `includes` and `excludes` are non-empty, follows `tsconfig.json` semantics: `includes` selects candidates first, then `excludes` removes matching routes) |

Both `includes` and `excludes` share two rule forms:

1. **Handler method name**: e.g. `"list"`, `"removeItems"` (does not start with `/`; matches that route handler, including inherited base-class methods).
2. **Relative path**: e.g. `"/items"`, `"/internal"` (must start with `/`; matches all HTTP methods on that sub-path).

## HTTP method decorators

`@sunxjs/http` exports the following route decorators. Each method may carry only one route decorator (declaring more than one throws `HttpDefinitionError`):

| Decorator | HTTP method | Default status | Description |
| --- | --- | --- | --- |
| `@Get(path?, schemas?)` | `GET` | `200 OK` | Read resources; `path` defaults to `"/"` |
| `@Post(path?, schemas?)` | `POST` | `201 Created` | Create resources; defaults to `201` via `defaultStatusFor("POST")` |
| `@Put(path?, schemas?)` | `PUT` | `200 OK` | Replace a resource |
| `@Patch(path?, schemas?)` | `PATCH` | `200 OK` | Partially update a resource |
| `@Delete(path?, schemas?)` | `DELETE` | `200 OK` | Delete a resource (`204` when returning `null`/`undefined`) |
| `@Head(path?, schemas?)` | `HEAD` | `200 OK` | Return headers without a body |
| `@Options(path?, schemas?)` | `OPTIONS` | `200 OK` | Describe communication options |
| `@Sse(path?, schemas?)` | `GET` | `200 OK` | Declare a Server-Sent Events stream returning `SseStream`, `AsyncIterable<SseEvent>`, or `Response` |

:::tip Zero-argument fast path

When a handler method takes zero parameters (and does not reference `arguments`), Sunx skips allocating `HttpContext` altogether, reducing per-request overhead on hot paths.

:::

## Reading request data

Sunx does **not** use parameter decorators (such as `@Body()` or `@Param()`). Instead, handlers read everything from a single `ctx: RouteContext<S, Path>` argument (which extends `HttpContext`):

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, type RouteContext } from "@sunxjs/http";

@Controller("/cats")
export class CatsController {
  // Passing the path literal "/:id" infers ctx.params as { readonly id: string }
  @Get("/:id")
  findOne(ctx: RouteContext<"/:id">) {
    const id = ctx.params.id; // Type-safe path parameter
    const expand = ctx.query.get("expand"); // URLSearchParams
    const userAgent = ctx.headers.get("user-agent"); // Standard Fetch Headers
    const theme = ctx.cookies.get("theme"); // CookieJar for reading/writing/signing
    const clientIp = ctx.ip; // string | undefined (governed by server.trustedProxies)
    return { id, expand, userAgent, theme, clientIp };
  }

  @Post("/")
  async create(ctx: RouteContext) {
    // Read the body from the native BunRequest (also aliased as ctx.req)
    const body = (await ctx.request.json()) as { name: string };
    // @Post defaults to 201 Created
    return { id: Bun.randomUUIDv7(), name: body.name };
  }
}
```

| Property | Type | Description |
| --- | --- | --- |
| `ctx.params` | `RouteParams<Path>` or validated output | Path parameters inferred from the path literal (wildcard `*` maps to `params["*"]`) |
| `ctx.query` | `URLSearchParams` or validated output | Lazily parsed query string parameters |
| `ctx.headers` | `Headers` or validated output | Native request headers |
| `ctx.cookies` | `CookieJar` | Lazily initialized cookie jar |
| `ctx.ip` | `string \| undefined` | Resolved client IP; only trusts `X-Forwarded-For` when `server.trustedProxies` is configured |
| `ctx.request` / `ctx.req` | `BunRequest` | Underlying native request for `.json()`, `.text()`, `.formData()`, or streaming |

### `RouteContext` Generics & Type Safety

`RouteContext<SOrPath, Path>` supports three generic forms so you can choose between zero-overhead raw access and full compile-time + runtime type safety:

| Form | `ctx.params` | `ctx.query` / `ctx.headers` | `ctx.body` | When to use |
| --- | --- | --- | --- | --- |
| `RouteContext` | `Readonly<Record<string, string>>` | `URLSearchParams` / `Headers` | Absent (read via `ctx.request`) | Simple endpoints without validation |
| `RouteContext<"/:id">` | `{ readonly id: string }` | `URLSearchParams` / `Headers` | Absent | Typed path params with zero runtime schema overhead |
| `RouteContext<typeof schema>` / `RouteContext<typeof schema, "/:id">` | Inferred from `schema.params` (or path literal if omitted) | Inferred from `schema.query` / `schema.headers` (raw if omitted) | Present when `schema.body` is declared | End-to-end typed & validated `params`, `query`, `headers`, and `body` |

Combine `defineRouteSchemas` with any Standard Schema v1 validator (Zod, Valibot, ArkType, etc.) to get full type inference and automatic `400` validation errors:

```ts
import { Controller, defineRouteSchemas, Get, Post, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const listCatsSchema = defineRouteSchemas({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    breed: z.string().optional(),
  }),
});

const createCatSchema = defineRouteSchemas({
  params: z.object({ ownerId: z.string().uuid() }),
  body: z.object({ name: z.string().min(1), age: z.number().int().nonnegative() }),
});

@Controller("/owners")
export class OwnerCatsController {
  // Second type argument types unvalidated params.ownerId while query comes from the schema
  @Get("/:ownerId/cats", listCatsSchema)
  list(ctx: RouteContext<typeof listCatsSchema, "/:ownerId/cats">) {
    const ownerId: string = ctx.params.ownerId;
    const page: number = ctx.query.page;
    const breed: string | undefined = ctx.query.breed;
    return { ownerId, page, breed };
  }

  // Validates both params and body; invalid input returns 400 automatically
  @Post("/:ownerId/cats", createCatSchema)
  create(ctx: RouteContext<typeof createCatSchema>) {
    return {
      id: Bun.randomUUIDv7(),
      ownerId: ctx.params.ownerId, // string (UUID)
      name: ctx.body.name, // string
      age: ctx.body.age, // number
    };
  }
}
```

:::info Why aren't raw TypeScript interfaces (like `RouteContext<{ query: { page: number } }>`) accepted?

TypeScript interfaces vanish at runtime: without a `query` or `body` schema, `ctx.query` is a live `URLSearchParams` instance and the request body stream is never automatically parsed. Accepting unvalidated type parameters would make static types disagree with runtime values. Sunx therefore requires `query`, `headers`, and `body` types to come from executable schemas. With functional [`defineController`](#functional-controllers-definecontroller), you don't even need to annotate `RouteContext<...>`—`ctx` is inferred automatically from the route path and schemas. See [Validation & Schemas](/en/web/validation) for full details.

:::

## Response normalization and helpers

### Automatic normalization

Plain values returned from handlers are converted into a `Response` using these rules:

| Return value | Status code | `Content-Type` | Notes |
| --- | --- | --- | --- |
| `Response` instance | Passed through | Passed through | Bypasses normalization and default status |
| `SseStream` instance | `200` (or explicit) | `text/event-stream` | Calls `result.toResponse()` automatically |
| Plain object / array | `200` (`201` on `@Post`) | `application/json; charset=utf-8` | Serialized via `JSON.stringify`; non-serializable values throw a 500 `HttpError` |
| `string` | `200` (`201` on `@Post`) | `text/plain; charset=utf-8` | Sent directly as plain text |
| `null` / `undefined` | `204 No Content` | None | Empty body (unless an explicit schema `status` is provided) |

### Explicit response helpers

You can import standalone helpers from `@sunxjs/http` or call the matching methods on `ctx` (e.g. `ctx.json(...)`):

| Standalone helper | Context method | Default status | Default `Content-Type` |
| --- | --- | --- | --- |
| `json(value, init?)` | `ctx.json(value, init?)` | `200` | `application/json; charset=utf-8` |
| `text(value, init?)` | `ctx.text(value, init?)` | `200` | `text/plain; charset=utf-8` |
| `html(value, init?)` | `ctx.html(value, init?)` | `200` | `text/html; charset=utf-8` |
| `redirect(url, status?)` | `ctx.redirect(url, status?)` | `302` | None (sets `Location` header) |
| `noContent(init?)` | `ctx.noContent(init?)` | `204` | None |

```ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, html, json, noContent, redirect, text, type HttpContext } from "@sunxjs/http";

@Controller("/examples")
export class ExamplesController {
  @Get("/json")
  getJson() {
    return json({ ok: true }, { status: 201, headers: { "x-source": "helper" } });
  }

  @Get("/ctx-json")
  getCtxJson(ctx: HttpContext) {
    return ctx.json({ ok: true }, { status: 200 });
  }

  @Get("/text")
  getText() {
    return text("plain text");
  }

  @Get("/html")
  getHtml() {
    return html("<h1>Hello Sunx</h1>");
  }

  @Get("/old")
  oldRoute() {
    return redirect("/examples/json", 301);
  }

  @Get("/empty")
  empty() {
    return noContent();
  }
}
```

## Functional controllers: `defineController`

Just like `@sunxjs/core` supports both `@Module` and `defineModule`, `@sunxjs/http` supports both Class + Decorator controllers and functional controllers via `defineController`. It automatically infers injected dependencies from the `inject` tuple and infers `ctx.params`, `ctx.body`, etc. directly from the path template and route schemas (no manual `RouteContext<...>` annotation needed). Its return value drops directly into module `providers` and is auto-discovered by both `HttpModule` and `@sunxjs/openapi`:

```ts
// src/cats.controller.ts
import { LOGGER } from "@sunxjs/core";
import { defineController } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

// 1. Zero-dependency shorthand
export const HealthController = defineController("/health", (r) => {
  r.get("/", () => ({ ok: true }));
});

// 2. With dependency injection, middleware, and excluded endpoints
export const CatsController = defineController(
  {
    name: "CatsController", // Optional: used in logs, RouteInfo.controller, and OpenAPI tags
    path: "/cats",
    inject: [CatsService, LOGGER],
    middleware: [],
    timeout: 10_000,
    excludes: ["debugDump"],
  },
  (r, catsService, logger) => {
    r.get("/", () => catsService.findAll());

    // ctx.params.id is automatically inferred as string
    r.get("/:id", (ctx) => catsService.findOne(ctx.params.id));

    r.post("/", async (ctx) => {
      logger.info("Creating cat");
      return catsService.create((await ctx.request.json()) as { name: string });
    });

    r.get("/debug", { name: "debugDump" }, () => ({ debug: true }));
  },
);
```

For deeper coverage of prefixes, wildcards, parameter decoding, and streaming responses, continue to [Controllers, Routing & Responses](/en/web/controllers-and-routing).
