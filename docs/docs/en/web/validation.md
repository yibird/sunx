# Type-Safe Validation

`@sunxjs/http` bundles no validation library and forces no third-party validator dependency. It speaks **Standard Schema v1** natively with zero adapters, and supports **TypeBox** via `@sunxjs/http/typebox` as well as any custom validator through `createSchemaAdapter()`.

Undeclared input sources are **never read or parsed**. Declared sources are decoded, validated, and transformed after middleware and before the handler runs, surfacing with complete static type inference on `RouteContext<S, Path>`.

## Zero-Adapter Standard Schema v1 Support

Any library implementing Standard Schema v1 drops directly into the route decorator's second argument (**Zod 4**, **Valibot**, and **ArkType** are tested end-to-end):

### Zod

```ts
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const createUserSchema = defineRouteSchemas({
  headers: z.object({
    "x-tenant-id": z.string().min(1),
  }),
  body: z.object({
    name: z.string().min(2).max(64),
    age: z.coerce.number().int().positive(),
    email: z.email(),
  }),
});

const getUserSchema = defineRouteSchemas({
  params: z.object({
    id: z.coerce.number().int().positive(),
  }),
  query: z.object({
    expand: z.enum(["profile", "roles"]).optional(),
    tags: z.union([z.string(), z.array(z.string())]).optional(),
  }),
});

@Controller("/users")
export class UsersController {
  @Post("/", createUserSchema)
  create(ctx: RouteContext<typeof createUserSchema>) {
    // ctx.headers["x-tenant-id"] -> string
    // ctx.body                   -> { name: string; age: number; email: string }
    return {
      tenant: ctx.headers["x-tenant-id"],
      user: ctx.body,
    };
  }

  @Get("/:id", getUserSchema)
  find(ctx: RouteContext<typeof getUserSchema, "/:id">) {
    // ctx.params.id    -> number (validated & coerced)
    // ctx.query.expand -> "profile" | "roles" | undefined
    // ctx.req.params   -> raw string params always accessible via ctx.req
    return {
      id: ctx.params.id,
      expand: ctx.query.expand,
    };
  }
}
```

### Valibot and ArkType

Both natively implement Standard Schema v1, so usage is identical:

```ts
import * as v from "valibot";
import { type } from "arktype";
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";

// Valibot
const searchSchema = defineRouteSchemas({
  query: v.object({
    q: v.pipe(v.string(), v.minLength(1)),
    limit: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1)), "20"),
  }),
});

// ArkType
const updateRoleSchema = defineRouteSchemas({
  params: type({ id: "string.numeric.parse" }),
  body: type({ role: "'admin' | 'member'" }),
});

@Controller("/directory")
export class DirectoryController {
  @Get("/search", searchSchema)
  search(ctx: RouteContext<typeof searchSchema>) {
    // ctx.query -> { q: string; limit: number }
    return ctx.query;
  }

  @Post("/:id/role", updateRoleSchema)
  updateRole(ctx: RouteContext<typeof updateRoleSchema, "/:id/role">) {
    // ctx.params.id -> number, ctx.body.role -> "admin" | "member"
    return { id: ctx.params.id, role: ctx.body.role };
  }
}
```

## TypeBox Adapter (`@sunxjs/http/typebox`)

TypeBox produces native JSON Schema, combining ultra-fast compiled validation with out-of-the-box OpenAPI schema generation. Install the optional peer dependency `@sinclair/typebox` and import `typebox()` from `@sunxjs/http/typebox`:

```sh
bun add @sinclair/typebox
```

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";

const ParamsSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
});

const CreateOrderSchema = Type.Object({
  sku: Type.String({ minLength: 1 }),
  quantity: Type.Integer({ minimum: 1, default: 1 }),
});

const createOrderRoute = defineRouteSchemas({
  params: typebox(ParamsSchema),
  body: typebox(CreateOrderSchema),
});

