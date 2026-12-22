# Validation

`@sunxjs/http` has zero validation-library dependencies. It implements the **Standard Schema v1** specification natively and supports TypeBox via the optional `@sunxjs/http/typebox` subpath plus custom validators via `createSchemaAdapter()`.

Input parsing is **lazy by default**: input sources without a declared schema are never read or parsed. Declared sources are decoded, validated, and transformed after middleware and before the handler runs, then exposed with full end-to-end static types via `RouteContext<typeof schemas, Path>`.

---

## Zero-adapter Standard Schema v1 support

Any Standard Schema v1 compatible validator can be passed directly as the second argument to a route decorator (**Zod**, **Valibot**, and **ArkType** are tested out of the box):

| Library | Integration | OpenAPI JSON Schema extraction |
| --- | --- | --- |
| **Zod** | Pass `z.object(...)` directly (zero adapter) | Extracted automatically via the Standard JSON Schema converter |
| **Valibot** | Pass `v.object(...)` directly (zero adapter) | Extracted automatically when a Standard JSON Schema converter is provided |
| **ArkType** | Pass `type({ ... })` directly (zero adapter) | Extracted automatically when a Standard JSON Schema converter is provided |
| **TypeBox** | `typebox(schema)` from `@sunxjs/http/typebox` | Exposes native JSON Schema via `route.jsonSchema` automatically |
| **Custom validator** | `createSchemaAdapter(validate, { jsonSchema? })` | Supplied explicitly via `options.jsonSchema` |

### Declaring route schemas with Zod and inferring `RouteContext`

```ts
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

// defineRouteSchemas has zero runtime cost; it uses a const type parameter to preserve literal schema types
const updateUserSchema = defineRouteSchemas({
  // 1. Route params (raw values are strings; use z.coerce to parse numbers)
  params: z.object({
    id: z.coerce.number().int().positive(),
  }),
  // 2. Query string (repeated keys are passed as string[])
  query: z.object({
    notify: z.enum(["true", "false"]).optional(),
  }),
  // 3. Headers (keys are lowercased before validation)
  headers: z.object({
    "x-tenant-id": z.string().min(1),
  }),
  // 4. Body (decoded according to Content-Type)
  body: z.object({
    name: z.string().min(2).max(64),
    email: z.email(),
  }),
});

@Controller("/users")
export class UsersController {
  @Post("/:id", updateUserSchema)
  update(ctx: RouteContext<typeof updateUserSchema, "/:id">) {
    // Fully inferred static types:
    // ctx.params.id              -> number
    // ctx.query.notify           -> "true" | "false" | undefined
    // ctx.headers["x-tenant-id"] -> string
    // ctx.body                   -> { name: string; email: string }
    return {
      id: ctx.params.id,
      tenant: ctx.headers["x-tenant-id"],
      notify: ctx.query.notify === "true",
      user: ctx.body,
    };
  }
}
```

### Valibot and ArkType (zero adapter as well)

```ts
import * as v from "valibot";
import { type } from "arktype";
import { Controller, Get, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";

const searchSchema = defineRouteSchemas({
  query: v.object({
    q: v.pipe(v.string(), v.minLength(1)),
    limit: v.optional(v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1)), "20"),
  }),
});

const patchRoleSchema = defineRouteSchemas({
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

  @Post("/:id/role", patchRoleSchema)
  patchRole(ctx: RouteContext<typeof patchRoleSchema, "/:id/role">) {
    // ctx.params.id -> number, ctx.body.role -> "admin" | "member"
    return { id: ctx.params.id, role: ctx.body.role };
  }
}
```

---

## TypeBox adapter and custom validators

### TypeBox (`@sunxjs/http/typebox`)

After installing the optional peer dependency `@sinclair/typebox`, use `typebox()` to precompile validators while preserving native JSON Schema metadata:

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";

