# Decorators & Media Types

## 1. Metadata Decorators

Class-level and method-level decorators merge by field/status code (method overrides class; top-most decorator wins when stacked on the same target):

| Decorator | Purpose |
|---|---|
| `@ApiDoc({ summary?, description?, tags?, deprecated?, bodyContentType? })` | Operation summary, Markdown description, tags, deprecation flag, and explicit request body media type |
| `@ApiResponse(map)` / `@ApiResponse(status, meta)` | Response documentation (Standard Schema `output`, `SchemaAdapter`, or raw JSON Schema; `schema` disallowed on `1xx`/`204`/`304`) |
| `@ApiSecurity(...requirements)` | Operation security requirements (see [Security, Tag Groups & Contributors](./security-tags-and-contributors)) |
| `@ApiHidden()` | Excludes a controller or route from the generated document without disabling the HTTP endpoint |

Routes declaring any input schema (`params`, `query`, `headers`, `body`) automatically receive a `400 ValidationError` response definition in `components.schemas`.

## 2. 4-Tier `requestBody` Content-Type Detection

1. Explicit `@ApiDoc({ bodyContentType })` (highest priority; works even for opaque validators without JSON Schema).
2. Route metadata (e.g. multipart `limits` -> `multipart/form-data`).
3. JSON Schema 2020-12 / OpenAPI 3.1 inference: root `contentMediaType`, root binary (`format: "binary"` / `contentEncoding: "binary"` -> `application/octet-stream`), or object with binary/file properties (`multipart/form-data`).
4. Fallback: `application/json`.

```ts
import { Type } from "@sinclair/typebox";
import { Controller, Post, defineRouteSchemas, type RouteContext } from "@sunxjs/http";
import { typebox } from "@sunxjs/http/typebox";
import { ApiDoc } from "@sunxjs/openapi";

// Automatically inferred as multipart/form-data because `avatar` is binary
const AvatarSchema = defineRouteSchemas({
  body: typebox(Type.Object({ avatar: Type.String({ format: "binary" }), caption: Type.Optional(Type.String()) })),
});

@Controller("/files")
export class FilesController {
  @ApiDoc({ summary: "Upload avatar" })
  @Post("/avatar", AvatarSchema)
  upload(ctx: RouteContext<typeof AvatarSchema>) {
    return { ok: true, caption: ctx.body.caption };
  }

  @ApiDoc({ summary: "Plain-text webhook", bodyContentType: "text/plain" })
  @Post("/webhook")
  webhook() {
    return { ok: true };
  }
}
```