@Controller("/stores/:id/orders")
export class StoreOrdersController {
  @Post("/", createOrderRoute)
  create(ctx: RouteContext<typeof createOrderRoute, "/:id">) {
    // ctx.params.id     -> number
    // ctx.body.quantity -> number (defaults to 1 if omitted)
    return { storeId: ctx.params.id, order: ctx.body };
  }
}
```

`typebox(schema)` precompiles the validator via `TypeCompiler.Compile(schema)`, runs **Clone → Clean → Default → Convert → Check → Decode** at runtime, and exposes the underlying JSON Schema on `route.jsonSchema` for `@sunxjs/openapi`.

### Custom Adapters: `createSchemaAdapter`

To plug in any other validation library or hand-written rule, wrap it with `createSchemaAdapter<T>(validate, options?)`. By contract, validation failures must return `{ issues }` rather than throwing exceptions:

```ts
import { createSchemaAdapter, defineRouteSchemas } from "@sunxjs/http";

const EvenIdParams = createSchemaAdapter<{ id: number }>(
  (value) => {
    const id = Number((value as { id?: unknown }).id);
    if (!Number.isInteger(id) || id % 2 !== 0) {
      return {
        issues: [{ message: "id must be an even integer", path: ["id"] }],
      };
    }
    return { value: { id } };
  },
  {
    // Optional JSON Schema metadata for OpenAPI generation
    jsonSchema: {
      type: "object",
      properties: { id: { type: "integer" } },
      required: ["id"],
    },
  },
);

const routeSchema = defineRouteSchemas({ params: EvenIdParams });
```

## `defineRouteSchemas` and `RouteContext<S, Path>` Inference

Functional controllers infer parameters from both the controller prefix and the child path. With `defineController("/org/:org", ...)`, `/info` has `org` and `/users/:id` has `org` and `id`. An explicit `params` schema takes precedence.

`defineRouteSchemas` returns the exact object passed in with zero runtime overhead. Its sole purpose is preserving literal schema types via TypeScript `const` type parameters so `RouteContext<typeof schema, Path>` infers all four input sources accurately:

| Input Source | When Schema Is Declared | When Schema Is Omitted | Raw Value Passed to Validator |
| --- | --- | --- | --- |
| `params` | `InferSchemaOutput<S["params"]>` | `RouteParams<Path>` (every `:param` as `string`) | `Record<string, string>` |
| `query` | `InferSchemaOutput<S["query"]>` | `URLSearchParams` | `Object.create(null)` object: single values as `string`, repeated keys as `string[]` |
| `headers` | `InferSchemaOutput<S["headers"]>` | `Headers` | `Object.create(null)` object with lowercased header keys |
| `body` | `InferSchemaOutput<S["body"]>` | Property absent (`"body" in input === false`) | Value decoded according to `Content-Type` |

:::tip Prototype Pollution Defense

`query`, form `body`, and `headers` objects are constructed with `Object.create(null)` before validation so untrusted keys such as `__proto__` or `constructor` can never pollute prototypes.

:::

### Full `RouteSchemas` Reference

Pass input schemas and route options directly in the decorator's second argument object (do **not** nest them inside `{ schema: ... }`):

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `params` | `HttpSchema` | `undefined` | Path parameter validation schema |
| `query` | `HttpSchema` | `undefined` | Query string validation schema |
| `headers` | `HttpSchema` | `undefined` | Request headers validation schema (lowercased keys) |
| `body` | `HttpSchema` | `undefined` | Request body validation schema |
| `response` | `HttpSchema \| Readonly<Record<number, HttpSchema>>` | `undefined` | Response payload schema (single schema for the success status, or status-code map `{ 200: ..., 201: ... }`), powering both runtime whitelist serialization/validation and OpenAPI specs |
| `responseMode` | `"strip" \| "validate" \| "none"` | Global `responseMode` (`"strip"`) | Per-route runtime response schema strategy override |
| `status` | `number` | `201` for `POST`, `200` otherwise | Explicit success status code (`200`–`599`) |
| `responseHeaders` | `Bun.HeadersInit` | `undefined` | Static response headers (applied to non-`Response` returns) |
| `timeout` | `number` | Global `timeout` | Per-route timeout override in ms (`0` disables timeout) |
| `preserveRawBody` | `boolean` | `false` | Clones the request before decoding `body` so the handler can still read `ctx.req` |
| `limits` | `MultipartLimits` | `undefined` | File size, count, and MIME allowlist limits for `multipart/form-data` |

## Body Decoding Rules

Body decoding runs **only** when a `body` schema is declared, dispatching by normalized `Content-Type` (parameters like `; charset=utf-8` stripped and lowercased):

| `Content-Type` | Decoding Behavior & Value Passed to Validator | Failure Handling |
| --- | --- | --- |
| `application/json` or `*+json` (e.g. `application/merge-patch+json`) | `JSON.parse()`; blank body yields `undefined` | Malformed JSON → `400 HttpValidationError` (`source: "body"`) |
| `application/x-www-form-urlencoded` | `request.formData()` → null-prototype plain object (repeated keys become arrays) | Malformed form data → `400 HttpValidationError` |
| `multipart/form-data` | `request.formData()` → enforces `limits`, then converts to plain object (`File` / `Blob` values) | Limit violations → `413` / `415 HttpError`; malformed → `400` |
| `application/octet-stream` | `new Uint8Array(await source.arrayBuffer())` | Read error → `400 HttpValidationError` |
| Anything else (e.g. `text/plain`, `application/xml`, or omitted) | `await source.text()` as `string` | Read error → `400 HttpValidationError` |

If the request has no body (`request.body === null`, or no `transfer-encoding` and `content-length: 0`), `undefined` is passed to the `body` schema. If an upstream middleware has already consumed the stream (`request.bodyUsed === true`), `@sunxjs/http` throws a `500 HttpError` (`expose: false`) to distinguish server orchestration bugs from client input errors.

### Preserving the Raw Body (`preserveRawBody: true`)

By default, body decoding consumes `request` directly to avoid 2–3× memory duplication. For webhook handlers that need to verify an HMAC signature over the exact raw payload while still validating a typed `ctx.body`, enable `preserveRawBody: true` and read the untouched payload from `ctx.req`:

```ts
const webhookSchema = defineRouteSchemas({
  preserveRawBody: true,
  headers: z.object({
    "x-signature-256": z.string().min(1),
  }),
  body: z.object({
    event: z.string(),
    payload: z.record(z.string(), z.unknown()),
  }),
});

