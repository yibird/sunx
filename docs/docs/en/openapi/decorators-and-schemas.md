# Decorators & Content Types

## Documentation Decorators: `@ApiDoc`, `@ApiResponse`, `@ApiSecurity`, `@ApiHidden`

All four decorators write pure metadata with zero runtime side effects. Class-level and method-level declarations merge by field or status code, and stacking multiple decorators on the same target also merges cleanly (top decorator takes precedence):

- **`@ApiDoc({ summary?, description?, tags?, deprecated?, bodyContentType? })`**: Sets operation summary, description, tags (defaults to the controller name minus the `Controller` suffix), deprecation flag, and explicit request body media type.
- **`@ApiResponse({ [status]: { description?, schema?, contentType? } })` / `@ApiResponse(status, meta)`**: Documents response schemas via either a status-code map or single-status shorthand (`@ApiResponse(201, { schema: UserOut })`) using Standard Schema `output` conversion, `SchemaAdapter`, or plain JSON Schema (`1xx`, `204`, and `304` cannot declare a `schema`).
- **`@ApiSecurity(...requirements)`**: Sets operation-level security requirements. Multiple arguments express OR alternatives; multiple keys in one object express AND. Call `@ApiSecurity()` with no arguments to emit `security: []` (public route); omit to inherit document defaults.
- **`@ApiHidden()`**: Excludes a controller or route from the generated spec while keeping the live HTTP route active.

```ts
import { Controller, Get, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { ApiDoc, ApiHidden, ApiResponse, ApiSecurity } from "@sunx/openapi";
import { z } from "zod";

const UserOut = z.object({
  id: z.string(),
  name: z.string(),
});

const createUserSchema = defineRouteSchemas({
  body: z.object({ name: z.string().min(2) }),
});

@ApiDoc({ tags: ["Users"], description: "User lifecycle endpoints" })
@ApiSecurity({ bearer: [] })
@Controller("/users")
export class UsersController {
  @ApiDoc({ summary: "Create a user" })
  @ApiResponse({
    201: { description: "User created", schema: UserOut },
    409: { description: "Email already exists" },
  })
  @Post("/", createUserSchema)
  create(input: Input<typeof createUserSchema>) {
    return { id: "u_1", name: input.body.name };
  }

  @ApiDoc({ summary: "Public status endpoint", deprecated: true })
  @ApiSecurity() // Explicitly public (emits security: [])
  @Get("/status")
  status() {
    return { ok: true };
  }

  @ApiHidden()
  @Get("/debug-internal")
  debugInternal() {
    return { uptime: process.uptime() };
  }
}
```

:::info Automatic 400 `ValidationError` Schema

Whenever a route declares any input schema (`params`, `query`, `headers`, or `body`), `@sunx/openapi` automatically registers the standard `ValidationError` component schema and attaches a `400` response to that operation.

:::

## Automatic `requestBody` Content-Type Detection

Instead of hardcoding `application/json`, `@sunx/openapi` resolves the media type under `requestBody.content` in this exact priority order:

1. **Explicit `@ApiDoc({ bodyContentType })`** (highest priority—works even with validators that do not emit JSON Schema);
2. **Route metadata**: e.g. routes declaring multipart `limits` resolve to `multipart/form-data`;
3. **JSON Schema 2020-12 / OpenAPI 3.1 inspection**:
   - Root schema with `contentMediaType` (e.g. `text/plain`, `application/x-www-form-urlencoded`) → uses that exact media type;
   - Root binary schema (`type: "string"` with `format: "binary"` or `contentEncoding: "binary"`) → `application/octet-stream`;
   - Object schema containing any binary/file property (including inside arrays, `anyOf`/`oneOf`, or `$ref` components) → `multipart/form-data`;
4. **Default fallback**: `application/json`.

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type Input } from "@sunx/http";
import { typebox } from "@sunx/http/typebox";
import { ApiDoc } from "@sunx/openapi";

// Object schema with format: "binary" auto-detects multipart/form-data
const AvatarBody = Type.Object({
  avatar: Type.String({ format: "binary" }),
  caption: Type.Optional(Type.String()),
});

const uploadSchema = defineRouteSchemas({
  body: typebox(AvatarBody),
});

const rawTextSchema = defineRouteSchemas({
  body: typebox(Type.String()),
});

@Controller("/files")
export class FilesController {
  @ApiDoc({ summary: "Upload avatar" }) // Emits multipart/form-data automatically
  @Post("/avatar", uploadSchema)
  upload(input: Input<typeof uploadSchema>) {
    return { ok: true };
  }

  @ApiDoc({ summary: "Receive plain text webhook", bodyContentType: "text/plain" })
  @Post("/raw", rawTextSchema)
  rawText(input: Input<typeof rawTextSchema>) {
    return { length: input.body.length };
  }
}
```

## Next Steps

- Set up Scalar / Swagger UI renderers, `authorize`, `contribute`, and CLI export: [Renderers, Auth & CLI Export](/en/openapi/renderers-and-cli)