const createOrderSchema = defineRouteSchemas({
  params: typebox(Type.Object({ id: Type.Integer({ minimum: 1 }) })),
  body: typebox(
    Type.Object({
      sku: Type.String({ minLength: 1 }),
      quantity: Type.Integer({ minimum: 1, default: 1 }), // Applies default value 1 when omitted
    }),
  ),
});

@Controller("/stores/:id/orders")
export class StoreOrdersController {
  @Post("/", createOrderSchema)
  create(ctx: RouteContext<typeof createOrderSchema, "/:id">) {
    return { storeId: ctx.params.id, order: ctx.body };
  }
}
```

### Custom validators (`createSchemaAdapter`)

To plug in another validation library or hand-written validator, use `createSchemaAdapter<T>(validate, options?)`. Report validation failures by returning `{ issues }` rather than throwing:

```ts
import { Controller, Get, createSchemaAdapter, defineRouteSchemas, type RouteContext } from "@sunxjs/http";

const evenIdParams = createSchemaAdapter<{ id: number }>(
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
    // Optional JSON Schema exposed to @sunxjs/openapi
    jsonSchema: {
      type: "object",
      properties: { id: { type: "integer" } },
      required: ["id"],
    },
  },
);

const getEvenSchema = defineRouteSchemas({ params: evenIdParams });

@Controller("/batches")
export class BatchesController {
  @Get("/:id", getEvenSchema)
  find(ctx: RouteContext<typeof getEvenSchema, "/:id">) {
    // ctx.params.id -> number
    return { batchId: ctx.params.id };
  }
}
```

---

## Multipart upload validation

For `multipart/form-data` routes, `limits` rejects oversized files, excess file counts, and disallowed MIME types before the schema validator runs:

```ts
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { z } from "zod";

const uploadAvatarSchema = defineRouteSchemas({
  limits: {
    maxFiles: 1,                                              // Exceeding throws 413 Content Too Large
    maxFileSize: 5 * 1024 * 1024,                             // 5 MiB per file; exceeding throws 413
    allowedMimeTypes: ["image/png", "image/jpeg", "image/*"], // Mismatch throws 415 Unsupported Media Type
  },
  body: z.object({
    caption: z.string().max(120).optional(),
    avatar: z.instanceof(File),                               // File parts decode as standard File / Blob
  }),
});

@Controller("/profile")
export class ProfileController {
  @Post("/avatar", uploadAvatarSchema)
  async uploadAvatar(ctx: RouteContext<typeof uploadAvatarSchema>) {
    return {
      filename: ctx.body.avatar.name,
      size: ctx.body.avatar.size,
      caption: ctx.body.caption,
    };
  }
}
```

:::tip Pair with the server body size cap

`limits` enforces per-route file count, file size, and MIME allowlists. To reject oversized malicious payloads at the TCP layer as well, configure `HttpModule.forRoot({ server: { maxRequestBodySize: 10 * 1024 * 1024 } })`.

:::

---

## `HttpValidationError` 400 response format

When any input source (`params`, `query`, `headers`, `body`) fails validation, the framework collects issues from all failing sources and throws `HttpValidationError` (HTTP `400`).

Each issue is sanitized to a JSON-safe `{ source, path?, message }` object—**raw user inputs are never echoed**, preventing credential leakage and `BigInt`/circular-reference serialization crashes:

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

Because a single request can fail multiple input sources at once, `source` lives on every entry inside `details.issues`. To attach a top-level `"code": "VALIDATION_ERROR"` field, handle `error instanceof HttpValidationError` inside a custom `ErrorFilter` (see [Exception filters](/en/overview/exception-filters)).

---

## Automatic OpenAPI 3.1 / 3.2 schema extraction

`@sunxjs/openapi` reads `route.jsonSchema` directly from the schemas passed to `defineRouteSchemas(...)` to generate **OpenAPI 3.1 / 3.2** documents at runtime or offline via CLI—including automatic `400` validation error documentation—without duplicating DTO decorators.

For body decoding rules, `preserveRawBody`, and custom schema adapters in full detail, see [Type-safe input validation](/en/web/validation) and [OpenAPI](/en/openapi).