@Post("/webhooks/payments", webhookSchema)
async handleWebhook(ctx: RouteContext<typeof webhookSchema>) {
  const rawBody = await ctx.req.text();
  verifyHmacSha256(rawBody, ctx.headers["x-signature-256"]);
  return { received: ctx.body.event };
}
```

## Multipart Uploads and `limits`

For `multipart/form-data` routes, configure `limits` to reject oversized files, excessive file counts, or disallowed MIME types before the body schema executes:

| Limit Option | Type | Error Status | Description |
| --- | --- | --- | --- |
| `maxFileSize` | `number` (positive integer, bytes) | `413 Content Too Large` | Maximum size in bytes of any single uploaded file |
| `maxFiles` | `number` (non-negative integer) | `413 Content Too Large` | Maximum number of file entries allowed in one request |
| `allowedMimeTypes` | `readonly string[]` | `415 Unsupported Media Type` | MIME allowlist supporting exact types (`"image/png"`), type wildcards (`"image/*"`), and `"*/*"` |

```ts
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const uploadAvatarSchema = defineRouteSchemas({
  limits: {
    maxFiles: 1,
    maxFileSize: 5 * 1024 * 1024, // 5 MiB
    allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
  },
  body: z.object({
    caption: z.string().max(120).optional(),
    avatar: z.instanceof(File),
  }),
});

