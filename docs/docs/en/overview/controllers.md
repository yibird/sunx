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
import { Controller, Delete, Get, type Input } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

@Injectable(CatsService)
@Controller("/cats", {
  // Optional: middleware applied to every route on this controller
  middleware: [],
  // Optional: exclude routes by handler name, relative path, or method + path
  excludes: [
    "debugDump", // 1. Exclude by handler method name
    "/internal", // 2. Exclude by path relative to controller (all methods)
    "DELETE /:id", // 3. Exclude by "METHOD /path" (or { method: "DELETE", path: "/:id" })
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

  @Get("/debug")
  debugDump() {
    return { dump: true };
  }

  @Delete("/:id")
  remove(input: Input<{}, "/:id">) {
    return this.catsService.remove(input.params.id);
  }
}
```

| Option | Type | Description |
| --- | --- | --- |
| `prefix` | `string` | Route prefix; **mutually exclusive** with `path` (passing both throws `HttpDefinitionError`) |
| `path` | `string` | Alias for `prefix`; **mutually exclusive** with `prefix` and disallowed in the second argument of `@Controller(prefix, options)` |
| `middleware` | `readonly MiddlewareInput[]` | Middleware list attached to this controller; see [Middleware](/en/overview/middleware) |
| `excludes` | `readonly ControllerExcludeRule[]` | Rules that omit specific routes from registration (object form also allows path-only `{ path }`) |

The three `excludes` rule forms:

1. **Handler method name**: e.g. `"debugDump"` (does not start with `/` and has no HTTP method prefix).
2. **Relative path**: e.g. `"/internal"` or `{ path: "/internal" }` (matches all HTTP methods on that path).
3. **Method + path**: e.g. `"DELETE /:id"` or `{ method: "DELETE", path: "/:id" }` (matches that exact method and path).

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

Sunx does **not** use parameter decorators (such as `@Body()` or `@Param()`). Instead, handlers read everything from a single `input: Input<S, Path>` argument (which extends `HttpContext`):

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { Controller, Get, Post, type Input } from "@sunxjs/http";

@Injectable()
@Controller("/cats")
export class CatsController {
  // The second type argument "/:id" infers input.params as { readonly id: string }
  @Get("/:id")
  findOne(input: Input<{}, "/:id">) {
    const id = input.params.id; // Type-safe path parameter
    const expand = input.query.get("expand"); // URLSearchParams
    const userAgent = input.headers.get("user-agent"); // Standard Fetch Headers
    const theme = input.cookies.get("theme"); // CookieJar for reading/writing/signing
    const clientIp = input.ip; // string | undefined (governed by server.trustedProxies)
    return { id, expand, userAgent, theme, clientIp };
  }

  @Post("/")
  async create(input: Input) {
    // Read the body from the native BunRequest (also aliased as input.req)
    const body = (await input.request.json()) as { name: string };
    // @Post defaults to 201 Created
    return { id: Bun.randomUUIDv7(), name: body.name };
  }
}
```

| Property | Type | Description |
| --- | --- | --- |
| `input.params` | `RouteParams<Path>` or validated output | Path parameters inferred from the path literal (wildcard `*` maps to `params["*"]`) |
| `input.query` | `URLSearchParams` or validated output | Lazily parsed query string parameters |
| `input.headers` | `Headers` or validated output | Native request headers |
| `input.cookies` | `CookieJar` | Lazily initialized cookie jar |
| `input.ip` | `string \| undefined` | Resolved client IP; only trusts `X-Forwarded-For` when `server.trustedProxies` is configured |
| `input.request` / `input.req` | `BunRequest` | Underlying native request for `.json()`, `.text()`, `.formData()`, or streaming |

When you pass `schemas` (such as Zod or any Standard Schema v1 validator), `input.params`, `input.query`, `input.headers`, and `input.body` automatically narrow to the validated output types.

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

@Injectable()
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

## Centralized declaration: `defineController` and `describeController`

When you prefer keeping the entire route table in one place instead of scattering method decorators, use the `defineController(def)` class decorator:

```ts
// src/cats.controller.ts
import { Injectable } from "@sunxjs/core";
import { defineController, describeController, type Input } from "@sunxjs/http";
import { CatsService } from "./cats.service.ts";

@Injectable(CatsService)
@defineController({
  path: "/cats",
  // Optional: controller middleware and excludes, identical semantics to @Controller
  middleware: [],
  excludes: ["debugDump"],
  // Declare every route's method, path, and handler method name together
  routes: [
    { method: "GET", path: "/", handler: "list" },
    { method: "GET", path: "/:id", handler: "findOne" },
    { method: "POST", path: "/", handler: "create" },
    { method: "GET", path: "/debug", handler: "debugDump" },
  ],
})
export class CatsController {
  constructor(private readonly catsService: CatsService) {}

  list() {
    return this.catsService.findAll();
  }

  findOne(input: Input<{}, "/:id">) {
    return this.catsService.findOne(input.params.id);
  }

  async create(input: Input) {
    return this.catsService.create((await input.request.json()) as { name: string });
  }

  debugDump() {
    return { debug: true };
  }
}

// Read-only introspection: returns frozen RouteInfo[] without instantiating the controller
const routes = describeController(CatsController, { moduleName: "CatsModule" });
console.log(routes.map((r) => `${r.method} ${r.path} -> ${r.controller}.${r.handler}`));
```

`describeController(controller, { moduleName? })` reads metadata from the prototype without running the constructor and returns a frozen `readonly RouteInfo[]`, making it ideal for route audits, docs generation, and unit tests.

For deeper coverage of prefixes, wildcards, parameter decoding, and streaming responses, continue to [Controllers, Routing & Responses](/en/web/controllers-and-routing).