@Controller("/profile")
export class ProfileController {
  @Post("/avatar", uploadAvatarSchema)
  async uploadAvatar(ctx: RouteContext<typeof uploadAvatarSchema>) {
    const bytes = await ctx.body.avatar.arrayBuffer();
    return {
      filename: ctx.body.avatar.name,
      size: bytes.byteLength,
      caption: ctx.body.caption,
    };
  }
}
```

:::tip Pair With Global Body Size Cap

`limits.maxFileSize` enforces per-file limits per route. Pair it with `HttpModule.forRoot({ server: { maxRequestBodySize: 10 * 1024 * 1024 } })` so Bun rejects oversized payloads at the transport layer as well.

:::

## Structured `HttpValidationError` Issues

When any declared `params`, `query`, `headers`, or `body` schema fails, `@sunxjs/http` aggregates issues across all failing sources and throws `HttpValidationError` (HTTP `400`).

Every issue is strictly normalized to a JSON-safe `{ source, path?, message }` tuple. Raw validator internals (such as Valibot's `input` / `received`) are **never forwarded**, preventing credential leaks or serialization crashes on `BigInt` / cyclic values:

```json
{
  "statusCode": 400,
  "message": "Request validation failed",
  "details": {
    "issues": [
      {
        "source": "params",
        "path": ["id"],
        "message": "Invalid input: expected number, received NaN"
      },
      {
        "source": "body",
        "path": ["email"],
        "message": "Invalid email address"
      }
    ]
  }
}
```

To customize the error response envelope or attach your own business error codes for `HttpValidationError`, see [Middleware, State & Errors](/en/web/middleware-and-errors).

## Response Schemas: Runtime Field Stripping, Validation & Fast Serialization

Returning database entities directly from controllers (for example, a `User` row containing `passwordHash`, `salt`, or `internalNotes`) is a common source of accidental sensitive-data leaks.

In `@sunxjs/http`, declaring `response` in `RouteSchemas` **does more than generate `@sunxjs/openapi` documentation — at startup it compiles a dedicated single-pass JSON whitelist serializer**:

| `responseMode` | Runtime Behavior | Performance & Ideal Use Case |
| --- | --- | --- |
| `"strip"` (**Global default**) | Extracts the output JSON Schema at startup and compiles a fixed-property whitelist serializer that **emits the JSON string in a single pass**, stripping every undeclared property (including nested objects, arrays, nullable unions, `$defs`, and discriminated unions) | **Zero intermediate cloned objects**, stays on zero-middleware fast paths, prevents accidental data leaks at full speed |
| `"validate"` | Executes full Standard Schema / `SchemaAdapter` runtime validation (including output transforms); on mismatch, throws an unexposed `500 Internal Server Error` (`expose: false`, logged as `http.error.hidden`), then serializes via the compiled whitelist | Strict contract enforcement for financial/core endpoints, integration tests, and canary rollouts |
| `"none"` | Skips runtime projection and validation altogether, serializing directly with `JSON.stringify` | Pure OpenAPI documentation without runtime intervention |

With an explicit route-level `responseMode: "validate"`, TypeScript checks ordinary sync and async results against the Standard Schema **input** (before transforms). For `{ 200: User, 201: Created, 400: Problem }`, GET selects `User` and POST selects `Created` by default. An explicit numeric `status` takes priority; `status: undefined` uses the method default. Documenting a 400 does not allow a GET handler to return `Problem` as a successful result.

Inline handlers infer the method from registration. For a standalone handler, use `HttpHandler<typeof schemas, "/:id", "POST">` to check the 201 result at the point of assignment. Without the method, a standalone handler does not assume a default status, but it can still use `schemas.status`. The third type parameter does not change runtime registration.

An unresolved map entry, a global mode alone or an adapter with unknown input does not narrow the result. An explicit `Response` still passes through. The runtime prepares only the selected status and falls back to normal serialization for an unmapped status. OpenAPI still reads the full map and omits automatic content for bodyless 204, 205 and 304 responses.

Configure the global default via `HttpModule.forRoot({ responseMode: "strip" })` and override individual routes with `responseMode` as needed:

```ts
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const PublicUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  roles: z.array(z.string()),
});

const getUserSchema = defineRouteSchemas({
  path: "/:id",
  // Inherits global "strip": strips passwordHash / internalToken in one pass
  response: PublicUserSchema,
});

const createUserSchema = defineRouteSchemas({
  path: "/",
  body: z.object({ name: z.string().min(1) }),
  // Upgrade a specific route to full runtime contract validation with a status-code map
  responseMode: "validate",
  response: {
    201: PublicUserSchema,
  },
});

@Controller("/users")
export class UsersController {
  @Get(getUserSchema)
  findOne(ctx: RouteContext<typeof getUserSchema>) {
    return {
      id: ctx.params.id,
      name: "Ada",
      roles: ["admin"],
      passwordHash: "$argon2id$...", // Automatically stripped at serialization time!
    };
  }

  @Post(createUserSchema)
  create(ctx: RouteContext<typeof createUserSchema>) {
    return {
      id: "u_2",
      name: ctx.body.name,
      roles: ["member"],
    };
  }
}
```
